# Phase 5: Dispatch across workers

**Kind:** design-slice
**Status:** implemented on `epic/204`, pending merge (2026-12-11). Remote preparation on a worker over the tailnet remains to be verified live: it was proved against a local Paseo 0.20.3 daemon, and its worker-side parts stay `@unverified-intent` ([execution backend §Preparing](../../../specs/execution-backend.md#preparing)). Two answers were re-planned in flight, the launch and the held preparation ([decisions](phase-5/decisions.md)). No release follows this phase: the release comes after phase 6.
**Roadmap:** docs/roadmap/factory-foreman/roadmap.md

**Scope:** The foreman's dispatcher launches on any target: `startRun` against a remote worker's Paseo; worker-side preparation (repository sync, adoption check, clean checkout) invoked remotely as a fixed operation; target choice among workers that place the repository; capacity counted per target per lane; the pickup marker names the target worker; a host that runs only the foreman (which `hosts[]` fields it needs, its GitHub credential). Specs: foreman, dispatch, execution-backend, instance-configuration.

**Out of scope:** Moving the tick out of the Paseo schedule (phase 6); factory-wide caps; act tools on the MCP.

**Success:** A ready epic whose repository is placed only on worker B is launched on B by a foreman on worker A, and by a foreman on a node with no repositories; a duplicate is never launched across workers; tests cover target choice, remote preparation and per-target capacity.

**Depends on:** Phase 3, Phase 4

**Estimated tasks:** 7-8 (recurse with /plan-roadmap --phase 5 if plan-chat exceeds 8)

## Handoff
When ready to execute this phase:
  /plan-chat

The handoff skill will read this file as its starting point. Direction-level decisions: docs/roadmap/factory-foreman/direction/decisions.md

## Captured tasks
Epic: #204 — Foreman phase 5 — dispatch across workers
- #205 — T1 — The foreman is told where every repository is placed
- #206 — T2 — Launching on a remote target
- #207 — T3 — The worker prepares a checkout on request
- #208 — T4 — The foreman prepares a remote target
- #209 — T5 — Choosing a target
- #210 — T6 — The foreman's tick dispatches across workers
- #211 — T7 — Adoption is checked across every placed repository
- #212 — T8 — A host that runs only the foreman; the phase's docs
