# Decisions: foreman-schema-v2

All decided under autopilot; evidence in each entry. Confidence noted.

✓ Shape of the foreman block
   Chose: `foreman: { host, dispatch: <v1 DispatchSettings unchanged> }`.
   Rationale: the migration is a pure move of one object; the completeness rule, the
     projection's input type and every operator's settings are reused as they are; `foreman`
     has room for later settings (MCP, phase 4) beside `dispatch`.
   Evidence: src/domain/instance.ts:73 (DispatchSettings), src/domain/dispatch-projection.ts:116
     (projection built from one host's DispatchSettings), examples/factory.json (settings with
     `enabled: false`).
   Rejected alternatives:
     - flatten the settings into `foreman` (`foreman.cron`, ...): a new shape for the same
       data; `enabled` would read as enabling the foreman, not dispatch.
     - keep `hosts[].dispatch`, add `foreman.host`: two places to declare one thing.
   Confidence: high

✓ Is `foreman` optional
   Chose: optional; absent means no foreman placed and dispatch requested nowhere.
   Rationale: a new factory (`init`) has no hosts; onboarding places dispatch after
     enrollment; absence keeps v1's meaning of "no dispatch".
   Evidence: MACHINE_ONBOARDING.md:191 ("Leave repositories and hosts[].dispatch out for now").
   Rejected alternatives:
     - required once a host is declared: forces dispatch settings before enrollment.
   Confidence: high

✓ Where per-host settings come from
   Chose: one pure rule, `dispatchSettingsOf(instance, key)`, used by every reader; no worker,
     projection or protocol change.
   Evidence: readers at src/domain/plan.ts:288, src/application/apply-factory.ts:1258,
     src/application/status.ts:158; src/CLAUDE.md "never map the same thing twice".
   Rejected alternatives:
     - a new foreman projection to the worker: a protocol change phase 2 does not need.
   Confidence: high

✓ Migration rule
   Chose: none declared → no foreman; one enabled → it (other disabled settings dropped and
     shown); none enabled and one declared → it; otherwise refused naming the hosts.
   Rationale: refines the roadmap's "refuses when none or several are enabled": refusing when
     none is enabled would block upgrading a factory that does not dispatch.
   Evidence: docs/roadmap/factory-foreman/phases/phase-2.md (Scope).
   Rejected alternatives:
     - refuse whenever no host is enabled: blocks factories without dispatch.
     - pick the first enabled host: silently drops another worker's live dispatch.
   Confidence: medium (refines roadmap wording; spot-check)

✓ A repository a host places twice
   Chose: schema 2 refuses it (`places repository "KEY" twice`); the migration must not copy a
     v1 host's duplicate placement into an invalid v2 document. Task 2 (#182) chose to
     deduplicate: each repository a host places is kept once, first occurrences in their order,
     and the upgrade's review shows it in a `Placement` row (`KEY places REPO once: schema
     version 2 refuses a repeated placement`), approved with the pin move.
   Rationale: acts on the TODO whose trigger was this schema change; valid in v1, a duplicate is
     counted twice in the plan's Repositories and Dispatch rows and registered twice. Copying
     every other field unchanged would turn a valid v1 document into an invalid v2 one.
     Deduplicating loses nothing: a repeat places the same checkout from the same inventory
     entry, so the v2 document places exactly what the v1 one did, and the plan's counts become
     the true ones; the operator still sees and approves the change. Refusing would send the
     operator back to edit factory.json under the pinned release for a change the migration can
     make without loss.
   Evidence: src/domain/instance.ts (`checkPlacement`, replacing the TODO "re-evaluate when
     factory.json's schema_version next changes"), schemas/factory.schema.json
     (`hosts[].repositories` `uniqueItems`), src/domain/instance-migration.ts (`placedOnce`,
     `SchemaMigration.deduplicated`), src/cli/presentation/plan.ts (`migrationRows`).
   Rejected alternatives:
     - keep accepting duplicates in v2: defers the TODO past its own trigger.
     - refuse the migration naming the host: friction with no safety gain, since the
       deduplicated document means what the v1 one meant.
   Confidence: medium (operator-visible in the migration's review)

✓ Backup
   Chose: keep the v1 text as `<factory.json>.schema-1.bak`, create-only, written after
     approval and before the v2 document; same text kept, a different one refuses before the plan.
   Evidence: docs/designs/fffactory-v2.md:302 ("preserves a backup"); instance discovery only
     matches `factory.json` (docs/specs/instance-configuration.md §Instance discovery), so the
     backup is never selected.
   Rejected alternatives:
     - no backup: contradicts the design.
     - timestamped backups: unbounded files for a one-time migration.
   Confidence: medium (file name is new; spot-check)

✓ Migration preview
   Chose: the upgrade's review shows the migration beside the pin move, approved together.
   Evidence: docs/designs/fffactory-v2.md:302 ("previews any schema migration");
     docs/specs/plan-apply.md §The pin move and the plan (one approval).
   Confidence: high

✓ v1 documents outside upgrade
   Chose: every other command refuses a v1 document with the upgrade advice; `init` never
     merges into one.
   Evidence: src/domain/release-compatibility.ts:117 (schemaVersionChange runs before
     validation); AGENTS.md "A missing or invalid instance is an error, never a default".
   Confidence: high

✓ Terminate on the foreman's host
   Chose: terminate (without --keep) removes `foreman` with its host, and its review says so.
   Rationale: keeps v1's outcome, where the host's dispatch settings went with its entry.
   Evidence: src/domain/host-removal.ts:39.
   Rejected alternatives:
     - refuse terminate until the foreman is moved: new friction v1 never had.
     - leave `foreman.host` naming a removed host: factory.json invalid after terminate.
   Confidence: medium (operator-visible; spot-check)

✓ Validation of the foreman's host
   Chose: `foreman.host` must name a declared host; no further rule (repositories placed etc.):
     dispatch readiness gates already keep an unready host's dispatch pending.
   Evidence: docs/specs/dispatch.md §Gate matrix; src/domain/dispatch-readiness.ts.
   Confidence: high

✓ Task cut
   Chose: three tasks: schema v2 and readers; the upgrade migration; terminate.
   Rationale: each merges alone (after 1, main reads v2 and upgrade still refuses schema 1 with
     today's words), each one behavior.
   Confidence: high
