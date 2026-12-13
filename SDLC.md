# Software development lifecycle

The factory is only useful when its machines run a defined workflow. This
document defines that workflow: which stages exist, which
[FFFlow](https://github.com/zerotechdebt/ffflow) skill implements each stage,
where each stage runs, and what gates the transition to the next one. It is the
design record for making FFFlow the execution model of the factory. The
factory side of it ships in `fffactory` releases; remaining work is in
[`docs/roadmap/`](docs/roadmap/).

## Ownership split

Three systems share the lifecycle. Each owns one concern and none duplicates
another's state.

| Concern | Owner | What it owns | What it never does |
| --- | --- | --- | --- |
| Machines | this repository (`fffactory` and its releases) | hosts, runtimes, pinned plugins, repository inventory, verification, and dispatch policy: what may run | define task workflow or hold task state |
| Execution | the execution backend (Paseo today) and the dispatch trigger (the foreman's systemd tick timer) | agents, sessions, worktrees, permissions, timelines; the cadence that starts dispatch | decide what a task must do to be done, or what may run |
| Workflow | FFFlow | planning, capture, the work loop, review discipline, audit | provision hosts or start agents |

Dispatch policy, the trigger and the execution backend are the three peer
parts of the Orchestration layer
([CONTEXT.md §Layers](CONTEXT.md#layers)): the
[dispatch](docs/specs/dispatch.md), [dispatch trigger](docs/specs/dispatch-trigger.md)
and [execution backend](docs/specs/execution-backend.md) specs. fffactory reaches
the backend and the trigger only through their seams, so either is replaceable
by another adapter without changing the workflow below.

The factory previously closed its own repository-contract, task-loop, and
task-state issues as owned by "Paseo and the workflow skills."
FFFlow is the workflow skill set those decisions assumed. The repository
contract is `.ffflow/config.yaml`, the stamped beliefs block in each
repository's `CLAUDE.md`, and its justfile. The task loop is `work-issue` for
one task and `work-epic` for one epic; both run the same discipline of spec,
red, green, spec update, gates, and pull request. Task state is the issue
tracker plus the pull request.

## Stages

| Stage | FFFlow skill | Runs on | Actor | Durable artifact | Gate to next stage |
| --- | --- | --- | --- | --- | --- |
| Roadmap | `plan-roadmap` | laptop | human with agent | `docs/roadmap/<slug>/` in the product repository | zero open decision markers |
| Plan | `plan-chat`, `characterize`, or `audit --plan` | laptop | human with agent | transient plan directory | zero open decision markers |
| Breakdown | `plan-breakdown` | laptop | human with agent | task files in the plan directory | every task has scope, dependencies, acceptance criteria |
| Capture | `plan-capture` | laptop | agent | epic and task issues in GitHub | issues exist with dependency comments |
| Ready | none; a human decision | GitHub | human | `ready` label on the epic issue, or on a standalone task issue | see [Readiness](#readiness) |
| Work | `work-epic`, or `work-issue` for a standalone task | factory host | agent the execution backend hosts | branch, commits, pull request | level-appropriate gates pass, PR opened |
| Review and merge | none; GitHub review | GitHub | human | merged pull request | human approval |
| Audit | `audit` | laptop or host | agent | audit findings, optionally a plan | above-threshold findings become plans |

Two rules follow from the table and are factory invariants:

- **Hosts consume captured issues only.** Planning is a laptop activity for
  now. A plan is durable only once captured, so a host never depends on plan
  state that lives in a laptop's temporary directory. Planning on hosts is on
  the deferred list.
- **Nothing in the factory merges.** FFFlow's work skills stop at the pull
  request. The dispatcher stops at the pull request. Merge is a human action
  in GitHub.

## Readiness

FFFlow's capture stage deliberately performs no status transitions. The factory
therefore needs its own signal for "identified as ready for development." The
convention is:

1. A human applies the `ready` label to an epic issue, or to a standalone
   `ffflow-task` issue that belongs to no epic. This is the decision point and
   it happens after planning, on a laptop. Labeling an epic's individual task
   issues is not part of the first cut; see [Execution units](#execution-units).
2. The dispatcher only acts on a `ready` epic when every task issue under it
   is open with no open pull request, no `epic/<id>` branch already exists,
   every dependency of the epic's tasks that lives outside the epic is closed,
   and no comment by dispatch's own GitHub login carries its pickup marker. It
   only acts on a `ready` standalone issue when no open pull request names
   it, every issue it depends on is closed, no run dispatch launched for it
   exists, and no such pickup comment holds it. These checks are computed at
   dispatch time and stop the factory from double-running work.

Removing the label withdraws the item from the queue. A person sets the label;
the only state the factory adds to the tracker is the dispatcher's pickup
comment, and deleting it is how a person lets dispatch pick the work up again
([Dispatcher](#dispatcher)).

## Execution units

`work-epic` is the first dispatch unit: one epic, one branch, one squashed
commit per task, one pull request. It is already how work is started
interactively today, and it runs correctly inside the execution backend's
worktree because it never creates a worktree of its own. Dispatching at the
epic granularity also matches how planning produces work: `plan-capture`
writes one epic per plan or phase, so `ready` on the epic is one label per
unit of planned work.

`work-issue` is the second dispatch unit, for standalone issues only: a
`ready` `ffflow-task` issue with no `epic-*` label, one issue, one branch, one
pull request, in its own dispatch lane so it never waits on an epic
([dispatch §The dispatcher](docs/specs/dispatch.md#the-dispatcher)). FFFlow
0.5.0's integration surface does not yet cover `work-issue` unattended, so the
factory relies on its interactive behavior until it does (the spec's TODO).
Dispatching a single task out of an epic is deferred: one pull request per
task changes how readiness, dependencies between tasks, and per-task review
compose, and that logic should be agreed with the upstream maintainer before
the factory encodes it.

Stacked epics, where epic two branches off epic one's branch while that pull
request awaits merge, are not dispatched. FFFlow 0.5.0's `work-epic` supports
them with `--base <branch>`, and otherwise starts from `branches.trunk` and
targets `branches.pr_base`; the dispatcher passes no `--base` and starts each
epic from the repository's declared branch
([dispatch §The dispatcher](docs/specs/dispatch.md#the-dispatcher)).

## Worktree ownership

Two worktree conventions exist: the execution backend creates worktrees under
its own workspace roots (Paseo's are under `~/.paseo/worktrees`), and FFFlow's
`work-fanout` creates `worktrees/<task-id>/` inside the project root.

On factory hosts, **the execution backend owns worktrees.** Every unit of work
runs as a top-level agent the backend starts in a fresh worktree it creates,
branched off the repository's declared branch
([execution backend §Start](docs/specs/execution-backend.md#start)). fffactory
learns where those worktrees live only from the backend's layout
([§Layout](docs/specs/execution-backend.md#layout)). FFFlow skills run inside
that worktree and never create nested worktrees. Consequences:

- `work-fanout` is not used on hosts until it gains an executor that starts
  runs through the execution backend instead of in-session subagents.
  Parallelism comes from the dispatcher starting several runs, not from one
  agent forking itself.
- Each unit of work has its own timeline, permission queue, activity signal,
  and kill switch in the execution backend. A stalled unit is visible from any
  enrolled client.

## Dispatcher

The dispatcher is the piece that makes the factory pull work rather than wait
for a human to type a command. It is deliberately small:

- The dispatch trigger on the foreman's host, a systemd timer, runs one tick
  of the release's own `fffactory host foreman tick` on a fixed interval, with
  no agent or model session per tick
  ([dispatch trigger](docs/specs/dispatch-trigger.md),
  [foreman §The tick](docs/specs/foreman.md#the-tick)).
- The tick lists `ready`
  issues across every repository some worker places, applies the readiness
  checks, counts the agents it started that are still working or waiting on
  a person in each dispatch lane of every worker (read through the foreman's
  port to each worker, whose execution backend's agents it translates, never
  reading a backend's status itself), and starts new agents only into a free
  slot of a worker placing the work's repository; a worker it cannot read
  offers no slot.
- The chosen worker prepares its checkout, and its execution backend starts
  each new agent in a fresh worktree off the repository's declared branch with
  an initial prompt of
  `/fff:work-epic <id>` for an epic, or `/fff:work-issue <n>` for a standalone
  issue. Dispatching a single task out of an epic waits until the task-level
  logic is agreed upstream.
- Right after it starts an agent, the dispatcher comments on the work's issue
  with a hidden marker; that comment, by dispatch's own GitHub login, holds the
  work until a person deletes it
  ([dispatch §The pickup comment](docs/specs/dispatch.md#the-pickup-comment)).
  It is the dispatcher's only GitHub write: it never merges, never
  force-pushes, never deletes worktrees, and never closes, labels or edits
  issues. Cleanup after merge is a separate reviewed policy, matching the
  repository synchronization precedent.

The cap is per lane on each host: an `epic` lane and an `issue` lane, each
with the slots that host's `hosts[].lanes` declares in factory.json,
0 keeping it off that kind of work
([dispatch §Capacity](docs/specs/dispatch.md#capacity)). The dispatcher
depends on the trigger, the execution backend's worktree isolation and the
FFFlow plugin, all pinned in the release (Paseo in
`assets/steps/control-plane/versions.env`, FFFlow in
`assets/steps/plugins.json`). The PR-checkpoint protocol inside `work-issue`
is session-local and pauses only once a session has created two pull
requests, while `work-epic` and a dispatched `work-issue` each open exactly
one, so an agent started by the dispatcher never hits the checkpoint.
`work-epic` does stop and ask on unexpected state such as an existing branch
or a task without acceptance criteria. `work-issue` resumes on an existing
branch, but stops and asks on a task without its spec back-link, an open
dependency, new questions once it has read the spec, or no `origin/<trunk>`.
The readiness checks above are designed to make those stops rare, and when
one happens it surfaces as a permission request or question in the execution
backend that any enrolled client can answer.

The factory repository is outside the managed work inventory. The
dispatcher is therefore the release's own `fffactory host foreman tick`, and no
skill ships; apply's dispatch stage enables the foreman's tick timer once every
readiness gate passes
([docs/specs/dispatch.md](docs/specs/dispatch.md)). The tick is declared once
in factory.json's `foreman.dispatch`, with its interval and launch settings,
runs on the foreman's host (`foreman.host`) alone, and is off unless `enabled`
is true.
The dispatcher rechecks FFFlow adoption with the release's checker before
considering each repository.

## Fleet conformance

A repository enters factory.json's `repositories` and a host's placement only
after it adopts FFFlow on its declared branch. Apply's repository stage checks
the repository's own `.ffflow/config.yaml` before reporting a checkout ready
or publishing a clone, and leaves an unadopted one untouched; CI validates
only code. The factory does not duplicate the repository's level in its
inventory. Dispatch checks adoption again, as the `ffflow_adoption` gate and
before each run, so a repository whose config has been removed cannot receive
new work ([docs/specs/repositories.md](docs/specs/repositories.md)).

Each operator's factory.json owns its inventory; this repository holds none.

## Recorded decisions

- **Planning happens on laptops.** Hosts consume captured issues. Planning on
  hosts is deferred.
- **Claude Code is the first executor.** FFFlow is a Claude Code plugin. Codex
  remains pinned in the release but has no FFFlow path until upstream adds one.
  Codex compatibility is deferred.
- **Execution-backend orchestration.** Parallelism is one run per unit of
  work, started by the dispatcher through the execution backend, rather than
  in-session fan-out. The backend, Paseo today, is replaceable behind its
  seam (epic [#136](https://github.com/yaunder/fffactory/issues/136)).
- **Dispatch moves to the factory foreman.**
  [Decision 0003](docs/decisions/0003-factory-foreman.md) adopts one foreman
  per factory as the sole dispatch authority, with workers as its dispatch
  targets ([design](docs/designs/factory-foreman.md)). Its tick dispatches
  across every worker ([#210](https://github.com/yaunder/fffactory/issues/210)),
  run by a systemd timer on the foreman's host since phase 6, which removed the
  dispatch skill and its Paseo schedule
  ([#221](https://github.com/yaunder/fffactory/issues/221)).
- **`ready` label on epics and standalone issues as the human gate**, with
  computed branch, open-PR, and dependency checks at dispatch time. Epics are
  dispatched with `work-epic`, standalone issues with `work-issue`.
  Dispatching an epic's single tasks waits on a conversation with the upstream
  maintainer about how that logic should work.
- **Factory instances are separate from factory code.** A factory instance is
  one user-owned `.fffactory/factory.json`, selected with `--instance PATH`,
  `FFFACTORY_INSTANCE`, the nearest `.fffactory/factory.json` or
  `~/.fffactory/factory.json`. It pins the one `fffactory` release that may
  plan or change the factory; reviewed releases are the factory code, and
  commands refuse to act without a valid instance. CI exercises only the code
  in this repository and reads no AWS account or factory state.
  [Decision 0002](docs/decisions/0002-fffactory-v2.md) records this; it
  supersedes [decision 0001](docs/decisions/0001-factory-instance-configuration.md)'s
  four-file instance.
- **The factory repository adopts FFFlow at L1** (`.ffflow/config.yaml`) for
  its v2 development. It stays outside the managed repository inventory; the
  dispatcher ships in the release rather than coming from a managed primary
  checkout.
- **Consume upstream, contribute upstream.** The plugin is pinned to an
  upstream commit. Factory needs are proposed to the upstream maintainer as
  pull requests. There is no Yaunder fork.
- **The compound engineering loop is deferred** until a consolidated
  end-to-end flow exists. It then feeds `audit --plan` with session-derived
  findings.

## Relationship to upstream FFFlow

One change is needed upstream for the full model. It is to be proposed as a
pull request to upstream FFFlow, and is recorded here so the factory remembers
what it needs and why:

1. **Executor cartridge for `work-fanout`.** The default keeps
   today's in-session subagent behavior. A `paseo` executor starts each task
   as a top-level Paseo agent in its own worktree. The final report format is
   unchanged.

It is additive to the first cut, which dispatches epics with `work-epic` as
FFFlow 0.5.0 ships it. That release already has `--base <branch>` for stacked
epics and the `branches.trunk` and `branches.pr_base` branch model; a
start-only option, for a repository whose declared branch differs from its
`pr_base`, may be a further request (the dispatch spec's TODO). How task-level
dispatch with `work-issue` should treat readiness and inter-task dependencies
is a conversation to have upstream before the factory encodes any of it.
Standalone issues are dispatched with `work-issue` already; adding it to
FFFlow's integration surface for unattended use is a smaller request.

## Deferred

The SDLC milestone that delivered the first cut is closed history;
remaining factory work is planned in [`docs/roadmap/`](docs/roadmap/). The
upstream contributions in
[Relationship to upstream FFFlow](#relationship-to-upstream-ffflow) unlock
these deferred items, in the order they are likely to be pulled in:

- task-level dispatch with `work-issue`, after the upstream conversation;
- planning on development hosts;
- Codex as an FFFlow executor;
- the compound engineering loop as an audit input;
- worktree cleanup policy after merge.
