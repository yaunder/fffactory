# tests/host: the worker side of the host protocol

Tests of `src/host/` (`docs/specs/host-protocol.md`) against worker filesystems laid out in
temporary directories by `worker-scenarios.ts`, never the real `/`.

- `fixtures/` (inspect, apply, verify, work and activity documents) is the protocol's shared
  contract.
  `protocol-contract.test.ts` runs every fixture through both sides: the worker side must
  produce it byte for byte; the CLI side must parse it and serialize it back unchanged.
  `work-before-archive.json`, a work inspection without `archive`, is read by the CLI side
  only: the worker side no longer produces it.
  `dispatch-not-requested.json`, the projection that stops dispatch, goes the other way: the
  CLI side builds it byte for byte, the worker side parses it unchanged, and `dispatch.test.ts`
  stops dispatch for it. `dispatch-active.json`, the foreman's host's requested, active
  projection, goes the same way. Every fixture speaks host protocol version 2.
  `projection-log-archive.json`, a host projection carrying the log archive, goes the same way:
  the CLI side projects it byte for byte, the worker side parses it unchanged, and `host
  inspect` reports its control-plane part's digest apart. `projection-foreman.json`, the
  foreman's host's projection with its dispatch settings (declared out of factory.json's order,
  projected in it), the repositories placed (one placed nowhere left out) and its targets, each
  with the keys it places, goes the same way, and so does `projection-public-foreman.json`, the
  same projection with a public foreman's settings, its certificate never told.
  `foreman-inspection.json` and `foreman-unconfigured.json`, `host foreman inspect`'s answers
  (one target readable and one unknown, a dispatched tick and its timer enabled; the
  configuration missing, no tick yet and the timer as the foreman step leaves it), are produced
  by the worker side over fake targets, a written `last-tick.json` and the scripted `systemctl`,
  and read back by the CLI side over the transport. `foreman-before-tick.json`, a document
  without `tick`, is read by the CLI side only.
  `dispatch-registered.json` is a reconcile's inspection with its repository registration:
  `dispatch reconcile` produces it from a scripted timer and Paseo, and the CLI reads it,
  also through the `WorkflowQueue`; `dispatch-before-registration.json`, a document
  without it, is read by the CLI side only. Every release before version 2 speaks version 1,
  which the CLI refuses first, so these three stand for no worker that answers today
  (`TODO(re-evaluate when the release after 0.1.0 ships)` at `HOST_PROTOCOL_VERSION`).
  `activity-agents.json` is also what `host agents` prints, and the dispatcher's test
  (`dispatcher.test.ts`) gives its agents as a target's runs for the capacity check.
  Change a document, its fixture and the CLI-side parser together.
- Biome leaves `**/fixtures/**/*.json` alone: the fixtures are `JSON.stringify`'s output.
- `paseo-remote.test.ts` runs the remote Paseo adapter through the pinned `@getpaseo/client`
  against `support/fake-paseo-daemon.ts`, a loopback stand-in for a 0.20.3 daemon on a free port
  (its password check at the upgrade and in the hello, `server_info` with the creation lifecycle,
  workspace multiplicity and a non-agent prompt's queue, paged agent lists, paged workspace lists of the descriptors it holds
  (`workspaceDescriptor`, recorded in `workspaceRequests`, malformed, refused or never answered by
  `workspaceList`), a launch's workspace and agent creation, recording each request as received
  and holding the workspace and agent it creates, and misbehaviors: silent, hanging, malformed,
  refusing, a creation refused or never answered, an agent ID that is no agent ID), never a real daemon or
  port 6767. For a preparation it keeps 0.20.3's terminals as the research found them: the
  registered projects (`projects`), a checkout's workspace opened (registering a directory it
  was never told of), one terminal per creation running a scripted command (`TerminalCommand`:
  what it has printed by each capture, and the capture by which it exits, or never), captured as
  rows cut at its columns with blank rows padding the screen, gone from the list with its screen
  once its command exits, its capture then empty, killed with success even when gone, recording
  every request (`preparations`) and terminal (`terminals`, each `answered` and `killed`), and
  misbehaviors: projects, workspace, terminal or capture refused, a creation, capture or kill
  never answered. Preparation tests run on a fake clock the test expires and a poll that returns
  at once. For an act it holds its own copy of each agent: a prompt accepted for an agent it
  holds and queued behind a running turn, a stop that leaves the agent idle and listed, and an
  answer that resolves the pending request it names (`agent_permission_resolved`) or fails as an
  `rpc_error` under that request's ID, recording each act (`actions`) and the type of every
  session request (`received`), and misbehaviors (`acting`): every act refused, never
  answered, or its connection closed once the act is recorded (`drops`); and a daemon from
  before 0.18.2, announcing no queue for a prompt from no agent (`queuesNonAgentPrompts: false`).
  The client's own errors for a request it could not send or that passed its deadline are given
  by spying on `DaemonClient`'s act methods. Its proof that a launch is `paseo run`'s replays fixed `paseo run` arguments for the
  same launch (`PASEO_RUN`, the Python dispatcher's launch) as 0.20.3's `run` command makes its
  requests, through the pinned client's
  `DaemonClient` (`@getpaseo/client/internal/daemon-client`), against the same fake, and compares
  what the daemon received. It also compiles `support/paseo-remote-main.ts` with `Bun.build`, as
  `scripts/build.ts` compiles, and reads the fake daemon from that executable, and stops an
  agent's turn on it, the password on its standard input.
- The foreman's reads and inspection take their fake `DispatchTarget`s from
  `support/fake-dispatch-target.ts` (`readTarget`): runs as a test answers them, and a launch, a
  preparation and every act that throw, since no read starts a run, prepares a checkout or acts
  on a run. Its tools that act take `actingTarget`: runs as a test answers them, each act recorded
  (`acts`) and answered `done` unless the test says otherwise, and a launch and a preparation that
  throw. The dispatcher's
  tick takes its from the same file (`fakeTargets`): each answering by its key as the test says,
  every call recorded in order with its target and the budget its port was made with, and every
  act throwing, since the tick acts on no run.
- `foreman-read.test.ts` runs the foreman's reads over fake `DispatchTarget`s (one answering,
  one never answering, one rejecting with an address and a password in its message, one
  unknown, one empty) on a fake clock whose deadlines a test expires, and on the system's with a
  short budget, and each repository's open pull requests from a fake source by key (`fakePulls`)
  and, for `ghPullRequests`, a scripted runner answering as gh (exiting, failing, timing out,
  not found, throwing, invalid JSON, with an address and a password in what it says); its
  configuration and last tick under a temporary worker root, the tick's timer
  from `worker-scenarios.ts`'s `systemctl`, whose `ScriptedTimer` answers `show` and
  `list-timers` (`DORMANT_TIMER`, written and never enabled, unless a test gives another).
- `foreman-inspect.test.ts` runs `host foreman inspect` over fake `DispatchTarget`s (one
  answering, one unknown, one throwing with an address and a password in its message) and a
  scripted `systemctl`, the tick's timer among its answers, its configuration and last tick
  under a temporary worker root, and the production seams as `fffactory-admin` over a scripted
  runner.
- `foreman-server.test.ts` runs the foreman's MCP server on loopback and a free port, never a
  tailnet address or 6768, against fake reads, fake acts recording each call with its caller
  (identity and role), a fake action log for the reads keeping each line (`fakeLog`), and a fake
  identity source, through `@modelcontextprotocol/sdk`'s client (a dev dependency
  pinned to the version fastmcp resolves) and raw `fetch` for refusals and health. It runs `host
  foreman serve`'s composition over fake seams (each repository's pull requests from a fake
  source, a fixed time for each call, and for the tools that act `support/fake-dispatch-target.ts`'s
  `actingTarget`, its runs as the test gives them and each act recorded and answered as the test
  says) and a temporary worker root, whose action log it reads back by `parseForemanAction`, the
  production seams over a scripted runner (gh's among its commands), and compiles
  `support/foreman-server-main.ts` with `Bun.build` and `scripts/unbundled.ts`'s externals, as
  `scripts/build.ts` compiles, listing and calling an acting tool there. A public listener runs
  on 127.0.0.2 with the real `GoogleProvider` and a placeholder client secret; an account signs in
  over its own OAuth routes with Google's token endpoint answered by `support/google-sign-in.ts`
  (`googleAnswering`, which passes every other request to the real `fetch`), so nothing reaches
  Google, then reads there, a reader whatever its email. Roles are exercised through the client
  (a reader's tool list, its call to a tool that acts unknown to it, an operator's seven tools,
  a caller becoming a reader mid-session), and `actingCall` handing the acts a reader's session,
  which fastmcp never reaches; a read that throws through `readingCall` directly. Each read's line
  is read back from the composed foreman's root (`composed`, the tools that act's too).
  `foreman-acts.test.ts` runs the acts over an `actingTarget` on a fake clock whose deadlines a
  test expires, logging under a temporary worker root, a reader's call refused there; one injects
  a fresh read (`readTargets`) answering without the call's target.
  `peer-identity.test.ts` runs the authorization seam over a fake identity source and requests
  built in the test; `google-identity.test.ts` the Google rule over a fake sign-in source, and the
  `GoogleProvider` adapter through a whole sign-in by its proxy's own methods, which pins
  fastmcp's ID-token claim passthrough, and its registrations' bound, fastmcp's own
  `/oauth/register` route served by a bare `FastMCP` on loopback and a free port, which pins that
  the route reaches the bounded method; `foreman-actions.test.ts` appends the action log under a
  temporary worker root, a failure made by a directory, a file or a looping link where the log,
  its directory or its oldest rotated file would be, or through `openLog` by a short write, a
  write failing part way or a flush failing, each truncated back, and a truncation or a close
  failing; it rotates past a small threshold given (`maxBytes`), and appends concurrently through an `openLog` writing each line in two halves, so
  only the queue keeps them whole; `tailscaled.test.ts` the tailscaled adapter,
  and `instance-metadata.test.ts` the instance metadata adapter, over a scripted runner, never the
  host's `tailscale` or `curl` or a metadata service.
- `apply.test.ts` runs `host apply` over fake steps: real bash scripts written into the
  temporary release and run by the real process runner, or a scripted runner. It holds the
  real install lock (`install-lock.test.ts`) under the temporary root's `/run`.
- `work.test.ts` runs `host work inspect` over real Git repositories that `work-scenarios.ts`
  lays out in a temporary worker root, with a remote outside it; its runner checks each command
  drops to `factory`, then runs the rest as the test's user. It searches the workspace roots of
  a fake backend (`support/fake-execution-backend.ts`), whose layout is Paseo's unless a test
  gives another, so its paths are a Paseo worker's. `protocol-contract.test.ts` builds
  `fixtures/work-unresolved.json` from the same real Git and `work-archive-backlog.json` from
  `work-scenarios.ts`'s `archivingWorker`. `work-archive.test.ts` runs its archive section over a
  Claude root, the collector's configuration and a checkpoint laid out there
  (`configureCollector`, `saveCheckpoint`, `captured`), each write a later modification time.
  Both inspect over the real selection, Paseo's, so a fixture and a backlog are a Paseo worker's
  as the backend itself lays it out.
- `plugins.test.ts` exercises native plugin installation and verification with local
  metadata and a scripted process runner, including unversioned marketplace entries,
  exact commit/version/content checks, drift repair and undeclared plugin removal.
- `credentials.test.ts` runs the `credentials` step over a scripted runner, Secrets Manager
  answered by ARN: it asserts each command, deadline and standard input, and searches every
  argument, environment value and log line for the material it used.
- `control-plane.test.ts` runs the control-plane endpoint and `host agents` over a fake
  `ExecutionBackend` (`support/fake-execution-backend.ts`, which records every call and every
  budget its selection was given, and answers Paseo's layout, `PASEO_LAYOUT`, unless given
  another) and, for install, Secrets Manager
  answering the Paseo password: privilege, the projection, the password read and handed on, the budgets, and
  the backend's answers passed on, its runs read as agents. It runs no backend command.
- `dispatch.test.ts` runs the dispatch endpoint over a fake `DispatchTrigger`
  (`support/fake-dispatch-trigger.ts`, which keeps one trigger as a reconciler would over the
  persisted projection, records every call and timeout, and answers as a test sets), and a
  scripted runner answering Paseo's registration commands (after the auth wrapper), with a
  repository manifest and checkouts laid out under the temporary root (`placeRepositories`). It
  runs no trigger command.
- `dispatcher.test.ts` runs the dispatcher (`host foreman tick`, `runForemanTick`) in process, as
  the Python dispatcher's tests ran it, one case for each of theirs and those the targets add: the
  foreman's host laid out in the temporary root, factory `test`'s host `host` (`test-host`), with
  the foreman's configuration (`writeForeman`: its repositories, `product` unless given, and its
  targets, `host` placing `product` with one slot each unless given, another `other`), a real bare
  Git remote that `GIT_CONFIG_GLOBAL`'s `insteadOf` puts in GitHub's place (for `acme/tools` too),
  the release's real FFFlow adoption check and repository program (the latter behind a wrapper
  recording each mode), a stand-in `gh` on the caller's `PATH` answering by `MOCK_READINESS`
  (`no-epics` lists no epic, `two-epics` and `three-epics` more beside epic 101; epics are
  `acme/product`'s alone), listing and viewing the test's standalone issues (`issues`, by
  repository, label and state as GitHub filters) and its open pull requests (`prs`) when given,
  else `pr` mode's one, each with the fields a skip's blocker names (head branch, URL, author,
  draft), keeping each issue's comments (a posted one, its body read from standard input, added as
  dispatch's login's, `factory-bot`, or refused while `commentFails` is there), and fake dispatch
  targets (`targets`, over `support/fake-dispatch-target.ts`'s `fakeTargets`): each target's runs
  read afresh from the test's world (`agents-KEY.json`, each dispatched run with the work it was
  launched for and its lane, or none for one launched before lanes), its preparation the worker's
  own `host dispatch prepare` (`prepareDispatch`) over the same root by the target's hostname, so
  every target shares the one checkout and manifest (placing `product` on both hosts unless a case
  names fewer), a failure read as no result document as a terminal would lose it, and its launch
  recording the request and taking its lane's slot, its runs `agent-1`, `agent-2` and on across
  targets; each overridable per target (`runs`, `prepare`, `startRun`) and on a clock a case
  expires. Stand-ins are Bun scripts behind a shell wrapper with their paths written in. It holds
  the real dispatch lock (`flockExclusive`), and the Python dispatcher's under the temporary
  root's Paseo home where a case needs it. It runs `host dispatch prepare` (`prepareDispatch`)
  over the same worker, from the temporary root rather than the dispatch directory: each refusal
  from a checkout arranged for it (one case's repository program wrapped to push to the remote
  after `--apply`), and the same refusal as the tick's target answers for the same checkout.
  `dispatch.test.ts` covers the activator's adoption over a scripted runner. The foreman's
  tick (`runForemanTick`) runs over the same world, its record read back
  from the temporary root's `LAST_TICK` by its own reader.
- `systemd-trigger.test.ts` runs the systemd trigger over a scripted `/usr/bin/systemctl` whose
  `enable --now`, `disable --now` and `stop` change the timer it reports, a fake `LegacySchedule`
  (present or not, its answers given), the legacy skill (or links in its place to directories
  elsewhere, which must survive) and the tick's units laid out under the temporary root: the
  cutover's order recorded with systemctl's commands, and the selection point over Paseo's auth
  wrapper. `dispatch.test.ts` also runs the endpoint over the production selection
  (`cutoverWorker`: Paseo's schedules and projects and systemd's timer, every command recorded),
  so a reconcile, teardown's stop and an inspection's drift go end to end through the trigger.
- `paseo-backend.test.ts` runs the Paseo adapter over a scripted runner: Paseo's own arguments
  after the auth wrapper, however it was run (from root by `runuser`, or as `factory`), answered
  as Paseo 0.20.3 prints them (`project ls` and `project create`, the agent lists, the
  dispatched one labelled, and each agent's inspection, and the legacy schedule's `schedule ls`
  and `schedule delete`), and setup and `systemctl`.
  It asserts each command, environment (`factory`'s clean one, or root's), budget and setup
  input; checks the hash
  setup is sent with `bcryptjs`'s `compareSync`; and searches every argument, environment value,
  setup input and result for the password.
- `verify.test.ts` answers every command with a scripted runner; `inspect.test.ts` covers the
  unprivileged read-only inspection.
- `collect.test.ts` runs the collection run (`docs/specs/collector.md` §Run) over a Claude root
  laid out in a temporary worker root, every write a later modification time, writing to
  `support/memory-archive.ts` (create-once keys, a failure or a crash before or after any put,
  and a hook before each put that changes the worker mid-run). It reassembles the archive by the
  reader's rules with `support/archive-reassembly.ts`, checks every reassembled state is a prefix
  of content the file held and the last equals it, and that the checkpoint names only stored
  data, also over a seeded random sequence of appends, rewrites and crashes.
  `collect.test.ts` gives the run no `incarnation.json` unless a test does, so put indices
  count only the run's own objects.
- `collector-step.test.ts` runs the `collector` install step over a scripted `systemctl` that
  writes to the step's log as the real one does, given Paseo's private files (`PASEO_LAYOUT`)
  unless a test gives a backend's own. It also spawns `support/aws-endpoint-probe-main.ts` under
  the service's environment, assembled from the unit text by systemd's rules (the manager's
  variables, then `Environment=`, then `UnsetEnvironment=`), with a `~/.aws` and inherited
  settings pointing at closed local ports, and without that environment as the baseline. The
  probe resolves where instance metadata, STS and S3 would be asked and stops each request once
  built, sending nothing; it is not `fffactory`, so it gets that environment rather than
  `isolatedAwsEnvironment`, whose settings it exists to test.
- `foreman-step.test.ts` runs the `foreman` install step over a scripted `systemctl` that writes
  to the step's log as the real one does, `tailscale` reporting a tailnet address and `curl`
  answering instance metadata and every health endpoint, never the host's; the tick's units are checked as written and
  never named to `systemctl` on install. Only the health check's own `curl` command
  (`foremanHealthCommand`) runs for real, through `bunProcessRunner`, against a loopback
  `Bun.serve` stand-in (failing, then `ok`) and against a closed port.
- `s3-archive-writer.test.ts` and `collection.test.ts` run the S3 archive writer and `host
  collect --once` on the real AWS SDK against `support/loopback-imds.ts`, `support/stub-sts.ts`
  and `support/stub-s3.ts` (with `requireIfNoneMatch`), the metadata endpoint set only around
  the open (`withMetadataEndpoint`); nothing reaches AWS. A network failure is a real refused
  connection to `CLOSED_ENDPOINT`.
