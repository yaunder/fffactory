# Host protocol

The operator's `fffactory` manages workers directly over Tailscale SSH: it logs
in as `fffactory-admin` with the system OpenSSH client and runs the worker's own
`fffactory host` subcommands, which answer in versioned JSON. Nothing uses SSM
or a daemon. Design:
[fffactory-v2.md §Machine identity and connectivity](../designs/fffactory-v2.md#machine-identity-and-connectivity)
and [§Synchronous worker reconciliation](../designs/fffactory-v2.md#synchronous-worker-reconciliation).

The same program is both sides: its Linux x86-64 worker build, which every
release bundle carries as `bin/fffactory`
([release §Worker executable](release.md#worker-executable)), is the worker's
protocol endpoint. v2 epic E2 ([phase 2](../roadmap/fffactory-v2-roadmap/phases/phase-2.md)) shipped
the transport and `inspect`, then `apply` and `verify` over the same transport.

## Transport

### Finding the worker

A worker is reached only through the operator's own Tailscale peer view,
`tailscale status --json` (this device and every peer). Its output is never
printed: it describes other people's devices.

The **hostname-match rule** (`domain/tailnet.ts`): a device carries the
worker's namespaced hostname `<factory ID>-<host key>` when its reported
`HostName`, or the first label of its MagicDNS `DNSName`, equals it, ignoring
case. Nothing else matches; `name-1` is not `name`. When two devices report
the same hostname, Tailscale renames the second one's DNS label (`name-1`), but
its reported hostname still matches, so both count.

A name is not an identity: once the real device is gone, any tailnet member
can report the worker's hostname. So the one match must also carry the
factory's tag, factory.json's `tailscale.tag`, among the ACL tags the peer
view reports for it (`Tags`), compared exactly. Tags only confirm the one
match; they never narrow the search, so a duplicate name is refused even when
only one copy carries the tag.

| Devices carrying the name | Result |
| --- | --- |
| None | `missing`: refused; never guessed. |
| More than one, online or not, tagged or not | `duplicate`: refused; the operator removes the stale device. |
| One, without the factory's tag | `untagged`: refused; the operator checks the device in the admin console. The tag is never printed, only named as `tailscale.tag`. |
| One, offline | `offline`: not connected to. |
| One, online, without a well-formed Tailscale SSH host key or a Tailscale address | `no_ssh`: refused. |
| One, online, with both | Reached at its Tailscale address (IPv4 first, else IPv6). |

Only this rule creates a `WorkerAddress`, and the `HostTransport` port accepts
nothing else, so no code path can connect to a missing or duplicate name or an
untagged device. A host key is well formed when it is one line
`<type> <base64>` of a type OpenSSH accepts (ed25519, ECDSA, RSA and their
security-key forms); others are dropped.

### Host key policy

Tailscale SSH servers present an SSH host key, which each node advertises to
the tailnet and the tailnet distributes to its peers (`sshHostKeys` in the peer
view). The coordination server that tells the operator's client where the
worker is also vouches for its host key, the same trust `tailscale ssh` uses.
So every connection verifies it strictly, and nothing is learned on first use:

- the host keys of the matched device are written to a known_hosts file in a
  fresh private directory (mode 0700, the file 0600) under the system
  temporary directory, each under the worker's hostname, and the directory is
  removed when the command ends, whatever happens;
- `StrictHostKeyChecking=yes` with that file as `UserKnownHostsFile`,
  `GlobalKnownHostsFile=/dev/null`, `HostKeyAlias=<hostname>` and
  `CheckHostIP=no`, so the key is checked against the name and not the address,
  and `UpdateHostKeys=no`, so nothing is added;
- the operator's own known_hosts is never read or written.

A mismatch is refused (`host_key_mismatch`) and never bypassed: the next action
is to check the device in the Tailscale admin console.

### The ssh command

```text
ssh -F /dev/null -o BatchMode=yes -o ConnectTimeout=10 -o StrictHostKeyChecking=yes
    -o UserKnownHostsFile=<private file> -o GlobalKnownHostsFile=/dev/null
    -o HostKeyAlias=<hostname> -o CheckHostIP=no -o UpdateHostKeys=no
    -o CanonicalizeHostname=no -o ProxyCommand=none -o ProxyJump=none
    -o ControlMaster=no -o ControlPath=none -o IdentityAgent=none -o ForwardAgent=no
    -o ForwardX11=no -o ClearAllForwardings=yes -o PermitLocalCommand=no
    -o RequestTTY=no -o ServerAliveInterval=5 -o ServerAliveCountMax=3
    -o LogLevel=ERROR -o Port=22 -l fffactory-admin -- <address> <command tokens>
```

- `-F /dev/null` reads no configuration file, the operator's or the system's,
  so nothing can redirect, proxy, multiplex or forward the connection. Every
  setting is on the command line.
- `BatchMode=yes` never prompts. Tailscale SSH authenticates the operator by
  tailnet identity; no agent is consulted (`IdentityAgent=none`) or forwarded.
- `ssh` runs through the injected `ProcessRunner`, never a shell, with an
  explicit environment of `PATH` and `HOME` only: no agent socket, askpass or
  AWS variable reaches it.
- A remote command is a `RemoteCommand` of fixed tokens, each of letters,
  digits and `_ / . = : @ % + , -` only. OpenSSH joins them with spaces for the
  worker's login shell, so no token can be interpreted by that shell. Nothing
  from configuration or the peer view is ever a token.

### Outcomes

OpenSSH's own failures exit 255; its standard error is classified and never
printed. Any other exit status is the remote command's.

| Observation | Outcome |
| --- | --- |
| The command ran | `completed`, with its exit status and standard output |
| Exit 255, `Host key verification failed` or `REMOTE HOST IDENTIFICATION HAS CHANGED` | `host_key_mismatch` |
| Exit 255, `Permission denied` or `tailnet policy does not permit` | `access_denied`: tailnet SSH policy |
| Exit 255, anything else | `unreachable`, with a reason fffactory words: timed out, refused, no route, dropped, or "ssh could not connect" |
| Not finished within the command's timeout | `timed_out` |
| `ssh` not on PATH | `client_missing` |
| `ssh` could not be started | `not_started`, with the error code |

Remote commands never exit 255 themselves.

`HostTransport.run(worker, command, { timeoutMs, stdin })` is the port
(`application/host-transport.ts`). `stdin`, when given, is streamed to the
remote command's standard input, which is then closed; without it standard
input is closed at once. An upload is one more fixed command reading it, so no
file name, content or configuration value ever becomes an argument.

The repository stage has one additional privileged command, still through the
same sole sudoers entry:

```text
sudo -n /usr/local/libexec/fffactory-activate repositories
```

The activator accepts that exact word only, takes its existing lock, and
replaces itself with the root-controlled active release's `fffactory host
repositories --apply`. The endpoint writes fixed state paths and drops to the
`factory` account before invoking Git or GitHub. Status reads the result without
sudo using `fffactory host repositories --json`.

The same sole sudo entry exposes four fixed Paseo operations:

```text
sudo -n /usr/local/libexec/fffactory-activate control-plane activity
sudo -n /usr/local/libexec/fffactory-activate control-plane install
sudo -n /usr/local/libexec/fffactory-activate control-plane reload
sudo -n /usr/local/libexec/fffactory-activate control-plane restart
```

The activator accepts no other action, uses the same host-reconciliation lock
and invokes the active root-owned release's `host control-plane` endpoint in a
clean environment. Activity and reload drop to `factory`; install reads the
host projection on standard input and passes only its validated Paseo secret
ARN to the active release's setup program; restart is a fixed systemd action.
Responses are versioned JSON: activity answers the
[activity document](#the-activity-document), the others an action document. See
[control plane](control-plane.md).

Dispatch adds three more fixed operations through that same activator and lock:

```text
sudo -n /usr/local/libexec/fffactory-activate dispatch adoption
sudo -n /usr/local/libexec/fffactory-activate dispatch reconcile
sudo -n /usr/local/libexec/fffactory-activate dispatch inspect
```

The activator accepts no other dispatch action and always invokes the active
root-owned release. `adoption` runs the dispatcher's adoption check in process
([dispatch §Adoption across targets](dispatch.md#adoption-across-targets)): for
each repository the foreman's configuration (`/etc/fffactory/foreman.json`)
carries, placed on any target, the active release's FFFlow checker, dropped to
`factory`; it does not launch work. It answers `{"protocol_version": 2,
"state": "passed" | "failed", "failed_repositories": [...]}`, the keys of the
repositories that did not pass in the configuration's order, exit 0 when
passed and 2 when failed; `failed_repositories` is an addition, read as none
from a release before it. The configuration missing, invalid or another
host's is an error, exit 1. `reconcile` reads the
canonical desired dispatch projection from standard input. An active projection
removes the Python dispatcher a release before
[#142](https://github.com/yaunder/fffactory/issues/142) installed at
`/usr/local/bin/factory-dispatch`; every projection persists the desired and observed
documents and reconciles the worker's
[dispatch trigger](dispatch-trigger.md#the-dispatchtrigger-interface), the
foreman's tick timer, removing any legacy schedule and skill; a not-requested
projection disables the timer, which is also how fffactory stops dispatch
outside apply
([dispatch §Stopping dispatch](dispatch.md#stopping-dispatch)). `inspect` reads
that result and checks the real trigger, without changing it. Exit 2 means a
genuine adoption/readiness pending state; malformed input or reconciliation
failure exits 1. See [dispatch](dispatch.md).

#### The dispatch projection document

`reconcile` reads, and persists at `/var/lib/fffactory/dispatch.json` for the
foreman's tick, the dispatch projection (`DispatchProjection`,
`src/domain/dispatch-projection.ts`), as `tests/host/fixtures/dispatch-active.json`
shows for the foreman's host:

```json
{
  "protocol_version": 2,
  "hostname": "fff-aaaa1111-builder-1",
  "requested": true,
  "active": true,
  "blockers": []
}
```

| Field | Meaning |
| --- | --- |
| `hostname` | The worker it is for; any other worker refuses it. |
| `requested` | factory.json requests dispatch here: true on the [foreman](foreman.md#placement)'s host alone, while its dispatch is enabled. |
| `active` | Every [dispatch gate](dispatch.md#gate-matrix) passed; only when requested. |
| `blockers` | The gates keeping requested dispatch inactive; at least one when requested and inactive, none otherwise. |

The keys come in that order, two-space indented with a final newline, and the
parser takes only that canonical text: a missing or malformed field, any other
field, or any other spelling of the same document is refused, and `reconcile`
persists nothing and asks the trigger nothing (`invalid dispatch projection`).
The tick's interval and launch settings are the foreman's configuration's
([foreman §Its configuration](foreman.md#its-configuration)), and every
target's lanes its targets'. Protocol version 1's projection also carried
`schedule` (the Paseo schedule's `cron`, `timezone`, `provider`, `model`,
`mode` and `cwd`) and `lanes`; version 2 removed both
([#220](https://github.com/yaunder/fffactory/issues/220),
[Versioning](#versioning)). A projection a release before it persisted fails
the foreman's tick, launching nothing, until the dispatch stage persists the
new one ([dispatch §Activation](dispatch.md#activation)).
The not-requested projection, `tests/host/fixtures/dispatch-not-requested.json`,
is shown in [dispatch §Stopping dispatch](dispatch.md#stopping-dispatch).

#### The dispatch inspection document

`reconcile` and `inspect` answer, and `reconcile` persists, the dispatch
inspection document (`DispatchInspection`, `src/domain/dispatch-projection.ts`),
as `tests/host/fixtures/dispatch-registered.json` shows:

```json
{
  "protocol_version": 2,
  "state": "active",
  "blockers": [],
  "changed": true,
  "repository_registration": {
    "backend": "paseo",
    "changed": true,
    "checkouts": [
      { "path": "/workspace/repos/alpha", "state": "present" },
      { "path": "/workspace/repos/team/beta", "state": "registered" },
      {
        "path": "/workspace/repos/delta",
        "state": "failed",
        "reason": "registering it as a Paseo project exited with status 1"
      }
    ]
  }
}
```

| Field | Meaning |
| --- | --- |
| `state` | `active`, `pending`, `not_requested` or `failed`; `none` (no result recorded) and `unreadable`, which carry nothing else. |
| `blockers` | The dispatch gates blocking a pending (or failed) projection; empty for `active` and `not_requested`. |
| `changed` | Whether reconciling changed the trigger (the foreman's tick timer, or a legacy schedule or skill removed) or removed the retired Python dispatcher; `active`, `pending` and `not_requested` only. `inspect` reports `false`. |
| `reason` | A `failed` state's reason, in fffactory's words: `dispatch trigger did not reconcile: REASON` from a reconcile, `dispatch trigger differs from its recorded state: REASON` from an inspection, naming what differs, such as `the legacy dispatch schedule remains` ([dispatch trigger §The foreman's tick timer](dispatch-trigger.md#the-foremans-tick-timer)). Printable ASCII on one line, 1 to 400 characters and not blank, as every reason a worker gives the CLI; the CLI reads a `failed` document with any other reason as unreadable, never showing it. |
| `repository_registration` | Optional, last: what registering the placed checkouts present on disk did ([dispatch §Repository registration](dispatch.md#repository-registration)), the execution backend's document: `backend`, `changed` (whether any checkout was newly registered, apart from the trigger's) and each checkout's `path`, `state` (`registered`, `present`, `failed` with a `reason`, or `not_applicable`). Every `reconcile` of a projection for this worker records it, whatever the state; `inspect` returns the stored one unchanged. Absent when the worker could not read its repository manifest or the registration threw unexpectedly, and from a worker whose release predates registration: no registration. A malformed one reads as absent too, never invalidating the document. It never decides `state`, `blockers`, `changed` or the exit status. |

The keys come in that order. Adding `repository_registration` keeps protocol
version 1 ([Versioning](#versioning)): the CLI ignores fields it does not know,
and `tests/host/fixtures/dispatch-before-registration.json`, a document
without it, still reads. The `WorkflowQueue` adapter returns the parsed document,
registration included, from `reconcileDispatch`.

Terminate reads a worker's current work through one more, read-only, fixed
operation of that activator and lock
([work inspect](#work-inspect)):

```text
sudo -n /usr/local/libexec/fffactory-activate work inspect
```

Apply's verification and `fffactory status` read what the foreman reads with
one more, read-only command, run over SSH unprivileged as `fffactory-admin`, as
`host inspect` is, never through the activator
([foreman inspect](#foreman-inspect)):

```text
/opt/fffactory/current/bin/fffactory host foreman inspect --json
```

Five subcommands go neither over SSH nor through the activator, each run as
`factory`: the foreman's tick service runs `host foreman tick`, the foreman's
dispatcher ([foreman tick](#foreman-tick)); the foreman runs `host dispatch
prepare` on a target ([dispatch prepare](#dispatch-prepare)); the Python
dispatcher of a release before #142 runs `host agents` ([agents](#agents));
the log archive's timer runs `host collect --once` ([collect](#collect)); and
the foreman's service runs `host foreman serve` ([foreman serve](#foreman-serve)).

## Versioning

Every document carries `protocol_version`, the protocol's major version,
currently `2`. Adding a field keeps it, and readers ignore fields they do not
know. Removing, renaming or redefining a field, or adding a state value, needs
a new major version. The CLI rejects any other major version
(`unsupported_protocol`) before reading anything else, and names the fix: use
the release factory.json pins. The apply and verify documents and `installation`
first ship with E2's worker install stage, so they are part of version 1; no earlier release
sent them.

Version 2 ([#220](https://github.com/yaunder/fffactory/issues/220)) removed
the dispatch projection's `schedule` and `lanes`
([The dispatch projection document](#the-dispatch-projection-document)), so
every document moved to it, each otherwise as version 1 had it. The CLI and
the worker's release ship together, and a worker speaks the version of the
release it runs. A release speaking version 2 brings a worker still on an
earlier one forward in one apply, before any version-2 document reaches that
release:

- Its plan reads the worker's version-1 `host inspect` as
  `unavailable:unsupported_protocol` and plans every control-plane change, as
  for a worker it cannot inspect
  ([control plane §Planned state](control-plane.md#planned-state)).
- Apply still reads its agents before uploading, by its own release's
  `host control-plane activity`, which reads no standard input, accepting that
  release's version-1 [activity document](#the-activity-document) for the
  pre-activation deferral alone: busy or unknown agents defer the install
  ([control plane §Pre-activation deferral](control-plane.md#pre-activation-deferral)).
- The workers stage uploads the running release's bundle and runs the
  activator with that bundle's digest, which runs the bundle's own `host apply`
  ([worker bootstrap §Activator](worker-bootstrap.md#activator)), never the
  active release's: the host projection on its standard input is the first
  version-2 document the worker is sent, and the new release answers it.
- Every later stage, the repositories, control-plane and dispatch stages and
  the verification, reaches the release that installed. A worker the deferral
  leaves on its earlier release is sent nothing by those stages, not even the
  repository stage's manifest, since that release's sync answers in version 1;
  the verification reports its release left as is.
- Until the dispatch stage removes the legacy schedule, it may still start the
  earlier release's dispatcher, which reads the new release's documents. A
  version-1 reader refuses them: the Python dispatcher of a release before
  [#142](https://github.com/yaunder/fffactory/issues/142), 0.0.9's, fails its
  tick at [agents](#agents)' version-2 document before it launches anything,
  so no tick of the old path dispatches past the install.

Status shows a worker still on an earlier release as speaking its version
until apply installs the new one, and, run by the pinned release, names that
apply as its next action ([status §Workers](status.md#workers)). Tested in `tests/application/upgrade.test.ts`
(a version-1 worker through `fffactory upgrade`: planned for every change, the
plan's and apply's inspections, its activity read and the upload the only
commands before the activator, given the running release's digest, whose `host
apply` answers; every later stage after it; busy or unreadable activity
deferring the install) and `tests/bootstrap/activator.test.sh` (an older
active release, the new bundle's `host apply` run).

## inspect

```text
/opt/fffactory/current/bin/fffactory host inspect --json
```

The CLI runs the active release's executable. `host inspect` runs unprivileged
as `fffactory-admin`, needs no factory.json, and reads only the worker's own
filesystem and systemd. It changes nothing, and prints one JSON document,
indented by two spaces, on standard output. Without `--json` it refuses (exit
1).

### What it reads

| Path | Written by | Read as |
| --- | --- | --- |
| `/opt/fffactory/current` | `host apply` | A symbolic link `releases/<version>`. Absent: no release. |
| `/opt/fffactory/releases/<version>/.fffactory-assets.json` | the activator ([worker bootstrap §Activator](worker-bootstrap.md#activator)) | The marker `{"release", "sha256"}`; it must record `<version>` and a SHA-256. |
| `/var/lib/fffactory/host.json` | `host apply` | The host's configuration; its SHA-256 is reported, and, when it is a host projection carrying `credentials`, `log_archive` or `foreman`, that of its control-plane part apart ([§The host projection](#the-host-projection)). |
| `/var/lib/fffactory/last-apply.json` | `host apply` | The last install's record ([apply](#apply)), summarized as `installation`. |
| `/var/lib/fffactory/bootstrap-complete` | bootstrap | Present: bootstrap finished. |
| `/etc/os-release` | the base image | `ID` and `VERSION_ID`, quoted or not. |
| `systemctl is-active tailscaled.service` | systemd | The service's state, run with `PATH=/usr/sbin:/usr/bin:/sbin:/bin` and `LANG=C`, with a 5 s timeout. |
| `statfs` of `/opt/fffactory/releases`, or its nearest existing parent | the kernel | Bytes available to unprivileged users. |

The hostname is the OS hostname, and the architecture the machine hardware
name (`uname -m`). A value that is not a short token of letters, digits, `.`,
`_` and `-` is reported as `unknown`.

### Document, protocol version 2

```json
{
  "protocol_version": 2,
  "hostname": "fff-aaaa1111-builder-1",
  "release": { "state": "active", "version": "0.3.0", "sha256": "<64 hex digits>" },
  "configuration": { "state": "present", "sha256": "<64 hex digits>" },
  "installation": {
    "state": "succeeded",
    "release": "0.3.0",
    "configuration_sha256": "<64 hex digits>",
    "failed_step": null,
    "started_at": "2026-09-30T12:00:00.000Z",
    "finished_at": "2026-09-30T12:09:00.000Z",
    "verification": { "...": "the verify document, below" },
    "failure": null
  },
  "services": [{ "name": "tailscaled", "state": "active" }],
  "evidence": {
    "bootstrap_complete": true,
    "os": { "id": "amzn", "version_id": "2023" },
    "architecture": "x86_64",
    "available_bytes": 21474836480
  }
}
```

| Field | Values |
| --- | --- |
| `release` | `{"state": "none"}`: no `current` link, the explicit empty state. `{"state": "active", "version", "sha256"}`: the link names a release whose marker records it. `{"state": "broken"}`: anything else (not a link, another target, a missing or mismatched marker). |
| `configuration` | `{"state": "none"}`: no file. `{"state": "present", "sha256"}`, and `control_plane_sha256` after it when the file is a host projection carrying `credentials`, `log_archive` or `foreman`: the SHA-256 of its control-plane part, the projection without them. Absent, the whole file is that part, as on a worker from before credential references. `{"state": "unreadable"}`: it exists but cannot be read. |
| `installation` | `{"state": "none"}`: no record. `{"state": "unreadable"}`: a record that cannot be read as one. Otherwise the record's `state` (`running`, `succeeded` or `failed`), `release`, `configuration_sha256`, `failed_step` (the first failed step's name, or null), `started_at`, `finished_at`, `verification` (the verify document, or null) and `failure` (the record's, below; absent reads as null). A worker that reports no `installation` field, from before E2's worker install stage, reads as `none`. |
| `services[].state` | What `systemctl is-active` prints: `active`, `reloading`, `refreshing`, `inactive`, `failed`, `activating`, `deactivating`, `maintenance`; else `unknown`, as when it cannot run. |
| `evidence.os` | `null` when os-release is unreadable or lacks either value. |
| `evidence.available_bytes` | `null` when it cannot be measured. |

Keys keep this order (`hostInspectionJson`). The worker reports; the CLI
judges (readiness rules: [status §Readiness](status.md#readiness)).

### The CLI side

| Result of running it | Reads as |
| --- | --- |
| Exit 0 and a valid document | `inspected` |
| Exit 127: the worker's shell found no `current/bin/fffactory` | `no_release`, the same empty state as `{"state": "none"}` |
| Exit 0 and output that is not a valid document | `failed`, naming the first malformed field, never quoting the output |
| Another major version | `unsupported_protocol` |
| Any other exit status | `failed` |
| `timed_out` (30 s) or `unreachable` | `unreachable` |
| `access_denied`, `host_key_mismatch`, `client_missing` | themselves |
| `not_started` | `failed` |

## apply

Apply's workers stage ([plan and apply §The workers stage](plan-apply.md#the-workers-stage))
installs the release on a worker with two fixed commands over the transport:

```text
dd of=/home/fffactory-admin/fffactory-release.tar.gz bs=1M status=none
sudo -n /usr/local/libexec/fffactory-activate /home/fffactory-admin/fffactory-release.tar.gz <sha256>
```

1. **Upload.** `dd` writes its standard input, the running executable's embedded
   release tarball, to the upload path in `fffactory-admin`'s private home
   (0700), replacing what was there; 15 minutes at most. The copy needs no
   integrity of its own: the activator verifies what it reads.
2. **Activate.** The activator, through the one sudoers entry bootstrap wrote,
   verifies the tarball against `<sha256>`, the digest the running executable
   embeds for it (D4), unpacks it and replaces itself with that release's
   `bin/fffactory host apply` as root
   ([worker bootstrap §Activator](worker-bootstrap.md#activator)). The host
   projection is streamed on standard input, which the activator passes to
   `host apply`. The CLI waits for every step's timeout plus verification and
   five minutes (`ACTIVATION_TIMEOUT_MS`, 87 minutes).

### The host projection

The part of factory.json one worker needs (`domain/host-projection.ts`), sent
on standard input and kept as `/var/lib/fffactory/host.json`:

```json
{
  "protocol_version": 2,
  "factory_id": "fff-aaaa1111",
  "host_key": "builder-1",
  "hostname": "fff-aaaa1111-builder-1",
  "release": "0.3.0",
  "paseo_password_secret": "arn:aws:secretsmanager:eu-west-2:123456789012:secret:fff-aaaa1111/paseo-password-builder-1-AbCdEf",
  "credentials": {
    "github_token_secret": "arn:aws:secretsmanager:eu-west-2:123456789012:secret:fff-aaaa1111/github-token-AbCdEf",
    "anthropic_api_key_secret": "arn:aws:secretsmanager:eu-west-2:123456789012:secret:fff-aaaa1111/anthropic-api-key-AbCdEf",
    "openai_api_key_secret": "arn:aws:secretsmanager:eu-west-2:123456789012:secret:fff-aaaa1111/openai-api-key-AbCdEf"
  },
  "log_archive": {
    "bucket": "fff-aaaa1111-logs-123456789012-eu-west-2-an",
    "region": "eu-west-2"
  },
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
      },
      {
        "key": "tools",
        "remote": "https://github.com/example/tools",
        "path": "tools",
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
      },
      {
        "key": "builder-2",
        "hostname": "fff-aaaa1111-builder-2",
        "paseo_password_secret": "arn:aws:secretsmanager:eu-west-2:123456789012:secret:fff-aaaa1111/paseo-password-builder-2-AbCdEf",
        "lanes": { "epic": 2, "issue": 0 },
        "repositories": ["tools", "product"]
      }
    ]
  }
}
```

`paseo_password_secret` is present exactly when the host declares
`hosts[].paseo_password_secret`, as every host of a complete factory.json does
([control plane §The daemon password](control-plane.md#the-daemon-password)): a validated Secrets Manager ARN, the
reference the [control plane](control-plane.md) installs Paseo's password
from, never the password it names. `credentials` holds the references of the
API credentials delivered to the host
([instance configuration §API credentials](instance-configuration.md#api-credentials),
`deliveredAccounts`): each `credentials.*_secret` factory.json sets whose
account the host does not list in `interactive_logins`, under the same field
name, in this order. It is absent when none is delivered, never empty. The
`credentials` install step reads them on the worker and delivers each to its
tool ([credential delivery](credential-delivery.md)). `log_archive` is
present exactly while factory.json sets `log_archive.enabled: true`
([instance configuration §Log archive](instance-configuration.md#log-archive)):
`bucket` is the archive's derived name (`archiveBucketName`) and `region` the
factory's `aws.region`, in the formats factory.json's validation gives them.
Without it the projection is byte for byte what it was before the archive. It
is an addition, so the protocol version is kept. On the worker, the
`credentials` step reads it, to keep Claude Code's history
([credential delivery §Managed settings](credential-delivery.md#managed-settings)),
and the `collector` step, to install the collector
([§The collector step](#the-collector-step)).
`foreman` is present exactly on the projection of the host `foreman.host`
places the foreman on, and on no other host's, nor on any while factory.json
places no foreman ([foreman §What the foreman is told](foreman.md#what-the-foreman-is-told)).
Its `public`, first and only while factory.json declares `foreman.public`, is
that object but `certificate_arn`, which the host has no use for:
`domain_name`, `allowed_cidrs` when declared, and `identity` (`kind`,
`hosted_domain`, `client_id`, and `client_secret_secret`, an ARN, when set),
in factory.json's field order (`canonicalPublicSettings`); the worker reads it
by factory.json's own rules (`readPublicSettings`) and refuses it missing or
malformed, a certificate among it (`foreman.public is missing or malformed`),
or out of order. Without it the projection is byte for byte what it was before
public foremen, so a factory without `foreman.public` changes in no
projection's digest, and declaring it changes the foreman's host's alone.
Its `operators`, after `public` and only while factory.json names
`foreman.operators`, is that list as declared, in its order; the worker reads
it by factory.json's own rule (`readOperators`) and refuses it empty, with an
entry that is not a login, or naming one twice without case
(`foreman.operators is missing or malformed`), never quoting a login. Without
it the projection is byte for byte what it was before operators, and naming
them changes the foreman's host's digest alone.
Its `dispatch` is factory.json's `foreman.dispatch` as declared, its fields
in factory.json's order (`canonicalDispatchSettings`), `{}` when it declares
none, never defaulted; the worker reads it by factory.json's own rule
(`readDispatchSettings`) and refuses it missing or malformed
(`foreman.dispatch is missing or malformed`), or out of order.
Its `repositories` are every entry of `repositories[]` some host places, once,
in `repositories[]`'s order: `key`, `remote`, `path` and `branch`, in this
order, `[]` when none is placed. The worker reads each by factory.json's own
rule (`readRepository`) and refuses one missing or malformed by its index
alone (`foreman.repositories[N] is missing or malformed`), never quoting it.
Its `targets` are every host `hosts[]` declares, in its order, the foreman's
own host among them (`foremanTargetsOf`): `key`, `hostname`
(`<factory ID>-<key>`, its tailnet name), `paseo_password_secret` (that
host's ARN, never the password), `lanes` (`epic`, `issue`) and
`repositories` (the keys the host places, in `hosts[].repositories` order),
each target's fields in this order, a field the host does not declare left
out, never defaulted. The worker reads each target's key, ARN, lanes and
placed keys in the formats factory.json's validation gives them, and refuses a
`hostname` that is not the projection's factory ID and the target's key. All
three are additions, so the protocol version is kept. On the worker, the `foreman` step reads it, to
install the foreman ([§The foreman step](#the-foreman-step)).
The projection holds no secret material, and never appears in an argument, a
plan or a log.
`release` is the release factory.json pins, which the CLI/pin match guard makes
the running one's. No other factory-wide reference is projected: the worker
reads its Tailscale key only at first boot, through Terraform, and the
operator's Tailscale admin client, `tailscale.admin_client_secret`, never
reaches a worker
([secrets §The Tailscale admin client](secrets.md#the-tailscale-admin-client)).
A worker's own repository manifest and dispatch travel in their own documents
([repositories](repositories.md), [dispatch](dispatch.md)); the foreman's
`repositories` only tell it where each is placed.

Its text is canonical: keys in this order, two-space indented, one final
newline. `host apply` refuses any other text, so the file it keeps has exactly
the SHA-256 the CLI computes for it.

Its *control-plane part* (`controlPlaneProjection`) is the projection without
`credentials`, `log_archive` and `foreman`: what a projection was before
credential references, and all the control plane installs from. The
control-plane plan digests only that part
([control plane §Planned state](control-plane.md#planned-state)), and `host
inspect` reports its digest apart from the file's, so adding, changing or
removing a credential reference, turning the log archive on or off, adding,
removing or changing a host the foreman reads, changing the foreman's
dispatch settings, its public settings or its operators, or placing a
repository elsewhere, plans no Paseo change.
`status` still compares the whole file's digest: a changed reference, the
archive turned on or off, or a host added or removed, the foreman's dispatch
settings changed or a placement changed (which changes the foreman's host's
projection alone, every other host's staying byte for byte the same) is
a configuration apply has not delivered yet, which the workers stage installs.

There is one projection per host, built from factory.json's host as it
stands, and its delivered references from the instance's `credentials`: the workers stage sends the ones `projectHosts` builds from the
instance itself, the control-plane stage installs Paseo from it, and plan and
`status` compare its digest with the one `host inspect` reports
([status §Readiness](status.md#readiness),
[control plane §Planned state](control-plane.md#planned-state)); those
build it with `projectHost` from the host they took from factory.json's
`hosts`. So after a successful apply the next plan finds the worker's
configuration current and `status` finds it ready. The types do not prevent a
narrower projection, one built from a host key alone without the Paseo secret
reference (a defect of release 0.0.1, fixed in 0.0.2): the
instance-taking `projectHosts` keeps the workers stage's caller from holding
one, and the pipeline test catches any stage that drifts from the others: it
applies to a host with a Paseo password reference, checks that `host apply`
and the Paseo install both received the projection with the reference, and
then expects the next plan to find no change and `status` to find the host
ready.

### `host apply` on the worker

```text
fffactory host apply
```

No arguments: the activator passes none. In order, it:

1. **Refuses, changing nothing**, unless it runs as root (`not_root`) and takes
   the **install lock** (`busy`): an exclusive `flock(2)` on
   `/run/fffactory-host-apply.lock` (0600), taken without waiting and held until
   it ends (`host/install-lock.ts`). The kernel releases it when `host apply`
   exits, however it ends, and the file is opened close-on-exec, so no step
   inherits it. The operator's factory lock serializes operations, but an
   activation timeout, a dropped connection or an interrupted `fffactory apply`
   stops only the operator's `ssh`: `host apply` runs on, since it has no
   terminal to hang up, and a rerun must not start a second install beside it.
   Then it refuses unless standard
   input is a canonical host projection of at most 64 KiB
   (`invalid_configuration`), the projection's hostname is this worker's OS
   hostname, compared without case (`other_host`), its release is this
   executable's (`release_mismatch`), that release is unpacked under
   `/opt/fffactory/releases` with the activator's marker
   (`release_missing`), bootstrap has finished (`bootstrap_incomplete`), and
   the base is Amazon Linux 2023 (`unsupported_base`).
2. **Records the install as running** in `/var/lib/fffactory/last-apply.json`
   (0644), every step `not_run`.
3. **Keeps the projection** as `/var/lib/fffactory/host.json` (0644), written
   to a flushed private copy renamed into place.
4. **Makes the release active**: a new symbolic link `releases/<version>`
   renamed over `/opt/fffactory/current`, so the link is never absent or half
   made. From here the requested release is active, healthy or not.
5. **Runs the install steps** in order, in this one process: `packages`,
   `user`, `systemd`, `harness`, `plugins`, `credentials`, `collector`,
   `foreman` (`INSTALL_STEPS`, `domain/installation.ts`). The first four run `/bin/bash <release>/steps/<name>.sh` as
   root with their own timeouts and only `PATH`, `HOME=/root`, `LANG` and its
   inputs in the environment: `FFFACTORY_RELEASE`, `FFFACTORY_STEPS` (the
   release's steps directory, holding the pins and plugin manifest),
   `FFFACTORY_STATE`, `FFFACTORY_HOSTNAME`, `FFFACTORY_FACTORY_ID` and
   `FFFACTORY_HOST_KEY`. A step's standard output and error go straight to
   `/var/log/fffactory/<step>.log` (truncated, 0644, readable by
   `fffactory-admin`) as it runs, never to the document, so a step that hangs
   or a `host apply` that is killed still leaves what it printed; a last line
   `--- fffactory: step <name> succeeded` (or `failed: <reason>`) ends it. A
   log that cannot be opened fails its step without running it. The record is
   rewritten after each step. It **stops at the first step that fails** (a
   non-zero exit, its timeout, or bash missing or not starting); the later
   steps stay `not_run`. Nothing waits for or polls a marker file: the process
   orders the steps. The `plugins`, `credentials`, `collector` and `foreman`
   steps run in TypeScript inside the same install lock and record, each with
   its own command budget and log: `plugins` as described below, `credentials`
   as [credential delivery](credential-delivery.md) describes, given the
   projection's `credentials` references, `collector` as
   [below](#the-collector-step), given its `log_archive`, and `foreman` as
   [below](#the-foreman-step), given its `foreman`.
6. **Verifies**, once every step succeeded: the verifiers of `host verify`, in
   process ([verify](#verify)), within `VERIFY_TIMEOUT_MS` (5 minutes);
   verification that takes longer fails the install.
7. **Records and prints** the final record: `succeeded` when every step
   succeeded and every check passed (enrollment pending or not), else
   `failed`. Exit 0 for `succeeded`, 1 otherwise.

Anything that fails after the install is recorded as running, outside a
step's own exit (a record, configuration or link it cannot write, such as a
directory where `/opt/fffactory/current` belongs, or verification past its
bound), fails the install: `failure` names what it was doing and the error
code, the record is kept as far as it can be, and it is printed all the same,
so the CLI always gets a document.

A `host apply` sent SIGINT, SIGTERM or SIGHUP, such as by a shutdown, stops
its running step and then exits at once with 128 plus the signal's number,
never waiting for the install to finish
([plan and apply §Interruption](plan-apply.md#interruption)): its record may
stay `running`, which `status` reports as an install that has not finished
([status §Readiness](status.md#readiness)).

The shell steps (`assets/steps/`) are v1's development-environment and
agent-harness setup scripts, wrapped (D3; the originals were deleted in
v2's E2 epic): split into install steps, taking
their inputs from the environment above, without their marker waits and state
records. Each is idempotent, so a rerun repairs what a failed run left. A
failed install leaves the requested release active and unhealthy; `status`
reports it and the next apply repairs it. Nothing on this path uses SSM.

| Step | Does |
| --- | --- |
| `packages` | Amazon Linux packages (Git, Git LFS, GCC, Make, jq, Node 22 and npm, Python 3.11, ...), Node 22 as the default, the GitHub CLI, and a checksum-verified ripgrep, just and pnpm (pnpm's native binary, `@pnpm/exe.linux-x64`) in `/usr/local/bin`: each at the version `packages.sh` pins, downloaded only from its pinned upstream URL and checked against its pinned sha256 before anything is installed, a mismatch failing the step, and skipped when its `--version` already reports the pin. |
| `user` | The runtime account's `/workspace` directories, private `.codex` and `.claude`, login profile, npm prefix, and the system's Git defaults. |
| `systemd` | `tailscaled.service` enabled and active. |
| `harness` | Codex's system requirements, then Codex and Claude Code for `factory` at the versions and npm integrity values `versions.env` pins ([Agent pins](#agent-pins)). |
| `plugins` | The Claude Code plugins `plugins.json` pins (FFFlow, `fff@ffflow` 0.5.0), from marketplace checkouts at their pinned revisions; undeclared ones removed. |
| `credentials` | The API credentials delivered to the host, read from Secrets Manager with the instance role and written to each tool's own store, the material only on standard input; Claude Code's managed settings composed from what fffactory needs (the API key helper while Anthropic is delivered, `cleanupPeriodDays: 3650` while the projection carries `log_archive`), removed when it needs neither only while they are fffactory's own; Claude Code's key file removed when Anthropic is not delivered ([credential delivery](credential-delivery.md)). |
| `collector` | With the projection's `log_archive`, the log archive's collector configured and its timer enabled; without it, the collector removed, its state kept ([§The collector step](#the-collector-step)). |
| `foreman` | With the projection's `foreman`, on the foreman's host alone, the foreman configured and its service restarted and healthy; without it, the service and its configuration removed ([§The foreman step](#the-foreman-step)). |

### The collector step

`src/host/collector-step.ts` implements the `collector` step, after
`credentials` (2 minutes), from what `src/domain/collector-installation.ts`
defines. It installs the log archive's collector
([collector](collector.md), [§collect](#collect)) and never runs it: it
starts no collection, asks systemd nothing about one and waits for no upload,
so the collector's runtime health is never the install's
([plan and apply §The workers stage](plan-apply.md#the-workers-stage)).

With `log_archive` in the projection, in order:

1. `/etc/fffactory/collector.json` (`COLLECTOR_CONFIGURATION`): `format` 1,
   the projection's `factory_id` and `host_key`, and `log_archive`'s `bucket`
   and `region` ([collector §Credentials and publishing](collector.md#credentials-and-publishing)),
   with one final newline.
2. `/etc/systemd/system/fffactory-collector.service` and
   `fffactory-collector.timer`, the text below.
3. `systemctl daemon-reload`, then `systemctl enable --now
   fffactory-collector.timer`.

Without it, on a worker where any of those three files is present: `systemctl
disable --now fffactory-collector.timer` while the timer's unit file is there,
`systemctl stop fffactory-collector.service` (a run under way is stopped; a run
is crash-safe, [collector §Run](collector.md#run)) while the service's is, then
the configuration and both units removed and, if a unit was there, `systemctl
daemon-reload`. The collector's state directory, `/var/lib/fffactory-collector`,
stays. On a worker where none is present, as on one that never had the
collector, the step changes nothing and runs nothing.

Every file is root's, 0644, written whole or not at all (a flushed copy renamed
over it) in a 0755 directory, so `factory` reads the configuration and changes
none of them. Rewriting identical files and repeating the commands converges, so
a rerun repairs what a failed one left. `systemctl` runs as `/usr/bin/systemctl`
with only `PATH` and `LANG`, each command within 60 s
(`COLLECTOR_COMMAND_TIMEOUT_MS`) and what is left of the step's budget, its own
output into the step's log. A file it cannot write, remove or look at, or a
`systemctl` that exits non-zero, times out or does not start, fails the step
(`writing <path> failed (<code>)`, `systemctl daemon-reload exited with status
1`, ...) and stops the steps there; the step logs its own lines, never a value
of the configuration.

The service (`collectorServiceUnit`), as on a Paseo worker:

```ini
[Unit]
Description=fffactory log archive collector: one collection run

[Service]
Type=oneshot
User=factory
Group=factory
ExecStart=/opt/fffactory/current/bin/fffactory host collect --once
StateDirectory=fffactory-collector
StateDirectoryMode=0700
Environment=AWS_CONFIG_FILE=/dev/null
Environment=AWS_SHARED_CREDENTIALS_FILE=/dev/null
Environment=AWS_IGNORE_CONFIGURED_ENDPOINT_URLS=true
UnsetEnvironment=AWS_EC2_METADATA_SERVICE_ENDPOINT AWS_EC2_METADATA_SERVICE_ENDPOINT_MODE ... AWS_ROLE_ARN
ProtectSystem=strict
ProtectHome=read-only
NoNewPrivileges=true
PrivateTmp=true
InaccessiblePaths=-/home/factory/.claude/.credentials.json
InaccessiblePaths=-/home/factory/.claude/.session_ingress_token
InaccessiblePaths=-/home/factory/.claude.json
InaccessiblePaths=-/home/factory/.claude.json.backup
InaccessiblePaths=-/home/factory/.config/fffactory
InaccessiblePaths=-/home/factory/.config/gh
InaccessiblePaths=-/home/factory/.codex
InaccessiblePaths=-/home/factory/.aws
InaccessiblePaths=-/home/factory/.ssh
InaccessiblePaths=-/home/factory/.git-credentials
InaccessiblePaths=-/home/factory/.paseo/config.json
MemoryHigh=384M
MemoryMax=512M
CPUQuota=50%
CPUWeight=20
TasksMax=64
Nice=10
IOSchedulingClass=idle
TimeoutStartSec=55s
TimeoutStopSec=20s
```

- It runs the active release's executable, so an upgrade needs no restart, as
  `factory`, whose Claude files it reads; `StateDirectory` creates
  `/var/lib/fffactory-collector` (`COLLECTOR_STATE`, [collector §Run](collector.md#run))
  for `factory`, private.
- **No tie to Paseo.** Neither unit names `paseo.service`, and the service has
  no `Requires`, `Requisite`, `BindsTo`, `PartOf`, `After` or `Wants` at all
  and no `[Install]`: the timer alone starts it. Paseo's restarts never reach
  it, and it never holds Paseo up.
- **Sandboxed**: the file system read-only but for its state directory, home
  directories read-only, no privilege gain, a private `/tmp`.
- **No credentials.** `factory`'s credential stores are inaccessible to it,
  then the execution backend's private files (`collectorInaccessible`):
  Claude's credentials, session token and `~/.claude.json`, the Anthropic key
  directory and GitHub's and Codex's stores
  ([credential delivery](credential-delivery.md)), `~/.aws`, `~/.ssh` and
  `~/.git-credentials`, then the files the backend's layout declares private
  ([execution backend §Layout](execution-backend.md#layout)), Paseo's
  `config.json` on a Paseo worker. `host apply` takes them from the layout of
  the backend the worker's one selection point chooses. The collector never reads
  them (it never collects them, [collector §Sources](collector.md#sources)),
  so a defect or a compromised dependency in it cannot read them either. Each
  is optional (`-`), so a worker without one still starts the run, and none is,
  or lies above, what a run needs: `/etc/fffactory/collector.json`, the
  releases and their `steps/versions.env`, its state directory, and `~/.claude`
  with its collected directories.
- **Bounded**: memory (`MemoryHigh`, `MemoryMax`), half a CPU at a fifth of
  the default weight (`CPUWeight=20`) and a lower priority, 64 tasks, idle
  I/O, and 55 s a run, above its own 40 s time budget
  ([collector §Budgets](collector.md#budgets)), so it yields to the agents. That
  budget only bounds when the last upload starts: opening the archive and the
  last blob, journal and heartbeat puts, each under its 10 s deadline, can take a
  slow run past 55 s, when systemd kills it before its heartbeat (crash-safe; the
  failure shows only in the journal). The
  memory, task, CPU-weight and time limits are provisional until measured on a
  worker (`TODO(re-evaluate when measured on Acceptance)` at
  `COLLECTOR_LIMITS`).
- **Stops in 20 s** (`TimeoutStopSec`): systemd kills a run that has not ended
  20 s after it is asked to stop, and waits as long again for survivors of that
  kill, so the removal's `systemctl stop` returns within its 60 s command
  deadline (systemd's default is 90 s).
- **AWS settings.** `factory`'s `~/.aws` is the agents' to write: the SDK reads
  neither its config nor its credentials file (`/dev/null` for both) and
  ignores configured endpoints, and `UnsetEnvironment` drops any AWS setting
  the service manager could pass (`INHERITED_AWS_SETTINGS`: instance
  metadata's endpoint and mode, every `AWS_ENDPOINT_URL*`, FIPS and dual-stack,
  profile, Region, keys, container and web-identity credentials). So neither an
  agent nor the manager's environment can redirect the collector's instance
  metadata, STS or S3 calls, or break them.

The timer (`COLLECTOR_TIMER_UNIT`):

```ini
[Unit]
Description=Run the fffactory log archive collector about once a minute

[Timer]
OnBootSec=60s
OnUnitInactiveSec=60s
AccuracySec=5s
Unit=fffactory-collector.service

[Install]
WantedBy=timers.target
```

A minute after boot, then a minute after each run ends; systemd never starts a
run while one is active.

Tests: `tests/domain/collector-installation.test.ts` reads every directive
above from the unit text, a backend's private files hidden after the credential
stores, and finds no tie to any unit;
`tests/host/collector-step.test.ts` runs the step over a worker in a temporary
directory with a scripted `systemctl` (installing, the private files it is
given hidden last, a rerun, removing with the state kept, a worker that never
had it, every failure), and runs the AWS SDK
under the service's environment, assembled from the unit text by systemd's
rules, against a `~/.aws` and inherited settings pointing elsewhere, sending
nothing (`tests/support/aws-endpoint-probe-main.ts`); `tests/host/apply.test.ts`
runs it after `credentials`, before `foreman`, inside `host apply` and its
record; `tests/host/verify.test.ts`
finds `host verify` the same with the collector installed and failing.

### The foreman step

`src/host/foreman-step.ts` implements the `foreman` step, last of the install
steps (3 minutes), from what `src/domain/foreman-installation.ts` defines. It
installs the foreman's MCP server ([§foreman serve](#foreman-serve),
[foreman §The MCP surface](foreman.md#the-mcp-surface)) on the host
factory.json places the foreman on, whatever `foreman.dispatch.enabled` says,
and on no other host, with its tick's service and timer
([foreman §The tick](foreman.md#the-tick)), which it never enables or starts
(removing them, it disables the timer).
Unlike the collector's, the server's health is the install's.

With `foreman` in the projection, in order:

1. `/etc/fffactory/foreman.json` (`FOREMAN_CONFIGURATION`): the foreman's
   configuration ([foreman §Its configuration](foreman.md#its-configuration)),
   from the projection alone (`foremanConfigurationOf`): its `factory_id` and
   `host_key`, `foreman.public` and `foreman.operators` when the projection
   carries them,
   `foreman.dispatch` as the projection carries it,
   `foreman.repositories` and `foreman.targets`, written by
   `foremanConfigurationText`, one final newline. It is made only as the
   foreman reads it back (`parseForemanConfiguration`): a target without
   `lanes`, a public identity without its client secret's reference, the
   foreman's own host not among its targets, a host named twice, a
   repository carried twice, or a target placing one twice or one not carried
   fails the step before anything changes (`the foreman's
   target KEY has no lanes`, `the foreman's public identity has no client
   secret`, `the foreman's configuration would be invalid: PROBLEM`). It holds
   ARNs, never a secret value, and never a public foreman's certificate. A
   public foreman has the same service, restarted, and its health asked on
   its private address too (5 below).
2. `/etc/systemd/system/fffactory-foreman.service`, the text below.
3. With `foreman.dispatch.interval` in the configuration, the tick's units
   (`foremanTickUnitsOf`), the texts below:
   `/etc/systemd/system/fffactory-foreman-tick.service`, then
   `/etc/systemd/system/fffactory-foreman-tick.timer`, its `OnUnitInactiveSec`
   the interval verbatim. With an interval, the step never enables, starts or
   otherwise names the timer to systemd: `daemon-reload` below loads it, and
   `dispatch reconcile` enables it
   ([dispatch trigger §The foreman's tick timer](dispatch-trigger.md#the-foremans-tick-timer)).
   A changed interval on a host whose timer is enabled needs no restart: the
   reload has systemd re-read the timer, and a waiting timer recomputes its
   next run from the new `OnUnitInactiveSec`. Without one, the tick's units
   are removed as below, the timer disabled first (`systemctl disable --now`)
   while its unit file is there, so no tick runs from a timer it no longer
   has.
4. `systemctl daemon-reload`, `systemctl enable fffactory-foreman.service`,
   then `systemctl restart fffactory-foreman.service`: every activation
   restarts it, so a new release serves at once on its own binary, and a
   changed configuration, which the server reads once at its start, is read.
5. The service healthy: the host's tailnet IPv4 address asked of tailscaled
   (`tailscale ip -4`, as the server asks it), then `GET
   http://<tailnet IPv4>:6768/health` with `/usr/bin/curl` until it answers
   `200` with `ok`, each request within 5 s, a refused connection or an HTTP
   error retried every second, all within 60 s
   (`FOREMAN_HEALTH_DEADLINE_MS`) and what is left of the step's budget,
   never through a proxy and with only `PATH` and `LANG` in its environment.
   For a public foreman, then, the host's private address asked of instance
   metadata as the server asks it
   ([foreman §The public listener](foreman.md#the-public-listener)), and `GET
   http://<private IPv4>:6769/health` the same way, within 60 s of its own
   and what is left of the budget. Then `systemctl is-active --quiet
   fffactory-foreman.service` must succeed.

Without it, on a host where any of its files is present: `systemctl disable
--now fffactory-foreman-tick.timer` while the timer's unit file is there (a
tick in flight finishes), then `systemctl disable --now
fffactory-foreman.service` while its unit file is there, then the
configuration and every unit removed and, if any unit was there, `systemctl
daemon-reload`. On a host where neither is, as on one that never had the
foreman, the step changes nothing and runs nothing. So moving the foreman to
another host removes it from the old one and installs it on the new one, each
in its own host's install.

Files are written and `systemctl` runs as in [the collector
step](#the-collector-step): root's, 0644, whole or not at all, in a 0755
directory; `/usr/bin/systemctl` with only `PATH` and `LANG`, each command
within 60 s (`FOREMAN_COMMAND_TIMEOUT_MS`) and what is left of the step's
budget, its own output into the step's log; the step's own lines name no
configuration value and no address. A failure fails the step and stops the
steps there: `writing <path> failed (<code>)`, `systemctl restart
fffactory-foreman.service exited with status 1`, `the foreman's health could
not be checked: <tailscaled's reason>`, `curl could not be started (ENOENT)`,
`the foreman's health endpoint did not answer ok on the tailnet address within
60 s`, for a public foreman `the foreman's health could not be checked:
<instance metadata's reason>` or `the foreman's health endpoint did not answer
ok on the private address within 60 s`, or `fffactory-foreman.service is not
active`. Its last line says where it answered: `foreman:
fffactory-foreman.service active, its health endpoint answering on the tailnet
address`, or, public, `on the tailnet and private addresses`. A failed install leaves
the service as far as the step got; the next apply's rerun repairs it.

The service (`FOREMAN_SERVICE_UNIT`):

```ini
[Unit]
Description=fffactory foreman: the factory's MCP on the tailnet
Wants=network-online.target
After=network-online.target tailscaled.service
StartLimitIntervalSec=0

[Service]
Type=simple
User=factory
Group=factory
ExecStart=/opt/fffactory/current/bin/fffactory host foreman serve
UnsetEnvironment=FASTMCP_TRANSPORT FASTMCP_PORT FASTMCP_ENDPOINT FASTMCP_BASE_PATH FASTMCP_STATELESS FASTMCP_HOST
SuccessExitStatus=143
Restart=on-failure
RestartSec=5s
TimeoutStopSec=20s
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
```

- It runs the active release's executable as `factory`, never root
  ([§foreman serve](#foreman-serve)), and is enabled, so a reboot starts it.
- **After tailscaled**, whose address it listens on. One that cannot start (no
  tailnet address yet, its port taken) exits 1 and is restarted 5 s later,
  without systemd ever giving up (`StartLimitIntervalSec=0`).
- **Stopped by SIGTERM**, systemd's default, on which the CLI exits 143
  ([plan and apply §Interruption](plan-apply.md#interruption)): that exit is a
  success, so a stop or restart never marks it failed. systemd kills it 20 s
  after asking (`TimeoutStopSec`) and waits as long again for survivors, so a
  restart or removal returns within its 60 s command deadline.
- **No fastmcp setting from the environment.** The unit sets no environment,
  and `UnsetEnvironment` drops each setting fastmcp reads from it
  (`FOREMAN_INHERITED_SETTINGS`), should the service manager pass one: the
  server gives fastmcp its transport, address, port and endpoint itself.
- **No tie to Paseo.** It names no Paseo unit and has no `Requires`,
  `Requisite`, `BindsTo` or `PartOf`: Paseo's restarts never reach it.
- Its health is not `host verify`'s, and it is not among the services a worker
  reports (`WORKER_SERVICES`); apply's verification of what it reads is
  [plan and apply §Verifying the foreman](plan-apply.md#verifying-the-foreman)'s,
  through [foreman inspect](#foreman-inspect).

The tick's service (`FOREMAN_TICK_SERVICE_UNIT`):

```ini
[Unit]
Description=fffactory foreman: one dispatch tick across the factory's targets
Wants=network-online.target
After=network-online.target tailscaled.service

[Service]
Type=oneshot
User=factory
Group=factory
WorkingDirectory=~
Environment=PATH=/home/factory/.local/bin:/usr/local/bin:/usr/bin:/bin
ExecStart=/opt/fffactory/current/bin/fffactory host foreman tick
TimeoutStartSec=2h
StateDirectory=fffactory-foreman-tick
StateDirectoryMode=0755
NoNewPrivileges=true
PrivateTmp=true
```

The tick's timer (`foremanTickTimerUnit`), for an interval of `15min`:

```ini
[Unit]
Description=Run the fffactory foreman's dispatch tick

[Timer]
OnActiveSec=60s
OnUnitInactiveSec=15min
Unit=fffactory-foreman-tick.service

[Install]
WantedBy=timers.target
```

- The service runs the active release's `host foreman tick` once, as
  `factory`, from its home ([§foreman tick](#foreman-tick)). A oneshot never
  runs twice at once, so ticks never overlap; a hung or failed tick never
  reaches the foreman's server, nor a restart of the server a tick.
- **`factory`'s PATH**, its own tools first (`RUNTIME_PATH`), the one
  `paseo.service` gives Paseo's daemon and so every agent it launches, where
  the dispatch skill of a release before the cutover ran its tick: systemd's
  default PATH for a service lacks `~/.local/bin`, so the tick finds `gh`,
  `git` and the repository programs as that one did.
- **Stopped once it overruns 2 h** (`TimeoutStartSec`,
  `FOREMAN_TICK_TIMEOUT`). A oneshot has no start timeout by default, and
  the timer counts the interval from the last tick's end, so one hung tick
  would block every later one. Each of the tick's commands has its own
  deadline, 15 minutes at most (a preparation, a launch, a GitHub or Git
  command), and a healthy tick takes minutes; 2 h leaves room for several
  such deadlines back to back, while a hung tick costs at most a twelfth of
  the longest interval (24h). systemd stops it as it stops any unit, its
  locks released with its process; the service fails, and `last-tick.json`
  keeps the tick before.
- Its `StateDirectory`, `/var/lib/fffactory-foreman-tick`, is `factory`'s,
  0755, holding the last tick's record
  ([foreman §The last tick](foreman.md#the-last-tick)).
- It has no `[Install]`: the timer starts it. Like the server, it names no
  Paseo unit and has no `Requires`, `Requisite`, `BindsTo` or `PartOf`.
- The timer starts the first tick 60 s after it is enabled, or after a boot
  with it enabled (`OnActiveSec`), then each tick the interval after the last
  one ended (`OnUnitInactiveSec`). Nothing else schedules it.

Tests: `tests/domain/foreman-installation.test.ts` reads every directive above
from the units' text, the tick's from its interval and none without one (its
PATH `RUNTIME_PATH`, which `tests/assets/steps/steps.test.ts` holds equal to
`paseo.service`'s), and
makes the configuration from the foreman's host's
projection, its placed repositories and each target's keys with it, read back
by the foreman's own parser, none on another host and none from targets the
foreman could not read, nor from a target naming a repository not carried or
one carried twice, nor from a public identity without its client secret's
reference, and carries a public foreman's settings as told, its certificate
never, and the foreman's operators as told, the configuration without them
what it was; `tests/host/foreman-step.test.ts`
runs the step over a worker in a temporary directory with a scripted
`systemctl`, `tailscale` and `curl` (installing, the tick's units written and
the timer never named to systemd, a changed interval rewriting the timer, no
interval removing them with the timer disabled first, a rerun restarting, the
health wait within the budget, removing every unit with the timer disabled
first, tick units left alone removed, a host that never had it, every failure,
the log free of configuration values, a public foreman's settings in its
configuration and none in its log, nor either address or instance metadata's
token, its health asked on the private address after the tailnet's, either
failing the step, one without its client secret installing nothing), and runs the health check's own `curl`
command against a loopback stand-in that answers `ok` only after failing, and
against nothing listening; `tests/host/apply.test.ts` runs it last inside
`host apply` and its record, an unhealthy service failing the install before
verification.

### Agent pins

`steps/versions.env` pins Codex 0.163.0 and Claude Code 2.1.337, each with its
npm registry integrity value. The Claude Code pin moves with the Paseo pin,
whose agent tools need Claude Code 2.1.326 or later, in the same release; the
workers stage installs it before the control-plane stage installs Paseo
([control plane §The Paseo pin](control-plane.md#the-paseo-pin)). The `harness`
step downloads each package with `npm pack` as `factory`, refuses one whose
integrity differs from its pin, and installs both into `factory`'s npm prefix;
agents already reporting their pins are left alone. Readiness's `agents` check
compares the same pins ([readiness](readiness.md)).

Before installing, on every worker and whether or not any credential is
delivered, the step writes `/etc/codex/requirements.toml`, root:root 0644 in a
root:root 0755 `/etc/codex`, with exactly:

```toml
cli_auth_credentials_store = "file"
check_for_update_on_startup = false
[features]
daemon_auto_start = false
```

Codex enforces its requirements file on every process, `codex app-server`
(Paseo's launch path) included: neither `factory`'s `~/.codex/config.toml` nor
`-c` overrides it, and `factory` cannot write it. Codex 0.163.0 turns
`daemon_auto_start` on by default: a persistent server that keeps stale keys
across sessions and carries an auto-updater that could move it off the pin.
The file turns that off, stops the update check, and keeps credentials in the
file store, since a headless worker has no keyring. The step writes it whole
beside the target and renames it over whatever was there, resetting the
directory's owner and mode, so a rerun leaves the same bytes. It holds no
trust entries and no credential.

### Plugin installation

`src/host/plugins.ts` implements the `plugins` step and the read-only plugin
verifier; `plugin-manifest.ts` validates the release's `steps/plugins.json`.
The manifest keeps exact semver versions and full Git commit SHAs, unique
plugin IDs and marketplace names, safe relative paths, GitHub sources only,
and no Codex plugins. Invalid or unreadable metadata fails before mutations.
The release pins one plugin: FFFlow, `fff@ffflow` 0.5.0 from `zerotechdebt/ffflow`
commit `1b3504c1da891b11bb9cc93b7c66aa21ebb457cf`, at path `plugin`. That
commit's catalog also lists `ppp`, which is undeclared and so not installed.

The marketplace catalog supplies the marketplace name and the plugin's source
path. Its catalog version and any per-entry version are not the plugin pin:
`<plugin path>/.claude-plugin/plugin.json` supplies the authoritative plugin
name and version. Both catalog formats, with or without per-entry versions,
are supported. Multiple plugins may be listed in the catalog; only declared
plugins are installed.

Verification requires a clean marketplace checkout at the exact pinned SHA,
the declared catalog mapping and plugin manifest, the directory marketplace
registration, exactly one enabled user-scope installation at its expected
cache path, an installed registry entry recording the pinned SHA, and content
identical to the pinned source. Undeclared user plugins or marketplaces fail
verification. Verification never installs, removes or fetches anything.

Claude Code's built-in plugins, whose ID's marketplace part is `builtin`
(`cc-plugin-agents-md@builtin`), ship with Claude Code itself: they appear in
`claude plugin list` at user scope with no install path and no `builtin`
marketplace, and cannot be uninstalled. They are not fffactory's to manage:
verification does not count them as undeclared, installation never removes
them, and a release cannot pin one (the manifest rejects marketplace
`builtin`).

Installation removes undeclared user plugins and marketplaces, leaves matching
pins alone, and repairs drift by cloning the declared upstream repository,
checking out its pinned commit detached, validating its metadata, and installing
from that local marketplace. It verifies the result before succeeding. Project
scope plugins are left alone. Failed inspection or commands fail the step;
untrusted names are validated before being used as removal paths.

Git, Claude and content comparison run as `factory` with `runuser` and `env -i`.
Root directory creation and cache cleanup use fixed tools and rooted paths.
One deadline bounds all commands in each install or verification operation;
mutation output streams to the step log and inspection output stays private.
This step runs inside `host apply`'s existing lock; no new mutating CLI is exposed.
Tests: `tests/host/plugins.test.ts`, the native step cases in
`tests/host/apply.test.ts`, and `tests/host/verify.test.ts`.

### Document, protocol version 2

`host apply` prints its record, which is also what it keeps:

```json
{
  "protocol_version": 2,
  "hostname": "fff-aaaa1111-builder-1",
  "state": "failed",
  "release": "0.3.0",
  "configuration_sha256": "<64 hex digits>",
  "started_at": "2026-09-30T12:00:00.000Z",
  "finished_at": "2026-09-30T12:04:00.000Z",
  "steps": [
    { "name": "packages", "status": "succeeded", "reason": null },
    { "name": "user", "status": "succeeded", "reason": null },
    { "name": "systemd", "status": "succeeded", "reason": null },
    { "name": "harness", "status": "failed", "reason": "exited with status 1" },
    { "name": "plugins", "status": "not_run", "reason": null },
    { "name": "credentials", "status": "not_run", "reason": null }
  ],
  "verification": null,
  "failure": null
}
```

A refusal is `{"protocol_version", "hostname", "state": "refused", "reason",
"message"}`, with one of the reasons above. `reason` is given exactly for a
failed step, in fffactory's own words; `failure` is null unless the install
failed outside its steps and checks, and a record without it reads as null.
Keys keep these orders (`hostApplyJson`).

### The CLI side

| Result | Worker outcome |
| --- | --- |
| The worker is not found in the tailnet ([Finding the worker](#finding-the-worker)) | skipped, with status's next action, ending "then rerun `fffactory apply`."; a worker whose machine this apply created is waited for while it is missing, offline or lists no SSH host key ([plan-apply §Waiting for a new worker](plan-apply.md#waiting-for-a-new-worker)) |
| The upload: `unreachable`, `timed_out`, `access_denied`, `host_key_mismatch`, `client_missing` | skipped |
| The upload: `dd` exits non-zero, or ssh does not start | failed |
| A document whose `hostname` is not the worker's (compared without case), or a record of another release than the one installed | failed: nothing else in it is trusted |
| The activation: a document `succeeded` | installed, with its verification |
| A document `failed` | failed: the failed step and its reason, and how to read its log (`tailscale ssh fffactory-admin@<host> cat /var/log/fffactory/<step>.log`); or its `failure`, the release possibly active but unhealthy; or the failed checks |
| A document `refused` for `bootstrap_incomplete` | skipped: wait for the first boot; a worker this apply created is activated again until its bootstrap finishes, or fails at the first boot deadline |
| A document `refused` for `busy` | skipped: "An install is still running on HOST"; wait for it to finish, then rerun `fffactory apply` |
| Any other refusal, a `running` record, or `succeeded` without verification | failed |
| No document: by the activator's exit status (64 arguments, 65 digest or content, 75 another activation, 77 not root, 127 no activator or sudo, 1 sudo refused) | failed |
| Another major version, or output that is not a document (never quoted) | failed |
| The activation times out, or the connection drops | failed: the worker may still be installing; wait for that install to finish (`fffactory status` shows its record), then rerun `fffactory apply`, which skips the worker while it runs |

A skip leaves the rollout going; a failure stops it before the next worker,
except a new worker's first boot not finishing in time, on which no install
step ran.

## verify

```text
fffactory host verify --json
```

The fixed TypeScript verifiers (`host/verify.ts`) and the enrollment checks
([readiness](readiness.md)). They check the runtime account's own tools and
credentials, so they need root: `host apply` runs them in process after its
steps, since only the activator gives root, and `host verify` run without root
refuses (exit 1). They change nothing and never echo what a tool printed.

### Document, protocol version 2

```json
{
  "protocol_version": 2,
  "hostname": "fff-aaaa1111-builder-1",
  "verified_at": "2026-09-30T12:09:00.000Z",
  "checks": [
    { "id": "factory_account", "status": "passed", "summary": "The factory account exists" },
    { "id": "toolchain", "status": "passed", "summary": "Every development tool runs, with Node 22 by default" }
  ],
  "enrollment": [
    { "id": "github", "state": "enrolled" },
    { "id": "openai", "state": "pending" },
    { "id": "anthropic", "state": "pending" }
  ]
}
```

`checks[].status` is `passed` or `failed`; `enrollment[].state` is
`enrolled`, `pending` or `unknown`, for the accounts `github`, `openai` and
`anthropic`. Summaries are fffactory's own printable one-line text. The
document carries states only, never instructions: the CLI names each
account's next action itself, from its `id`, the hostname the CLI resolved and
the accounts the CLI's factory.json delivers to the host
([readiness §Enrollment](readiness.md#enrollment)), and ignores anything else
a worker sends with an account. So a compromised worker cannot put a command
in front of the operator.

## work inspect

```text
sudo -n /usr/local/libexec/fffactory-activate work inspect
```

What terminate destroys with a running worker's root volume, read just before
it does ([worker lifecycle §Gates (terminate)](worker-lifecycle.md#gates-terminate)).
The repository result (`host repositories --json`) is the last
synchronization's, so work made after it, such as an untracked file in a
checkout that synchronized cleanly, is only seen here.

The activator accepts exactly `work inspect`, takes its lock (exit 75 while
another activation or host reconciliation holds it), and replaces itself with
the active root-owned release's `fffactory host work inspect` in a clean
environment (exit 65 without one). An activator from before this operation
refuses it as a usage error, exit 64: a worker's activator is installed at its
first boot and never updated ([worker bootstrap §Activator](worker-bootstrap.md#activator)).
`host work inspect` refuses unless it runs as root, then reads as the runtime
account `factory`, which owns the checkouts.

### What it reads

1. **Working trees.** Every directory holding a `.git` (a directory or a
   file) under `/workspace/repos`, at most 4 levels down, then under each of
   the execution backend's workspace roots, at the depth its layout gives, in
   its order ([execution backend §Layout](execution-backend.md#layout)): on a
   Paseo worker, `/home/factory/.paseo/worktrees`, where Paseo creates its
   worktrees ([SDLC §Worktree ownership](../../SDLC.md#worktree-ownership)), at
   most 3 levels down. Nothing below a working tree, and no symbolic link, is
   followed. Directories are listed as root, without reading any file. A
   search root reached through a symbolic link (the root itself or any
   directory above it, such as `/home/factory/.paseo`) is not searched, as
   `sync-repositories.sh` refuses a symlinked repository root. A directory at
   the depth limit that is no working tree but holds directories is not
   searched further: a checkout could be below it (factory.json places
   checkouts at any depth). A directory that is no working tree but looks
   like a bare repository (`HEAD`, `objects/` and `refs/`) is not inspected,
   nor searched: a clone whose remote it is would count commits pushed only
   there as on a remote, though they are lost with the worker. Any of these
   leaves the inspection incomplete, never reads as no work. A symbolic link
   to a directory below a search root, unlike a search root reached through
   one, is not followed and reads as no work: work reachable only through it
   is not inspected. Nothing below a working tree is searched: a repository
   inside a checkout that is not a submodule is seen only as the untracked
   directory `git status` reports there, so anything inside a directory Git
   ignores, a repository included, is not inspected.
2. **Repositories.** For each working tree not already covered by an earlier
   repository, `git worktree list --porcelain -z` names its repository's
   worktrees, wherever they are; an answer that does not list the tree itself
   (Git found a repository in a parent directory) makes it unreadable. `git
   rev-parse --git-common-dir` names the repository's own Git directory. Then,
   once per repository: `git rev-list --count --branches --not --remotes`
   (commits on local branches that no remote-tracking branch holds); when there
   are some, at most 10,000, `git rev-list --branches --not --remotes` and
   `git for-each-ref refs/heads`, naming the first 10 branches whose tip is
   among those commits; and `git stash list` (only counted). "On a remote"
   means held by any remote-tracking ref (`refs/remotes/`), whatever the
   remote's URL: a remote that is a local path counts. Commits reachable only
   from the reflog, a tag or a note are not counted as work.
3. **Worktrees.** For each worktree the repository lists (a bare entry
   skipped): commits reachable from its HEAD that no remote-tracking branch
   holds (`git rev-list --count HEAD_ID --not --remotes`); then, unless Git
   marks it prunable or its directory is gone (`missing`), its own Git
   directory (`git rev-parse --absolute-git-dir`), which must be the
   repository's Git directory or one in its `worktrees/`. Git still lists a
   worktree removed without `git worktree prune` when another repository has
   since been made at its path, and does not mark it prunable; such an entry
   is `unreadable` (only its recorded HEAD counted), and that path is not
   covered by this repository: found under a search root, it is inspected as
   the repository it is. Every other worktree is covered. Then `git status
   --porcelain=v2 --untracked-files=normal --ignore-submodules=none -z`, counted
   as tracked changes (`1`, `2`, `u` entries) and untracked files (`?`), and
   whether that Git directory holds `MERGE_HEAD`, `rebase-merge`,
   `rebase-apply`, `CHERRY_PICK_HEAD` or `REVERT_HEAD`. A `git status` that
   writes anything on standard error makes the worktree `unreadable`, though it
   exits 0: it does so for a directory it could not open (`warning: could not
   open directory`), whose files it does not count. Then `git ls-files -v
   --stage -z` reads the index: an entry Git is told to assume unchanged (a
   lowercase tag) or marked skip-worktree (`S`) whose file is on disk hides an
   edit from `git status`, and makes the worktree `unreadable`. A sparse
   checkout's skip-worktree files, absent from the worktree, are not work.
4. **Submodules.** Each submodule (an index entry of mode `160000`) of a
   worktree inspected in step 3 is a repository of its own, reported after
   the repository holding it, its path the submodule's directory. A directory
   without `.git` that is empty, or no directory, holds nothing to lose; one
   holding files is `unreadable`: `git status` does not report files in a
   submodule's directory that is not populated. A populated one (`.git`
   present) is the submodule's own only when `git rev-parse --show-toplevel
   --git-common-dir` there names that directory and a common Git directory in
   the worktree's own Git directory's `modules/` (absorbed), or its own `.git`
   directory; otherwise (its `.git` leads to another repository, or Git found
   one in a parent directory) it is `unreadable`. Its worktrees are those `git
   worktree list` names there, the first, which Git names by the submodule's
   Git directory, being the submodule's directory itself; it is then inspected
   as in steps 2 and 3, and its own submodules as here. A Git directory in the
   worktree's `modules/` (at most 4 levels down) that no populated submodule
   of it uses, left by `git submodule deinit` or by a branch without the
   submodule, is reported `unreadable` at its path: its commits are not read,
   but would be lost with the worker. Submodules count against the 100
   repositories.

Every Git command runs as `/usr/sbin/runuser -u factory -- /usr/bin/env -i
HOME=/home/factory PATH=/usr/local/bin:/usr/bin:/bin LANG=C LC_ALL=C
GIT_OPTIONAL_LOCKS=0 GIT_TERMINAL_PROMPT=0 git --no-pager -c
core.fsmonitor=false -c filter.lfs.process= -c filter.lfs.clean= -c
filter.lfs.required=false -C DIRECTORY ...`, each within 20 s. It changes
nothing: optional locks off, `git status` neither refreshes nor writes the index
and takes no lock file; nothing fetches, prunes or writes a ref; no fsmonitor
hook runs. Workers install Git LFS system-wide (`git lfs install --system`),
whose clean filter `git status` would run on a file whose stat no longer
matches the index, writing it into `.git/lfs/objects`; the LFS filter is
disabled instead, so Git compares such a file as it is on disk with the
pointer it committed, and it reads as changed: the safe side. An LFS file
whose stat matches the index reads as it is. One is stat-stale when it was
touched since a Git command last refreshed the index, or written within the
same second as the index, as a fresh clone or checkout leaves it until the
next `git status` refreshes it; `git status` as `factory` in that checkout
clears it. A clean filter a repository's own configuration defines under
another name still runs when such a file is compared, as `factory`, the account
that owns the repository and whose configuration defines it: no more trust
than the runtime account already has. No file's content or name reaches the
document, only counts. It starts no Git command 75 s after it started, the
archive's backlog counted within those 75 s
([below](#the-archives-backlog)), so with each command's 20 s it ends within
95 s, inside the CLI's 2 min ([§The CLI side](#the-cli-side)). Nor does it
inspect more
than 100 repositories (submodules among them) or 100 worktrees of one; any of
these, a directory it could not list, a search root reached through a symbolic
link, a directory at the depth limit that holds directories (or, in a Git
directory's `modules/`, at 4 levels down), or a bare repository, leaves it
`complete: false`.

### The archive's backlog

Before any Git command, the worker counts what the log archive's collector has
not yet archived ([collector §Backlog](collector.md#backlog)), which terminate
and teardown destroy with the root volume
([worker lifecycle §Inspect](worker-lifecycle.md#inspect)):

1. Without `/etc/fffactory/collector.json` (nothing there by `lstat`), the
   collector is not configured: `not_collected`. The `collector` install step
   writes it exactly while the projection carries `log_archive`
   ([§The collector step](#the-collector-step)).
2. Otherwise it reads the collector's checkpoint,
   `/var/lib/fffactory-collector/checkpoint.json`, as root: opened without
   following a symbolic link and without blocking, and only a regular file of
   at most 64 MiB. One missing, unreadable or malformed is none, as it is to
   the collector, whose next run captures every source whole: every source then
   counts whole and `last_success_at` is `null`. The backlog is overstated,
   never understated.
3. It finds the sources by the collector's own discovery
   (`discoverSources`, [collector §Sources](collector.md#sources)): the same
   allowlist, by `lstat`, never through a symbolic link. It reads no source,
   only stats them, and counts each as `backlog` does.

It counts for at most 10 s, the checkpoint's read included, out of the work
inspection's own 75 s, and over at most 200,000 entries; past either, or
past a directory or entry it could not read, it reports what it counted with
`complete: false`: at least that much is unarchived. This bound is the
archive section's own and never makes the work inspection incomplete: a backlog
is reported, never judged, and never refuses a removal (S2). No source's name
or content reaches the document, only counts and the checkpoint's last success.

### Document, protocol version 2

```json
{
  "protocol_version": 2,
  "hostname": "fff-aaaa1111-builder-1",
  "complete": true,
  "repositories": [
    {
      "path": "/workspace/repos/acme/widget",
      "state": "inspected",
      "unpushed_commits": 1,
      "unpushed_branches": ["epic/5"],
      "stashes": 0,
      "worktrees": [
        {
          "path": "/workspace/repos/acme/widget",
          "branch": "main",
          "state": "inspected",
          "tracked_changes": 0,
          "untracked_files": 1,
          "unpushed_commits": 0,
          "operation": null
        }
      ]
    }
  ],
  "archive": {
    "state": "collected",
    "complete": true,
    "unarchived_files": 2,
    "unarchived_bytes": 16,
    "last_success_at": "2026-10-30T10:15:00.000Z"
  }
}
```

| Field | Values |
| --- | --- |
| `complete` | `false` when the worker ran out of time or limits (submodules count as repositories), could not list a directory, found a search root reached through a symbolic link, a directory at the depth limit holding directories, or a bare repository. A symbolic link below a search root is not followed and does not make it `false`. |
| `repositories[].path`, `worktrees[].path` | The working tree's absolute path, or `null` when it is not printable ASCII of at most 256 characters. A repository's is the working tree it was found through; a submodule's, its directory; an unused submodule Git directory's, that directory. |
| `repositories[].state` | `inspected`, or `unreadable` (its counts 0, no worktrees): Git could not read it, or it is a submodule that is not the submodule's own, a submodule's directory holding files but no repository, or an unused submodule Git directory. |
| `unpushed_commits` | A repository's: on any local branch; a worktree's: from its HEAD. Commits no remote-tracking branch holds, whatever its remote's URL. |
| `unpushed_branches` | Local branches carrying such commits, at most 10, printable names only. |
| `stashes` | Stash entries. |
| `worktrees[].branch` | The branch checked out there, or `null`: a detached HEAD, or a name that is not printable ASCII without blanks of at most 200 characters. |
| `worktrees[].state` | `inspected`, `missing` (listed by Git, its directory gone: only its commits are counted) or `unreadable` (Git could not report on it, warned while reporting, holds an index entry that hides an edit, or another repository is at its path). |
| `tracked_changes`, `untracked_files` | Counts, 0 unless `inspected`. Ignored files are not counted, nor is anything inside an ignored directory, a repository included. |
| `operation` | `merge`, `rebase`, `cherry_pick`, `revert`, or `null`. |
| `archive` | The log archive's backlog ([§The archive's backlog](#the-archives-backlog)): `{"state": "not_collected"}` without the collector's configuration, or `state` `collected` with `complete` (`false` once its bound stopped the count), `unarchived_files`, `unarchived_bytes` and `last_success_at` (the checkpoint's, or `null`). An addition within version 1: absent from a worker whose release predates it. A malformed `archive` section is read as absent, its backlog unknown; it never makes the document invalid. |

The worker exits 0 with the document whatever work it found: it reports, the
CLI judges ([worker lifecycle §Gates (terminate)](worker-lifecycle.md#gates-terminate),
`workFindings`). Keys keep this order (`workInspectionJson`). A path or branch
the CLI would print is printable ASCII by the parser's rule, so a worker cannot
put control sequences on the operator's terminal; a document breaking it is
not a work inspection.

### The CLI side

| Result of running it | Reads as |
| --- | --- |
| Exit 0 and a valid document for this worker (its `hostname`, compared without case) | `inspected` |
| Exit 0 and a document for another worker | unknown: "its answer is for another worker" |
| Exit 0 and output that is not a valid document | unknown, naming the first malformed field, never quoting the output |
| Another major version | unknown: "the work inspection speaks protocol version N" |
| Exit 64: an activator from before this operation | unknown and unsupported: "its activator predates the work inspection" |
| Exit 65 / 75 | unknown: no active release / another host operation was running |
| Any other exit status | unknown: "the work inspection exited with status N" |
| `timed_out` (2 min) and every other transport outcome | unknown, in fffactory's words |
| A valid document without `archive`, from a worker whose release predates it | `inspected`; its backlog is unknown, never none |
| A document valid but for a malformed `archive` section | `inspected`, judged as without it; its backlog is unknown, never none, and never refuses a removal (S2) |

The CLI runs it only after reading the worker's agent activity, which goes
through the same activator lock, and only when that activity does not already
refuse terminate (agents busy, or activity unreadable), which would hold the
activator for nothing. An unknown inspection refuses terminate; it never reads
as no work. Nor does a checkout the worker did not find: every checkout
factory.json places on the worker (`/workspace/repos/PATH`) must be reported,
as a repository or as a worktree of one, or the inspection reads as
incomplete, `/workspace/repos/PATH: placed on this worker, but the work
inspection did not report it` (`workFindings`). A placed checkout not cloned
yet refuses too: the CLI cannot tell it from one the worker missed.

## control-plane activity

```text
sudo -n /usr/local/libexec/fffactory-activate control-plane activity
```

The worker lists its agents through its Paseo adapter as `factory`
([control plane §Agent states](control-plane.md#agent-states)) and answers the
activity document within 90 seconds, under the CLI's two-minute wait. It exits
0 whatever it found: agents it cannot read are an `unknown` activity, never an
error.

### The activity document

```json
{
  "protocol_version": 2,
  "activity": { "kind": "active", "count": 1 },
  "agents": [
    { "id": "4f1c2a9e-0b7d-4c3e-9a51-6d2e8f0b1c3a", "state": "needs_input", "dispatched": true },
    { "id": "9a8b7c6d-5e4f-4a3b-2c1d-0e9f8a7b6c5d", "state": "finished", "dispatched": false }
  ]
}
```

| Field | Meaning |
| --- | --- |
| `activity` | The [busy rule](control-plane.md#the-busy-rule)'s verdict: `{"kind": "idle"}` when no agent is `working` or `needs_input`; `{"kind": "active", "count"}`, counting those that are; `{"kind": "unknown", "reason"}` when the agents could not be read, the reason in fffactory's words, at most 200 characters. |
| `agents` | Every listed agent, in the order listed: its `id` (letters, digits, `-` and `_`, starting with a letter or digit, at most 128), its `state` (`working`, `needs_input`, `finished`, `failed` or `stopped`, [control plane §Agent states](control-plane.md#agent-states)), and `dispatched`, true when dispatch launched it. `null` exactly when `activity` is unknown, so an unreadable worker never reads as one without agents. |

No Paseo status, field or label appears in the document. `agents` is an
addition ([#98](https://github.com/yaunder/fffactory/issues/98)), so the
document keeps version 1. Since [#99](https://github.com/yaunder/fffactory/issues/99)
`activity` counts only busy agents rather than every listed one: its kinds are
unchanged, so this too keeps version 1. The CLI decides from `agents` alone, by
the busy rule; it checks `activity`'s form, and reads it only for its reason
when `agents` is `null`, never for its count. A worker on a release from before
agent states answers without `agents`: the CLI refuses that answer, its
activity unknown and the worker to be replaced
([control plane §Pre-activation deferral](control-plane.md#pre-activation-deferral)).

### The CLI side

| Result of running it | Reads as |
| --- | --- |
| Exit 0 and a valid document | its `agents`, or, when `null`, unknown for its `activity`'s reason |
| Exit 0 and a valid document without `agents` | unknown and outdated: "its release predates fffactory's agent states" |
| Exit 0 and a valid document of another major version | unknown: "Paseo activity answered in host protocol version N, not 2" |
| Exit 0 and output that is not a valid document | unknown: "Paseo activity returned invalid data" |
| Any other exit status, and every other transport outcome | unknown: "Paseo activity could not be read" |

Unknown fails safe as busy does ([control plane §Pre-activation deferral](control-plane.md#pre-activation-deferral)).
An action document of another major version fails the action the same way:
"Paseo reload answered in host protocol version N, not 2".

Before activation alone, apply reads a worker on a release speaking version 1
by the same command and the same table, a version-1 document its valid one and
any other version, version 2 among them, `not 1`
(`ControlPlane.versionOneAgents`, `parseVersionOneActivity`): version 2 changed
no field of this document. Tested in
`tests/infrastructure/paseo-control-plane.test.ts` and
`tests/domain/control-plane.test.ts`.

## dispatch prepare

```text
/opt/fffactory/current/bin/fffactory host dispatch prepare ALIAS --json [--hold]
```

The dispatcher's preparation of one placed checkout, on request
([dispatch §The dispatcher](dispatch.md#the-dispatcher)): the foreman runs it
on a worker as `factory`, with the active release's executable, to bring the
checkout it launches from to its declared remote branch. The foreman runs it
with `--hold`, in a Paseo terminal on the worker
([execution backend §Preparing](execution-backend.md#preparing)). It is not run through
the activator, and it takes no lock, neither the host-operation lock nor the
dispatch lock, which the foreman's tick holds on its own host while it asks.
The operator's fffactory never runs it. It needs no dispatch projection, host
configuration or dispatch directory: it reads only the worker's own repository
manifest (`REPOSITORY_MANIFEST_PATH`), for the repository placed on its host
(its hostname up to the first dot) by `ALIAS`, and decides the checkout's path
from it; the caller names nothing else. In order, as the dispatcher's own
preparation, one function for both (`prepareCheckout`, `src/host/dispatcher.ts`):

1. The release's repository program plans, then applies, the placed checkouts
   (`sync-repositories.sh --plan`, then `--apply`, given
   `FACTORY_REPOSITORY_ROOT`).
2. The checkout must be the clean primary clone the manifest declares (not a
   link, its own Git top level, the declared GitHub remote, the declared
   branch, nothing uncommitted or untracked).
3. It fetches `origin BRANCH` (`git fetch --no-tags`).
4. HEAD must be at `origin/BRANCH`.

Each command runs in the environment and directory it was started with, the
checkout's Git commands in the checkout, within 15 minutes. The first refusal
ends it, with today's reason: the repository program's own (`DIRTY`, `BRANCH`,
`AHEAD`, `DIVERGED`, a wrong origin, a link in place of the checkout, each with
the command that refused), or the checkout's (`not a primary checkout`, `wrong
origin remote`, `checkout is dirty`, `checkout is not at origin/BRANCH`, ...).

It prints one document on one line of standard output
(`src/domain/dispatch-preparation.ts`, `preparationJson`), not versioned:

```json
{"prepared":{"repository":"product","checkout":"/workspace/repos/product","base":"origin/main"}}
{"refused":{"repository":"product","reason":"... DIVERGED product local main diverged from origin/main; left untouched"}}
```

`repository` is the alias asked, `checkout` the checkout's absolute path and
`base` `origin/BRANCH`, where its HEAD is. An alias the manifest does not place
on the host is refused, `the repository is not placed on this host`
(`NOT_PLACED`), running nothing.

With `--hold`, once it has printed its document, prepared or refused, it prints
nothing more and stays alive until it is killed, or until
`PREPARATION_HOLD_MS` (5 minutes) has passed, then exits 0. A terminal's
daemon discards the terminal and its screen the moment its command exits
([research §A command in a terminal](../research/paseo-0.20.x.md#a-command-in-a-terminal-for-remote-preparation)),
so the document must outlast its printing for the foreman to read it; the
foreman reads it within a poll, a second or two, then kills it. The bound is
for a foreman that died or lost its connection first: the worker's terminal
ends on its own within minutes. Killed (`SIGHUP`, which a terminal's kill
sends, `SIGTERM` or `SIGINT`), it exits as any interrupted fffactory does
(`cli/interrupts.ts`): `Interrupted: stopping running tools.` on standard
error, and 128 + the signal number. A failure never holds: its one line on
standard error, exit 1, so the foreman sees the terminal end without a
document. Without `--hold` it exits once it has printed, as a manual run
expects. The command the foreman sends is fixed in one place
(`preparationCommand`, `src/domain/dispatch-preparation.ts`): this
executable, these arguments and `--hold`, for an alias only.

| Run | Exit and output |
| --- | --- |
| As `factory`, prepared or refused | 0, the document on one line of standard output; nothing on standard error |
| As `factory`, prepared or refused, with `--hold` | the document, then nothing until killed (128 + the signal number, the interrupt notice on standard error) or until `PREPARATION_HOLD_MS` has passed (0) |
| As `factory`, it failed (the manifest missing, unreadable, not JSON or invalid, its host absent from it, a command that did not finish) | 1, nothing on standard output; `fffactory host dispatch prepare: <reason>` on one line on standard error; never held |
| As root | 1, nothing: `fffactory host dispatch prepare: run it as factory, never root; the foreman runs it` on standard error |
| Without exactly one repository alias (a repository key's format), which is never echoed | 1, nothing: `fffactory host dispatch prepare: name one repository alias` on standard error |
| Without `--json`, or with anything else | 1, nothing |

`parsePreparation` reads the document back for the foreman from a target's
output: its last non-empty line, whatever precedes it, stripped, which must be
the document alone: exactly one of `prepared` and `refused`, `repository` an
alias, `checkout` an absolute path without a control character, `base`
`origin/` and a branch without whitespace or a control character, and `reason`
not empty. Fields it does not know are ignored. A malformed document is named by
its field, never quoted.

## agents

```text
/opt/fffactory/current/bin/fffactory host agents --json
```

The Python dispatcher of a release before
[#142](https://github.com/yaunder/fffactory/issues/142) read its agents here
for its capacity check; until an upgraded worker's dispatch reconcile replaces
it, it runs this on the new release (`TODO(re-evaluate when no worker runs a
release from before #142)`). The foreman's tick reads every target's runs
through the dispatch-target port instead ([dispatch §Capacity](dispatch.md#capacity)). The operator's
fffactory never runs it. It runs on the worker as `factory`, with the active
release's executable, and not through the activator, so it never waits on the
host-operation lock and needs no root. It changes nothing.

It lists the agents through the same execution backend as
[control-plane activity](#control-plane-activity) (its `runs`, read as agents,
the Paseo adapter's `paseoRuns`), but the backend runs the active release's
`paseo-auth.sh` itself, as `factory`, with only `HOME=/home/factory` and
`factory`'s `PATH` in its environment, every Paseo call within the same
90-second budget. It prints the [activity document](#the-activity-document),
indented by two spaces, on standard output: every agent's ID, fffactory state
and `dispatched` flag, and no Paseo status, field or label.

| Run | Exit and standard output |
| --- | --- |
| As `factory`, the agents read | 0, the document with its `agents`; nothing on standard error |
| As `factory`, the agents not read | 1, the document with `agents` `null` and `activity` unknown, for its reason; that reason on one line on standard error, `fffactory host agents: <reason>`, so that dispatcher's error names it rather than the document |
| As root | 1, nothing: `run it as factory, never root; the dispatcher runs it` on standard error. Paseo's state is `factory`'s, and its CLI run as root would leave root-owned files there. |
| Without `--json`, or with anything else | 1, nothing |

Another account cannot read `factory`'s Paseo password reference, so its
agents are unknown. Exiting 1 for unknown agents makes that dispatcher fail its
tick before it launches anything: an unreadable worker never reads as one
without agents.

## collect

```text
/opt/fffactory/current/bin/fffactory host collect --once
```

One collection run of the log archive's collector
([collector §Credentials and publishing](collector.md#credentials-and-publishing)):
it copies Claude Code's session evidence into the archive as the instance
role and writes the run's heartbeat. The operator's fffactory never runs it,
and it is not run through the activator: the worker runs it as `factory`, with
the active release's executable, and it holds only the collector's own lock,
never the host-operation lock, so it never makes an install, a repository,
control-plane, dispatch or work operation refuse `busy`, nor waits on one. It
reads `/etc/fffactory/collector.json`; without it, it does nothing. The
`collector` install step writes that file and the timer that runs it
([§The collector step](#the-collector-step)).

| Run | Exit and output |
| --- | --- |
| As `factory`, without `/etc/fffactory/collector.json` | 0, nothing: not configured, nothing read, written or asked |
| As `factory`, another run holding the collector's lock | 0, nothing |
| As `factory`, the run and its heartbeat written | 0; one line on standard output, `fffactory host collect: succeeded; uploaded <n> bytes, journal <seq or none>, backlog <files> files (<bytes> bytes)`, and `, <bytes or time> budget hit` when a budget stopped it |
| As `factory`, the run failed | 1; that line on standard error, `failed (<class>)` in place of `succeeded`, the class an AWS error name, network error code or file-system error code |
| As `factory`, its heartbeat not written | 1; `fffactory host collect: the heartbeat was not written (<class>)` on standard error, after the run's line |
| As `factory`, it could not start (configuration unreadable or malformed, no boot ID, the archive not opened) | 1; `fffactory host collect: <reason>` on standard error, naming a malformed field, never its value, and an AWS failure by its class; nothing written |
| As root | 1, nothing: `run it as factory, never root; its timer runs it` on standard error. Its checkpoint and lock are `factory`'s collector state, and Claude's files are `factory`'s. |
| Without `--once`, or with anything else | 1, nothing |

Its failures are visible in the heartbeat and in the journal (these lines),
never elsewhere: it prints no path, no AWS or SDK message and no credential.

## foreman serve

```text
/opt/fffactory/current/bin/fffactory host foreman serve
```

The foreman's MCP server on the foreman's host
([foreman §The MCP surface](foreman.md#the-mcp-surface)). The operator's
fffactory never runs it, and it is not run through the activator: the
foreman's service ([§The foreman step](#the-foreman-step)) runs it as `factory`, with the active release's executable,
and it never takes the host-operation lock. It reads
`/etc/fffactory/foreman.json`, then serves until it is stopped.

| Run | Exit and output |
| --- | --- |
| As `factory`, serving | One line on standard output, `fffactory host foreman serve: serving the foreman's MCP at http://<tailnet IPv4>:6768/mcp`, and for a public foreman a second, `fffactory host foreman serve: serving its public MCP at http://<private IPv4>:6769/mcp`; it then runs until it is stopped |
| As `factory`, it could not start (its configuration missing, unreadable or invalid; no tailnet IPv4 address; the port taken; for a public foreman, no private IPv4 address, its Google client secret unreadable or empty, or its port taken) | 1; `fffactory host foreman serve: <reason>` on standard error, nothing listening on either address |
| As root | 1, nothing: `run it as factory, never root; its service runs it` on standard error |
| With anything else | 1, nothing |

## foreman tick

```text
/opt/fffactory/current/bin/fffactory host foreman tick
```

One dispatch tick on the foreman's host
([foreman §The tick](foreman.md#the-tick)). The operator's fffactory never runs
it, and it is not run through the activator: the tick's service
([§The foreman step](#the-foreman-step)) runs it as `factory`, with the active
release's executable, and it never takes the host-operation lock. It records
every tick in `/var/lib/fffactory-foreman-tick/last-tick.json`
([foreman §The last tick](foreman.md#the-last-tick)). Its output is the
journal's, not a versioned protocol document.

| Run | Exit and output |
| --- | --- |
| As `factory`, the tick dispatched | 0, its JSON summary across targets ([dispatch §The dispatcher](dispatch.md#the-dispatcher)), indented by two spaces, on standard output |
| As `factory`, the tick skipped (a gate unmet, the lock held) | 0; `fffactory host foreman tick: skipped: <reason>` on one line on standard output |
| As `factory`, the tick failed | 1, nothing on standard output; `fffactory host foreman tick: <reason>` on one line on standard error |
| As `factory`, its record not written | 1; after its outcome, `fffactory host foreman tick: the tick was not recorded: last-tick.json could not be written (<code>)` on standard error |
| As root | 1, nothing, no record: `fffactory host foreman tick: run it as factory, never root; its timer runs it` on standard error |
| With anything else | 1, nothing |

## foreman inspect

```text
/opt/fffactory/current/bin/fffactory host foreman inspect --json
```

What the foreman on this host reads
([plan and apply §Verifying the foreman](plan-apply.md#verifying-the-foreman),
[status §Foreman](status.md#foreman)).
Apply's verification, and `fffactory status`, run it on the foreman's host over SSH, unprivileged as
`fffactory-admin`, with the active release's executable, and not through the
activator, so it needs no root and never waits on the host-operation lock. It
reads `/etc/fffactory/foreman.json` (root's, 0644), asks `systemctl is-active
fffactory-foreman.service` as [inspect](#what-it-reads) asks its services, and
reads every target the configuration names through the foreman's own reads
([foreman §Reading every target](foreman.md#reading-every-target)): each
concurrently, within its own budget, its password read by reference with the
AWS CLI as `fffactory-admin` with the instance role alone
(`ADMIN_INSTANCE_ROLE_AWS_ENV`: `HOME=/home/fffactory-admin`, no AWS
configuration or credentials file), held only in memory. It also reads the
foreman's tick as the MCP reads it ([foreman §The last tick](foreman.md#reading-it)):
`/var/lib/fffactory-foreman-tick/last-tick.json` (0644 in a 0755 directory),
and `systemctl show` and `systemctl list-timers` of the tick's timer. It
changes nothing (`workerForemanInspector`, `src/host/foreman-inspect.ts`).

`@unverified-intent`: that `fffactory-admin` reads each target's password with
the instance role (IMDSv2, hop limit 1, which any local account reaches) and
reaches each target's execution backend over the tailnet as the foreman's
service does is not yet proven on a live host; its tests run no AWS CLI and
reach no tailnet. The first apply with a foreman placed is the first to run it.

### Document, protocol version 2

```json
{
  "protocol_version": 2,
  "hostname": "fff-aaaa1111-builder-1",
  "service": "active",
  "configuration": { "state": "read" },
  "targets": [
    { "key": "builder-1", "state": "readable" },
    { "key": "builder-2", "state": "unknown", "reason": "Paseo could not be reached" }
  ],
  "tick": {
    "last": {
      "state": "recorded",
      "started": "2026-12-13T10:00:00.000Z",
      "finished": "2026-12-13T10:00:42.000Z",
      "outcome": "dispatched"
    },
    "timer": { "enabled": true, "active": "active", "next": "2026-12-13T10:15:42.000Z" }
  }
}
```

| Field | Values |
| --- | --- |
| `hostname` | The OS hostname, as [inspect](#what-it-reads) reports it: `unknown` when it is not a short token. |
| `service` | What `systemctl is-active fffactory-foreman.service` prints, among [inspect's service states](#document-protocol-version-2); else `unknown`. |
| `configuration` | `{"state": "read"}`, or `{"state": "unreadable", "reason"}`: missing, unreadable or invalid, the reason the foreman's own (`/etc/fffactory/foreman.json is missing`), naming a field, never its value. |
| `targets` | Every target the configuration names, in its order: `{"key", "state": "readable"}` once its runs were listed, or `{"key", "state": "unknown", "reason"}`, fffactory's reason (`Paseo could not be reached`, `reading the target timed out`, `Paseo password: reading its secret failed (AccessDeniedException)`), never an address, a password or a client's message. `null` exactly when the configuration was not read: an unconfigured foreman never reads as one with no targets. |
| `tick` | The foreman's tick, read whether or not its configuration was ([foreman §The last tick](foreman.md#reading-it)). `last`: `{"state": "none"}` before the first tick; `{"state": "recorded", "started", "finished", "outcome"}`, the record's times and outcome (`dispatched`, `skipped`, `failed`), never its summary or reason, which can carry a command's output; or `{"state": "unreadable", "reason"}`, fffactory's reason (`last-tick.json could not be read (EACCES)`, `last-tick.json is invalid: PROBLEM`). `timer`: `enabled` (`true`, `false`, or `null` when systemd could not say), `active` (among the service states, else `unknown`), `next` (its next run in UTC, or `null`). |

Keys keep this order (`foremanInspectionJson`, `src/domain/foreman.ts`;
the tick's, `inspectedTickFields`, `src/domain/foreman-tick.ts`). It
carries states and fffactory's words, never an instruction: the next actions
apply names it builds itself, from factory.json.

| Run | Exit and output |
| --- | --- |
| Unprivileged | 0 whatever it found, the document on standard output |
| As root | 1, nothing: ``run it unprivileged, never as root; `fffactory apply` runs it as fffactory-admin`` on standard error |
| Without `--json`, or with anything else | 1, nothing |

### The CLI side

`inspectForeman` (`src/application/inspect-foreman.ts`) runs it within 60 s and
trusts the answer only for the host it asked (its `hostname`, ignoring case);
anything else is not read, in fffactory's words, the output never quoted:

| Result of running it | Reads as |
| --- | --- |
| Exit 0 and a valid document for the host asked | `inspected` |
| Exit 0 and a document for another host | not read: `its answer is for another host` |
| Exit 0 and output that is not a valid document | not read: `its answer is not a foreman inspection: PROBLEM` |
| Another major version | not read: `the foreman's inspection speaks protocol version N` |
| Any other exit status | not read: `the foreman's inspection exited with status N` |
| Every transport failure | not read, in [work inspect](#the-cli-side-2)'s words for it |

A `tick` absent, as from a release before it, or malformed is read as not
reported (`readInspectedTick`), never invalidating the inspection: apply's
verification never reads it, and status shows the tick unknown
([status §Foreman](status.md#foreman)).

Tests: `tests/host/foreman-inspect.test.ts` (the service's state, every target
readable or unknown, a throwing adapter's message never reported, a missing or
invalid configuration, the password read as `fffactory-admin`; the tick's
timer asked of systemd, a failed tick's times and outcome reported without its
reason, an unreadable record with why), `tests/domain/foreman.test.ts` and
`tests/domain/foreman-tick.test.ts` (the tick after the targets, its fields in
order, read back exactly; absent or malformed read as not reported, the rest
still read), `tests/cli/host.test.ts` (the command, its refusals), and the shared fixtures
`foreman-inspection.json` (a dispatched tick, the timer enabled) and
`foreman-unconfigured.json` (no tick yet, the timer as the foreman step leaves
it) in `tests/host/protocol-contract.test.ts`, produced by the worker side byte
for byte and read back by the CLI side over the transport, and
`foreman-before-tick.json`, a document without `tick`, read by the CLI side
only.

## Layer mapping

| Layer | Module | Responsibility |
| --- | --- | --- |
| Domain | `src/domain/protocol-fields.ts` | `HOST_PROTOCOL_VERSION`, the version rule and field readers every document's parser shares. Pure. |
| Domain | `src/domain/host-protocol.ts` | The worker paths, the inspect document's types, `hostInspectionJson`, `parseHostInspection`, `RemoteCommand`, `INSPECT_COMMAND`, `UPLOAD_COMMAND` and `activateCommand`. Pure. |
| Domain | `src/domain/work-inspection.ts` | The work inspection's document, `workInspectionJson`, `parseWorkInspection`, `INSPECT_WORK_COMMAND`, the printable path and branch rules, and `workFindings`. Pure. |
| Domain | `src/domain/host-projection.ts` | The host projection, its canonical text and its parser. Pure. |
| Domain | `src/domain/control-plane.ts` | fffactory's agent states, the busy rule (`workerActivity`), the activity and action documents, `activityJson`, `parseActivityDocument`. Pure. |
| Domain | `src/domain/dispatch-projection.ts` | The dispatch projection, adoption and inspection documents, their parsers, and fixed inspect command. Pure. |
| Domain | `src/domain/dispatch-preparation.ts` | `host dispatch prepare`'s document (`Preparation`), `preparationJson`, `parsePreparation` and `NOT_PLACED`; the command the foreman sends (`preparationCommand`), its hold (`PREPARATION_HOLD_MS`), and what a target answers the foreman (`TargetPreparation`). Pure. |
| Domain | `src/domain/installation.ts` | `INSTALL_STEPS`, step results, the install state rule, the apply document and record, `Installation`, and reading the activator's answer. Pure. |
| Domain | `src/domain/collector-installation.ts` | The collector's service and timer text, limits, state directory and configuration from the projection. Pure. |
| Domain | `src/domain/readiness.ts` | The verify document, enrollment states, and the next actions the CLI names ([readiness](readiness.md)). Pure. |
| Domain | `src/domain/rollout.ts` | A worker's outcome from its install and the rollout rule. Pure. |
| Domain | `src/domain/tailnet.ts` | Peer views, the hostname-match rule and the tag check, `WorkerAddress`, the host key and address checks, the private known_hosts text. Pure. |
| Application | `src/application/host-transport.ts`, `src/application/tailnet-peers.ts` | The `HostTransport` and `TailnetPeers` ports. |
| Application | `src/application/inspect-worker.ts` | `inspectWorker`: runs inspect over the transport and reads the answer. |
| Application | `src/application/inspect-work.ts` | `inspectWork`: runs `work inspect` through the activator and reads the answer, trusting it only for that worker. |
| Application | `src/application/inspect-dispatch.ts` | Runs fixed dispatch inspection over the transport and reads the answer. |
| Domain | `src/domain/foreman.ts` | The foreman inspection's document, `foremanInspectionJson`, `parseForemanInspection`, `FOREMAN_INSPECT_COMMAND`. Pure. |
| Application | `src/application/inspect-foreman.ts` | `inspectForeman`: runs `host foreman inspect` over the transport and reads the answer, trusting it only for the host asked. |
| Worker | `src/host/foreman-inspect.ts` | `workerForemanInspector`: the service's state and every target read through the foreman's reads. |
| Application | `src/application/apply-workers.ts` | `applyWorkers`: the workers stage. |
| Infrastructure | `src/infrastructure/ssh-transport.ts` | `sshTransport`: the private known_hosts file, the ssh command and environment, streamed standard input, outcome classification. |
| Infrastructure | `src/infrastructure/tailscale-peers.ts` | `tailscalePeers` over `tailscale status --json`. |
| Worker | `src/host/inspect.ts` | `workerInspector` over a `WorkerSystem` (root, process runner, hostname, machine, free space); `localWorkerSystem`. |
| Worker | `src/host/apply.ts` | `workerApplier` over an `ApplySystem` (a `WorkerSystem` with the clock, privilege, standard input, release and install lock): the steps, their logs and the record. |
| Worker | `src/host/install-lock.ts` | `flockExclusive`: the install lock over `flock(2)`, through libc. |
| Worker | `src/host/credentials.ts` | `workerCredentials`: the `credentials` install step ([credential delivery](credential-delivery.md)). |
| Worker | `src/host/collector-step.ts` | `workerCollectorStep`: the `collector` install step ([§The collector step](#the-collector-step)), given the execution backend's private files by `host apply`. |
| Domain | `src/domain/foreman-installation.ts` | The foreman's service text, its tick's service and timer text from the interval (`foremanTickUnitsOf`), its deadlines and the configuration from the projection (`foremanConfigurationOf`). Pure. |
| Domain | `src/domain/foreman-tick.ts` | The last tick's record: its path (`LAST_TICK`), `lastTickJson` and `parseLastTick`. Pure. |
| Worker | `src/host/foreman-step.ts` | `workerForemanStep`: the `foreman` install step ([§The foreman step](#the-foreman-step)), and the health check's `curl` command (`foremanHealthCommand`), a public foreman's on its private address too (`instanceMetadata`, `src/host/instance-metadata.ts`). |
| Worker | `src/host/unit-step.ts` | What the `collector` and `foreman` steps share: `systemctl` within the step's budget, and root's files written, removed and looked at. |
| Worker | `src/host/verify.ts` | `workerVerifier`: the verifiers and enrollment checks. |
| Worker | `src/host/dispatch.ts` | Dispatch adoption, reconciliation and checked observation through the dispatch trigger, with privilege drop, and registering the placed checkouts through the execution backend after the trigger. |
| Worker | `src/host/dispatcher.ts` | `workerDispatcher`: `host foreman tick`, the dispatcher's tick, recorded (`runForemanTick`), `host dispatch prepare`, its preparation of one checkout on request (`prepareCheckout`, which the foreman's tick asks a target for), and `rootAdoption`, the adoption check the activator's `dispatch adoption` runs ([dispatch §The dispatcher](dispatch.md#the-dispatcher)). |
| Worker | `src/host/dispatch-trigger.ts`, `src/host/systemd-trigger.ts` | `DispatchTrigger` and its one selection point; `systemdTrigger`, the systemd adapter enabling or disabling the foreman's tick timer after removing the legacy schedule and skill ([dispatch trigger](dispatch-trigger.md)). |
| Worker | `src/host/work.ts` | `workerWork`: the work inspection, over the worker's working trees under the repository root and the execution backend's workspace roots, as `factory`, read-only, and the archive's backlog, from the collector's checkpoint and its discovery (`discoverSources` in `src/host/collect.ts`), as root. |
| Worker | `src/host/control-plane.ts` | `workerControlPlane`: the control-plane activity, install, reload and restart, and `host agents`: privilege, the projection and the password read by reference, the rest asked of the execution backend. |
| Worker | `src/host/execution-backend.ts`, `src/host/paseo-backend.ts` | `ExecutionBackend` and its one selection point; `paseoBackend`, the Paseo adapter, with `paseoRuns` translating Paseo's agents into fffactory's states ([execution backend](execution-backend.md)). |
| Worker | `src/host/collect.ts` | `collectOnce`: one collection run under the collector's own lock, through an `ArchiveWriter` ([collector §Run](collector.md#run)). |
| Worker | `src/host/collection.ts` | `workerCollection`: `host collect --once`, its configuration, the run and its heartbeat; `localCollectionSystem`, this worker's, checking open sources in `/proc/self/fd` (`OPEN_FILES`). |
| Worker | `src/host/s3-archive-writer.ts` | `openInstanceArchive`: the `ArchiveWriter` over S3 with the instance role's IMDSv2 credentials, its incarnation and account from STS. |
| Worker | `src/host/foreman-server.ts` | `workerForeman`: `host foreman serve`, the foreman's MCP server ([foreman §The MCP surface](foreman.md#the-mcp-surface)). |
| Worker | `src/host/endpoint.ts` | `workerEndpoint`: all worker endpoints together. |
| Worker | `assets/steps/` | The wrapped install steps, the pins and the plugin manifest. |
| CLI adapter | `src/cli/commands/host.ts` | The fixed `fffactory host` inspect, apply, verify, repository, control-plane, dispatch, dispatch prepare, work, agents, collect, foreman serve, foreman tick and foreman inspect operations. |

Tests: `tests/host/protocol-contract.test.ts` is the contract: four worker
filesystems (`tests/host/worker-scenarios.ts`: installed with enrollment
pending, a failed install, freshly bootstrapped, damaged) must produce
`tests/host/fixtures/inspect-*.json` byte for byte on the worker side, and the
CLI side must read each fixture back without loss, over the transport, into
the expected verdict; it also checks that the worker speaks the version the
CLI reads, that other majors are rejected, that additions are ignored and that
a worker without `installation` reads as none. It runs `host apply` and `host
verify` over worker filesystems with scripted tools the same way:
`tests/host/fixtures/apply-{succeeded,failed,busy}.json` and
`verify-pending.json` byte for byte on the worker side, and on the CLI side each
read back without loss and each activator answer into the expected worker
outcome. `tests/host/fixtures/activity-agents.json` likewise: the worker's
`host control-plane activity` produces it byte for byte from a scripted Paseo,
and the CLI reads it back without loss, over the transport, into the agents
the busy rule judges; `host agents`, run as `factory`, produces the same
fixture from the same Paseo, and the dispatcher's tests
(`tests/host/dispatcher.test.ts`) count its agents as the capacity check's
answer. `tests/host/control-plane.test.ts` runs `host agents`
over a fake backend (root refused, the 90-second budget the selection is given,
an unknown answer passed on), `tests/host/paseo-backend.test.ts` the Paseo
backend's runs over a scripted Paseo (the auth wrapper run as itself, in
`factory`'s environment, the budget each command is given, an unreadable list),
and `tests/cli/host.test.ts` its exit statuses and refusals, `host dispatch
run`'s (its summary, its adoption report and exit 2, a failed tick's one line,
root refused), `host dispatch prepare`'s (its document on one line, prepared or
refused, a failure's one line, root and anything but one alias refused, no
argument echoed; with `--hold`, the document then a hold of
`PREPARATION_HOLD_MS`, never without it, after a failure or a refused
invocation, and, in its own process with real signal handling,
`support/prepare-hold-main.ts`, holding after its document until `SIGTERM` or
`SIGHUP`, then exiting 143 or 129 at once), and `host collect`'s
lines, exit statuses and refusals (root, no `--once`), `host foreman
serve`'s (its line, serving until its server closes, a failure's one line, root
refused), and `host foreman tick`'s (a dispatched tick's summary, a skipped
one's line on standard output, a failed one's on standard error, an unrecorded
one's line after its outcome, root and arguments refused); `tests/host/collection.test.ts`
runs `host collect --once` itself against a loopback instance metadata service
and stub STS and S3 ([collector §Credentials and publishing](collector.md#credentials-and-publishing)).
`tests/host/dispatcher.test.ts` runs `host dispatch prepare` itself over the
dispatcher's temporary-root worker (a checkout brought to `origin/BRANCH` and
prepared; each refusal: dirty, a wrong remote or branch, ahead, diverged, a
link, the remote moved on after the sync; an unplaced alias; the same refusal
as the tick's for the same checkout; the manifest's failures; root; no
projection, configuration or lock needed), and
`tests/domain/dispatch-preparation.test.ts` the document's round trip and its
parser (the last non-empty line, each malformed field named, never quoted), and
the command the foreman sends (the fixed executable and arguments with
`--hold`, anything but an alias refused) and the hold's bound. The other direction, a document the CLI sends, is
`tests/host/fixtures/dispatch-not-requested.json`, the projection that stops
dispatch ([dispatch §Stopping dispatch](dispatch.md#stopping-dispatch)): the
CLI side builds it byte for byte, and the worker side parses it without loss.
So is `tests/host/fixtures/dispatch-active.json`, the foreman's host's requested,
active projection ([The dispatch projection
document](#the-dispatch-projection-document));
`tests/domain/dispatch-projection.test.ts` refuses one carrying `schedule` or
`lanes`, and version 1's.
So is `tests/host/fixtures/projection-log-archive.json`, the host projection of
a factory with the log archive: the CLI side projects it byte for byte, and the
worker side parses it without loss and `host inspect` reports its control-plane
part's digest apart, that of the projection without the archive.
So is `tests/host/fixtures/projection-foreman.json`, the foreman's host's
projection with its placed repositories and its targets, each with the keys it
places, the same way, its control-plane part that of the projection without
them; `tests/domain/host-projection.test.ts` holds the rest of `foreman`'s rule
(the foreman's host alone, none without a foreman, every declared host as a
target, every placed repository once in `repositories[]`'s order, a host added
or a placement changed changing the foreman's host's projection alone and never
its control-plane part, each malformed target, repository or placement refused
without quoting a value; a public foreman's settings there alone, its certificate
never, and every host's digest of a factory without one pinned; the foreman's
operators there alone, after the public settings, malformed or repeated ones
refused without quoting a login, naming them changing the foreman's host's
digest alone), and
`tests/application/plan-control-plane.test.ts` a host added or removed, or a
placement changed, planning no Paseo change.
So is `tests/host/fixtures/projection-public-foreman.json`, the same foreman's
host's projection with its public settings and no certificate, the same way,
its control-plane part that of `projection-foreman.json`, and configured as it
is told; every other host's projection is the one without them.
`tests/host/fixtures/dispatch-registered.json`, a reconcile's inspection with
its repository registration, goes the first way: the worker's `dispatch
reconcile` produces it byte for byte from a scripted timer and Paseo, and the
CLI reads it back without loss, and over the transport through the
`WorkflowQueue` into the reconcile's inspection;
`dispatch-before-registration.json`, a document without it, is read by the CLI
side only, as no registration.
`tests/host/apply.test.ts` runs
`host apply` over real bash stand-in steps in a temporary worker: the order in
one process, each step's result recorded before the next, the logs streamed as
steps run (a hanging step's output kept), the active release, a failing step
leaving it active and unhealthy with the later steps not run, a rerun
repairing it, a failed check failing the install, failures outside the steps
(a directory where the link belongs, a record it cannot keep, verification past
its bound) recorded and printed, the install lock (a second install refused,
held during the steps, never inherited, released), each step's environment and
timeout, every refusal changing nothing, and reading standard input to its
limit. `tests/host/install-lock.test.ts` (one holder at a time, across
processes, never inherited). `tests/host/verify.test.ts` (each check passing and failing,
each enrollment state, factory's commands through `runuser` and `env -i`, no
tool output in the document, the Anthropic key-file check).
`tests/host/credentials.test.ts`, the native credentials step in
`tests/host/apply.test.ts` and `tests/bootstrap/credentials.test.sh` (the
`credentials` step, [credential delivery](credential-delivery.md)). `tests/domain/host-projection.test.ts`,
`tests/domain/installation.test.ts`, `tests/domain/readiness.test.ts`,
`tests/domain/rollout.test.ts` (every outcome; an answer for another worker or
release; a busy worker skipped; a new worker's first boot), `tests/domain/host-protocol.test.ts` (every
malformed field, every state, the version check, command tokens),
`tests/domain/tailnet.test.ts`, `tests/application/inspect-worker.test.ts`,
`tests/application/apply-workers.test.ts` (upload then activation with the
tarball, the digest and the projection on standard input, a Paseo secret
reference included; one worker at a time;
skips continuing and failures stopping the rollout; every transport outcome;
no worker executable; interrupts; a new worker's first boot waited for),
`tests/application/apply-factory-pipeline.test.ts` (a password-bearing host:
`host apply` and the Paseo install receive the projection with its reference,
and the next plan and `status` find it current), `tests/infrastructure/ssh-transport.test.ts`
(the exact arguments, the private known_hosts file and its removal even on a
throw, the environment, streamed standard input, every failure
classification), `tests/infrastructure/tailscale-peers.test.ts`,
`tests/cli/host.test.ts`, `tests/cli/status-executable.test.ts`,
`tests/host/work.test.ts` (`host work inspect` over real Git repositories in a
temporary worker, over a fake backend with Paseo's layout: each kind of work,
ignored files, missing and unreadable worktrees, a stale worktree registration
over an independent clone inside and outside the roots, a bare repository,
another backend's workspace root searched at its depth, nothing written, the
time budget; `tests/host/work-scenarios.ts`), `tests/host/work-archive.test.ts` (the
archive's backlog: not collected, nothing unarchived, a new, grown and
rewritten source, no checkpoint, a checkpoint that is a symbolic link, the
allowlist and symbolic links, the time budget),
`tests/host/protocol-contract.test.ts`'s `work-unresolved.json` and
`work-archive-backlog.json` (the worker produces each byte for byte, the CLI
reads it back over the transport) and `work-before-archive.json` (an older
worker's, without `archive`, which the CLI still reads),
`tests/domain/work-inspection.test.ts`,
`tests/application/inspect-work.test.ts`, the activator's `work inspect` in
`tests/bootstrap/activator.test.sh`,
`tests/assets/steps/steps.test.ts` (one script per shell step, parsing with
`bash -n`, no marker polling, jq's re-evaluation markers, the plugin manifest
valid, no SSM anywhere on the worker path), `tests/bootstrap/harness.test.sh`
(the real `harness` step on Amazon Linux 2023 with agents already at their
pins: Codex's requirements, their owner, mode and exact bytes, a rerun leaving
them byte-identical, a factory-writable directory and file replaced, and the
file written even when the install then fails), the container cases of
`tests/bootstrap/host-apply.test.sh`, which run the real linux-x64 worker
executable's `host apply` under the real activator on Amazon Linux 2023 over
stand-in steps (`scripts/bootstrap-test.sh`), including `fffactory-admin`
activating through `sudo` with the projection on standard input and a held
install lock refusing a second install, and `scripts/smoke-test.sh`, which
runs the compiled `host inspect --json` in a clean container that is no worker,
and the bundled worker executable. No test runs the host's `ssh` or `tailscale`
or reaches a worker or tailnet.

Introduced by v2 epic E2 ([phase 2](../roadmap/fffactory-v2-roadmap/phases/phase-2.md)), with `apply`,
`verify` and the host projection; `work inspect` by
[#9](https://github.com/yaunder/fffactory/issues/9); the Codex 0.163.0 and
Claude Code 2.1.302 pins and Codex's requirements by
[#65](https://github.com/yaunder/fffactory/issues/65), Claude Code 2.1.337 by
[#173](https://github.com/yaunder/fffactory/issues/173); the projection's
credential references and the control-plane part's digest by
[#68](https://github.com/yaunder/fffactory/issues/68); the `credentials` step by
[#69](https://github.com/yaunder/fffactory/issues/69); `host agents` by
[#100](https://github.com/yaunder/fffactory/issues/100); the dispatcher by
[#142](https://github.com/yaunder/fffactory/issues/142), its entry point the
foreman's tick alone since
[#221](https://github.com/yaunder/fffactory/issues/221); the projection's
`log_archive` by [#118](https://github.com/yaunder/fffactory/issues/118); `host
collect` by [#121](https://github.com/yaunder/fffactory/issues/121); the
projection's `foreman` by [#195](https://github.com/yaunder/fffactory/issues/195),
its dispatch settings and the `foreman` step by
[#199](https://github.com/yaunder/fffactory/issues/199); its `operators` by
[#252](https://github.com/yaunder/fffactory/issues/252).
