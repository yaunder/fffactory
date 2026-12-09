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
The plan's Dispatch row shows the foreman's host requested and each other
host's schedule removed. The worker sees no difference: the foreman's host gets
the projection a host requesting dispatch got before, and every other the one a
host requesting none got. `status` judges each worker's observed dispatch
against the same rule, so a schedule still active on a host that is not the
foreman's does not match factory.json until apply removes it
([status §Readiness](status.md#readiness)).

`dispatchSettingsOf(instance, key)` in `src/domain/instance.ts` is the one
statement of this rule: the foreman's dispatch settings for the foreman's host,
none for every other. The plan (`plannedDispatch`), apply's dispatch stage and
`status` read a host's dispatch settings only through it.

## Layer mapping

| Concern | Layer | Where |
| --- | --- | --- |
| `Foreman`, its validation and completeness, the declared-host check and `dispatchSettingsOf` | domain (pure) | `src/domain/instance.ts`, `schemas/factory.schema.json` |
| Each worker's planned dispatch from placement | domain (pure) | `src/domain/plan.ts` (`plannedDispatch`) |
| Apply's dispatch stage and `status` reading placement | application | `src/application/apply-factory.ts`, `src/application/status.ts` |

Tests: `tests/domain/instance.test.ts` (the foreman's rule, the declared host,
`hosts[].dispatch` unknown, completeness and `dispatchSettingsOf`),
`tests/domain/instance-schema.test.ts` (the JSON Schema agrees, and
`examples/factory.json` places its foreman), `tests/domain/plan.test.ts`
(dispatch requested on the foreman's host alone),
`tests/application/apply-factory-pipeline.test.ts` (the foreman's host
activated, another host's schedule removed), `tests/application/status.test.ts`
(a schedule left on another host does not match factory.json).

Introduced by [#181](https://github.com/yaunder/fffactory/issues/181)
([phase 2](../roadmap/factory-foreman/phases/phase-2.md)).
