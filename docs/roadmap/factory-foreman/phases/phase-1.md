# Phase 1: Direction on record

**Kind:** design-slice
**Status:** complete, merged in #184 (`epic/176`).
**Roadmap:** docs/roadmap/factory-foreman/roadmap.md

**Scope:** Decision record `docs/decisions/0003-factory-foreman.md` (foreman as the permanent, placed, sole dispatch authority; MCP as its interface; per-worker dispatcher removed; single release). Skeleton `docs/specs/foreman.md` stating the role and what later phases fill. CONTEXT.md terms: foreman, dispatch target. `docs/designs/portable-execution.md` §Identity: single-dispatch-owner chosen. AGENTS.md: note the direction where it describes dispatch.

**Out of scope:** Any behavior or schema change; the foreman's design detail (later phases).

**Success:** Decision 0003 and the foreman spec skeleton are merged; every later phase's plan-chat cites them; `just check-all` passes.

**Depends on:** none

**Estimated tasks:** ~3

## Handoff
When ready to execute this phase:
  /plan-chat

The handoff skill will read this file as its starting point. Direction-level decisions: docs/roadmap/factory-foreman/direction/decisions.md

## Captured tasks
Epic: #176 — Foreman phase 1 — put the factory foreman direction on record
- #177 — T1 — Decision 0003: the factory foreman, and docs/CLAUDE.md
- #178 — T2 — The foreman design doc
- #179 — T3 — Glossary terms and pointers to the foreman direction
