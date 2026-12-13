# Decisions: foreman-tick-and-release

Settled upstream (not reopened here):
- One release carries the whole foreman change, after this phase; its tag is pushed only on the
  user's request (roadmap ✓ Release cadence; design §Constraints).
- No worker bootstrap change, no new activator word (design §Constraints).
- Cutover: every per-worker schedule stops before the foreman activates (design §Constraints).
- The foreman never takes the factory-wide lock (design §Constraints).
- Today's dispatch rules, target choice and remote preparation and launch are phase 5's,
  unchanged here.

✓ Scope of "off Paseo"
   Chose: only the tick's trigger leaves Paseo. Launch, run reads and remote preparation stay on
     each target's Paseo daemon (phase 5).
   Rationale: the user's call (2026-12-12): "we're just focusing on the tick for the dispatcher."
   Rejected alternatives:
     - replacing Paseo for launch and reads too: a different, much larger change.

✓ The foreman's trigger (answers design phase 6, open question 1)
   Chose: a systemd timer and a oneshot service on the foreman's host:
     `fffactory-foreman-tick.timer` starts `fffactory-foreman-tick.service`, which runs
     `/opt/fffactory/current/bin/fffactory host foreman tick` as `factory`. The `foreman` install
     step writes both units on the foreman's host (and removes them on any other) but does not
     enable the timer; `dispatch reconcile` enables and disables it.
   Rationale: the user's direction (a simple cron the foreman owns, not Paseo). AL2023 ships no
     crond; the log collector's `fffactory-collector.timer` + oneshot is the in-repo precedent
     (src/domain/collector-installation.ts). A oneshot cannot start while it is still running,
     so ticks never overlap; a hung or failed tick cannot take the MCP server down; restarting
     `fffactory-foreman.service` on apply does not kill a tick in flight. No LLM session per tick.
   Rejected alternatives:
     - an in-service timer in `fffactory-foreman.service`: needs a cron evaluator or scheduler
       in Node, couples a tick's failure and restarts to the MCP server.
     - a Paseo schedule on the foreman's host: keeps the agent-per-tick and the skill.
     - /etc/cron.d: no crond on AL2023; installing one changes the worker's base.

✓ The cadence's form
   Chose: `foreman.dispatch.interval`, a systemd time span written verbatim into the timer's
     `OnUnitInactiveSec=` (the next tick starts that long after the last one ended). Accepted:
     one or more space-separated `<integer><unit>` components with units `s`, `min`, `h`
     (systemd's canonical spellings, as `systemd-analyze timespan` prints them), totalling
     1min to 24h; e.g. `15min`, `1h`, `1h 30min`. `cron`, `timezone` and `cwd` leave schema 2
     (never shipped). The v1→v2 migration maps `*/N * * * *` (and `* * * * *`) to `Nmin`
     (`1min`) and refuses any other cron, naming it and the form it takes.
     The timer also carries `OnActiveSec=60s`, so the first tick follows enabling (or boot)
     instead of waiting on a unit that never ran.
   Rationale: the user's call: "keep the interval as close to a systemd format as possible".
     Schema 2 has never shipped (v0.0.12 has no `foreman`), so no second migration. The operator's
     factory uses `*/15`.
   Rejected alternatives:
     - `interval_minutes` integer: not systemd's format.
     - keep `cron` + `timezone`, translated to `OnCalendar=`: a cron→calendar translator for
       expressiveness nothing uses.
     - systemd's whole span grammar (`sec`, `m`, `minutes`, `us`, ...): more to validate off-host
       for no gain; the refusal names the accepted units.
   Confidence: high on form; the bounds (1min-24h) are a judgment call.

✓ Gating and stopping (answers design phase 6, open question 2)
   Chose: `dispatch reconcile` decides, as it did for the Paseo schedule. Active projection: it
     removes the legacy Paseo `factory-dispatch` schedule and the installed skill, then
     `systemctl enable --now fffactory-foreman-tick.timer`. Not requested (apply on another host,
     teardown's stop): `systemctl disable --now` the timer; a tick in flight finishes (as an
     agent in flight did). `host foreman tick` still requires `foreman.json` naming its host and
     the active persisted projection, and exits doing nothing otherwise. No new command.
   Rationale: teardown's stop already sends the not-requested projection to every running
     worker, the foreman's host included, so stopping reaches the foreman unchanged. The cutover
     holds even though the operator's 0.0.9 `dispatch.json` is already active: the timer starts
     only after reconcile removed the schedule.
   Rejected alternatives:
     - the foreman step enables the timer: it runs in the workers stage, before the dispatch
       stage's gates and cutover.
     - a `fffactory dispatch stop` command: out of scope, and unnecessary.

✓ Overlap and locks
   Chose: systemd forbids two foreman ticks at once. The tick keeps `dispatch.lock` (and the
     legacy `~/.paseo/factory-dispatch.lock` while TODO #142 stands), taken without waiting: a
     held lock skips that tick with a reason, so a 0.0.9 tick still running mid-upgrade never
     overlaps the foreman's.
   Rejected alternatives:
     - drop the file lock: the in-flight old agent at cutover is unguarded.

✓ Behind `dispatch reconcile` and `dispatch inspect`; legacy cleanup
   Chose: both words stay (no activator change); their release endpoints change.
     `reconcile` persists the projection and registers placed repositories as Paseo projects,
     as today; it removes the legacy `factory-dispatch` Paseo schedule and the installed skill
     (`~factory/.agents/skills/dispatch`, the `.claude/skills/dispatch` link) whenever present,
     active or not; then enables (active) or disables (otherwise) the tick timer through the
     `DispatchTrigger` port, now a systemd adapter. `inspect` reports the persisted projection,
     the timer's state, and any legacy schedule or skill left as drift; status's per-worker
     `dispatch` field becomes timer-checked. The legacy cleanup carries
     `TODO(re-evaluate when the release after 0.1.0 ships): drop the legacy schedule and skill
     cleanup`.
   Rationale: the user accepted it as the default (2026-12-12). Today nothing removes the skill.
   Rejected alternatives:
     - a separate cleanup word: an activator change.
     - leave the legacy schedule: it would fire `/dispatch` against a release without the skill.

✓ The dispatch projection's shape and the protocol version
   Chose: drop `schedule` and `lanes` from the dispatch projection (the timer's interval and the
     launch settings come from `foreman.json`, the lanes from its targets) and bump the host
     protocol to major version 2 for every document, as the versioning rule requires
     (host-protocol §Versioning; src/CLAUDE.md). Resolves the phase-6 lanes TODOs.
   Upgrade path: the candidate's plan reads a 0.0.9 worker's version-1 inspection as
     `unavailable:unsupported_protocol` and plans every change (src/application/plan-control-
     plane.ts:82-99), and the workers stage installs the candidate before any version-2 document
     is sent. The protocol task proves this with a test from a version-1 worker, and verifies
     that the activator's `TARBALL SHA256` answers with the new release's `host apply`.
   Rationale: the user's call: follow the rule rather than carve an exception.
   Rejected alternatives:
     - drop the fields and keep version 1 (phase 3's argument for `lanes`): an exception to the
       versioning rule.
     - keep the fields written and unread: `schedule` describes fields schema 2 no longer has.
   Confidence: medium (the 0.0.9 → candidate path is proven only by test until acceptance).
   Refined in task 5 (#220), after review: the busy-agent guard holds on that path. Before the
     bump apply read a 0.0.9 worker's agents before uploading; after it, an
     `unsupported_protocol` worker was installed unread. Apply now still reads the agents of a
     worker whose inspection answered in an older version, by the same `host control-plane
     activity` (0.0.9's reads no standard input), and accepts its version-1 activity document,
     read-only, for the pre-activation deferral alone (`ControlPlane.versionOneAgents`,
     `parseVersionOneActivity`): busy defers, unknown fails safe like busy, idle installs. A
     newer version's worker is not asked. Rejected: reading no activity (the guard bypassed on
     the very upgrade that restarts Paseo and Claude Code); accepting version 1 everywhere (an
     exception to the versioning rule beyond this one read-only decision).

✓ Where the tick's result is visible
   Chose: each tick writes `last-tick.json` (started, finished, outcome, its JSON summary)
     atomically into the tick service's `StateDirectory`. MCP `dispatch_status` and
     `host foreman inspect` report it with the timer's state and next run; `fffactory status`
     prints one line for it, reported and never judged.
   Rationale: the user's call; delivers phase 4's deferred "last tick's summary".
   Refined in task 3 (#218): inspect, and so status, carry the tick's started, finished and
     outcome but never its summary or reason, which can carry a command's output; documents
     carry fffactory's own words (`src/host/CLAUDE.md`). Only `dispatch_status` carries them.
   Rejected alternatives:
     - journald only: the operator cannot see over MCP what the last tick did.
     - MCP only: status and inspect stay blind to the tick.

✓ Code removed with `host dispatch run`
   Chose: delete `host dispatch run`, `assets/steps/dispatch/skill/`, `dispatch-schedule.sh`,
     `test_dispatch_schedule.py`, `paseoTrigger`, and the local `ExecutionBackend`'s `startRun`
     and runs by work or lane (closes `execution-backend.ts:46`). Keep the `DispatchTrigger`
     port with one systemd adapter. Keep `host dispatch prepare` and `dispatch adoption`.
   Rationale: the user accepted it as the default. The remote adapter is the only launch path.
   Rejected alternatives:
     - keep the local launch as the remote proof's reference: dead code with a TODO.

✓ `scripts/repository-skills.sh`
   Chose: delete it with its `just check-all`, repository-checks and cli.yml wiring; AGENTS.md
     drops the "run it after changing skills" line, and its routing table says no skill ships.
   Rationale: the user's call; the M3 companion skill can bring a check back.
   Rejected alternatives:
     - shrink to a "no skill ships or is tracked" guard: guards nothing a reviewer would miss.

✓ The release
   Chose: version 0.1.0, a candidate first. A commit sets package.json to `0.1.0-rc.1`; the user
     pushes (or asks for) tag `v0.1.0-rc.1`, a GitHub prerelease install.sh skips by default.
     Acceptance: that candidate's `fffactory upgrade` moves the operator's factory from its pin
     (0.0.9 by the worker's state; confirmed at acceptance) to the candidate, migrating
     factory.json to schema 2, and applies. Then a commit sets `0.1.0` and the user pushes (or
     asks for) `v0.1.0`. The tag must match package.json, so the final tag needs its own
     version commit, reachable from `main`.
   Rationale: the user's call. A minor version marks schema 2's required upgrade. The rules
     allow changing a factory only with the release it pins, so acceptance needs a real release.
   Rejected alternatives:
     - 0.0.13: patch numbering for a schema-changing release.
     - no candidate: acceptance would follow the final tag.
   Open at acceptance (not a design question): if the candidate's upgrade refuses the 0.0.9
     pin, that is a defect to fix before the final tag.
