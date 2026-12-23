# Decisions: foreman-acting-tools

✓ Problem statement
   Chose: (a) blocked work explainable and actionable — skip attribution + acting tools.
   Rejected alternatives:
     - (b) agent controls only: would not explain or unblock a readiness-gate skip like #270's.

✓ First acting verbs
   Chose: send a prompt, and stop (cancel the turn).
   Rejected alternatives:
     - archive/delete: breaks dispatch's duplicate check, which relies on finished agents staying listed.

✓ Which agents may be acted on
   Chose: any agent the foreman sees on any target, dispatched or not.
   Rationale: the agent behind an open PR is often one a person started.
   Rejected alternatives:
     - dispatched runs only: misses the case that motivated this.

✓ Authorization for acting tools
   Chose: keep tailnet user identity; record every action in a log. Structure grows with the Google auth work (separate thread).
   Rejected alternatives:
     - replace auth first: duplicates the Google auth thread and blocks this work on it.
   Follow-on: re-word the foreman.md TODO trigger, which today fires on "a tool that acts".

✓ send_prompt behaviour on a mid-turn agent
   Chose: queue (Paseo activeTurnBehavior "queue"); stop then send when an interrupt is wanted.
   Rejected alternatives:
     - interrupt (Paseo's default for people): an operator could cut off work by accident.
     - steer: changes direction mid-turn without the operator seeing where the turn was.

✓ Action log contents
   Chose: one JSON line per action in the foreman's state directory: tailnet login, time, tool,
   target, agent ID, outcome, prompt length + SHA-256 — never the prompt text.
   Rationale: raw secrets never enter logs (AGENTS.md); the text survives in the agent's Paseo timeline.
   Rejected alternatives:
     - full prompt text: an operator can paste a secret.

✓ Attributing a skip to what holds it
   Chose: runs gain their workspace branch (Paseo agent snapshot workspaceId → workspace descriptor
   `branch`/`baseBranch`); skips carry structured blocker details (PR number, head branch, URL,
   author, draft); a read joins blockers to the run on that branch. Surface PR info wherever
   available — dispatch needs to show more.
   Rejected alternatives:
     - PR number and author only: often cannot name the agent.

✓ The authorization TODO's trigger
   Chose: re-word to "when Google auth lands", pointing at that work.
   Rejected alternatives:
     - leave it: it would fire on this work, falsely.

Facts checked (2026-12-21, @getpaseo/client 0.20.3, pinned):
  - sendAgentMessage(agentId, text, { activeTurnBehavior: queue|steer|interrupt }) and cancelAgent(agentId) exist.
  - AgentSnapshotPayload carries cwd and optional workspaceId; WorkspaceDescriptorPayload carries branch,
    baseBranch, workspaceKind, title; checkoutPrStatus(cwd) returns number, url, title, state,
    headRefName, isMerged, isDraft, mergeable, checks, reviewDecision.
  - A send resumes a closed agent and unarchives an archived one (research §Question 3).
  - The tick already lists open PRs with number,title,body,headRefName (src/host/dispatcher.ts:726).

✓ Source of each run's PR
   Chose: gh on the foreman as factory (its existing login), one `gh pr list --state open
   --json number,title,url,author,isDraft,headRefName` per repository, concurrent with the target
   reads, joined to runs by repository + head branch. Repository: the factory-repository label for a
   dispatched run; else the workspace's project path matching a checkout placed on that target.
   gh failing or timing out → PR info `unknown` with a reason, never "no PR".
   Rejected alternatives:
     - Paseo checkoutPrStatus per agent: one forge round trip per agent per read, from every worker,
       depends on each worker's forge setup. Kept in mind for a later single-agent detail view.
✓ Agents waiting on a permission
   Chose: a third acting tool, `answer_permission { target, agent, request, decision: allow|deny,
   message? }` (Paseo respondToPermission; allow once only, never updatedPermissions/"allow always");
   stuck_agents gains each request's ID; send_prompt refuses a needs_input agent, pointing at
   answer_permission, or stop_agent then send_prompt. Logged like the others: request ID, decision,
   message length + SHA-256.
   Rejected alternatives:
     - steer: the turn is paused inside the tool call; the agent cannot act on steered text until
       the permission is answered (reasoned, not observed live).
     - allow always: writes permission rules into the checkout (research, Paseo 0.20.x).
✓ The "epic finished by hand" gap
   Chose: follow-up issue, filed as yaunder/fffactory#228 (later cleanup).
   Rejected alternatives:
     - fold into this plan: a dispatch-rules change, not an MCP one.

Facts checked (2026-12-21):
  - stuck_agents already returns each pending permission's kind, name, title and detail
    (docs/specs/execution-backend.md §Reading) but not its request ID.
  - @getpaseo/client has respondToPermission(agentId, requestId, {behavior: allow|deny,
    selectedActionId?, message?, interrupt?}); AgentPermissionRequest has id and actions[].
  - factory on every host is logged in to gh (~factory/.config/gh/hosts.yml, credential-delivery D16);
    the tick already runs gh as factory on the foreman host.

## Revisited after the public-foreman plan merged (2026-12-21)

The public-foreman plan (`docs/roadmap/foreman-google-auth/`, epic #237) adds a
second listener: the foreman's private VPC address behind an internet-facing
ALB, authorized by Google Workspace identity alone (anyone in one
`hosted_domain`), beside the unchanged tailnet listener. It scopes itself to
"the same three read-only tools on both" and leaves acting tools out, and it
intends to retire the tailnet listener later
(`TODO(re-evaluate when operators can sign in on the public listener)`).

✓ Auth TODO trigger (revises "when Google auth lands")
   Chose: point it at the public foreman, `TODO(re-evaluate when the public foreman (#237) lands)`, if this epic lands first; #237 replaces the seam and resolves it.
   Rejected alternatives:
     - leave "when Google auth lands": names no tracked work.

✓ Action log identity
   Chose: each line records `identity { kind: "tailnet" | "google_workspace", login }` (tailnet login or Google email) from the start, so #237 adds no log format change.
   Rejected alternatives:
     - bare `login`: ambiguous once two listeners exist.

✓ Read tools across listeners
   Chose: `blocked_work` and the richer `runs_across_workers`/`stuck_agents` are reads like the others and are served wherever the read tools are, both listeners once #237 lands.

✓ Acting tools on the public listener
   Chose: every tool, acting ones included, is served on every listener the foreman has: once #237
   lands, to anyone the public listener accepts (the hosted domain), until the foreman has roles.
   `TODO(re-evaluate when the foreman has roles): serve the acting tools to an operator role alone`.
   Accepted risk: send_prompt can tell an agent to run any command on a worker with that worker's
   credentials (gh token, instance role), so every accepted user can. The action log, with each
   line's identity, is the control until roles exist.
   Rejected alternatives:
     - tailnet listener only: blocks #237's plan to retire the tailnet listener; the user wants every tool open.
     - an operator email list in factory.json: a field #237 declined; roles are the intended shape.

## Revisited by the foreman-public-hardening plan (2026-12-23)

The foreman-public-hardening plan (`docs/roadmap/foreman-public-hardening/`,
epic #250, [decision 0005](../../decisions/0005-foreman-roles.md)) gives the
foreman roles, so the accepted risk above no longer holds.

✓ Acting tools on the public listener (revises the choice above)
   Now: the foreman serves each caller by role. A reader, every admitted caller by default, is served
   the four reads; an operator, a tailnet login factory.json's `foreman.operators` names, also the three
   that act. Every caller on the public listener is a reader. The roles marker is resolved;
   the deferrals are 0005's (an approver role, a public caller as operator).

✓ Action log contents (extends the choice above)
   Now: every call is logged, reads and refusals included, each line with the caller's identity and
   role (log version 2); the foreman rotates it at 10 MiB, keeping four. Text is still length and
   SHA-256 alone.
