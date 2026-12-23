output "host_keys" {
  description = "The host keys this state has provisioned: the record the stable-key check compares factory.json with."
  value       = sort(keys(module.hosts.hosts))
}

output "hosts" {
  description = "Each host's instance and Tailscale hostname, by host key."
  value       = module.hosts.hosts
}

output "network" {
  description = "The factory's network."
  value = {
    vpc_id            = module.network.vpc_id
    subnet_id         = module.network.subnet_id
    security_group_id = module.network.security_group_id
  }
}

output "foreman_endpoint_dns_name" {
  description = "A public foreman's load balancer DNS name, which the operator's CNAME for foreman.public.domain_name points at; null without a public foreman."
  value       = one(module.foreman_endpoint[*].dns_name)
}
