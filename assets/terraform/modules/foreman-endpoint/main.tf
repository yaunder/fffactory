# A public foreman's front door (docs/decisions/0004-public-foreman.md): an internet-facing
# Application Load Balancer that terminates TLS with the operator's certificate and forwards
# only the MCP and OAuth paths, over HTTP inside the VPC, to the foreman's public listener, with
# an AWS WAF web ACL in front. Who may sign in is the foreman's to decide, never this module's.
#
# TODO(re-evaluate when traffic inside the VPC must be encrypted): the load balancer reaches the
# foreman over plain HTTP on its private address.
# TODO(re-evaluate when an incident needs request forensics): neither the web ACL nor the load
# balancer logs requests.

locals {
  # Every IPv4 source when factory.json admits every one; the load balancer has no IPv6 address.
  https_sources = var.allowed_cidrs == null ? ["0.0.0.0/0"] : var.allowed_cidrs
  # WAF takes no /0, so every IPv4 source is both its halves.
  waf_sources = var.allowed_cidrs == null ? ["0.0.0.0/1", "128.0.0.0/1"] : var.allowed_cidrs
}

resource "aws_security_group" "endpoint" {
  name_prefix = "${var.factory_id}-foreman-"
  description = "Public foreman load balancer: HTTPS in, foreman public listener out"
  vpc_id      = var.vpc_id

  tags = { Name = "${var.factory_id}-foreman" }

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_vpc_security_group_ingress_rule" "https" {
  for_each = toset(local.https_sources)

  security_group_id = aws_security_group.endpoint.id
  description       = "HTTPS from the sources factory.json admits"
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
  cidr_ipv4         = each.value
}

# Terraform removes the group's default allow-all egress, so this is its only way out.
resource "aws_vpc_security_group_egress_rule" "foreman" {
  security_group_id            = aws_security_group.endpoint.id
  description                  = "The foreman public listener on its host"
  ip_protocol                  = "tcp"
  from_port                    = var.target_port
  to_port                      = var.target_port
  referenced_security_group_id = var.hosts_security_group_id
}

resource "aws_lb" "foreman" {
  name               = "${var.factory_id}-foreman"
  internal           = false
  load_balancer_type = "application"
  ip_address_type    = "ipv4"
  subnets            = var.subnet_ids
  security_groups    = [aws_security_group.endpoint.id]

  # Below the foreman's keep-alive, 300 s, as AWS requires, or a reused connection the foreman
  # just closed answers 502 (FOREMAN_ENDPOINT_IDLE_TIMEOUT_S); fastmcp pings an open MCP session
  # every 5 s, so no stream idles this long.
  idle_timeout               = 240
  drop_invalid_header_fields = true
}

resource "aws_lb_target_group" "foreman" {
  name        = "${var.factory_id}-foreman"
  vpc_id      = var.vpc_id
  target_type = "instance"
  protocol    = "HTTP"
  port        = var.target_port

  health_check {
    enabled  = true
    protocol = "HTTP"
    port     = "traffic-port"
    path     = "/health"
    matcher  = "200"
  }
}

# The foreman's host: moving foreman.host replaces this attachment.
resource "aws_lb_target_group_attachment" "foreman" {
  target_group_arn = aws_lb_target_group.foreman.arn
  target_id        = var.target_instance_id
  port             = var.target_port
}

# HTTPS alone, TLS 1.2 and 1.3 with forward-secret ciphers; there is no port 80 listener.
resource "aws_lb_listener" "https" {
  load_balancer_arn = aws_lb.foreman.arn
  port              = 443
  protocol          = "HTTPS"
  ssl_policy        = "ELBSecurityPolicy-TLS13-1-2-Res-2021-06"
  certificate_arn   = var.certificate_arn

  default_action {
    type = "fixed-response"

    fixed_response {
      content_type = "text/plain"
      message_body = "Not found"
      status_code  = "404"
    }
  }
}

# The MCP endpoint and fastmcp's OAuth routes and metadata reach the foreman; nothing else does.
resource "aws_lb_listener_rule" "foreman" {
  listener_arn = aws_lb_listener.https.arn
  priority     = 1

  action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.foreman.arn
  }

  condition {
    path_pattern {
      values = ["/mcp", "/oauth/*", "/.well-known/oauth-*"]
    }
  }
}

resource "aws_wafv2_ip_set" "sources" {
  name               = "${var.factory_id}-foreman-sources"
  description        = "The sources a public foreman admits"
  scope              = "REGIONAL"
  ip_address_version = "IPV4"
  addresses          = local.waf_sources
}

# AWS's managed baseline and per-source rate limits, the OAuth routes' then every path's, then the
# admitted sources; anything else is blocked. A managed group's own actions apply (override_action
# none), but for the common rule set's two overridden below.
#
# TODO(re-evaluate when a factory turns on foreman.public): a geo allowlist and the anonymous-IP
# managed rule group (AWSManagedRulesAnonymousIpList).
resource "aws_wafv2_web_acl" "foreman" {
  name        = "${var.factory_id}-foreman"
  description = "Public foreman load balancer"
  scope       = "REGIONAL"

  default_action {
    block {}
  }

  rule {
    name     = "ip-reputation"
    priority = 0

    override_action {
      none {}
    }

    statement {
      managed_rule_group_statement {
        vendor_name = "AWS"
        name        = "AWSManagedRulesAmazonIpReputationList"
      }
    }

    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "${var.factory_id}-foreman-ip-reputation"
      sampled_requests_enabled   = true
    }
  }

  rule {
    name     = "known-bad-inputs"
    priority = 1

    override_action {
      none {}
    }

    statement {
      managed_rule_group_statement {
        vendor_name = "AWS"
        name        = "AWSManagedRulesKnownBadInputsRuleSet"
      }
    }

    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "${var.factory_id}-foreman-known-bad-inputs"
      sampled_requests_enabled   = true
    }
  }

  rule {
    name     = "common"
    priority = 2

    override_action {
      none {}
    }

    statement {
      managed_rule_group_statement {
        vendor_name = "AWS"
        name        = "AWSManagedRulesCommonRuleSet"

        # These two block a URL with an IPv4 host in a query argument or the body, as a native MCP
        # client's OAuth redirect_uri is (http://127.0.0.1:<port>/..., RFC 8252), which fastmcp's
        # /oauth/authorize, /oauth/register and /oauth/token carry: counted, never blocked.
        rule_action_override {
          name = "GenericRFI_QUERYARGUMENTS"
          action_to_use {
            count {}
          }
        }

        rule_action_override {
          name = "GenericRFI_BODY"
          action_to_use {
            count {}
          }
        }
      }
    }

    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "${var.factory_id}-foreman-common"
      sampled_requests_enabled   = true
    }
  }

  # About 100 requests per source in any 5 minutes to the OAuth routes, which answer without
  # identity and register clients the foreman keeps in memory; a sign-in makes a handful.
  rule {
    name     = "oauth-rate-limit"
    priority = 3

    action {
      block {}
    }

    statement {
      rate_based_statement {
        limit                 = 100
        evaluation_window_sec = 300
        aggregate_key_type    = "IP"

        scope_down_statement {
          byte_match_statement {
            search_string         = "/oauth/"
            positional_constraint = "STARTS_WITH"

            field_to_match {
              uri_path {}
            }

            text_transformation {
              priority = 0
              type     = "LOWERCASE"
            }
          }
        }
      }
    }

    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "${var.factory_id}-foreman-oauth-rate-limit"
      sampled_requests_enabled   = true
    }
  }

  # About 1000 requests per source in any 5 minutes; generous for one person's MCP client.
  rule {
    name     = "rate-limit"
    priority = 4

    action {
      block {}
    }

    statement {
      rate_based_statement {
        limit                 = 1000
        evaluation_window_sec = 300
        aggregate_key_type    = "IP"
      }
    }

    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "${var.factory_id}-foreman-rate-limit"
      sampled_requests_enabled   = true
    }
  }

  rule {
    name     = "admitted-sources"
    priority = 5

    action {
      allow {}
    }

    statement {
      ip_set_reference_statement {
        arn = aws_wafv2_ip_set.sources.arn
      }
    }

    visibility_config {
      cloudwatch_metrics_enabled = true
      metric_name                = "${var.factory_id}-foreman-admitted-sources"
      sampled_requests_enabled   = true
    }
  }

  visibility_config {
    cloudwatch_metrics_enabled = true
    metric_name                = "${var.factory_id}-foreman"
    sampled_requests_enabled   = true
  }
}

resource "aws_wafv2_web_acl_association" "foreman" {
  resource_arn = aws_lb.foreman.arn
  web_acl_arn  = aws_wafv2_web_acl.foreman.arn
}
