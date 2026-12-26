# Plan: foreman-google-auth

- Slug: foreman-google-auth
- Level: L1 (prose + hexagonal layer mapping)
- Branch: design/pluggable-google-auth-mcp

## Phase 1: Understanding

### Problem statement (confirmed 2026-12-21)

External users need to read a factory's foreman MCP while signing in with
the Google Workspace accounts of their hosted domain. Today the foreman authorizes
every request by tailnet identity alone (`tailnetAuthorization`,
`src/host/peer-identity.ts`; `docs/specs/foreman.md` §Authorization), and
that rule is the same for every factory.

Make the foreman's authorization selectable per factory: tailnet identity
stays the default and is unchanged for every factory that declares nothing;
a factory may instead declare Google Workspace sign-in restricted to one
hosted domain. Adapters ship compiled into the signed release; a factory
supplies only data (domain, OAuth client ID, a secret reference).

Who benefits: external users (sign in with the identity their hosted domain
manages and offboards); the operator (per-factory choice without forking).

### Current state (read before asking)

- The seam exists: `Authorize = (address) => Promise<Authorization>`, asked
  for every MCP request by `startForemanServer`'s fastmcp `authenticate`
  hook. It sees only the socket's remote address. Spec calls it "interim and
  replaceable whole" with a TODO whose trigger is this case.
- The foreman listens on its host's tailnet IPv4, port 6768, plain HTTP,
  path `/mcp`; any request carrying `Origin` is refused before identity.
- Its configuration (`/etc/fffactory/foreman.json`) is written by the
  `foreman` install step from the foreman host's projection; it carries
  ARNs, never secret values. The foreman reads Paseo passwords at run time
  with the AWS CLI as `factory` with the instance role.
- The hosts' IAM role may `GetSecretValue` on exactly the worker references
  factory.json declares (`provisioning.md` §Modules). A new secret the
  foreman reads means a new Terraform input and an infrastructure-stage
  change in the reviewed plan.
- fastmcp 4.30.18 ships `GoogleProvider` (OAuth proxy with DCR, callback
  `{baseUrl}/oauth/callback`, in-memory token storage, auto-generated
  signing key). It does not check the Workspace domain. If both `auth` and
  `authenticate` are given, `authenticate` wins. httpStream accepts
  `sslCert`/`sslKey`.
- Nothing in fffactory uses `tailscale serve` or `tailscale cert` today.
- Network (`provisioning.md` §Modules): one VPC, one public subnet in one
  AZ (`network.availability_zone`), hosts with public IPs, and the hosts'
  security group has no ingress at all (hosts are reached over Tailscale).
  An ALB needs subnets in at least two AZs, so a public front door needs a
  second subnet.
- Every public front door ends the tailnet rule for that path: the peer
  address the foreman sees is the front door's, so tailscaled whois cannot
  identify the user. Google identity must decide alone on the public path.

### Constraints

- The foreman must be reachable publicly, by external users off our
  tailnet, behind a clearly protected endpoint built from AWS resources the
  factory's Terraform owns (scope change 2026-12-21; supersedes "stay on
  the tailnet").
- Sessions need not survive a restart (decided).
- AGENTS.md: raw secrets never in configuration, plans, args or logs;
  missing/invalid configuration is an error, never a default; apply only the
  approved plan.
- Google requires HTTPS, non-IP redirect URIs.

### Out of scope

- Tailscale Funnel or any non-AWS front door.
- Persisting OAuth sessions across restarts.
- MCP tools that act; authorization stays read-only access.
- Google groups (Directory API) unless chosen below.
- Any v1 change.

## Phase 2: Architecture / Approach

### Shape

A factory may declare a **public foreman**. When it does, the foreman keeps
its tailnet listener exactly as today and gains a second listener on its
private VPC address, fronted by an internet-facing ALB. Each listener has one
authorization rule: tailnet identity on the tailnet listener, Google
Workspace identity on the public one. Factories that declare nothing change
in no way: same schema version, same projection, same Terraform plan.

```
client (Claude Code) ──HTTPS──▶ ALB (ACM cert, TLS 1.2+ policy, WAF)
                                   │ forwards /mcp, /oauth/*, /.well-known/oauth-*; 404 otherwise
                                   ▼ HTTP inside the VPC
                     foreman host: private IPv4, public listener port
                                   │ SG ingress from the ALB's SG only
                                   ▼
            fastmcp + GoogleProvider (OAuth proxy) ─▶ Google rule: hd == hosted_domain, email_verified
operator ──tailnet──▶ foreman host: tailnet IPv4:6768 ─▶ tailnet rule (unchanged)
```

### factory.json (schema version 2 kept; all new fields optional)

```json
"network": {
  "...": "...",
  "secondary_availability_zone": "us-east-1b",
  "secondary_public_subnet_cidr": "10.78.2.0/24"
},
"foreman": {
  "host": "builder-1",
  "public": {
    "domain_name": "foreman.example.org",
    "certificate_arn": "arn:aws:acm:us-east-1:123456789012:certificate/…",
    "allowed_cidrs": ["203.0.113.0/24"],
    "identity": {
      "kind": "google_workspace",
      "hosted_domain": "example.org",
      "client_id": "1234-abc.apps.googleusercontent.com",
      "client_secret_secret": "arn:aws:secretsmanager:us-east-1:123456789012:secret:fff-x/foreman-google-client-AbCdEf"
    }
  },
  "dispatch": { "...": "..." }
}
```

Validation (messages name fields, never values): `domain_name` a hostname;
`certificate_arn` an ACM certificate ARN in `aws.region` and
`aws.account_id`; `allowed_cidrs` IPv4 CIDRs, optional, non-empty when
present; `identity.kind` exactly `google_workspace`; `hosted_domain` a
domain; `client_id` ends `.apps.googleusercontent.com`;
`client_secret_secret` a secret reference by the existing rules. A public
foreman requires both `network.secondary_*` fields (zone differs from
`availability_zone`; CIDR inside `vpc_cidr`, not overlapping
`public_subnet_cidr`). Completeness requires the client secret set; the
missing step points at `fffactory secret set foreman-google-client`.

### Behaviour

- **OAuth flow.** Claude Code hits `https://<domain>/mcp`, gets 401 with
  protected-resource metadata, registers through fastmcp's DCR (redirect
  patterns: loopback only, `http://localhost:*` and `http://127.0.0.1:*`),
  is sent to Google, returns to `https://<domain>/oauth/callback`, and
  receives a proxy JWT signed by the foreman. Tokens and the signing key live
  in memory: every restart (every apply) signs users out
  (`TODO(re-evaluate when re-sign-in after apply is a complaint)`).
- **Google rule.** Our `authenticate` calls `GoogleProvider.authenticate`
  and refuses unless `session.claims.hd` equals `hosted_domain`
  (case-insensitive) and `email_verified` is true. Refusals are 401/403 with
  fffactory's words, never Google's or an error's. The accepted email is the
  session's login, as the tailnet login is today.
- **Origin.** `/mcp` refuses `Origin` on both listeners; OAuth routes live
  only on the public listener.
- **Client secret.** Read at serve start with the instance role (as Paseo
  passwords are); unreadable, the service fails to start and the install
  step's health check fails apply with the reason. Never logged, never in
  the projection or `/etc/fffactory/foreman.json`, which carry the ARN.
- **Install step.** Checks `/health` on both listeners when public.
- **Surfaces.** `apply` and `status` show the ALB's DNS name (the CNAME
  target) and whether the domain is set; the operator creates the CNAME.

### AWS (factory root module)

- `modules/network`: optional second public subnet (`<id>-public-2`), same
  shape as the first, associated with the existing route table.
- New `modules/foreman-endpoint`, only when public: ALB `<id>-foreman`
  (internet-facing, both subnets, idle timeout raised for streams, drop
  invalid headers), its SG (443 from `allowed_cidrs` or anywhere), an HTTPS
  listener with `certificate_arn` and a TLS 1.2+ policy, path rules forwarding
  to target group `<id>-foreman` (instance target: the foreman host on the
  public port, health check `/health`), default action fixed 404; no port 80
  listener. WAF web ACL `<id>-foreman`: AWS managed common, known-bad-inputs
  and IP-reputation groups, rate-based rule ~1000/5 min/IP, and with
  `allowed_cidrs` an IP set allow rule before a default block. WAF logging
  off (`TODO(re-evaluate when an incident needs request forensics)`).
- Hosts' SG: ingress on the public port from the ALB SG alone (rule exists
  only when public).
- `modules/host-identity`: read policy gains the client-secret ARN.
- Output: the ALB's DNS name.
- ALB→target is HTTP inside the VPC
  (`TODO(re-evaluate when traffic inside the VPC must be encrypted)`).

### Layer mapping (L1)

| Concern | Layer | Where |
| --- | --- | --- |
| `foreman.public`, `network.secondary_*` types, validation, completeness | domain | `src/domain/instance.ts`, `validation.ts`, `secrets.ts` (new name), `resource-naming.ts` (ALB, TG, WAF, subnet names) |
| Public settings in the host projection and foreman configuration (no secret values) | domain | `src/domain/host-projection.ts`, `foreman.ts`, `foreman-installation.ts` |
| Terraform inputs for the endpoint, subnet and IAM | application | `src/application/project-terraform-inputs.ts` |
| The authorization port widened to the request; tailnet rule; Google rule | host (port + adapters) | `src/host/peer-identity.ts` (port, tailnet rule), new `src/host/google-identity.ts` (Google rule over session claims) |
| Second listener, GoogleProvider wiring, Origin rule on `/mcp` | host (driving adapter) | `src/host/foreman-server.ts` |
| The host's private IPv4 (from IMDSv2 `local-ipv4`) | host (driven adapter) | new seam beside `tailscaled.ts` |
| Client secret read with the instance role | host (driven adapter) | `src/host/secret-value.ts` |
| Install step health on both listeners | host | `src/host/foreman-step.ts` |
| ALB, WAF, subnet, SG rule, IAM | infrastructure (shipped Terraform) | `assets/terraform/modules/{network,foreman-endpoint,hosts,host-identity}`, `assets/terraform/factory/*` |
| CNAME target in apply/status | application + cli | `src/application/status.ts`, `apply-factory.ts`, `src/cli/commands/status.ts` |

### Documents

- ADR `docs/decisions/0004-public-foreman.md`: public endpoint on AWS,
  per-listener authorization, Google Workspace identity; refines 0003's
  tailnet-only foreman.
- Specs, each with its task: `foreman.md` (§Authorization, §The MCP surface,
  §What the foreman is told), `instance-configuration.md`, `secrets.md`,
  `provisioning.md` (modules, names, inputs, guardrails), `host-protocol.md`
  (projection, foreman step, foreman serve), `status.md`, `teardown.md`;
  schema, example, MACHINE_ONBOARDING (Google OAuth client, ACM, CNAME).
- `@unverified-intent` until proven on a live factory: WAF common rules do
  not block real MCP/OAuth bodies; the rate limit fits a real client; Google
  accepts the redirect URI; the ALB keeps streams open.

## Phase 3: Path

Rough cut for /plan-breakdown; one epic, one PR.

1. **ADR 0004.** Records the direction; no behaviour.
2. **Widen the authorization port** to the request (address + headers);
   tailnet rule and its tests unchanged in behaviour. No dependency.
3. **factory.json fields**: `foreman.public` and `network.secondary_*`;
   schema, validation, completeness, example, `secret set
   foreman-google-client`, naming rules. Specs: instance-configuration,
   secrets. Depends on nothing; blocks 4, 6.
4. **Projection and foreman configuration** carry the public settings (ARNs
   only); install step writes them. Specs: foreman §What the foreman is told,
   host-protocol. Depends on 3.
5. **The Google rule and the public listener**: Google rule over session
   claims (red first: wrong `hd`, missing `hd`, unverified email, case);
   private-address seam; second fastmcp server with GoogleProvider, loopback
   redirect patterns, Origin on `/mcp`; client secret read at start; install
   step health on both. Specs: foreman §Authorization, §The MCP surface,
   host-protocol §foreman serve. Depends on 2, 4.
6. **AWS resources**: second subnet, `foreman-endpoint` module (ALB,
   listener, TG, WAF, SG), hosts SG rule, IAM read, inputs projection,
   output, guardrail tests, destroy plan. Specs: provisioning, teardown.
   Depends on 3; parallel with 4–5.
7. **Surfaces**: CNAME target in apply and status. Spec: status. Depends on 6.
8. **Runbook**: MACHINE_ONBOARDING steps for the Internal OAuth client, the
   ACM certificate, `secret set`, plan/apply and the CNAME; the
   `@unverified-intent` checks to run on the first live factory. Depends on
   all.

Natural commit boundaries: one squashed commit per task (work-epic).
