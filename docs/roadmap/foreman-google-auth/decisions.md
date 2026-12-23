# Decisions: foreman-google-auth

✓ Network reach (revised 2026-12-21)
   Chose: a public endpoint in this plan, built from AWS resources in the factory's own Terraform, behind clear protection.
   Rationale: external users must reach it off our tailnet; deferring it would ship a Google sign-in nobody outside can use.
   Rejected alternatives:
     - stay on the tailnet, public later: earlier choice, reversed by the user; external users would have to join our tailnet.
     - Tailscale Funnel: not AWS; exposure outside the factory's own reviewed Terraform plan.

✓ Session persistence
   Chose: fastmcp's in-memory token storage and auto-generated signing key; every foreman restart (every apply) signs users out.
   Rationale: acceptable at first use; avoids two more secrets.
   Rejected alternatives:
     - signing/encryption keys in Secrets Manager: more secrets and IAM now. Leave a TODO(re-evaluate when re-sign-in after apply is a complaint, or before public exposure).

✓ Pluggability shape
   Chose: a port (the `Authorize` seam) with adapters compiled into the signed release, chosen by `foreman.public.identity.kind` in factory.json; no `foreman.public` means tailnet alone, schema version 2 kept.
   Rationale: FFFlow-cartridge shape without loading per-factory code, which the release pin and signing forbid.
   Rejected alternatives:
     - runtime-loaded auth modules per factory: breaks "change a factory only with the release it pins".

✓ Composition of rules
   Chose: none; each listener has exactly one rule. Google identity alone decides on the public listener.
   Rationale: behind the ALB the peer address is the ALB's, so tailscaled whois cannot identify anyone; a composed check could never pass.
   Rejected alternatives:
     - Google AND tailnet: impossible behind the ALB.
   Accepted risk: an agent on a worker can reach the public URL over the internet; it still needs a Google token from an accepted domain, which no worker holds.

✓ Who may sign in
   Chose: one `hosted_domain` (the Workspace's primary domain), checked against Google's `hd` claim, case-insensitively; no email allowlist. Personal accounts (no `hd`) and other Workspaces are refused on every request.
   Rationale: the operator holds an account in the hosted domain, so one domain serves external users and operator; anything more is overkill now.
   Rejected alternatives:
     - list of domains: not needed while the operator signs in with an account of the hosted domain. A later change from one domain to a list changes meaning and needs a new schema version: accepted.
     - optional email allowlist: overkill; access is managed in the hosted domain's Workspace.
     - Google groups: Directory API and delegated admin, a heavy ask.
     - email-suffix check: a personal Google account can carry an address in the hosted domain; `hd` is the only safe signal.

✓ Public front door
   Chose: internet-facing ALB, HTTPS listener with an ACM certificate (TLS 1.2+ policy), AWS WAF web ACL attached, forwarding only the MCP and OAuth paths (404 otherwise) over HTTP to the foreman's private VPC address; the hosts' security group admits that port from the ALB's security group alone. Idle timeout raised for streamable HTTP.
   Rationale: the only option with both WAF and timeouts safe for MCP's long-lived streams; auth stays in the foreman because MCP clients use OAuth bearer tokens, not ALB cookie sessions.
   Rejected alternatives:
     - CloudFront + VPC origin: 60s default origin response timeout (180s by quota) risks MCP streams; cache behavior to keep off; more parts.
     - API Gateway HTTP API + VPC link: 30s integration timeout breaks streaming.
     - NLB with TLS: no WAF, no path filtering.
     - ALB authenticate-oidc: cookie sessions MCP clients cannot carry.

✓ Domain and certificate
   Chose: the operator supplies the public domain name and an ACM certificate ARN in factory.json; validation requires the certificate in the factory's own account and Region; plan/status print the ALB's DNS name for the operator's CNAME. The OAuth base URL is https://<domain name>, derived, never configured separately.
   Rationale: keeps fffactory out of DNS, works with any provider and either party's domain, and matches the "operator creates it, factory.json holds its reference" pattern.
   Rejected alternatives:
     - fffactory manages Route 53 + ACM validation from a hosted zone ID: Route 53-only, more Terraform, apply blocks on validation. Addable later as an optional field.
     - both, optional hosted zone: two code paths before a second is needed.

✓ Network protection beyond auth
   Chose: a WAF baseline on every public foreman (AWS managed common, known-bad-inputs and IP-reputation rule groups, plus a generous per-IP rate-based rule, about 1000 requests / 5 min), and an optional `allowed_cidrs` list in factory.json that, when set, blocks every other source.
   Rationale: remote Workspace users work by default; users with stable egress can lock it down per factory.
   Rejected alternatives:
     - WAF baseline only: no network restriction for a factory that wants one.
     - allowlist required: breaks remote users without a VPN; blocks deployment until egress ranges are known.
   Carried into the plan to verify (not open): the common rule set's 8 KB body-size rule against real MCP and OAuth traffic; the rate limit against a real client's request pattern.
   Deferred with a marker: WAF logging off, TODO(re-evaluate when an incident needs request forensics).

✓ Second subnet for the ALB
   Chose: optional `network.secondary_availability_zone` and `network.secondary_public_subnet_cidr`, set together, required by validation only when the foreman is public; zone must differ from `network.availability_zone`, CIDR inside `network.vpc_cidr` and not overlapping `network.public_subnet_cidr`. Same shape as the primary subnet (no public IPs by default, default route to the existing gateway); only the ALB uses it. `fffactory init` never writes them. Schema version 2 kept.
   Rationale: predictable, reviewable, mirrors the existing subnet fields.
   Rejected alternatives:
     - derived CIDR and AZ lookup: a changed lookup replaces the subnet and the ALB; hides layout the operator plans.
     - fields under the foreman's public settings: network layout outside `network`, where Terraform inputs already come from.

✓ Tailnet path under public mode
   Chose: two listeners. The tailnet listener and its rule stay unchanged; a public foreman also listens on its private VPC address (one explicit address, never a wildcard) for the ALB, under the Google rule. Same three read-only tools on both. The authorization rule is chosen per listener, not per factory.
   Rationale: operators, outside the hosted domain, keep access; the install's health check and the tested tailnet path are untouched.
   Rejected alternatives:
     - public replaces tailnet: operators need accounts in the hosted domain; drops a tested path.
     - one wildcard listener, rule by arrival address: gives up "listens on one address", leaving the host's public IP to the security group alone.
   Marker: TODO(re-evaluate when operators can sign in on the public listener): remove the tailnet listener. The user intends to retire it.

✓ Source of the Workspace claim
   Chose: fastmcp's own path. GoogleProvider requests `openid profile email`; the proxy receives Google's ID token server-to-server over TLS and, by its default `customClaimsPassthrough`, copies its claims into the proxy JWT it signs; `GoogleProvider.authenticate(request)` returns them as `session.claims` on every request. Our rule requires `claims.hd` equal to `hosted_domain` (case-insensitive) and `claims.email_verified` true.
   Rationale: no extra calls to Google; an ID token received directly from the token endpoint over TLS may be trusted without signature checking (OpenID Connect Core 3.1.3.7).
   Rejected alternatives:
     - userinfo per request: a Google round-trip and new failure mode per request; unnecessary with sessions that end at restart.
   Test pins: the passthrough default and the claims' presence in the session (fastmcp upgrade guard).

✓ Origin refusal
   Chose: refuse any request carrying `Origin` on `/mcp`, on both listeners; the OAuth routes (authorize, callback, consent, register, token, well-known metadata) exist only on the public listener and accept browser requests. The tailnet listener is unchanged.
   Rationale: the MCP endpoint stays closed to web pages and DNS rebinding; fastmcp's consent form posts with `Origin`.
   Rejected alternatives:
     - drop the refusal on the public listener: gives up a protection `/mcp` does not need to lose.

✓ OAuth client ownership
   Chose: an Internal OAuth client in the hosted domain's Google Cloud organization; its ID goes in factory.json and its secret to Secrets Manager via `fffactory secret set`. Redirect URI registered: https://<domain name>/oauth/callback.
   Rationale: Google itself then admits only the hosted domain's Workspace, a second gate in front of our `hd` check.
   Rejected alternatives:
     - External client owned by us: any Google account reaches the consent page; only needed for a second domain, which was declined.

✓ Secret name and IAM
   Chose: `fffactory secret set foreman-google-client` stores `<id>/foreman-google-client` and sets the client-secret field to its ARN; the hosts' shared role's read policy gains that ARN. Add a note to #64.
   Rationale: consistent with every other reference; the secret alone gains little (Internal client, our `hd` check on every request) and is weaker than the Paseo passwords workers already read.
   Rejected alternatives:
     - `ec2:SourceInstanceARN` condition on the foreman's instance: first such condition in the modules, for one secret while stronger ones stay shared.
     - separate foreman role: a new instance profile swapped on a running instance when the foreman moves; belongs with #64.

✓ Release shape
   Chose: one epic, one PR, via /fff:work-epic; tasks in dependency order, the seam widening first.
   Rationale: the repo's practice (#215); nothing goes public before the Google rule exists.
   Rejected alternatives:
     - two epics (auth, then AWS): ships a sign-in nothing can reach; Google's redirect needs the real domain.
     - a separate no-behavior seam PR: small enough to be the epic's first task.

✓ Identity provider shape
   Chose: `foreman.public.identity` with `kind`; exactly `google_workspace` today. Another kind is added by a release, as an adapter behind the same port, with no schema version.
   Rationale: the user's goal is pluggable auth; one field now avoids a schema migration later (fastmcp already ships an Azure provider).
   Rejected alternatives:
     - fixed `foreman.public.google` object: simpler today; a second provider would change meaning and need a new schema version.

## Revisited by the foreman-public-hardening plan (2026-12-23)

The foreman-public-hardening plan (`docs/roadmap/foreman-public-hardening/`,
epic #250, [decision 0005](../../decisions/0005-foreman-roles.md)) responds to
the security review of the public listener.

✓ Network reach (revises the choice above)
   Now: external users reach the foreman over the tailnet, invited with Tailscale's external-user
   invite, as readers. The public listener stays available, off until a factory declares
   `foreman.public`.

✓ Who may sign in (refines the choice above)
   Now: every account the hosted domain signs in is a reader, served the four reads and no tool that
   acts, whatever its email; operators act over the tailnet alone.

✓ Tailnet path under public mode (revises the marker above)
   Now: the tailnet listener is where operators act, so it stays. Its marker became
   `TODO(re-evaluate when an operator must act without the tailnet): let a public caller be an
   operator, and remove the tailnet listener`.

✓ Network protection beyond auth (extends the choice above)
   Now: the foreman keeps at most 200 client registrations from its start, and the WAF limits each
   source to 100 requests to `/oauth/` paths in 5 minutes, before the general limit. The geo
   allowlist and the anonymous-IP rule group are deferred:
   `TODO(re-evaluate when a factory turns on foreman.public)`.
