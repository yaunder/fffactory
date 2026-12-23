variable "factory_id" {
  description = "Permanent factory ID; every resource name starts with it."
  type        = string
}

variable "vpc_id" {
  description = "The factory VPC."
  type        = string
}

variable "subnet_ids" {
  description = "The two public subnets, in two availability zones, the load balancer runs in."
  type        = list(string)
}

variable "hosts_security_group_id" {
  description = "Every host's security group, which admits the target port from this load balancer alone."
  type        = string
}

variable "certificate_arn" {
  description = "factory.json's foreman.public.certificate_arn: the ACM certificate the listener serves."
  type        = string
}

variable "allowed_cidrs" {
  description = "factory.json's foreman.public.allowed_cidrs: the only IPv4 sources admitted. Null admits every one."
  type        = list(string)
}

variable "target_instance_id" {
  description = "The instance of the foreman's host."
  type        = string
}

variable "target_port" {
  description = "The foreman's public listener's port on its host's private address."
  type        = number
}
