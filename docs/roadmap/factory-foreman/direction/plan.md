# Plan: factory-foreman-direction

Level: L1 · Stack: typescript · Capture: github-issues

## Phase 1 — Understanding

### Problem (confirmed 2026-12-09)

Dispatch runs separately on each worker. Each worker's dispatcher sees only its
own execution backend's runs, takes only a worker-local lock, and coordinates
with other workers only through GitHub (the pickup marker, an epic's `epic/N`
branch). That is enough for one worker and leaks at several:

- capacity can only be per worker; no factory-wide limit is enforceable;
- two workers sharing a repository can race (check-then-mark is not a claim);
- supervision (pending permissions, questions) is per worker's Paseo;
- `docs/designs/portable-execution.md` §Identity: "Before more than one worker
  can compete for the same work, either coordinated claims or an enforced
  single-dispatch-owner rule is required."

The answer is the **factory foreman**: one dispatch authority per factory,
placed on a host (the single worker, or another node), reached through an MCP
interface. One release moves every factory to it. The per-worker dispatcher is
removed in that release, not kept as a second mode: the only factory in use is
the operator's own, so this is the moment to merge everything into one path.
The planned MCP gateway over Paseo is absorbed into the foreman's MCP surface.

### What exists to build on

- Orchestration is already three seams: dispatch policy (pure,
  `src/domain/dispatch-policy.ts`), trigger (`DispatchTrigger`), execution
  backend (`ExecutionBackend.startRun` / `runs`).
- The Paseo 0.20 research: a non-agent client with a host's daemon password
  can list and answer any agent's prompts; Paseo's own MCP tools are agent-only.
- Each host has its own Paseo password secret (`hosts[].paseo_password_secret`).

- Paseo's daemon listens on the tailnet (`<id>-<host>.<tailnet>.ts.net:6767`),
  and the one host role can read every host's Paseo password secret, so a
  foreman on any host can reach every worker's Paseo.
- `fffactory upgrade` has no schema migration yet (M3): a release declaring
  factory.json schema version 2 is refused `schema migration`.

### Deliverable (draft)

A release in which every factory runs a foreman: decision record
`docs/decisions/0003-…`, the specs it changes, and the implementation.

### Out of scope (draft)

- The foreman's long-term "brain" (how it decides beyond today's rules).
- Factory-wide capacity caps.
- MCP tools that act (answering prompts, ticking, pausing): read-only at launch.

## Phase 2 — Architecture / Approach

One foreman per factory, placed on a declared host (a worker or a separate
node), is the sole dispatch authority. Workers become dispatch *targets*: they
host runs and keep their checkouts; they no longer select work. The release
that ships this removes the per-worker dispatcher; its `fffactory apply`
cuts every factory over.

### Layer mapping (L1)

| Concern | Layer | Where (indicative) |
| --- | --- | --- |
| Dispatch rules: readiness, dependencies, duplicates, pickup marker; capacity per worker per lane from config; choosing a target worker | domain (pure) | `src/domain/dispatch-policy.ts`, moved behind a policy seam the foreman calls |
| factory.json v2: `foreman` block, per-host lane slots, no `hosts[].dispatch`; validation | domain | `src/domain/instance.ts`, `schemas/factory.schema.json` |
| v1→v2 migration in `fffactory upgrade` | application | `src/application/upgrade.ts` |
| Foreman tick: lock, read work, read every worker's runs, choose, launch, mark | application | new foreman use case, from today's `src/host/dispatcher.ts` |
| Reaching a worker's Paseo from another host (start, runs) | infrastructure | `ExecutionBackend` adapter over the tailnet with the target's daemon password |
| Worker-side preparation before a launch (repository sync, adoption check, clean checkout) | host | a fixed worker operation the foreman invokes remotely |
| Foreman service on its host: unit, trigger, state | host | new; apply installs it |
| MCP read surface | infrastructure (driving adapter) | new; tailnet-only |
| apply's dispatch stage becomes the foreman stage: placement, readiness gates per target and for the foreman host, activation, cutover | application | `src/application/apply-dispatch.ts` and successors |
| Removal: worker dispatcher, shipped dispatch skill, Paseo schedule trigger, `host dispatch run` | all | `assets/steps/dispatch/`, `src/host/dispatcher.ts`, `src/host/paseo-trigger.ts` |

### Specs that change

New `docs/specs/foreman.md`. Rewritten or trimmed: `dispatch.md`,
`dispatch-trigger.md`, `execution-backend.md` (remote access),
`instance-configuration.md` (v2), `plan-apply.md` (upgrade's schema migration,
the foreman stage), `status.md`, `host-protocol.md`. Decision record
`docs/decisions/0003-factory-foreman.md`; `AGENTS.md` capability routing and
`portable-execution.md` (§Identity: single-dispatch-owner chosen) updated.

### Constraints

- Do not change the worker bootstrap: a new base generation would make
  `fffactory upgrade` refuse `base migration`. Any root activator change
  ships through the release, not the base.
- Cutover order: per-worker schedules stop before the foreman activates, so
  no tick of the old dispatcher overlaps the foreman's.
- The release tag is pushed only when every phase has merged, on the user's
  request.
- `fffactory` stays the operating authority; the foreman never mutates
  infrastructure or takes the factory-wide lock.

### Questions handed to the roadmap's phase plan-chats

These are phase-level design, not direction; each is resolved in its phase's
own plan-chat:

- target worker choice when several place a repository (free slots, then host key?);
- how the foreman invokes worker-side preparation remotely (SSH and a fixed
  host command, or an endpoint);
- the foreman's trigger (an in-service timer, or a Paseo schedule on its host);
- the foreman's GitHub credential and what the pickup marker's `worker=` names;
- a node that is only the foreman: which `hosts[]` fields it needs;
- MCP transport and tailnet authorization;
- `fffactory dispatch stop` retargeted at the foreman.

## Phase 3 — Path

Rough sequence for `/fff:plan-roadmap` to phase. Main stays releasable but
unreleased between phases; the tag is cut after phase 6.

1. **Direction on record.** Decision 0003, the foreman spec's skeleton,
   CONTEXT terms (foreman, dispatch target). No behavior.
2. **factory.json v2 and its migration.** Schema v2 (`foreman`, per-host lane
   slots, no `hosts[].dispatch`), validation, `fffactory upgrade`'s v1→v2
   migration and its refusals. Depends on 1.
3. **Remote execution.** The Paseo adapter reaching another host's daemon
   over the tailnet; the worker-side preparation operation callable remotely.
   Depends on 1; parallel with 2.
4. **The foreman.** Policy moved behind its seam, target choice, lanes per
   worker, the tick, the service on its host, apply's foreman stage with
   readiness gates and activation, status. Depends on 2 and 3.
5. **MCP read surface.** Dispatch status, runs across workers, stuck agents.
   Depends on 4.
6. **Cutover and removal.** apply stops per-worker schedules then activates the
   foreman; worker dispatcher, dispatch skill, Paseo schedule trigger and
   `host dispatch run` removed; AGENTS.md routing updated; acceptance on the
   operator's factory through `fffactory upgrade` and `apply`. Depends on 4
   (and 5 before the release).
