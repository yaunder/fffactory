output "dns_name" {
  description = "The load balancer's DNS name, which the operator's CNAME for foreman.public.domain_name points at."
  value       = aws_lb.foreman.dns_name
}

output "security_group_id" {
  description = "The load balancer's security group, from which alone the hosts admit the foreman's public listener."
  value       = aws_security_group.endpoint.id
}
