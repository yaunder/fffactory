# Decisions: foreman-lanes

Settled upstream (not reopened here):
- Lanes are per worker, `epic` and `issue`, in schema 2; the migration writes one each
  (docs/designs/factory-foreman.md §factory.json; direction decisions ✓ Lanes).
- Factory-wide caps out (direction decisions ✓ Lanes).

✓ Scope and shape
   Chose: `hosts[].lanes: { epic, issue }` on each host, read in phase 3 by the foreman's host
     dispatching for itself. Out: factory-wide caps, other lanes, other workers' runs (phase 5),
     status.
   Rationale: the design gives each worker its slots; phase 5's per-target capacity reads them
     as they are.
   Rejected alternatives:
     - `foreman.dispatch.lanes`: one place today, but phase 5 would move it to each target.

✓ Required on every host
   Chose: completeness requires `lanes` on every host, as `instance_type`.
   Rationale: "never a default" (AGENTS.md); phase 5 already has every target's slots.
   Rejected alternatives:
     - the foreman's host only: phase 5 widens the rule; moving the foreman surfaces a new gap.
     - optional, absent = 0/0: a foreman's host without it silently dispatches nothing.

✓ Bounds
   Chose: integers 0–16; 0 allowed; exactly the keys `epic` and `issue`.
   Rationale: 0 keeps a worker off one kind of work; 16 only catches typos.
   Rejected alternatives:
     - 1–16: no way to keep a worker off a kind of work.
     - no upper bound: a typo launches that many agents on one machine.

✓ Delivery to the dispatcher
   Chose: a top-level `lanes` in the dispatch projection, beside `schedule`, non-null iff
     requested; HOST_PROTOCOL_VERSION kept (an addition).
   Rationale: the dispatcher already reads this projection; a lane change plans only a dispatch
     reconcile, no worker install or Paseo change.
   Rejected alternatives:
     - the host projection (roadmap wording): the dispatcher never reads it; a lane change would
       plan a worker install.
     - inside `schedule`: the schedule is the trigger's; lanes are capacity.

✓ Transition from a projection without `lanes`
   Chose: the new dispatcher fails the tick on it (launches nothing) until the dispatch stage
     persists the new projection in the same apply.
   Rationale: fail safe, never a default; only factories on `main` between phases see it (one
     release after phase 6).
   Rejected alternatives:
     - read a missing `lanes` as 1/1: a hidden default in the worker.

✓ Plan review
   Chose: `PlannedDispatch` carries the foreman's host's lanes; the review shows them beside the
     schedule.
   Rationale: the operator approves what changes capacity.

✓ Skip words and 0 slots
   Chose: unchanged words; a 0-slot lane skips its kind with `host cap reached` (epic) or
     `issue lane full` (issue).
   Rationale: the summary's `cap` already shows why; no new published words.
   Rejected alternatives:
     - a separate "lane disabled" skip: new words for what `cap: 0` already says.

✓ Task cut
   Chose: four tasks: schema field; migration 1/1; projection and plan review; dispatcher.
   Rationale: matches the roadmap's ~4; each merges alone; 2 and 3 are independent.
