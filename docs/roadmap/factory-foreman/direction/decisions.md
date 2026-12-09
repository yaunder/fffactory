# Decisions: factory-foreman-direction

✓ Foreman: permanent role or option
   Chose: permanent role with flexible placement. Every factory has exactly one foreman, the
     sole dispatch authority; fffactory places it on a host: the single worker, or another node.
   Rationale: one dispatch code path; a one-worker factory pays no extra machine; adding a worker
     adds capacity the foreman schedules into.
   Rejected alternatives:
     - option flag (local | coordinated): two dispatch implementations forever, every feature
       built twice, the cross-worker race kept in local mode.
     - permanent on a dedicated host: a one-worker factory pays for a second machine and a hop.

✓ MCP's role
   Chose: the MCP server is the foreman's interface; the operator talks to the foreman through it.
   Rationale: the user's intent; keeps the interface independent of how decisions are made.
   Rejected alternatives:
     - an agent as the dispatch decision-maker by default: loses the duplicate and capacity
       guarantees today's deterministic policy gives (the long-term brain stays open, out of scope).

✓ Today's per-worker dispatcher
   Chose: removed in the same release; every factory moves to the foreman at once.
   Rationale: the only factory in use is the operator's own; no reason to carry a transition mode.
   Rejected alternatives:
     - keep as a transition state with a TODO trigger: a second path to maintain for no user.

✓ The MCP gateway plan
   Chose: absorbed into the foreman's MCP surface.
   Rationale: same goal (see and answer stuck agents), same Paseo client facts from
     docs/research/paseo-0.20.x.md; a separate gateway would be a second central service.

✓ Deliverable (supersedes "decision record only")
   Chose: a release that moves every factory to a foreman, not only a decision record.

✓ The foreman's decision rules in this release
   Chose: all of today's dispatch rules move into the foreman unchanged (readiness, dependencies,
     duplicates, capacity, pickup marker), behind a seam a later "brain" can replace.
   Rationale: one owner makes today's lock and markers a correct claim, so no claim store is
     needed; the brain question stays open without blocking the release.
   Rejected alternatives:
     - a new claim store now: unnecessary with a single dispatch owner.
     - an agent deciding dispatch: loses deterministic duplicate and capacity guarantees.

✓ Planning shape
   Chose: seal this plan as the release's direction and sequence, then /fff:plan-roadmap; each
     roadmap phase gets its own plan-chat for its detailed design.
   Rejected alternatives:
     - design everything in this chat: a very long chat that goes stale after /clear.

✓ factory.json change
   Chose: schema version 2, with a narrow v1→v2 migration shipped in `fffactory upgrade`.
     Adds a top-level `foreman` (placement host plus the settings `hosts[].dispatch` held) and
     per-host lane slots; drops `hosts[].dispatch`. The migration moves the one dispatch-enabled
     host's settings and refuses when that is ambiguous. Lanes land in the same v2 so there is
     one migration, not two.
   Rationale: instance-configuration.md requires a new version when a field's meaning changes;
     it also delivers part of M3's schema migration.
   Rejected alternatives:
     - keep v1, reinterpret `hosts[].dispatch.enabled` as foreman placement: changes an existing
       field's meaning without a version, which the spec forbids.
     - hand-edit factory.json: operates behavior that has not shipped.

✓ MCP surface at launch
   Chose: read-only. Dispatch status, runs across workers, stuck agents and what they wait on.
   Rationale: the user's call; acting through the MCP (answer a prompt, tick now, pause/resume)
     comes later. Stopping dispatch stays `fffactory`'s; answering prompts stays in Paseo clients.
   Rejected alternatives:
     - read plus act tools at launch: more surface and authority before the read side is proven.

✓ Lanes
   Chose: unparked; per-worker lane slots ship in this release (schema v2, enforced by the
     foreman). Factory-wide caps stay out. Supersedes the parked plan dispatch-lane-slots.
   Rationale: the motivating feature; small once the foreman counts every worker's runs.
