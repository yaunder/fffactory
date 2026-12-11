# Plan: foreman-remote-dispatch

Level: L1 · Stack: typescript · Roadmap: docs/roadmap/factory-foreman (phase 5)

## Phase 1 — Understanding

_Accepted 2026-12-10: the user continued under /fff:autopilot without amending it._

**Problem.** The foreman can see every worker (phase 4) but can launch work only on its own
host. Its dispatcher (`host dispatch run`, on the foreman's host's Paseo schedule) is local
throughout: placement comes from the host's own manifest, capacity and the duplicate check come
from the local backend, preparation (repository sync, adoption check, clean checkout at
`origin/BRANCH`) runs on local checkouts, and `startRun` drives the local `paseo` CLI. A second
worker therefore adds no capacity, and a repository placed only on another worker is never
dispatched. Phase 5 makes the foreman's tick launch on any target.

**Who benefits.** The operator: adding a worker adds capacity, and the foreman can run on a
node that holds no repositories.

**What exists.**
- `DispatchTarget` (`src/host/dispatch-target.ts`) has only `runs()`; its doc comment reserves
  `startRun` for phase 5. `paseoRemote` (`src/host/paseo-remote.ts`) reads with the target's
  password over `ws://<hostname>:6767/ws`. `@getpaseo/client` 0.20.3 has `agents.create` with
  `cwd`, `worktree: {mode: "branch-off", newBranch, base}`, `labels`, `prompt`, `config.provider`
  and `modeId`, and `workspaces.create` with a worktree `source` (`branchName`, `baseBranch`)
  whose handle creates agents in it. It also has `terminals`. (Task 2 found 0.20.3 renames the
  branch `agents.create`'s `worktree` makes; the launch uses `workspaces.create` then the
  workspace's `agents.create`, as `paseo run` does: decisions.md ✓ How a remote run is launched.)
- The foreman's configuration (`/etc/fffactory/foreman.json`) has targets with their key,
  hostname, password ARN and lanes, but **no repositories and no checkout paths**. Placement
  reaches a host only through its own manifest (`/var/lib/fffactory/repositories.json`).
- Preparation needs the host's own release scripts, manifest, checkouts, and `git` and `gh`
  as `factory`. The adoption check only bare-fetches the remote, so it needs no checkout.
- No host-to-host channel exists except Paseo's 6767. The documented tailnet policy is
  tag→tag on tcp:6767 only, with SSH accepted from the operator only. Every host has the
  same tag.
- The GitHub credential is factory-wide. It is delivered to every declared host as
  `factory`'s `gh` login, unless `interactive_logins` names `github`.
- `hosts[]` completeness requires `instance_type`, `root_volume_gib`, `lanes` and
  `paseo_password_secret`. `repositories` is optional, and `lanes` 0/0 is valid.
- The pickup marker's `worker=` holds the dispatching host's key. Nothing reads the pairs
  back; the author's login alone makes a comment a hold.
- Apply's dispatch gates (`worker_release`, `github_credential`, `repository_sync`,
  `ffflow_adoption`, `paseo_health`) judge the foreman's host alone, against its own placed
  repositories.

**In scope.** The foreman's tick reads every target and launches on any of them:
- the foreman is told each target's placed repositories;
- `startRun` on the dispatch-target port and its Paseo adapter;
- worker-side preparation as a fixed operation invoked remotely;
- target choice among the workers placing a repository;
- capacity per target per lane;
- the duplicate check across targets;
- the pickup marker naming the target;
- what an unreadable target means for a tick;
- apply's dispatch readiness across targets;
- a host that runs only the foreman.

Specs: foreman, dispatch, execution-backend, instance-configuration (plus host-protocol and
plan-apply as touched).

**Out of scope.** Moving the tick off the Paseo schedule, and removing `host dispatch run`, the
skill and the trigger (phase 6). Factory-wide caps. MCP act tools. A brain beyond today's
rules. Managing tailnet policy. Narrowing the host role's secret access (#64).

**Constraints.** No worker bootstrap change and no new activator word. Passwords are never
logged, printed or passed as arguments. The foreman never takes the factory-wide lock or
mutates infrastructure. An unreadable target is never a free slot or "no duplicate". `main`
stays usable: a one-worker factory keeps dispatching, by the same path as any other (amended
2026-12-11 from "exactly as today", which contradicted decisions.md §The foreman's own host:
its unreadable tick now skips, and its preparation goes through the port). Paseo stays pinned
at 0.20.3.

**Success.** A ready epic whose repository is placed only on worker B is launched on B by a
foreman on worker A, and also by a foreman on a node with no repositories. A duplicate is never
launched across workers. Tests cover target choice, remote preparation and per-target capacity.

## Phase 2 — Architecture / Approach

_All decisions resolved in decisions.md (autopilot). Remote preparation is low confidence and
its first task is a spike._

The tick stays `host dispatch run` on the foreman's host's Paseo schedule. It no longer reads
its own host. It reads the foreman's configuration (repositories, targets, lanes), runs each
repository's adoption check on its own host, and reads every target through the
dispatch-target port: one path, its own host included. Today's readiness rules choose the work.
For each ready item, a pure rule picks the target: placed there, read, and a free slot in the
lane, most free first, ties in `hosts[]` order. The foreman asks that target to prepare through
its Paseo daemon (a terminal, in the registered checkout's workspace, running the fixed
`fffactory host dispatch prepare ALIAS --json --hold` as `factory`, which holds after its
document until the foreman, having read it from a wide capture, kills it; the port takes the
configuration's repository record, whose path finds the checkout; amended 2026-12-11). Once it
is prepared, the foreman launches through the same daemon
(`paseo run`'s two requests: `workspaces.create`, a branch-off worktree on the run's branch from
`origin/BRANCH`, then that workspace's `agents.create` with today's labels, invocation and agent
settings; amended 2026-12-10) and posts the pickup comment, naming the target. A refusal tries the next
candidate. An unreadable target offers no slot, and skips any work whose repository it places.

Hexagonal mapping (L1):

| Concern | Layer | Where (indicative) |
| --- | --- | --- |
| The foreman told every placed repository and each target's keys (`foremanTargetsOf`, `ForemanConfiguration`) | domain (pure) | `src/domain/host-projection.ts`, `src/domain/foreman.ts` |
| Target choice, per-target capacity, duplicates across targets, the unreadable-target skip, the summary per target | domain (pure) | `src/domain/dispatch-policy.ts` |
| The dispatch-target port: `runs`, `prepare`, `startRun` | host (port) | `src/host/dispatch-target.ts` |
| Remote launch (`workspaces.create`, then the workspace's `agents.create`) and remote preparation (a Paseo terminal) | host (driven adapter) | `src/host/paseo-remote.ts` |
| `host dispatch prepare ALIAS --json [--hold]`: sync, clean checkout, fetch, at `origin/BRANCH`; held after its document until killed | host (worker side) | `src/host/dispatcher.ts` (its `prepared`, extracted) + `src/cli/commands/host.ts` |
| The tick across targets | host (use case) | `src/host/dispatcher.ts` |
| Adoption over the foreman's repositories (activator's `dispatch adoption`, unchanged word) | host + application | `src/host/dispatch.ts`, `src/application/apply-dispatch.ts` |
| A host that runs only the foreman | docs | instance-configuration, MACHINE_ONBOARDING |

## Phase 3 — Path

Rough cut for /fff:plan-breakdown. Each step is one commit and ships its spec delta.

1. **The foreman told placement.** The projection's and the configuration's `repositories`,
   each target's `repositories`. Specs: foreman §What the foreman is told, §Its configuration;
   host-protocol fixture.
2. **Remote launch.** `startRun` on the dispatch-target port, through `agents.create` with
   today's labels, branch-off worktree, provider/model and mode. First, prove that
   `agents.create`'s labels and worktree match the CLI's launch. Specs: execution-backend
   §Reading a remote target (becomes remote target). Amended 2026-12-10: the proof failed for
   `agents.create` with `worktree` (0.20.3 renames its branch); the launch is `paseo run`'s own
   two requests, `workspaces.create` then the workspace's `agents.create`, proved field for field.
3. **The worker-side prepare operation.** `host dispatch prepare ALIAS --json`, extracted from
   the dispatcher's `prepared`. Specs: host-protocol, dispatch.
4. **Remote preparation.** `prepare` on the port through a Paseo terminal. First, the spike:
   terminal create, capture and detecting its end. If it fails, stop and re-plan. Specs:
   execution-backend. Depends on 3. Amended 2026-12-11: the spike's capture failed (0.20.3
   discards an ended command's terminal and screen); the re-plan adds `--hold` to task 3's
   command, which holds after its document until killed (5 minutes at most), and `prepare` takes
   the configuration's repository record, reads the document from a wide capture, and always
   kills the terminal. Confirmed against a local 0.20.3 daemon; a worker stays
   `@unverified-intent`.
5. **Choosing a target.** Pure rules: candidates, most free slots, ties, fallback order,
   duplicates across targets, the unreadable skip, the summary per target. Specs: dispatch
   §Capacity.
6. **The tick across targets.** The dispatcher reads the foreman's configuration, runs
   adoption locally, reads every target, chooses, prepares and launches remotely, and the
   marker names the target. Its tests reproduce the roadmap's success: B launched by a foreman
   on A and by one on a node with no repositories, and no duplicate across targets. Specs:
   dispatch §The dispatcher, §The pickup comment, foreman. Depends on 1, 2, 4, 5.
7. **Adoption across targets.** `dispatch adoption` over the foreman's repositories, and the
   gate's words. A foreman-only host's gates pass. Specs: dispatch §Gate matrix, plan-apply.
   Depends on 1.
8. **A host that runs only the foreman; docs.** instance-configuration and MACHINE_ONBOARDING
   (placing the foreman on a node with no repositories); the design's phase 5 questions
   answered; the projection `lanes` TODO. Depends on 6, 7.

Natural parallelism: 1, 2, 3 and 5 are independent; 4 follows 3; 7 follows 1.
