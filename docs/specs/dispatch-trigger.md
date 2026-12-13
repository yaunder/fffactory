# Dispatch trigger

The [trigger](../../CONTEXT.md#trigger) decides when dispatch runs on a worker:
it starts the dispatch tick on the declared cadence, and changes nothing
about what may run. Since the cutover
([#219](https://github.com/yaunder/fffactory/issues/219)) it is the foreman's
tick timer, `fffactory-foreman-tick.timer`, a systemd timer on the foreman's
host that starts `fffactory host foreman tick`
([§The foreman's tick timer](#the-foremans-tick-timer)). Paseo's schedule,
its first adapter, is no longer chosen, and every reconcile removes what it
left ([§The cutover](#the-cutover)). Design:
[portable execution §Proposed responsibility split](../designs/portable-execution.md#proposed-responsibility-split).

The trigger is one of Orchestration's three peer parts, beside dispatch policy
([dispatch](dispatch.md)) and the execution backend
([execution backend §Orchestration's three parts](execution-backend.md#orchestrations-three-parts)).
It varies independently of the backend: scheduling is separable from hosting
runs.

## The trigger's contract

The trigger answers to the versioned desired dispatch projection
(`src/domain/dispatch-projection.ts`), which the dispatch stage sends through
the `WorkflowQueue` ([dispatch §The `WorkflowQueue` connector](dispatch.md#the-workflowqueue-connector)):

- **Reconcile to the projection.** An active projection has the factory's one
  trigger start the dispatch tick on the foreman's cadence; any other
  projection has none. Reconciling is a live change: it never restarts the
  backend or interrupts a run, and a tick in flight finishes.
- **Inspect.** Check the actual trigger against the projection without
  changing it, so `dispatch inspect` reports drift rather than repairing it.
- **Overlapping ticks must be safe.** systemd never starts the tick's oneshot
  service while it still runs, and the tick itself holds an exclusive lock for
  the whole tick, `/home/factory/.local/state/fffactory/dispatch.lock` in the
  `factory` account's own state directory
  ([foreman §The tick](foreman.md#the-tick)): taken without waiting, a held
  lock skips the tick before it reads an agent, an epic or an issue, runs a
  sync or launches anything. While `/home/factory/.paseo` is there it also
  holds the lock the Python dispatcher of a release before #142 holds,
  `/home/factory/.paseo/factory-dispatch.lock`, so a tick an older release's
  schedule started, still running at the cutover, never overlaps it
  (`TODO(re-evaluate when no worker runs a release from before #142)`). Tested
  in `tests/host/dispatcher.test.ts` (each lock held skipping the foreman's
  tick before anything runs; `host dispatch run` failing on either).

### The `DispatchTrigger` interface

The worker reaches its trigger only through `DispatchTrigger`
(`src/host/dispatch-trigger.ts`), a worker-side seam beside
[`ExecutionBackend`](execution-backend.md#the-executionbackend-contract), not an
operator-side port: nothing on the operator side calls it. Its one selection
point, `dispatchTrigger`, is hardwired to the foreman's tick timer, given the
Paseo backend's legacy schedule to remove, until a second adapter exists
(`TODO(re-evaluate when a second dispatch trigger adapter is built)`); each
command the trigger runs is within the timeout it is chosen with, the
endpoint's 15 minutes.

- **`reconcile(projection)`** brings the trigger to the projection, which the
  endpoint has already persisted as desired state
  (`DISPATCH_PROJECTION_PATH`): present and matching when it is active, absent
  otherwise. It answers the trigger as it left it.
- **`inspect()`** checks the trigger against the persisted projection, changing
  nothing.

Both answer a `TriggerInspection` in fffactory's states: `active` (present and
matching an active projection), `absent` (none, for any other), or `drift`
(differing from it, with what differs in fffactory's words), each with the
trigger's identity when one was found; or `unknown` with fffactory's reason
when it could not be read, never taken as matching. No trigger output reaches
an answer.

The root endpoint (`workerDispatch`, `src/host/dispatch.ts`) decides when to
ask: on a reconcile, it inspects the trigger only when the persisted projection
is the one received, persists the projection, then reconciles unless that
inspection was `active` or `absent`; a reconcile answering anything else is
`dispatch trigger did not reconcile: REASON`, the trigger's reason or what
differs. `dispatch inspect` inspects alone, and anything but `active` or
`absent` is `dispatch trigger differs from its recorded state: REASON`, so a
legacy schedule or skill left over is named
(`… the legacy dispatch schedule remains`). The persisted desired and observed
dispatch documents are the same whichever trigger answers.

### The foreman's tick timer

The systemd adapter (`systemdTrigger`, `src/host/systemd-trigger.ts`) drives
`fffactory-foreman-tick.timer`, which the `foreman` install step writes on the
foreman's host, from `foreman.dispatch.interval`, and never enables
([host protocol §The foreman step](host-protocol.md#the-foreman-step)). It runs
as root, through the activator's `dispatch reconcile` and `dispatch inspect`,
each `/usr/bin/systemctl` command with only `PATH` and `LANG` in its
environment.

- **Reconcile.** First the cutover ([below](#the-cutover)): the legacy
  schedule, then the legacy skill. Then, for an active projection, `systemctl
  enable --now fffactory-foreman-tick.timer`, only once nothing of the legacy
  trigger remains, so the timer starts only after reconcile removed the
  schedule: a legacy schedule it could not remove or confirm gone, or a skill
  it could not remove, answers `unknown` with why, the timer left as it was.
  The first tick follows 60 s later (`OnActiveSec=60s`). For any other
  projection, `systemctl disable --now fffactory-foreman-tick.timer` while the
  timer's unit file is there, whatever the cleanup found, so stopping always
  goes ahead. A host without the unit file, such as one that is not the
  foreman's or whose foreman has no interval, has nothing to disable; it asks
  systemd, and runs `systemctl stop fffactory-foreman-tick.timer` only if
  systemd still reports the timer active (its file removed without a
  reload). Disabling or stopping stops the timer, never its service: a tick
  in flight finishes. A command that does not succeed answers `unknown` with
  how it ended (`systemctl enable --now fffactory-foreman-tick.timer exited
  with status 1`); a cleanup that did not complete, after a stop, answers
  `unknown` with its reason. Then the timer as systemd reports it
  (`systemctl show fffactory-foreman-tick.timer
  --property=UnitFileState,ActiveState`): `active` when the projection is
  active and the timer enabled and active, `absent` when it is not and the
  timer neither, `drift` otherwise (`fffactory-foreman-tick.timer is not
  enabled and active`, `… is enabled or active`), `unknown` when systemctl
  could not say (`fffactory-foreman-tick.timer could not be read`).
- **Inspect.** The persisted projection read and parsed (`unknown` when it
  cannot be: `the persisted dispatch projection could not be read (CODE)`,
  `… is invalid`), then the legacy schedule found, the legacy skill looked
  at, and the timer, changing nothing. Every difference is named, in that
  order, joined by `; `: `the legacy dispatch schedule remains`, `the legacy
  dispatch skill remains`, then the timer's. A legacy schedule or skill it
  cannot read is `unknown`, never taken for none.
- Its identity is the timer's name while the timer is enabled, else none.

A change of the interval on a host whose timer is enabled needs nothing from
the trigger: the `foreman` step rewrites the timer and runs `systemctl
daemon-reload`, and systemd, re-reading the unit, has a waiting timer
recompute its next run from the new `OnUnitInactiveSec`, from the last tick's
end, with no restart (systemd 252's `timer_coldplug` and `timer_enter_waiting`,
`src/core/timer.c`, read for #219).

Tested in `tests/host/systemd-trigger.test.ts` (the cutover's order before the
timer is enabled; an active projection whose legacy schedule could not be
removed never enabling it; a pending or not-requested projection removing
the legacy schedule and skill then disabling the timer; no unit file, nothing
disabled, and a timer still running without it stopped, or `unknown` when it
would not stop; the legacy skill's paths as links to directories elsewhere
removed, those directories and their files kept; a stop going ahead when the
cleanup failed; enable and disable failing; a timer left otherwise drift; a skill it cannot look at; the exact
commands and environment; every inspection, each difference named, and each
unreadable part unknown; the selection point choosing it, the legacy schedule
found through Paseo's auth wrapper as `factory`), and through the endpoint and
the production selection in `tests/host/dispatch.test.ts` (an active
projection removing the legacy schedule and skill, then enabling the timer;
teardown's stop, `dispatch-not-requested.json`, disabling it, a rerun changing
nothing; a leftover schedule or skill named as drift by inspect, and repaired
by the next reconcile).

### The cutover

Every reconcile, active or not, first removes what the Paseo trigger left on a
worker upgraded from a release before the cutover, whenever present:

- **The legacy schedule.** Every Paseo schedule named `factory-dispatch`, or a
  name beginning with it, as the schedule reconciler found it: listed with
  `schedule ls --json` and deleted by its ID with `schedule delete ID --json`,
  as `factory` through the active release's auth wrapper, every command within
  the trigger's timeout (`paseoLegacySchedule`, `src/host/paseo-backend.ts`,
  the only code here naming Paseo's CLI). A listing that fails or is not a
  list of schedules with IDs Paseo accepts is `unknown` (`listing Paseo's
  schedules exited with status 1`, `Paseo's schedule list was invalid`), so is
  a deletion that fails (`removing the legacy dispatch schedule exited with
  status 1`); neither deletes anything more.
- **The legacy skill.** `/home/factory/.agents/skills/dispatch` and Claude
  Code's link to it, `/home/factory/.claude/skills/dispatch`, each removed
  when there, the final link never followed (`LEGACY_SKILL_PATHS`); one it cannot
  look at or remove is `the legacy dispatch skill could not be removed
  (CODE)`.

`dispatch inspect` reports either one left over as drift, and the next `apply`
reconciles it away, since a drift is never a match. The cleanup carries
`TODO(re-evaluate when the release after 0.1.0 ships): drop the legacy
schedule and skill cleanup`. Tested in `tests/host/paseo-backend.test.ts` (the
schedule found by its name among others, every one removed by its ID and
nothing else, the commands' budget, and each failure in fffactory's words) and
`tests/host/systemd-trigger.test.ts`.

### The Paseo trigger

No longer chosen since the cutover; removed with `host dispatch run` and its
reconciler ([#221](https://github.com/yaunder/fffactory/issues/221)).
The Paseo adapter (`paseoTrigger`, `src/host/paseo-trigger.ts`) runs the active
release's schedule reconciler, `dispatch-schedule.sh`, over the persisted
projection: `--apply` to reconcile, `--check` to inspect. It runs it as
`factory` through `runuser` and `env -i` with `factory`'s clean environment
(`HOME`, `PATH`, `LANG=C.UTF-8`), and is the only worker code that adds
`PASEO_HOME` (`/home/factory/.paseo`) and points `FACTORY_PASEO_BIN` at the
active release's `paseo-auth.sh`. It reads the reconciler's answer,
`{host, status, schedule_id}`, from the last non-empty line of its stdout,
ignoring any earlier lines, only when its exit agrees with its status
(`active` and `absent` exit 0, `drift` exits 1); anything else is `unknown`,
with how the reconciler ended or that its answer was invalid; a `drift` says
`the dispatch schedule differs from the projection`. A reconcile's
answer must also name the projection's host and the state it declares, or it
is `unknown`. Tested in `tests/host/paseo-trigger.test.ts`; the endpoint over a
fake trigger (`tests/support/fake-dispatch-trigger.ts`) in
`tests/host/dispatch.test.ts`.

## The Paseo schedule reconciler

The schedule reconciler (`dispatch-schedule.sh`) ships in the release assets
(`assets/steps/dispatch/`) beside the dispatch skill. It reconciles
the one factory-owned schedule from the projection, as the unprivileged
`factory` account, refusing to run as root. It reads only host protocol
version 1's projection, whose `schedule` carried every schedule input: cron,
timezone, provider, model, mode and absolute working directory; version 2's,
which carries none ([#220](https://github.com/yaunder/fffactory/issues/220)),
it refuses as invalid. Nothing runs it since the cutover; it goes with the
dispatch skill ([#221](https://github.com/yaunder/fffactory/issues/221)). An
enabled declaration missing any input is incomplete; nothing is defaulted.

The reconciler finds the schedule by its `factory-dispatch` name, fails on more
than one, and changes it in place, keeping its ID and run history: any
difference in cadence, timezone, provider, model, mode, working directory or
prompt is one `paseo schedule update`, followed by `schedule resume` when the
schedule was paused, and a run limit or expiry that is set is cleared in the
same update (`--no-max-runs`, `--no-expires-in`, which Paseo 0.11.4 and later
honor and 0.9.1 misread as values). An ordinary update sends neither flag. Only a
schedule that no update can bring to the declared state is deleted and created
again, losing its history: a completed one, or one with a thinking option. It
reads the inspected schedule, run history included, on standard input, never as
an argument, so a large history neither reports drift nor stops reconciliation
([#43](https://github.com/yaunder/fffactory/issues/43)).

A `factory-dispatch` schedule whose target is an existing agent is invisible to
the reconciler: Paseo's `schedule ls` lists only new-agent schedules (0.20 adds
`--all`, and its table output, not the `--json` the reconciler reads, says on
standard error how many it hid), and `schedule inspect`, `update`, `pause` and
`resume` refuse any other with `Schedule not found`, in 0.15.0 and 0.20.3 alike.
So the reconciler cannot see one and would create a second schedule beside it;
its branch that recreates such a schedule is unreachable. A TODO at that branch
in `dispatch-schedule.sh` marks the fix: list with `schedule ls --all` and delete
it by ID.

Paseo keeps every run of a schedule in its record
(`~/.paseo/schedules/<id>.json`), and `schedule inspect` returns all of them.
0.20.3 has no setting that bounds or prunes that history, so it grows by one
entry per dispatch run for as long as the schedule lives
([Paseo 0.20.x](../research/paseo-0.20.x.md#verdict)). fffactory does not
edit Paseo's private state to trim it. When a run ends, Paseo archives its
workspace and its agent, the dispatch tick's own, by default, as 0.15.0 did (0.20's
`schedule create --archive-on-finish` only names that default, and the reconciler
never passes it); the runs dispatch launches are not that agent's children and sit
in their own workspaces ([execution backend §Start](execution-backend.md#start)),
so they stay listed.

Its behavior is held by the Python tests that ship beside it,
`assets/steps/dispatch/tests/test_dispatch_schedule.py`, run in CI (not by
`bun test`); the Paseo trigger's use of it by `tests/host/paseo-trigger.test.ts`.

## Layer mapping

| Concern | Layer | Where |
| --- | --- | --- |
| The desired and observed dispatch documents the trigger answers to | domain (pure) | `src/domain/dispatch-projection.ts` |
| The `DispatchTrigger` seam, `TriggerInspection`, and its one selection point | host | `src/host/dispatch-trigger.ts` |
| When the trigger is inspected and reconciled, and its answer in the persisted observation | host | `src/host/dispatch.ts` |
| The foreman's tick timer: the cutover, then the timer enabled or disabled, and inspected | host (adapter) | `src/host/systemd-trigger.ts` |
| The legacy Paseo schedule found and removed | host (adapter) | `src/host/paseo-backend.ts` (`paseoLegacySchedule`) |
| The Paseo trigger: the reconciler run as `factory` with `PASEO_HOME` and `FACTORY_PASEO_BIN`, and its answer read | host (adapter) | `src/host/paseo-trigger.ts` |
| The Paseo schedule reconciler | release assets | `assets/steps/dispatch/dispatch-schedule.sh` |

Only the Paseo backend's legacy schedule, the Paseo trigger and its
reconciler, with the reconciler's test, name Paseo's behavior here; `src/host/dispatch.ts` and the operator's
`WorkflowQueue` reach the trigger through its seam
([execution backend §The allow-list](execution-backend.md#the-allow-list)).

Split from [dispatch](dispatch.md) by
[#139](https://github.com/yaunder/fffactory/issues/139) (epic
[#136](https://github.com/yaunder/fffactory/issues/136)); the `DispatchTrigger`
seam and its Paseo adapter:
[#141](https://github.com/yaunder/fffactory/issues/141); the dispatch lock out
of `$PASEO_HOME`: [#142](https://github.com/yaunder/fffactory/issues/142); the
final allow-list: [#145](https://github.com/yaunder/fffactory/issues/145); the
foreman's tick timer and the cutover:
[#219](https://github.com/yaunder/fffactory/issues/219).
