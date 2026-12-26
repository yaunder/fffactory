# assets/terraform: the factory's Terraform modules

Shipped in the release bundle and run only by the managed Terraform through the
`Provisioner` port. Spec: [docs/specs/provisioning.md](../../docs/specs/provisioning.md)
§"Resources and namespacing".

- Root modules (`factory/`, `backend/`, `archive/`) hold a `.terraform.lock.hcl`; the provisioner
  refuses a root without one and inits with `-lockfile=readonly`. After changing a provider
  version, regenerate it with the managed Terraform:
  `terraform providers lock -platform=linux_amd64 -platform=darwin_arm64`.
- Root variables are exactly what `src/application/project-terraform-inputs.ts` projects
  from factory.json, and have no defaults but `null`, for a section the projection leaves out
  when factory.json does not declare it (`public_foreman` alone), so a factory without it
  keeps its inputs byte for byte. `tests/assets/terraform/guardrails.test.ts` checks both.
- Every name is a template starting with `${var.factory_id}-`, and every resource type is
  classified in `NAMED_RESOURCES` (`src/infrastructure/terraform/resource-names.ts`).
- Every root module, and only a root module, configures the AWS provider; its
  `default_tags` put `fffactory:factory-id` on every resource. Resources never override
  that tag, in `tags` or any nested block's tags.
- Configuration is HCL only (no `*.tf.json`), with no override files (`override.tf`,
  `*_override.tf`). The only provider is `hashicorp/aws`; the only backend is `s3`, in a root
  module; no `cloud` block. A module call has a local `../modules/…`
  source and passes `factory_id = var.factory_id`.
- IAM policies are `aws_iam_policy_document` data sources with literal actions. A statement
  allowing anything but Get/List/Describe/BatchGet carries a `StringEquals` condition on
  `aws:ResourceTag/fffactory:factory-id` (or `ec2:ResourceTag/…`) with `[var.factory_id]`.
  Trust statements allow only `sts:AssumeRole` to named `Service` principals. No attached,
  managed or inline policies (`policy_arn`, `policy_arns`, `managed_policy_arns`,
  `inline_policy`). A conditional document (`count`) is referenced only as `<name>[0].json`.
- `modules/host-identity`'s role reads the factory's secret references and, only while
  `archive_bucket` is not null, holds `<id>-write-archive`: PutObject under the worker's own
  `$${aws:userid}` prefix, tag-conditioned, and a Deny without `If-None-Match`. Hosts get no
  other mutation, and never read, list or delete on the archive; `just terraform-check` asserts
  the exact statements.
- Security group, security group rule and WAF descriptions are literals in the characters AWS
  accepts there (no apostrophe: "public foreman", never "foreman's"), checked by
  `guardrails.test.ts`; AWS refuses others only at apply. Never change a shipped resource's
  description: it replaces the resource.
- No `dynamic` blocks in resources or policy documents: the guardrails cannot read them.
  Tag keys are plain literals, never templates. No symbolic links.
- Top-level blocks are only `terraform`, `provider`, `variable`, `output`, `locals`,
  `module`, `resource`, `data` (no `import`, `moved`, `removed`, `check`); data sources only
  `aws_iam_policy_document` and `aws_ssm_parameter`; no `provisioner` or `connection` blocks.
  Widening an allowlist is a guardrail change: update the spec and fixtures with it.
- Host instances are keyed by stable host key and ignore `ami` and `user_data` changes.
- `backend/` and `archive/` keep no state: each plan starts empty, so they only create their
  bucket, which carries `prevent_destroy`. `archive/` is the log archive (`modules/log-archive`):
  S3's account-regional namespace, ABAC on so tag-conditioned grants work, the TLS-only Deny
  alone, and no lifecycle rule, Object Lock or KMS key. `plan` and `apply` plan it create-only
  only while the archive is missing, and apply applies it before the factory root. Its settings
  cannot change once created (`TODO(re-evaluate when retention or bucket settings must change)`
  in `archive/main.tf`).
- A public foreman's front door (`modules/foreman-endpoint`, the second subnet in `network`,
  the hosts' one ingress rule in `hosts`, the client secret in the hosts' read policy) exists
  only while `var.public_foreman` is not null, every part counted on it: without it the factory
  plans exactly what it did. The hosts' security group admits nothing else, and that only from
  the load balancer's group; one HTTPS listener on 443 with a pinned TLS policy, no port 80;
  the web ACL always associated, overriding to `count` only the common rule set's
  `GenericRFI_QUERYARGUMENTS` and `GenericRFI_BODY` (an OAuth loopback `redirect_uri`), its
  per-source rate limit on `/oauth/` paths (100 in 5 minutes) before every path's (1000); the idle
  timeout `FOREMAN_ENDPOINT_IDLE_TIMEOUT_S`, below the foreman's keep-alive. `guardrails.test.ts` and `just terraform-check` assert each
  (`docs/specs/provisioning.md` §A public foreman's front door). The foreman's public port is
  the root's `local.foreman_public_port`, `FOREMAN_PUBLIC_PORT`'s value.
- `hosts` may be empty: a factory whose last host `fffactory worker terminate` removed keeps
  its network, state and host identity, whose policy then allows only the Tailscale enrollment
  key and the factory-wide credential references (`credential_secret_arns`). No validation may require a host; `guardrails.test.ts` checks it and
  `just terraform-check` plans the empty factory.
- `bootstrap/` is not a module: the worker bootstrap user data template and root activator
  that `modules/hosts` reads. Its own CLAUDE.md has the rules.
- Check with `just terraform-check` (fmt, validate, namespacing plans); `bun test` runs the
  static guardrails.
