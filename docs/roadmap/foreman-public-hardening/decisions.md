# Decisions: foreman-public-hardening

✓ Where the work lands
   Chose: a follow-up epic against main after #229 (PR #249) and #237 (PR #248) have both merged.
   Rationale: both epics are reviewed as built; this changes behavior across both, so it is easier to review on its own.
   Rejected alternatives:
     - amend #249 and #248 before merge: two reviews reopened, and the cross-epic rebase grows.
     - merge #229, then amend #237: splits one security change over two PRs.
   Consequence: no release, no public foreman applied and no external user invited between those merges and this epic.

✓ #237 (PR #248)
   Chose: merge it as built; this epic gives its public listener roles and the registration cap.
   Rejected alternatives:
     - close unmerged: the user keeps the public listener available.

✓ No names of the people or organizations a factory serves
   Chose: plans, specs, decisions, issues and code stay generic: "external users", "invited users",
   "the hosted domain". No organization's name or domain, nor a stand-in for one.
   Rationale: the user's rule; the repository describes fffactory, not who it serves.

✓ How users without a VPN reach the foreman, for now
   Chose: the tailnet, by Tailscale's external-user invite; invited users sign in to Tailscale with their own accounts.
   The public listener stays available, off until a factory sets `foreman.public`.
   Rationale: nothing internet-facing in use; the tested tailnet listener and identity path.
   Rejected alternatives:
     - #237's public listener now: internet exposure and an unauthenticated OAuth surface to defend before first use.
     - AWS Client VPN with SAML: a second VPN to run; Google as its IdP unconfirmed.
     - AWS Verified Access (TCP + Connectivity Client): newest; OIDC through a Workspace unconfirmed; a client install all the same.
   Costs accepted: invited users install Tailscale and are billed per user; membership, offboarding included, is the operator's to manage.

✓ allowed_cidrs
   Chose: nothing in this plan sets it.
   Rationale: invited users have no VPN, so no fixed egress to admit; the tailnet is their path.

✓ Roles in the factory
   Chose: the foreman serves each caller by role; acting needs a role that grants it.
   Rationale: the goal is to limit who can create operations open to prompt injection, while someone can still nudge stuck agents.
   Rejected alternatives:
     - acting tools off the public listener only: leaves every tailnet user able to act once external users join.
     - no acting tools: drops #229's purpose.

✓ The role set, and the default
   Chose: two roles. reader: the reads (runs_across_workers, stuck_agents, dispatch_status, blocked_work).
   operator: the reads and send_prompt, stop_agent, answer_permission. Every admitted caller is a reader
   by default; operator is granted only to callers named as operators.
   Rationale: reading is the common need and lower risk; acting runs commands on workers, so it is named per person.
   Rejected alternatives:
     - no role refused: safer against a loose tailnet grant, but every reader would need naming.
     - an approver role for answer_permission allow: not needed yet.
       TODO(re-evaluate when a role should nudge but not approve): split allow out of operator.
   Consequence: whoever the tailnet admits to the foreman's port reads it; the tailnet policy is the reader gate.

✓ Where operators are named
   Chose: factory.json, an optional `foreman.operators` list of tailnet logins. A caller on the tailnet
   listener whose login is listed is an operator; every other admitted caller is a reader.
   Rationale: ties making an operator to the factory's own authority: only whoever can plan and apply
   against the factory's account adds one, in a plan they approve, under the factory lock. factory.json is
   the operator's own document, outside this repository.
   Rejected alternatives:
     - Tailscale grant app capability: any tailnet admin could make an operator outside anything fffactory plans or shows.
     - both, factory.json overriding: two sources of truth.
   Consequences: demoting an operator who stays a reader needs an apply; removing them from the tailnet cuts
   them off at once. After the upgrade nobody acts until operators are named; status says so.

✓ Operators on the public listener
   Chose: operators act over the tailnet only; every caller on the public listener is a reader, whatever its email.
   Rationale: every way to act stays behind WireGuard and an enrolled device; a stolen Google session only reads.
   Rejected alternatives:
     - match the Google email against foreman.operators: a phished operator session could run commands on workers from the internet.
   TODO(re-evaluate when an operator must act without the tailnet): let a public caller be an operator.

✓ Tools a caller's role does not allow
   Chose: hidden, by fastmcp's per-tool `canAccess` on the session's role; each acting call also re-checks the
   role, and a refused call still writes its log line.
   Rationale: a reader's MCP client never sees an acting tool, so injected text has nothing to call.
   Rejected alternatives:
     - listed and refused: the reader's model sees tools it cannot use and may keep reaching for them.

✓ Public-listener protections shipped now
   Chose: the registration cap and a per-IP WAF rate rule on /oauth/*. Geo allowlist and the anonymous-IP
   managed rule group deferred: TODO(re-evaluate when a factory turns on foreman.public).
   Rationale: the listener is merged and deployable, so its unauthenticated surface is bounded now; the rest
   matters only once it is in use.
   Rejected alternatives:
     - every protection now: config fields and rules for a listener no factory uses yet.
     - none: leaves an unbounded, unauthenticated endpoint in a shipped release.

✓ Action log rotation
   Chose: inside the foreman, on append.
   Rationale: the foreman is the only writer; rotating on its own append needs no second process or signal,
   and keeps the log's 0600/0700 modes and owner its own.
   Rejected alternatives:
     - logrotate: a second writer to coordinate with (copytruncate races an append; the foreman has no reopen signal).
     - journald: puts identities in the system journal, read more widely, with its own retention.

✓ Action log rotation size and count
   Chose: rotate when an append would take the file past 10 MiB; keep four rotated files (.1–.4, at most
   50 MiB), the oldest deleted. Appends are serialized inside the foreman so a rotation never splits a line.
   Rationale: every call is logged now; a line is a few hundred bytes, so about 150,000 calls are kept.
   Rejected alternatives:
     - unbounded: fills the state directory.
     - smaller or fewer: loses history sooner for little disk saved.

✓ What the log records
   Chose: every tool call, reads included, refused and failed ones too, each with the caller's identity
   (kind and login or email) and role. Requests refused before a session exists (no identity) are not logged.
   Rationale: the security review: who read what, not only who acted. A request with no identity has no one to record.
   Rejected alternatives:
     - acting tools only (#229 as built): no record of reads.
     - also log refused authorizations: no identity to record; volume an attacker controls.
