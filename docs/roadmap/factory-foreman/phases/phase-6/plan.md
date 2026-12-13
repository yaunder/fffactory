# Plan: foreman-tick-and-release

Level: L1 · Stack: typescript · Roadmap: docs/roadmap/factory-foreman (phase 6)

Built on phase 5, merged to `main` in #214 (26b8fe5).

## Phase 1 — Understanding

_Confirmed 2026-12-12. Only the tick's trigger leaves Paseo; launch, reads and preparation stay on
Paseo (phase 5)._

**Problem.** After phase 5 the foreman decides and launches everything, but it still does not
tick by itself. A Paseo schedule (`factory-dispatch`, from `foreman.dispatch.cron`) on the
foreman's host starts a full LLM agent every 15 minutes. That agent loads the shipped
`/dispatch` skill, which runs `fffactory host dispatch run` in the agent's shell. So every tick
costs a model session, depends on Paseo's scheduler and on the agent following its skill, and
the tick's outcome is invisible to the foreman's MCP surface (`dispatch_status` reports only the
configured cron). The direction also promised one release that leaves a single dispatch path,
and the old path's parts are still shipped: the skill, the schedule reconciler
(`dispatch-schedule.sh`, `paseoTrigger`), and the CLI entry point.

**Who benefits.** The operator. Dispatch is one deterministic process with no model cost per
tick, the MCP shows its last result, and the release can finally ship and move the operator's
factory (pinned at 0.0.9, factory.json schema 1) onto the foreman.

**What exists (main, after #214).**
- `fffactory-foreman.service` (`User=factory`, `host foreman serve`) is installed by the
  `foreman` install step on the foreman's host, in apply's workers stage, before the dispatch
  stage. It serves MCP on :6768 and has no timer or tick.
- `host dispatch run` (`workerDispatcher`, `src/host/dispatcher.ts`) requires `foreman.json`
  naming this host and an **active** dispatch projection (`/var/lib/fffactory/dispatch.json`),
  with the working directory equal to `schedule.cwd`. It takes `dispatch.lock` (plus the legacy
  `~/.paseo/factory-dispatch.lock`, TODO #142), reads every target, and prepares and launches
  remotely.
- The activator's words `dispatch adoption|reconcile|inspect` are fixed by base generation 2.
  `reconcile` writes the projection, registers Paseo repositories, installs the skill and
  reconciles the schedule. `inspect` feeds status's per-worker `dispatch` field
  ("schedule-checked"). The activator cannot change: the release can only change what is behind
  the words.
- Teardown's stop sends the not-requested projection through `dispatch reconcile` to every
  running worker, the foreman's host included. A not-requested reconcile removes the schedule
  but leaves the installed skill.
- Schema 2 has never shipped (v0.0.12 has no `foreman`). `foreman.dispatch` holds `cron`,
  `timezone`, `provider`, `model`, `mode` and `cwd`, with `cron` validated only as non-empty
  text (Paseo validated it).
- Leftover phase-6 TODOs: lanes in the dispatch projection (`dispatch-projection.ts:44`,
  `dispatcher.ts:739`, `dispatch.md` ×3); `startRun` and runs-by-work on the local
  `ExecutionBackend` (`execution-backend.ts:46`, `execution-backend.md:203`).
- `scripts/repository-skills.sh` only guards the shipped dispatch skill and AGENTS.md's routing
  rows. `test_dispatch_schedule.py` tests the reconciler.
- The design leaves two phase-6 questions open: the foreman's trigger (an in-service timer or a
  Paseo schedule), and how stopping dispatch reaches the foreman.

**In scope.**
- The tick runs inside `fffactory-foreman.service` on its own trigger, gated by the persisted
  dispatch projection's activation.
- The cutover: no old tick overlaps the foreman's, and an upgraded worker loses its schedule and
  its skill.
- Removed: `host dispatch run`, `assets/steps/dispatch/skill/`, `dispatch-schedule.sh` and its
  Python test, `paseoTrigger` and the `DispatchTrigger` seam as needed, code only those used
  (local launch on the `ExecutionBackend`), and the phase-6 TODOs.
- What sits behind `dispatch reconcile` and `dispatch inspect` once the schedule is gone.
- Schema 2 fields the old trigger alone needed.
- The tick's result on the MCP `dispatch_status` and in `host foreman inspect` / status.
- AGENTS.md's capability routing, `./scripts/repository-skills.sh` and its CI wiring,
  CONTEXT.md, SDLC.md, the design's phase-6 answers.
- The release: version, candidate, acceptance on the operator's factory through `fffactory
  upgrade` and `apply` from the candidate, then ready to tag. **Tags are pushed only at the
  user's request.**

**Out of scope.** New foreman capabilities. MCP act tools (tick now, pause). The long-term
brain. Factory-wide caps. A `fffactory dispatch stop` command. Tailnet policy. Any worker
bootstrap or activator change (base generation stays 2).

**Constraints.** No new activator word and no base generation change. Cutover order: every
per-worker schedule stops before the foreman's tick activates. The foreman never takes the
factory-wide lock. Passwords are never logged, printed or passed as arguments. A tick's failure
never takes down the MCP server. Paseo stays pinned at 0.20.3.

**Success.**
- One dispatch path remains: the foreman service's tick.
- No dispatch skill or Paseo dispatch schedule ships, or remains on an upgraded worker.
- The operator's factory upgrades from its pinned release to the candidate, and dispatches
  through the foreman.
- The release is ready to tag.

## Phase 2 — Architecture / Approach

_Confirmed 2026-12-12; every decision resolved in decisions.md._

The tick leaves Paseo and becomes a systemd oneshot on the foreman's host.
`fffactory-foreman-tick.timer` starts `fffactory-foreman-tick.service`, which runs
`fffactory host foreman tick` as `factory`. That is today's dispatcher use case (phase 5's tick
across targets), minus the `cwd` check, with its launch settings read from `foreman.json`. The
timer's `OnUnitInactiveSec=` is `foreman.dispatch.interval`, a systemd time span such as
`15min`, and `OnActiveSec=60s` starts the first tick. The `foreman` install step writes both
units on the foreman's host (removes them elsewhere) and never enables the timer.

`dispatch reconcile` owns activation, as it owned the Paseo schedule. On every reconcile it
removes the legacy schedule and skill. An active projection then enables the timer; any other
projection disables it. So the cutover holds, and teardown's stop reaches the foreman with no
new command. The tick still refuses without the active persisted projection, and takes
`dispatch.lock` without waiting: a held lock skips the tick, so a 0.0.9 tick still in flight at
cutover never overlaps. Each tick writes `last-tick.json`. The MCP's `dispatch_status`,
`host foreman inspect` and `fffactory status` report it.

The dispatch projection loses `schedule` and `lanes`, and the host protocol moves to major
version 2. Schema 2's `foreman.dispatch` becomes `{enabled, interval, provider, model, mode}`.
Gone: `host dispatch run`, the skill, the Paseo reconciler and its test, `paseoTrigger`, the
local launch on the `ExecutionBackend`, and `scripts/repository-skills.sh`.

Hexagonal mapping (L1):

| Concern | Layer | Where (indicative) |
| --- | --- | --- |
| `interval`: the span grammar, bounds, canonical form; v1 `*/N` → `Nmin` migration | domain (pure) | `src/domain/instance.ts`, `instance-migration.ts`, `schemas/factory.schema.json` |
| The tick's units (service + timer text from the interval) | domain (pure) | `src/domain/foreman-installation.ts` (beside `FOREMAN_SERVICE_UNIT`) |
| Dispatch projection without `schedule`/`lanes`; `HOST_PROTOCOL_VERSION = 2` | domain | `src/domain/dispatch-projection.ts`, `host-protocol.ts`, `tests/host/fixtures/` |
| The last tick's document and how it reads | domain (pure) | `src/domain/foreman.ts` (or a sibling) |
| The tick use case: gate, lock, read, choose, prepare, launch, mark, record | host (use case) | `src/host/dispatcher.ts` → `host foreman tick` in `src/cli/commands/host.ts` |
| Writing and removing the tick's units | host (install step) | `src/host/foreman-step.ts` |
| The trigger: enable/disable/inspect the timer; legacy schedule and skill removal | host (driven adapter behind `DispatchTrigger`) | `src/host/dispatch-trigger.ts`, a systemd adapter replacing `src/host/paseo-trigger.ts` |
| `reconcile` / `inspect` behind the unchanged activator words | host | `src/host/dispatch.ts` |
| `dispatch_status` and `host foreman inspect` show the last tick | host (driving adapter) | `src/host/foreman-server.ts`, `foreman-read.ts` |
| Status's foreman line; the per-worker dispatch field timer-checked | application + domain | `src/application/status.ts`, `src/domain/status.ts`, `inspect-dispatch.ts` |
| Removal | all | `assets/steps/dispatch/`, `src/host/paseo-trigger.ts`, `src/host/execution-backend.ts`, `scripts/repository-skills.sh`, CI, justfile |

## Phase 3 — Path

_Confirmed 2026-12-12. A rough cut for /fff:plan-breakdown: each step is one commit and ships its spec
delta. `main` stays usable after each one. The new tick lands dormant, the trigger switches in
step 4, and only then do the fields the Paseo schedule read (`cron`, `timezone`, `cwd`, the
projection's `schedule`) go._

1. **Schema 2 gains `interval`.** `foreman.dispatch.interval`, required once `enabled`: the span
   grammar (`s`/`min`/`h` components), 1min-24h, the JSON Schema. The v1→v2 migration derives
   it from `*/N * * * *` / `* * * * *` and refuses any other cron, naming it. `foreman.json`
   carries `interval`. `cron`, `timezone` and `cwd` stay, still read by the Paseo schedule,
   until step 5. Specs: instance-configuration, foreman §Placement, §Its configuration,
   plan-apply §From schema version 1.
2. **The foreman's tick, dormant.** `host foreman tick`: today's tick without the `cwd` check,
   launch settings from `foreman.json`, the lock taken without waiting (held → skipped), and
   `last-tick.json` written. The tick's units come from the interval; the `foreman` step writes
   them on the foreman's host, removes them elsewhere, and never enables the timer.
   `host dispatch run` keeps running from the Paseo schedule. Specs: foreman §The tick (new),
   host-protocol §foreman tick, §foreman step. Depends on 1.
3. **The last tick, visible.** `dispatch_status`, `host foreman inspect` and status's foreman
   line report the last tick and the timer's state and next run. Specs: foreman §The MCP
   surface, status, host-protocol §foreman inspect. Depends on 2.
4. **The cutover.** A systemd `DispatchTrigger` adapter replaces `paseoTrigger`. `reconcile`
   removes the legacy schedule and skill (with the TODO), then enables or disables the timer.
   `inspect` reports the timer and any legacy drift, and status's dispatch field becomes
   timer-checked. A test covers teardown's stop disabling the timer. No Paseo schedule is
   created from here on. Specs: dispatch-trigger, dispatch §Activation, §Stopping dispatch,
   status. Depends on 2.
5. **Host protocol version 2; the old fields go.** The dispatch projection drops `schedule` and
   `lanes`. `HOST_PROTOCOL_VERSION` moves to 2 with every fixture. Schema 2 drops `cron`,
   `timezone` and `cwd`, and the migration stops writing them. A test proves the upgrade path:
   a version-1 worker plans every change, and the workers stage installs the new release before
   any version-2 document is sent; check the activator's `TARBALL SHA256` answers with the new
   release's `host apply`. Closes the lanes TODOs. Specs: host-protocol §Versioning, §dispatch
   projection, dispatch, instance-configuration, plan-apply. Depends on 4.
6. **The old dispatch removed.** `host dispatch run`, the skill, `dispatch-schedule.sh`,
   `test_dispatch_schedule.py`, `paseoTrigger`, and the local `startRun` and runs by work.
   `scripts/repository-skills.sh` and its wiring (justfile, repository-checks.yml, cli.yml),
   the steps test list and `assets/steps/dispatch/CLAUDE.md`. AGENTS.md's routing, CONTEXT.md,
   SDLC.md, the design's phase-6 answers, decision 0003's status. Specs: dispatch,
   execution-backend, host-protocol. Depends on 4 (and 5 for the projection's reader).
7. **The release.** package.json `0.1.0-rc.1`; the user pushes or asks for `v0.1.0-rc.1`.
   Acceptance on the operator's factory: the candidate's `fffactory upgrade` from its pin
   migrates factory.json and applies; then confirm the old schedule and skill are gone, the
   timer is enabled, a tick ran (`last-tick.json`, `dispatch_status`, status), and a ready epic
   launches through the foreman (or the tick reports none ready). Defects found here are fixed
   before `0.1.0`. Then package.json `0.1.0`, and the user pushes or asks for `v0.1.0`. Manual
   (acceptance is live, not a test). Depends on 3, 6.

Order: 1 → 2 → {3, 4} → 5 → 6 → 7. Seven steps against the roadmap's 4-5. The protocol bump, the
cutover and the removal are each a commit's worth, and keeping `main` usable splits the schema
change in two.
