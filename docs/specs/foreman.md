# Foreman

The [foreman](../../CONTEXT.md#foreman) is the factory's one dispatch
authority, placed on a host factory.json declares. Design:
[factory foreman](../designs/factory-foreman.md), adopted in
[decision 0003](../decisions/0003-factory-foreman.md).

What ships so far is its placement: factory.json declares which host the
foreman is on and the dispatch settings it runs there. A foreman co-located on
a worker is today's dispatcher, so the foreman's host dispatches for itself,
exactly as a worker whose host requested dispatch did under schema version 1
([dispatch](dispatch.md)). No worker, host protocol or bootstrap change comes
with it.

## Placement

factory.json, schema version 2
([instance configuration](instance-configuration.md#document-schema-version-2)),
places the foreman with a top-level `foreman`:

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

- `foreman` is optional. Absent, no foreman is placed and dispatch is requested
  on no host, as a schema-1 document with no host's `dispatch.enabled` meant.
- `foreman.host` is required inside `foreman` and must name a host `hosts[]`
  declares. Validation reports any other as
  `foreman.host: references undeclared host "KEY"`, quoting the key once it
  passed its format check; the JSON Schema cannot express this rule.
- `foreman.dispatch` holds the dispatch settings schema version 1 kept in
  `hosts[].dispatch`, unchanged: `enabled`, `cron`, `timezone`, `provider`,
  `model`, `mode` and `cwd`. With `enabled: true`, completeness requires every
  other field, reported as `foreman.dispatch.cron` and so on; no runtime
  default is ever applied
  ([instance configuration §Completeness](instance-configuration.md#completeness)).
- `hosts[].dispatch` is gone: schema version 2 rejects it as an unknown field.

Dispatch is requested on the foreman's host alone, with `foreman.dispatch`, and
only while `foreman.dispatch.enabled` is true. Every other host gets the
not-requested projection, so apply's dispatch stage removes any schedule it had
([dispatch §Requested versus active](dispatch.md#requested-versus-active)).
The foreman's host dispatches with its own slots: its `hosts[].lanes`
([instance configuration](instance-configuration.md#document-schema-version-2))
travel in its dispatch projection beside the schedule, and every other host's
projection carries none
([dispatch §Activation](dispatch.md#activation)). The plan's Dispatch row
shows the foreman's host requested, with its schedule and its lanes, and each
other host's schedule removed; a change of its lanes alone plans a dispatch
reconcile, no Paseo change. The worker sees no difference but the lanes: the
foreman's host gets the projection a host requesting dispatch got before, with
its lanes added, and every other the one a host requesting none got. `status` judges each worker's observed dispatch
against the same rule, so a schedule still active on a host that is not the
foreman's does not match factory.json until apply removes it
([status §Readiness](status.md#readiness)).

A factory.json of schema version 1 gets its foreman from `fffactory upgrade`,
which migrates it: the foreman is placed on the host whose `hosts[].dispatch`
is enabled, or, none enabled, on the one host declaring it, with that host's
settings as they were, and no foreman when no host declares any; every other
host's settings, none enabled, are dropped. Several hosts declaring dispatch are
refused, naming them, before anything reaches AWS, since which is the foreman
is not fffactory's to guess. The upgrade's review shows where the foreman is
placed and whose settings are dropped
([plan and apply §From schema version 1](plan-apply.md#from-schema-version-1)).

Terminating the foreman's host with `fffactory worker terminate KEY` (without
`--keep`) removes `foreman` with the host, as schema version 1 removed a host's
dispatch settings with its entry: factory.json is written valid, with no
`foreman`, and the factory has no foreman until the operator places one. The
removal plan the operator approves says the foreman goes with its host, and
removing any other host keeps `foreman` unchanged. Nothing moves the foreman to
another host
([worker lifecycle §The foreman's host](worker-lifecycle.md#the-foremans-host)).

`dispatchSettingsOf(instance, key)` in `src/domain/instance.ts` is the one
statement of this rule: the foreman's dispatch settings for the foreman's host,
none for every other. The plan (`plannedDispatch`), apply's dispatch stage and
`status` read a host's dispatch settings only through it.

## Layer mapping

| Concern | Layer | Where |
| --- | --- | --- |
| `Foreman`, its validation and completeness, the declared-host check and `dispatchSettingsOf` | domain (pure) | `src/domain/instance.ts`, `schemas/factory.schema.json` |
| Each worker's planned dispatch from placement, the foreman's host's lanes with it | domain (pure) | `src/domain/plan.ts` (`plannedDispatch`) |
| The dispatch projection carrying them | domain (pure) | `src/domain/dispatch-projection.ts` (`dispatchProjection`) |
| Apply's dispatch stage and `status` reading placement | application | `src/application/apply-factory.ts`, `src/application/status.ts` |
| A schema-1 factory.json's foreman (`migrateToV2`) | domain (pure) | `src/domain/instance-migration.ts` |
| The foreman removed with its host (`foremanGoesWith`, `withoutHost`) | domain (pure) | `src/domain/host-removal.ts` |
| The removal plan's foreman line | cli | `src/cli/presentation/plan.ts` (`describeRemovalPlan`) |

Tests: `tests/domain/instance.test.ts` (the foreman's rule, the declared host,
`hosts[].dispatch` unknown, completeness and `dispatchSettingsOf`),
`tests/domain/instance-schema.test.ts` (the JSON Schema agrees, and
`examples/factory.json` places its foreman), `tests/domain/plan.test.ts`
(dispatch requested on the foreman's host alone, with its lanes),
`tests/application/apply-factory-pipeline.test.ts` (the foreman's host
activated with its lanes, another host's schedule removed with none; a lane
change planning no Paseo change), `tests/application/status.test.ts`
(a schedule left on another host does not match factory.json),
`tests/domain/instance-migration.test.ts` (each row of the migration's rule and
its refusal), `tests/application/upgrade.test.ts` (the plan made from the
migrated document requesting dispatch on the foreman's host alone),
`tests/domain/host-removal.test.ts` (the foreman's host removed leaving a valid
v2 document without `foreman`, the last host too; another host's removal keeping
it), `tests/application/worker-lifecycle.test.ts` and `tests/cli/worker.test.ts`
(terminate's removal plan saying the foreman goes, the document written without
it, and `--keep` writing nothing), `tests/cli/presentation/plan.test.ts` (the
removal plan's foreman line).

Introduced by [#181](https://github.com/yaunder/fffactory/issues/181), the
migration's placement by [#182](https://github.com/yaunder/fffactory/issues/182),
terminate's removal of the foreman with its host by
[#183](https://github.com/yaunder/fffactory/issues/183)
([phase 2](../roadmap/factory-foreman/phases/phase-2.md)); its host's lanes in
the projection by [#189](https://github.com/yaunder/fffactory/issues/189)
([phase 3](../roadmap/factory-foreman/phases/phase-3.md)).
