# Execution backend

The [execution backend](../../CONTEXT.md#execution-backend) is the mechanism
that hosts and supervises runs on a worker: it starts a coding agent on a work
item in an isolated workspace, reports how its runs are going, and gives a
human a way back into them. Paseo is its first and only adapter. Design:
[portable execution](../designs/portable-execution.md); plan:
[execution-backend abstraction](../roadmap/execution-backend-abstraction/plan.md).

This spec holds what the backend is responsible for, the run contract, the
`ExecutionBackend` contract as it exists today, how the foreman reads a remote
target, and the boundary that keeps
Paseo's behavior inside its adapters: since the epic
[#136](https://github.com/yaunder/fffactory/issues/136), every Paseo
interaction goes through a seam, and only the adapters and their shipped
assets name Paseo's behavior.

## Orchestration's three parts

In the overview's four layers ([CONTEXT.md §Layers](../../CONTEXT.md#layers)),
the execution backend is part of **Orchestration**: hosting a run and
observing it is "tracks how it's going", and its supervision path is how a
human "decides what to do with feedback". Orchestration has three peer parts,
each with its own spec:

| Part | Decides | Spec |
| --- | --- | --- |
| Dispatch policy | what may run: eligibility, capacity, duplicates, activation | [dispatch](dispatch.md) |
| Trigger | when the policy runs | [dispatch trigger](dispatch-trigger.md) |
| Execution backend | how a run is started, observed and supervised in an isolated workspace | this spec |

The trigger and the backend vary independently: a Paseo backend with a
worker-local timer for its trigger is a real combination. Keeping the
backend's software installed and healthy is not a part of Orchestration, nor a
layer: it is what fffactory does to every layer, as it pins the harness
([control plane](control-plane.md)).

## Responsibilities

What Paseo does for the factory today, each responsibility with the spec that
holds its behavior:

| # | Responsibility | Part | Today | Behavior |
| --- | --- | --- | --- | --- |
| R1 | Host a run: start a coding agent on a work item in a fresh worktree, with a provider, model, mode and prompt | backend | `DispatchTarget.startRun`, asked by the foreman's tick for every target, its own host's included | [§Start](#start), [§Launching](#launching) |
| R2 | List and observe runs: agent states for capacity, maintenance deferral and removal; the launch history the duplicate check reads | backend | `ExecutionBackend.runs`, read as agents through `host control-plane activity` and `host agents`; from the foreman's host, every target's runs, its own host's included, and what its waiting ones wait on, `DispatchTarget.runs`, for each target's capacity and the duplicate check | [§Inspect](#inspect), [§Reading](#reading) |
| R3 | Isolate workspaces: create worktrees and own their paths | backend | Paseo creates them under `/home/factory/.paseo/worktrees`; `ExecutionBackend.layout` declares that root, which work inspection searches, and Paseo's `config.json`, which the collector never reads | [§Layout](#layout), [host protocol §work inspect](host-protocol.md#work-inspect), [host protocol §The collector step](host-protocol.md#the-collector-step) |
| R4 | Supervise: a human reconnects to a run, inspects it and intervenes | backend | Paseo's clients over Tailscale | [§Connect](#connect) |
| R5 | Trigger dispatch on a cadence | trigger | `DispatchTrigger`, its systemd adapter enabling the foreman's tick timer on its host | [dispatch trigger](dispatch-trigger.md) |
| R6 | Register the placed repositories for supervision | backend | `ExecutionBackend.registerRepositories`, Paseo projects | [§The `ExecutionBackend` contract](#the-executionbackend-contract) |
| R7 | Keep the backend's software healthy: install, configure, authenticate, run the unit, probe health, reload, restart, classify changes, defer maintenance | maintenance | the `ControlPlane` port and its activator actions, which the worker answers through `ExecutionBackend`'s maintenance group; `assets/steps/control-plane/` | [control plane](control-plane.md) |

R1 to R4 are the run contract below. R6 is a convenience the backend offers
supervision. R7 maintains whatever the backend is; the operator-side
`ControlPlane` port keeps its shape whichever backend runs, and its change
names (`paseo-package` and the rest) are the Paseo backend's maintenance
vocabulary.

## The run contract

Four operations, after [portable execution §A small run interface](../designs/portable-execution.md#a-small-run-interface-with-explicit-guarantees).
Their callers never see the backend's own flags or labels: those are the
adapter's. Its workspace layout reaches fffactory only as data
([§Layout](#layout)).

| Operation | The caller supplies | The backend returns | Status |
| --- | --- | --- | --- |
| Start | a launch identity (work kind, repository alias, work item, attempt stamp; its lane the kind's), the checkout and base branch, the branch to create, the workflow invocation, and agent settings (provider, model, mode) | a run handle (the backend's run ID), or a failure in fffactory's words | implemented on a dispatch target: `DispatchTarget.startRun` |
| Inspect | nothing | the runs it holds in fffactory's [agent states](control-plane.md#agent-states), each with whether dispatch launched it, and from a dispatch target the work and lane it was launched for and the workspace branch it works on; unreadable is unknown, never a guess | implemented: `ExecutionBackend.runs`, `DispatchTarget.runs` |
| Connect | a run | an authorized way to observe and intervene in that same run | not on the interface: Paseo's own clients serve it ([§Connect](#connect)) |
| Stop | a run | the run stopped, its workspace and history kept | implemented on a dispatch target as cancelling its turn: `DispatchTarget.stop` ([§Acting](#acting)) |

A run is started only on a dispatch target, through `DispatchTarget`
([§A remote target](#a-remote-target)): the worker's own `ExecutionBackend`
starts none.

`TODO(re-evaluate when a second backend or a stop command needs them)`: add
connect and stop to `ExecutionBackend`. Nothing calls them on a worker today,
and `src/CLAUDE.md` allows no speculative ports, so they are named here and
nowhere in its code; a dispatch target's runs are stopped, sent a prompt or
answered through `DispatchTarget` ([§Acting](#acting)).

The types are `src/domain/run.ts`'s: `RunRequest`, `RunHandle` and `RunStart`;
`Run`, an agent (its ID, fffactory state and `dispatched`) with the work dispatch
launched it for and its lane when the target reports them; `WorkerRuns`, the
runs or why they could not be read; and the launch identity, `LaunchedWork`
(its `WorkKind`, `epic` or `issue`, repository alias, work item) and
`LaunchIdentity` (with its attempt). A launch's lane (`Lane`) is its kind's
own (`laneOf`; [dispatch §Capacity](dispatch.md#capacity)). Two launches are
for the same work when their kind, repository and work item are, whatever
their attempts (`sameWork`), and the runs launched for a work are the
dispatched ones a target reports for it, in any state (`launchedFor`): the
duplicate check's rule. A lane's runs are the dispatched ones a target
reports in it, in any state (`inLane`); a run launched before lanes is in
none. A run read from a remote target also says where it works when the target
reports a branch (`workspace`, a `RunWorkspace`: its branch, and its base and
project when reported, by `runWorkspace`), and in `needs_input` what it waits
on (`waiting`): each `PendingRequest`, its ID (`isRequestId`), kind
(`PendingKind`, `tool` or `question`, `PENDING_KINDS`), name, and its title
and detail when it has them ([§Reading](#reading)); the worker's own backend
leaves both out, with the work and lane. A worker's runs read as its agents (`workerAgents`) are
each run's ID, state and `dispatched`, nothing else. An act on a run answers a
`RunActOutcome`, `done`, or `failed` or `unknown` with fffactory's reason, and
an answer to what a run waits on is a `PermissionAnswer`, allow once or deny
with an optional message ([§Acting](#acting)). The handle carries the backend's run ID
alone: nothing reads the workspace from a started run's handle yet
(`TODO(re-evaluate when a caller reads a started run's workspace)`).

### Start

The foreman's tick ([dispatch §The dispatcher](dispatch.md#the-dispatcher))
asks the chosen target's `startRun` ([§Launching](#launching)) for an epic's
run: the launch identity (its kind, `epic`, so the epic lane, the repository's
alias, the epic's number and the attempt, the UTC stamp `YYYYMMDDTHHMMSSZ`),
the checkout and `origin/BRANCH` as the base, as the target's preparation
answered them, the branch `dispatch/epic-N-STAMP`, the `/fff:work-epic N`
invocation and the foreman's configured provider, model and mode. A standalone
issue's run is asked for the same way: kind `issue`, so the issue lane, the
issue's number, the branch `dispatch/issue-N-STAMP` and the `/fff:work-issue
N` invocation. A failure skips the work for that tick, on no other target
(`the epic's run could not be started on KEY: REASON`, `the issue's ...`), its
slot on that target still taken; the handle's ID is the summary's `agent_id`.

The run is labelled `factory-dispatch=true`, `factory-repository=<alias>`, its
work item's number by its kind (`factory-epic=<number>` for an epic,
`factory-issue=<number>` for an issue), `factory-lane=<lane>` and
`factory-dispatched-at=<stamp>`, by the Paseo adapter's one definition
(`launchLabels`). The labels are how Paseo carries the launch identity and its
lane; no caller sees them. The launch is `paseo run`'s own
([§The same launch as `paseo run`](#the-same-launch-as-paseo-run)): the run the
Python dispatcher started with `paseo run --no-wait --json`, a top-level agent
in a new branch-off worktree workspace from the checkout.

### Inspect

`runs()` answers every run the backend holds in fffactory's states, each with
whether dispatch launched it. The Paseo adapter translates Paseo's statuses
([control plane §Agent states](control-plane.md#agent-states)).
`host control-plane activity` and `host agents`
([host protocol §agents](host-protocol.md#agents)) read every run as an agent
(`workerAgents`). The foreman's tick reads every target's runs once a tick
through `DispatchTarget.runs` ([§Reading](#reading)), its own host's included,
for each target's capacity ([dispatch §Capacity](dispatch.md#capacity)) and
the duplicate check, refusing a duplicate when any run on any target is
launched for the same kind of work, repository and number (`launchedFor`,
`existing dispatched agent`); an unreadable target is unknown, offering no slot
and skipping the work of the repositories it places.

### Connect

A human supervises a run from an enrolled Paseo client over Tailscale
([readiness §Enrollment](readiness.md#enrollment)), which reaches the worker's
daemon directly; fffactory brokers nothing.

## The `ExecutionBackend` contract

The worker has one execution-backend interface, `ExecutionBackend`
(`src/host/execution-backend.ts`), and one place that chooses it,
`executionBackend(system, budgetMs)`, hardwired to Paseo:
factory.json has no backend selector until a second backend is built. Every
command the chosen backend runs falls within the budget its caller gives, from
when it was chosen: a command that would start past it, or outlasts it, has
failed. Its answers are in fffactory's states and words, never the backend's
own status, field, label or output. The interface has four groups:

| Group | Operation | Caller |
| --- | --- | --- |
| layout | `layout()`: the backend's workspace roots and private files, as data; it runs nothing ([§Layout](#layout)) | `host work inspect`, the roots; `host apply`'s `collector` step, the private files |
| registration | `registerRepositories(checkouts)` | `host dispatch reconcile` ([dispatch §Repository registration](dispatch.md#repository-registration)) |
| runs | `runs()`: the worker's runs in fffactory's [agent states](control-plane.md#agent-states), each with whether dispatch launched it, or `unknown` with fffactory's reason ([§Inspect](#inspect)) | `host control-plane activity` (as root), and as `factory` `host agents` |
| maintenance | `install(projection, password)`, `reload()`, `restart()`: each `done`, or `failed` with fffactory's reason | `host control-plane install`, `reload`, `restart` |

The worker endpoints call the seam, never a backend's commands. The
control-plane endpoint (`src/host/control-plane.ts`) keeps what is the
activator's, whichever the backend: the privilege rules (`activity` and the
maintenance actions only as root, `host agents` never as root), the host
projection read from standard input and checked for this worker, and the
password the projection references, read by that reference as root
([control plane §The daemon password](control-plane.md#the-daemon-password)).
It hands the backend the projection and the password, never judged, and
passes its answer on as it is. It chooses the backend within 90 seconds for
the agents (under the CLI's two-minute wait) and two minutes for each
maintenance action. A backend without a daemon answers `reload` and `restart`
with `done`.

### Registration

The checkouts are the absolute paths of the repositories the host's repository
manifest ([repositories](repositories.md), `REPOSITORY_MANIFEST_PATH`) places,
under `/workspace/repos`, in placement order (`placedCheckouts`). A manifest
that is not version 2 JSON, or places a repository it does not hold or one
whose path is not a relative checkout path, is refused in fffactory's words,
never quoted. When registration runs, and what of its result apply reports, is
dispatch's ([dispatch §Repository registration](dispatch.md#repository-registration)).

Given the absolute paths of placed checkouts present on disk,
`registerRepositories` returns a backend-neutral result:

- `backend`: the backend's name, `paseo`;
- `checkouts`: per checkout, its `path` and `state`: `registered` (newly),
  `present` (already), `failed` with a `reason` in fffactory's own words, never
  the tool's output, or `not_applicable` (a backend with nothing to register);
- `changed`: whether any checkout was `registered`.

It only adds: it never deletes, renames or archives a project, and never
reloads or restarts the daemon. With no checkouts it asks the backend nothing.

The result's document, carried by the dispatch inspection, has the keys
`backend`, `changed` and `checkouts` in that order, each checkout `path`,
`state` and, when `failed`, `reason`. Its reader ignores fields it does not
know; an absent document, from a worker whose release predates registration, is
no result, and so is a malformed one (an unknown backend or state, a path
outside `/workspace/repos` or escaping it, a failure without a one-line
printable reason, or `changed` disagreeing with the checkouts), so it never
invalidates the document carrying it.

### Layout

`layout()` answers where the backend keeps what fffactory must know of it on
a worker, as absolute paths (`BackendLayout`):

- `workspaceRoots`: where it creates its workspaces, each with how many levels
  below it one is looked for, in order. The work inspection searches the
  repository root, `/workspace/repos`, 4 levels down, then each of these in
  that order (`workRoots`, [host protocol §work inspect](host-protocol.md#work-inspect)),
  so a workspace is found even when Git no longer lists it.
- `privateFiles`: its own files the log archive's collector must never read,
  such as a password hash. The collector's unit makes `factory`'s credential
  stores inaccessible, then these, each optional, in that order
  (`collectorInaccessible`, [host protocol §The collector step](host-protocol.md#the-collector-step)).

The domain holds no backend's path: its rules take the roots and the files as
input, and the worker endpoints pass them in from the one selection point.
`host work inspect` chooses the backend within its own budget
(`WORK_BUDGET_MS`), and `host apply`'s `collector` step within the step's
timeout; `layout` runs no command, so neither spends any of it. Both run on
the worker, as root, so the layout never crosses the host protocol and no
document changes.

The Paseo backend's layout is `/home/factory/.paseo/worktrees`, 3 levels down,
and `/home/factory/.paseo/config.json`, which holds the daemon password's
hash: the paths both endpoints used before the layout was data, so they search
the same roots in the same order and write the same unit, byte for byte.

The layout still shows through where the factory reads data rather than asks
the backend: Claude names a project's directory under `~/.claude/projects/`
after its working directory, so the archive holds a run's transcripts under
names that encode its workspace path (`-home-factory--paseo-worktrees-…`).
The collector collects them as it finds them
([collector §Sources](collector.md#sources)) and never interprets the name.

### The Paseo adapter

`src/host/paseo-backend.ts` is the only worker code that names Paseo's CLI,
its setup program, its unit, its password's bcrypt cost or its paths. It also
answers the systemd trigger's legacy dispatch schedule (`paseoLegacySchedule`,
[dispatch trigger §The cutover](dispatch-trigger.md#the-cutover)) through the
same auth wrapper. It runs the Paseo CLI only as `factory`, authenticated by
the active release's `paseo-auth.sh`: from root, through `runuser -u factory`
and `env -i` with `factory`'s `HOME` and `PATH` alone; run as `factory`
(`host agents`), the wrapper itself with that same environment. The password
is never one of its arguments. It relies on the contract proved against the pin
([control plane §The Paseo pin](control-plane.md#the-paseo-pin)):

- **Layout.** Its worktrees, `/home/factory/.paseo/worktrees`, 3 levels down,
  and its configuration, `/home/factory/.paseo/config.json` ([§Layout](#layout)).
- **Registration.** `paseo project ls --json`: each checkout whose absolute
  path is a listed project's `path` is `present`; then `paseo project create
  <path> --json` for each checkout not listed, in order: exit 0 is
  `registered`. Listing first keeps a rerun a true no-op (`changed: false`)
  and leaves existing projects untouched. If listing fails (it exits non-zero,
  times out, cannot start, or prints anything but a JSON array of objects each
  with a string `path`), every checkout is `failed` and nothing is created. One
  failed `create` fails only that checkout. The reasons say what fffactory did
  and how it ended: `listing Paseo's projects exited with status 1`, `Paseo's
  project list was invalid`, `registering it as a Paseo project timed out`.
- **Runs.** `paseo ls --global --background`, its list labelled
  `factory-dispatch=true` and `agent inspect` for each running agent,
  translated into fffactory's states
  ([control plane §Agent states](control-plane.md#agent-states)) by the one
  mapping both Paseo adapters call (`paseoAgentState`: a status and how many
  permissions wait; only a running agent's are asked for, `pendingDecides`).
- **Labels.** The launch labels' names (`LAUNCH_LABEL`, `WORK_ITEM_LABEL`)
  and a launch's labels (`launchLabels`), the one definition the remote
  adapter launches with and reads ([§Start](#start)).
- **Maintenance.** `install` hashes the password at Paseo's bcrypt cost and
  sends the active release's `setup-host.sh` the reference and the hash on
  standard input ([control plane §The daemon password](control-plane.md#the-daemon-password));
  `reload` is `paseo daemon reload` as `factory`; `restart` is
  `systemctl restart paseo.service`. A failure is `Paseo setup`, `Paseo
  reload` or `Paseo restart` and how it ended (`exited 1`, `timed_out`), never
  the command's output.

Tested in `tests/domain/repository-registration.test.ts` (the placed checkouts
from a manifest, the result, its document and reader),
`tests/host/paseo-backend.test.ts`, over a scripted runner answering as 0.20.3
prints (the status mapping, each status with and without pending permissions,
and a status it does not know; the exact commands, as `factory` from root and as itself, and their
environment; registration: nothing missing creates nothing and changes nothing,
some missing creates only those, a rerun is a no-op, listing failing fails
every checkout, one create failing fails only it with no Paseo output in its
reason, only `ls` and `create` are ever run; the runs; install, reload and
restart; the budget; the layout, which runs nothing; and the password reaches
no argument, environment, setup input or result),
`tests/domain/run.test.ts` (the launch identity's equality, its kind
included, its lane, `launchedFor`, `inLane`, `workerAgents`, which leaves out
where a run works and what it waits on, the pending kinds, a request ID's
rule, and `runWorkspace`: a branch with its base and project, none without a
printable branch, and a base or project left out unless printable), and `tests/host/control-plane.test.ts`, the endpoint over a
fake backend (`tests/support/fake-execution-backend.ts`): privilege, the projection, the password read, the
budgets it chooses with, and the backend's answers passed on, runs read as
agents. The layout's rules are tested in `tests/domain/work-inspection.test.ts`
(`workRoots`) and `tests/domain/collector-installation.test.ts`
(`collectorInaccessible`, over a backend's own private files), and its callers
over the fake backend, whose layout is Paseo's unless a test gives another:
`tests/host/work.test.ts` (a backend's own root searched at its depth, after the
repository root, and Paseo's not searched for it) and
`tests/host/collector-step.test.ts` (the private files it is given hidden last).

## A remote target

The foreman reaches each dispatch target, every host factory.json declares
([foreman §What the foreman is told](foreman.md#what-the-foreman-is-told)),
over the tailnet: it reads what runs there and what its waiting runs wait on,
prepares a repository's checkout there, starts a run there, and acts on a run
there. It does so through a narrow port of its own, `DispatchTarget`
(`src/host/dispatch-target.ts`), beside `ExecutionBackend` and not on it, whose
layout, registration and maintenance mean nothing remotely: `runs()` answers
the target's runs as `WorkerRuns`, or `unknown` with fffactory's reason, never
an empty list in its place ([§Reading](#reading)); `startRun(request)` takes a
`RunRequest` and answers a `RunStart` ([§Launching](#launching));
`prepare(repository)` takes the foreman configuration's repository record and
answers a `TargetPreparation`: the target's own `prepared` or `refused`, or
`unknown` with fffactory's reason ([§Preparing](#preparing));
`sendPrompt(agentId, text)`, `stop(agentId)` and `answerPermission(agentId,
requestId, answer)` each answer a `RunActOutcome`: `done`, or `failed` or
`unknown` with fffactory's reason ([§Acting](#acting)). The port is a
host-side seam, as `ExecutionBackend` is: the foreman runs on a host as
`fffactory host foreman …`, and host code never imports `application/`.

`dispatchTarget(target, options)` in the same file is the one place a
target's adapter is chosen, given its budget and its password's reader,
hardwired to Paseo's until a second adapter exists
(`TODO(re-evaluate when a second dispatch target adapter is built)`). On a
host, `hostTargets` gives it each call's budget and the password's reader,
`secret-value.ts`'s as `factory` with the instance role alone unless told
another account: the foreman's server and inspection and the dispatcher's
tick ([dispatch §The dispatcher](dispatch.md#the-dispatcher)) reach every
target through it.

Its Paseo adapter, `paseoRemote(target, options)`
(`src/host/paseo-remote.ts`), reaches a `ForemanTarget` (its key, tailnet
hostname and Paseo password reference) with `@getpaseo/client`, pinned
exactly to `PASEO_VERSION`, the Paseo the worker installs
(`assets/steps/control-plane/versions.env`), and needs no Paseo CLI on the
foreman's host.

### Reading

Each `runs()`:

1. reads the target's password by its reference (`paseo_password_secret`)
   through the reader it was given, at that call, and holds it only in memory
   for that one connection, its final line endings dropped as `paseo-auth.sh`
   sends it. On a host the reader is `secret-value.ts`'s, run as the
   foreman's service account, `factory`
   ([foreman §The MCP surface](foreman.md#the-mcp-surface));
2. connects to `ws://<hostname>:6767/ws` (`paseoDaemonUrl`), authenticated by
   that password, the client never reconnecting and logging nothing;
3. lists every agent as `paseo ls --global --background` does: background
   workspaces' included, newest first, in pages of 200, each after the last's
   cursor, until the daemon names no next one;
4. lists every workspace once, background ones included, as the client's own
   `findWorkspace` asks (`fetch_workspaces_request` with `includeBackground`),
   in pages of 200 the same way;
5. closes the connection.

The whole read, the password's included, falls within the budget the adapter
was made with, from when it starts. Each agent is a `Run`: its ID, its state
by the one mapping the worker's adapter uses (`paseoAgentState`, from its status
and how many permissions wait on it), and `dispatched` when its
`factory-dispatch` label is `true`. A dispatched run carries its work when its
labels name it, `factory-repository` and exactly one of `factory-epic` and
`factory-issue` with a positive number, and its lane when `factory-lane` is
`epic` or `issue`; a run launched before lanes has no lane, and a run dispatch
did not launch has neither. It reads the labels from each agent, which
0.20.3's snapshot carries, so one list answers every run.

A run carries its workspace, `workspace`, when Paseo reports one with a
branch: the agent snapshot's `workspaceId` joined to the workspace list's
descriptor of that ID, as `runWorkspace` (`src/domain/run.ts`) reads it:

| Field | From the workspace descriptor |
| --- | --- |
| `branch` | `branch`: printable ASCII without blanks, at most 200 characters (`printableBranch`) |
| `base` | `baseBranch`, the ref a worktree was made from, by the same rule; absent when Paseo reports none, as for a checkout's own workspace |
| `project` | `projectRootPath`, the registered checkout: an absolute path of printable ASCII (`printablePath`); absent otherwise |

An agent with no `workspaceId`, one whose workspace the list does not hold,
and one whose workspace has no branch, or one that is not printable, carries no
workspace: never a guess. A base or project that is not printable is left out
and the branch kept. A launched run reads back on the branch its launch named,
off its base ([§Launching](#launching)). The workspace list is read only once
the agent list was, within the same budget; the client gives it no timeout of
its own but its 60-second default, so a list hanging past that under a longer
budget is `could not be read` rather than `timed out`. A workspace list that
fails or is invalid makes the whole read `unknown`, never runs without their
workspaces.

`@unverified-intent`: a workspace's `branch` is taken for the branch its
worktree is on now, not the one it was created on. A dispatched run's worktree
starts on `dispatch/KIND-N-STAMP` and its agent creates `epic/N` or `issue/N`
there ([dispatch §The dispatcher](dispatch.md#the-dispatcher)), whose pull
request is headed by that branch, so the foreman's join of a run to its pull
request and blocked work's holders
([foreman §A run's open pull request](foreman.md#a-runs-open-pull-request))
hold only if it is. Not verified for 0.20.3. Its protocol's descriptor
carries `branch` beside `gitRuntime.currentBranch` and defines neither; the
pinned client's descriptors for a daemon without workspace lists set
`gitRuntime.currentBranch` alone, from the checkout's current branch
(`@getpaseo/client` `connection/legacy-workspaces.js`); the research probed no
worktree launch ([research §Verdict](../research/paseo-0.20.x.md#verdict))
and read only a checkout's own workspace, on `main`
([§A command in a terminal](../research/paseo-0.20.x.md#a-command-in-a-terminal-for-remote-preparation)).
A 0.13.2 daemon, not the pinned release, keeps a workspace's recorded `branch`
the worktree's current one, reconciled at start and at a five-minute rescan
(`workspace-registry-model.js` `reconcileWorkspacePlacement`): a worktree it
created on its own branch, switched by its agent to `epic/229`, was recorded
`epic/229` on 2026-12-22. Its descriptor carries no `branch` at all, so this
says nothing of 0.20.3's. Not yet: a 0.20.3 worktree workspace's `branch` read
after its agent switched branches.

The pinned client asks the daemon for its workspace list only when the daemon
announces `workspaceMultiplicity`, as every daemon since 0.1.97 does;
otherwise it makes one of agents in its place, on no branch.

A run in `needs_input` says what it waits on, `waiting`, each pending
permission of the daemon's snapshot in order as a `PendingRequest`:

| Field | From the pending permission |
| --- | --- |
| `id` | its ID, so a later answer can name it: printable ASCII without blanks, at most 256 characters (`isRequestId`), or the list is invalid |
| `kind` | `question` for a question; `tool` for anything else Paseo asks to approve (a tool, a plan, a mode) |
| `name` | its name: the tool's (`Bash`), or the tool asking the question (`AskUserQuestion`) |
| `title` | its title, when it has one |
| `detail` | a question's text and its options' labels, one line per question (`Which colour do you prefer? (Red / Blue)`), else its description; a tool's command (`shell`), the file it reads, edits or writes, a search's query or a fetch's address; absent otherwise |

A plain-text question is no permission: Paseo reads such an agent `idle`, so it
is `finished` and waits on nothing
([research §Question 1](../research/paseo-0.20.x.md#169s-six-questions)).

Anything it cannot read is `unknown` with one of fffactory's reasons, never an
empty list and never the client's message, which names the daemon's address:

| What happened | Reason |
| --- | --- |
| the target references no password | `Paseo password: it is not referenced` |
| the password could not be read | `Paseo password: ` and the reader's reason (`reading its secret failed (AccessDeniedException)`) |
| the password's secret is empty | `Paseo password: its secret is empty` |
| the connection was refused, or failed | `Paseo could not be reached` |
| the daemon refused the password, at the upgrade or in its hello | `Paseo refused its password` |
| the daemon refused the connection for another reason | `Paseo refused the connection` |
| the list's answer failed validation, an agent's ID is not a short token, or a pending request's ID is not a printable token | `Paseo's agent list was invalid` |
| the daemon refused the list | `Paseo's agent list could not be read` |
| the workspace list's answer failed validation | `Paseo's workspace list was invalid` |
| the daemon refused the workspace list, or it outlasted the client's own 60 seconds | `Paseo's workspace list could not be read` |
| a status the pinned client accepts that `paseoAgentState` does not know (none in 0.20.3, whose five statuses it validates) | `Paseo reported an agent status fffactory does not know` |
| anything, the password's read included, outlasted the budget | `reading Paseo timed out` |

The password never reaches a result, a log, an argument or an error: the
client sends it only to the daemon, and the adapter answers in fffactory's
words. The client is imported at a read's start, so a command that never reads
a target never loads it, and it bundles into the compiled executable as
`scripts/build.ts` compiles one.

### Launching

Each `startRun(request)` starts the run for a `RunRequest` ([§Start](#start))
on the target. It reads the
password and connects as a read does (steps 1 and 2 above), then makes the two
requests `paseo run --new-workspace worktree --worktree-mode branch-off
--new-branch BRANCH --base BASE --cwd CHECKOUT` makes, in order:

1. a worktree workspace (`workspaces.create`): from the checkout (`cwd`), a
   `branch-off` worktree on the run's branch (`branchName`), off its base
   (`baseBranch`, `origin/BRANCH`);
2. its agent, in that workspace (the handle's `agents.create`, which gives the
   workspace's ID and its directory as the agent's `cwd`): provider
   `PROVIDER/MODEL` (`config.provider`), the mode (`config.modeId`), the
   launch's labels and the invocation as the prompt.

The labels are the worker adapter's one definition (`launchLabels` in
`paseo-backend.ts`): `factory-dispatch=true`, `factory-repository`, the work
item's number by its kind (`factory-epic` or `factory-issue`), `factory-lane`
and `factory-dispatched-at`. The agent is top-level: it names no caller agent,
parent or background, as `paseo run` names none without `PASEO_AGENT_ID`; with
one, 0.20 makes the run that agent's child, which idle cleanup closes with its
parent ([control plane §The Paseo pin](control-plane.md#the-paseo-pin)). The answer is `started` with the agent's ID once
it is an agent ID (`AGENT_ID`), and then the connection is closed. The whole
launch, the password's read included, falls within the budget the adapter was
made with, from when it starts.

A launch that fails is `failed` with one of fffactory's reasons, never the
client's or the daemon's message, which can name the daemon's address:

| What happened | Reason |
| --- | --- |
| the password could not be had, or the connection failed or was refused | the read's reason for it ([§Reading](#reading)) |
| the daemon refused the workspace, or its answer failed validation | `Paseo could not create the run's workspace` |
| the daemon refused the agent, or its answer failed validation | `Paseo created the run's workspace but could not start its agent` |
| the agent's ID is not an agent ID | `Paseo's answer to the run was invalid` |
| anything, the password's read included, outlasted the budget | `starting a Paseo run timed out` |

A failure after the workspace leaves it on the target without its agent, as
`paseo run`'s own launch would. A launch that outlasts the budget may still
complete on the daemon; it is `failed` all the same, and the next tick's
duplicate check, over the target's runs, sees the run if it started.

#### The same launch as `paseo run`

A run the foreman starts must be the run `paseo run` starts, the Python
dispatcher's launch, so that the runs reader and the busy rule see every
dispatched run the same way: its labels, its worktree on its new branch from
its base, and its state. The adapter therefore makes
`paseo run`'s own requests, not one of its own design. In Paseo 0.20.3, `paseo
run --no-wait --json --provider PROVIDER/MODEL --mode MODE` with the flags
above, the labels as `--label NAME=VALUE` and the prompt last, sends the daemon two requests through the client's
`DaemonClient`: `createWorkspace({source: {kind: "worktree", cwd, action:
"branch-off", branchName, baseBranch}})`, then `createAgent({provider, model,
modeId, cwd: <the workspace's directory>, workspaceId, initialPrompt,
labels})`. The client parses every request with the protocol's own schema
before sending it, so the daemon receives the same `workspace.create.request`
and `agent.create.request` from either, field for field, but for the IDs the
client draws at random (`requestId`, `idempotencyKey`).

The single request `agents.create({cwd, worktree: {mode: "branch-off",
newBranch, base}, …})` was rejected: 0.20.3's daemon
(`agent/create-agent-lifecycle-dispatch.js`, `createWorktreeForRequest`)
turns `newBranch` into the worktree's slug with no branch name, so
`worktree-core.js` slugifies it (lowercased, `/` made `-`), and
`paseo-worktree-service.js` (`maybeMarkFirstAgentBranchAutoNameEligible`)
marks the branch a placeholder that Paseo renames after the first prompt. The
run would not be on the dispatcher's branch. A branch the caller names
(`branchName`) is never renamed, and the worktree's slug is derived from it.

### Preparing

Each `prepare(repository)` has the target prepare one repository's checkout
with its own `host dispatch prepare`, from its own manifest
([host protocol §dispatch prepare](host-protocol.md#dispatch-prepare)), and
reads back its document. It takes the foreman configuration's repository record
([foreman §Its configuration](foreman.md#its-configuration)), not the bare
alias: only the alias reaches the command, and the record's `path` finds the
checkout, `/workspace/repos/PATH` (`placedCheckout`), whose workspace the
command runs in. Before anything is read or asked, the alias must be an alias
and the path a placed one; otherwise it is `unknown`, and neither the password
nor the daemon is asked anything.

Over one connection made as a read makes it (steps 1 and 2 of
[§Reading](#reading)), all within `PREPARATION_BUDGET_MS`, 15 minutes, the
dispatcher's own budget for a preparation, from when it starts, the password's
read included. Connecting, the password's read and the daemon's hello included,
also ends within the budget the adapter was made with, a read's, so a target
that accepts the connection but never answers its hello never holds the
foreman's tick, and its dispatch lock, for the whole 15 minutes; once
connected, that bound is lifted:

1. the daemon's projects (`projects.list`): the checkout must be one, as the
   worker's dispatch reconcile registers every placed checkout
   ([dispatch §Repository registration](dispatch.md#repository-registration)).
   0.20.3 registers a directory it was never told of when asked to open it, so
   an unregistered checkout is never opened: it has no workspace;
2. the checkout's own workspace (`workspaces.open(CHECKOUT)`), found, or made
   once, with the same ID at every open;
3. a terminal in that workspace (`terminals.create({workspaceId, cwd:
   CHECKOUT, command, args, size})`) running only the release's executable,
   `/opt/fffactory/current/bin/fffactory`, with `host dispatch prepare ALIAS
   --json --hold` (`preparationCommand`). The daemon runs it directly, as its
   own user, `factory`, through no shell, every argument unchanged. It is 24
   rows by `PREPARATION_COLUMNS`, 8192 columns: a terminal cuts its rows at its
   width and nothing marks a cut, so the document must fit one row. A
   `prepared` document is an alias, a checkout path and `origin/BRANCH`, each
   bounded in practice by Linux's 4096-byte `PATH_MAX`; a refusal's reason is a
   command's own error, which only an unusually long one outgrows. A wider
   document is never read: it is no result document once the target's hold
   ends;
4. every `PREPARATION_POLL_MS`, 1 second, its screen (`capture({start: 0})`,
   ANSI stripped): once the last non-empty line is the document for the alias
   asked (`parsePreparation`, its `repository` the alias), that is the answer,
   `prepared` or `refused`; a document for another repository is never taken.
   Until then, the workspace's terminals (`terminals.list`): a terminal no
   longer listed has ended, its screen gone with it, without its document;
5. the terminal killed (`kill`), whatever the answer and however it was
   reached, within its own 10 seconds, past the budget if need be; then the
   connection closed.

The command holds after its document until it is killed, because 0.20.3
discards a terminal and its screen the moment its command exits, and the exit
status never reaches a client
([research §A command in a terminal](../research/paseo-0.20.x.md#a-command-in-a-terminal-for-remote-preparation)).
A terminal whose creation was never answered has no ID to kill, nor does one
left by a foreman that died; a kill that failed leaves one too. Each ends on its
own once the command's hold does, within `PREPARATION_HOLD_MS`.

A preparation whose document cannot be had is `unknown` with one of
fffactory's reasons, never the client's or the daemon's message, the password
or anything else the terminal shows, standard error included:

| What happened | Reason |
| --- | --- |
| the alias is not an alias, or the path not a placed one | `the repository to prepare is malformed` |
| the password could not be had, or the connection failed or was refused | the read's reason for it ([§Reading](#reading)) |
| the daemon refused its project list | `Paseo's projects could not be read` |
| the checkout is not a registered project | `no workspace: the checkout is not registered with Paseo` |
| the daemon refused to open the checkout's workspace | `no workspace: Paseo could not open the checkout's workspace` |
| the daemon refused the terminal | `Paseo could not start the preparation` |
| the daemon refused the terminal's screen or list | `Paseo could not read the preparation's terminal` |
| the terminal ended without the document for the alias asked (the command failed, or answered for another repository) | `no result document: the preparation ended without one` |
| connecting, the password's read included, outlasted the adapter's budget, or anything outlasted 15 minutes | `preparing the checkout timed out` |

`@unverified-intent`: proven only locally. On 2026-12-11
([research §Held until killed, confirmed locally](../research/paseo-0.20.x.md#held-until-killed-confirmed-locally)),
this adapter's own `prepare`, through the pinned client, ran against a
throwaway 0.20.3 daemon on loopback whose `/opt/fffactory/current/bin` and
`/workspace/repos` were a stand-in and scratch checkouts in a private mount
namespace: the command ran as the daemon's user with exactly these arguments;
a 7,045-character document was read whole at this width, and a prepared one
past other output; the real `--hold` code's document was read and its process
ended by the kill (`SIGHUP`); a failure was answered as no result document; an
unregistered checkout was answered no workspace and left unregistered; and no
terminal or process was left behind. Not yet on a worker: the foreman's host
reaching a worker's daemon as `factory` over the tailnet
(`ws://<hostname>:6767/ws`) with the password read from Secrets Manager; a
checkout that apply's dispatch stage registered, found by its path and its
workspace opened; the release's real executable, from a release that has
`--hold`, running the real preparation (the repository program, `git fetch`)
in the daemon's terminal, in the daemon's own environment and the checkout's
directory, as `factory` with its GitHub credential, within the budget; and its
document read back, and its kill answered, over the tailnet.

### Acting

Each act on a run, `sendPrompt`, `stop` or `answerPermission`, reads the
password and connects as a read does (steps 1 and 2 of [§Reading](#reading)),
makes one request, and closes the connection, the whole within the budget the
adapter was made with, from when it starts, the password's read included. It
acts through the pinned client's `DaemonClient`
(`@getpaseo/client/internal/daemon-client`), as the Paseo CLI's `send`, `stop`
and `permit` do: the SDK's agent handle has no stop, and answers a permission
without waiting to hear it resolved.

| Method | Paseo request | As |
| --- | --- | --- |
| `sendPrompt(agentId, text)` | `sendAgentMessage(agentId, text, { activeTurnBehavior: "queue" })` | `paseo send --behavior queue`: the text waits behind a running turn, and starts one on an idle agent; never `interrupt`, Paseo's default for a person, nor `steer` |
| `stop(agentId)` | `cancelAgent(agentId)` | `paseo stop`: the running turn is cancelled and the agent ends `finished`, still listed; it is never closed, archived or deleted, so dispatch's duplicate check keeps seeing it |
| `answerPermission(agentId, requestId, answer)` | `respondToPermissionAndWait(agentId, requestId, response)`, the response `{ behavior: "allow" }` or `{ behavior: "deny" }` with the answer's `message` if any | `paseo permit allow` or `deny`: answered, then heard resolved (`agent_permission_resolved`) |

`answer` is a `PermissionAnswer` (`src/domain/run.ts`): `{ decision: "allow" }`,
allowed once, or `{ decision: "deny", message? }`. No answer is "allow
always", which writes a rule into the checkout
([research §How an answer is sent](../research/paseo-0.20.x.md#how-an-answer-is-sent)):
the type has no field for it, and the adapter builds the response field by
field, so nothing else an answer carries, `updatedPermissions`,
`updatedInput`, `interrupt` or `selectedActionId`, ever reaches Paseo. The
pinned client queues a prompt from no agent only on a daemon announcing
`nonAgentMessageQueue`, as every daemon since 0.18.2 does, and refuses to send
it otherwise.

Paseo resolves the agent an act names from a full ID, a unique prefix or an
exact title, so an `agentId` that is not a short token (`AGENT_ID`), and a
`requestId` that is not a printable token (`isRequestId`), is refused before
anything is read or asked. A short token can still be a unique prefix of
another agent's ID or a hyphenated title, which Paseo resolves to that agent,
so the caller must match an exact agent ID the target listed before it acts.
Whether the agent is listed on the target, and whether it waits on that
request, is the caller's to check: the foreman's tools that act check both on
the target's fresh read, by exact ID
([foreman §The tools that act](foreman.md#the-tools-that-act)).

Each answers a `RunActOutcome`: `done` once Paseo answered the act; `failed`
when Paseo did not act, never asked or refusing; `unknown` when the act was
asked and its answer not had, within the budget or the client's own deadline,
or its connection was lost once it was sent, since Paseo may have acted. The
adapter tells these apart by the client's own error, its name, `code` and
`outcome`, never its message:

| What happened | Outcome | Reason |
| --- | --- | --- |
| the agent ID is not a short token | `failed` | `the agent to act on is not an agent ID` |
| the request ID is not a printable token | `failed` | `the request to answer is not a request ID` |
| the password could not be had, or the connection failed or was refused | `failed` | the read's reason for it ([§Reading](#reading)) |
| anything before the act was asked, the password's read and the hello included, outlasted the budget | `failed` | `acting on Paseo timed out` |
| Paseo refused the prompt (`accepted: false`, or an RPC error), or the client refused to send it, to a daemon not announcing `nonAgentMessageQueue` or with no connection to send it on | `failed` | `Paseo refused the prompt` |
| Paseo answered the stop with an error, as for an agent it does not hold, or the client had no connection to send it on | `failed` | `Paseo refused the stop` |
| Paseo's session failed the answer, as for a request the agent does not wait on, with an RPC error under the request's ID, or the client had no connection to send it on | `failed` | `Paseo refused the answer` |
| the act was asked and Paseo's answer outlasted the budget, or the client's own deadline (`DAEMON_REQUEST_TIMEOUT`: `cancelAgent`'s 60 s can be shorter than the budget) | `unknown` | `acting on Paseo timed out` |
| the connection was lost once the act was sent (the client's `DaemonConnectionError` with `outcome: "unknown"`), as when the daemon stops or the tailnet drops | `unknown` | `the connection to Paseo was lost once the act was asked` |

A prompt's text and a denial's message go to Paseo alone, as the password
does: never to a result, a log, an argument or an error, and no reason quotes
Paseo's or the client's message.

`@unverified-intent`: proven against the fake daemon only. The requests are
the pinned client's own; the 0.20.3 daemon's answers the fake gives (a send
accepted, and queued behind a running turn; a cancel answered with the agent,
or an error; an answer resolved to a modern client, or failed as an RPC error)
are read from the client's protocol schemas, the Paseo server's session
source and [research §How an answer is sent](../research/paseo-0.20.x.md#how-an-answer-is-sent),
which observed `send` and `permit` on 0.20.x. The server source read was
0.13.2's, the copy on hand; 0.20.3's was not read. There the server can resolve
a permission and then fail its follow-up turn, also returned as an
`rpc_error`, which this adapter would report as `failed` though the answer took
effect; whether 0.20.3 does the same is unverified. Not
yet on a worker: any act against a real daemon over the tailnet.

### Tests

Tested in `tests/host/paseo-remote.test.ts`, through the pinned client against
a loopback fake of a 0.20.3 daemon (`tests/support/fake-paseo-daemon.ts`):

- **Reading.** Every status's state, background agents and workspaces asked
  for, each request's filter, order and page; a dispatched run's work and lane
  from its labels, and labels naming none; a run in a worktree on its branch,
  base and project (`epic/270`), one on a branch with no base, and none for an
  agent without a workspace, one not listed, one on no branch and one on a
  branch that is not printable; a launched run read back on its branch; a run
  waiting on a tool, on a question, on a plan, each tool detail, and a question
  without its input; every pending request's ID, in order; only `needs_input`
  saying what it waits on; every page of either list read after the last's
  cursor; no agents; a password sent only in the hello; the password read by
  its reference at every call; the daemon's address; each unknown reason,
  every connection closed; no password, address or logged line across them
  all.
- **Launching.** The exact two requests the daemon receives; the proof that
  they are `paseo run`'s, field for field: the `paseo run` arguments for the
  same request, the Python dispatcher's, read as the CLI reads its flags, replayed as
  0.20.3's `run` command makes its requests, through the pinned `DaemonClient`
  against the same fake, and the daemon's two requests compared with the
  adapter's; the run's branch named, with no slug, and no worktree, caller,
  parent or background on the agent; the started run read back as dispatched
  for its work, in its lane, working; an issue's labels; the password read by
  its reference; each failure's reason, every connection closed, the budget
  kept; no password, address, daemon message or logged line across them all.
- **Preparing.** The exact requests the daemon receives, in order: the
  projects, the checkout's workspace, the terminal with the fixed executable,
  arguments and size, each capture and list, and the kill; a refusal answered
  as the target's; the document read past other output, and whole far wider
  than 80 columns; the poll's interval; a document for another repository
  never taken; a malformed alias or path asking nothing, the password
  included; an unregistered checkout neither opened nor registered; each
  unknown reason, every terminal the adapter learned of killed and every
  connection closed, the budget (on a clock the test expires), the connection's
  own bound, the adapter's, on a daemon that never answers its hello, lifted
  once connected, and the kill's own bound kept; no password, address, daemon message, terminal noise or
  logged line across them all. The fake keeps to 0.20.3's terminals: a
  document cut at 80 columns without a size, and an ended command's terminal
  gone from the list, its capture empty.
- **Acting.** Each act's exact request: a prompt queued, to a running agent
  and an idle one alike; a stop that cancels the turn and asks nothing else,
  the agent read back listed and `finished`; an allow with nothing else, the
  agent read back no longer waiting; a deny with its message and without one;
  an answer smuggling `updatedPermissions`, `updatedInput` and `interrupt`
  sending the allow alone, and "allow always" refused by type
  (`@ts-expect-error`); the password read by its reference at every act; each
  act's failures before asking `failed` with the read's reasons and nothing
  asked, every connection closed; each refused by Paseo, an answer to a request
  not waited on among them; a prompt to a daemon not announcing
  `nonAgentMessageQueue` refused with nothing reaching it; each the client
  could not send, its connection lost before, `failed`; each never answered
  `unknown` within the budget, and within the client's own deadline (an
  answer's for real, each act's by the client's own error); each whose
  connection the daemon closes once it has the act `unknown`;
  an agent ID or request ID that is no token refused with nothing read or
  asked; no prompt, message, password, address, daemon message or logged line
  across them all.
- **The client.** Its version equal to `PASEO_VERSION`, and the adapter
  compiled into an executable with `Bun.build` as `scripts/build.ts` compiles
  one (`tests/support/paseo-remote-main.ts`, the password on standard input),
  reading the fake daemon there and stopping an agent's turn on it.

## The boundary

Only allow-listed files may name Paseo's behavior. A repository check,
`tests/execution-backend-boundary.test.ts`, reads every file under `src/`,
`assets/` and `scripts/` as text, CLAUDE.md files aside, and fails for any file
outside the allow-list that names:

| Behavior | What it matches |
| --- | --- |
| the Paseo CLI | a run of `paseo` with one of the top-level commands of the pinned 0.20.3, the same as 0.15.0's (`agent`, `archive`, `attach`, `clone`, `daemon`, `delete`, `heartbeat`, `hooks`, `host`, `hub`, `import`, `inspect`, `logs`, `ls`, `onboard`, `pair`, `permit`, `plugin`, `project`, `provider`, `reload`, `restart`, `run`, `schedule`, `script`, `send`, `speech`, `start`, `status`, `stop`, `terminal`, `usage`, `wait`, `workspace`, `worktree`): after any root options before the command (`--json`, `-o json`, `--host=h`; an option's value never starts with a dash): on a command line, its words separated by blanks or a shell's escaped line break but never a bare newline (`backend: paseo` then `status: ok` on the next line is no run), also through a shell variable named `paseo` or `PASEO` (`paseo -o json ls`, `"$paseo" ls`, `"${PASEO}" schedule ls`, `"${paseo}" \` then `schedule ls`); or as an argument list whose program is the string `paseo`, a path ending in `/paseo`, or a variable named `paseo` or `PASEO` (`["paseo", "ls"]`, `["paseo", "-o", "json", "ls"]`, `execFile("paseo", ["ls"])`, `command_json(PASEO, "ls")`), but not when the command is a quoted key (`"runtime": "paseo", "status": "ok"`); or a function named `paseo` called with an argument list (`paseo(["project", "ls"])`); and the TypeScript handles that run it, `PaseoCommand`, `paseoCli` and `paseoRuns` |
| Paseo's paths | `.paseo`, and `paseoWorktrees`, the name the work inspection once gave its worktree root |
| Paseo's environment | `PASEO_` followed by a letter, also inside a longer name such as `FACTORY_PASEO_BIN` |
| Paseo's port | `6767` |
| Paseo's unit | `paseo.service` |
| Paseo's package | `@getpaseo` |
| Paseo's auth wrapper | `paseo-auth.sh` |
| Paseo's labels | a launch-identity label with its value: `factory-dispatch`, `factory-repository`, `factory-epic`, `factory-issue`, `factory-lane` or `factory-dispatched-at` followed by `=` (`factory-epic=101`, `"factory-lane=" + lane`); or any of them but `factory-dispatch` quoted as a name alone (`"factory-epic"`), since `factory-dispatch` alone is the schedule's and the Python dispatcher's name |

The word "Paseo" in prose, and the backend's name `paseo` in the registration
record (`["paseo"]`, `repositoryRegistration("paseo", [])`), are not behavior.
`tests/` and `docs/` are not scanned: a test exercises its adapter, and a
fixture holds what the backend prints. A test shipped beside an asset is
scanned, as a file under `assets/`.

### The allow-list

The allow-list is final: the Paseo adapters of the seams and the assets they
ship, nothing else. Everything else reaches Paseo through a seam:
`ExecutionBackend`, the operator-side `ControlPlane`
([control plane](control-plane.md)), the foreman's `DispatchTarget`
([§A remote target](#a-remote-target)), or, for the systemd trigger's legacy
cleanup, the `LegacySchedule` port `paseo-backend.ts` answers. A new file that names Paseo's behavior
fails the check unless it is another such adapter or asset.

| Entry | Names | Why it stays |
| --- | --- | --- |
| `src/host/paseo-backend.ts` | the CLI and its handles, the auth wrapper, the unit, the package, the launch identity's labels, a path (the Python dispatcher's lock, `RETIRED_DISPATCH_LOCK`, until no worker runs a release from before #142), the legacy dispatch schedule's `schedule ls` and `schedule delete` (`paseoLegacySchedule`, until the release after 0.1.0) | stays: the `ExecutionBackend` adapter, and the `LegacySchedule` the systemd trigger asks |
| `src/host/paseo-remote.ts` | the client package (`@getpaseo/client`), the daemon's port (`PASEO_PORT`, imported from `src/infrastructure/paseo-control-plane.ts`, so the port the foreman reads is the one apply's grant names), and in its comments the CLI list it mirrors and the auth wrapper | stays: the `DispatchTarget` adapter |
| `src/infrastructure/paseo-control-plane.ts` | the port, by `PASEO_PORT`, its one definition, which it also gives as `ControlPlane.tailnetPort`, the port the tailnet grant apply names when the foreman cannot read a worker ([plan and apply §Verifying the foreman](plan-apply.md#verifying-the-foreman)) | stays: the operator-side `ControlPlane` adapter |
| `assets/steps/control-plane/**` | everything: install, config, auth wrapper, unit, pin, and their tests | stays: the backend's shipped assets |

The adapters' tests under `tests/` (`tests/host/paseo-backend.test.ts`,
`tests/host/paseo-remote.test.ts` with its fake daemon,
`tests/infrastructure/paseo-control-plane.test.ts`) and the checks against
the pinned Paseo in `tests/paseo/` name Paseo's behavior too, and need no
entry: `tests/` is not scanned. An entry is never kept once nothing in it
names Paseo's behavior: the check fails on an allow-list entry that matches no
file naming any.

### The quarantine

Names [#93](https://github.com/yaunder/fffactory/issues/93) owns are
quarantined in a second list, marked
`TODO(re-evaluate when #93 lands): remove`. Each is tolerated outside the
allow-list only in the files that use it today, where it is blanked out before
the behavior scan; in any other file it fails, so #93's names do not spread
while they wait to be renamed. The test lists each name's files:

| Name | What it is |
| --- | --- |
| `paseo-password` | the secret's CLI name and its error text |
| `paseo_password_secret*` | factory.json's per-host reference, its Terraform variable and their checks, and the control-plane endpoint's read of it |
| `paseo-package`, `paseo-configuration` | control-plane change names |
| `paseo_health` | the dispatch gate |
| `paseo_changed` | the stale-plan reason |
| `PASEO_CLIENTS` | the enrollment note, and apply's note carrying it |
| Paseo in human output | operator text naming `systemctl status paseo.service` or `~/.paseo/worktrees` |

The bare word "Paseo" in human output is #93's too, and is not scanned. As for
the allow-list, the check fails on a quarantined file that no longer uses its
name, or that the allow-list already covers.

Tested in `tests/execution-backend-boundary.test.ts`: every file under the
scanned roots against the allow-list and the quarantine, every entry still
needed, and over fixtures each behavior named outside the allow-list, an
allow-listed file by path and by glob, a command line continued by an escaped
line break, prose naming Paseo, the backend's name before a command word on the
next line, a long run of root options, a quarantined name in its own file and
in another, and stale entries.

## Layer mapping

| Concern | Layer | Where |
| --- | --- | --- |
| The registration result, its document and reader; the backend's name | domain (pure) | `src/domain/repository-registration.ts` |
| fffactory's agent states and the busy rule | domain (pure) | `src/domain/control-plane.ts` |
| A run's request, handle and state, an act's outcome (`RunActOutcome`) and an answer to what a run waits on (`PermissionAnswer`), the work's kind and lane, the launch identity and its equality, where a run works (`RunWorkspace`, `runWorkspace`), what a waiting run waits on (`PendingRequest`, its ID, `waiting`), runs read as agents | domain (pure) | `src/domain/run.ts` |
| The roots the work inspection searches, the repository root then the backend's workspace roots (`workRoots`), and the collector's never-read list, `factory`'s credential stores then the backend's private files (`collectorInaccessible`, `collectorServiceUnit`): rules taking the layout as input, naming no backend's path | domain (pure) | `src/domain/work-inspection.ts`, `src/domain/collector-installation.ts` |
| The `ExecutionBackend` seam (layout, registration, runs, maintenance), `BackendLayout`, and its one selection point | host | `src/host/execution-backend.ts` |
| The Paseo adapter: its layout, the Paseo CLI as `factory` (`paseoCli`), projects, the run adapter (`paseoRuns`), the one mapping of Paseo's statuses both Paseo adapters call (`paseoAgentState`, `pendingDecides`), the launch labels' names the remote one reads (`LAUNCH_LABEL`, `WORK_ITEM_LABEL`) and a launch's labels it launches with (`launchLabels`), setup with the bcrypt hash, reload and the unit's restart; the Python dispatcher's lock in Paseo's home (`RETIRED_DISPATCH_LOCK`), which the dispatcher also takes until no worker runs a release from before #142; the legacy dispatch schedule found and removed for the dispatch trigger's cutover (`paseoLegacySchedule`) | host | `src/host/paseo-backend.ts` |
| The worker endpoints calling the seam: the control-plane actions and `host agents`, dispatch reconcile's registration, `host work inspect`'s workspace roots, and the `collector` step's private files | host | `src/host/control-plane.ts`, `src/host/dispatch.ts`, `src/host/work.ts`, `src/host/apply.ts` with `src/host/collector-step.ts`, `src/host/endpoint.ts` |
| The foreman's tick's calls, through `DispatchTarget` for every target: `runs` for each target's capacity and the duplicate check, `prepare`, and `startRun` for the launch | host | `src/host/dispatcher.ts` |
| The command a target prepares with (`preparationCommand`), its hold (`PREPARATION_HOLD_MS`), its document's parser and what a target answers (`TargetPreparation`) | domain (pure) | `src/domain/dispatch-preparation.ts` |
| The foreman's port to one dispatch target, `DispatchTarget` (`runs`, `startRun`, `prepare`, `sendPrompt`, `stop`, `answerPermission`), and the one place its adapter is chosen (`dispatchTarget`, hardwired to Paseo's) | host | `src/host/dispatch-target.ts` |
| The remote Paseo adapter: the target's password read by reference at each call, `@getpaseo/client` over the tailnet (`paseoDaemonUrl`), every page of agents, their labels and pending permissions as runs, every failure unknown in fffactory's words; the launch as `paseo run` makes it, a worktree workspace then its agent, labelled by `paseo-backend.ts`'s `launchLabels`, its failures in fffactory's words; a preparation in a terminal in the registered checkout's workspace, read from its screen and always killed, every failure unknown in fffactory's words; an act as `paseo send --behavior queue`, `stop` and `permit` make it, through the client's `DaemonClient`, its IDs checked before anything is asked, never "allow always", its failures in fffactory's words | host (driven adapter) | `src/host/paseo-remote.ts` |
| The boundary | check | `tests/execution-backend-boundary.test.ts` |

The trigger's seam and its systemd adapter (`src/host/dispatch-trigger.ts`,
`src/host/systemd-trigger.ts`) are in
[dispatch trigger §Layer mapping](dispatch-trigger.md#layer-mapping).

Introduced by [#139](https://github.com/yaunder/fffactory/issues/139) (epic
[#136](https://github.com/yaunder/fffactory/issues/136)); one worker-side
interface, `HostControlPlane` folded into it:
[#140](https://github.com/yaunder/fffactory/issues/140); the dispatcher in
TypeScript, its launch and duplicate check inline:
[#142](https://github.com/yaunder/fffactory/issues/142); runs on the seam,
`startRun` and `runs`: [#143](https://github.com/yaunder/fffactory/issues/143);
the backend's layout as data, `layout`:
[#144](https://github.com/yaunder/fffactory/issues/144); the final allow-list:
[#145](https://github.com/yaunder/fffactory/issues/145); a run's lane, its
`factory-lane` label and `runs` by lane:
[#164](https://github.com/yaunder/fffactory/issues/164); an issue's launch,
its `factory-issue` label:
[#166](https://github.com/yaunder/fffactory/issues/166); reading a remote
target, `DispatchTarget` and the remote Paseo adapter, the status mapping
shared: [#196](https://github.com/yaunder/fffactory/issues/196), its
selection point and reader on a host:
[#198](https://github.com/yaunder/fffactory/issues/198) (epic
[#194](https://github.com/yaunder/fffactory/issues/194)); launching on a
remote target, `startRun` on the port, as `paseo run` launches:
[#206](https://github.com/yaunder/fffactory/issues/206), and preparing one,
`prepare` on the port, through a held terminal:
[#208](https://github.com/yaunder/fffactory/issues/208) (epic
[#204](https://github.com/yaunder/fffactory/issues/204)); the local `startRun`
and runs by work or lane removed with the old dispatch path:
[#221](https://github.com/yaunder/fffactory/issues/221); a remote run's
workspace and what it waits on by ID:
[#230](https://github.com/yaunder/fffactory/issues/230), and acting on a run on
a remote target, `sendPrompt`, `stop` and `answerPermission` on the port:
[#234](https://github.com/yaunder/fffactory/issues/234) (epic
[#229](https://github.com/yaunder/fffactory/issues/229)).
The `ExecutionBackend` contract:
[#133](https://github.com/yaunder/fffactory/issues/133).
