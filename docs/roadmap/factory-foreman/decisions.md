# Decisions: factory-foreman

✓ No characterize phase
   Chose: start building; every touched surface already has a spec.

✓ Phase shape (revises the direction plan's Phase 3 sequence)
   Chose: the co-located foreman is today's dispatcher, so placement (schema v2) ships first,
     then lanes, then remote reads with the MCP, then remote launch, then removal.
   Rationale: every phase leaves main usable; the direction plan's "remote execution" phase had
     no use until the foreman existed, and its cutover was concentrated at the end.
   Rejected alternatives:
     - the direction plan's order (remote execution as its own phase): not independently useful.

✓ Release cadence
   Chose: one release, after phase 6. Schema v2 stays unfrozen until then, so phases 3 and 5 add
     fields to it and the release ships one v1→v2 migration.
   Rationale: the user's call; matches the direction plan's single-release transition.
   Rejected alternatives:
     - release after phase 3 for early lanes: freezes v2 before the multi-worker fields are
       known, forcing a v3 and a second migration.

✓ Order of phases 4 and 5
   Chose: MCP read across workers (4) before dispatch across workers (5).
   Rationale: proves remote access read-only, with no duplicate-launch risk, and delivers the
     operator's interface early.
   Rejected alternatives:
     - dispatch across workers first: multi-worker capacity sooner, but the riskiest remote
       operation goes first.
