# Control plane

Each worker runs its [execution backend](execution-backend.md), Paseo, as the
`factory` account; this spec keeps it installed and healthy. `fffactory plan`
derives the Paseo changes for every worker from factory.json, the release
identity and the worker's inspection. `fffactory apply` installs those
release-owned assets and performs the classified lifecycle action through the
worker protocol. It never uses v1 marker files, deployed input directories,
global wrapper paths, SSM or an operator-selected privileged command.

Paseo agents may run for days, and restarting the daemon ends their turns,
provider processes, terminals and background commands. Apply therefore checks
activity before it activates a worker release whenever the approved plan has a
maintenance change. Design:
[fffactory-v2.md §Paseo and long-running agents](../designs/fffactory-v2.md#paseo-and-long-running-agents).

## Planned state

The plan records, per worker, the inspection observation and every Paseo change
it will make. A worker with no active release, or whose active release differs
from the requested version or asset digest, needs `paseo-package` and
`service-definition`. A host-projection digest mismatch needs the factory-owned
Paseo settings (`listen-address` and `password`: every host of a plannable
factory.json declares its Paseo password reference,
[§The daemon password](#the-daemon-password)). The digest planned against is that of the control-plane
part of the projection the workers stage sends: all of it but its
`credentials`, `log_archive` and `foreman` ([host protocol §The host projection](host-protocol.md#the-host-projection)).
It is compared with the worker's `configuration.control_plane_sha256`, or, on a
worker that reports none (one from before credential references, or one whose
file carries none of credentials, the log archive or the foreman's targets), the whole file's
`sha256`. So a successful apply leaves no mismatch to plan again, and adding,
changing or removing a credential reference plans no Paseo change, on an
upgraded worker or on one still on an earlier release; nor does turning the
[log archive](instance-configuration.md#log-archive) on or off, nor adding or
removing a host, which changes the foreman's targets
([foreman §What the foreman is told](foreman.md#what-the-foreman-is-told)). An up-to-date worker is shown as `Paseo is unchanged`. Tested in
`tests/application/plan-control-plane.test.ts` and, across a real apply, the
credential and log archive cases of `tests/application/apply-factory-pipeline.test.ts`
([#68](https://github.com/yaunder/fffactory/issues/68)).

`listen-address` stands for every factory-owned daemon setting the release
merges into `config.json` ([§Release-owned installation](#release-owned-installation)):
the listen address, the disabled relay, the accepted hostnames
(`daemon.hostnames`) and the speech switches. They have no change of their own.
Plan never reads `config.json`, so a change to how a release merges them reaches an existing
worker only through that new release: its version and asset digest plan
`paseo-package` and `service-definition`, and its version, part of the
projection, plans `listen-address`. All three are maintenance, so the
[pre-activation deferral](#pre-activation-deferral) applies unchanged.

`password` stands for the daemon's password hash, which the install writes from
the host's Paseo password ([§The daemon password](#the-daemon-password)). A
release that changes how the daemon authenticates, as the hash-only daemon of
[#71](https://github.com/yaunder/fffactory/issues/71) did, reaches an existing
worker the same way: its new release plans `paseo-package`,
`service-definition`, `listen-address` and `password`, and the restart that
follows the install starts the daemon on the hash, deferred while agents may be
busy.

The observation and changes are part of saved `plan.json`. Apply re-inspects
existing workers under the factory lock before worker activation; a changed
observation makes the approved plan stale. A secret field in the projection is
only a validated Secrets Manager ARN. Raw secret material is never in the
projection, saved plan, arguments or output.

## Change classification

The table is closed in `src/domain/change-classification.ts`:

| Change | Class |
| --- | --- |
| `repository`, `configuration` | live |
| `paseo-configuration` | reload-safe |
| `paseo-package`, `service-definition`, `listen-address`, `password`, `reboot` | maintenance |

A live change does not touch the daemon. A reload-safe change calls Paseo's
reload and never restarts it. A maintenance change requires restart.

## Pre-activation deferral

For an existing worker whose approved plan has maintenance, apply asks the
current active release for the worker's agents **before** uploading or
activating the requested worker release, and judges them by the
[busy rule](#the-busy-rule). Idle permits the rollout: a worker whose only
agents are `finished`, `failed` or `stopped` gets its maintenance, and the
restart that follows ends no turn. Busy or unknown activity defers that worker:
there is no upload, activation, Paseo install or restart, and the worker
remains on its complete current release. Unknown fails safe exactly like busy.

A worker on a release from before [host protocol version 2](host-protocol.md#versioning)
answers its inspection in version 1, which the plan observes as
`unavailable:unsupported_protocol` and plans every change for. Its agents are
still read before uploading: apply asks its own release, by the same
`host control-plane activity`, which reads no standard input, and accepts that
release's version-1 activity document, read-only, for this decision alone
(`parseVersionOneActivity`, `ControlPlane.versionOneAgents`). Nothing in
version 2 is sent to it first. Its agents are judged by the same rule: busy
defers, an answer that cannot be read is unknown and defers like busy, and
idle lets the workers stage install the new release, whose own activity the
control-plane stage then reads before any restart. A worker answering in a
newer version than this release's is not asked: its activity is unknown, `its
release speaks a newer host protocol version`, and its maintenance deferred
like any unknown one's, which fails safe (unreachable while the pin only moves
forward). Tested in `tests/application/upgrade.test.ts` (a version-1 worker
idle, busy, unreadable or from before agent states, and a version-3 one) and
`tests/infrastructure/paseo-control-plane.test.ts`.
The words are `maintenanceDeferral`'s (`src/domain/change-classification.ts`),
whichever stage defers:

| Activity | Control-plane outcome (`deferred`) | Next action |
| --- | --- | --- |
| Busy | `Maintenance (CHANGES) was deferred while 2 agents are working and 1 needs input on HOSTNAME; it stays on its complete current release` (how many of each, [§The busy rule](#the-busy-rule)) | ``Wait until no agent on HOSTNAME is working or needs input, then rerun `fffactory apply` `` |
| Unknown | `Maintenance (CHANGES) was deferred while agents may be busy on HOSTNAME (REASON); it stays on its complete current release` | ``Check the worker with `fffactory status`, then rerun `fffactory apply` `` |
| Unknown: a worker on a release from before agent states | The same, its reason `its release predates fffactory's agent states` | Replace the worker (D4), below |

The workers stage skips the worker, `Paseo maintenance is deferred while
agents may be busy`, with the deferral's own next action, so apply names it
once. The dispatch stage sends the worker nothing, leaving its trigger as it
is ([dispatch §Skipped workers](dispatch.md#skipped-workers)), and the
verification reports its release left as is, never absent: apply exits 2.
A worker deferred while its release speaks another host protocol version is
sent nothing by the repository stage either, since that release's sync would
make its changes and then answer in a version this release cannot read: it is
`skipped`, `Its release speaks host protocol version 1, not this release's 2:
its repositories are synchronized once apply installs RELEASE`
(`otherProtocolRepositories`, `src/domain/repository-placement.ts`), with the
deferral's own next action, said once. A deferred worker speaking this
release's version is synchronized by its current release as usual.
A later apply that finds it idle plans from the old live state and completes
the change.

A worker on a release from before agent states answers activity without its
agents ([host protocol §The activity document](host-protocol.md#the-activity-document)),
so fffactory cannot tell whether any is busy, and it never reads that answer's
count. Its maintenance, the very upgrade that would fix this, is deferred,
forever: the worker is replaced instead
([#99](https://github.com/yaunder/fffactory/issues/99)). The next action checks
it for unpushed work by hand, as for an
[older activator](worker-lifecycle.md#gates-terminate), then terminates it
keeping its host, which `fffactory apply` creates afresh on this release:
``Log in as `factory` (`tailscale ssh factory@HOSTNAME`; tailnet SSH policy must
let you log in as `factory`). In every checkout under /workspace/repos and
~/.paseo/worktrees, and every worktree `git worktree list` shows, run `git
status`, `git log --branches --not --remotes` and `git stash list`, and push or
copy off what you need; then replace it: terminate it with --force, keeping its
host, `fffactory worker terminate KEY --keep --force`, then run `fffactory
apply`, which creates it afresh.`` (`replaceOutdatedWorker`,
`src/domain/worker-lifecycle.ts`). `--keep` keeps the host in factory.json; a
terminate without it would remove the worker for good
([worker lifecycle §Terminate (keep)](worker-lifecycle.md#terminate-keep)).

Reload-safe changes may reload with busy agents. A busy agent with no
maintenance change causes no Paseo activity lookup or lifecycle action on an
up-to-date rerun. Tested in `tests/domain/change-classification.test.ts` (each
activity's words), `tests/application/apply-control-plane.test.ts` and
`tests/application/apply-factory-pipeline.test.ts` (a worker with only
finished agents restarted; working, needing input, unknown and outdated
deferred, every stage naming one next action).

## Agent states

fffactory names a worker's agents in its own states, which name no Paseo
concept ([#98](https://github.com/yaunder/fffactory/issues/98)):

| State | The agent is |
| --- | --- |
| `working` | mid-task |
| `needs_input` | blocked on a person approving something |
| `finished` | done with its turn |
| `failed` | stopped by an error in its turn |
| `stopped` | not loaded |

They are `AgentState` in `src/domain/control-plane.ts`. Only the worker's
Paseo adapter (`paseoRuns`, `src/host/paseo-backend.ts`), the execution
backend's `runs` ([execution backend §The `ExecutionBackend` contract](execution-backend.md#the-executionbackend-contract)),
which `host control-plane activity`, `host agents`
([host protocol §agents](host-protocol.md#agents)) and the dispatcher's capacity
and duplicate checks ask, and the remote one the foreman reads another host
with ([execution backend §A remote target](execution-backend.md#a-remote-target)),
know Paseo's statuses, both through the one mapping below (`paseoAgentState`);
no dispatcher code reads one ([dispatch §Capacity](dispatch.md#capacity)). The worker's adapter lists every agent
with `paseo ls --global --background --json`, then those dispatch launched
with the same list and `--label factory-dispatch=true`, and translates each
agent's status:

| fffactory state | From Paseo |
| --- | --- |
| `working` | `initializing`, or `running` with no pending permission |
| `needs_input` | `running` with a pending permission |
| `finished` | `idle` |
| `failed` | `error` |
| `stopped` | `closed` |

Paseo has no status for a permission wait: such an agent stays `running`. So
the adapter inspects each `running` agent, and only those, with
`paseo agent inspect ID --json`, whose `PendingPermissions` it reads. Any other
status, an agent ID that is not a short token, and a list or an inspection that
fails or cannot be read make the whole activity `unknown`, never a guess, in
fffactory's words: `Paseo activity could not be read`, `Paseo activity was
invalid`, `Paseo reported an agent status fffactory does not know`, `a Paseo
agent could not be inspected` or `a Paseo agent's inspection was invalid`.
Every Paseo call of one answer shares a 90-second budget, under the CLI's
two-minute wait for it, so the worker answers, and frees the activator's lock,
first: a call that would start past it, or outlasts it, has failed. `host
agents` keeps the same budget, so the Python dispatcher's tick of a release
before [#142](https://github.com/yaunder/fffactory/issues/142) never hangs on
Paseo.

The activity document carries each agent's ID, state and whether dispatch
launched it, and no Paseo status, field or label
([host protocol §The activity document](host-protocol.md#the-activity-document)).
Nothing archives the agents dispatch launches: a finished one stays listed, and
dispatch's duplicate check relies on that. Tested in
`tests/host/paseo-backend.test.ts` (each status, a `running` agent with and
without a pending permission, only `running` agents inspected, an unknown
status, a failed or unreadable list or inspection, the dispatched flag, the
budget, as `factory` from root and as itself),
`tests/host/control-plane.test.ts` (the endpoint's privilege rules and budget,
over a fake backend) and `tests/domain/control-plane.test.ts` (the document
round-trips; every malformed agent rejected).

### The busy rule

A worker's activity is judged from its agents' states alone
(`workerActivity`, `src/domain/control-plane.ts`):

- **busy** while any agent is `working` or `needs_input`;
- **idle** when none is: `finished`, `failed` and `stopped` agents never count,
  however many stay listed;
- **unknown** when its agents could not be read, with the reason, among them a
  worker whose release answers without them (`outdated`).

A `finished` agent may still be waiting for a reply; no runtime signal tells
that from done, so it never blocks. The work gate protects what it left
unpushed ([worker lifecycle §Gates (terminate)](worker-lifecycle.md#gates-terminate)).

The [pre-activation deferral](#pre-activation-deferral) in apply and upgrade,
and the removal gates of `worker stop`, `worker terminate` and `teardown`
([worker lifecycle §Gates](worker-lifecycle.md#gates),
[teardown §Gates](teardown.md#gates)) all judge by this rule, and dispatch's
capacity check counts its own agents by the same states
([dispatch §Capacity](dispatch.md#capacity)); no code reads the document's
`activity` count. Busy
activity is named in fffactory's words, how many of each (`busyAgents`): `2
agents are working on HOSTNAME`, `1 agent needs input on HOSTNAME`, `1 agent is
working and 2 need input on HOSTNAME`. [Status](status.md#workers) and
[`worker inspect`](worker-lifecycle.md#inspect) report it with every agent's
state, as one object (`agentActivity`): `state` (`busy`, `idle`, `unknown`),
`reason` and `agents`. Tested in
`tests/domain/control-plane.test.ts` (only finished, mixed, empty, unknown and
outdated, the words, and the reported object).

## Worker protocol and privilege boundary

The operator connects as `fffactory-admin`, whose only sudo authority remains:

```text
sudo -n /usr/local/libexec/fffactory-activate control-plane ACTION
```

`ACTION` is exactly `activity`, `install`, `reload` or `restart`. The
root-owned activator rejects every other token, takes the existing host
reconciliation lock, clears the environment and invokes only the active
release's `fffactory host control-plane ACTION`. The endpoint returns a
versioned JSON activity or action document. It decides privilege and reads the
projection and the password itself, and asks the worker's execution backend
for the rest ([execution backend §The `ExecutionBackend` contract](execution-backend.md#the-executionbackend-contract));
what follows is the Paseo backend's.

- `activity` and `reload` drop to `factory` with `runuser` and a clean
  environment, then invoke the active release's `paseo-auth.sh`.
- `install` reads the validated host projection from standard input. When it
  carries `paseo_password_secret`, install reads the password by that ARN; the
  backend hashes it ([§The daemon password](#the-daemon-password)) and sends the
  active release's `setup-host.sh` two lines on standard input, the ARN and the
  hash, each empty only for a projection delivered by hand without the
  reference ([§The daemon password](#the-daemon-password)). No configuration value
  is an SSH command token.
- `restart` is the fixed `systemctl restart paseo.service` action.

The infrastructure adapter uses only these fixed activator calls. The health
probe is a fixed curl to the resolved worker's Tailscale address.

## Release-owned installation

`assets/steps/control-plane/setup-host.sh` runs as root from the active release.
It installs the pinned and integrity-checked `@getpaseo/cli` as `factory`,
merges the factory-owned daemon settings into
`/home/factory/.paseo/config.json`, installs the service from the same release,
stores only the optional secret ARN in a factory-owned mode 0600 file for the
auth wrapper, reloads systemd and enables the unit. It
deliberately does not start or restart Paseo; the separately classified
lifecycle action does that. Setup refuses a hash without an ARN, and an ARN
without a hash.

Paseo answers `403 Invalid Host header` to a request whose `Host` (port aside)
is a DNS name other than `localhost` and not one of `daemon.hostnames`; an IP
address passes. Setup therefore resolves the
worker's Tailscale IPv4 address, its MagicDNS name (`tailscale status --json`'s
`.Self.DNSName`, trailing dot removed) and its short hostname, and fails if the
address or the MagicDNS name is missing. As `factory`, `paseo-config.sh` then
sets, in `config.json`:

- `daemon.listen` to `<Tailscale IPv4>:6767`;
- `daemon.relay.enabled` to `false`;
- `daemon.hostnames` to exactly `[<short hostname>, <MagicDNS name>]`, replacing
  any existing value, a `true` (any host) included;
- `daemon.auth.password` to the password hash, when setup was given one,
  keeping the rest of `daemon.auth`. Without one, `daemon.auth.password` is
  removed, keeping the rest of `daemon.auth`, and a config without one is left
  as it is ([§The daemon password](#the-daemon-password));
- `features.dictation.enabled` and `features.voiceMode.enabled` to `false`,
  keeping the rest of `features` ([§The Paseo pin](#the-paseo-pin)).

It keeps every other setting, sets `$schema` to Paseo's config schema and
`version` to 1, and leaves the file `factory`'s, mode 0600. A config that is not one JSON object, or whose
`daemon`, `daemon.auth`, `features`, `features.dictation` or `features.voiceMode`
is not an object, fails setup and is left as it was, as
does a hash that is not a bcrypt hash (`$2a$`, `$2b$` or `$2y$`, a two-digit
cost, 53 characters), which is never echoed. A rerun with the same inputs
leaves the merged config unchanged; each install hashes the password afresh, so
its salt, and so the stored hash, changes. A Paseo client therefore connects to a worker by its
stable MagicDNS name, `tcp://<factory ID>-<host key>.<tailnet>.ts.net:6767`, as
well as by its Tailscale address.

### The daemon password

The daemon holds only the bcrypt hash of the host's Paseo password, never the
password: an agent, and every tool and hook it runs, inherits the daemon's whole
environment, so a password there would reach all of them. The `install`
endpoint reads the password as root with the instance role (`/usr/bin/aws
secretsmanager get-secret-value`, in the secret's Region, with the
`credentials` step's deadline, `src/host/secret-value.ts`) and hands it to the
execution backend, whose Paseo adapter (`src/host/paseo-backend.ts`) hashes
it as Paseo's own `paseo daemon set-password` does: `bcryptjs`'s `hashSync` at
Paseo's cost, 12. It hashes the value as `paseo-auth.sh` sends it, its final
line endings dropped, and refuses an empty or blank one. The password reaches only that hash function: never an
argument, an environment, a log or a file. A password that cannot be read or is
empty fails `install` before setup runs, with `Paseo password: ` and the
reason: the AWS error's name, an exit status, a deadline, an unreadable answer
or an empty secret, never the AWS CLI's output.

Setup hands the hash to `paseo-config.sh` in its environment
(`FACTORY_PASEO_PASSWORD_HASH`), read from standard input by a shell already
running as `factory`, so it is no command argument either; `jq` reads it from
its environment.

`paseo.service` runs `/home/factory/.local/bin/paseo daemon run --home
/home/factory/.paseo` directly, with only `HOME`, `PASEO_HOME` and `PATH` set,
so no daemon, agent, tool or hook process has `PASEO_PASSWORD`. Its
`ExecStartPre` refuses to start the daemon unless `config.json` holds a
non-empty `daemon.auth.password`: Paseo without one would accept every client
on the tailnet.

So every host needs a Paseo password. Without the daemon, apply's restart,
health probe and dispatch all fail, and the worker can never be ready
([#91](https://github.com/yaunder/fffactory/issues/91)). factory.json is
therefore incomplete while a host lacks `paseo_password_secret`, and no plan,
apply or upgrade sends a projection without it
([instance configuration §Completeness](instance-configuration.md#completeness)).
A passwordless host is not a supported state. Only a projection that reaches
`host apply` some other way, such as by hand, can still lack the reference; the
install then fails safe: setup stores an empty reference and removes any
`daemon.auth.password` from `config.json`, keeping the rest of `daemon.auth`, so
`ExecStartPre` keeps the daemon stopped rather than running on a password
fffactory does not reference (which `paseo-auth.sh`, with no reference, could
not send), a password stored by hand with `paseo daemon set-password` included.

`paseo-auth.sh` is only for fffactory's own Paseo CLI calls (the agents the
activity call and `host agents` read, reload, the legacy dispatch schedule's
check and removal, and repository registration): it reads that one host's reference, fetches
the value directly from Secrets Manager, puts it only in `PASEO_PASSWORD` of
the Paseo CLI it execs, and the daemon checks it against the hash. The value
never enters an argument or log. This replaces v1's generated per-host secret
map, which v2 does not produce. Tested in
`tests/host/control-plane.test.ts` (the read and its failures),
`tests/host/paseo-backend.test.ts` (the hash, an empty password, and where the
password never goes), `assets/steps/control-plane/tests/test_paseo_config.py` (the
merge), `tests/assets/steps/steps.test.ts` (the unit and setup's hand-off), and
against the pinned Paseo by `just paseo-check`
([§The Paseo pin](#the-paseo-pin)).

After install and its required reload or restart, apply probes health with a
bounded retry; an unhealthy or unreachable daemon fails the worker's
control-plane outcome. The
control-plane operation stage is recorded as `reconciling`, then `reconciled`,
`deferred` or `failed`, with one safe outcome per worker. It runs independently
of dispatch scheduling.

## The Paseo pin

`assets/steps/control-plane/versions.env` pins `@getpaseo/cli` 0.20.3 with its
npm registry integrity value: the latest 0.20.x when pinned, published after the
research on 0.20.2 and changing none of the contracts below ([Paseo 0.20.x
§0.20.3](../research/paseo-0.20.x.md#0203-pinned-in-its-place)). Setup downloads
the package with `npm pack` as `factory`, refuses one whose integrity differs
from the pin, installs it into `factory`'s npm prefix, and fails unless
`paseo --version` then prints exactly the pinned version; a worker already
reporting the pin is left alone. An existing worker reaches a new pin only
through a release that carries it, applied by `fffactory upgrade` or `apply`:
the release plans `paseo-package` and `service-definition`, both maintenance, so
the [pre-activation deferral](#pre-activation-deferral) holds the rollout while
agents may be busy, and the restart that follows installation starts the new
daemon.

`versions.env` also names the oldest Node.js the pinned Paseo supports
(`PASEO_NODE_MIN`, the package's `engines.node` floor, 22.16.0: from 0.19 the
daemon keeps state in `$PASEO_HOME/paseo.db` through `node:sqlite`, and fails on
an older Node.js). Before it downloads anything, setup refuses a worker whose
Node.js is older, naming the floor and the version it found; npm itself only
warns. The Node.js checked is the one `paseo` runs under: the `node` its
`/usr/bin/env` shebang finds on `factory`'s PATH, not the `/usr/bin/npm-22`
setup installs with. Setup runs `node-floor.sh` as `factory` before it changes
anything on the worker, so a refused worker keeps what it had, and fails when
`versions.env` names no floor, as it does without the pin. Each part of the
version is compared as a number, so 22.100.0 meets 22.16.0. Tested in
`assets/steps/control-plane/tests/test_node_floor.py` (the comparison and the
refusal over stand-in Node.js versions) and `tests/assets/steps/steps.test.ts`
(the floor in `versions.env`, setup requiring it, and the check's place in
setup).

From 0.19 Paseo gives every agent its own MCP tools (`daemon.tools.enabled`,
default true; the release does not merge it), and from 0.20 it refuses a Claude
agent whose Claude Code is older than 2.1.326, the first version that takes MCP
servers the way Paseo hands them over. Paseo reads the version from
`claude --version` before each launch; an older one never starts, and the
agent's turn fails with `Update Claude Code to 2.1.326 or later to use MCP
servers with Paseo`. So the
Claude Code pin ([host protocol §Agent pins](host-protocol.md#agent-pins),
2.1.337) moves with this one, in the same release. A worker meets them in stage
order, though: the workers stage's `harness` step installs the Claude Code pin
before the control-plane stage installs Paseo, so between the two the old Paseo
runs beside the new Claude Code, and stays so if the Paseo install fails or is
refused. For 0.15.0 beside 2.1.337 that is checked only from 0.15.0's source,
not run: its Claude Code version checks are all lower bounds (a 2.1.292 runtime
floor and per-model minimums, 2.1.293 at most), and it gives agents its tools
only when `daemon.mcp.injectIntoAgents` is set, which defaults to false
([Paseo 0.20.x §0.20.3](../research/paseo-0.20.x.md#0203-pinned-in-its-place)).
Turning the tools off instead (`daemon.tools.enabled: false`, unknown to a 0.15.0
daemon, or the legacy `daemon.mcp.injectIntoAgents: false`, removed after
2027-06-01) would leave agents without Paseo's tools
([Paseo 0.20.x](../research/paseo-0.20.x.md#verdict)). Tested in
`tests/assets/steps/steps.test.ts` (a Claude Code pin of at least 2.1.326 while
the Paseo pin is 0.20 or later) and by `just paseo-check`, whose stand-in Claude
reports the pinned Claude Code and must be launched.

fffactory relies on these Paseo contracts, held by 0.20.3
([#46](https://github.com/yaunder/fffactory/issues/46), re-checked for 0.13.2 in
[#97](https://github.com/yaunder/fffactory/issues/97), for 0.15.0 in
[Paseo 0.15.0](../research/paseo-0.15.0.md) and for 0.20.2 in
[Paseo 0.20.x](../research/paseo-0.20.x.md), which also diffs 0.20.3):

- The service runs `paseo daemon run --home /home/factory/.paseo`. With a
  bcrypt hash in `config.json`'s `daemon.auth.password` (and no
  `PASEO_PASSWORD` in its environment, which would take precedence) the daemon
  requires the password it hashes: a CLI call sending a wrong one fails with
  `AUTH_FAILED`, and one sending none, or an HTTP request without one, is
  refused. Without a password it accepts every client. An agent's process gets
  the daemon's whole environment, plus `PASEO_AGENT_ID` and a few others. Paseo also writes a
  per-run `local-credential` file into its home, removed when it stops, which a
  CLI on the worker uses only when `PASEO_PASSWORD` is unset and it targets the
  daemon's own listen address. fffactory's calls
  go through `paseo-auth.sh` and always send the password. `just paseo-check`
  (`tests/paseo/hash-only-daemon.sh`) proves these against the pin with the
  hash the install makes, the real merge and the unit's own commands, in a
  loopback-only namespace: the right password connects through `paseo-auth.sh`,
  a wrong one or none is refused, neither a daemon process nor an agent it
  launches has `PASEO_PASSWORD`, and the unit's `ExecStartPre` refuses the
  config merged without a hash
  ([#71](https://github.com/yaunder/fffactory/issues/71)). From 0.20 one
  limiter delays every client's password attempts after three failures, from
  500 ms doubling to 5 s, so repeated wrong passwords slow the right one that
  follows. From 0.19 a Paseo client cannot read the daemon's own files in its
  home (`local-credential`, its keypair) through the daemon; the CLI still reads
  `local-credential` from disk, and `paseo-auth.sh` never needs it.
- `GET /api/health` answers `200` without a password, and the `Host` rule
  of [§Release-owned installation](#release-owned-installation) is unchanged.
- `paseo ls --global --json` (the same command as `paseo agent ls`) prints a
  JSON array of the agents that are not archived, whatever their status: one object per
  agent, with its `id` and `status`, one of `initializing`, `running`,
  `idle`, `error` or `closed`, but not its pending permissions. From 0.20 a row
  also carries the agent's `labels` (every label, Paseo's own `paseo.*` ones
  too), its timestamps, `archivedAt`, `background` and `workspaceId`; the
  adapter reads only `id` and `status`, and asks for runs by label rather than
  read a row's labels. A permission wait is not a status: the agent stays `running`. From
  0.12 the CLI reads the daemon's list page by page, so the array holds every
  such agent, past the daemon's 200-row page. Also from 0.12, an agent or
  `paseo workspace create --background` can create a *background workspace*,
  and a workspace an agent in one creates is one too; `ls` hides their agents
  unless given `--background`. Without `--global`, `ls` keeps only the agents
  of active, non-archived workspaces. The [agent adapter](#agent-states) lists
  with both. From 0.14 the daemon closes an agent's runtime once it has been
  `idle` for an hour and stores it `closed`; it stays listed and is not
  archived, so a `finished` agent later reads `stopped`, which the
  [busy rule](#the-busy-rule) and dispatch's duplicate check treat alike.
- `paseo agent inspect ID --json` prints one agent as an object whose `Id` is
  its ID and whose `PendingPermissions` is an array, empty unless it waits on a
  person approving something.
- `paseo run --no-wait --json` launches an agent, prints its `agentId` on
  standard output and returns without waiting for its turn; `--label key=value`
  labels it, and `paseo ls --label key=value` keeps only the agents carrying
  every label given. From 0.19 `ls --label` refuses a label without a key or
  `=` (`INVALID_LABEL`), where 0.15.0 listed every agent; fffactory's labels
  are always `key=value`. Paseo reserves label keys starting `paseo.` for itself,
  but checks only agents' calls to its MCP tools, never the CLI; fffactory's are
  `factory-*`. From 0.20 each `run` without `--workspace` creates a workspace
  and says so on standard error; standard output is unchanged. A 0.20 `run`
  whose environment holds `PASEO_AGENT_ID` makes the new agent that agent's child
  (Paseo labels it `paseo.parent-agent-id`), and idle cleanup closes a parent and
  its children together, so the foreman's launch names no caller agent
  ([execution backend §Launching](execution-backend.md#launching)).
  `run --background` is a deprecated alias of `--no-wait`
  from 0.12 and warns on standard error; 0.15.0's source dated its removal after
  2027-04-01, which 0.20's minified CLI no longer shows.
- `paseo project ls --json` prints a JSON array of the projects, one object per
  project with its `projectId`, `name`, `kind` (`git` for a Git checkout) and
  `path`. `paseo project create DIR --json` registers an existing directory and
  prints that project as one such object on standard output, the same object
  `ls` lists for it. Created with a normalized absolute path, its `path` is that
  path exactly, so a placed checkout's absolute path finds its row. A second
  `create` on the same directory returns the same `projectId` and adds no
  project. `create` on a missing directory exits non-zero, prints nothing on
  standard output, prints its error (`PROJECT_CREATE_FAILED`,
  `Directory not found`) on standard error and registers nothing.
  `just paseo-check` proves these against the pin through `paseo-auth.sh` on a
  temporary Git checkout. `ls` also omits archived projects, read from
  `@getpaseo/server`'s source and not proved: the pinned CLI cannot archive a
  project (`project` has only `create`, `ls`, `rename` and `delete`).
- `paseo daemon reload` reloads the configuration without restarting. From 0.20
  it prints the settings it applied and also applies `daemon.listen` and
  `daemon.auth.password` live, dropping sessions authenticated by an old password;
  fffactory reads only its exit.
- From 0.13 the daemon rewrites a stored `running` or `initializing` agent to
  `closed` at startup, before any client connects: a restart never resumes a
  turn, so an agent a crash, a kill or a restart interrupted no longer reads
  `running`. 0.15 resumes such agents at startup only with
  `agents.resumeOnStartup` true in `config.json`; it defaults to false, and the
  release never sets it.
- 0.20.3 needs no migration of Paseo's persisted state from 0.15.0: agent
  records gain only optional fields, `projects.json`, `workspaces.json` and the
  schedules keep their paths, and the merged config loads unchanged, its `agents`
  and `daemon` objects still strict, with no new required key. It adds
  `paseo.db` (timelines and the message queue), which starts empty and imports
  nothing, and needs Node.js 22.16.0 (above). Read from source, not proved on a
  real 0.15.0 home; upgrading the acceptance factory proves it. A worker can
  return to 0.15.0, which never reads `paseo.db`, losing only those timelines,
  while `config.json` holds no `daemon.tools`, which a 0.15.0 daemon refuses and
  the release never merges. Before 0.14 it cannot always return: a `config.json` holding
  `agents.idleRuntimeCleanup`, `agents.resumeOnStartup` or `daemon.usage`, which
  only a Paseo client's settings write and the release never merges, stops a
  pre-0.14 daemon from starting.

At start, with dictation or voice mode on, the daemon downloads its local
speech-to-text and text-to-speech models into `~/.paseo/models/local-speech`,
about 765 MB, that workers never use
([#73](https://github.com/yaunder/fffactory/issues/73)). `paseo-config.sh`
therefore merges `features.dictation.enabled` and `features.voiceMode.enabled`
as `false` ([§Release-owned installation](#release-owned-installation)), with
which 0.20.3 requests no model and starts no download. Paseo's equivalent
environment variables (`PASEO_DICTATION_ENABLED`, `PASEO_VOICE_MODE_ENABLED`)
are not used, so the setting lives in the release-owned config. Models a worker
downloaded before are left where they are: nothing deletes them.

`just paseo-check` (`tests/paseo/hash-only-daemon.sh`) also proves against the
pin that `paseo --version` prints it, that the daemon on the merged config
starts no speech-model download, that an agent launched with
`run --no-wait --label factory-dispatch=true` is listed by
`ls --global --background --label factory-dispatch=true` with that label in its
row, that `ls --global --background --json` lists it with an ID the adapter
accepts and one of the five statuses, and `agent inspect` with its `Id` and a
`PendingPermissions` array, and that Paseo launches it on the pinned Claude
Code's version.

## Layer mapping

| Concern | Layer | Where |
| --- | --- | --- |
| Change classification | domain | `src/domain/change-classification.ts` |
| Agent states, the busy rule and its words, protocol documents | domain | `src/domain/control-plane.ts` |
| Plan derivation | application | `src/application/plan-control-plane.ts` |
| Deferral words | domain | `src/domain/change-classification.ts` (`maintenanceDeferral`, `preActivationDeferral`) |
| Deferral and reconciliation | application | `src/application/apply-control-plane.ts`, `apply-factory.ts` |
| Worker endpoint: privilege, the projection, the password read by reference; the rest asked of the execution backend | host | `src/host/control-plane.ts`, `src/host/secret-value.ts` |
| The Paseo backend's maintenance and agents: setup with the bcrypt hash, reload, restart, the run adapter (`paseoRuns`) | host | `src/host/paseo-backend.ts` ([execution backend](execution-backend.md#layer-mapping)) |
| The Paseo backend's operator-side adapter: the health probe on its port, the activator's actions over SSH, and the port itself (`tailnetPort`), which the foreman's tailnet grant names | infrastructure | `src/infrastructure/paseo-control-plane.ts` |
| Setup, config merge, auth, unit and pin | release assets | `assets/steps/control-plane/` |
| The pin against the hash | check | `tests/paseo/hash-only-daemon.sh` (`just paseo-check`) |

This spec is the execution backend's maintenance
([execution backend §Responsibilities](execution-backend.md#responsibilities),
R7). Paseo as the backend itself, its responsibilities, the run contract and
the boundary that keeps its behavior in allow-listed adapters, is
[execution backend](execution-backend.md). Of this spec's modules, only the two
Paseo adapters, `src/host/paseo-backend.ts` and
`src/infrastructure/paseo-control-plane.ts`, and `assets/steps/control-plane/`
name Paseo's behavior (#93's [quarantined](execution-backend.md#the-quarantine)
names aside); the port, the plan, apply and the worker endpoint reach it through
`ControlPlane` and `ExecutionBackend`
([execution backend §The allow-list](execution-backend.md#the-allow-list),
[#145](https://github.com/yaunder/fffactory/issues/145)).
