# Decisions: foreman-read-surface

Settled upstream (not reopened here):
- Read-only MCP at launch: dispatch status, runs across workers, stuck agents and what they wait
  on (direction ✓ MCP surface at launch; decision 0003).
- The foreman reaches each target's Paseo as a password client over the tailnet with that
  target's password (design §Reaching workers).
- Unreadable worker is unknown, never empty (design §The MCP surface).
- No worker bootstrap change (design §Constraints).
- Tailnet policy stays the operator's (fffactory-v2 design: fffactory does not mutate tailnet policy).

✓ MCP framework
   Chose: fastmcp (npm `fastmcp`, punkpeye/fastmcp, TypeScript; 4.30.x), bundled in the release.
   Rationale: the user's call; matches the TypeScript stack; supports stdio and streamable HTTP
     with an `authenticate` hook.
   Caveat: it implements MCP revisions up to 2025-11-25, not the stateless 2026-07-28 revision;
     clients must still negotiate an older revision. TODO(re-evaluate when the operator's MCP
     client drops 2025-11-25).
   Rejected alternatives:
     - @modelcontextprotocol/sdk directly: more wiring for the same transports.

✓ MCP transport
   Chose: streamable HTTP from a long-running systemd service on the foreman's host, bound to its
     tailnet address. The service ships in phase 4, as the roadmap scopes it.
   Rationale: the user's call; phase 6 moves the tick into a service anyway, so one entry point.
   Rejected alternatives:
     - stdio over Tailscale SSH: no listener or new auth, but a second entry point to build in
       phase 6 and an SSH hop plus cold start per session.

✓ Client authorization (interim)
   Chose: Tailscale identity. fastmcp's `authenticate` hook resolves the peer through the host's
     tailscaled (`whois`), refuses every tagged node (workers, so their agents) and any peer it
     cannot resolve, and accepts user-owned devices; the operator's tailnet grant decides which
     users reach the port. Authorization sits behind its own seam so it can be replaced whole.
   Rationale: no new secret; blocks the real threat (agents on tagged workers) even under a broad
     grant. The user wants a proper auth system later: marked
     `TODO(re-evaluate when the foreman's MCP gains a tool that acts, or a client off the
     operator's tailnet needs it): replace tailnet identity with a proper auth system`.
   To verify in the first task: a non-root account may call tailscaled's whois on the host.
   Rejected alternatives:
     - tailnet grant only: one broad grant lets any agent read every worker's pending prompts.
     - bearer token in Secrets Manager: a new secret on the operator's disk and its rotation.

✓ Service account and port
   Chose: system unit `fffactory-foreman.service`, `User=factory`, as paseo.service and the
     collector; fixed port 6768 bound to the host's tailnet IPv4 only; no factory.json field.
   Rejected alternatives:
     - a dedicated account: isolation is nominal while any local account reaches the instance
       role (#64); adds account creation to a release step.
     - a configurable port: a field nobody needs yet.

✓ When the service runs
   Chose: whenever `foreman` is placed, regardless of `foreman.dispatch.enabled`; removed from
     every other host, and from all hosts when no foreman is placed.
   Rationale: paused dispatch is exactly when the operator wants to see what is stuck.
   Rejected alternatives:
     - only while dispatch is enabled: couples the view to dispatch.
✓ Remote Paseo reader
   Chose: `@getpaseo/client` over WebSocket (`ws://<target>:6767/ws`), one `agents.list({})` per
     daemon, authenticated by that target's password read from Secrets Manager at call time and
     held only in memory. Pinned exactly to `PASEO_VERSION` (versions.env); a test fails when the
     two differ. Bundled into the release binary.
   Rationale: one call carries every agent's full pending request (kind, title, input, options);
     needs no Paseo CLI on the reading host (phase 5's foreman-only node).
   Rejected alternatives:
     - `paseo` CLI with `--host`: several subprocesses per agent (ls, inspect, permit ls, logs)
       and the password in each child's environment.

✓ Port seam
   Chose: a narrow driven port owned by the foreman, reading one dispatch target's runs (phase 5
     adds `startRun` to it), in its own file under `src/host/`, beside `ExecutionBackend`; the
     remote Paseo adapter implements it in `src/host/` and joins the execution-backend boundary
     allow-list. (Placement corrected at breakdown: the foreman runs on a host as
     `fffactory host foreman …`, and `src/host/CLAUDE.md` forbids host code importing
     `application/`; the dispatcher and its ports already live in `src/host/`.) `Run` gains an optional `waiting` (the pending requests). Paseo status →
     `AgentState` becomes one shared function, so the busy and waiting rules match the local
     adapter. `ExecutionBackend` (worker-local) is unchanged.
   Rationale: the user confirmed: the port belongs to the foreman. Install/reload/restart have no
     remote meaning.
   Rejected alternatives:
     - a remote ExecutionBackend: half its methods would throw.

✓ Delivering targets and installing the service
   Chose: a `foreman` install step in `host apply`, as the collector's. The host projection gains
     an optional `foreman`, present only on the foreman's host, carrying the factory's hosts as
     targets: key, tailnet hostname (`<id>-<key>`), `paseo_password_secret` ARN and lanes; never
     a secret value. It stays out of `controlPlaneProjection`. The step writes
     `/etc/fffactory/foreman.json` and the unit, enables and restarts the service; absent, it
     removes both. Protocol version kept (an added field).
   Rationale: the user's call: the foreman is told which hosts the factory has. host apply runs on
     every release activation, so an upgrade restarts the service on the new binary; no activator
     word, no bootstrap change; a read-only view stays clear of dispatch's readiness gates.
   Rejected alternatives:
     - the dispatch projection via `dispatch reconcile`: gated by dispatch readiness (GitHub,
       adoption) and not run on a release change.
✓ The dispatch status tool
   Chose: the foreman's placement and dispatch settings (enabled, cron, provider, model) from its
     configuration, and per target per lane the configured slots against dispatched runs busy by
     today's rule; an unreadable target's lanes read unknown.
   Rationale: needs nothing new and previews phase 5's capacity; the last tick's summary comes
     with the tick in phase 6.
   Rejected alternatives:
     - also the Paseo schedule's state and last run: a second, local Paseo path phase 6 deletes.

✓ What apply verifies
   Chose: the install step requires the unit active and its health endpoint answering on the
     tailnet address. Apply's verification runs `fffactory host foreman inspect --json`
     (unprivileged, over SSH) on the foreman's host, reading every target through the same use
     case: each `readable` or `unknown` with a reason. A target EC2 reports running and the
     tailnet reports online that cannot be read fails verification, its Next naming the tailnet
     grant to :6767; a stopped or offline target is reported unknown and fails nothing.
   Rejected alternatives:
     - report only, never fail: a missing grant passes apply silently.

✓ What status shows
   Chose: a Foreman section (`Foreman: KEY · service STATE · reads N/M workers`, each unreadable
     target `unknown (REASON)`; `none placed` without one) and a `foreman` object in JSON, from
     the same `host foreman inspect` beside status's other SSH reads.
   Rejected alternatives:
     - placement and service state only: hides the likeliest failure, a missing grant.
