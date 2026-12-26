# 0004 — The public foreman

Status: adopted. Refines [0003](0003-factory-foreman.md)'s tailnet-only
foreman; does not supersede it. The
[plan](../roadmap/foreman-google-auth/plan.md) sequences the work and its
[decisions](../roadmap/foreman-google-auth/decisions.md) record the reasoning
behind each choice.

## Decision

A factory may declare a **public foreman**: its MCP reachable from the
internet by external users off the operator's tailnet, signing in with the
Google Workspace accounts of one hosted domain. A factory that declares
nothing changes in no way: same schema version, same host projection, same
Terraform plan.

The front door is built from AWS resources in the factory's own Terraform,
shown in its reviewed plan: an internet-facing Application Load Balancer with
an HTTPS listener on an ACM certificate the operator supplies (a TLS 1.2+
policy), forwarding only the MCP and OAuth paths, and an AWS WAF web ACL
(AWS's managed baseline, a per-source rate limit, and an optional allow-list
of source ranges). The ALB reaches the foreman over HTTP on its host's private
VPC address, which the hosts' security group admits from the ALB alone. An
ALB needs two Availability Zones, so a public foreman also declares a second
public subnet. The operator points the public domain name at the ALB; fffactory
manages no DNS.

A public foreman has **two listeners, each with exactly one authorization
rule**: its tailnet listener keeps tailnet identity, unchanged, and a second
listener, on its private VPC address, admits only Google Workspace identity.
Rules are never composed: behind the ALB the peer is the ALB, which tailscaled
cannot name, so Google identity alone decides there. Both serve the same three
read-only tools.

**Google Workspace identity** admits exactly one hosted domain, by the `hd`
claim of the ID token Google returns, compared without case, with a verified
email; a personal account and every other Workspace are refused on every
request. The OAuth client is an Internal client in the hosted domain's own
Google Cloud organization, so Google itself admits only that Workspace, a gate
in front of fffactory's. Its client ID is configuration; its secret is a
Secrets Manager reference set with `fffactory secret set`, read by the foreman
at start with the instance role, never a value in factory.json, the
projection, a plan or a log.

The identity provider is **pluggable**: factory.json names it by
`foreman.public.identity.kind`, `google_workspace` alone today. Another
provider is an adapter, compiled into the signed release, behind the same
authorization port (`Authorize`, given the whole request: its peer's address
and its headers), added by a release with no new schema version. Nothing is
loaded per factory: a factory supplies data, never code.

Sessions live in the foreman's memory, with a signing key it generates at
start: every restart, so every apply that restarts it, signs users out.

The tailnet listener is to be retired once operators sign in on the public
listener; until then it stays exactly as 0003 left it.

## Rejected alternatives

- **Staying on the tailnet.** External users would have to join the
  operator's tailnet.
- **Tailscale Funnel.** Not AWS, and exposure outside the factory's own
  reviewed Terraform plan.
- **CloudFront, API Gateway or an NLB in front.** CloudFront's and API
  Gateway's timeouts break MCP's long-lived streams; an NLB has no WAF and no
  path filtering.
- **The ALB's own OIDC sign-in.** Its cookie sessions are not what MCP clients
  carry; they present OAuth bearer tokens.
- **Google and tailnet identity together.** Impossible behind the ALB, whose
  address tailscaled cannot name.
- **One listener on every address, the rule chosen by arrival address.** It
  gives up listening on one address, leaving the host's public IP to its
  security group alone.
- **Replacing the tailnet listener now.** Operators outside the hosted
  domain would lose access, and a tested path would go.
- **An email allow-list, several domains or Google groups.** Unneeded while
  the operator holds an account in the hosted domain; groups need the
  Directory API and delegated administration. An email suffix is never the
  check: a personal Google account can carry an address in the hosted domain.
- **An External OAuth client owned by the operator.** Any Google account
  would reach its consent page.
- **Authorization modules loaded per factory.** They break "change a factory
  only with the release it pins".
- **A fixed `foreman.public.google` object.** A second provider would change
  its meaning and need a new schema version.
- **Sessions kept in Secrets Manager.** More secrets and IAM before anyone
  asks for sign-in to survive an apply.

## Acceptance

Pending. The decision is accepted when a release carrying it serves a public
foreman on a live factory, an account of the hosted domain signs in and lists
the tools, and an account outside the domain is refused. That run also settles
what only a live factory can: WAF's managed rules pass real MCP and OAuth
traffic, the rate limit fits a real client, Google accepts the redirect URI,
and the ALB keeps streams open.

## Migration

None. Every new field is optional under schema version 2; a factory adopts a
public foreman by declaring it, setting its client secret, and running
`fffactory plan` and `apply`.
