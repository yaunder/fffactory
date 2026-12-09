# Plan: foreman-schema-v2

Level: L1 · Stack: typescript · Roadmap: factory-foreman, phase 2
(`docs/roadmap/factory-foreman/phases/phase-2.md`). Planned under autopilot;
decisions cite their evidence in `decisions.md`.

## Phase 1 — Understanding

### Problem

factory.json requests dispatch per host (`hosts[].dispatch`), so any number of
workers may each dispatch on their own. The foreman direction
([0003](../../../../decisions/0003-factory-foreman.md), phase 1) makes dispatch a
single, placed role. Phase 2 changes the configuration to say so: factory.json
schema version 2 declares one `foreman`, placed on a declared host, holding the
dispatch settings `hosts[].dispatch` held. A co-located foreman is today's
dispatcher, so the foreman's host runs it for itself; every other host's
dispatch is removed by apply. `fffactory upgrade` migrates a v1 factory.json,
which it refuses today (`schema migration`, D11).

### What exists

- `hosts[].dispatch` (`DispatchSettings`: `enabled`, `cron`, `timezone`,
  `provider`, `model`, `mode`, `cwd`), validated in `src/domain/instance.ts`
  (`hostRule`), completeness requiring every field when enabled
  (`missingHostFields`), mirrored by `schemas/factory.schema.json`.
- Readers: `plannedDispatch` (`src/domain/plan.ts:282`), apply's dispatch stage
  (`src/application/apply-factory.ts:1258`), `status` (`src/application/status.ts:158`),
  `dispatchProjection` (`src/domain/dispatch-projection.ts:116`), which builds the
  worker's projection from one host's settings. A host without settings gets the
  not-requested projection, which removes its trigger.
- `SCHEMA_VERSION = 1` (`src/domain/instance.ts:23`); `RELEASE_COMPATIBILITY`
  and `schemaVersionChange` refuse any other version in `upgrade`
  (`src/domain/release-compatibility.ts:117`); `upgradeFactory` writes the
  upgraded instance with `serializeInstance` once approved, only while
  factory.json is still the text read (`src/application/upgrade.ts:73`).
- The v2 design: "`upgrade` previews any schema migration, preserves a backup,
  changes the pin, builds the complete plan, requests approval, and applies it"
  (`docs/designs/fffactory-v2.md:302`).
- Terminate removes a host's own entry, "repository placements and dispatch
  settings ... go with it" (`src/domain/host-removal.ts:39`).
- Released: v0.0.12 (schema 1). The operator's factory is the one to migrate.

### Out of scope

- Lane slots (phase 3); remote reads or launches (phases 4-5); a node that is
  only the foreman (phase 5); the foreman service and MCP (phase 4).
- Any worker-side change: the host projection and protocol are unchanged, and
  so is the worker bootstrap (a base generation change would force base
  migration).
- Migrating any schema version other than 1.
- `status` showing the foreman (phase 4).

## Phase 2 — Architecture / Approach

### factory.json schema version 2

```json
"foreman": {
  "host": "builder-1",
  "dispatch": {
    "enabled": true,
    "cron": "*/15 * * * *",
    "timezone": "UTC",
    "provider": "claude",
    "model": "claude-sonnet-5",
    "mode": "default",
    "cwd": "/home/factory"
  }
}
```

- `foreman` is optional. Absent: no foreman is placed and dispatch is
  requested nowhere (as v1 with no `hosts[].dispatch` enabled).
- `foreman.host` is required inside `foreman` and must name a declared host
  (a validation issue otherwise). `foreman.dispatch` is v1's
  `DispatchSettings` unchanged, with the same completeness rule: every field
  required when `enabled` is true, no runtime default.
- `hosts[].dispatch` is gone: v2 refuses it as an unknown field.
- `schema_version` is `2`; `RELEASE_COMPATIBILITY.schema_version` is 2;
  `init` writes 2.

One pure rule maps placement to each host's settings,
`dispatchSettingsOf(instance, key)`: `foreman.dispatch` for the foreman's host,
nothing for every other. `plannedDispatch`, apply's dispatch stage, readiness
and status use it in place of `host.dispatch`. The worker sees no difference:
the foreman's host gets today's projection, every other host the
not-requested one, which removes its schedule.

### The v1→v2 migration in `fffactory upgrade`

The release reads v1 only to migrate it. v1 is v2 with `hosts[].dispatch`
instead of `foreman`; the release keeps the v1 rule for this alone.

`migrateToV2(v1)` (pure):

| v1 | v2 |
| --- | --- |
| no host declares `dispatch` | no `foreman` |
| exactly one host's `dispatch.enabled` is true | `foreman: { host, dispatch }` from that host; other hosts' (disabled) settings dropped, and the preview says so |
| no host enabled, exactly one declares `dispatch` | `foreman` from that host, `enabled` false as declared |
| several enabled, or several declared and none enabled | refused before anything reaches AWS: `several hosts declare dispatch (KEYS); schema version 2 has one foreman: keep dispatch on one host, with the release factory.json pins, then upgrade` |

Every other field is copied by own entries; `schema_version` becomes 2.
A host's duplicate repository placement, valid in v1 and refused in v2, is not
copied as is: see decisions.md, "A repository a host places twice".

The upgrade then runs as today, from factory.json as it will be: migrated, with
the pin moved. Its review shows the migration beside the pin move (which host
became the foreman, which settings were dropped), approved together. Once
approved, before the new document is written, the v1 text is kept beside it as
`<factory.json>.schema-1.bak`, written create-only: an existing backup with the
same text is kept as is, a different one refuses the upgrade before the plan.
Then the migrated v2 document with the new pin is written, only while
factory.json is still the text read (as the pin write is today).

Every other command given a v1 document refuses with the upgrade advice
(`factory.json has schema version 1; this release reads schema version 2:
\`fffactory upgrade\` migrates it`), `init` included, which never merges into a
v1 document.

### Terminate on the foreman's host

`fffactory worker terminate KEY` without `--keep` removes the host's entry;
when `foreman.host` is KEY it also removes `foreman`, as v1 removed the
host's dispatch settings with it. Terminate's review says the foreman goes
with the host. The factory then has no foreman until the operator places one.

### Layer mapping (L1)

| Concern | Layer | Where |
| --- | --- | --- |
| v2 document, `foreman` rule, declared-host check, completeness, `dispatchSettingsOf` | domain | `src/domain/instance.ts`, `schemas/factory.schema.json` |
| v1 rule (migration only), `migrateToV2`, its refusals and the preview data | domain | `src/domain/instance-migration.ts` (new) |
| Compatibility: schema 1 migrates, others refused | domain | `src/domain/release-compatibility.ts` |
| Upgrade: migrate, review, backup, write | application | `src/application/upgrade.ts` (`InstanceStore` gains create-only write if absent) |
| Review layout of the migration | cli | `src/cli/presentation/plan.ts` |
| Readers of placement | domain, application | `plan.ts`, `apply-factory.ts`, `dispatch-readiness.ts`, `status.ts` |
| Terminate drops `foreman` | domain | `src/domain/host-removal.ts` |

### Specs

- New `docs/specs/foreman.md`: placement (`foreman.host`, its dispatch
  settings, the foreman's host dispatching for itself, every other host's
  dispatch removed); later phases add to it.
- `instance-configuration.md`: schema version 2, the `foreman` rows,
  `hosts[].dispatch` removed, the migration noted.
- `plan-apply.md` §Upgrade and §Compatibility refusals (D11): schema 1 is
  migrated; the preview, backup and refusals.
- `dispatch.md` §Requested versus active: requested by `foreman.dispatch.enabled`
  on `foreman.host`.
- `worker-lifecycle.md` §Terminate: the foreman goes with its host.
- `readiness.md` where it names `hosts[].dispatch`.
- Operator docs that tell the operator to write `hosts[].dispatch`: README,
  MACHINE_ONBOARDING, `examples/factory.json`.

## Phase 3 — Path

1. **Schema v2 and placement readers.** v2 rule, JSON schema, example,
   `init`, `dispatchSettingsOf` and its readers, v1 refused with the upgrade
   advice everywhere but `upgrade` (which still refuses, as today, until 2).
   Specs: foreman (born), instance-configuration, dispatch, readiness; README
   and MACHINE_ONBOARDING examples. Freestanding: main reads v2 only.
2. **The v1→v2 migration in upgrade.** v1 rule, `migrateToV2`, the review,
   backup and write. Spec: plan-apply. Depends on 1.
3. **Terminate drops the foreman with its host.** Spec: worker-lifecycle.
   Depends on 1.

Each is one commit in the epic's PR; tests first for each rule (red, then
green).
