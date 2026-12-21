# The factory: its network, the identity its hosts run with, one instance per stable host key
# and, for a public foreman alone, its front door. Every name starts with the factory ID
# (docs/specs/provisioning.md §Resources and namespacing).

locals {
  # The foreman's public listener's port, FOREMAN_PUBLIC_PORT in src/domain/foreman.ts.
  foreman_public_port = 6769
}

# New hosts start from the current Amazon Linux 2023 x86-64 image; running hosts keep theirs.
data "aws_ssm_parameter" "al2023" {
  name = "/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-x86_64"
}

module "network" {
  source = "../modules/network"

  factory_id         = var.factory_id
  vpc_cidr           = var.vpc_cidr
  public_subnet_cidr = var.public_subnet_cidr
  availability_zone  = var.availability_zone

  # A public foreman's load balancer needs a second availability zone.
  secondary_subnet = var.public_foreman == null ? null : {
    availability_zone = var.public_foreman.secondary_availability_zone
    cidr_block        = var.public_foreman.secondary_public_subnet_cidr
  }
}

# Every host shares one role: it may read the enrollment key, every host's Paseo password, the
# factory-wide credentials and, for a public foreman, its Google client secret; narrowing it per
# host is an open question (#64). The operator's Tailscale admin client is never among them.
# With the log archive enabled, each host may also write new objects under its own prefix of the
# archive bucket, and nothing else of it.
module "host_identity" {
  source = "../modules/host-identity"

  factory_id = var.factory_id
  secret_arns = distinct(concat(
    [var.tailscale_auth_key_secret_arn],
    values(var.paseo_password_secret_arns),
    values(var.credential_secret_arns),
    var.public_foreman == null ? [] : [var.public_foreman.client_secret_arn],
  ))
  archive_bucket = var.archive_bucket
}

module "hosts" {
  source = "../modules/hosts"

  factory_id            = var.factory_id
  hosts                 = var.hosts
  ami_id                = data.aws_ssm_parameter.al2023.insecure_value
  subnet_id             = module.network.subnet_id
  security_group_id     = module.network.security_group_id
  instance_profile_name = module.host_identity.instance_profile_name

  region                        = var.region
  tailscale_auth_key_secret_arn = var.tailscale_auth_key_secret_arn
  tailscale_tag                 = var.tailscale_tag

  # Every host's security group admits a public foreman's listener from its load balancer alone.
  foreman_public_listener = var.public_foreman == null ? null : {
    port                     = local.foreman_public_port
    source_security_group_id = module.foreman_endpoint[0].security_group_id
  }

  # A host boots with internet access and can already read its secrets.
  depends_on = [module.network, module.host_identity]
}

# A public foreman's front door, only while factory.json declares foreman.public: its load
# balancer in both public subnets, forwarding to the foreman's host.
module "foreman_endpoint" {
  source = "../modules/foreman-endpoint"
  count  = var.public_foreman == null ? 0 : 1

  factory_id              = var.factory_id
  vpc_id                  = module.network.vpc_id
  subnet_ids              = [module.network.subnet_id, module.network.secondary_subnet_id]
  hosts_security_group_id = module.network.security_group_id
  certificate_arn         = var.public_foreman.certificate_arn
  allowed_cidrs           = var.public_foreman.allowed_cidrs
  target_instance_id      = module.hosts.hosts[var.public_foreman.host].instance_id
  target_port             = local.foreman_public_port
}
