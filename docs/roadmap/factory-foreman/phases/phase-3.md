# Phase 3: Lanes per worker

**Kind:** design-slice
**Status:** complete, merged in #193 (`epic/186`).
**Roadmap:** docs/roadmap/factory-foreman/roadmap.md

**Scope:** Per-host lane slots `{epic, issue}` in schema v2 (non-negative integers; exact bounds and whether 0 is allowed decided in this phase's plan-chat); the v1→v2 migration writes 1/1 explicitly; the host projection carries them; the dispatcher reads them instead of `LANES` and prints them as `cap`; the `TODO(re-evaluate ...)` on `LANES` is removed. Specs: instance-configuration, dispatch §Capacity.

**Out of scope:** Factory-wide caps; lanes beyond `epic` and `issue`; counting another worker's runs (phase 5).

**Success:** An operator sets `epic: 2` on the foreman's host, applies, and the dispatcher runs two epics at once; the summary's `cap` shows the configured slots; tests cover config, projection and capacity.

**Depends on:** Phase 2

**Estimated tasks:** ~4

## Handoff
When ready to execute this phase:
  /plan-chat

The handoff skill will read this file as its starting point. Direction-level decisions: docs/roadmap/factory-foreman/direction/decisions.md

## Captured tasks
Epic: #186 — Foreman phase 3 — lane slots per worker
- #187 — T1 — hosts[].lanes in factory.json schema 2
- #188 — T2 — The v1→v2 migration writes one slot per lane
- #189 — T3 — The dispatch projection carries the foreman's host's lanes; the plan shows them
- #190 — T4 — The dispatcher dispatches by the configured slots
