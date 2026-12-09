# Phase 6: The tick moves into the foreman; old dispatch removed; release

**Kind:** design-slice
**Status:** not-started
**Roadmap:** docs/roadmap/factory-foreman/roadmap.md

**Scope:** The dispatch tick runs inside the foreman service on its own trigger; removed: the per-worker dispatcher entry point (`host dispatch run`), the shipped dispatch skill (`assets/steps/dispatch/skill/`), the Paseo schedule trigger, and the activator's dispatch operations the foreman no longer needs (without a base generation change); AGENTS.md capability routing and `./scripts/repository-skills.sh`; acceptance on the operator's factory through `fffactory upgrade` and `apply` from the release candidate. Release tag pushed only on the user's request.

**Out of scope:** New foreman capabilities; act tools on the MCP; the foreman's long-term brain.

**Success:** One dispatch path remains: the foreman's; no dispatch skill or Paseo dispatch schedule ships or runs on a worker; the operator's factory upgrades from the previous release to the candidate and dispatches through the foreman; the release is ready to tag.

**Depends on:** Phase 5

**Estimated tasks:** 4-5

## Handoff
When ready to execute this phase:
  /plan-chat

The handoff skill will read this file as its starting point. Direction-level decisions: docs/roadmap/factory-foreman/direction/decisions.md
