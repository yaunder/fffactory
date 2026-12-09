# Decisions: foreman-direction-record

✓ Foreman document
   Chose: a design doc now (docs/designs/factory-foreman.md, status "adopted; implementation
     pending; authorizes no operation"); docs/specs/foreman.md is born in phase 2 and grows as
     each phase's behavior lands.
   Rationale: specs here describe shipped behavior and name their tests; AGENTS.md: the design
     is not a license to operate unshipped capabilities. Revises the roadmap's "skeleton spec".
   Rejected alternatives:
     - skeleton spec now: a spec with no behavior or tests behind it.

✓ Glossary
   Chose: add Foreman and Dispatch target to CONTEXT.md now, each marked as the direction
     decision 0003 adopted; the Layers row ("on each worker") changes in phase 6, when true.
   Rejected alternatives:
     - add terms in phase 2: phases 2-5 would be designed without shared words.

✓ Which docs change
   Chose (user): every doc that states dispatch's direction or architecture gets updated or a
     pointer to 0003. Docs that describe shipped behavior (specs, README and MACHINE_ONBOARDING
     operator steps, AGENTS.md routing) change only when the behavior does.
   Rejected alternatives:
     - only portable-execution, SDLC and the decisions index: leaves the v2 design's M3 list,
       the v2 roadmap and the Paseo research pointing at superseded plans.

✓ docs/CLAUDE.md
   Chose (autopilot, high confidence): add a short docs/CLAUDE.md in task 1 stating the rule:
     decisions record choices with a status line; designs describe direction and authorize
     nothing; specs describe shipped behavior and name their tests.
   Rationale: root CLAUDE.md's FFFlow beliefs call a missing module CLAUDE.md a gap, never a
     precedent; every later phase needs this rule to choose design doc vs foreman.md.
   Rejected alternatives:
     - skip it: the rule would live only in this plan and AGENTS.md's one line on designs.
