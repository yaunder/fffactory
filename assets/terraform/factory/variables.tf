# Every input is projected from factory.json by fffactory (src/application/
# project-terraform-inputs.ts); none has a default but public_foreman's null, which supplies no
# value, so factory.json stays the only source. The validations repeat factory.json's rules as a
# second line of defence.

variable "factory_id" {
  description = "Permanent factory ID; every resource name starts with it."
  type        = string

  validation {
    condition     = can(regex("^[a-z][a-z0-9]*(-[a-z0-9]+)*$", var.factory_id)) && length(var.factory_id) >= 3 && length(var.factory_id) <= 20
    error_message = "factory_id must be 3-20 lowercase letters, digits and single hyphens, starting with a letter."
  }
}

variable "account_id" {
  description = "The AWS account the factory lives in; Terraform refuses any other."
  type        = string

  validation {
    condition     = can(regex("^[0-9]{12}$", var.account_id))
    error_message = "account_id must be a 12-digit AWS account ID."
  }
}

variable "region" {
  description = "The factory Region."
  type        = string

  validation {
    condition     = can(regex("^[a-z]{2}(-[a-z]+)+-[0-9]+$", var.region))
    error_message = "region must be an AWS Region like us-east-1."
  }
}

variable "availability_zone" {
  description = "Availability zone of the subnet and every host, in the factory Region."
  type        = string

  validation {
    condition     = can(regex("^${var.region}[a-z]$", var.availability_zone))
    error_message = "availability_zone must be a zone of the factory Region."
  }
}

variable "vpc_cidr" {
  description = "IPv4 CIDR block of the factory VPC."
  type        = string

  validation {
    condition     = can(cidrnetmask(var.vpc_cidr))
    error_message = "vpc_cidr must be an IPv4 CIDR block."
  }
}

variable "public_subnet_cidr" {
  description = "IPv4 CIDR block of the public subnet, inside vpc_cidr."
  type        = string

  validation {
    condition     = can(cidrnetmask(var.public_subnet_cidr))
    error_message = "public_subnet_cidr must be an IPv4 CIDR block."
  }
}

variable "tailscale_auth_key_secret_arn" {
  description = "factory.json's tailscale.auth_key_secret: this factory's own Tailscale enrollment key."
  type        = string

  validation {
    condition     = can(regex("^arn:aws[a-z-]*:secretsmanager:[a-z0-9-]+:[0-9]{12}:secret:[A-Za-z0-9/_+=.@-]+$", var.tailscale_auth_key_secret_arn))
    error_message = "tailscale_auth_key_secret_arn must be a Secrets Manager secret ARN."
  }

  validation {
    condition     = can(regex("^arn:[a-z-]+:secretsmanager:${var.region}:${var.account_id}:secret:", var.tailscale_auth_key_secret_arn))
    error_message = "tailscale_auth_key_secret_arn must be a secret in the factory Region and account."
  }
}

variable "tailscale_tag" {
  description = "factory.json's tailscale.tag: the tag every host advertises when it enrolls."
  type        = string

  validation {
    condition     = can(regex("^tag:[A-Za-z][A-Za-z0-9-]*$", var.tailscale_tag))
    error_message = "tailscale_tag must be a Tailscale tag like tag:factory."
  }
}

variable "paseo_password_secret_arns" {
  description = "factory.json's hosts[].paseo_password_secret, by host key: every host declares one."
  type        = map(string)

  validation {
    condition = alltrue([
      for arn in values(var.paseo_password_secret_arns) :
      can(regex("^arn:aws[a-z-]*:secretsmanager:[a-z0-9-]+:[0-9]{12}:secret:[A-Za-z0-9/_+=.@-]+$", arn))
    ])
    error_message = "paseo_password_secret_arns values must be Secrets Manager secret ARNs."
  }

  validation {
    condition = alltrue([
      for arn in values(var.paseo_password_secret_arns) :
      can(regex("^arn:[a-z-]+:secretsmanager:${var.region}:${var.account_id}:secret:", arn))
    ])
    error_message = "paseo_password_secret_arns values must be secrets in the factory Region and account."
  }
}

variable "credential_secret_arns" {
  description = "factory.json's credentials.*_secret, by field name: the factory-wide API credentials every host may read. Empty when none is configured."
  type        = map(string)

  validation {
    condition = alltrue([
      for field in keys(var.credential_secret_arns) :
      contains(["github_token_secret", "anthropic_api_key_secret", "openai_api_key_secret"], field)
    ])
    error_message = "credential_secret_arns keys must be github_token_secret, anthropic_api_key_secret or openai_api_key_secret."
  }

  validation {
    condition = alltrue([
      for arn in values(var.credential_secret_arns) :
      can(regex("^arn:aws[a-z-]*:secretsmanager:[a-z0-9-]+:[0-9]{12}:secret:[A-Za-z0-9/_+=.@-]+$", arn))
    ])
    error_message = "credential_secret_arns values must be Secrets Manager secret ARNs."
  }

  validation {
    condition = alltrue([
      for arn in values(var.credential_secret_arns) :
      can(regex("^arn:[a-z-]+:secretsmanager:${var.region}:${var.account_id}:secret:", arn))
    ])
    error_message = "credential_secret_arns values must be secrets in the factory Region and account."
  }
}

variable "hosts" {
  description = "Stable hosts from factory.json, keyed by host key. Empty for a factory with no worker: its shared infrastructure stays."
  type = map(object({
    instance_type   = string
    root_volume_gib = number
  }))

  validation {
    condition     = alltrue([for key in keys(var.hosts) : can(regex("^[a-z][a-z0-9]*(-[a-z0-9]+)*$", key)) && length(key) <= 32])
    error_message = "Host keys must be 1-32 lowercase letters, digits and single hyphens, starting with a letter."
  }
}

variable "archive_bucket" {
  description = "The log archive's bucket, <factory_id>-logs-<account_id>-<region>-an, derived when factory.json enables log_archive; every host may write its own prefix of it. Null when the archive is not enabled: hosts may write nothing."
  type        = string

  validation {
    condition     = var.archive_bucket == null || var.archive_bucket == "${var.factory_id}-logs-${var.account_id}-${var.region}-an"
    error_message = "archive_bucket must be null or the derived <factory_id>-logs-<account_id>-<region>-an."
  }
}

variable "public_foreman" {
  description = "factory.json's foreman.public, as its front door needs it: the foreman's host (foreman.host), its certificate, the sources it admits (null for every one), its Google client secret, which the hosts may then read, and the second public subnet (network.secondary_*). Null when factory.json declares no public foreman: fffactory then leaves it out of the inputs, which stay as they were before one could be declared, and the factory has no front door."
  type = object({
    host                         = string
    certificate_arn              = string
    allowed_cidrs                = list(string)
    client_secret_arn            = string
    secondary_availability_zone  = string
    secondary_public_subnet_cidr = string
  })
  default = null

  validation {
    condition     = var.public_foreman == null ? true : contains(keys(var.hosts), var.public_foreman.host)
    error_message = "public_foreman.host must be a declared host key."
  }

  validation {
    condition     = var.public_foreman == null ? true : can(regex("^arn:aws[a-z-]*:acm:${var.region}:${var.account_id}:certificate/[A-Za-z0-9-]+$", var.public_foreman.certificate_arn))
    error_message = "public_foreman.certificate_arn must be an ACM certificate in the factory Region and account."
  }

  validation {
    condition     = var.public_foreman == null ? true : var.public_foreman.allowed_cidrs == null ? true : length(var.public_foreman.allowed_cidrs) > 0 && alltrue([for cidr in var.public_foreman.allowed_cidrs : can(cidrnetmask(cidr)) && !endswith(cidr, "/0")])
    error_message = "public_foreman.allowed_cidrs must be null or IPv4 CIDR blocks of prefix /1 or longer, at least one."
  }

  validation {
    condition     = var.public_foreman == null ? true : var.public_foreman.allowed_cidrs == null ? true : alltrue([for cidr in var.public_foreman.allowed_cidrs : try("${cidrhost(cidr, 0)}/${tonumber(split("/", cidr)[1])}" == cidr, false)])
    error_message = "public_foreman.allowed_cidrs must each be written as its network address: host bits zero, no leading zeros."
  }

  validation {
    condition     = var.public_foreman == null ? true : can(regex("^arn:aws[a-z-]*:secretsmanager:[a-z0-9-]+:[0-9]{12}:secret:[A-Za-z0-9/_+=.@-]+$", var.public_foreman.client_secret_arn))
    error_message = "public_foreman.client_secret_arn must be a Secrets Manager secret ARN."
  }

  validation {
    condition     = var.public_foreman == null ? true : can(regex("^arn:[a-z-]+:secretsmanager:${var.region}:${var.account_id}:secret:", var.public_foreman.client_secret_arn))
    error_message = "public_foreman.client_secret_arn must be a secret in the factory Region and account."
  }

  validation {
    condition     = var.public_foreman == null ? true : can(regex("^${var.region}[a-z]$", var.public_foreman.secondary_availability_zone)) && var.public_foreman.secondary_availability_zone != var.availability_zone
    error_message = "public_foreman.secondary_availability_zone must be another zone of the factory Region than availability_zone."
  }

  validation {
    condition     = var.public_foreman == null ? true : can(cidrnetmask(var.public_foreman.secondary_public_subnet_cidr))
    error_message = "public_foreman.secondary_public_subnet_cidr must be an IPv4 CIDR block."
  }
}
