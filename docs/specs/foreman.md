# Foreman

The [foreman](../../CONTEXT.md#foreman) is the factory's one dispatch
authority, placed on a host factory.json declares. Design:
[factory foreman](../designs/factory-foreman.md), adopted in
[decision 0003](../decisions/0003-factory-foreman.md).

What ships so far starts with its placement: factory.json declares which host
the foreman is on and the dispatch settings it runs there. The foreman's host
runs the dispatcher, whose tick dispatches across every target, its own host
among them ([§Dispatching across targets](#dispatching-across-targets)); a
one-worker factory takes the same path, reaching its own host through the
dispatch-target port. Its host may place no repositories, running only the
foreman while other hosts take the work
([instance configuration §A host that runs only the foreman](instance-configuration.md#a-host-that-runs-only-the-foreman)).
Its host is also told which hosts the factory has
([§What the foreman is told](#what-the-foreman-is-told)), an addition to its
host projection; no bootstrap change comes with either. On its host, the
foreman can read every target's runs
([§Reading the factory](#reading-the-factory)) and serve them to the operator
as read-only MCP tools ([§The MCP surface](#the-mcp-surface)), to a user's
device on the tailnet and, for a public foreman, to an account of the client's
Google Workspace ([§Authorization](#authorization)). Apply
installs its service on that host
([host protocol §The foreman step](host-protocol.md#the-foreman-step)) and
verifies that it reads every worker
([plan and apply §Verifying the foreman](plan-apply.md#verifying-the-foreman)),
and `fffactory status` shows it ([status §Foreman](status.md#foreman)).

## Placement

factory.json, schema version 2
([instance configuration](instance-configuration.md#document-schema-version-2)),
places the foreman with a top-level `foreman`:

```json
"foreman": {
  "host": "builder-1",
  "dispatch": {
    "enabled": true,
    "interval": "15min",
    "provider": "claude",
    "model": "claude-sonnet-5",
    "mode": "default"
  }
}
```

- `foreman` is optional. Absent, no foreman is placed and dispatch is requested
  on no host, as a schema-1 document with no host's `dispatch.enabled` meant.
- `foreman.host` is required inside `foreman` and must name a host `hosts[]`
  declares. Validation reports any other as
  `foreman.host: references undeclared host "KEY"`, quoting the key once it
  passed its format check; the JSON Schema cannot express this rule.
- `foreman.dispatch` holds `enabled`, `interval`, the foreman's tick cadence,
  which schema version 1 did not have: a systemd time span of space-separated
  `<integer><unit>` components, units `s`, `min` and `h`, from 1min to 24h,
  such as `15min` or `1h 30min`, and the launch settings `provider`, `model`
  and `mode` schema version 1 kept in `hosts[].dispatch`
  ([instance configuration](instance-configuration.md#document-schema-version-2)).
  With `enabled: true`, completeness requires every other field, reported as
  `foreman.dispatch.interval`, `foreman.dispatch.provider` and so on; no
  runtime default is ever applied
  ([instance configuration §Completeness](instance-configuration.md#completeness)).
  The Paseo schedule's `cron`, `timezone` and `cwd`, which version 1 had, are
  refused as unrecognized fields
  ([#220](https://github.com/yaunder/fffactory/issues/220)).
- `hosts[].dispatch` is gone: schema version 2 rejects it as an unknown field.

Dispatch is requested on the foreman's host alone, with `foreman.dispatch`, and
only while `foreman.dispatch.enabled` is true. Every other host gets the
not-requested projection, so apply's dispatch stage stops any foreman's tick
it had
([dispatch §Requested versus active](dispatch.md#requested-versus-active)).
The dispatch projection carries the request and its gates alone: the tick's
interval and launch settings reach the foreman's host in its configuration,
and every host's slots, its `hosts[].lanes`
([instance configuration](instance-configuration.md#document-schema-version-2)),
in the configuration's targets
([§What the foreman is told](#what-the-foreman-is-told),
[dispatch §Activation](dispatch.md#activation)). The plan's Dispatch row
shows the foreman's host requested, with its launch settings and its lanes, and
each other host's tick stopped; a change of a host's lanes alone changes the
foreman's host's host projection, whose targets carry every host's lanes,
plans no Paseo change and leaves every dispatch projection as it was. `status` judges each worker's observed
dispatch against the same rule, so a trigger still active on a host that is
not the foreman's does not match factory.json until apply removes it
([status §Readiness](status.md#readiness)).

A factory.json of schema version 1 gets its foreman from `fffactory upgrade`,
which migrates it: the foreman is placed on the host whose `hosts[].dispatch`
is enabled, or, none enabled, on the one host declaring it, with that host's
settings as they were, but for `interval` derived from its `cron` (`*/N * * * *`
becomes `Nmin`, `* * * * *` becomes `1min`) in the cron's place and its
`timezone` and `cwd` dropped, and no foreman when no host
declares any; every other host's settings, none enabled, are dropped. Several
hosts declaring dispatch are refused, naming them, before anything reaches AWS,
since which is the foreman is not fffactory's to guess, and so is a foreman's
`cron` of any other form, naming it. The upgrade's review shows where the foreman is
placed and whose settings are dropped
([plan and apply §From schema version 1](plan-apply.md#from-schema-version-1)).

Terminating the foreman's host with `fffactory worker terminate KEY` (without
`--keep`) removes `foreman` with the host, as schema version 1 removed a host's
dispatch settings with its entry: factory.json is written valid, with no
`foreman`, and the factory has no foreman until the operator places one. The
removal plan the operator approves says the foreman goes with its host, and
removing any other host keeps `foreman` unchanged. Nothing moves the foreman to
another host
([worker lifecycle §The foreman's host](worker-lifecycle.md#the-foremans-host)).

`dispatchSettingsOf(instance, key)` in `src/domain/instance.ts` is the one
statement of this rule: the foreman's dispatch settings for the foreman's host,
none for every other. The plan (`plannedDispatch`), apply's dispatch stage and
`status` read a host's dispatch settings only through it.

## What the foreman is told

The foreman's host's [host projection](host-protocol.md#the-host-projection)
carries a `foreman` object: its `dispatch` settings, `repositories`, every
repository factory.json places on some host, and `targets`, every host
factory.json declares, in `hosts[]`'s order, the foreman's own host among
them:

```json
"foreman": {
  "dispatch": {
    "enabled": true,
    "interval": "15min",
    "provider": "claude",
    "model": "claude-sonnet-5",
    "mode": "default"
  },
  "repositories": [
    {
      "key": "product",
      "remote": "https://github.com/example/product",
      "path": "product",
      "branch": "main"
    }
  ],
  "targets": [
    {
      "key": "builder-1",
      "hostname": "fff-aaaa1111-builder-1",
      "paseo_password_secret": "arn:aws:secretsmanager:eu-west-2:123456789012:secret:fff-aaaa1111/paseo-password-builder-1-AbCdEf",
      "lanes": { "epic": 1, "issue": 1 },
      "repositories": ["product"]
    }
  ]
}
```

- `dispatch` is factory.json's `foreman.dispatch` as declared, its fields in
  factory.json's order (`canonicalDispatchSettings`), `{}` when it declares
  none, never defaulted: what the foreman's configuration carries
  ([§Its configuration](#its-configuration)).
- `repositories` is every entry of factory.json's `repositories[]` that some
  host's `hosts[].repositories` places, once, in `repositories[]`'s order:
  `key`, `remote`, `path` and `branch`, in this order. One placed nowhere is
  left out; `[]` when none is placed.
- `key` is the host's key and `hostname` its tailnet name, `<factory ID>-<key>`.
- `paseo_password_secret` is the ARN `hosts[].paseo_password_secret` holds,
  never the password: the projection carries no secret value.
- `lanes` are the host's `hosts[].lanes`, its slots per lane.
- `repositories` are the keys the host places, `hosts[].repositories`, in its
  order (`placedRepositories`): each one `repositories` carries.
- A field the host does not declare is left out, never defaulted; completeness
  requires a password and lanes on every host before anything is planned, and
  a host that declares no `repositories` places nothing.

Every other host's projection has no `foreman`, and none has it while
factory.json places no foreman. Everything comes from `repositories[]`,
`hosts[]`, `foreman.host`, `foreman.dispatch` and `foreman.public`: no
factory.json field is added for it. Neither `repositories` nor `targets`
carries a secret.

While factory.json declares a
[public foreman](instance-configuration.md#public-foreman), its `foreman`
also carries `public`, first, before `dispatch`, as factory.json orders them:

```json
"public": {
  "domain_name": "foreman.clientco.com",
  "allowed_cidrs": ["203.0.113.0/24"],
  "identity": {
    "kind": "google_workspace",
    "hosted_domain": "clientco.com",
    "client_id": "1234-abc.apps.googleusercontent.com",
    "client_secret_secret": "arn:aws:secretsmanager:eu-west-2:123456789012:secret:fff-aaaa1111/foreman-google-client-AbCdEf"
  }
}
```

- `public` is factory.json's `foreman.public` but `certificate_arn`: the
  load balancer serves the certificate, and the host has no use for it.
  `domain_name`, `allowed_cidrs` when declared, and `identity` (`kind`,
  `hosted_domain`, `client_id`, and `client_secret_secret` when set), each in
  factory.json's field order, whatever order it was declared in
  (`canonicalPublicSettings`), nothing absent defaulted.
- `client_secret_secret` is the ARN factory.json holds, never the client's
  secret: the projection carries no secret value. Completeness requires it
  before anything is planned.
- Without `foreman.public`, `foreman` has no `public` and every projection is
  byte for byte what it was before public foremen, its digest unchanged.
  Declaring it changes the foreman's host's projection alone.

`foreman` is not part of the projection's control-plane part
(`controlPlaneProjection`), so adding or removing a host, changing the
foreman's dispatch settings, declaring it public, or placing a repository
elsewhere, plans no Paseo change.
It changes only the foreman's host's projection, every other host's staying
byte for byte the same: the plan's workers stage installs it as that host's
configuration, and `status` reports the host's configuration not current until
apply has delivered it. The host protocol keeps its version: `foreman` is an
added optional field. On the host, `host apply`'s `foreman` step writes the
foreman's configuration from it and installs the foreman's service
([host protocol §The foreman step](host-protocol.md#the-foreman-step)); the
foreman reads that configuration
([§Reading the factory](#reading-the-factory)).

`foremanTargetsOf(instance, factoryId)` in `src/domain/host-projection.ts` is
the one statement of the target rule, and `projectHost` places its result,
with the foreman's public settings while declared, its dispatch settings and
the placed repositories (`projectedForeman`), on the foreman's host alone.
`tests/domain/host-projection.test.ts` pins the SHA-256 of every host's
projection of a factory without `foreman.public`, from before public
foremen, and `tests/host/fixtures/projection-public-foreman.json` is a public
foreman's host's projection, both sides
([host protocol §The host projection](host-protocol.md#the-host-projection)).

## Reading the factory

On its host, the foreman reads every target's runs through the dispatch-target
port ([execution backend §A remote target](execution-backend.md#a-remote-target)),
and answers three reads from them, which its MCP tools serve
([§The MCP surface](#the-mcp-surface)).

### Its configuration

The foreman reads `/etc/fffactory/foreman.json` (`FOREMAN_CONFIGURATION`),
under the worker's root (`WorkerSystem`): root's, readable by `factory`,
holding no secret value.

```json
{
  "protocol_version": 2,
  "factory_id": "fff-aaaa1111",
  "host_key": "builder-1",
  "dispatch": {
    "enabled": true,
    "interval": "15min",
    "provider": "claude",
    "model": "claude-sonnet-5",
    "mode": "default"
  },
  "repositories": [
    {
      "key": "product",
      "remote": "https://github.com/example/product",
      "path": "product",
      "branch": "main"
    }
  ],
  "targets": [
    {
      "key": "builder-1",
      "hostname": "fff-aaaa1111-builder-1",
      "paseo_password_secret": "arn:aws:secretsmanager:eu-west-2:123456789012:secret:fff-aaaa1111/paseo-password-builder-1-AbCdEf",
      "lanes": { "epic": 1, "issue": 1 },
      "repositories": ["product"]
    }
  ]
}
```

- `host_key` is the foreman's placement, `foreman.host`, and must name one of
  its targets.
- `public`, only for a public foreman and right after `host_key`, is the host
  projection's `foreman.public`
  ([§What the foreman is told](#what-the-foreman-is-told)): its domain name,
  the sources admitted when declared and its identity, read by factory.json's
  own rules (`readPublicSettings`), in its field order, its client secret an
  ARN, never the secret, and never the certificate. Anything else, a
  certificate among it, is `public is missing or malformed`; and the identity
  must carry its client secret's reference, without which the foreman could
  sign no one in (`public.identity.client_secret_secret is missing or
  malformed`). It is an added field, so the protocol version is kept, and
  without it the file is what it was. With it, the foreman also listens on
  its host's private address and signs accounts in with Google
  ([§The public listener](#the-public-listener)).
- `dispatch` is `foreman.dispatch` as factory.json declares it, read by
  factory.json's own rule, its fields kept as declared and none defaulted
  (`{}` when factory.json declares none), and written in factory.json's field
  order whatever order it was given, so the file's text is canonical:
  `interval` right after `enabled`. `interval` is an added field, so the
  protocol version stays 1.
- `repositories` are the host projection's, each read by factory.json's own
  rule (`readRepository`), in its field order, and no key twice
  (`repositories name a repository twice`).
- `targets` are the host projection's
  ([§What the foreman is told](#what-the-foreman-is-told)), read by the same
  rule, each named for this factory, no key twice, and each with its `lanes`:
  the foreman cannot show a lane's slots it was not told. A target's
  `repositories`, when present, are keys by factory.json's own rule
  (`readPlacement`), none twice (`targets[N].repositories name a repository
  twice`), each one `repositories` carries (`targets[N].repositories name a
  repository the configuration does not carry`); absent, the host places
  nothing.
- `protocol_version` is the host protocol's; another is refused.

A configuration that is missing, unreadable or invalid is an error, never a
default: `/etc/fffactory/foreman.json is missing`, `… could not be read (CODE)`
(the system's error code alone), or `… is invalid: PROBLEM`, which names the
field and quotes no value. `foremanConfigurationText` writes it, one final
newline, and `parseForemanConfiguration` reads it back exactly. On the
foreman's host, `host apply`'s `foreman` step writes it from the host
projection's `foreman` and removes it from every other host
([host protocol §The foreman step](host-protocol.md#the-foreman-step)).

### Reading every target

Each read reads every target afresh, concurrently, each within its own time
budget on the foreman's clock, both given to it (`ReadOptions`: `budgetMs`,
`clock`, and the port for each target). Every target is reported, in the
configuration's order:

- a target the port lists is `listed` with its runs, which may be none;
- one the port answers `unknown` keeps the port's reason;
- one whose read outlasts its budget is `unknown`, `reading the target timed
  out`, and is not waited for, so it never delays another's answer past its
  own budget;
- one whose port throws or rejects, at any time, is `unknown`, `reading the
  target failed`, never in the error's words, which could name an address or
  a password.

No target's failure empties or delays another's answer, and an unknown target
is never an empty list.

Apply verifies this reach on every run: [`host foreman
inspect`](host-protocol.md#foreman-inspect) reads every target the same way,
`listed` read as `readable`, and a target the tailnet reports online, and EC2
running unless its inventory cannot be read, that it cannot read fails apply's
verification, its next action naming
the tailnet grant
([plan and apply §Verifying the foreman](plan-apply.md#verifying-the-foreman)).

### The three reads

`foremanReads(configuration, options)` answers the foreman's three reads:

- **Runs across workers** (`runsAcrossWorkers`): per target its runs, each with
  its ID, state, and the work it was launched for and its lane when reported;
  or `unknown` with its reason.
- **Stuck agents** (`stuckAgents`): per target each agent in `needs_input`,
  with the work it was launched for when reported and what it waits on
  (`waiting`, each request's kind, name, title and detail); an agent whose
  requests were not reported waits on none known and is still listed. An
  unreadable target is `unknown` with its reason, never no stuck agents.
  Plain-text questions are not among them: Paseo reports such an agent
  `finished`
  ([research §#169's six questions](../research/paseo-0.20.x.md#169s-six-questions)).
- **Dispatch status** (`dispatchStatus`): the host the foreman is placed on;
  its dispatch settings, `enabled` only while they say `true`, with `interval`,
  `provider` and `model` as declared and left out when not;
  its tick, the last one and its timer, as read on the foreman's host
  ([§The last tick](#the-last-tick), `tick`); and per
  target its `slots` per lane, from its `lanes`, against `busy`, its
  dispatched runs in that lane the busy rule counts (`busyDispatched`, the
  dispatcher's own, [dispatch §Capacity](dispatch.md#capacity)), so a finished
  run or one launched before lanes takes no slot. An unreadable target shows
  its slots and its reason, its busy runs unknown.

## Dispatching across targets

The dispatcher's tick runs on the foreman's host, from its tick timer, as
`host foreman tick` ([§The tick](#the-tick)), the one path that dispatches,
and dispatches across every target
([dispatch §The dispatcher](dispatch.md#the-dispatcher)). The tick:

- it reads its repositories, its targets and every target's lanes from the
  foreman's configuration ([§Its configuration](#its-configuration)), never
  the host's repository manifest, and names its factory from it;
- it runs each repository's FFFlow adoption check on its own host, which needs
  no checkout, and reads GitHub and each repository's remote there, so a host
  placing no repository runs the tick as well;
- it reads every target's runs once, through the dispatch-target port, as
  [§Reading every target](#reading-every-target) does: one path for every
  target, its own host's included. An unknown target never fails the tick: it
  offers no slot and skips the work of the repositories it places, and the
  summary lists it with its reason;
- it chooses each ready work item's target by the dispatch rules
  ([dispatch §Choosing a target](dispatch.md#choosing-a-target)), asks the
  candidates in turn to prepare the checkout (a refusal or an unknown answer
  trying the next), launches on the first prepared, never on another once
  that launch failed, which still takes its slot there, and posts the pickup
  comment naming that target
  ([dispatch §The pickup comment](dispatch.md#the-pickup-comment)).

A one-worker factory, the foreman on its only host, takes the same path as
any other: it reads, prepares and launches on its own host through the
dispatch-target port, Paseo's client over its tailnet address, preparing in a
Paseo terminal, the marker naming that host. An unreadable own host skips its
repositories' work and the tick exits 0; a refused preparation skips the work
with `no target prepared the checkout: KEY refused: REASON`. Preparing through
the port on a worker is still `@unverified-intent`
([execution backend §Preparing](execution-backend.md#preparing)).

Tested in `tests/host/dispatcher.test.ts`: a ready epic placed only on another
worker launched there by a foreman on its own worker, and by a foreman on a
host placing no repository; a run on another target holding the work; an
unreadable target skipping its repositories' work while other work proceeds;
a refused or unknown preparation trying the next candidate; no other target
after a failed launch, which still takes its slot; and the marker naming the
target.

## The tick

`fffactory host foreman tick`
([host protocol §foreman tick](host-protocol.md#foreman-tick)) runs one
dispatch tick on the foreman's host as `factory`, across targets
([§Dispatching across targets](#dispatching-across-targets),
`src/host/dispatcher.ts`). It runs from any directory, its service starting
it in `factory`'s home, and launches each run
with `provider`, `model` and `mode` from `/etc/fffactory/foreman.json`'s
`dispatch` ([§Its configuration](#its-configuration)): the dispatch projection
carries none since host protocol version 2
([#220](https://github.com/yaunder/fffactory/issues/220)). One lacking any of
them fails the tick (`the foreman's dispatch settings lack model and mode`),
never a default. Besides:

- **Gates that skip.** It requires the foreman's configuration naming
  its host and the active persisted dispatch projection
  ([dispatch §The dispatcher](dispatch.md#the-dispatcher), steps 1 and 2).
  One rule says which unmet gate skips and which fails: `skipped` (exit 0) is
  only a gate legitimately unmet, `failed` (exit 1, the tick's service failed)
  a defect on the foreman's host. Either way it launches nothing and reads no
  target or issue.
  - Skipped, with the reason: no configuration (`/etc/fffactory/foreman.json
    is missing`), one naming another host (`the foreman's configuration is for
    another host`), or `dispatch is not active for this host` (no projection,
    or one not this host's, not requested or not active).
  - Failed, with the reason: either document there but unreadable or invalid,
    an error and never a default (`/etc/fffactory/foreman.json could not be
    read (CODE)`, `… is invalid: PROBLEM`, `/var/lib/fffactory/dispatch.json
    could not be read (CODE)`, `invalid dispatch projection`), a projection a
    release before host protocol version 2 persisted among them, until apply's
    dispatch stage persists the new one.
- **The lock, without waiting.** It takes `dispatch.lock`, and the Python
  dispatcher's lock while `/home/factory/.paseo` is there (TODO #142); either
  held, it is `skipped` with `another dispatch
  tick holds its lock`, holding neither, so a tick still running at a cutover
  never overlaps it.
- **Its record.** Every tick, dispatched, skipped or failed, writes
  `last-tick.json` (below); run as root it records nothing.

Anything that fails the tick after its gates
([dispatch §The dispatcher](dispatch.md#the-dispatcher): a `gh` answer that is
not JSON, a login or comments it cannot read) is `failed` with its reason.

### The last tick

`/var/lib/fffactory-foreman-tick/last-tick.json` (`LAST_TICK`), in the tick
service's `StateDirectory` (`FOREMAN_TICK_STATE`), written whole or not at
all (a flushed private copy renamed over it), 0644 in a 0755 directory, so an
unprivileged inspection can read it. Each tick replaces it.

```json
{
  "protocol_version": 2,
  "started": "2026-12-13T10:00:00.000Z",
  "finished": "2026-12-13T10:00:42.000Z",
  "outcome": "dispatched",
  "summary": { "host": "fff-aaaa1111-builder-1", "cap": {}, "running": {}, "unknown": [], "considered": [], "skipped": [], "started": [], "running_after": {} }
}
```

- `started` and `finished` are the tick's start and end, as
  `Date.toISOString` writes them.
- `outcome` is `dispatched`, `skipped` or `failed`. A dispatched tick carries
  `summary`, the tick's JSON summary as printed
  ([dispatch §The dispatcher](dispatch.md#the-dispatcher)); a skipped or
  failed one carries `reason` in its place.
- `lastTickJson` writes it, one final newline; `parseLastTick` reads it back
  exactly, refusing another protocol version and naming a malformed field
  without quoting a value. It reads the summary's shape (its host, per-target
  counts and lists), not each entry.

A record it cannot write (`last-tick.json could not be written (CODE)`) never
undoes the tick: the tick's outcome is still printed, then the reason.

#### Reading it

The MCP's `dispatch_status` ([§The MCP surface](#the-mcp-surface)),
[`host foreman inspect`](host-protocol.md#foreman-inspect) and, through it,
[`fffactory status`](status.md#foreman) report the tick as read on the
foreman's host (`readTick`, `src/host/foreman-read.ts`): the last tick and the
timer that starts the next. Neither part ever fails the read it belongs to.

The last tick (`last`, `lastTickOf`) is one of:

| `state` | When | Carries |
| --- | --- | --- |
| `none` | No record: no tick has run yet (`NO_TICK`) | nothing else |
| `recorded` | The record read | its `started`, `finished`, `outcome`, and `summary` or `reason`, as recorded |
| `unreadable` | The record there but unreadable or invalid | `reason`: `last-tick.json could not be read (CODE)`, or `last-tick.json is invalid: PROBLEM`, naming a field, never quoting a value |

An unreadable record is never reported as an empty summary or as no tick.
A `reason`, and a summary's skipped entries, can carry a command's error, so
only `dispatch_status` carries them; [inspect](host-protocol.md#foreman-inspect)
and status carry the tick's fffactory words and states alone.

The timer (`timer`, `tickTimer`) is what systemd says of
`fffactory-foreman-tick.timer`, read-only, each question within 5 s with the
system's own environment, as [inspect](host-protocol.md#what-it-reads) asks its
services:

- `enabled`: `true` while `systemctl show TIMER
  --property=UnitFileState,ActiveState` says `enabled` or `enabled-runtime`,
  `false` for any other unit file state (`disabled`, none for a timer not
  installed, `masked`, ...), `null` when systemctl could not answer;
- `active`: its `ActiveState`, among the service states inspect knows, else
  `unknown`;
- `next`: its next run, UTC, as `Date.toISOString` writes it, from `systemctl
  list-timers --all --output=json TIMER` (its entry's `next`, microseconds since
  the epoch, which systemd computes for a monotonic timer too); `null` when it
  has none (not enabled, inactive, a tick running) or systemctl could not
  answer.

Both questions were observed unprivileged on a factory host (systemd 252,
Amazon Linux 2023): `show` of a timer never loaded still answers its unit file
state, and `list-timers` lists only a loaded timer, so a timer not enabled has
no next run.

A tick systemd stops at `TimeoutStartSec` writes no record, so the previous
tick's stays. Its `finished` dates it: a record older than the interval while
the timer is enabled and active says the ticks since did not record. Nothing
judges it.

### Enabled by dispatch reconcile

The `foreman` install step writes the tick's service and timer on the
foreman's host ([host protocol §The foreman step](host-protocol.md#the-foreman-step)),
and never enables or starts the timer: it runs in apply's workers stage,
before the dispatch stage's gates. The trigger is `dispatch reconcile`'s
([dispatch trigger §The foreman's tick timer](dispatch-trigger.md#the-foremans-tick-timer)):
an active projection, once every gate passes, removes the legacy Paseo
schedule and skill, then enables and starts the timer; any other projection,
teardown's stop included, disables and stops it, a tick in flight finishing.
So the timer is enabled exactly while dispatch is active on the foreman's
host, a one-worker factory's too, and `host foreman tick` is the one path
that dispatches.

Tested in `tests/host/dispatcher.test.ts` (the foreman's tick: dispatching
with foreman.json's launch settings and recording it; the record whole, 0644
and replaced; each lock held skipping it before anything runs, recorded; each
gate skipping it, launching nothing, recorded; each gate's document unreadable
or invalid failing it, a protocol-version-1 projection among them, launching
nothing, recorded; launch settings lacking failing it; a failed tick recorded;
a record it cannot write said apart; root recording nothing; `host dispatch
run` launching with the same settings and recording no tick),
`tests/host/foreman-read.test.ts` (a missing configuration said apart from one
unreadable or invalid; the tick read: none before the first, a dispatched and a
failed record, a record unreadable or invalid with why, the timer's exact
`systemctl` questions, and systemctl exiting non-zero, timing out or throwing
leaving the timer unknown), `tests/domain/foreman-tick.test.ts` (the record's path, text, field order and
reader; the record as a reader finds it; the timer from systemctl's answers,
each unit file state, an unknown active state and every answer that gives no
next run), `tests/host/endpoint.test.ts` (the tick wired, skipped without a
configuration) and `tests/cli/host.test.ts` (its output and exit codes).

## The MCP surface

`fffactory host foreman serve`
([host protocol §foreman serve](host-protocol.md#foreman-serve)), run as
`factory` on the foreman's host, never as root, serves the foreman's reads
over MCP: fastmcp (npm `fastmcp`, pinned exactly) over streamable HTTP, the
MCP endpoint at `/mcp`. It reads its configuration first, missing or invalid an
error ([§Its configuration](#its-configuration)), then asks the host's
tailscaled for its tailnet IPv4 address (`tailscale ip -4`) and listens there
on port 6768 (`FOREMAN_PORT`) and nowhere else: never every address, never
loopback. tailscaled must report exactly one address in Tailscale's range,
100.64.0.0/10 (`tailnetListenAddress`); anything else is an error, and nothing
listens. A port already taken is an error too: `the foreman could not listen
on ADDRESS:6768 (EADDRINUSE)`. Each failure is one line on standard error,
exit 1. Serving, it prints one line, `fffactory host foreman serve: serving the
foreman's MCP at http://ADDRESS:6768/mcp`, and runs until it is stopped.

It serves three tools, each read-only (`readOnlyHint`, and no open world),
taking no arguments, and answering its read
([§The three reads](#the-three-reads)) as indented JSON text, in exactly that
read's shape, reading every target afresh at each call:

| Tool | Answers |
| --- | --- |
| `runs_across_workers` | `runsAcrossWorkers` |
| `stuck_agents` | `stuckAgents` |
| `dispatch_status` | `dispatchStatus`, with the tick read on its host ([§The last tick](#reading-it)) |

No tool acts: none answers a prompt, launches, pauses or ticks.

Each target is read through the one selection point,
`dispatchTarget` ([execution backend §A remote target](execution-backend.md#a-remote-target)),
within 10 seconds, its password's read included, and the foreman's read of it
within 12. The password is read with the AWS CLI run as `factory`, the
service's account, with the instance role alone (`INSTANCE_ROLE_AWS_ENV`):
`factory`'s own home, root's being unreadable to it, and no AWS configuration
or credentials file (`AWS_CONFIG_FILE` and `AWS_SHARED_CREDENTIALS_FILE` at
`/dev/null`), so nothing in that home redirects the call. The other secret
readers on a host run as root (`AWS_ENV`).

`/health` answers `200` with `ok` to anyone who reaches the port, with no
identity asked: the service's own health check runs on the host, a tagged
node. It reads nothing. mcp-proxy's own `/ping` likewise answers `pong`. On
the tailnet listener these two are the only paths answered without identity;
the public listener also answers its OAuth paths so
([§The public listener](#the-public-listener)). `/health` is the server's
own route, not fastmcp's health endpoint, which would also serve `/ready`
telling any peer how many MCP sessions are open; `/ready` answers `404`.

fastmcp is imported only once the server starts, so no other command loads it,
and is given a logger that logs nothing. Its HTTP transport, mcp-proxy, is not
given that logger (fastmcp 4.30.18) and writes its own lines, a session's log
ID (the first 8 hex characters of the SHA-256 of its session ID), a reconnecting
client's `Last-Event-ID`, and its own errors, which can quote part of a
malformed request body, to standard output and error, the service's journal
(`TODO(re-evaluate when fastmcp hands its logger to mcp-proxy's HTTP server)`).
No password passes through the server. Cross-origin headers are off and
mcp-proxy's legacy SSE endpoint is disabled. fastmcp implements MCP revisions
up to 2025-11-25, so a client negotiates one of those.

Every compiled executable leaves out fastmcp's optional schema converters'
peers ([release §Targets](release.md#targets)): the tools take no parameters,
so they are never loaded.

### The public listener

With `public` in its configuration ([§Its configuration](#its-configuration)),
the foreman also listens on its host's private VPC IPv4 address, on port 6769
(`FOREMAN_PUBLIC_PORT`), and nowhere else: never every address. The
factory's load balancer forwards the MCP and OAuth paths there, and the hosts'
security group admits that port from the load balancer alone
([provisioning §A public foreman's front door](provisioning.md#a-public-foremans-front-door)).
Before anything listens, once it has the
tailnet address, serve asks for:

- the host's private address, of EC2's instance metadata by IMDSv2
  (`instanceMetadata` in `src/host/instance-metadata.ts`): a session token
  (`PUT /latest/api/token`, for 60 s), then `/latest/meta-data/local-ipv4`
  with it, each with `/usr/bin/curl` by absolute path, never through a proxy,
  with only `PATH` and `LANG`, within 5 s; the token reaches curl on its
  standard input, never an argument, and neither it nor curl's output
  reaches a reason. It must report exactly one unicast IPv4 address
  (`privateListenAddress`): never 0.0.0.0/8, loopback, link-local, multicast
  or broadcast, an IPv6 address or several. Otherwise: `instance metadata
  granted no session token (curl exited with status 7)`, `instance metadata
  did not report the host's private address (curl exited with status 22)`, or
  `instance metadata reported no private IPv4 address to listen on`;
- the Google client secret, by its reference, with the AWS CLI as `factory`
  with the instance role alone (`INSTANCE_ROLE_AWS_ENV`, as a target's
  password is read), within 10 s: otherwise `Google client secret: reading its
  secret failed (AccessDeniedException)`, or, read and empty, `Google client
  secret: it is empty`.

Each is serve's failure, one line on standard error, exit 1, with nothing
listening on either address. So is the public port already taken (`the
foreman could not listen on ADDRESS:6769 (EADDRINUSE)`), the tailnet listener
then stopped again: a public foreman serves on both addresses or on neither.
Serving, it prints a second line, `fffactory host foreman serve: serving its
public MCP at http://ADDRESS:6769/mcp`. Without `public` none of this is
asked, and serve is as it was.

The public listener keeps an idle keep-alive connection 300 s, answering
`Keep-Alive: timeout=300` (mcp-proxy's default, which fastmcp offers no option
to change), longer than its load balancer's idle timeout,
`FOREMAN_ENDPOINT_IDLE_TIMEOUT_S`, as AWS requires
([provisioning §A public foreman's front door](provisioning.md#a-public-foremans-front-door)).

The public listener serves the same three tools, `/health` and `/ping`, and,
alone, the OAuth routes of fastmcp's `GoogleProvider` (`googleSignIn` in
`src/host/google-identity.ts`), an OAuth proxy in front of Google:

- its base URL is `https://<domain_name>`, derived, never configured: the
  protected resource is `https://<domain_name>/mcp` and Google's callback
  `https://<domain_name>/oauth/callback`;
- its client is `identity.client_id`, and its secret the one read at start,
  handed to the provider in memory alone and sent by it to Google's token
  endpoint alone, never in configuration, an argument, a log or a reason;
- Dynamic Client Registration accepts redirect URIs on loopback alone,
  `http://localhost:*` and `http://127.0.0.1:*` (`SIGN_IN_REDIRECTS`): an MCP
  client's own listener, on any port;
- PKCE by S256 alone; fastmcp's consent page before Google's; the scopes
  `openid profile email`;
- its tokens, the key encrypting them and the key signing the tokens it issues
  live in the foreman's memory, fastmcp's defaults: every restart, so every
  apply, signs everyone out
  (`TODO(re-evaluate when re-sign-in after apply is a complaint)`);
- its client registrations are unbounded, an accepted risk: anyone reaching
  the listener may register a client, with no identity, and fastmcp keeps
  each, up to 32 KB, in the foreman's memory with no limit or expiry until a
  restart. Its token storage is pluggable, but it also caches every
  registration in a map no option reaches, so a bound would mean patching
  fastmcp; a rate limit in front of the listener would slow registration, not
  stop it (`TODO(re-evaluate when the foreman's memory or its rate of client
  registrations becomes a concern)`).

Its paths, answered without identity as OAuth needs, are
`/.well-known/oauth-protected-resource/mcp` (and without `/mcp`),
`/.well-known/oauth-authorization-server`, `/oauth/register`,
`/oauth/authorize`, `/oauth/consent`, `/oauth/callback` and `/oauth/token`.
The tailnet listener serves none of them: each answers `404` there. fastmcp's
OAuth proxy writes its own warnings through `console`, to the journal: a claim
it leaves out, by name, never a token or the secret.

## Authorization

Every MCP request is authorized afresh, before anything is read, by the
authorization seam (`Authorize` in `src/host/peer-identity.ts`), so a peer
refused mid-session reads nothing more. The seam is given the whole request
(`AuthorizationRequest`): its peer's address, as its connection reports it,
and its headers. Each listener has exactly one rule, never composed
([decision 0004](../decisions/0004-public-foreman.md)): tailnet identity on
the tailnet listener, Google Workspace identity on the public one, and
neither listener ever asks the other's. On both, a request to `/mcp` carrying
an `Origin` header, a browser page's, is refused before any identity is asked:
`the foreman's MCP answers no browser page`, which also keeps a page rebinding
a name to the foreman's address out.

A refusal is HTTP 403 with a JSON-RPC error, code `-32001`, its message
fffactory's words, never a tool's, Google's, a claim's or an error's message.
A request presenting no identity at all, which only the Google rule answers so
(`unauthenticated`), is HTTP 401 instead, with the sign-in challenge.

### Tailnet identity

The tailnet listener's rule is `tailnetAuthorization`, which decides by the
address alone, never by a header, a forwarding one included:

- the peer, by the address its connection comes from, is resolved through the
  host's tailscaled, `tailscale whois --json ADDRESS` (`PeerIdentities`, its
  adapter `src/host/tailscaled.ts`), as `factory`;
- a user's device (a node without tags whose user tailscaled names) is
  accepted;
- a tagged node is refused, whatever user it reports: every worker is tagged,
  so no agent on one reads the foreman, even under a broad tailnet grant;
- a peer tailscaled cannot resolve is refused: an address that is not IPv4,
  whois failing, timing out after 5 seconds or answering what cannot be read,
  or the identity source failing.

Its refusals: `a tagged node is refused; the foreman answers a user's device
only`, or `the peer could not be identified`, with its reason in parentheses
unless the identity source failed, never tailscaled's output. Which users
reach port 6768 at all is the operator's tailnet grant; fffactory never
manages tailnet policy.

The seam is interim and replaceable whole:
`TODO(re-evaluate when the foreman's MCP gains a tool that acts): replace
tailnet identity with a proper auth system`. The tailnet listener is to be
retired ([decision 0004](../decisions/0004-public-foreman.md)):
`TODO(re-evaluate when operators can sign in on the public listener): remove
the tailnet listener`.

`@unverified-intent`: that `factory` may ask tailscaled for whois is not yet
proven on a live host. Both questions, whois and the host's own address, are
LocalAPI reads, which tailscaled grants any local account over its socket on
Linux (mode `0666`, as observed on a factory host); its tests run no
`tailscale`. The address, `tailscale ip -4`, is proven by the foreman's install
step: the server starts only once it answers, and the step's health check
needs the server. Nothing apply runs asks whois: `/health` asks no identity,
and `host foreman inspect` never asks tailscaled. An operator's MCP client is
the first to exercise whois as `factory`
([machine onboarding step 13](../../MACHINE_ONBOARDING.md#13-connect-an-mcp-client-to-the-foreman)).

### Google Workspace identity

The public listener's rule is `googleWorkspaceAuthorization`
(`src/host/google-identity.ts`), over the sign-ins the foreman holds
(`GoogleSessions`; on a host `GoogleProvider.authenticate`, which reads the
request's bearer token alone and answers the session the proxy issued it for,
with the claims of the ID token Google returned at sign-in). It never asks
tailscaled: behind the load balancer the peer is the load balancer, which
tailscaled cannot name. In order:

- no sign-in, whether no bearer token, one the foreman did not issue, one
  expired or one from before its last restart, is unauthenticated: HTTP 401
  with mcp-proxy's challenge, `WWW-Authenticate: Bearer
  resource_metadata="https://<domain_name>/.well-known/oauth-protected-resource/mcp",
  error="invalid_token", error_description="..."`, and a JSON-RPC error, code
  `-32000`, its message `the request is not signed in, or its sign-in has
  ended`. An MCP client signs in from there;
- the session's `hd` claim must equal `identity.hosted_domain`, compared
  without case. None, a personal account's, is refused: `a personal Google
  account is refused; the foreman answers its Workspace's only`; another,
  however it ends: `an account outside the factory's Google Workspace is
  refused`. An email's suffix is never the check: a personal account can
  carry a client-domain address;
- its `email_verified` claim must be the boolean `true` and its `email` a
  string, which is the accepted login: otherwise `an account without an email
  Google has verified is refused`;
- a source that fails is refused: `the request's sign-in could not be
  checked`.

No reason names the domain, a claim, a token or Google's words.

The claims reach the session through fastmcp's claim passthrough (fastmcp
4.30.18, on by default): at the code's exchange it copies the claims of
Google's ID token, behind any of the access token's (Google's is not a JWT),
into the token it issues, and `authenticate` reads them back. A refresh keeps
the first ID token when Google sends none. `tests/host/google-identity.test.ts`
pins it: a whole sign-in through the provider's proxy, Google's token endpoint
answered in the test, fails if fastmcp stops copying them.

`@unverified-intent`: that Google accepts `https://<domain_name>/oauth/callback`
and that an Internal client's ID token carries `hd` and `email_verified` as
fastmcp copies them is not yet proven on a live factory; it is part of
[decision 0004](../decisions/0004-public-foreman.md)'s acceptance, checked on
the first live factory
([machine onboarding §Checks for the first live factory](../../MACHINE_ONBOARDING.md#checks-for-the-first-live-factory)).

## Layer mapping

| Concern | Layer | Where |
| --- | --- | --- |
| `Foreman`, its validation and completeness, the declared-host check and `dispatchSettingsOf` | domain (pure) | `src/domain/instance.ts`, `schemas/factory.schema.json` |
| Each worker's planned dispatch from placement, the foreman's host's lanes with it | domain (pure) | `src/domain/plan.ts` (`plannedDispatch`) |
| The dispatch projection carrying them | domain (pure) | `src/domain/dispatch-projection.ts` (`dispatchProjection`) |
| Apply's dispatch stage and `status` reading placement | application | `src/application/apply-factory.ts`, `src/application/status.ts` |
| A schema-1 factory.json's foreman (`migrateToV2`) | domain (pure) | `src/domain/instance-migration.ts` |
| The foreman removed with its host (`foremanGoesWith`, `withoutHost`) | domain (pure) | `src/domain/host-removal.ts` |
| The removal plan's foreman line | cli | `src/cli/presentation/plan.ts` (`describeRemovalPlan`) |
| The foreman's targets (`ForemanTarget`, `foremanTargetsOf`) and the host projection's `foreman` on the foreman's host, a public foreman's settings among it | domain (pure) | `src/domain/host-projection.ts` |
| A public foreman's settings as its host is told them, by factory.json's rules (`PublicSettings`, `canonicalPublicSettings`, `readPublicSettings`) | domain (pure) | `src/domain/instance.ts` |
| The foreman's configuration (`ForemanConfiguration`, a public one's settings `ConfiguredPublic`) and the three reads' answers from every target's runs | domain (pure) | `src/domain/foreman.ts` |
| Reading the configuration and every target within its budget (`readForemanConfiguration`, `readTargets`, `foremanReads`) | host | `src/host/foreman-read.ts` |
| The tick across every target, from the configuration (`workerDispatcher`, `DispatchTargets`), run by `host foreman tick` (`runForemanTick`: its gates skipping, the lock without waiting, its record) | host | `src/host/dispatcher.ts` ([dispatch §The dispatcher](dispatch.md#the-dispatcher), [§The tick](#the-tick)) |
| The last tick's record, its path, text and reader (`LAST_TICK`, `lastTickJson`, `parseLastTick`) | domain (pure) | `src/domain/foreman-tick.ts` |
| The tick as read: the record as a reader finds it, the timer from systemctl's answers, and the tick as the inspection carries it (`lastTickOf`, `NO_TICK`, `tickTimer`, `ForemanTick`, `inspectedTick`, `inspectedTickFields`, `readInspectedTick`) | domain (pure) | `src/domain/foreman-tick.ts` |
| Reading the tick on the foreman's host: the record under the worker's root, the timer asked of systemd (`readTick`) | host | `src/host/foreman-read.ts` |
| `host foreman tick` | cli | `src/cli/commands/host.ts` |
| Where it listens: port 6768 (`FOREMAN_PORT`) on the one tailnet IPv4 address (`tailnetListenAddress`), and a public foreman's port 6769 (`FOREMAN_PUBLIC_PORT`) on the one private IPv4 address (`privateListenAddress`) | domain (pure) | `src/domain/foreman.ts` |
| The MCP server, its tools, health, refusals and a listener's sign-in routes and challenge (`startForemanServer`), and `host foreman serve`'s composition, on both listeners or neither for a public foreman (`workerForeman`, `foremanSeams`) | host (driving adapter) | `src/host/foreman-server.ts` |
| The authorization seam (`Authorize` over an `AuthorizationRequest`, a refusal `unauthenticated` when no identity is presented) and its tailnet rule (`PeerIdentities`, `tailnetAuthorization`) | host | `src/host/peer-identity.ts` |
| The Google Workspace rule over the sign-ins held (`GoogleSessions`, `googleWorkspaceAuthorization`), and its adapter, fastmcp's `GoogleProvider` (`googleSignIn`, `SIGN_IN_REDIRECTS`) | host | `src/host/google-identity.ts` |
| tailscaled: a peer's identity and the host's tailnet address | host (driven adapter) | `src/host/tailscaled.ts` |
| Instance metadata: the host's private address (`instanceMetadata`) | host (driven adapter) | `src/host/instance-metadata.ts` |
| A target's adapter chosen in one place (`dispatchTarget`), and on a host with its password's reader and each call's budget (`hostTargets`) | host | `src/host/dispatch-target.ts` |
| The password read as `factory` with the instance role alone (`INSTANCE_ROLE_AWS_ENV`) | host | `src/host/secret-value.ts` |
| `host foreman serve` and `host foreman inspect` | cli | `src/cli/commands/host.ts` |
| The inspection: the service's state and every target read (`workerForemanInspector`), its password read as `fffactory-admin` (`ADMIN_INSTANCE_ROLE_AWS_ENV`) | host | `src/host/foreman-inspect.ts`, `src/host/secret-value.ts` |
| The inspection's document and apply's rule over it (`foremanInspectionJson`, `parseForemanInspection`, `targetReach`, `foremanVerdict`) | domain (pure) | `src/domain/foreman.ts` |
| Running it and judging it in apply's verification (`inspectForeman`, `verifyForeman`) | application | `src/application/inspect-foreman.ts`, `src/application/verify-factory.ts` |
| `status` showing it, reported and never judged (`ForemanStatus`, `foremanStatus`, `foremanUnread`; `factoryStatus` running the same inspection) | domain + application | `src/domain/status.ts`, `src/application/status.ts` ([status §Foreman](status.md#foreman)) |
| The foreman's service, its tick's service and timer from the interval, and its configuration from the projection (`FOREMAN_SERVICE_UNIT`, `FOREMAN_TICK_SERVICE_UNIT`, `foremanTickTimerUnit`, `foremanTickUnitsOf`, `foremanConfigurationOf`) | domain (pure) | `src/domain/foreman-installation.ts` |
| The `foreman` install step: configuration, units, restart and health, the tick's timer never enabled, or removal (`workerForemanStep`) | host | `src/host/foreman-step.ts` |

Tests: `tests/domain/instance.test.ts` (the foreman's rule, the declared host,
`hosts[].dispatch` unknown, `foreman.dispatch.interval`'s grammar and bounds,
completeness requiring it and the launch settings with `enabled`, `cron`,
`timezone` and `cwd` unknown, `dispatchSettingsOf`, and
`readDispatchSettings` keeping every field the rule accepts, in its order),
`tests/domain/instance-schema.test.ts` (the JSON Schema agrees, and
`examples/factory.json` places its foreman), `tests/domain/plan.test.ts`
(dispatch requested on the foreman's host alone, with its lanes),
`tests/application/apply-factory-pipeline.test.ts` (the foreman's host
activated, another host's tick stopped; a lane change planning no Paseo change
and leaving the dispatch projection as it was), `tests/application/status.test.ts`
(a trigger left on another host does not match factory.json),
`tests/domain/instance-migration.test.ts` (each row of the migration's rule and
its refusal, the foreman's interval in its cron's place, its timezone and
directory dropped, and an unmappable cron's refusal), `tests/application/upgrade.test.ts` (the plan made from the
migrated document requesting dispatch on the foreman's host alone),
`tests/domain/host-removal.test.ts` (the foreman's host removed leaving a valid
v2 document without `foreman`, the last host too; another host's removal keeping
it), `tests/application/worker-lifecycle.test.ts` and `tests/cli/worker.test.ts`
(terminate's removal plan saying the foreman goes, the document written without
it, and `--keep` writing nothing), `tests/cli/presentation/plan.test.ts` (the
removal plan's foreman line), `tests/domain/host-projection.test.ts` (the
targets, every declared host in order with its hostname, ARN, lanes and placed
keys, none for a host declaring no placement; every placed repository once, in
factory.json's order, one placed nowhere left out;
`foreman` on the foreman's host's projection alone, none without a foreman;
its dispatch settings as declared, in factory.json's order, `{}` when none;
its canonical text read back exactly; a host added, or the dispatch settings
changed, or a repository placed elsewhere, changing the foreman's host's
projection alone and never its control-plane part; malformed targets, dispatch
settings, repositories and placements refused without quoting a value; a
public foreman's settings on its host's projection alone, never the
certificate, in factory.json's order, nothing undeclared defaulted, never the
control plane's, malformed ones refused without quoting a value; every host's
projection digest of a factory without one pinned, and declaring one changing
the foreman's host's alone), `tests/host/protocol-contract.test.ts`,
`tests/host/fixtures/projection-foreman.json` and
`projection-public-foreman.json` (the CLI and the worker agree on it,
`interval` among the dispatch settings; a public foreman's settings, its
certificate left out, configured as told), `tests/application/plan-control-plane.test.ts` (a host added or removed,
the foreman's dispatch settings changed, or a placement changed, planning no
Paseo change), `tests/application/status.test.ts` (status digesting
the foreman's host's projection with its targets) and
`tests/application/apply-factory-pipeline.test.ts` (a lane change reaching the
foreman's host's projection in its targets alone), `tests/domain/foreman.test.ts`
(the configuration read back exactly, its text canonical whatever the dispatch
settings' order, `interval` carried right after `enabled`, dispatch settings never defaulted, each placed repository
and each target's keys carried in order, each missing or malformed field, a
repository twice, and a target naming one twice or one not carried invalid
without quoting a value; a public foreman's settings right after the placement,
read back exactly, one with a certificate, malformed or without its client
secret's reference invalid; each read's shape,
every target listed or unknown with its reason; lane occupancy by the busy
rule against the configured slots; dispatch status's `interval` and its tick as
read, none, unreadable or failed, never an empty summary) and `tests/host/foreman-read.test.ts` (the
configuration read under the worker's root, missing, unreadable or invalid an
error; every target read concurrently over fake ports, one slow, one failing,
one unknown, the others answered, each within its own budget on a fake clock
and the system's; each read reading every target afresh, dispatch status the
tick too),
`tests/domain/foreman.test.ts` (port 6768; the one tailnet IPv4 address, never
every address, loopback, IPv6, another range or several),
`tests/host/foreman-server.test.ts` (through the MCP SDK's client, on loopback
and a free port: the three tools listed, read-only, each answering its read's
shape afresh; a user accepted, a tagged node and an unresolved peer refused
with 403 before anything is read, a peer refused mid-session reading nothing
more, a browser page refused asking nothing, the seam given the request's
address and headers; health and `/ping` answering without
identity, `/ready` not served; listening on the address given alone and a taken port refused;
a public listener on another loopback address with fastmcp's `GoogleProvider`:
its keep-alive longer than `FOREMAN_ENDPOINT_IDLE_TIMEOUT_S`, its OAuth metadata naming `https://<domain_name>/mcp`, none of it or of the
OAuth routes on the tailnet listener, no sign-in or a forged token a 401 with
the protected-resource metadata in fffactory's words, a browser page refused
asking nothing, a Workspace account signing in over its routes (Google's token
endpoint answered in the test) and reading the tools with no secret or token
written to `console`, another Workspace's account signed in yet refused with
403;
`host foreman serve`'s composition over fake seams, `dispatch_status` reading
the last tick under its root and the timer from a scripted `systemctl`, its configuration missing
or invalid and no tailnet address each listening nowhere; a public foreman
listening on both addresses, each listener asking its own rule and never the
other's, its OAuth metadata on the public one alone, both closed on stop, and
no private address, a client secret unreadable or empty, or its port taken
each listening nowhere, without `public` nothing of it asked; the production
seams' port, tailscaled call and the password's read as `factory` with the
instance role alone, and a public foreman's port, instance metadata's calls
and the client secret's read the same way; and the server compiled as
`scripts/build.ts` compiles, `tests/support/foreman-server-main.ts`,
answering there, its public listener's metadata too),
`tests/host/peer-identity.test.ts` (the authorization rule over a fake identity
source, never an error's words, deciding by the address whatever headers the
request carries), `tests/host/google-identity.test.ts` (the Google rule over a
fake sign-in source: the hosted domain accepted, either side's case; another
Workspace, one merely ending like it, a personal account, an email not
verified, false, missing or not the boolean, and a failing source refused; no
sign-in unauthenticated; no reason naming the domain, a claim or a token; and
fastmcp's `GoogleProvider` through a whole sign-in, Google's token endpoint
answered in the test: the ID token's claims reaching the session, the
browser sent to Google with the client ID and the callback under
`https://<domain_name>`, the client secret sent to Google's token endpoint
alone, a token it did not issue no sign-in, and registration open to loopback
redirects alone), `tests/host/instance-metadata.test.ts` (IMDSv2 over a
scripted runner: each command, environment and timeout, the token on curl's
standard input and never an argument, and each failure in fffactory's words),
`tests/host/tailscaled.test.ts` (whois and
`ip -4` over a scripted runner: each command, environment and timeout, a tagged
node, a user, each unresolved reason, an address that is not IPv4 asking
nothing), `tests/host/endpoint.test.ts` (`serveForeman` wired) and
`tests/cli/host.test.ts` (`host foreman serve`'s line, a public foreman's
second, exit statuses and refusals), `tests/domain/foreman.test.ts` (port
6769 and the one private IPv4 address, never every address, loopback,
link-local, multicast, broadcast, IPv6 or several),
`tests/domain/foreman-installation.test.ts` and
`tests/host/foreman-step.test.ts` (its service and configuration, the placed
repositories, each target's keys and a public foreman's settings carried
through, none logged, a public identity without its client secret installing
nothing, installed on the foreman's host alone, restarted and healthy, a
public foreman's on its private address too, or removed:
[host protocol §The foreman step](host-protocol.md#the-foreman-step)).

Introduced by [#181](https://github.com/yaunder/fffactory/issues/181), the
migration's placement by [#182](https://github.com/yaunder/fffactory/issues/182),
terminate's removal of the foreman with its host by
[#183](https://github.com/yaunder/fffactory/issues/183)
([phase 2](../roadmap/factory-foreman/phases/phase-2.md)); its host's lanes in
the projection by [#189](https://github.com/yaunder/fffactory/issues/189)
([phase 3](../roadmap/factory-foreman/phases/phase-3.md)); what the foreman is
told by [#195](https://github.com/yaunder/fffactory/issues/195), reading the
factory by [#197](https://github.com/yaunder/fffactory/issues/197), the MCP
surface and its authorization by
[#198](https://github.com/yaunder/fffactory/issues/198), its dispatch settings
in the projection and its install step by
[#199](https://github.com/yaunder/fffactory/issues/199)
([phase 4](../roadmap/factory-foreman/phases/phase-4.md)); where every
repository is placed by [#205](https://github.com/yaunder/fffactory/issues/205)
([phase 5](../roadmap/factory-foreman/phases/phase-5.md)); the last tick read by
`dispatch_status`, `host foreman inspect` and status by
[#218](https://github.com/yaunder/fffactory/issues/218); the tick the one
dispatch path by [#221](https://github.com/yaunder/fffactory/issues/221)
([phase 6](../roadmap/factory-foreman/phases/phase-6.md)); a public foreman's
settings told to its host by [#240](https://github.com/yaunder/fffactory/issues/240),
and its public listener and Google Workspace identity by
[#241](https://github.com/yaunder/fffactory/issues/241)
([plan](../roadmap/foreman-google-auth/plan.md)).
