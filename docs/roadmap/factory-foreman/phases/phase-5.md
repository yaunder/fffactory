# Phase 5: Dispatch across workers

**Kind:** design-slice
**Status:** not-started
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
