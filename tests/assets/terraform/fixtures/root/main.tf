# A root module (it holds a lockfile) whose provider does not tag with the factory ID and
# whose variable has a default other than null, beside a child module that configures a
# provider. A null default supplies no value, so it passes: factory.json leaves out a section.

provider "aws" {
  region = var.region

  default_tags {
    tags = { Project = "factory" }
  }
}

variable "region" {
  type    = string
  default = "us-east-1"
}

variable "optional_section" {
  type    = object({ name = string })
  default = null
}

variable "empty_section" {
  type    = list(string)
  default = []
}
