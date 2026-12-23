# Plan: foreman-acting-tools

Level: L1 · Stack: typescript · Capture: github-issues

## Phase 1 — Understanding

Trigger: on the deployed factory, dispatch skipped epic #270 with
`task #272 has open PR #273` while builder-1's lanes read busy 0. The operator
has no way, through the foreman's MCP, to see what is holding the work or to act
on the agent behind it (stop it, or tell it to clean up).

Current spec: the foreman's MCP serves three read-only tools
(`runs_across_workers`, `stuck_agents`, `dispatch_status`); "No tool acts"
(docs/specs/foreman.md §The MCP surface). Acting tools are explicitly out of
scope in docs/designs/factory-foreman.md, and the authorization seam carries
`TODO(re-evaluate when the foreman's MCP gains a tool that acts ...)`.

Problem (confirmed 2026-12-21): when dispatch skips work, the operator cannot
see through the foreman's MCP which run or PR holds it, nor act on the agent
behind it. Goal: make blocked work explainable and actionable from the MCP —
attribute each skip to the run/PR responsible, and let the operator send a
prompt to, or stop, any agent the foreman can see on any target.

Out of scope: archiving or deleting agents (dispatch's duplicate check relies on
finished agents staying listed); ticking or pausing dispatch; replacing tailnet
authorization (Google auth is being built separately).

## Phase 2 — Architecture / Approach

Three capabilities, each over the existing foreman → target seam
(`DispatchTarget`, `src/host/dispatch-target.ts`), which stays the only path
from the foreman to a worker's Paseo.

### A. Runs say where they work

`Run` gains its workspace, when Paseo reports one: `branch` and `base`
(Paseo agent snapshot `workspaceId` → `fetchWorkspaces` descriptor `branch`,
`baseBranch`; one extra list per read, inside the same budget). An agent with no
workspace, or a workspace with no branch, carries none — never a guess.
`runs_across_workers` and `stuck_agents` show it, with the open PR whose head is
that branch: the foreman asks gh, as `factory` with its existing login, one
`gh pr list --state open` per repository (`number,title,url,author,isDraft,
headRefName`), concurrent with the target reads and within the same budget, and
joins by repository and head branch. A run's repository is its
`factory-repository` label, else the placed checkout its workspace's project
path is. gh failing or timing out makes PR info `unknown` with its reason,
never "no PR". `stuck_agents`' pending requests also gain their request ID.

| Concern | Layer | Where |
| --- | --- | --- |
| `Run.workspace` | domain | `src/domain/control-plane.ts` / run types |
| Reading workspaces with agents | host (driven adapter) | `src/host/paseo-remote.ts` |
| Joining runs to PRs | domain (pure) | `src/domain/foreman.ts` |
| Listing open PRs per repository | host | `src/host/foreman-read.ts` (gh as `factory`) |

### B. Skips say what holds them

Each skipped entry in the tick's summary (stdout, `last-tick.json`) keeps its
`reason` text unchanged and gains an optional structured `blocker`:

- `pull_request`: number, head branch, URL, author, draft — for
  `task #N has open PR #P` (the PR list adds `url,author,isDraft` to its fields);
- `run`: target and run ID — for `existing dispatched agent`;
- `branch`: the remote branch — for `remote branch epic/N already exists`;
- none for the rest (dependency, lane full, adoption...).

Additive: `parseLastTick` reads the summary's shape, not each entry, so the
record's protocol version stays. A new read and tool, `blocked_work`, answers
the last tick's skipped work, each blocker joined to the run(s) whose branch is
its branch, on any target. `dispatch_status` is unchanged apart from carrying
the richer skips it already relays.

| Concern | Layer | Where |
| --- | --- | --- |
| `Blocker` on `Skipped`, set by the readiness rules | domain (pure) | `src/domain/dispatch-policy.ts` |
| PR list fields | host | `src/host/dispatcher.ts` |
| `blockedWork` join | domain (pure) | `src/domain/foreman.ts` |
| `blocked_work` tool | host (driving adapter) | `src/host/foreman-server.ts` |

### C. Tools that act

`DispatchTarget` gains `sendPrompt(runId, text)`, `stop(runId)` and
`answerPermission(runId, requestId, answer)`; the Paseo adapter maps them to
`sendAgentMessage(id, text, { activeTurnBehavior: "queue" })`,
`cancelAgent(id)` and `respondToPermission(id, requestId, { behavior: allow }
| { behavior: deny, message? })` — never `updatedPermissions` — each within
the target's budget, answering `done` or `failed`/`unknown` in fffactory's
words, never Paseo's.

Three MCP tools, `readOnlyHint: false`:

- `send_prompt { target, agent, text }` — refuses an agent in `needs_input`:
  answer its request with `answer_permission`, or `stop_agent` then send;
- `stop_agent { target, agent }`;
- `answer_permission { target, agent, request, decision: allow|deny, message? }`
  — refuses a request ID the agent is not waiting on.

Each:

1. is authorized by the existing seam (a user's device; tagged nodes refused);
   the seam already hands the tool the accepted login;
2. reads the target afresh and refuses an agent not listed there (any agent,
   dispatched or not), an unknown target, or an unreadable one;
3. acts, then appends one line to the action log
   (`/home/factory/.local/state/fffactory/foreman-actions.jsonl`): time,
   `identity { kind: tailnet | google_workspace, login }`,
   tool, target, agent, outcome; for a prompt its length and SHA-256, for an
   answer its request ID, decision and message length and SHA-256 — never
   any text. A log it cannot write is said in the answer; it never undoes the act.

Every tool, read or acting, is served on every listener the foreman has. Once
the public foreman (#237, `docs/roadmap/foreman-google-auth/`) lands, that is
anyone its Google rule accepts, until the foreman has roles:
`TODO(re-evaluate when the foreman has roles): serve the acting tools to an
operator role alone`. Until then the action log is the control. If this epic
lands before #237, the authorization TODO's trigger becomes `when the public
foreman (#237) lands`; #237 replaces the seam and resolves it.

`stop_agent` cancels the agent's turn (it ends `finished`); it never closes,
archives or deletes it, so dispatch's duplicate check keeps seeing it.

| Concern | Layer | Where |
| --- | --- | --- |
| Port methods | host port | `src/host/dispatch-target.ts` |
| Paseo send/cancel | host (driven adapter) | `src/host/paseo-remote.ts` |
| Action record, its text and validation | domain (pure) | `src/domain/foreman-action.ts` (new) |
| Appending the log | host | `src/host/foreman-actions.ts` (new) |
| Tools, login from the seam | host (driving adapter) | `src/host/foreman-server.ts`, `src/host/peer-identity.ts` |

### Specs and docs that change

- `docs/specs/foreman.md`: §The MCP surface (tools that act, `blocked_work`,
  the log, every tool on every listener, the roles TODO), §Authorization
  (TODO trigger → "when the public foreman (#237) lands"), §The three reads →
  four.
- `docs/specs/execution-backend.md` §A remote target: workspace read, sending, stopping.
- `docs/specs/dispatch.md` §The dispatcher: blockers on skips, PR fields.
- `docs/designs/factory-foreman.md`: move "answering prompts" out of Out of scope
  (sending, stopping and answering permissions ship; ticking and pausing still out).
- `MACHINE_ONBOARDING.md` step 13: the operator's client can now act.

## Phase 3 — Path

Rough cut; `/fff:plan-breakdown` makes the tasks. Each step ships its spec
change and tests in the same PR, red first.

1. **Runs carry their workspace.** Remote adapter reads workspaces with the
   agent list; `Run.workspace { branch, base }`; pending requests carry their
   ID. First red test: a Paseo fake with a worktree agent → its branch on the
   run. Spec: execution-backend §Reading. (Unblocks 3 and 4.)
2. **Skips carry blockers.** `Blocker` on `Skipped` from the readiness rules;
   PR list gains `url,author,isDraft`; summary and `last-tick.json` additive.
   Spec: dispatch §The dispatcher, foreman §The last tick. (Independent of 1.)
3. **Runs show their PR.** Foreman lists open PRs per repository via gh as
   `factory`, joins by repository + branch, `unknown` on failure;
   `runs_across_workers` and `stuck_agents` show branch and PR. Spec: foreman
   §The reads. (After 1.)
4. **`blocked_work` read and tool.** Last tick's blockers joined to runs on any
   target. Spec: foreman §The reads, §The MCP surface. (After 2 and 3.)
5. **Port acts.** `sendPrompt`, `stop`, `answerPermission` on `DispatchTarget`
   and the Paseo adapter, with their refusals and budget. Spec:
   execution-backend §A remote target. (After 1, for request IDs.)
6. **Action log.** Record type, text and validation (domain); appending as
   `factory` (host); the seam hands on the peer's login. Spec: foreman
   §Authorization, new §The action log. (Independent.)
7. **The three acting tools.** `send_prompt`, `stop_agent`,
   `answer_permission` over 5 and 6; listed-agent and needs_input refusals; TODO
   trigger → "when the public foreman (#237) lands"; roles TODO; design doc and
   MACHINE_ONBOARDING step 13 updated. (After 5 and 6.)

Natural epic: one, "Foreman phase 7 — the operator acts on agents", 7 tasks.
Release (a version bump and tag) stays a separate, user-requested step.

Follow-up outside this plan: yaunder/fffactory#228.

Coordination with the public foreman (#237): no hard dependency. Both edit
`src/host/foreman-server.ts` and `src/host/peer-identity.ts`; whichever epic
merges second rebases. #237 registers its tools on a second fastmcp server, so
it must register all of this epic's tools there too.

## Captured tasks

Epic #229.

- #230 T1 — Runs report their workspace branch; pending requests carry their ID
- #231 T2 — Skips name what blocks them
- #232 T3 — Runs show their open PR (depends on #230)
- #233 T4 — The `blocked_work` read and tool (depends on #231, #232)
- #234 T5 — The dispatch target can send, stop and answer (depends on #230)
- #235 T6 — The foreman's action log
- #236 T7 — The three acting tools (depends on #234, #235)
