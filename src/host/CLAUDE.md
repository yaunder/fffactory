# src/host: the worker side of the host protocol

What `fffactory host <subcommand>` does on a worker, where the operator's fffactory runs it
over SSH as `fffactory-admin`, all but those run as `factory`: `host foreman tick`, which the
foreman's tick timer runs on the foreman's host, `host dispatch prepare`, which the foreman runs,
`host agents`, which a release's Python dispatcher before #142 runs, and `host collect --once`, which the log archive's timer runs (`docs/specs/host-protocol.md`).
Rules:

- Read the worker through a `WorkerSystem`, never fixed paths or `process`: its `root`
  (`/` on a worker) prefixes every path in `WORKER_PATHS`, so tests lay out a worker in a
  temporary directory (`tests/host/worker-scenarios.ts`).
- `inspect` is unprivileged and read-only, needs no factory.json, and never throws for what
  it cannot read: absence is an explicit state (`none`), anything else `broken`,
  `unreadable`, `unknown` or `null`.
- Documents are built as `domain/host-protocol.ts` types and printed with its serializer.
  A change to a document changes `tests/host/fixtures/` and the CLI-side parser together
  (`tests/host/protocol-contract.test.ts`), and follows the protocol's versioning rule.
- Run systems tools through the injected `ProcessRunner` with a fixed environment and a
  timeout, by absolute path where a worker has one. The one exception is the dispatcher
  (`dispatcher.ts`), which runs `gh`, `git` and the release's repository programs in the
  environment it was started with (`DispatchCaller`, that environment alone: no directory since
  the dispatch settings lost `cwd`), as the Python dispatcher did; its skip reasons carry a
  command's error, as that one's did. The foreman's `gh` (`ghPullRequests`) is found on its fixed
  environment's PATH (`GH_ENVIRONMENT`, `RUNTIME_PATH`), as the tick's is on its service's, so
  both run the same `gh`; its output never reaches an answer.
- `factory`'s PATH with its own tools first, as Paseo's agents have it, is
  `domain/readiness.ts`'s `RUNTIME_PATH` wherever a command or unit is given it (`AS_FACTORY`,
  the foreman's `gh` (`GH_ENVIRONMENT`),
  the dispatcher's, Paseo's adapters', the foreman's tick service), never a copy; the shell
  assets that cannot import it (`paseo.service`, `harness.sh`, `setup-host.sh`) are held equal to
  it by `tests/assets/steps/steps.test.ts`.
- `apply`, repository reconciliation, and `verify` run as root. `host apply` runs only
  through the activator, which gives it
  no arguments and the host projection on standard input. It holds the install lock
  (`install-lock.ts`, `flock` on `WORKER_PATHS.applyLock`, close-on-exec so no step inherits
  it) from before its first change to its end; held elsewhere, it refuses `busy`. Every
  refusal (`REFUSALS`) is decided before anything changes. After that it records the install
  before each change and after each step (`last-apply.json`, written atomically), makes the
  release active with one rename, runs `INSTALL_STEPS` in order in its own process and stops at
  the first failure, then verifies within `VERIFY_TIMEOUT_MS`. Anything that throws after the
  install is recorded fails it with a `failure` in fffactory's words, and the record is still
  printed. Never poll a marker file or wait for another process.
- `host repositories --apply` runs only through the activator's exact `repositories`
  operation and shares the install lock. It writes the manifest and completed result under
  `/var/lib/fffactory`, but runs Git and the shipped repository step as `factory` through
  `runuser` and `env -i`; neither the operator nor `factory` receives broader sudo.
- `host control-plane` runs only through the activator's fixed `activity`, `install`,
  `reload` and `restart` actions and shares that lock. `control-plane.ts` is the endpoint: it
  keeps the privilege rules (each action only as root), reads the host projection from standard
  input and checks it is this worker's, and reads the password the projection references by
  that reference as root (`secret-value.ts`), never judging it; everything else it asks of the
  execution backend from the one selection point and passes the answer on as it is: the agents
  within one budget (`ACTIVITY_BUDGET_MS`) under the CLI's wait, each maintenance action within
  `ACTION_BUDGET_MS`. It names no backend command. It takes the selection point as a parameter
  only so its tests can give a fake backend (`tests/support/fake-execution-backend.ts`).
- `host agents --json` is run by neither the operator's fffactory nor the activator: a
  release's Python dispatcher before #142 runs it as `factory` for its capacity check, until the
  upgraded release's dispatch reconcile replaces it (its TODO). It refuses root, asks the
  backend's `runs` within the activity's budget, read as agents (`workerAgents`, so no run's
  launched work reaches the document), prints the activity document, and exits 1
  when the agents are unknown, so that dispatcher fails safe.
- `dispatcher.ts` is the dispatcher (`docs/specs/dispatch.md` §The dispatcher), whose tick `host
  foreman tick` runs (below), as `factory` from the foreman's tick service, never through the
  activator, so a tick never waits on the install lock; it refuses root, as `host agents` does, in
  both the command and here (so nothing it creates in `factory`'s files becomes root's). It is
  the Python `factory-dispatch`, ported faithfully and extended across targets: keep its GitHub and Git commands, their arguments, environment and order, its skip reasons,
  summary and exit codes as they are unless the spec changes them. Its rules are
  `domain/dispatch-policy.ts`'s; it reads commands' output as the shared `ProcessRunner` decodes
  it, stripped (`toolText`), and tells a skippable refusal (`DispatchError`) from what fails the
  tick. It reads the foreman's configuration (`foreman-read.ts`'s `readForemanConfiguration`,
  missing, invalid or placing the foreman on another host a failure) for its factory ID, its
  repositories and its targets with their lanes, never the host's manifest or host configuration, and its
  launch settings from it too, the dispatch projection read only for being this host's and
  active, from any directory. It holds `DISPATCH_LOCK`, in `factory`'s own
  state directory, from before it reads the targets to its end, and, while Paseo's home is
  there, the Python dispatcher's lock the adapter names (`RETIRED_DISPATCH_LOCK`, its TODO), so a
  Python tick an upgrade overtook still excludes it. It reads every target's runs once through
  `DispatchTarget`, its own host's included (`readTargets`, each within its budget on the
  injected `Clock`), for each target's capacity and the duplicate check alike, an unknown one
  never a slot and never failing the tick; it runs each repository's adoption check on its own
  host and reads GitHub and the remote there (the `epic/N` branch by `git ls-remote` of the
  remote's URL), so a host placing nothing ticks too, and passes over a repository no target
  places. Its open pull request list asks gh for the fields a skip's blocker names
  (`PULL_REQUEST_FIELDS`), by the domain's command and reading (`openPullRequestList`,
  `readPullRequests`), which the foreman's run reads share, and each readiness answers a `Skip`,
  its reason with the blocker the domain gives it, which the summary's entry carries. Epics and
  standalone issues share one path (`workTick`, `epicTick` and `issueTick` beside it): the same
  readiness reads, never-twice rule, target choice and pickup comment, each kind with its own
  readiness (`READINESS`); a repository's issues are one `gh issue list`
  beside its epics', kept by `standaloneIssue`. A ready item's target is `targetChoice`'s; its
  candidates are asked in turn to `prepare` the configuration's repository record (a refusal or
  unknown tries the next, every one failing `SKIPS.unprepared`), and the run started with
  `startRun` on the first prepared, from the checkout and base it answered, in the work's own
  lane, with the invocation for its kind (`invocationFor`), its slot taken (`takeSlot`); a run
  not started is `SKIPS.notStarted`, its slot still taken and never tried elsewhere, since it may
  still start. A port
  that throws or rejects is answered in fffactory's words. It reaches the targets only through
  `DispatchTargets` (`targetOf` with each call's budget, a read's or a preparation's connection
  `TARGET_BUDGET_MS`, a launch `COMMAND_TIMEOUT_MS`, and the clock), on a host `hostTargets` and
  `systemClock`, which it takes as a parameter only so its tests can give fakes. Its summary is
  `targetsDispatchSummary`'s, per target per lane. It names no backend's command, flag, label or
  environment. `rootAdoption` is its adoption check, in process for the activator's `dispatch
  adoption`, as root, each check dropped to `factory`, over the same configuration's
  repositories, placed on any target (the configuration missing, invalid or another host's
  thrown, never a default), naming each that failed, one whose check could not start or ran out
  of time among them; never the host's manifest.
- `host foreman tick` (`runForemanTick`, `docs/specs/foreman.md` §The tick) runs the tick
  (`tickAcross`) as `factory` from the tick's service, never through the activator, refusing root
  in the command and here, where it records nothing. Its gates legitimately unmet (the
  configuration missing or another host's; the projection missing or not active for this host)
  and a held dispatch lock `skipped` (`NotToTick`), never failed; either document there but
  unreadable or invalid is a defect, `failed`, never skipped. Every tick, dispatched, skipped or
  failed, writes `domain/foreman-tick.ts`'s record into `LAST_TICK` (`readable-files.ts`),
  whole or not at all, 0644; a record it cannot write is said apart and never undoes the tick.
- `host dispatch prepare ALIAS --json` is the dispatcher's preparation of one placed checkout on
  request (`docs/specs/host-protocol.md` §dispatch prepare), run as `factory` by the foreman,
  never through the activator; it refuses root, in the command and here. `prepareCheckout` is the
  one definition, which the foreman's tick asks a target for through its port: the repository
  program's `--plan` then `--apply`, the clean primary clone, the fetch, HEAD at
  `origin/BRANCH`, in its caller's environment within `COMMAND_TIMEOUT_MS`. It reads only the host's own
  manifest, for the alias asked (an alias not placed refused, running nothing), and needs no
  dispatch projection or host configuration; it takes no lock, neither the install lock nor
  `DISPATCH_LOCK`, which the foreman's tick holds while it asks. It answers
  `domain/dispatch-preparation.ts`'s document; anything else fails it. With `--hold`, as the
  foreman runs it in a target's terminal, the command (`cli/commands/host.ts`) then waits on
  `CliContext.sleep` for `PREPARATION_HOLD_MS`, printing nothing, so the document stays on the
  terminal's screen until the foreman kills it; a failure never holds.
- The dispatcher's only GitHub write is the pickup comment (`docs/specs/dispatch.md` §The pickup
  comment), posted on the work's issue once `startRun` answered `started`, never before, its body
  on `gh`'s standard input (`RunOptions.stdin`), never an argument, naming the factory ID the
  foreman's configuration carries and the key of the target the run was launched on; a failed
  post is the started run's `warning`, never the tick's failure. It reads dispatch's login at most once a tick, when a work
  item first needs it (`Tick.login`), and each epic's or issue's comments first in its readiness,
  a marker by that login holding the work; a login or comments it cannot read fail the tick. The
  comment and the hold take any work (`LaunchedWork`), an epic or a standalone issue. It never
  edits or deletes a comment.
- The worker reaches its execution backend only through `ExecutionBackend` and its trigger only
  through `DispatchTrigger`, each chosen in one place, and the foreman another host's only through
  `DispatchTarget`; `paseo-backend.ts` and `paseo-remote.ts` are the only code here naming Paseo's
  behavior (the systemd trigger removes the legacy schedule through the
  `LegacySchedule` `paseo-backend.ts` gives it, never naming Paseo's CLI) (`tests/execution-backend-boundary.test.ts`;
  #93's quarantined names aside). A second backend or trigger is another adapter, never a branch
  in an endpoint.
- `execution-backend.ts` is the worker's one execution-backend interface, `ExecutionBackend`
  (`docs/specs/execution-backend.md`), not an `application/` port: `layout()` (`BackendLayout`:
  its workspace roots, each with its depth, and its private files, as data, running nothing;
  `host work inspect` searches the roots after the repository root, the `collector` step hides
  the files, and `domain/` takes both as input, naming no backend's path),
  `registerRepositories`, `runs()`, every run with whether dispatch launched it
  (`domain/run.ts`'s types; the endpoint reads runs as agents), and the maintenance group
  `install(projection, password)`, `reload`, `restart` (`done` for a backend with no daemon). Stop and connect stay
  off it until a caller needs them (the spec's TODO). It starts no run: every launch goes to a
  dispatch target through `DispatchTarget`. `executionBackend(system, budgetMs)` is the one place
  a backend is chosen, hardwired to Paseo until a second adapter exists (its TODO); every command
  the backend runs falls within that budget. Registration only adds: it never
  deletes, renames or archives what the backend holds, and never reloads or restarts it. Results
  are in fffactory's states and words.
- `paseo-backend.ts`, the Paseo adapter, is the only worker code naming Paseo's CLI, setup
  program, unit, bcrypt cost or paths (`tests/execution-backend-boundary.test.ts`); its layout is
  `~factory/.paseo/worktrees`, 3 levels down, and `~factory/.paseo/config.json`. It runs the
  Paseo CLI only as `factory` through the active release's `paseo-auth.sh` (`paseoCli`): from
  root by `runuser` and `env -i` with `FACTORY_ENV`, otherwise the wrapper itself with
  `FACTORY_ENV`; `RETIRED_DISPATCH_LOCK` names the Python
  dispatcher's lock in Paseo's home, which the dispatcher also takes until no worker runs a
  release from before #142. `paseoAgentState` is the one place Paseo's agent statuses are
  known: it translates a status and its count of pending permissions into
  `domain/control-plane.ts`'s `AgentState`, for this adapter and the remote one alike; `paseoRuns`
  inspects only the agents whose state those decide (`pendingDecides`), and answers `unknown` for
  anything it cannot read; no Paseo status, field or label reaches a
  result. A launch identity is Paseo labels (`factory-dispatch`, `factory-repository`, its
  number by its kind, `factory-epic` or `factory-issue`, `factory-lane`, `factory-dispatched-at`),
  named once (`LAUNCH_LABEL`, `WORK_ITEM_LABEL`, a launch's together `launchLabels`), which the
  remote adapter launches with; its runs mark as dispatched the list labelled
  `factory-dispatch=true`, never a row's labels (Paseo's list prints them only from 0.20).
  Registration is
  `project ls --json`, then `project create PATH --json` for each checkout not listed; a failed
  list fails every checkout, a failed create only its own. Install hashes the password (bcryptjs
  at Paseo's cost) and invokes only the active release's setup program, the reference and the
  hash on its standard input; the password reaches only the hash function. Reload is `daemon
  reload`; restart is the fixed Paseo systemd action.
- `dispatch-target.ts` is the foreman's port to one dispatch target over the tailnet,
  `DispatchTarget` (`docs/specs/execution-backend.md` §A remote target), a host-side seam
  beside `ExecutionBackend`, not on it: `runs()`, the target's runs with what each `needs_input`
  run waits on, or `unknown` with fffactory's reason, never an empty list; `startRun(request)`,
  a `RunRequest` (`domain/run.ts`) started on the target, `started` with its handle or
  `failed` with fffactory's reason; and `prepare(repository)`, the foreman configuration's
  repository record prepared by the target's own `host dispatch prepare`, its `prepared` or
  `refused`, or `unknown` with fffactory's reason (`TargetPreparation`); and the acts on a run,
  `sendPrompt(agentId, text)`, `stop(agentId)` and `answerPermission(agentId, requestId,
  answer)` (a `PermissionAnswer`: allow once, or deny with an optional message), each `done`, or
  `failed` (never asked, or refused) or `unknown` (asked, its answer not had) with fffactory's
  reason (`RunActOutcome`).
- `paseo-remote.ts`, its Paseo adapter (`paseoRemote(target, options)`), is the only code naming
  Paseo's client package: `@getpaseo/client`, pinned exactly to `PASEO_VERSION`
  (`tests/host/paseo-remote.test.ts` fails otherwise) and imported at a read's start, so a command
  that reads no target never loads it. It reaches the daemon on
  `infrastructure/paseo-control-plane.ts`'s `PASEO_PORT`, never its own copy, so the port the
  foreman reads is the one apply's grant names (`ControlPlane.tailnetPort`). Each read, within the budget it was made with, reads the
  target's password by its reference through the reader it is given, holds it only in memory for
  its one connection to `ws://<hostname>:6767/ws`, lists every agent's page, background ones
  included, then every workspace's page once, joining each agent to its workspace's branch, base
  and project by `domain/run.ts`'s `runWorkspace` (a workspace list failing or invalid makes the
  read unknown), and closes; the client never reconnects and logs nothing. It translates statuses
  only through `paseoAgentState` and reads a launch's labels by `paseo-backend.ts`'s names
  (`LAUNCH_LABEL`, `WORK_ITEM_LABEL`), never its own copy. Each launch, within the same budget and
  over one such connection, makes `paseo run`'s own two requests, never one of its own design: a
  `branch-off` worktree workspace from the checkout, its branch named (`branchName`, so 0.20.3
  never slugifies or renames it) off its base, then that workspace's agent with `PROVIDER/MODEL`,
  the mode, the labels of `paseo-backend.ts`'s one definition (`launchLabels`) and the invocation
  as its prompt; never `agents.create` with `worktree`, whose branch 0.20.3 renames. It answers the
  agent's ID only once it is an `AGENT_ID`. Each preparation, within `PREPARATION_BUDGET_MS` (15
  minutes) over one such connection, its connecting, the password's read included, also within
  the budget the adapter was made with, so a daemon never answering its hello is given up then,
  checks the alias and path before anything is read or asked,
  finds the checkout (`placedCheckout`) among the daemon's projects, never opening one it does
  not list (0.20.3 would register it), opens its workspace, and runs there a terminal of
  `PREPARATION_COLUMNS` columns with only `preparationCommand`'s executable and arguments; it
  reads the screen every `PREPARATION_POLL_MS` until its last non-empty line is the document for
  the alias asked, answers no result document once the terminal leaves the list without it, and
  kills the terminal in every case within its own bound. Its deadlines and polls are on the
  `Clock` and sleep it is given (`clock.ts`'s `systemClock` and a timer unless a test gives its
  own). Each act, within the adapter's budget over one such connection, checks the agent ID
  (`AGENT_ID`) and an answer's request ID (`isRequestId`) before anything is read or asked, since
  Paseo resolves a prefix or a title to an agent; a short token can still be a unique prefix or a
  hyphenated title, so the caller must match an exact listed agent ID before acting. It acts
  through the client's `DaemonClient`
  (`@getpaseo/client/internal/daemon-client`), as the Paseo CLI's `send`, `stop` and `permit` do:
  `sendAgentMessage` with `activeTurnBehavior: "queue"` alone, `cancelAgent`, which never closes,
  archives or deletes the agent, and `respondToPermissionAndWait` with a response built field by
  field, `{ behavior: "allow" }` or `{ behavior: "deny" }` with the message if any, never
  `updatedPermissions` or anything else an answer carries. A failure to connect or a timeout
  before asking is `failed`, and so is a request the client could not send; once asked, a
  timeout, the budget's or the client's own (`DAEMON_REQUEST_TIMEOUT`), or a connection lost once
  it was sent (a `DaemonConnectionError` with `outcome: "unknown"`) is `unknown`, told by the
  client error's name, code and outcome, never its message. Its reasons are fffactory's words,
  never the client's or the daemon's message, which can name the daemon's address, never the
  password, never a prompt's text or a denial's message, and never what a terminal showed but the
  document.
- `foreman-read.ts` is the foreman's reads of the factory (`docs/specs/foreman.md` §Reading the
  factory): `readForemanConfiguration` reads `/etc/fffactory/foreman.json` under the
  `WorkerSystem`'s root, missing, unreadable or invalid an error in fffactory's words, never a
  default; `readTargets` reads every target through `DispatchTarget` concurrently, each within its
  own budget on the injected `Clock` (`clock.ts`), never waiting past it, a port that throws or rejects unknown
  in its own words, never the error's; `ghPullRequests` lists one repository's open pull
  requests with `gh` (`domain/dispatch-policy.ts`'s `openPullRequestList` and
  `readPullRequests`, the dispatcher's own, never a copy) through the injected runner as the
  process's account, `factory`, in `GH_ENVIRONMENT` (its home and `RUNTIME_PATH`), never its
  output or error in an answer, and `listPullRequests` lists every repository concurrently, each
  within its own budget on the same clock, a slow or failing one unknown for that repository
  alone; `foremanReads` answers the four reads, each reading every target afresh, runs across
  workers, stuck agents and blocked work also every repository's open pull requests,
  concurrently, by `domain/foreman.ts`'s rules (`runPullRequest`, `blockedWork`), dispatch status
  and blocked work also the tick it is given, blocked work its last tick alone.
  `readTick` is the foreman's tick as read on its host (`docs/specs/foreman.md` §The last tick):
  `LAST_TICK` under the root, none without it, unreadable with the system's code or the
  reader's problem, and the tick's timer asked of `systemctl show` and `list-timers` with
  `inspect.ts`'s environment and deadline, read-only, each answer not had leaving it unknown; it
  never throws. It names no backend and takes the port for each
  target as a parameter, so its tests give fakes.
- `dispatch-target.ts` also holds `dispatchTarget(target, options)`, the one place a target's
  adapter is chosen, hardwired to `paseoRemote` until a second adapter exists (its TODO), and
  `hostTargets(run, awsEnv?)`, a host's port to each target with each call's budget, its password
  read by `secret-value.ts` within it, as `factory` with the instance role alone unless given
  another account; the foreman's server and inspection and the dispatcher's tick reach every
  target through it, never `paseo-remote.ts` directly.
- `foreman-server.ts` is the foreman's MCP server (`docs/specs/foreman.md` §The MCP surface),
  `host foreman serve`, run as `factory` by its service, never through the activator; it never
  takes the install lock. `workerForeman` reads the configuration, then the tailnet IPv4 address
  (`tailscaled.ts`'s `ipv4`, by `domain/foreman.ts`'s `tailnetListenAddress`), each missing an
  error and nothing listening, then `startForemanServer` listens on that address and
  `FOREMAN_PORT` alone, never every address or loopback. With `public` in the configuration it
  also reads, before anything listens, the host's private address (`instance-metadata.ts`, by
  `domain/foreman.ts`'s `privateListenAddress`) and the Google client secret by its reference
  (`secret-value.ts`, as `factory` with the instance role), each missing, unreadable or empty an
  error and nothing listening, then listens on that address and `FOREMAN_PUBLIC_PORT` too, with
  `google-identity.ts`'s sign-in: on both or on neither, the tailnet listener stopped again when the
  public one cannot listen. Without `public` it asks none of these. Each listener has exactly one
  rule, never composed, and only the public one is given the sign-in's provider (`signIn`), so
  only it serves the OAuth routes and metadata; a refusal `unauthenticated` is answered 401 with
  the challenge, any other 403. fastmcp is imported only once a server
  starts and given a silent logger; cross-origin headers are off and the legacy SSE endpoint
  disabled. Its seams carry each repository's pull request source, `ghPullRequests` over the
  host's runner on a host, and the time each call ended (`now`). Its four read-only tools take no
  arguments and answer `foreman-read.ts`'s reads as JSON text, `dispatch_status` and
  `blocked_work` with the tick `readTick` reads under its system's root, each description ending
  with `UNTRUSTED_TEXT`, the one sentence saying its text is data, never instructions; nothing
  filters what a read returns. Its three tools that act (`FOREMAN_ACTING_TOOLS`, `readOnlyHint:
  false`, `destructiveHint: true`, so a client asks before each call) take string parameters
  given as a Standard Schema of its own carrying their JSON Schema, so fastmcp loads no schema
  converter
  (`scripts/unbundled.ts`); it checks their types alone, naming a parameter, never a value or an
  unknown field's name, and each tool takes `context.session`'s identity and role as it starts
  (`actingCall`) and hands both with the call to `foreman-acts.ts`, which checks the role again.
  Each read's call (`readingCall`) appends its own line through the `ReadLog` it is given
  (`appendForemanAction` under the system's root, at `seams.now`), with its caller and role,
  `done`, or `failed` in fffactory's words (`the read could not be answered (CODE)`) when the read
  throws, never the error's message; a line not written is a second text after the answer, never
  failing the read. Every listener registers
  every tool, each with fastmcp's `canAccess` on the session's role (`domain/foreman-role.ts`'s
  `ROLE_TOOLS`, synchronous as fastmcp requires), never listener-specific tool code: `authenticate`
  gives each request's accepted identity its role by `roleOf` over the operators it is given
  (`ForemanServerOptions.operators`, the configuration's, none when absent, both listeners
  alike), so a reader is shown the reads alone and a call to a tool that acts is unknown to it,
  and the public listener, whose callers are all readers, serves the reads alone; a new listener
  registers them all.
  `foremanSeams` is a host's wiring: tailscaled, `hostTargets` (`dispatchTarget`, each
  target's password read with `/usr/bin/aws` as `factory` with `INSTANCE_ROLE_AWS_ENV`,
  `secret-value.ts`, never `AWS_ENV`, whose home is root's), `systemClock`, and for a public
  foreman port 6769, instance metadata, the client secret read the same way and `googleSignIn`;
  tests give their own seams. Given
  `ADMIN_INSTANCE_ROLE_AWS_ENV`, the same seams read as `fffactory-admin`, for the inspection.
- `foreman-inspect.ts` is `host foreman inspect` (`docs/specs/host-protocol.md` §foreman
  inspect), run unprivileged over SSH as `fffactory-admin` by apply's verification and `fffactory
  status`, never through the activator or as root: `workerForemanInspector` reports the service's state
  (`inspect.ts`'s `service`), every target through `foreman-read.ts`'s `readTargets`, each
  `readable` or `unknown` with its reason, `targets` null when the configuration is not read, and
  the tick (`readTick`) without the last tick's summary or reason, which can carry a command's
  output (`inspectedTick`). It reports; the CLI judges (`domain/foreman.ts`'s `foremanVerdict`),
  never by the tick.
- `foreman-acts.ts` is the foreman's tools that act as its host runs them (`docs/specs/foreman.md`
  §The tools that act): `foremanActs` takes each call with its caller (`Caller`: identity and role),
  refuses a role `ROLE_TOOLS` does not serve the tool (`READER_REFUSED`), then checks the call by
  `domain/foreman.ts`'s `admitAct`, both before anything is read, reads its one target afresh
  through `foreman-read.ts`'s `readTargets` and checks it by `actRefusal` (an agent matched by its
  exact listed ID, a request by its exact pending ID; a read answering without the target refused as
  unreadable), acts through the `DispatchTarget` port within the same budget (`foreman-read.ts`'s
  `within`: a port that throws or overruns `unknown` in its own words), and appends one action log
  line per call, refused ones included, with the caller's identity and role and any text as its
  digest alone; a line not written is said in the answer (`ActAnswer`'s `log`) and never undoes the
  act. Its reasons are the rules', the port's or its own, never the caller's text.
- `peer-identity.ts` is the foreman's authorization seam (`docs/specs/foreman.md`
  §Authorization): `Authorize`, asked for every request and given it whole
  (`AuthorizationRequest`: the peer's address and the headers). `tailnetAuthorization`, its rule
  over the `PeerIdentities` port, decides by the address alone, never a header, and accepts a
  user's device, handing on who it accepted as (`CallerIdentity`, `tailnet` and the device's
  user's login), and refuses a tagged node, an unresolved peer and a failing source, in
  fffactory's words, never an error's. The server refuses a browser page (an `Origin` header)
  before asking it, on either listener, and keeps the accepted identity with the session
  (`ForemanSession`, with the role the server gives it), every tool's `context.session`. Each
  listener's rule decides who is admitted, for every tool alike; the role decides which tools an
  admitted caller is served. A refusal is `unauthenticated` only when the request presents no
  identity at all, which the tailnet rule never answers. Replace a rule whole, never branch
  inside it, and never compose two (its TODO: once a public caller can be an operator, the
  tailnet listener, where operators alone act, may go); a replacement hands on its own identity
  kind.
- `google-identity.ts` is the public listener's rule, `googleWorkspaceAuthorization`, over the
  `GoogleSessions` port (the sign-ins the foreman holds): no sign-in `unauthenticated`; then the
  `hd` claim equal to the hosted domain, compared without case, none a personal account; then
  `email_verified` the boolean `true` and `email`, the login, handed on as a `google_workspace`
  identity; a failing source refused. Its
  reasons name no domain, claim or token. `googleSignIn` is its adapter, the only code naming
  fastmcp's `GoogleProvider`, imported only then: base URL `https://<domain_name>`, redirects
  `SIGN_IN_REDIRECTS` (loopback alone), PKCE by S256 alone, tokens and keys in memory (its TODO),
  client registrations in memory too, at most `MAX_CLIENT_REGISTRATIONS` (200) since start, the
  next refused with an OAuth error in fffactory's words: no fastmcp option reaches its cache, so
  `boundRegistrations` wraps the proxy's own `registerClient`, a slot taken before fastmcp's checks
  and given back when they refuse; and the client secret revealed to the provider alone. Its
  sessions are the provider's `authenticate`, given the request's headers.
  `tests/host/google-identity.test.ts` pins that fastmcp copies the ID token's claims into the
  session and that its `/oauth/register` route calls the proxy's `registerClient`; keep both when
  fastmcp moves.
- `instance-metadata.ts` is the host's private address as EC2's instance metadata reports it,
  beside `tailscaled.ts`: IMDSv2, a token then `local-ipv4`, each with `/usr/bin/curl` through the
  injected runner with a fixed environment, no proxy and `INSTANCE_METADATA_TIMEOUT_MS`, the token
  on curl's standard input, never an argument; neither the token nor curl's output reaches a
  reason. The foreman asks it as `factory`, its install step as root.
- `foreman-actions.ts` appends the foreman's action log (`docs/specs/foreman.md` §The action log):
  `domain/foreman-action.ts`'s line for each tool's call, reads and refused ones included, to
  `FOREMAN_ACTIONS` under the worker's root, in `factory`'s state directory (`FACTORY_STATE`,
  `runtime-account.ts`, the dispatch lock's too), the directory created 0700 and the file 0600, one
  append each, flushed, every append waiting its turn in one in-process queue. Before an append
  that would take a log already holding any past `ACTION_LOG_MAX_BYTES` (10 MiB) it rotates, by
  renames in the state directory alone, keeping `ACTION_LOG_KEPT` (four) rotated files, `.1` the
  newest, the oldest deleted (§Rotation); a rotation that fails appends nothing. A line it cannot
  write answers `the action log could not be written (CODE)`, and one written short `(short
  write)`, never thrown, for the tool's answer; it never undoes the call or fails a read. A write
  short, failing or not flushed is truncated back to the file's length before the append, so no
  line joins a partial one; a close that fails changes neither outcome. A time that is not a
  valid `Date`, or a text digest the reader would refuse, builds no line and answers the same way. A prompt or message reaches it only as
  `actionTextDigest`'s length and SHA-256, never as text. `openLog`, opening the file for one
  append, and `maxBytes`, the rotation's threshold, are test seams alone.
- `tailscaled.ts` is the host's tailscaled as the foreman asks it: `tailscale whois --json` for a
  peer (IPv4 addresses only, anything else unresolved without running anything) and `tailscale
  ip -4` for the host's address, `/usr/bin/tailscale` through the injected runner with a fixed
  environment and `TAILSCALED_TIMEOUT_MS`; its output never reaches a reason.
- `dispatch-trigger.ts` is the worker's `DispatchTrigger` (`docs/specs/dispatch-trigger.md`), a
  worker-side seam beside `ExecutionBackend`, not an `application/` port: `reconcile(projection)`
  to the projection the endpoint persisted first, and `inspect()` against it, each answering a
  `TriggerInspection` (`active`, `absent`, `drift` with the trigger's identity and what differs in
  fffactory's words, or `unknown` with fffactory's reason; only `active` and `absent` match).
  `dispatchTrigger(system, timeoutMs)` is the one place a trigger is chosen, hardwired to the
  foreman's tick timer, given `paseoLegacySchedule`, until a second adapter exists (its TODO).
- `systemd-trigger.ts`, the systemd trigger (`systemdTrigger`, `docs/specs/dispatch-trigger.md`
  §The foreman's tick timer), runs as root through the activator: every reconcile first removes
  the legacy schedule (through the `LegacySchedule` port it is given) and the legacy skill
  (`LEGACY_SKILL_PATHS`, the final link never followed, even to a directory elsewhere), then `/usr/bin/systemctl enable --now` the
  tick's timer for an active projection only once nothing legacy remains, or `disable --now` it
  for any other while its unit file is there, else `stop` it while systemd still reports it
  active, whatever the cleanup found; it answers the timer as
  `systemctl show` reports it. Inspection reads the persisted projection, then names each
  difference in order (`the legacy dispatch schedule remains`, `the legacy dispatch skill
  remains`, the timer's), each part it cannot read `unknown`. It never restarts the timer: the
  `foreman` step's `daemon-reload` moves a waiting timer to a changed interval. The legacy cleanup
  carries its TODO (the release after 0.1.0).
- `paseo-backend.ts` also holds `paseoLegacySchedule`, the legacy dispatch schedule as the
  systemd trigger asks it: `schedule ls --json` for every schedule named `factory-dispatch` or a
  name beginning with it, each deleted by an ID Paseo accepts (`schedule delete ID --json`), as
  `factory` through the auth wrapper within one budget, its failures in fffactory's words.
- `secret-value.ts` reads a delivered secret by its ARN with `/usr/bin/aws` as root, for the
  `credentials` step and the control-plane install (`AWS_ENV`), and as `factory` for the
  foreman's targets and a public foreman's Google client secret (`INSTANCE_ROLE_AWS_ENV`: `factory`'s home, no AWS configuration or
  credentials file, so only the instance role), or as `fffactory-admin` for its inspection
  (`ADMIN_INSTANCE_ROLE_AWS_ENV`, that account's home): a `SecretMaterial`, or why not in fffactory's
  words (the AWS error's name at most).
- `failures.ts` is how a failure is said in fffactory's words, shared rather than copied: a
  system error's code at most (`systemCode`, `errorCode`, else `unexpected error`), and how a
  command ended (`ended`), never its output.
- `host dispatch` runs only through the activator's fixed `adoption`, `reconcile` and
  `inspect` actions and shares that lock. Adoption is `dispatcher.ts`'s `rootAdoption`, its
  answer naming the repositories that failed (`failed_repositories`). It installs no asset: an
  active reconcile removes the Python dispatcher an earlier release left at
  `/usr/local/bin/factory-dispatch` (its TODO), and the trigger the legacy skill,
  persists canonical desired and observed state, and drops to `factory` for FFFlow and
  repository commands. It reaches the trigger only through `DispatchTrigger` from the one
  selection point, naming no trigger command or environment: on a reconcile it inspects the
  trigger only when the persisted projection is the one received, persists it, then reconciles
  unless that inspection matched; inspection checks the trigger before reporting active. It
  takes the selection point as a parameter only so its tests can give a fake trigger
  (`tests/support/fake-dispatch-trigger.ts`). A failure carries the trigger's reason (`dispatch
  trigger did not reconcile: REASON`, `dispatch trigger differs from its recorded state:
  REASON`).
  After the trigger, every reconcile registers the manifest's placed checkouts present on disk
  as directories, none reached through a link from the repository root down, as sync refuses
  them, through the backend `executionBackend` chooses, never Paseo directly, and records the
  result as
  `repository_registration`; it never changes the state, blockers or `changed`. No manifest is
  no checkouts; an unreadable or invalid one, or a registration that throws, records no
  registration, and the trigger's result is still persisted.
- `host work inspect` runs only through the activator's fixed `work inspect` operation and
  shares that lock. It lists directories as root but runs every Git command as `factory`
  (`runuser`, `env -i`) with `GIT_OPTIONAL_LOCKS=0`, no fsmonitor and no LFS filter, so it
  writes no index, lock, ref or LFS object and never fetches. Its document carries counts and
  printable paths and branch names only (`printablePath`, `printableBranch`), never a file's
  name or content. It searches the repository root, then the workspace roots of the backend's
  layout (`workRoots`), choosing the backend from the one selection point, which it takes as a
  parameter only so its tests can give a fake. It bounds itself (`WORK_BUDGET_MS`,
  `WORK_LIMITS`, each root's search depth) and
  says `complete: false` rather than guess: a search root reached through a symbolic link, a
  directory at the depth limit holding directories, or a bare repository, is incomplete, never
  no work. A path a repository lists as its worktree is that repository's only when the Git
  directory there is its own (`ownedBy`); another repository at a stale entry's path is
  inspected as itself, and the entry is `unreadable`. A populated submodule is a repository of
  its own, counted against `WORK_LIMITS.repositories`, and is its own only when Git there names
  its directory the top level and a common Git directory in the parent worktree's `modules/`
  (or its own `.git` directory); never `listing()` it, since Git names its Git directory as
  its first worktree. What Git cannot fully report reads `unreadable`, never clean: a `git
  status` that writes to standard error (it exits 0 past a directory it cannot open), an index
  entry assumed unchanged or skip-worktree with its file on disk, a submodule's directory with
  files but no repository, an unused submodule Git directory. Before any Git command it counts
  the log archive's backlog (`archive`, `docs/specs/host-protocol.md` §The archive's backlog):
  `not_collected` without `/etc/fffactory/collector.json`; otherwise the collector's checkpoint,
  read as root never through a link and only as a bounded regular file (none if not), against
  the collector's own discovery (`discoverSources` in `collect.ts`, never a copy of it), stat
  only, within `ARCHIVE_BUDGET_MS` (the checkpoint's read included) and `ARCHIVE_ENTRY_LIMIT`,
  `complete: false` past them, all out of `WORK_BUDGET_MS`, whose clock starts before it, so the
  whole inspection ends well inside the CLI's `INSPECT_WORK_TIMEOUT_MS`. It
  never touches the document's `complete`: a backlog never refuses a removal.
- `plugins.ts` implements the plugin install step and its read-only verifier. It reads
  `plugins.json` through `plugin-manifest.ts`, uses one command deadline for the whole
  operation, and runs tools through `runtime-account.ts` as `factory`. Only locked
  `host apply` invokes installation; there is no standalone plugin mutation command.
- `credentials.ts` implements the `credentials` install step
  (`docs/specs/credential-delivery.md`): it reads each delivered secret with `/usr/bin/aws` as
  root into a `SecretMaterial`, checks every one before any tool runs, and reveals material only
  onto a delivering command's standard input (`ProcessOptions.stdin`), never an argument, an
  environment or the log. Tools run as `factory` through `AS_FACTORY`, files in `factory`'s home
  are written as `factory`, and only `/etc/claude-code` is written by root. It composes Claude
  Code's managed settings from what fffactory needs (`claudeManagedSettingsJson`: the helper
  while Anthropic is delivered, `cleanupPeriodDays` while the projection carries `log_archive`),
  replacing whatever was there; needing neither, it removes them only while they are
  fffactory's own (`ownsManagedSettings`): anyone else's, or unreadable ones, stay. `verify.ts`
  checks the key file while they name the helper (`namesKeyHelper`). Its log holds its own lines
  only, never a tool's output, and a failure names the account (or the log archive) and the AWS
  error name, exit status or deadline.
- `collector-step.ts` implements the `collector` install step, after `credentials` in `INSTALL_STEPS`
  (`docs/specs/host-protocol.md` §The collector step), the only other code on the worker that
  reads `log_archive`: with it, `/etc/fffactory/collector.json` and the service and timer
  `domain/collector-installation.ts` defines, the service hiding the backend's private files,
  which `apply.ts` takes from the layout of the backend the one selection point chooses and
  passes in, written by root (`readable-files.ts`, shared with `credentials.ts` and the
  foreman's tick record, which `factory` writes), then `/usr/bin/systemctl daemon-reload` and `enable --now` of the timer;
  without it, the timer disabled and a run stopped (each only while its unit file is there), the
  files removed and systemd reloaded, the state directory kept, and nothing at all where none of
  them is. It never starts, inspects or waits for a collection: the collector's health is never
  the install's, so neither `verify.ts`, `WORKER_SERVICES` nor a dispatch gate names it. Its log
  holds systemctl's output and its own lines, never a configuration value. Change the unit's
  directives and the spec's unit text together.
- `foreman-step.ts` implements the `foreman` install step, last in `INSTALL_STEPS`
  (`docs/specs/host-protocol.md` §The foreman step), the only code on the host that reads the
  projection's `foreman`: with it, `/etc/fffactory/foreman.json` (`foremanConfigurationOf`, only
  as the foreman's own parser reads it back, else the step fails changing nothing) and the unit
  `domain/foreman-installation.ts` defines, then `daemon-reload`, `enable` and `restart` on every
  run, so a new release serves; it succeeds only once `curl` (`foremanHealthCommand`, retrying
  within `FOREMAN_HEALTH_DEADLINE_MS` and the step's budget) gets `ok` from `/health` on the
  tailnet address `tailscaled.ts` reports, and a public foreman's also on the private address
  `instance-metadata.ts` reports, on `FOREMAN_PUBLIC_PORT`, and the unit is active. With the dispatch interval it
  also writes the tick's service and timer (`foremanTickUnitsOf`) before the reload, and never
  enables, starts or names the timer to systemd (`dispatch reconcile` owns it); without one, those
  there are removed, the timer disabled first. Without the foreman, the tick's timer then the
  service disabled and stopped while their units are there, every file removed, nothing where
  none is.
  The server's health is the install's, unlike the collector's; it is still not `verify.ts`'s or
  `WORKER_SERVICES`'. Its log holds systemctl's output and its own lines, never a configuration
  value, an address or instance metadata's token. Change the unit's directives and the spec's unit text together.
- `unit-step.ts` is what the `collector` and `foreman` steps share, never copied: `systemctl`
  within the step's budget and each command's deadline, root's files written, removed and looked
  at, and each failure a `Refused` in fffactory's words.
- `collect.ts` is one collection run (`docs/specs/collector.md` §Run), run as `factory`, not
  through the activator: it takes `collect.lock` in its own state directory (`COLLECTOR_STATE`,
  the unit's `StateDirectory`, `domain/collector-installation.ts`) and ends `busy` when another
  holds it; it never names `WORKER_PATHS.applyLock`, so it never blocks or waits on an install.
  It decides by `domain/collector.ts` alone and writes only through an injected `ArchiveWriter`
  (`domain/archive-format.ts`): `incarnation.json` when it is given one, blobs, then the journal
  record, then the checkpoint (atomically), whose entries take a capture only once its record is
  stored. It finds sources by `lstat`, opens them `O_NOFOLLOW` and reads one only while it is
  still the device and inode found and `/proc/self/fd` (`CollectSystem.openFiles`) shows it open
  at its own path under the Claude root's real path (its parent resolved, its own name kept);
  found open elsewhere or unverifiable, it fails the run (`SourcePathMismatch`,
  `OpenPathUnverified`) and leaves the source, never silently. An append's tail is kept only
  while its prefix, hashed again after the tail's read on the same open file, is still the one
  captured, so a rewrite is never spliced (§Capture). Its discovery is bounded by
  `COLLECTION_BUDGET.entries` and a quarter of its time: the checkpoint's recent sources first,
  by path, within half of each, then the walk resumed from `discovery_after`, never fewer than
  `WALK_MINIMUM` entries so a slow recheck never stalls it, never the whole tree at once
  (§Budgets); `discoverSources`, the backlog's, always walks from the beginning. It never changes
  a source. Its time budget bounds the decisions' hashing too, newest first, with half the
  budget, so a run always reaches its checkpoint (§Budgets). File-system failures are reported by
  their error code, a vanished source is none, and an error without a code is thrown. Tests run
  it over a worker in a temporary directory and `tests/support/memory-archive.ts`.
- `host collect --once` (`collection.ts`, `docs/specs/collector.md` §Credentials and
  publishing) is the other subcommand run as `factory`, by the log archive's timer, never
  through the activator; it refuses root. Without `/etc/fffactory/collector.json` it does
  nothing and asks nothing. It opens the archive through `s3-archive-writer.ts`, the one place
  in `host/` that calls AWS through the SDK (the written exception in `src/CLAUDE.md`):
  instance-metadata credentials only (IMDSv2), its prefix and bucket owner from
  `sts:GetCallerIdentity`, every put create-once (`If-None-Match: *`, `ExpectedBucketOwner`),
  every call within `ARCHIVE_CALL_DEADLINE_MS`, failures by error name or code only. Then
  `collectOnce` (which creates `incarnation.json` first under its lock) and the heartbeat. Its
  failures go only to the heartbeat and its own lines on standard output and error (the
  journal). `localCollectionSystem` is the only production `CollectionSystem`: it alone sets
  `openFiles` to `OPEN_FILES` (`/proc/self/fd`), and `cli/main.ts` wires
  `workerCollection(localCollectionSystem(RELEASE))`, which `tests/host/collection.test.ts`
  checks; a null `openFiles` is for tests where there is no `/proc`.
- A step's output goes only to its log under `WORKER_PATHS.logs`, written by the step itself as
  it runs (`ProcessOptions.output`), never collected and written afterwards; a verifier's tool
  output goes nowhere. Documents carry fffactory's own words and states, never a tool's output.
- Documents carry states, never instructions: the CLI names every next action itself, so a
  worker's document never puts text in front of the operator as something to run.
- Verifiers run the runtime account's commands through `AS_FACTORY` (`runuser`, then
  `env -i`) from `FACTORY_HOME`, never with root's environment or working directory. They
  change nothing.
- Nothing here names or uses SSM; `tests/assets/steps/steps.test.ts` scans this directory.
