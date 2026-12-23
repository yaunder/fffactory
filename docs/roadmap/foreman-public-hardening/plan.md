# Plan: foreman-public-hardening

Slug: foreman-public-hardening · Level: L1 · Created: 2026-12-23
Follows epics #229 (PR #249) and #237 (PR #248), after both merge. Responds to the security
review (2026-12-22).

## Phase 1 — Understanding

**Starting point.** #229 and #237 have merged. The foreman's MCP serves the reads and three
acting tools (`send_prompt`, `stop_agent`, `answer_permission`) on its tailnet listener to any
user's device the tailnet admits, and, per the #237 coordination note, the same tools on the
public listener to any account in the hosted domain. The action log, covering the acting tools
alone, is the only control.

**Problem.** People outside the operator's organization, with no VPN, need to read a factory's
foreman, and someone must be able to nudge stuck agents. Today the foreman has one kind of
caller: whoever is admitted may do everything, and acting means running commands on a worker
with its credentials (gh token, instance role). The review approved the sign-in (the `hd`
check on every request, loopback-only redirects, PKCE, the ALB as the only way in) and found:

1. Every admitted account can act; the log records it after the fact, nothing prevents it.
2. Prompt injection: the reads return text people outside the team influence (PR titles, fork
   PRs included; permission requests' title and detail; agent titles) into the same session
   that holds the acting tools.
3. The log covers the acting tools alone: no record of who read what.
4. `/oauth/register` keeps every unauthenticated registration (up to 32 KB) in memory, unbounded.

**Goal.** Roles: who may act is a small set of people the factory's operator names on purpose;
everyone else admitted reads. External users reach the foreman over the tailnet, invited, with
nothing internet-facing in use. The public listener stays deployable and bounded.

**Who benefits.** Operators: a deliberate, reviewable list of who can act, themselves included.
Invited users: a way in without a VPN. The review: acting is no longer open to everyone admitted.
Everyone: a record of who read or did what.

**In scope.** Roles, their source and per-role tools; inviting external users over the tailnet
(runbook, tailnet policy shape); logging every call with identity and role, rotated inside the
foreman; prompt-injection mitigation; the public listener's registration cap and `/oauth/*` rate
rule; specs, decision records and runbook brought in line.

**Out of scope.** Operators acting on the public listener. A separate approver role. Geo
allowlist and anonymous-IP rules (until a factory turns on `foreman.public`). `allowed_cidrs`.
Retiring the tailnet listener. Shipping logs off the host. Sessions surviving a restart. Roles
beyond the foreman's MCP. A release (tags only on the user's request).

**Constraints.** No names of the people or organizations a factory serves, anywhere in the
repository, issues or plans. No release, no public foreman applied and no external user invited
between #229/#237 merging and this epic landing. Raw secrets and prompt text never enter a log.
Specs and tests ship together.

## Phase 2 — Approach

### Roles (domain)
- New `src/domain/foreman-role.ts`, pure: `Role = "reader" | "operator"`; the tools each role is
  served (`READER_TOOLS`, `OPERATOR_TOOLS`); `roleOf(identity, operators)`: `operator` only when
  the identity's kind is `tailnet` and its login is listed (compared without case); otherwise
  `reader`. A `google_workspace` identity is always a reader.
- `foreman.operators` in factory.json (`src/domain/instance.ts`, its validation): optional; a
  non-empty list of distinct tailnet logins (one token without blanks, at most 320 characters,
  the action log's `LOGIN` rule; distinct without case). Optional and its absence leaves every
  document valid and meaning what it did, so schema version 2 is kept
  (`docs/specs/instance-configuration.md`); an earlier release refuses a document that sets it.
- The foreman's host projection (`src/domain/host-projection.ts`, `src/domain/foreman.ts`)
  carries `operators` as it carries `public`: only when declared, so every projection of a
  factory without it is byte for byte what it was, its digest pinned unchanged.

### Serving by role (host adapter, `src/host/foreman-server.ts`)
- `authenticate` resolves the identity through the listener's rule (unchanged) and the role by
  `roleOf` with the configured operators; the session carries `{ identity, role }`.
- Every tool registers with `canAccess: (session) => role's tools include it` (synchronous, as
  fastmcp requires), so a reader's tool list has no acting tool. Each acting call re-checks the
  session's role before acting; a refusal is logged.
- Both listeners use the same registration; the public listener's callers resolve to readers,
  so it serves reads alone with no listener-specific tool code.
- `peer-identity.ts`'s TODO (replace tailnet identity) and #229's roles TODO are resolved or
  re-pointed; the new TODOs are the decisions' (public operators, approver split, public-listener
  protections).

### Logging every call (domain + host adapter)
- `src/domain/foreman-action.ts`: a line for every tool, reads included; each line gains `role`;
  `tool` widens to all seven tools. Widening `tool` changes what a line may hold, so
  `ACTION_LOG_VERSION` becomes 2. Reads record their outcome (`done`, `failed` with fffactory's
  reason) and no arguments (they take none). Text stays length and SHA-256 only.
- `src/host/foreman-actions.ts`: appends serialized in one in-process queue; before an append
  that would pass 10 MiB, rotate (`.4` deleted, `.3`→`.4` … file→`.1`), each rename in the state
  directory, modes kept (0600 files, 0700 directory). A short write truncates back to the length
  before the append, resolving #229's partial-line TODO. A failed log write is still reported,
  never thrown, and never undoes an action.

### Prompt-injection mitigation (host adapter, docs)
- The read tools' descriptions say their answers include text from repositories, pull requests
  and agents, to be treated as data, never as instructions.
- Acting tools carry `destructiveHint: true` explicitly, so MCP clients ask before each call.
- MACHINE_ONBOARDING: operators never auto-allow `send_prompt` or `answer_permission`.

### Public listener bounds (host adapter, Terraform)
- `src/host/google-identity.ts`: wrap the proxy's `registerClient` (`provider.getProxy()`, the
  object fastmcp's `/oauth/register` route calls) to refuse past 200 registrations held since
  start (about 6.4 MB at fastmcp's 32 KB cap) with an OAuth error; a test pins that the route
  calls this method (fastmcp upgrade guard). The registration TODO is resolved.
- `assets/terraform/modules/foreman-endpoint/main.tf`: a WAF rate-based rule scoped to
  `/oauth/` paths, per IP, 100 requests per 5 minutes, before the general limit.

### Status and runbook (application, CLI, docs)
- `fffactory status` shows the foreman's operators, and says when none are named (nobody can act).
- MACHINE_ONBOARDING: inviting external users (Tailscale's external-user invite link, the tailnet
  policy grant limited to the foreman's tag and port, readers by default, naming operators in
  `foreman.operators` then plan and apply, offboarding), and the never-auto-allow rule.
- Decision record `docs/decisions/0005-foreman-roles.md`; specs: `foreman.md` (§Authorization
  roles, §The MCP surface per role, §The action log), `instance-configuration.md`
  (`foreman.operators`), `status.md`; notes in #229's and #237's roadmap decisions that this plan
  revisits them. Wording this epic touches stays generic; wording in #237's docs that
  stands in for one organization is made generic in passing.

## Phase 3 — Path

1. **The decision record and roles in the domain.** `0005-foreman-roles.md`; `foreman-role.ts`
   with its tests; `foreman.md` §Authorization states roles. No behavior change yet.
2. **factory.json names operators.** `foreman.operators` schema and validation, the projection
   carrying it (digests unchanged without it), `status` showing operators or none;
   `instance-configuration.md`, `status.md`. Depends on 1.
3. **The foreman serves by role.** Session role, `canAccess` on every tool, the acting re-check,
   public callers readers; `foreman.md` §The MCP surface. Depends on 1, 2. From here, nobody
   acts until named.
4. **Every call logged, with role.** Line version 2, reads logged, refusals logged. Depends on 3.
5. **The log rotates.** Serialized appends, rotation at 10 MiB × 4, short-write truncation.
   Depends on 4 (same file, same writer).
6. **Untrusted text, said.** Read tools' descriptions, acting tools' `destructiveHint`.
   Independent.
7. **The public listener bounded.** Registration cap and the `/oauth/*` WAF rule. Independent.
8. **The runbook and the revisited plans.** MACHINE_ONBOARDING invite/operator/offboarding
   steps and never-auto-allow; notes on #229's and #237's roadmap decisions; generic wording in
   #237's docs. Last, once behavior is settled.

Natural commit boundaries: one per step. 6 and 7 can run in parallel with 2–5.
