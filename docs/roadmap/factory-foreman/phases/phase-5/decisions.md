# Decisions: foreman-remote-dispatch

Decided under autopilot (2026-12-10) after the user's Phase 1 review; evidence and confidence in each.

Settled upstream (not reopened here):
- Today's dispatch rules move into the foreman unchanged, behind a policy seam (direction ✓ The
  foreman's decision rules).
- One dispatch owner + today's lock + pickup marker is the claim; no claim store (design §Rules
  and claims).
- The foreman reaches each target's Paseo as a password client over the tailnet (design §Reaching
  workers); phase 4's dispatch-target port gains `startRun` (phase-4 ✓ Port seam).
- No worker bootstrap change; no new activator word (design §Constraints).
- The tick stays on the Paseo schedule until phase 6; factory-wide caps out.

✓ How the foreman learns placement
   Chose: the host projection's `foreman` (and so `/etc/fffactory/foreman.json`) gains
     `repositories`, every repository factory.json places on some host (`key`, `remote`, `path`,
     `branch`), and each target gains `repositories`, the keys it places, in its `hosts[]` order.
     Built by `foremanTargetsOf`'s rule; never secret; protocol version kept (an added field).
   Evidence: src/domain/host-projection.ts:67-103 (targets carry no repositories);
     src/domain/repository-placement.ts:51-90 (`placedRepositories`, the per-host manifest);
     phase-4 decisions ✓ Delivering targets (an added projection field keeps the protocol).
   Rejected alternatives:
     - read each target's manifest remotely: no host-to-host channel reads files.
     - a second foreman-only projection: two documents for one host's configuration.
   Confidence: high

✓ Remote worker-side preparation (amended 2026-12-11)
   Chose: a fixed worker operation, `fffactory host dispatch prepare ALIAS --json`, run as
     `factory` on the target: the target's own manifest, `sync-repositories.sh --plan/--apply`,
     the clean-primary-checkout check, `git fetch origin BRANCH`, HEAD at `origin/BRANCH`;
     it prints one JSON result (`prepared` with the checkout and base, or `refused` with a reason).
     The foreman invokes it through the target's Paseo daemon, as a Paseo terminal running the
     release's fixed binary with fixed arguments in the checkout's workspace, reading the result
     from the terminal's capture, within today's 15-minute budget. The adoption check leaves the
     target: the foreman runs it on its own host (it bare-fetches the remote; no checkout).
   Rationale: the Paseo password the foreman already holds grants code execution as `factory`
     on the target (it launches agents), so this adds no authority, no listener, no tailnet grant
     and no activator word. The foreman sends only the alias; the target decides paths from its
     own manifest.
   First task proves it (@unverified-intent until then): `terminals.create({workspaceId, cwd,
     command, args})` runs a command in a registered checkout's workspace, its output is
     captured whole, and its end is detectable. If the spike fails, stop and re-plan this
     decision. Do not improvise SSH or an endpoint.
   Evidence: @getpaseo/client 0.20.3 dist/terminals/index.d.ts (`PaseoTerminalCreateOptions`
     command/args/cwd, `capture`, `kill`); MACHINE_ONBOARDING.md:238-262 (tag→tag tcp:6767
     only, SSH from the operator only); assets/terraform/bootstrap/user-data.sh.tftpl:83 (one
     sudoers entry, the activator); docs/specs/dispatch.md §Repository registration (placed
     checkouts are registered as Paseo projects on every reconcile); design §Reaching workers
     ("a fixed worker operation the foreman invokes").
   Rejected alternatives:
     - SSH tag→tag with a fixed command: every worker shares one tag, so the grant lets any
       worker's agent SSH to every other; Tailscale SSH cannot pin a command.
     - a new HTTP endpoint on every worker: a listener, a port grant and an authorization
       scheme on every worker for one call.
     - a worker-side sync timer and no preparation at launch: a stale base, and no check that
       the checkout is the managed clone.
   Confidence: low (the terminal API's behavior is unproven). Spot-check.
   Amendment, 2026-12-11, from task 4's spike (research §A command in a terminal): 0.20.3 runs
     the command directly as `factory` with its arguments unchanged, and its end shows, but it
     discards a terminal and its screen the moment its command exits, and no exit status reaches
     a client, so a document printed just before the exit cannot be captured. Decided by the
     user, not re-litigated:
     - Hold until killed. `host dispatch prepare ALIAS --json --hold` does exactly what task 3's
       command does and prints its one document, prepared or refused, then stays alive, printing
       nothing, until it is killed, or until `PREPARATION_HOLD_MS`, 5 minutes, has passed. The
       foreman polls a wide capture (`size.cols` 8192) every second until the last non-empty line
       is the document for the alias asked, then kills the terminal, always. Five minutes is far
       past the foreman's one-second poll and a tailnet round trip, and bounds a terminal a dead or
       disconnected foreman, or a creation never answered, leaves behind. A failure never holds:
       it writes its one line and exits 1, the terminal ends without a document, and the foreman
       answers `unknown`, no result document. Killed (`SIGHUP` from the terminal's kill, or
       `SIGTERM`), it exits as any interrupted fffactory does. Without `--hold` nothing changes.
     - The port takes the repository record. `DispatchTarget.prepare` takes the foreman
       configuration's repository record (`key`, `path`, ...), not the bare alias: the adapter
       needs the checkout's path, `/workspace/repos/PATH`, to find its workspace, and a target
       only knows keys. Only the alias reaches the command; the target still decides paths from
       its own manifest.
     - The checkout must already be a registered project (`projects.list`), else `unknown`, no
       workspace: 0.20.3's `workspaces.open` registers a directory it was never told of.
   Evidence: docs/research/paseo-0.20.x.md §A command in a terminal (the failed capture) and
     §Held until killed, confirmed locally (the adapter itself against a local 0.20.3 daemon, the
     production executable path bind-mounted to a stand-in, then the real `--hold` code).
   Rejected alternatives:
     - the daemon's internal terminal stream (`observeTerminal`): it races the command's start
       and loses every refusal that ends quickly.
     - the document by another channel (a file, an endpoint): a listener or a read the foreman
       has no channel for.
   Confidence: medium-high locally; a worker over the tailnet is still `@unverified-intent`
     (execution-backend spec §Preparing names exactly what).

✓ The foreman's own host
   Chose: one path. The foreman reaches its own host as a target, through the dispatch-target
     port over its tailnet address, for reads, preparation and launch alike.
   Evidence: src/domain/host-projection.ts:93-103 (`foremanTargetsOf` lists the foreman's host
     among the targets); phase-4 inspect already reads the own host this way; direction
     decisions ✓ Foreman ("one dispatch code path").
   Rejected alternatives:
     - the local backend for the own host: two launch and preparation paths, the second only
       exercised on multi-worker factories.
   Confidence: medium-high

✓ Where the tick runs, and its inputs
   Chose: still `host dispatch run` on the foreman's host's Paseo schedule (phase 6 moves it).
     It requires the active dispatch projection, as today. It reads its repositories, targets
     and every target's lanes from the foreman's configuration, not the local manifest or the
     projection's `lanes`. The projection keeps `lanes` written but unread, marked
     `TODO(re-evaluate when phase 6 removes the dispatch projection's trigger): drop lanes
     from the dispatch projection`.
   Evidence: src/host/dispatcher.ts:707-721 (`activeDispatch`), src/domain/foreman.ts:73-80
     (`ForemanConfiguration`, lanes required); src/CLAUDE.md ("never map the same thing twice").
   Rejected alternatives:
     - remove `lanes` from the projection now: a protocol change phase 6 makes moot.
   Confidence: medium

✓ How a remote run is launched (amended 2026-12-10)
   Chose (as planned): `startRun` on the dispatch-target port, launching through the target's
     Paseo daemon with `@getpaseo/client`, as the CLI launch the local adapter makes.
   Amendment, 2026-12-10, from task 2's required proof: the planned single request,
     `agents.create` with `worktree: {mode: "branch-off", newBranch, base}`, does not match the CLI.
     Paseo 0.20.3's daemon makes `newBranch` the worktree's slug with no branch name
     (`agent/create-agent-lifecycle-dispatch.js`, `createWorktreeForRequest`), `worktree-core.js`
     slugifies it (lowercase, `/` to `-`), and `paseo-worktree-service.js`
     (`maybeMarkFirstAgentBranchAutoNameEligible`) marks it a placeholder renamed after the first
     prompt: the run would not be on the dispatcher's branch. The adapter instead makes the CLI's
     own two requests, as `paseo run --new-workspace worktree --worktree-mode branch-off` does:
     `workspaces.create({source: {kind: "worktree", cwd, action: "branch-off", branchName,
     baseBranch}})`, then that workspace's `agents.create({config: {provider, modeId}, labels,
     prompt})`. A caller-named `branchName` is never renamed. A failure between the two leaves an
     empty worktree workspace, as the CLI's launch would; it is reported `failed`.
   Evidence: execution-backend spec §The same launch as `paseo run`; `tests/host/paseo-remote.test.ts`
     replays the local adapter's `paseo run` arguments through the pinned `DaemonClient` and
     compares the daemon's requests with the adapter's.
   Confidence: high (proved against the pinned client; the server behavior read from 0.20.3's
     published package).

✓ Target choice
   Chose: candidates are the targets that place the work's repository, were read, and have a
     free slot in the work's lane. Pick the one with the most free slots in that lane, ties in
     `hosts[]` order. If its preparation refuses, try the next candidate in the same order.
     The work is skipped only once every candidate refused, naming each target's reason.
     Pure, in `dispatch-policy.ts`.
   Evidence: design §Capacity ("launches on a target only into a free slot");
     src/domain/dispatch-policy.ts:230-240 (`busyDispatched`, `capacityReached`).
   Rejected alternatives:
     - first fit in `hosts[]` order: piles work onto the first worker.
     - prefer the foreman's host: no reason it should take more work.
     - round robin: needs state across ticks.
   Confidence: medium

✓ Capacity, duplicates and an unreadable target
   Chose: each target's lanes are counted from that target's runs by today's busy rule. The
     duplicate check asks every readable target's runs for the work's launch identity: a run
     launched for it anywhere holds it. Work whose repository is placed on a target that could
     not be read is skipped (`a target placing the repository could not be read: KEY`), since
     its run there cannot be ruled out. Other work proceeds. An unreadable target never offers
     a slot. The tick fails only on what fails it today outside capacity (lock, configuration,
     GitHub). The summary lists every unreadable target with its reason.
   Rationale: one worker down must not stop the factory. The pickup marker and the remote
     `epic/N` branch remain the primary holds.
   Evidence: docs/specs/dispatch.md:500-506 (an unreadable worker never reads as a free slot);
     src/host/dispatcher.ts:343-348 (`previouslyDispatched`); docs/specs/foreman.md §Reading
     every target (unknown never empty).
   Rejected alternatives:
     - fail the tick on any unreadable target (today's rule): one stopped worker halts dispatch.
     - check only the chosen target for duplicates: a run elsewhere would be missed.
   Confidence: medium (changes a one-worker factory's unreadable tick from exit 1 to a skipped
     summary; spot-check)

✓ The pickup marker
   Chose: `worker=` names the target the run was launched on, and so does the comment's Worker
     line. No new pair.
   Rationale: the agent ID is meaningful only with its daemon. Nothing reads the pairs back
     (author alone holds), so the format is unchanged.
   Evidence: src/domain/dispatch-policy.ts:257-317; src/host/dispatcher.ts:384-392.
   Rejected alternatives:
     - add `foreman=KEY`: nothing reads it (YAGNI).
   Confidence: high

✓ A host that runs only the foreman
   Chose: no schema change. It is a declared host with no `repositories`. Completeness still
     requires `instance_type`, `root_volume_gib`, `lanes` and `paseo_password_secret`: it runs
     Paseo (the schedule, until phase 6) and is read as a target. It places nothing, so its
     lanes never take work. Its GitHub credential is the factory-wide one, delivered to every
     declared host as today. instance-configuration and MACHINE_ONBOARDING describe it.
   Evidence: src/domain/instance.ts:676-705 (`REQUIRED_HOST_FIELDS`), 595-606
     (`deliveredAccounts`); src/host/credentials.ts:136-172.
   Rejected alternatives:
     - a `role: foreman` host kind: a new field and validation branch for what placing nothing
       already says.
     - relax completeness for such a host: a special case in completeness for no gain.
   Confidence: high

✓ Apply's dispatch readiness
   Chose: the gates still judge the foreman's host (release, GitHub credential, Paseo health,
     its own repository sync). `ffflow_adoption` covers every repository placed on any target:
     the existing activator word `dispatch adoption` reads the foreman's configuration's
     repositories on the foreman's host, a release-code change behind an unchanged word.
     Per-target readiness is the tick's: an unreadable target is skipped, and refused
     preparation tries the next candidate. A foreman-only host passes `repository_sync`
     vacuously; the first task touching it verifies that.
   Evidence: src/domain/dispatch-readiness.ts:103-142; src/application/apply-factory.ts:1249-1278;
     docs/specs/dispatch.md:379-384 (the activator's adoption is release code);
     design §Constraints (no new activator word).
   Rejected alternatives:
     - gate on every target's sync and Paseo health: one unhealthy worker stops dispatch
       factory-wide.
   Confidence: medium

✓ Task count
   Chose: eight tasks (see plan Phase 3), within the roadmap's 7-8. No recursion.
   Confidence: medium-high
