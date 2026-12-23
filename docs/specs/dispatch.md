# Dispatch

Dispatch pulls ready FFFlow epics and standalone issues on a worker into runs
its execution backend hosts, each a top-level agent in a fresh worktree the
backend owns (Paseo's today). factory.json *requests* dispatch on a host, but
apply keeps it *inactive* until every readiness gate passes, and a later apply
activates it automatically once they do. Requested dispatch and active
dispatch are distinct states. Apply ends with an end-to-end verification that
joins every stage.
Design:
[fffactory-v2.md §Repositories and dispatch](../designs/fffactory-v2.md#repositories-and-dispatch).

This spec is dispatch policy and its activation: what may run, and when apply
lets it. It is one of Orchestration's three peer parts; when dispatch runs is
the [trigger](dispatch-trigger.md)'s, and how a run is started, observed and
supervised is the [execution backend](execution-backend.md)'s
([execution backend §Orchestration's three parts](execution-backend.md#orchestrations-three-parts)).

Dispatch is apply's fourth worker stage, after the workers, repository and
control-plane stages ([plan and apply §Apply](plan-apply.md#apply)), under the
same factory-wide lock and operation record. It consumes what those stages
produced: the worker's release health and GitHub credential (the workers
stage's verification), its repository synchronization (the repository stage) and
Paseo health (the control-plane stage).

## Requested versus active

factory.json requests dispatch on the [foreman](foreman.md#placement)'s host
alone, with `foreman.dispatch.enabled`; every other host is sent the
not-requested projection, which stops any trigger it had. A request is not
activation: apply activates dispatch only when every gate below
passes, and keeps it inactive otherwise. Because activation is automatic once
the gates pass, no second command is needed — a later `fffactory apply`
reconciles it. Keeping dispatch inactive never fails an apply; the worker is
software-ready, with dispatch pending.

## Gate matrix

Each gate is pure (`domain/dispatch-readiness.ts`); the stage gathers the
inputs. Every gate must pass for dispatch to be active; any one failing keeps it
pending and names what unblocks it. The table is closed: a new gate is one more
entry here and in `DISPATCH_GATES`.

| Gate | Passes when | When it fails, keeps dispatch |
| --- | --- | --- |
| `worker_release` | The workers stage installed and verified the release. | pending until a rerun installs and verifies it; in apply a worker the workers stage did not install never reaches the gates ([Skipped workers](#skipped-workers)), so this gate guards in depth |
| `github_credential` | The worker's verification found GitHub enrolled for `factory`. | pending, naming the exact GitHub enrollment steps, or, for a GitHub token factory.json delivers to the host, storing a valid one and applying it ([readiness §Enrollment](readiness.md#enrollment)) |
| `repository_sync` | The repository stage synchronized every placed checkout ([repositories §Repository readiness](repositories.md#repository-readiness-and-dispatch)). | pending until the reported checkouts are resolved |
| `ffflow_adoption` | The `WorkflowQueue` reports FFFlow adoption passes for every repository placed on any target, checked on the foreman's host ([below](#adoption-across-targets)). | pending until those repositories adopt FFFlow, naming each that failed, never the host |
| `paseo_health` | The control-plane stage found Paseo healthy. | pending until Paseo is healthy |

A missing GitHub credential is the common case: dispatch cannot pull work
without it, so the gate keeps dispatch inactive and surfaces the credential's
next action. The adoption and Paseo-health gates read the `WorkflowQueue` and
the control-plane stage; an input the adapter could not read (an unreachable
worker, a timed-out check) is unknown, which blocks the gate rather than
guessing dispatch ready.

The gates judge the foreman's host, the one host dispatch is requested on: its
release, its GitHub credential, its Paseo health and its own repository sync.
Another target's sync and Paseo health are the tick's, never a gate: an
unreadable target is skipped and a refused preparation tries the next
candidate ([Choosing a target](#choosing-a-target)), so one unhealthy worker
never stops dispatch factory-wide.

### Adoption across targets

`ffflow_adoption` alone covers every target: the activator's unchanged
`dispatch adoption` word, run on the foreman's host, reads the
[foreman's configuration](foreman.md#its-configuration)
(`/etc/fffactory/foreman.json`) and checks every repository it carries,
placed on any target, the foreman's host's own or not, as the tick does
([The dispatcher](#the-dispatcher)). The configuration is the `foreman`
install step's, written in the workers stage, so it is there by the time the
dispatch stage asks; missing, invalid, or placing the foreman on another
host, the check is an error, never a default: the activator's operation exits
1 and the gate is unknown (`FFFlow adoption could not be checked on
HOSTNAME`).

A failure names the repositories that did not pass, by key in factory.json's
`repositories[]` order, never the host that checked them: `Repository product
does not pass FFFlow adoption`, `Repositories product and tools do not pass
FFFlow adoption`, its next action ``Adopt FFFlow (`.ffflow/config.yaml`) on
product, then rerun `fffactory apply` ``. A worker on a release before the
names answers none (`A placed repository does not pass FFFlow adoption`). A
repository placed only on another worker that fails adoption keeps dispatch
pending as one placed on the foreman's host does.

A foreman's host that places no repository passes `repository_sync`: the
repository stage sends it a manifest placing nothing, which synchronizes
([repositories §Repository readiness](repositories.md#repository-readiness-and-dispatch)).
With every repository on the other targets adopted, its dispatch becomes
active.

Tested in `tests/domain/dispatch-readiness.test.ts` (the words for one, two
and three repositories, none named, and unknown naming the host),
`tests/domain/dispatch-projection.test.ts` (the answer's
`failed_repositories`, absent read as none, and its refusals),
`tests/infrastructure/ffflow-github-workflow-queue.test.ts` (the names carried
to the stage), `tests/host/dispatch.test.ts` (the configuration's repositories
checked, one placed only on another worker included, the host's manifest
never read, none checked when it carries none, a check that fails to start or
runs out of time naming its repository, and the configuration missing,
invalid or another host's an error checking nothing), `tests/cli/host.test.ts`
(that error exiting 1, no answer printed),
`tests/application/apply-factory-pipeline.test.ts` (a foreman's host placing
nothing synchronized and active, adoption asked of it alone; and pending,
naming a repository placed only on another worker that fails adoption) and
`assets/steps/repositories/tests/sync-repositories.sh` (a manifest placing
nothing synchronizes).

## Activation

When every gate passes, the stage activates dispatch by reconciling the
[trigger](dispatch-trigger.md), the foreman's tick timer, through the
`WorkflowQueue`'s `dispatch reconcile`, a **live** change
([control-plane §Change classification](control-plane.md#change-classification)):
it never restarts the daemon, so it never interrupts an active agent. That
reconcile first removes what the Paseo trigger of a release before the cutover
left, whenever present, active or not: the `factory-dispatch` Paseo schedule
and the installed dispatch skill
([dispatch trigger §The cutover](dispatch-trigger.md#the-cutover)). Then an
active projection enables and starts `fffactory-foreman-tick.timer`, only once
the schedule is gone, so no tick from it overlaps the foreman's; any other
projection disables and stops it, and a tick in flight finishes. No Paseo
schedule is created. Reconciling reports whether it changed anything; when the
trigger already matches, nothing changes, so **rerunning apply with an active
agent is a no-op for Paseo and the agent** — the stage holds no control-plane
port and never restarts the daemon. When a gate fails, the stage reconciles
dispatch to inactive, keeping it off. Tested in `tests/host/dispatch.test.ts`
and `tests/host/systemd-trigger.test.ts` (the order asserted: schedule and
skill removed, then the timer enabled).

The projection the foreman's host is sent, active or pending, carries the
request and its gates alone
([host protocol §The dispatch projection document](host-protocol.md#the-dispatch-projection-document)):
the tick's interval and launch settings are the foreman's configuration's, and
each target's slots its targets' ([Capacity](#capacity)). Every other host is
sent the not-requested projection. A change of a host's lanes alone changes no
dispatch projection: the plan shows the foreman's host's host projection
changed, Paseo unchanged, and the reconcile finds the projection it persisted
and the trigger matching. The plan's Dispatch row shows the foreman's host's
lanes after the launch settings, `lanes epic 2 and issue 1`
([plan and apply §Plan](plan-apply.md#plan)).

The tick reads its projection with the same strict parser, so a projection a
release before host protocol version 2 persisted, carrying `schedule` and
`lanes` ([#220](https://github.com/yaunder/fffactory/issues/220)), fails it
(`invalid dispatch projection`), reading no epic or issue and launching
nothing, until the dispatch stage persists the new one: never read as a
default. The timer is enabled only by that reconcile, so no foreman tick runs
before it.

Tested in `tests/domain/dispatch-projection.test.ts` (the projection's state
alone; the parser refusing one carrying `schedule` or `lanes`, and version 1's),
`tests/domain/plan.test.ts` (the planned dispatch carrying the foreman's host's
launch settings and lanes, and a saved plan's),
`tests/application/apply-dispatch.test.ts` (the projection sent the request and
gates alone, the not-requested one when not requested),
`tests/application/apply-factory-pipeline.test.ts` (the foreman's host sent the
active projection and every other host the not-requested one; a lane-only
change planning no Paseo change, the dispatch projection unchanged),
`tests/host/protocol-contract.test.ts` (`dispatch-active.json`, both sides),
`tests/host/dispatcher.test.ts` (a version-1 projection failing the foreman's
tick with nothing launched) and `tests/cli/presentation/plan.test.ts` (the Dispatch
row's lanes).

Each worker's dispatch outcome is one of:

| Outcome | When |
| --- | --- |
| `not_requested` | factory.json does not request dispatch on the host; the foreman's tick timer, if there, is disabled, and any legacy schedule or skill removed. |
| `active` | Every gate passed; the trigger was reconciled: the timer enabled and running. `changed` is false when it already matched. |
| `pending` | A gate blocks dispatch; it was kept inactive, with the blocking gates and their next actions. |
| `failed` | Reconciling the trigger did not complete; the trigger may be unchanged. Its next action points at the worker's reason, which `fffactory status` shows ([status §Workers](status.md#workers)): ``Read the dispatch reason `fffactory status` shows for HOSTNAME: the foreman's tick timer, a legacy dispatch schedule or skill left over, or Paseo (`systemctl status paseo.service`); then rerun `fffactory apply` ``. A worker that answered another state than the gates decided is ``Compare the dispatch `fffactory status` shows for HOSTNAME with factory.json, then rerun `fffactory apply` ``. |
| `skipped` | An earlier stage skipped the worker; it was sent nothing and its trigger left as it is ([below](#skipped-workers)). |
| `stopped` | Its machine is stopped ([plan and apply §Stopped workers](plan-apply.md#stopped-workers)); it was sent nothing and its trigger left as it is. Not a skip: it keeps the stage `active` and apply's exit 0. |

### Skipped workers

The stage reconciles only a worker the earlier stages left it able to: one
the workers stage installed and the tailnet still locates. Any other worker is
`skipped` before any gate is read: no adoption check, no projection, so
whatever trigger it has stays as it is and the next apply reconciles it.
Gating it instead would read its unverified release as failing and stop a
trigger that was dispatching fine. Its reason (`DispatchSkip`,
`src/application/apply-dispatch.ts`) is one of:

| Reason | When | Summary and next action |
| --- | --- | --- |
| `deferred` | Apply deferred its Paseo maintenance while agents may be busy ([control plane §Pre-activation deferral](control-plane.md#pre-activation-deferral)), whatever else skipped it. | The deferral's, as the workers stage words it: `Paseo maintenance is deferred while agents may be busy`, then the deferral's next action, such as ``Wait until no agent on HOSTNAME is working or needs input, then rerun `fffactory apply` ``. |
| `worker_skipped` | The workers stage skipped it for another reason: offline, not found, an install still running on it, ... ([plan and apply §The workers stage](plan-apply.md#the-workers-stage)). | The workers stage's, such as `Offline in the tailnet`. |
| `unreachable` | The workers stage installed it, but the tailnet no longer locates it. | The hostname-match rule's, as the workers stage words a skip. |

The dispatch stage never fails a skipped worker: its `skipped` outcome exits 2,
as for the skipped worker itself, not 1, and the operation record shows the
dispatch stage `pending` ([plan and apply §Operation records](plan-apply.md#operation-records)).
Only a deferred worker also bypasses the control-plane stage; a worker skipped
for another reason that the tailnet still locates is reconciled there, which
may fail it and the apply.

## Stopping dispatch

fffactory can stop dispatch on one running worker outside apply: `fffactory
teardown` stops it on every running worker before it destroys anything
(epic [#56](https://github.com/yaunder/fffactory/issues/56), D3). It
reconciles that host's **not-requested** projection through the
`WorkflowQueue`'s `dispatch reconcile`, the same activator operation and
document apply sends a host factory.json requests no dispatch on
(`notRequestedDispatchProjection`, `src/domain/dispatch-projection.ts`), so on
the foreman's host the trigger disables and stops the foreman's tick timer, as
a not-requested projection already does, and on every worker removes any legacy
schedule or skill left ([Activation](#activation)). Stopping reaches the
foreman with no command of its own. Like any reconcile it is a live change: it
never restarts Paseo or interrupts an active agent; a tick in flight finishes,
and an agent dispatch already started keeps running. It reads no gate and no
adoption, and sends the worker nothing else.

The projection can only be built as not requested. The parser accepts no
`active` projection without a request, and a requested inactive projection must
name a blocker, which stopping is not: so it is `requested: false`,
`active: false` and no blockers, whatever factory.json requests.
The CLI builds `tests/host/fixtures/dispatch-not-requested.json` byte for byte
(`tests/host/protocol-contract.test.ts`); the worker's endpoint
(`tests/host/dispatch.test.ts`, over a fake trigger and over the worker's own
trigger selection, the timer disabled) takes that very file and stops
dispatch:

```json
{
  "protocol_version": 2,
  "hostname": "fff-aaaa1111-builder-1",
  "requested": false,
  "active": false,
  "blockers": []
}
```

Stopping one worker (`stopDispatch`, `src/application/stop-dispatch.ts`) ends
in one of:

| Result | When |
| --- | --- |
| `stopped` | The worker reports dispatch `not_requested` and changed something: it held another projection, an enabled timer or a legacy schedule or skill. |
| `already stopped` | The worker reports dispatch `not_requested` and changed nothing: it already held this projection and its trigger matched. |
| `failed` | Reconciling did not complete (an unreachable worker, a trigger that did not reconcile, an answer that is not the protocol's), or the worker reported any state other than `not_requested`. Its reason is fffactory's short words, never Paseo's or systemd's output; the trigger may be unchanged. |

factory.json is not changed. `fffactory apply` reconciles dispatch from it as
usual, so it restarts dispatch on a host that requests it once its gates pass;
until then `status` reports that host's dispatch as not matching factory.json
and names `fffactory apply`. Stopping is not a pause: no command but teardown
uses it, and `worker stop` and `worker terminate` still leave the trigger as
it is.

## The foreman's tick

The dispatcher is the release's own `fffactory`, one path:
`fffactory host foreman tick`
([host protocol §foreman tick](host-protocol.md#foreman-tick)), which
`fffactory-foreman-tick.service` runs as `factory` on the foreman's host each
time `fffactory-foreman-tick.timer` fires, once `dispatch reconcile` enables it
([Activation](#activation), [foreman §The tick](foreman.md#the-tick)). No skill
or Paseo schedule runs it: the release ships no dispatch skill, and `host
dispatch run`, which the skill ran from a Paseo schedule before the cutover, is
no command ([#221](https://github.com/yaunder/fffactory/issues/221)). Every
`dispatch reconcile` removes the skill an earlier release installed in the
`factory` account's `.agents/skills/dispatch`, with Claude Code's
`.claude/skills/dispatch` link to it, and the Paseo schedule that started it
([Activation](#activation)). An active reconcile
also removes `/usr/local/bin/factory-dispatch`, the Python dispatcher a release
before [#142](https://github.com/yaunder/fffactory/issues/142) installed and
its skill ran (`TODO(re-evaluate when no worker runs a release from before
#142)`). The dispatcher pulls ready FFFlow epics and standalone issues into
runs the execution backend hosts. Its only GitHub write is the
[pickup comment](#the-pickup-comment) on the work it launched; it never
merges, force-pushes, deletes branches, closes, labels or edits issues, deploys
infrastructure or converges hosts.

A run's `/fff:work-epic N` runs the FFFlow the release pins, 0.5.0
([host protocol §Plugin installation](host-protocol.md#plugin-installation)).
Its `work-epic` resolves the epic's tasks by the `ffflow-task` and `epic-N`
labels itself, works in the current checkout, and uses one branch, `epic/N`,
stopping if it exists. Left alone it starts `epic/N` from
`origin/<branches.trunk>` (default `main`); the invocation has the agent
start it from `origin/BRANCH` in the fresh worktree instead, and passes no
`--base`, which 0.5.0 keeps for stacked epics. The pull request targets the
repository's `branches.pr_base` (default its trunk), so a `BRANCH` other than
`pr_base` would carry its unmerged commits into that pull request
(`TODO(re-evaluate when a dispatched repository's declared branch differs from
its branches.pr_base)`: skip such an epic with a reason at the adoption check,
or pass the branch as work-epic's start once FFFlow offers a start-only option).

A standalone issue's run is `/fff:work-issue N` on the same FFFlow. Its
`work-issue` works in the current checkout on the branch the issue's `Branch:`
line names; without `branches` in `.ffflow/config.yaml` it creates that branch
from the current HEAD, with it from `origin/<branches.trunk>`, and its pull
request targets `branches.pr_base`, as an epic's does (the TODO above applies
to it too). The invocation (`workIssueInvocation`) has the agent create the
work branch from `origin/BRANCH` in the fresh worktree, named by the issue's
`Branch:` line, or `issue/N` when it has none. FFFlow 0.5.0's integration
surface promises only `/fff:work-epic` for unattended use: its `work-issue` is
"not yet covered for unattended use", so dispatch relies on its interactive
behavior, whose branch and stop rules may change in any FFFlow release
(`TODO(re-evaluate when FFFlow's integration surface covers work-issue)`:
follow the surface's `work-issue` contract once it ships, and check the pin
moves against it until then).

An existing worker reaches the new dispatcher with `fffactory upgrade` and
`apply`: the workers stage activates the release, whose `fffactory` still
answers the Python dispatcher's `host agents`, so a tick between the stages
still runs; the dispatch stage's reconcile then removes the Python program,
the legacy skill and the Paseo schedule, and only then enables the foreman's
tick timer. A tick the old schedule started may still be running then, under
its own lock, `$PASEO_HOME/factory-dispatch.lock`
(`/home/factory/.paseo/factory-dispatch.lock`), or `dispatch.lock`: while that
directory is there, each foreman's tick also takes that lock, and a held lock
skips it, so it never overlaps the old tick
(`TODO(re-evaluate when no worker runs a release from before #142)`). The
activator does not change.

The release's assets carry no skill, no schedule reconciler and nothing under
`steps/dispatch/` (`tests/infrastructure/asset-bundle.test.ts`), and `host
dispatch run` is refused as no command, its usage gone
(`tests/cli/host.test.ts`). The launch and the reads of every target's runs are
in [execution backend §Launching](execution-backend.md#launching) and
[§Reading](execution-backend.md#reading).

### The dispatcher

One run, a tick, is the Python `factory-dispatch` it replaced, ported
([#107](https://github.com/yaunder/fffactory/issues/107)), then extended with
lanes, standalone issues and the pickup comment
([#164](https://github.com/yaunder/fffactory/issues/164) to
[#166](https://github.com/yaunder/fffactory/issues/166)), and across every
dispatch target ([#210](https://github.com/yaunder/fffactory/issues/210)). It
runs on the foreman's host, the only host whose dispatch projection is active
([foreman §Placement](foreman.md#placement)), and launches on any target, its
own host among them. Its pure rules are `src/domain/dispatch-policy.ts`, its
reads and launches `src/host/dispatcher.ts` (`runForemanTick`). A gate
legitimately unmet or a held lock skips the tick, a defect fails it, and every
tick is recorded ([foreman §The tick](foreman.md#the-tick)). In order, it:

1. Refuses root. Reads the foreman's configuration,
   `/etc/fffactory/foreman.json`
   ([foreman §Its configuration](foreman.md#its-configuration)), for its
   factory's ID, which the [pickup comment](#the-pickup-comment) names, its
   repositories, in factory.json's `repositories[]` order, and its targets,
   each with its lanes and the repositories it places; none skips the tick
   (`/etc/fffactory/foreman.json is missing`), and so does one placing the
   foreman on another host, its own target's hostname not this host's (its
   hostname up to the first dot): `the foreman's configuration is for another
   host`. One unreadable or invalid fails the tick in the configuration's own
   words (`… could not be read (CODE)`, `… is invalid: PROBLEM`). It reads no
   repository manifest and no host configuration.
2. Reads the persisted dispatch projection, which must be for its host,
   requested and active: none, or one that is not, skips the tick (`dispatch
   is not active for this host`); one that cannot be read or is not the
   protocol's, a version-1 projection an earlier release persisted among them,
   fails it (`/var/lib/fffactory/dispatch.json could not be read (CODE)`,
   `invalid dispatch projection`). It runs from any directory: the projection
   carries no schedule or lanes since host protocol version 2
   ([#220](https://github.com/yaunder/fffactory/issues/220)), and each
   target's slots are the configuration's ([Capacity](#capacity)). Its launch
   settings are the configuration's `provider`, `model` and `mode`, one lacking
   failing the tick (`the foreman's dispatch settings lack model and mode`),
   never a default.
3. Takes the dispatch lock ([dispatch trigger §The trigger's contract](dispatch-trigger.md#the-triggers-contract)),
   `/home/factory/.local/state/fffactory/dispatch.lock`, in the `factory`
   account's own state directory whatever the backend, created if missing,
   and, while `/home/factory/.paseo` is there, the Python dispatcher's
   `/home/factory/.paseo/factory-dispatch.lock` too (the upgrade above), each
   without waiting; either lock another tick holds skips the tick (`another
   dispatch tick holds its lock`), holding neither. It holds both to the
   tick's end.
4. Reads every target's runs once, through the dispatch-target port
   ([execution backend §A remote target](execution-backend.md#a-remote-target)),
   its own host's too: concurrently, each within 92 seconds on the tick's
   clock (`readTargets`, as the foreman's reads do,
   [foreman §Reading every target](foreman.md#reading-every-target)), its
   port's own read within 90. A target it cannot read is `unknown` with its
   reason, which never fails the tick: it offers no slot and skips the work
   of every repository it places ([Choosing a target](#choosing-a-target)).
   These runs are the tick's capacity and its duplicate check alike
   ([Capacity](#capacity)): it asks nothing per lane or per work.
5. For each repository of the configuration that some target places (one
   placed nowhere is passed over, nothing of it read): runs the active
   release's FFFlow adoption check on its own host
   (`check-ffflow-adoption.sh REMOTE BRANCH`, which bare-fetches the remote
   and needs no checkout); a repository failing it is skipped with `FFFlow
   adoption check failed: ` and the check's error, and its issues are not
   read. Lists its open `ready` `ffflow-epic` issues, then its open `ready`
   `ffflow-task` issues with their labels, of which only the standalone ones
   count (`standaloneIssue`: no `epic-*` label, compared regardless of case,
   and no `ffflow-epic`; an epic's task is never launched alone); with neither
   it moves on. Then lists its open pull requests (`gh pr list --state open
   --limit 1000 --json number,title,body,headRefName,url,author,isDraft`): the
   title and body name the tasks a pull request holds, the rest the
   [blocker](#what-blocks-skipped-work) of a skip it causes. The list's
   command (`openPullRequestList`) and its reading (`readPullRequests`, a list
   that is not one, or a pull request that is no object or has no number,
   failing the tick) are the domain's, which the foreman's run reads share
   with fields of their own
   ([foreman §A run's open pull request](foreman.md#a-runs-open-pull-request)):
   the tick does not ask `isCrossRepository`, since it matches pull requests
   to tasks by `#N`, never by branch.
   No checkout is looked at here: the target's preparation checks it.
6. For each epic, by number: it is ready when no
   [pickup comment](#the-pickup-comment) by dispatch's own login holds it
   (`picked up by dispatch`), read first, and it has captured tasks
   (`ffflow-task` and `epic-N`), every one open, none depending on an open
   issue outside the epic (`Depends on: #N` at a line's start in its body or a
   comment; every `#N` on that line counts, as in `Depends on: #3, #4`), none
   named by an open pull request's title or body (`#N`, the exact number;
   the first such pull request listed holds it, `task #N has open PR #P`), and
   no remote `epic/N` branch exists, asked of the repository's remote by its
   URL (`git ls-remote --heads REMOTE refs/heads/epic/N`), so a foreman's host
   placing no repository reads it as well (`remote branch epic/N already
   exists`).
   A ready epic's target is chosen by the rules of
   [Choosing a target](#choosing-a-target) (`targetChoice`): a target placing
   its repository that could not be read skips it (`a target placing the
   repository could not be read: KEY`); no target placing it with a free slot
   in the epic lane skips it (`host cap reached`); a run dispatch launched for
   the epic's launch identity (its kind, `epic`, the repository's alias and
   the epic's number) on any target read, finished or not, holds it
   (`existing dispatched agent`): an epic is never launched twice, and a run
   launched before lanes still holds its epic. An open pull request, the
   remote branch and the run each name themselves as the skip's
   [blocker](#what-blocks-skipped-work). Otherwise it asks its
   candidates, in order, to prepare the checkout through the port
   (`prepare`, the configuration's repository record, each within the port's
   90 seconds to connect and the adapter's 15 minutes in all): the target
   runs its own `host dispatch prepare ALIAS`
   ([host protocol §dispatch prepare](host-protocol.md#dispatch-prepare),
   `prepareCheckout`) from its own manifest: the release's repository program
   plans then applies its placed checkouts (`sync-repositories.sh --plan`,
   `--apply`), the checkout must be the clean primary clone its manifest
   declares (not a link, its own Git top level, the declared GitHub remote, the
   declared branch, nothing uncommitted or untracked), fetched, at
   `origin/BRANCH`. A candidate that refuses (a dirty checkout's `DIRTY`, a
   diverged one's `DIVERGED`, from `--plan`), or whose answer cannot be had
   (`unknown`, [execution backend §Preparing](execution-backend.md#preparing)),
   hands the epic to the next. Once every candidate failed, the epic is skipped
   naming each, in the order tried: `no target prepared the checkout: KEY
   refused: REASON; KEY unknown: REASON` (`SKIPS.unprepared`).
   It launches on the first target that prepared it, through the port's
   `startRun` within 15 minutes
   ([execution backend §Launching](execution-backend.md#launching)): the
   epic's launch identity, in the epic lane, the checkout and base the target
   answered (`origin/BRANCH`), the branch `dispatch/epic-N-STAMP`, the
   `/fff:work-epic N` invocation, which tells the agent to create `epic/N`
   from `origin/BRANCH` in "this fresh worktree" (`workEpicInvocation`), and
   the configuration's provider, model and mode. The run takes its slot on that
   target (`takeSlot`) before the next choice. Once the run started, and only
   then, it posts the epic's [pickup comment](#the-pickup-comment), naming
   that target. A run the target did not start skips the epic for this tick,
   `the epic's run could not be started on KEY: REASON` (`SKIPS.notStarted`),
   still takes its slot on that target and is never tried on another: a
   launch that failed, one that timed out above all, may still have started
   there, so no later work this tick fills that lane past its slots, and the
   next tick's duplicate check, over every target's runs, sees it if it did.
7. For each standalone issue, by number, oldest first, once the repository's
   epics are done: it is ready when no pickup comment by dispatch's own login
   holds it (`picked up by dispatch`), read first, no `Depends on: #N` line in
   its body or a comment names an open issue (`externalDependencies` with no
   sibling set: `task #N has open external dependency #D`), and no open pull
   request names it (`task #N has open PR #P`, that pull request its
   [blocker](#what-blocks-skipped-work)). Its target is chosen, prepared
   and launched as an epic's is, in the issue lane (`issue lane full` when no
   target placing it has a free slot there, whatever the epic lane holds),
   its launch identity kind `issue` (an epic's run is never an issue's,
   whatever its number), on the branch `dispatch/issue-N-STAMP`, with the
   `/fff:work-issue N` invocation (`workIssueInvocation`,
   [above](#the-foremans-tick)), then gets its pickup comment; a run
   not started is `the issue's run could not be started on KEY: REASON`.
8. Prints its summary, and records the tick in `last-tick.json`
   ([foreman §The last tick](foreman.md#the-last-tick)), as it records a
   skipped or failed one.

Its GitHub and Git commands are the Python dispatcher's, with the same
arguments, in the environment and working directory it was started with (the
tick's service's: `factory`'s home and its PATH), each within 15 minutes, where the Python waited without
limit. Their output is decoded as UTF-8, leniently (a byte that is not becomes
U+FFFD), and stripped of the whitespace around it; output that should be JSON
and is not, corrupt bytes included, fails the tick (`invalid JSON from gh:
...`). The targets are reached through the port alone, from the one place a
target's adapter is chosen (`hostTargets`, `dispatchTarget`), each target's
password read as `factory` with the instance role alone
(`INSTANCE_ROLE_AWS_ENV`), as the foreman's server reads it. A port that
throws or rejects is answered in fffactory's words, never the error's: a
preparation `unknown`, `preparing the checkout failed`, and a launch
`failed`, `starting the run failed`. The configuration and the projection are
read as UTF-8 the same way.

What it prints is the journal's, not a protocol document, JSON
indented by two spaces, the summary across targets
([Choosing a target](#choosing-a-target), `targetsDispatchSummary`): `host`,
`cap`, `running`, `unknown`, `considered` (`repository`, then `epic` for an
epic or `issue` for a standalone issue, `summaryWork`), `skipped`
(`repository`, `epic` or `issue` but for an adoption failure, `reason`, and
`blocker` only when the skip names one, [below](#what-blocks-skipped-work)),
`started` (`repository`, `epic` or `issue`, `target`, the key of the target it
launched on, `agent_id`, and `warning` only when its pickup comment was not
posted) and `running_after`; exit 0. `cap`, `running` and `running_after` name
every target read, by its key in `hosts[]` order, each naming every lane: its
slots, those taken when the tick read it, and those taken once its launches
took theirs, for example `"cap": {"builder-1": {"epic": 2, "issue": 1}}`;
`unknown` lists every target it could not read, `key` and `reason`. A reason
may carry a command's error, as the Python's did. A skipped tick prints why on
standard output, exit 0. Anything else fails the tick, exit 1: nothing on
standard output, its reason on one line on standard error
([host protocol §foreman tick](host-protocol.md#foreman-tick)), and what it
launched before stays launched.

The activator's `dispatch adoption` runs the tick's adoption checks over the
foreman's configuration's repositories, in process as root, each dropped to
`factory` in its clean environment, all within 15 minutes: `passed` only when
every one passed, otherwise `failed` naming each that did not, a check that
could not start or ran out of time among them; the configuration missing,
invalid or another host's fails it, exit 1
([Adoption across targets](#adoption-across-targets),
[The `WorkflowQueue` connector](#the-workflowqueue-connector)).

Tested in `tests/host/dispatcher.test.ts`, in process against the foreman's
host laid out in a temporary root: a real local Git remote standing in for
GitHub's, the release's real adoption check, a stand-in `gh` keeping the
issues' comments, and fake dispatch targets
(`tests/support/fake-dispatch-target.ts`) holding the runs, recording every
call and the budget its port was made with, and preparing a checkout with the
worker's own `host dispatch prepare` and the release's real repository program
over the same root, by the target's hostname. It covers every scenario the
Python tests held, and the exact run request and GitHub commands, for an epic
and for a standalone issue (launched in the issue lane while an epic runs; an
epic's task, an epic, or an issue not `ready` or no `ffflow-task` never
launched alone; an open dependency, an open pull request, an existing run,
dispatch's own marker and a full issue lane each holding it, and a full epic
lane not; issues by number after the epics; a dirty checkout skipping them
with why), each skip's blocker (an open pull request's, for an epic's task
and a standalone issue, from gh's fields, a deleted author, a URL left out
and a draft not `true` among them; the run's on its own or another target;
the remote branch's; none for a dependency), the caller's
environment reaching `gh`, a run for another epic or another repository's
run for the same epic being no duplicate, the lock created where none is
and the Python dispatcher's taken only while Paseo's home is there, the
preparation `host dispatch prepare` runs on
request (each refusal, the same as the tick's target answers for the same
checkout), and across targets: a ready epic placed only on another worker
launched there by a foreman on its own worker, and by a foreman on a host
placing no repository, which its manifest does not name; a run on another
target, even one no longer placing the repository, holding the work; an
unreadable target skipping its repositories' work while other work proceeds,
and one never answering unknown once its budget passed; candidates by most
free slots, ties in `hosts[]` order; a refused or unknown preparation handing
the work to the next candidate, and every candidate failing named; a run not
started skipping its work with no other target tried, its slot still taken,
so the next item never fills that lane past its slots; a rejecting port's
error never reaching a reason; the marker naming the target; output that is
not UTF-8, failing the tick; and, as `host foreman tick` (`runForemanTick`),
each gate skipping or failing it, either lock held skipping it, launching with
the configuration's settings, and every tick recorded.
`tests/domain/dispatch-policy.test.ts` covers the rules (a standalone issue's
eligibility, its readiness's dependencies, its branch and invocation, the
summary's `issue: N`, the preparation and launch skip words, the open pull
request's and the remote branch's skips with their blockers),
`tests/host/dispatch.test.ts` the root adoption, `tests/cli/host.test.ts` the
command's output and exit codes, the summary across targets and root refused
among them, and `host dispatch run` refused as no command.

#### What blocks skipped work

Three skips name what holds the work, as `blocker` beside their `reason`,
whose words stay as they were ([#231](https://github.com/yaunder/fffactory/issues/231)):

| `reason` | `blocker` |
| --- | --- |
| `task #N has open PR #P`, for an epic's task or a standalone issue | `{"kind": "pull_request", "number": P, "branch", "url", "author", "draft"}`: the pull request's head branch (`headRefName`), URL, author's login (`""` for a deleted account) and whether it is a draft (`isDraft`, `true` only when gh says `true`), a text gh left out `""` |
| `existing dispatched agent` | `{"kind": "run", "target", "agent_id"}`: the first run launched for the work on the first listed target holding one, in `hosts[]` order, and its run ID |
| `remote branch epic/N already exists` | `{"kind": "branch", "branch": "epic/N"}` |

Every other skip, an adoption failure, a dependency, a full lane, an unknown
target, the pickup marker, a preparation or a launch that failed among them,
carries none (`Skip`, `Blocker`, `openPullRequestSkip`, `branchExistsSkip`,
`src/domain/dispatch-policy.ts`). The blocker is additive: the printed
summary and `last-tick.json` carry it, whose protocol version stays
([foreman §The last tick](foreman.md#the-last-tick)), the foreman's
`dispatch_status` relays it with the rest of the summary, and its
`blocked_work` joins it to the runs holding it
([foreman §Blocked work](foreman.md#blocked-work)); `host foreman inspect` and
`fffactory status` carry no skipped work, blocker or not.

### The pickup comment

Right after dispatch started a run, it comments on the work's issue (an epic's,
or a standalone issue's), so the pickup shows on GitHub. The comment
(`pickupComment`) names the factory by its ID, the worker by the host key of
the target the run was launched on, the run's agent by that target's ID for it
(meaningful only with its daemon) and the UTC launch time (to the second,
`2026-11-09T07:05:03Z`, the attempt stamp's instant), says how to let
dispatch pick the work up again, and ends with a hidden marker:

```text
<!-- fffactory:dispatched kind=epic repository=product work_item=101 factory=fff-aaaa1111 worker=builder-1 agent=agent-1 launched_at=2026-11-09T07:05:03Z -->
```

The marker's pairs are separated by single spaces, each value with whitespace,
`%`, `<` and `>` percent-encoded (read back with `decodeURIComponent`), so it
stays one HTML comment whatever the agent's ID. It is posted with `gh issue
comment N --repo OWNER/NAME --body-file -`, the body on standard input, never an
argument, in the caller's environment within a command's 15 minutes, only once
`startRun` answered `started`: a launch that fails posts nothing (and skips
the work). A post that fails (`gh` exiting non-zero or timing out) leaves the run
launched and its slot taken; its `started` entry carries `warning`, `pickup
comment failed: ` and the error, and the tick goes on and exits 0.

The marker also holds the work. Dispatch reads its own GitHub login once a
tick, when the first work item's readiness needs it (`gh api user --jq
.login`), and each epic's or issue's comments first in its readiness (`gh issue
view N --repo OWNER/NAME --json comments`, which reads every comment, however
many pages). A comment carrying the marker and written by that login, compared
regardless of case (`isPickupMarker`), holds the work: it is skipped `picked up
by dispatch`, whatever worker or factory picked it up, and nothing more of it
is read. A marker by any other author, a person's quoted or pasted one, holds
nothing. A login it cannot read (`gh` failing, or answering an empty one:
`dispatch's GitHub login could not be read`) or comments it cannot read fail
the tick before that work is launched, so missing comments never launch work
twice.

Re-dispatching held work is a human act: delete the marker comment on the
work's issue. That lifts only the marker's hold: a run any target holds for it
(`existing dispatched agent`) and, for an epic, its remote
`epic/N` branch still hold it. Dispatch never edits or deletes a comment, its
own included.

Tested in `tests/domain/dispatch-policy.test.ts` (the comment's text, the
marker's encoding, recognition by author and case, the skip and failure words)
and `tests/host/dispatcher.test.ts` with the stand-in `gh`: exactly one comment
after the launch, its body on standard input and in no argument, its `worker=`
and Worker line naming the target launched on, its factory the foreman's
configuration's; dispatch's own marker holding the epic before its tasks are
read, also for a next tick holding none of the runs; another author's marker
holding nothing; the login read once a
tick and each epic's and issue's comments; a failed post reported in the
summary with the run launched and the tick ending; no comment when the launch
fails; and a login or comments it cannot read failing the tick with nothing
launched.

## Capacity

A target has two dispatch lanes, `epic` and `issue`, so neither kind of work
waits on the other. Each kind of work runs in the lane named for it
(`WorkKind`, `laneOf`), and every run dispatch launches carries its lane in its
launch identity ([execution backend §Start](execution-backend.md#start)):
epics in the `epic` lane, standalone issues in the `issue` lane. Each lane's
slots, how many dispatched runs it holds at a time on a target, are that
host's `hosts[].lanes` in factory.json
([instance configuration](instance-configuration.md#document-schema-version-2)),
which reach the dispatcher only through the foreman's configuration
([foreman §Its configuration](foreman.md#its-configuration)): never a default
in the worker; the dispatch projection carries none
([Activation](#activation)). With `"epic": 2` on a host, applied, the dispatcher runs two epics at once
there. A lane with 0 slots keeps that target off that kind of work: it
launches nothing there, and work placed nowhere else is skipped with the full
lane's words below, the summary's `cap` showing the 0.

Capacity is per target per lane. The dispatcher counts the runs holding a
lane's slots on a target from that target's runs, read once a tick through the
dispatch-target port ([The dispatcher](#the-dispatcher), step 4), never from a
Paseo status: the port's adapter translates Paseo's agents as for every other
gate ([control plane §Agent states](control-plane.md#agent-states)). It
counts the lane's agents it launched (`dispatched`) that are `working` or
`needs_input`, by the [busy rule](control-plane.md#the-busy-rule)
(`workerActivity`, `busyDispatched`): an agent waiting on a permission holds
the slot, and a `finished`, `failed` or `stopped` one never does, however long
it stays listed. It launches in a target's lane while those runs, with each
launch of the tick counted as it starts (`takeSlot`), are fewer than the
lane's slots (`capacityReached`). An agent dispatch did not launch, such as
one a person started on the target, never counts, and neither does a
run dispatch launched before lanes, which carries none: it counts in no lane.
A full lane skips only its own kind of work: an epic with `host cap reached`,
whatever the `issue` lane holds, and a standalone issue with `issue lane
full`, whatever the `epic` lane holds.

A target whose runs cannot be read never reads as a free slot or as no
duplicate: it is `unknown` with its reason in fffactory's words, never Paseo's
output, the summary lists it under `unknown`, and the work of every repository
it places is skipped (`a target placing the repository could not be read:
KEY`), while other work proceeds. The tick no longer fails for it: one worker
down never stops the factory. The remote adapter reads one malformed agent (an
unknown status, a malformed ID) as the whole list unreadable rather than
skipping it, since skipping it could free a slot it holds, and ignores fields
it does not know ([execution backend §Reading](execution-backend.md#reading)).

Tested in `tests/domain/dispatch-policy.test.ts` (each lane's count, its
capacity by its configured slots, a lane with 0 slots always full, a run
counting only in its own lane and one without a lane in none) and
`tests/host/dispatcher.test.ts`: each state, dispatched or not, holding the
slot or not; each target's runs read once, for every lane and the duplicate
check; with `"epic": 2` in the configuration, two ready epics launched in one
tick, a third skipped with `host cap reached` and the next tick finding both
slots taken, `cap` showing the configured slots; a lane with 0 slots launching nothing, `cap` showing it; a busy run
without a lane filling none, a busy run in the `issue` lane leaving the `epic`
lane free, and a run launched before lanes still holding its epic; the
summary per target; the agents of `tests/host/fixtures/activity-agents.json`,
as `host agents` prints them, in the `epic` lane; and a target whose runs
cannot be read offering no slot, its work skipped with nothing prepared or
launched and its reason in the summary. The remote adapter's reading of
Paseo's agents is `tests/host/paseo-remote.test.ts`'s.

### Per target

The foreman chooses among every dispatch target, each host factory.json
declares ([foreman §What the foreman is told](foreman.md#what-the-foreman-is-told)),
read through the dispatch-target port, listed or unknown with its reason
([execution backend §Reading](execution-backend.md#reading)). Capacity is
then per target per lane: a listed target's lanes are counted from its own
runs by the same busy rule (`busyDispatched`) against its own configured
`lanes` (`capacityReached`), a 0-slot lane still always full. An unknown
target offers no slot, and one placing the repository never reads as no
duplicate ([Choosing a target](#choosing-a-target)). These rules are pure
(`src/domain/dispatch-policy.ts`); the dispatcher applies them
([The dispatcher](#the-dispatcher)).

### Choosing a target

Every target read as the tick starts (`tickTargets`), in `hosts[]` order,
the rules choose where a ready work item may launch (`targetChoice`), the
first that applies deciding:

1. A repository no target places is not dispatched: its work is no skip
   (`unplaced`).
2. A target placing the work's repository that could not be read skips it,
   naming the first such target in `hosts[]` order: `a target placing the
   repository could not be read: KEY` (`SKIPS.targetUnknown`). A run there
   cannot be ruled out. Work whose repository it does not place proceeds.
   A run on an unknown target that no longer places the repository (its
   placement changed since launch) is not ruled out: only the pickup marker
   and, for an epic, the remote `epic/N` branch hold the work
   ([phase-5 decisions](../roadmap/factory-foreman/phases/phase-5/decisions.md),
   §Capacity, duplicates and an unreadable target).
3. No listed target placing the repository has a free slot in the work's
   lane: `host cap reached` for an epic, `issue lane full` for an issue
   (`SKIPS.laneFull`), as on one worker today.
4. A run dispatch launched for the work's launch identity on any listed
   target, placing the repository or not, finished or not, holds it
   (`launchedFor`): `existing dispatched agent`, its blocker the first such
   run on the first target holding one, in `hosts[]` order (`heldBy`,
   [What blocks skipped work](#what-blocks-skipped-work)).
5. Otherwise its candidates are the listed targets placing the repository
   with a free slot in its lane, ordered by most free slots there, ties in
   `hosts[]` order. The dispatcher asks them in that order to prepare the
   checkout, a refusal or an unknown answer handing the work to the next; once
   every one failed, the work is skipped naming each with its reason
   (`SKIPS.unprepared`). It launches on the first prepared, and never on
   another once that launch failed (`SKIPS.notStarted`)
   ([The dispatcher](#the-dispatcher), step 6).

A run launched in the tick takes its target's slot in its lane (`takeSlot`)
before the next choice, so the next item sees it, and so does a launch that
failed, which may still start there; only a listed target takes one.

The tick's summary (`targetsDispatchSummary`, [above](#the-dispatcher)) has
`cap`, `running` and `running_after` per target per lane, each an object naming every listed target by its key,
in `hosts[]` order, each naming every lane (`"cap": {"builder-1": {"epic":
1, "issue": 1}}`); `unknown`, after `running`, lists every unknown target
with its reason (`key`, `reason`); each `started` entry names the target it
launched on (`target`).

Tested in `tests/domain/dispatch-policy.test.ts` (each candidate rule, the
order and its ties, slots taken within a tick and only on a listed target, a
duplicate on another target, finished or not, and another work's run none,
the unknown skip and an unknown target not placing the repository, a 0-slot
lane, no candidate in each lane, which rule is said first, a repository
placed nowhere, the summary's shape, its skips' blockers among it, the
holding run as the duplicate's blocker, the first by target in `hosts[]`
order, none for an unknown target or a full lane, and the words of every
candidate failing to prepare and of a run not started).
`tests/host/dispatcher.test.ts` runs them in the tick
([The dispatcher](#the-dispatcher)).

## The `WorkflowQueue` connector

FFFactory owns the FFFlow/GitHub readiness logic for now, isolated behind the
`WorkflowQueue` port (`application/workflow-queue.ts`). Its adapter
(`infrastructure/ffflow-github-workflow-queue.ts`) can invoke only the fixed
root activator operations `dispatch adoption`, `dispatch reconcile` and
`dispatch inspect`. Adoption runs the dispatcher's adoption check in process
([The dispatcher](#the-dispatcher)): on the foreman's host, it checks every
repository the foreman's configuration carries, placed on any target, with the
active release's FFFlow checker, as `factory`, launches no work, and answers
the keys of those that failed, which the adapter passes to the gate
([Adoption across targets](#adoption-across-targets)). Reconcile streams the canonical desired
projection on standard input. The worker removes the legacy dispatcher, skill
and schedule, drops to `factory` for Paseo and repository operations, persists
the projection and observed result, and reports `active` only after the real
trigger, the foreman's tick timer, matches. Pending and not-requested
projections actively disable a previous timer.
Every reconcile then registers the placed checkouts through the worker's
execution backend ([Repository registration](#repository-registration)) and
returns its result in the inspection, which the adapter passes on unchanged.
A [skipped worker](#skipped-workers) is sent no projection, so its trigger is
left as it is.
The adapter never invokes a removed v1 command or an arbitrary sudo command.

## Repository registration

Every repository factory.json places on a worker is made available for
supervision through the worker's
[execution backend](../../CONTEXT.md#execution-backend), so the operator can
work on it from the backend's own client without adding it by hand.

### When it runs

On every `dispatch reconcile`, once the trigger is reconciled, the worker's
endpoint (`reconcileDispatch`, `src/host/dispatch.ts`) reads the host's
repository manifest at `REPOSITORY_MANIFEST_PATH` and keeps every checkout it
places that is present on disk as a directory, whatever its sync result: an
unresolved checkout is still one the operator wants to open. A placed checkout
not yet cloned is left out, and so is one reached through a symbolic link (the
repository root, the checkout, or any directory between), as the sync program
refuses it ([repositories](repositories.md)). It hands those to the selected
[execution backend](execution-backend.md#the-executionbackend-contract), never
to Paseo directly, chosen once from the one selection point
(`executionBackend`) with all its calls within one two-minute budget. The result is
the inspection's `repository_registration`
([host protocol §The dispatch inspection document](host-protocol.md#the-dispatch-inspection-document)),
in the result the endpoint persists and in the one it returns.

- It runs whatever the projection: requested and active, pending, or not
  requested, and also when the trigger did not reconcile (`failed`). Only a
  projection refused before anything changes (invalid, or for another worker)
  registers nothing. Teardown's dispatch stop sends the same not-requested
  projection ([Stopping dispatch](#stopping-dispatch)), so it registers too,
  harmlessly, before the machine is destroyed.
- Its outcome never changes the dispatch state, the blockers, the trigger or
  the inspection's `changed`, which stay the trigger's. A registration failure
  is reported in `repository_registration` alone.
- It only adds. A project removed in Paseo is registered again on the next
  reconcile: placement means shown. To stop showing one, unplace it; its project
  stays, as an unmanaged checkout does
  ([repositories §Unmanaged checkouts](repositories.md#unmanaged-checkouts)).
- Without a manifest (the repository stage has never reached the worker),
  nothing placed is present: the backend is asked nothing and the result has no
  checkouts. A manifest that cannot be read or is invalid places nothing known,
  so nothing is registered and the inspection carries no
  `repository_registration`, rather than a result claiming nothing is placed.
  That is never silent: every apply's repository stage writes the canonical
  manifest before dispatch, so during an apply it can be invalid or unreadable
  only where that delivery did not complete, which the stage reports `skipped`
  ([repositories](repositories.md)), leaving the apply partial (exit 2) with a
  rerun as its next action.
- Anything unexpected the registration throws records none, and the trigger's
  result is persisted as it is. That gap is unreported: apply cannot tell it
  from a result written by an earlier release. Only a defect throws there,
  since the backend's commands return outcomes rather than throwing.
- `dispatch inspect` returns the stored registration unchanged, also when it
  reports the trigger drifted. A stored result without it, written by an
  earlier release, still parses, with no registration.

Apply reports it ([plan and apply §Apply](plan-apply.md#apply)). The plan's
Dispatch row names the registration of the repositories factory.json places
on each worker. Each reconciled worker's dispatch outcome (`active`, `pending`
or `not_requested`, unchanged by it) carries the registration its reconcile
returned (`apply-dispatch.ts`); one that failed is never a failure but a gap
(`registrationGap`): the worker is not ready, the Result names each
unregistered checkout with its reason and the Next block ``Rerun `fffactory
apply` ``, and apply exits 2, never 1. Every checkout `registered` or `present`
adds nothing to the Result, and neither does a worker reporting none.

It runs here because the activator already allows `dispatch reconcile`: the
change ships as release code and reaches existing workers through `fffactory
upgrade` and apply. A new activator action would not, the activator being
first-boot user data, never updated.

Tested in `tests/host/dispatch.test.ts`: the placed checkouts present on disk
are registered for active, pending and not-requested projections, through the
auth wrapper as `factory`, and stored; one not cloned, not a directory, or
reached through a symbolic link (the repository root's too) is left out; a
registration failure leaves the state, the trigger's calls and `changed` as
they are, on a first run and a rerun; one that throws records none and the
trigger's result is still stored; the backend's calls share one budget;
without a manifest the backend is asked nothing; an invalid or unreadable one
records no registration; inspection returns the stored one, also when the
trigger drifted; an older stored result parses, with none.
`tests/domain/dispatch-projection.test.ts` covers the field's place, its
document and its reader, and `tests/host/protocol-contract.test.ts` the shared
fixtures.

### The execution backend

Moved to [execution backend §The `ExecutionBackend` contract](execution-backend.md#the-executionbackend-contract).

## End-to-end verification

Apply's last stage joins every declared worker's outcome across the stages into
one composite verdict per worker and for the factory (`verify-factory.ts`). That
join is pure: it reads the outcomes the stages produced and reaches no worker
itself. With a foreman placed, the stage also inspects what the foreman reads,
on the foreman's host, and the factory is not ready while the foreman is not
([plan and apply §Verifying the foreman](plan-apply.md#verifying-the-foreman)). A
worker is ready when its release is healthy, its repositories synchronized, its
control plane fully applied (not deferred or failed) and its requested dispatch
was observed active after the trigger's reconciliation; the factory is ready when every worker is. A pending dispatch, a
deferred maintenance or a skipped worker is not a failure, but the factory has
not reached its requested end state until a later apply completes it, and
`fffactory apply` exits 2. A failed dispatch reconciliation is a command failure
and exits 1. A worker whose execution backend left a placed checkout
unregistered ([Repository registration](#repository-registration)) is not ready
either, its dispatch verdict as it is: its details name each such checkout,
`PATH is not registered: REASON`, then ``Rerun `fffactory apply` ``, and apply
exits 2.

Tested in `tests/application/apply-dispatch.test.ts` (every gate, skipped and
stopped workers, and the registration each reconciled outcome carries, none
from a document without it or a trigger that did not reconcile, the gap a failed
checkout leaves, and a failed outcome's next actions) and `tests/application/verify-factory.test.ts` (each verdict,
skips and stopped workers, and a registration gap leaving a worker not ready
with its dispatch verdict unchanged).

A worker the workers stage skipped keeps whatever release it had: its release
verdict is `skipped`, `Release left as is: SUMMARY`, never `absent`, and a
skipped dispatch is `Dispatch left as is` (with its own summary when the
workers stage installed the worker); the operation record keeps each worker's
verdict and these details. Apply's Result shows the factory's verdict as its
`Verification` row, and each worker's stages under its row, a dispatch skipped
for the workers stage's reason saying only `skipped`; the skips' next actions
are said once, in the Next block
([plan and apply §What apply prints](plan-apply.md#what-apply-prints)):

```text
  ! builder-1          skipped · Paseo maintenance is deferred while agents may be busy
    ! Control plane   deferred · Maintenance (paseo-package, service-definition, listen-address) was deferred while 1 agent is working on fff-abcd1234-builder-1; it stays on its complete current release
    ✔ Repositories    synchronized
    ↷ Dispatch        skipped
  ! Verification       The factory is not ready: 1 of 1 workers need attention
```

## Readiness progression

With dispatch, the per-worker readiness progression
([readiness §Dispatch](readiness.md#dispatch)) runs
`initialized -> … -> usable -> dispatch pending or active`. Apply reports the
dispatch state and, when pending, the blocking gates and their next actions.
`status` calls the fixed `dispatch inspect` activator operation, which reads the
persisted result and checks the actual trigger, the foreman's tick timer and
any legacy schedule or skill left over, without changing it. It shows
`active`, `pending`, `not_requested` or a failed/unreadable state, with what
drifted, and the persisted blockers; a requested host is never reported active from the
configuration flag alone.

## Layer mapping

| Concern | Layer | Where |
| --- | --- | --- |
| The gate matrix, requested-versus-active state, and the readiness progression | domain (pure) | `src/domain/dispatch-readiness.ts` |
| The `WorkflowQueue` port | application | `src/application/workflow-queue.ts` |
| The dispatch stage over the port | application | `src/application/apply-dispatch.ts` |
| Stopping dispatch on one worker over the port | application | `src/application/stop-dispatch.ts` |
| The end-to-end verification stage | application | `src/application/verify-factory.ts` |
| The FFFlow/GitHub adapter over `HostTransport` | infrastructure | `src/infrastructure/ffflow-github-workflow-queue.ts` |
| The versioned desired and observed dispatch documents, the not-requested projection that stops dispatch and how stopping ended (`DispatchStop`) | domain (pure) | `src/domain/dispatch-projection.ts` |
| The root endpoint, the retired Python dispatcher's removal, privilege drop, persisted observation, the trigger reconciled and inspected through `DispatchTrigger`, and registering the placed checkouts present on disk after the trigger | host | `src/host/dispatch.ts` |
| Dispatch policy: the placed repositories, which issues are standalone work (`standaloneIssue`), readiness, each lane's capacity by the busy rule against its configured slots (`capacityReached`), choosing a target among every target read (`tickTargets`, `targetChoice`, `takeSlot`) and the summary across targets (`targetsDispatchSummary`), the launch's names and invocation by kind (`workEpicInvocation`, `workIssueInvocation`, its TODO), the pickup comment and its marker's hold (`pickupComment`, `isPickupMarker`), what blocks skipped work (`Blocker`, `Skip`, `openPullRequestSkip`, `branchExistsSkip`, the duplicate's in `targetChoice`), and the summary | domain (pure) | `src/domain/dispatch-policy.ts` |
| The dispatcher: the foreman's configuration (its factory, repositories and targets), epics and standalone issues (`epicTick`, `issueTick`), GitHub and Git reads as `factory`, dispatch's login and each epic's or issue's comments, the pickup comment posted after a launch, naming its target, its only GitHub write, the lock and, until no worker runs a release from before #142, the Python dispatcher's (`RETIRED_DISPATCH_LOCK`, from the Paseo adapter), the adoption check on its own host (also in process from root for `dispatch adoption`), every target's runs read once through the dispatch-target port (`readTargets`, `DispatchTargets`, `hostTargets`), its candidates asked in turn to prepare and the run started on the prepared one, naming no backend's command, the open pull requests read with the fields a blocker names; and a worker's preparation of a checkout on request (`prepareCheckout`, `host dispatch prepare`'s) | host | `src/host/dispatcher.ts` |
| The preparation's document and its parser (`preparationJson`, `parsePreparation`) | domain (pure) | `src/domain/dispatch-preparation.ts` |
| `host foreman tick` and `host dispatch prepare ALIAS --json [--hold]`, refused as root | host (driving) | `src/cli/commands/host.ts` |

The trigger's seam, its systemd adapter and the legacy cleanup's layers are in
[dispatch trigger §Layer mapping](dispatch-trigger.md#layer-mapping); the
`ExecutionBackend` seam's, its adapter's and the registration result's in
[execution backend §Layer mapping](execution-backend.md#layer-mapping). None of
dispatch's own modules names Paseo's behavior (#93's
[quarantined](execution-backend.md#the-quarantine) names aside): they reach the
backend and the trigger only through their seams
([execution backend §The boundary](execution-backend.md#the-boundary)).

Introduced by v2 epic E3 ([phase 3](../roadmap/fffactory-v2-roadmap/phases/phase-3.md)). Skipped workers:
release 0.0.2, from the M2 acceptance run. A delivered
GitHub token's next action: [#70](https://github.com/yaunder/fffactory/issues/70).
Stopping dispatch: [#84](https://github.com/yaunder/fffactory/issues/84).
Capacity from `host agents`: [#100](https://github.com/yaunder/fffactory/issues/100).
The execution backend's repository registration: [#133](https://github.com/yaunder/fffactory/issues/133);
registered on every dispatch reconcile: [#134](https://github.com/yaunder/fffactory/issues/134).
Narrowed to policy and activation, the trigger and the backend split out:
[#139](https://github.com/yaunder/fffactory/issues/139). The dispatcher in
TypeScript, then `host dispatch run`: [#142](https://github.com/yaunder/fffactory/issues/142)
([#107](https://github.com/yaunder/fffactory/issues/107)). The workflow queue's
words backend-neutral:
[#145](https://github.com/yaunder/fffactory/issues/145). Dispatch lanes:
[#164](https://github.com/yaunder/fffactory/issues/164); counted by the
configured slots: [#190](https://github.com/yaunder/fffactory/issues/190).
The pickup comment: [#165](https://github.com/yaunder/fffactory/issues/165). Standalone issues
with `work-issue`: [#166](https://github.com/yaunder/fffactory/issues/166).
The checkout's preparation on request, `host dispatch prepare`:
[#207](https://github.com/yaunder/fffactory/issues/207); held for the foreman
to read, `--hold`: [#208](https://github.com/yaunder/fffactory/issues/208).
Choosing a target: [#209](https://github.com/yaunder/fffactory/issues/209).
The foreman's tick its one path, `host dispatch run`, the dispatch skill and
the Paseo schedule removed: [#221](https://github.com/yaunder/fffactory/issues/221).
What blocks skipped work: [#231](https://github.com/yaunder/fffactory/issues/231);
the open pull request list's command and reading shared with the foreman's run
reads: [#232](https://github.com/yaunder/fffactory/issues/232); blocked work
joining the skips to their holders:
[#233](https://github.com/yaunder/fffactory/issues/233) (epic
[#229](https://github.com/yaunder/fffactory/issues/229)).
