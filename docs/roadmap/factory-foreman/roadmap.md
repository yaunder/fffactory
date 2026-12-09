# Roadmap: factory-foreman

Level: L1, Stack: typescript

## Vision

Every factory runs one **foreman**, the sole dispatch authority, placed on a
declared host: the single worker, or another node. Workers become dispatch
targets. The operator talks to the foreman through a read-only MCP surface.
Workers get per-lane slot counts (`epic`, `issue`). One release moves every
factory there; the per-worker dispatcher, its shipped skill and its Paseo
schedule trigger are gone. Source: sealed plan `factory-foreman-direction` (`direction/`)
(`direction/decisions.md` holds the direction-level decisions).

## Survey

Brownfield. Every surface touched is already specified: `dispatch.md`,
`dispatch-trigger.md`, `execution-backend.md`, `instance-configuration.md`,
`plan-apply.md`, `host-protocol.md`, `status.md`. No characterize phase.
Seams to build on: dispatch policy (pure), `DispatchTrigger`,
`ExecutionBackend` (`startRun`, `runs`), `HostTransport`. Paseo listens on
the tailnet and any host can read every host's Paseo password.
`fffactory upgrade` has no schema migration yet (refuses `schema migration`).

## Shape

The co-located case is today's dispatcher: a foreman on the one worker,
dispatching to itself. So the phases first rename placement (v2 schema), then
widen the foreman's reach, read before write:

1. Direction on record (docs).
2. Schema v2: `foreman` replaces `hosts[].dispatch`; the foreman's host runs
   today's dispatcher, for itself.
3. Lanes per worker.
4. The foreman service and the MCP read surface across every worker.
5. Dispatch across workers.
6. The tick moves into the foreman; the old trigger and skill go; release.

## Phases

One release, after phase 6. `main` stays usable after every phase.

### Phase 1 — Direction on record
**Kind:** design-slice
**Scope:** Decision record `docs/decisions/0003-factory-foreman.md` (foreman as the permanent, placed, sole dispatch authority; MCP as its interface; per-worker dispatcher removed; single release). Skeleton `docs/specs/foreman.md` stating the role and what later phases fill. CONTEXT.md terms: foreman, dispatch target. `docs/designs/portable-execution.md` §Identity: single-dispatch-owner chosen. AGENTS.md: note the direction where it describes dispatch.
**Out of scope:** Any behavior or schema change; the foreman's design detail (later phases).
**Success:** Decision 0003 and the foreman spec skeleton are merged; every later phase's plan-chat cites them; `just check-all` passes.
**Depends on:** none
**Estimated tasks:** ~3

### Phase 2 — Schema v2: the foreman replaces hosts[].dispatch
**Kind:** design-slice
**Scope:** factory.json schema version 2: a top-level `foreman` block (placement `host` plus the schedule, provider, model, mode and cwd `hosts[].dispatch` held) replaces `hosts[].dispatch`; validation and the published JSON Schema; `fffactory upgrade`'s narrow v1→v2 migration (moves the one dispatch-enabled host's settings, refuses when none or several are enabled, names the capability). The foreman's host runs today's dispatcher for itself only; apply's dispatch stage reads placement from `foreman` and removes dispatch from every other host. Specs: instance-configuration, plan-apply (compatibility refusals, upgrade), dispatch.
**Out of scope:** Lanes (phase 3); remote reads or launches (phases 4-5); a node that is only the foreman (phase 5); any worker bootstrap change (it would force base migration).
**Success:** `fffactory upgrade` migrates a v1 factory.json with one dispatch-enabled host to v2, and refuses an ambiguous one naming why; `fffactory apply` then runs dispatch on the foreman's host only and removes it elsewhere; tests cover the migration, its refusals and v2 validation.
**Depends on:** Phase 1
**Estimated tasks:** 6-8

### Phase 3 — Lanes per worker
**Kind:** design-slice
**Scope:** Per-host lane slots `{epic, issue}` in schema v2 (non-negative integers; exact bounds and whether 0 is allowed decided in this phase's plan-chat); the v1→v2 migration writes 1/1 explicitly; the host projection carries them; the dispatcher reads them instead of `LANES` and prints them as `cap`; the `TODO(re-evaluate ...)` on `LANES` is removed. Specs: instance-configuration, dispatch §Capacity.
**Out of scope:** Factory-wide caps; lanes beyond `epic` and `issue`; counting another worker's runs (phase 5).
**Success:** An operator sets `epic: 2` on the foreman's host, applies, and the dispatcher runs two epics at once; the summary's `cap` shows the configured slots; tests cover config, projection and capacity.
**Depends on:** Phase 2
**Estimated tasks:** ~4

### Phase 4 — The foreman service and the MCP read surface
**Kind:** design-slice
**Scope:** A long-running foreman service on the foreman's host, installed and verified by apply. It reads every worker's runs over the tailnet (the `ExecutionBackend` `runs` against a remote host's Paseo daemon with that host's password) and serves read-only MCP tools: dispatch status, runs across workers, stuck agents and what they wait on. MCP transport and tailnet authorization decided here. `fffactory status` shows the foreman. Specs: foreman, execution-backend (remote access), status, host-protocol.
**Out of scope:** Launching anything remotely (phase 5); MCP tools that act (answer, tick, pause); moving the tick into the service (phase 6).
**Success:** From an MCP client on the tailnet the operator lists the agents on every worker and sees which are waiting and on what; an unreachable worker reads as unknown, never empty; apply installs and verifies the service.
**Depends on:** Phase 2
**Estimated tasks:** 6-8

### Phase 5 — Dispatch across workers
**Kind:** design-slice
**Scope:** The foreman's dispatcher launches on any target: `startRun` against a remote worker's Paseo; worker-side preparation (repository sync, adoption check, clean checkout) invoked remotely as a fixed operation; target choice among workers that place the repository; capacity counted per target per lane; the pickup marker names the target worker; a host that runs only the foreman (which `hosts[]` fields it needs, its GitHub credential). Specs: foreman, dispatch, execution-backend, instance-configuration.
**Out of scope:** Moving the tick out of the Paseo schedule (phase 6); factory-wide caps; act tools on the MCP.
**Success:** A ready epic whose repository is placed only on worker B is launched on B by a foreman on worker A, and by a foreman on a node with no repositories; a duplicate is never launched across workers; tests cover target choice, remote preparation and per-target capacity.
**Depends on:** Phase 3, Phase 4
**Estimated tasks:** 7-8 (recurse with /plan-roadmap --phase 5 if plan-chat exceeds 8)

### Phase 6 — The tick moves into the foreman; old dispatch removed; release
**Kind:** design-slice
**Scope:** The dispatch tick runs inside the foreman service on its own trigger; removed: the per-worker dispatcher entry point (`host dispatch run`), the shipped dispatch skill (`assets/steps/dispatch/skill/`), the Paseo schedule trigger, and the activator's dispatch operations the foreman no longer needs (without a base generation change); AGENTS.md capability routing and `./scripts/repository-skills.sh`; acceptance on the operator's factory through `fffactory upgrade` and `apply` from the release candidate. Release tag pushed only on the user's request.
**Out of scope:** New foreman capabilities; act tools on the MCP; the foreman's long-term brain.
**Success:** One dispatch path remains: the foreman's; no dispatch skill or Paseo dispatch schedule ships or runs on a worker; the operator's factory upgrades from the previous release to the candidate and dispatches through the foreman; the release is ready to tag.
**Depends on:** Phase 5
**Estimated tasks:** 4-5
