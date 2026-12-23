# The factory foreman

Status: adopted in [0003](../decisions/0003-factory-foreman.md) on 2026-12-09;
implementation pending. This design adds no shipped command and authorizes no
factory operation; [AGENTS.md](../../AGENTS.md) continues to govern. Its spec,
[foreman](../specs/foreman.md), was born with the foreman's first behavior, its
placement in factory.json schema version 2 (phase 2).
The [roadmap](../roadmap/factory-foreman/roadmap.md) sequences the work and
records the reasoning behind each choice.

A factory that dispatches gets one **foreman**, the sole dispatch authority,
on a host factory.json declares. Workers become **dispatch targets**. The
operator talks to the foreman through an MCP server, read-only at first. One
release moves every factory that dispatches there.

## Why

Today dispatch runs separately on each worker that requests it
(`hosts[].dispatch`, [instance configuration](../specs/instance-configuration.md#schema-version-1)).
Each worker's dispatcher reads only its own execution backend's runs, takes
only its own lock, and coordinates with other workers only through GitHub.
That is enough for one worker and leaks at several:

- **Capacity is only per worker.** A worker counts the runs its own backend
  holds against fixed lanes of one slot each
  ([dispatch §Capacity](../specs/dispatch.md#capacity)). No limit across
  workers can be enforced, and a worker's slots cannot be declared.
- **Workers sharing a repository can race.** The dispatch lock is a file in
  the worker's own `factory` account
  ([dispatch trigger §The trigger's contract](../specs/dispatch-trigger.md#the-triggers-contract)).
  A tick checks the pickup marker, the remote `epic/N` branch and its own
  backend's runs, launches, and only then posts the marker
  ([dispatch §The dispatcher](../specs/dispatch.md#the-dispatcher),
  [§The pickup comment](../specs/dispatch.md#the-pickup-comment)). Two
  workers placing the same repository can both pass the check before either
  marks the work. Check-then-mark is no claim.
- **Supervision is split across workers.** A human reaches each run through
  that worker's own Paseo daemon
  ([execution backend §Connect](../specs/execution-backend.md#connect)); no
  one place shows what every worker is running or waiting on.

[Portable execution §Identity](portable-execution.md#identity-duplicate-prevention-and-recovery)
already names the requirement: before more than one worker can compete for the
same work, either coordinated claims or an enforced single-dispatch-owner rule
is needed. The foreman is the single owner.

## The role and its placement

A factory that dispatches has exactly one foreman. factory.json declares the
host it runs on: the factory's single worker, or another node. There is one
dispatch code path whatever the factory's size:

- A one-worker factory places the foreman on that worker and pays for no extra
  machine or network hop. It is today's dispatcher, dispatching to itself.
- Adding a worker adds capacity the foreman schedules into; it adds no second
  dispatcher.

`fffactory` stays the operating authority: in this direction `apply` installs,
places and verifies the foreman, and the foreman only dispatches.

## Dispatch targets

Workers host runs and keep their checkouts. Each still runs its execution
backend ([execution backend](../specs/execution-backend.md)) and keeps the
repositories factory.json places on it, synchronized by apply
([repositories](../specs/repositories.md)). Workers no longer select work:
choosing what runs, and where, is the foreman's. The foreman's host, when it
is a worker, is also a dispatch target.

## Reaching workers

Each worker's Paseo daemon already listens on the tailnet, at
`tcp://<factory ID>-<host key>.<tailnet>.ts.net:6767`
([control plane §Release-owned installation](../specs/control-plane.md#release-owned-installation)),
behind that host's own daemon password
([control plane §The daemon password](../specs/control-plane.md#the-daemon-password)).
The one host role every host shares may read every host's Paseo password
([provisioning §Modules](../specs/provisioning.md#modules)). A non-agent
client authenticated by the daemon password may list and answer any agent's
prompts
([Paseo 0.20.x research §Who may answer](../research/paseo-0.20.x.md#who-may-answer));
Paseo's own MCP tools serve only the agents a daemon launched. So the foreman
reaches each target's Paseo as such a client, over the tailnet, with that
target's password: `runs` and `startRun` on the foreman's port to a dispatch
target, `DispatchTarget`, against a remote daemon
([execution backend §A remote target](../specs/execution-backend.md#a-remote-target)).

Before a launch, today's dispatcher prepares the worker locally: it
synchronizes the placed checkouts, runs the FFFlow adoption check, and
requires a clean primary checkout at `origin/BRANCH`
([dispatch §The dispatcher](../specs/dispatch.md#the-dispatcher)). On a
remote target that preparation becomes a fixed worker operation the foreman
invokes, as the `fffactory host` operations are fixed today
([host protocol](../specs/host-protocol.md)). Phase 5 shipped it as
`host dispatch prepare`, run through the target's own Paseo daemon, the
adoption check staying on the foreman's host, which needs no checkout for it
([foreman §Dispatching across targets](../specs/foreman.md#dispatching-across-targets)).

## Rules and claims

In the first release the foreman's rules are today's dispatch policy,
unchanged: readiness, dependencies, duplicates, capacity and the pickup marker
(`src/domain/dispatch-policy.ts`,
[dispatch §The dispatcher](../specs/dispatch.md#the-dispatcher)). They sit
behind a seam the foreman calls, so what decides dispatch in the long term can
change without touching how the foreman reads work and launches runs.

With one dispatch owner, today's dispatch lock serializes every tick that can
launch anywhere in the factory, and the pickup marker holds launched work
across ticks. Together they are a sufficient claim; there is no claim store.

## Capacity

Each worker declares its lane slots, `epic` and `issue`, in place of today's
fixed one of each (`LANES`,
[dispatch §Capacity](../specs/dispatch.md#capacity)). The foreman counts each
target's runs per lane from that target's backend, by today's busy rule, and
launches on a target only into a free slot. Factory-wide caps are out of
scope. Per-host lane slots have shipped (`hosts[].lanes`,
[dispatch §Capacity](../specs/dispatch.md#capacity)), and so has the foreman
counting them across targets, each target's lanes from its own runs, an
unreadable target offering no slot
([dispatch §Per target](../specs/dispatch.md#per-target)).

## The MCP surface

The foreman's interface is an MCP server. At launch its tools only read:

- dispatch status;
- runs across every worker;
- stuck agents, and what each waits on: a pending permission or a question.

A worker the foreman cannot read is unknown, never empty. Tools that act on an
agent followed: sending it a prompt, queued behind its turn; stopping its turn;
and answering a permission it waits on, allowed once or denied, each call
logged with who made it. Each caller is served by role: every caller the
foreman admits reads, and only the operators factory.json names act, over the
tailnet alone ([decision 0005](../decisions/0005-foreman-roles.md),
[foreman §Roles](../specs/foreman.md#roles)). Ticking now and pausing dispatch come later; until
then stopping dispatch stays with `fffactory`. The MCP gateway planned over
Paseo
([research §The MCP gateway's two questions](../research/paseo-0.20.x.md#the-mcp-gateways-two-questions))
becomes this surface, not a second central service. The read-only surface
has shipped ([foreman §The MCP surface](../specs/foreman.md#the-mcp-surface)),
and so have the tools that act
([foreman §The tools that act](../specs/foreman.md#the-tools-that-act)).

## factory.json

factory.json moves to schema version 2. In outline:

- a top-level `foreman` holds its placement host and the settings
  `hosts[].dispatch` holds today: whether dispatch is enabled, cadence,
  timezone, provider, model, mode and working directory;
- each host gains its lane slots;
- `hosts[].dispatch` is gone.

A change to what an existing document means needs a new schema version
([instance configuration](../specs/instance-configuration.md#document-schema-version-2)).
Schema version 2 and the foreman's placement have shipped
([foreman §Placement](../specs/foreman.md#placement)).
The release gains a narrow v1→v2 migration: it moves one host's dispatch
settings to `foreman` and writes each host's lanes as one each; when the
foreman's placement is ambiguous it refuses, naming why. That delivers part of
M3's schema migration
([v2 design §Milestones](fffactory-v2.md#milestones)). The exact migration
rule, fields and their validation are phases 2 and 3's. Phase 2's has shipped:
`fffactory upgrade` migrates a schema-1 factory.json, placing the foreman
([plan and apply §From schema version 1](../specs/plan-apply.md#from-schema-version-1));
lanes join it in phase 3.

## What is removed

The release that ships the foreman removes, and phase 6 has removed
([#221](https://github.com/yaunder/fffactory/issues/221)):

- the per-worker dispatcher, `fffactory host dispatch run`, replaced by the
  foreman's tick, `fffactory host foreman tick`
  ([foreman §The tick](../specs/foreman.md#the-tick));
- the shipped dispatch skill, `assets/steps/dispatch/skill/`;
- the Paseo schedule trigger, `paseoTrigger`, and its reconciler,
  `dispatch-schedule.sh`, replaced by the foreman's tick timer
  ([dispatch trigger §The foreman's tick timer](../specs/dispatch-trigger.md#the-foremans-tick-timer));
- the local launch on the worker's `ExecutionBackend`, `startRun` and runs by
  work or lane: every launch goes through `DispatchTarget`;
- `scripts/repository-skills.sh`, which guarded the shipped skill.

The activator's dispatch words stay, since base generation 2 fixes them; only
the release endpoints behind them changed. `dispatch reconcile` removes the
legacy schedule and the installed skill from an upgraded worker
([dispatch trigger §The cutover](../specs/dispatch-trigger.md#the-cutover)).
AGENTS.md's capability routing says no skill ships.

## Layer mapping

Indicative, for L1; each phase's plan fixes its own.

| Concern | Layer | Where (indicative) |
| --- | --- | --- |
| Dispatch rules: readiness, dependencies, duplicates, pickup marker; capacity per worker per lane from config; choosing a target worker | domain (pure) | `src/domain/dispatch-policy.ts`, moved behind a policy seam the foreman calls |
| factory.json v2: `foreman`, per-host lane slots, no `hosts[].dispatch`; validation | domain | `src/domain/instance.ts`, `schemas/factory.schema.json` |
| v1→v2 migration in `fffactory upgrade` | application | `src/application/upgrade.ts` |
| Foreman tick: lock, read work, read every worker's runs, choose, launch, mark | application | a new foreman use case, from today's `src/host/dispatcher.ts` |
| Reaching a worker's Paseo from another host (start, runs) | infrastructure | an `ExecutionBackend` adapter over the tailnet with the target's daemon password |
| Worker-side preparation before a launch: repository sync, adoption check, clean checkout | host | a fixed worker operation the foreman invokes remotely |
| The foreman service on its host: unit, trigger, state | host | new; apply installs it |
| MCP read surface | infrastructure (driving adapter) | new; tailnet only |
| apply's dispatch stage becomes the foreman stage: placement, readiness gates per target and for the foreman's host, activation, cutover | application | `src/application/apply-dispatch.ts` and its successors |
| Removal: worker dispatcher, shipped dispatch skill, Paseo schedule trigger, `host dispatch run` | all | `assets/steps/dispatch/`, `host dispatch run` in `src/host/dispatcher.ts`, `src/host/paseo-trigger.ts` (done: #221) |

## Constraints

- **No worker bootstrap change.** A bootstrap change the release's worker
  side relies on raises the base generation, which `fffactory upgrade` refuses
  as `base migration`
  ([plan and apply §Compatibility refusals](../specs/plan-apply.md#compatibility-refusals-d11)).
  A worker keeps the activator it was bootstrapped with
  ([worker bootstrap §Files and directories](../specs/worker-bootstrap.md#files-and-directories));
  the release changes only the endpoints it invokes.
- **Cutover order.** Every per-worker schedule stops before the foreman
  activates, so no tick of the old dispatcher overlaps the foreman's.
- **The foreman never mutates infrastructure** and never takes the
  factory-wide lock ([provisioning §Lock](../specs/provisioning.md#lock)),
  which stays `fffactory`'s for mutating operations.
- **One release** carries the whole change, after phase 6. Its tag is pushed
  only on the user's request.

## Phases

`main` stays usable after every phase; the release follows phase 6. Each
phase's plan-chat resolves its questions; one is marked answered here only once
its phase has shipped.

1. **Direction on record.** Decision 0003, this design, and pointers to it. No
   behavior; no question left open.
2. **Schema v2: the foreman replaces `hosts[].dispatch`.** The foreman's host
   runs today's dispatcher for itself; apply removes dispatch elsewhere.
   - The exact `foreman` fields and their validation.
     *Answered:* a top-level optional `foreman`, its required `host` naming a
     declared host and `dispatch` holding schema 1's `hosts[].dispatch`
     settings unchanged, every one required once `enabled`
     ([foreman §Placement](../specs/foreman.md#placement)).
3. **Lanes per worker.** Lane slots per host, read in place of `LANES`.
   - Lane bounds, and whether a lane may have 0 slots.
     *Answered:* integers 0–16, 0 allowed, keeping a host off that kind of
     work
     ([instance configuration §Document, schema version 2](../specs/instance-configuration.md#document-schema-version-2),
     [dispatch §Capacity](../specs/dispatch.md#capacity)).
4. **The foreman service and the MCP read surface.** A service on the
   foreman's host reads every worker's runs and serves the read-only tools.
   - The MCP transport, and how the tailnet authorizes its clients.
     *Answered:* streamable HTTP from `fffactory-foreman.service` on the
     foreman's host, at `/mcp` on its tailnet IPv4 address, port 6768; every
     request authorized by tailnet identity, a user's device accepted and every
     tagged node refused, the operator's tailnet grant deciding which users
     reach the port
     ([foreman §The MCP surface](../specs/foreman.md#the-mcp-surface),
     [§Authorization](../specs/foreman.md#authorization)). Apply installs and
     verifies it, and `fffactory status` shows it.
5. **Dispatch across workers.** The foreman launches on any target.
   - Target choice when several workers place a repository.
     *Answered:* the listed targets placing it with a free slot in its lane,
     most free slots first, ties in `hosts[]` order; a refused preparation
     tries the next, a failed launch none; a target that could not be read
     skips its repositories' work
     ([dispatch §Choosing a target](../specs/dispatch.md#choosing-a-target)).
   - How the foreman invokes worker-side preparation remotely: SSH and a fixed
     host command, or an endpoint.
     *Answered:* neither: through the target's own Paseo daemon, with the
     password it already reads with, as a terminal in the checkout's workspace
     running the release's fixed `host dispatch prepare ALIAS --json --hold`
     ([host protocol §dispatch prepare](../specs/host-protocol.md#dispatch-prepare),
     [execution backend §Preparing](../specs/execution-backend.md#preparing)).
     The command holds after its document until the foreman kills it, since
     Paseo 0.20.3 discards a terminal's screen when its command exits; and a
     launch is `paseo run`'s own two requests, a worktree workspace and then
     its agent, since 0.20.3 renames the branch of a worktree `agents.create`
     makes ([execution backend §Launching](../specs/execution-backend.md#launching)).
     Both re-plans are recorded in the
     [phase 5 decisions](../roadmap/factory-foreman/phases/phase-5/decisions.md).
     Preparation on a worker over the tailnet remains to be verified live.
   - The foreman's GitHub credential, and what the pickup marker's `worker=`
     names.
     *Answered:* the factory-wide GitHub credential, delivered to the
     foreman's host as to every host
     ([instance configuration §A host that runs only the foreman](../specs/instance-configuration.md#a-host-that-runs-only-the-foreman));
     `worker=` names the target the run was launched on
     ([dispatch §The pickup comment](../specs/dispatch.md#the-pickup-comment)).
   - Which `hosts[]` fields a node that runs only the foreman needs.
     *Answered:* every field completeness asks of any host, `instance_type`,
     `root_volume_gib`, `lanes` and `paseo_password_secret`, and no
     `repositories`; no field marks it
     ([instance configuration §A host that runs only the foreman](../specs/instance-configuration.md#a-host-that-runs-only-the-foreman)).
6. **The tick moves into the foreman; old dispatch removed; release.**
   - The foreman's trigger: an in-service timer, or a Paseo schedule on its
     host.
     *Answered:* neither: a systemd timer and a oneshot service on the
     foreman's host, `fffactory-foreman-tick.timer` starting
     `fffactory-foreman-tick.service`, which runs `fffactory host foreman tick`
     as `factory` every `foreman.dispatch.interval`; the `foreman` install
     step writes both units and never enables the timer
     ([foreman §The tick](../specs/foreman.md#the-tick),
     [dispatch trigger §The foreman's tick timer](../specs/dispatch-trigger.md#the-foremans-tick-timer)).
     A tick's failure never takes down the MCP server, and no tick costs a
     model session.
   - How stopping dispatch reaches the foreman. Today teardown stops it on
     each worker ([dispatch §Stopping dispatch](../specs/dispatch.md#stopping-dispatch));
     whether a `fffactory dispatch stop` command retargets it at the foreman
     is open, and no release ships one.
     *Answered:* through `dispatch reconcile`, unchanged: an active projection
     enables the tick's timer, any other disables it, so teardown's stop,
     which sends the not-requested projection to every running worker, the
     foreman's host included, stops the foreman's tick; no new command
     ([foreman §Enabled by dispatch reconcile](../specs/foreman.md#enabled-by-dispatch-reconcile)).
     The tick and the removal have shipped
     ([#221](https://github.com/yaunder/fffactory/issues/221)); the release
     remains.

## Out of scope

- The foreman's long-term brain: how it decides beyond today's rules.
- Factory-wide capacity caps.
- MCP tools that tick or pause dispatch. Sending a prompt, stopping a turn and
  answering a permission have shipped
  ([foreman §The tools that act](../specs/foreman.md#the-tools-that-act)).
