# Plan: foreman-direction-record

Level: L1 · Stack: typescript · Roadmap: factory-foreman, phase 1

## Phase 1 — Understanding

### Problem (confirmed 2026-12-09)

The foreman direction (sealed plan `factory-foreman-direction`, roadmap
`factory-foreman`) lives only in `/tmp`. Phases 2-6 each need a durable,
in-repo statement to cite: what the foreman is, that it is permanent and
placed, that the MCP is its interface, that the per-worker dispatcher goes,
and that one release carries the change. The repo today says the opposite in
places: CONTEXT.md puts Orchestration's three parts "on each worker";
`portable-execution.md` §Identity leaves claims vs single owner open; SDLC.md
records "parallelism ... started by the dispatcher" per worker.

Phase 1 puts the direction on record. No behavior, schema or code changes.

### What exists

- `docs/decisions/`: 0001 (superseded), 0002 (adopted; Decision, What
  replaces, Acceptance, Migration). README index with status per record.
- `docs/designs/`: `fffactory-v2.md`, `portable-execution.md` (discussion
  draft), `worker-log-archive.md` ("Status: scope approved ...;
  implementation pending ... does not add shipped commands or authorize
  factory operations; AGENTS.md continues to govern").
- `docs/specs/` describe shipped behavior; each spec section names its tests.
- CONTEXT.md term index: Worker, Work item, Run, Session, Dispatch, Trigger,
  Supervision, Execution backend.
- AGENTS.md: "Operate only behavior that has shipped; the design is not a
  license to improvise missing capabilities."

### Out of scope

- Any code, schema, test or spec behavior change.
- AGENTS.md capability routing (phase 6, when dispatch actually moves).
- README and MACHINE_ONBOARDING operator instructions (change when behavior does).
- Specs: `dispatch.md`, `dispatch-trigger.md`, `execution-backend.md` keep
  describing shipped behavior; `foreman.md` is born in phase 2.
- Completed plan records (`docs/roadmap/paseo-0-20-pin/`): history, left as is.
- `worker-log-archive.md`'s "future centralized interface": about consuming
  the archive, not dispatch.

## Phase 2 — Architecture / Approach

Docs only. Rule applied throughout: **decisions** record what was chosen,
**designs** describe the direction and authorize nothing, **specs** describe
shipped behavior with their tests. Direction-level statements point to 0003;
operator-facing and spec text waits for behavior.

### New

| File | Content |
| --- | --- |
| `docs/decisions/0003-factory-foreman.md` | Status: adopted; extends 0002 (does not supersede it). Decision: every factory has one foreman, the sole dispatch authority, placed on a declared host (the single worker or another node); workers are dispatch targets; the MCP is its interface, read-only at launch, absorbing the planned MCP gateway; the foreman's rules are today's dispatch policy behind a seam (its long-term "brain" open); per-worker dispatcher removed; factory.json schema v2 with a v1→v2 migration in `fffactory upgrade` (part of M3's schema migration); per-worker lane slots; one release. Rejected alternatives (option flag, dedicated host always, transition mode, claim store, agent as decider, v1 reinterpretation, hand edit). Acceptance: pending (the release's acceptance on the operator's factory). Migration: the upgrade's v1→v2 step. Links the roadmap (`docs/roadmap/factory-foreman/`, committed at capture). |
| `docs/designs/factory-foreman.md` | Status line on the `worker-log-archive.md` pattern. Sections: why (per-worker dispatch's limits); the role and placement; dispatch targets; how the foreman reaches workers (tailnet Paseo, worker-side preparation); capacity (per-worker lanes); the MCP surface (read-only first); what is removed; layer mapping; the phase sequence; questions each phase resolves. |

### Updated

| File | Change |
| --- | --- |
| `docs/decisions/README.md` | Index 0003 (adopted). |
| `docs/CLAUDE.md` (new) | Module rules for docs: decisions (status line), designs (direction, authorize nothing), specs (shipped behavior, named tests), research (point-in-time). |
| `CONTEXT.md` | Terms Foreman and Dispatch target (definitions, index, Avoid lines), marked as 0003's direction. |
| `docs/designs/portable-execution.md` | §Identity: single dispatch owner chosen (0003) over coordinated claims; the "per-worker capacity of one" rows note per-worker lanes are coming. |
| `SDLC.md` | Recorded decisions: dispatch moves to the foreman (0003). |
| `docs/designs/fffactory-v2.md` | §Repositories and dispatch and the M3 list: second worker's dispatch and the v1→v2 schema migration arrive with the foreman roadmap. |
| `docs/roadmap/fffactory-v2-roadmap/roadmap.md` | M3 entries "Second worker" and "Full upgrade: schema migration": pointer to the foreman roadmap. |
| `docs/research/paseo-0.20.x.md` | §The MCP gateway's two questions: the gateway is now the foreman's MCP surface (0003). |
| `README.md` | Further-reading list: the foreman design. Operator text unchanged. |

### Layer mapping

None: no code. `just check-all` must still pass, but it checks no Markdown
(Biome formats code only; `check-docs` is not in `check-all`), so every new
link and anchor is verified by hand in review.

## Phase 3 — Path

1. **Decision 0003**, its README index entry and `docs/CLAUDE.md`. Natural first commit; every
   other change links to it.
2. **The foreman design doc.** Depends on 1.
3. **Glossary and pointers:** CONTEXT.md, portable-execution, SDLC, v2 design,
   v2 roadmap, Paseo research, README reading list. Depends on 1 and 2.

One PR (the epic's); three commits. ~3 tasks, as the roadmap estimated.
