# Phase 2: Schema v2: the foreman replaces hosts[].dispatch

**Kind:** design-slice
**Status:** complete, merged in #192 (`epic/180`).
**Roadmap:** docs/roadmap/factory-foreman/roadmap.md

**Scope:** factory.json schema version 2: a top-level `foreman` block (placement `host` plus the schedule, provider, model, mode and cwd `hosts[].dispatch` held) replaces `hosts[].dispatch`; validation and the published JSON Schema; `fffactory upgrade`'s narrow v1→v2 migration (moves the one dispatch-enabled host's settings, refuses when none or several are enabled, names the capability). The foreman's host runs today's dispatcher for itself only; apply's dispatch stage reads placement from `foreman` and removes dispatch from every other host. Specs: instance-configuration, plan-apply (compatibility refusals, upgrade), dispatch.

**Out of scope:** Lanes (phase 3); remote reads or launches (phases 4-5); a node that is only the foreman (phase 5); any worker bootstrap change (it would force base migration).

**Success:** `fffactory upgrade` migrates a v1 factory.json with one dispatch-enabled host to v2, and refuses an ambiguous one naming why; `fffactory apply` then runs dispatch on the foreman's host only and removes it elsewhere; tests cover the migration, its refusals and v2 validation.

**Depends on:** Phase 1

**Estimated tasks:** 6-8

## Handoff
When ready to execute this phase:
  /plan-chat

The handoff skill will read this file as its starting point. Direction-level decisions: docs/roadmap/factory-foreman/direction/decisions.md

## Captured tasks
Epic: #180 — Foreman phase 2 — factory.json schema 2 places the foreman
- #181 — T1 — factory.json schema version 2: the foreman replaces hosts[].dispatch
- #182 — T2 — fffactory upgrade migrates factory.json from schema 1 to 2
- #183 — T3 — Terminating the foreman's host removes the foreman with it
