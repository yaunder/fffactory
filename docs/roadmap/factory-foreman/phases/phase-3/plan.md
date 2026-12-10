# Plan: foreman-lanes

Level: L1 · Stack: typescript · Capture: github-issues · Roadmap: factory-foreman, phase 3
(`docs/roadmap/factory-foreman/phases/phase-3.md`). Builds on phase 2's plan
(`docs/roadmap/factory-foreman/phases/phase-2/`, epic #180: schema 2, `foreman`, `dispatchSettingsOf`), not yet merged.

## Phase 1 — Understanding

### Problem (confirmed 2026-12-09)

A worker's dispatcher holds two lanes, `epic` and `issue`, one slot each, fixed in code
(`LANES`, `src/domain/dispatch-policy.ts:20`, with `TODO(re-evaluate when an operator needs
another lane or more than one slot in one)`; dispatch spec §Capacity). An operator cannot run
two epics at once on a big worker, nor keep a worker off one kind of work. The foreman design
(§factory.json, §Dispatch) says each worker declares its slots in factory.json schema 2, and the
v1→v2 migration writes one each. Phase 3 ships that for the one case that dispatches today: the
foreman's host dispatching for itself.

### What exists

- `LANES` is read in three places: `capacityReached` (`dispatch-policy.ts:240`), the lanes the
  dispatcher asks the backend about (`lanesTaken`, `host/dispatcher.ts:667`) and the summary's
  `cap` (`dispatcher.ts:689`).
- The dispatcher reads its settings from the persisted dispatch projection
  (`/var/lib/fffactory/dispatch.json`, `activeSchedule`, `dispatcher.ts:699`), which the dispatch
  stage sends. Its parser is strict and canonical (`parseDispatchProjection`): `schedule` is
  non-null iff `requested`.
- The host projection (`host-projection.ts`) goes through the workers stage and `host apply`; a
  change there plans a worker install. The dispatcher never reads it.
- The plan review shows each worker's dispatch (`plannedDispatch`, `ReviewedDispatch`,
  `src/domain/plan.ts:283`).
- Completeness already requires per-host fields (`missingHostFields`, `instance.ts:540`).
- Phase 2 (planned) adds `foreman: { host, dispatch }`, `dispatchSettingsOf`, and
  `migrateToV2` in `src/domain/instance-migration.ts`.

### Out of scope

- Factory-wide caps; lanes beyond `epic` and `issue`.
- Counting another worker's runs, choosing a target, a host that only runs the foreman (phase 5).
- `status` showing lanes (phase 4 shows the foreman).
- Any new Paseo or trigger behavior.

## Phase 2 — Architecture / Approach

### factory.json schema 2: `hosts[].lanes`

```json
"hosts": [
  { "key": "builder-1", "instance_type": "m7i.2xlarge", "lanes": { "epic": 2, "issue": 1 }, ... }
]
```

- `lanes` is an object with exactly `epic` and `issue`, each an integer 0–16. Validation refuses
  any other key, a missing key, a non-integer, or a value out of range, whenever `lanes` is
  present. 0 keeps the worker off that kind of work; 16 only catches typos.
- Completeness requires `lanes` on every host (`missingHostFields`), as `instance_type` is: no
  runtime default. A host that is not the foreman's carries slots that phase 5 reads; in phase 3
  they mean nothing yet.
- `schemas/factory.schema.json` mirrors it; `examples/factory.json`, README and
  MACHINE_ONBOARDING's host entry gain `"lanes": { "epic": 1, "issue": 1 }`.
- Terminate removes a host's entry, its lanes with it: no change.

### The v1→v2 migration writes one each

Phase 2's `migrateToV2` also writes `lanes: { "epic": 1, "issue": 1 }` on every host, today's
fixed slots made explicit, so a migrated factory dispatches exactly as before. The upgrade's
migration preview says so beside the foreman placement.

### The dispatch projection carries the slots

The dispatch projection (`dispatch-projection.ts`) gains a top-level `lanes: { epic, issue } |
null` beside `schedule`, non-null exactly when `requested`, built from the foreman's host's
`hosts[].lanes`. `dispatchProjection` takes them; the strict, canonical parser requires them
when requested. Adding the field keeps `HOST_PROTOCOL_VERSION` (an addition): the worker and the
CLI ship together, and the dispatch stage runs after the workers stage installs the release.

A lane change changes only the dispatch projection: the plan shows a dispatch change, never a
worker install or a Paseo change, and the reconcile persists the new projection while the
trigger, whose schedule is unchanged, already matches.

Transition: a projection persisted by an earlier release has no `lanes`, so the new dispatcher
fails the tick on it (launching nothing) until the dispatch stage of the same apply persists the
new one. It fails safe and is never read as some default; it only affects factories running
`main` between phases, since the release ships after phase 6.

### The dispatcher reads them

`LANES` and its TODO are removed. `capacityReached(lane, running, slots)` takes the slots;
`lanesTaken` asks the backend about each lane of the projection's `lanes`; the summary's `cap` is
the projection's `lanes`. Skip words are unchanged: a full or 0-slot epic lane skips with `host
cap reached`, an issue lane with `issue lane full`.

### The plan review shows them

`PlannedDispatch` carries the requested host's `lanes`; the review shows them beside its
schedule (`cli/presentation/plan.ts`).

### Layer mapping (L1)

| Concern | Layer | Where |
| --- | --- | --- |
| `hosts[].lanes` shape, bounds, completeness | domain | `src/domain/instance.ts`, `schemas/factory.schema.json` |
| Migration writes 1/1 | domain | `src/domain/instance-migration.ts` (phase 2) |
| Projection's `lanes`, its parser | domain | `src/domain/dispatch-projection.ts` |
| Lanes in the plan review | domain, cli | `src/domain/plan.ts`, `src/cli/presentation/plan.ts` |
| Capacity by configured slots, `LANES` removed | domain | `src/domain/dispatch-policy.ts` |
| Dispatcher reads the projection's slots | host | `src/host/dispatcher.ts` |
| Apply's dispatch stage passes them | application | `src/application/apply-factory.ts` (dispatch stage) |

### Specs

- `instance-configuration.md`: the `hosts[].lanes` row, its validation and completeness.
- `foreman.md` (born in phase 2): the foreman's host dispatches with its own slots.
- `dispatch.md` §Capacity: slots from factory.json through the projection; its TODO removed;
  0 slots; the transition.
- `host-protocol.md` (dispatch projection document): the `lanes` field.
- `plan-apply.md` §Upgrade: the migration writes one each.
- `src/CLAUDE.md`, `src/host/CLAUDE.md`: `LANES` named in their tables.

## Phase 3 — Path

1. **`hosts[].lanes` in schema 2.** Validation, bounds, completeness, JSON schema, example and
   onboarding docs. Spec: instance-configuration. Depends on #181 (phase 2 T1).
2. **The migration writes one each.** `migrateToV2` adds `lanes` 1/1 on every host; the preview
   says so. Spec: plan-apply §Upgrade. Depends on 1 and #182 (phase 2 T2).
3. **The dispatch projection carries the foreman's host's slots; the plan shows them.** Projection
   field and parser, apply's dispatch stage, `PlannedDispatch` and its review. Specs:
   host-protocol, dispatch, foreman. Depends on 1.
4. **The dispatcher dispatches by the configured slots.** `LANES` and its TODO removed,
   `capacityReached` and `lanesTaken` by the projection's slots, `cap` from them; two epics run
   at once with `epic: 2`; a 0-slot lane launches nothing. Spec: dispatch §Capacity. Depends on 3.

Tasks 2 and 3 are independent of each other. Each is one commit in the epic's PR; tests first
for each rule (red, then green).
