# Status

`fffactory status [--instance PATH] [--profile NAME] [--json]` reports every
host factory.json declares as three inventories see it now: the factory's EC2
instances, the operator's Tailscale peer view, and the worker's own inspection
over SSH. Design:
[fffactory-v2.md §`status`](../designs/fffactory-v2.md#status) and
[§Machine identity and connectivity](../designs/fffactory-v2.md#machine-identity-and-connectivity).

## Read-only

Status changes nothing. It takes no factory lock, reads no lock or operation
record, writes no file and stores no result, so a worker it cannot reach has an
unknown release: there is no last-known value to show. Its only calls are STS
`GetCallerIdentity`, EC2 `DescribeInstances`, `tailscale status --json`, and
`fffactory host inspect --json` plus, for an active release, `fffactory host
repositories --json`, the activator's `dispatch inspect` and then its
`control-plane activity` on each reachable worker over SSH
([host protocol](host-protocol.md)), on the foreman's host `fffactory host
foreman inspect --json` ([§Foreman](#foreman)), and, only for a public foreman,
the managed Terraform's `init` and `output -json` against the factory root's
state in the state bucket ([§A public foreman](#a-public-foreman)), which take
no state lock. Dispatch and activity go through the
worker's activator, which runs one operation at a time, so activity is read
once dispatch has been. Status never runs the work inspection, which can hold
the activator for minutes ([worker lifecycle §Inspect](worker-lifecycle.md#inspect)
reports it).

## Order

1. Select, read and validate factory.json, as every command does
   ([instance configuration](instance-configuration.md)). With `--json` the
   `Instance:` line goes to standard error.
2. Refuse, exit 1, unless factory.json is complete: the fields `plan` needs,
   listed as `<path>: is required for status`.
3. The account check: the caller must be in `aws.account_id`, resolved in the
   factory Region, before anything reaches AWS, even though status reads only
   ([doctor §AWS account](doctor.md#aws-account)). Another account, or none, is
   refused, exit 1, with the refusal and its next action.
4. List the EC2 instances and read the peer view, once each, at the same time.
5. For each declared host, in factory.json's order and all at once, work out
   its [result](#workers). A factory that declares none
   ([plan-apply §An empty factory](plan-apply.md#an-empty-factory)) reaches no
   worker: its report is the inventories alone.

A CLI whose release differs from factory.json's pin may run status: it
diagnoses and changes nothing (design §Release and compatibility model).

## Inventories

| Check | Ready when | Otherwise |
| --- | --- | --- |
| `ec2_instances` | `DescribeInstances` in the factory Region, filtered by the tag `fffactory:factory-id` = the factory ID and every state but `terminated`, succeeded within 15 s: "N instances carry the factory ID". | `error`, by AWS error name or network code, never AWS's message. Workers are still inspected, with machine `unknown`. |
| `tailscale` | `BackendState` is `Running`: "Logged in and running; N devices visible". | As doctor's `tailscale` check: `not_ready` for a missing client, a stopped daemon or a disconnected client, `error` for output it cannot interpret or a 10 s timeout. No worker is connected to. |

An instance counts only with an ID `i-` and 8 to 32 hexadecimal digits; its
host is its `fffactory:host-key` tag.

## Workers

Each host's namespaced hostname is `<factory ID>-<host key>`; its device must
carry that name and the factory's tag
([host protocol §Finding the worker](host-protocol.md#finding-the-worker)).
Status goes as far as it can and stops at the first thing that blocks it:

| Stage | Observation | Status | Summary and next action |
| --- | --- | --- | --- |
| Machine | No instance carries the host key | not ready | Not provisioned; provision it with `fffactory apply`. A worker terminated with `fffactory worker terminate KEY --keep` shows this until the next apply creates it ([worker lifecycle §Terminate (keep)](worker-lifecycle.md#terminate-keep)). |
| Machine | More than one does | not ready | N instances, each listed; remove the one that is not the worker yourself. Status never guesses. |
| Machine | `stopped` | stopped | `Stopped`; start it with `fffactory worker start KEY` ([worker lifecycle §Start](worker-lifecycle.md#start)). Never connected to. |
| Machine | `stopping` or `shutting-down` | not ready | Check the named instance in the EC2 console. |
| Tailnet | The peer view is unavailable | as the `tailscale` check | Fix the Tailscale client. |
| Tailnet | `missing` | not ready | No device with that name is visible; wait for it to join, or check the tailnet policy and the bootstrap in the EC2 console output. A failed bootstrap never reruns: if the console output shows it failed, terminate it uninspected with `fffactory worker terminate KEY --keep --force` (a worker that never joined cannot be inspected), and `fffactory apply` then creates it again ([worker bootstrap §Failed first boot](worker-bootstrap.md#failed-first-boot)). |
| Tailnet | `duplicate` | not ready | N devices share the name; remove the stale ones in the Tailscale admin console. Never connected to. |
| Tailnet | `untagged` | not ready | The one device with the name does not carry the factory's tag (`tailscale.tag`); check in the admin console that it is the worker and carries the tag, and remove it if not. Never connected to. |
| Tailnet | `offline` | not ready | Check that the instance runs and Tailscale is up. |
| Tailnet | `no_ssh` | not ready | Make sure the worker runs Tailscale SSH and the tailnet lets this device reach it. |
| SSH | `unreachable` or a 30 s timeout | not ready | SSH could not reach it; check with `tailscale ping <hostname>`. |
| SSH | `access_denied` | not ready | Ask a tailnet admin for an SSH rule with action `accept` letting you log in as `fffactory-admin` to the factory's tag; enrolling a worker's accounts also needs one for `factory`. |
| SSH | `host_key_mismatch` | not ready | Do not bypass it: check the device in the admin console. |
| SSH | `client_missing` | not ready | Install OpenSSH (`fffactory doctor` checks it). |
| Inspect | `no_release` | not ready | No release is installed; install the pinned release with `fffactory apply`. |
| Inspect | `unsupported_protocol` | error | For a worker speaking an older host protocol version, when this fffactory is the release factory.json pins: bring it to that release with `fffactory apply`, which plans every change for it ([host protocol §Versioning](host-protocol.md#versioning)). Otherwise, a newer version or another fffactory: use the fffactory release factory.json pins. |
| Inspect | `failed` | error | If it fails again, run the inspect command with `tailscale ssh fffactory-admin@<hostname>` to see why, never plain `ssh`, which would ask to trust an unknown host key. |
| Inspect | A document | [readiness](#readiness) | |

A pending or running instance, and one the inventory could not list, go on to
the tailnet. Every next action ends ", then rerun `fffactory status`."

A stopped worker is not broken: `fffactory worker stop` stopped it on purpose,
and EC2's state is the only record of that
([worker lifecycle](worker-lifecycle.md)). Its verdict is `stopped`, not
`not ready`, and it never keeps the report from being ready. An instance still
`stopping` is not ready until it has stopped. With the EC2 inventory
unreadable, status cannot tell a stopped worker from an offline one: the
tailnet judges it, as for any machine status cannot see.

Each worker reports its facts whatever stopped it:

| Field | Values |
| --- | --- |
| `machine` | The EC2 state (`pending`, `running`, `stopping`, `stopped`, `shutting-down`), `absent`, `duplicate` or `unknown`, with the instance ID when there is exactly one. |
| `tailnet` | `online`, `offline`, `missing`, `duplicate`, `untagged`, `no_ssh`, `unknown` (no peer view) or `not_checked` (stopped at the machine). |
| `release` | The active release's version, `none`, `broken`, or `unknown` whenever the worker was not inspected. |
| `configuration` | The host configuration's SHA-256, `none`, `unreadable` or `unknown`. |
| `installation` | The last install's state as the worker recorded it (`running`, `succeeded`, `failed`), `none`, `unreadable`, or `unknown` whenever the worker was not inspected. |
| `repositories` | The last completed repository result: `synchronized`, `unresolved`, `none`, `unreadable`, or `unknown`; plus the unmanaged checkout paths when observed. |
| `dispatch` | The persisted and timer-checked dispatch result: `active`, `pending`, `not_requested`, `failed`, `none`, `unreadable` or `unknown`; plus gate blockers when observed. The worker's `dispatch inspect` checks it against the foreman's tick timer and any legacy Paseo schedule or skill left over ([dispatch trigger §The foreman's tick timer](dispatch-trigger.md#the-foremans-tick-timer)); a `failed` one carries the worker's reason, such as `dispatch trigger differs from its recorded state: the legacy dispatch skill remains`, which the worker's details show as `Dispatch: REASON`. A reason that is not printable ASCII on one line of at most 400 characters makes the document unreadable ([host protocol §The dispatch inspection document](host-protocol.md#the-dispatch-inspection-document)), so status never shows it. |
| `enrollment` | Each account's enrollment as the last install's verification found it, with the next action status names for it ([readiness §Enrollment](readiness.md#enrollment)), or null. |
| `activity` | The worker's agents in fffactory's states, read through the activity call alone ([control plane §Agent states](control-plane.md#agent-states)): `busy` while any agent is `working` or `needs_input`, `idle` when none is, `unknown` when they could not be read (with why) or were not read: a worker not reached, or without an active release. Every agent with its ID, its state and whether dispatch launched it. Reported, never judged: a busy worker is still ready. |

## Foreman

With `foreman` placed in factory.json, status also shows the foreman, from
[`host foreman inspect`](host-protocol.md#foreman-inspect), the inspection
apply's verification runs
([plan and apply §Verifying the foreman](plan-apply.md#verifying-the-foreman)).
Status runs it over SSH as `fffactory-admin` on the foreman's host once that
host's own inspection shows an active release, beside its repositories and
dispatch reads: it goes through no activator, and its answer is trusted only
for the host asked ([host protocol §foreman inspect](host-protocol.md#the-cli-side-4)).
It shows the foreman's service as systemd reports it, every target the
foreman's configuration names, `readable`, or `unknown` with the reason the
foreman could not read it, and its tick: how the last tick ended and when, and
its timer's state and next run (`foremanStatus`, `src/domain/status.ts`;
[foreman §The last tick](foreman.md#reading-it)). Status never shows the last
tick's summary or why it was skipped or failed, which the inspection does not
carry; the foreman's MCP `dispatch_status` does.

A foreman status cannot ask, or whose inspection it cannot have, is `unknown`
with why, never empty (`foremanUnread`):

| Observation | Reason |
| --- | --- |
| Its host is stopped | `its host is stopped` |
| Its host has no active release (`none` or `broken`) | `its host has no active release` |
| Its host was not inspected: not provisioned, not in the tailnet, SSH failed, its inspection failed | `its host was not inspected: SUMMARY`, the worker's own summary |
| The foreman's inspection was not had | the CLI side's words, such as `the foreman's inspection exited with status N` |
| Its configuration was not read | its service's state, and the inspection's reason, such as `/etc/fffactory/foreman.json is missing` |

It shows, too, the foreman's operators as factory.json names them,
`foreman.operators`, in its order, whether or not the foreman was inspected
([instance configuration §The foreman's operators](instance-configuration.md#the-foremans-operators)),
or, when it names none, that none is named and so nobody can act through the
foreman ([decision 0005](../decisions/0005-foreman-roles.md)). They are
factory.json's, never the foreman's configuration's: one named since the last
apply is shown before the foreman serves it, as its host's configuration not
current says.

The foreman is reported, never judged: it never changes a worker's status, the
report's status or the exit code, nor does its tick, whatever its outcome, its
age or its timer's state, nor its operators, none named included. A target the foreman cannot read is apply's
to fail ([plan and apply §Verifying the foreman](plan-apply.md#verifying-the-foreman)),
which names the tailnet grant it needs. Without a foreman placed, nothing is
asked and the report says `none placed`.

### A public foreman

With `foreman.public` declared, status also shows the endpoint the client
team reaches: `domain_name` and its load balancer's DNS name, the target of the
CNAME the operator creates
([provisioning §A public foreman's front door](provisioning.md#a-public-foremans-front-door)),
read from the factory root's `foreman_endpoint_dns_name` output with the
managed Terraform, from this release's Terraform tree, installing Terraform on
first use as plan does ([provisioning §Managed Terraform](provisioning.md#managed-terraform)).
It is read at the same time as the workers, whether or not the foreman's host is
reached (`readForemanEndpoint`, `src/application/foreman-endpoint.ts`;
`foremanEndpointOf`, `src/domain/foreman-endpoint.ts`):

| Output | Endpoint | Shown |
| --- | --- | --- |
| A DNS name | `created` | `Public: DOMAIN · CNAME target TARGET`, then `Next: Point a CNAME record for DOMAIN at TARGET, unless one already does: fffactory never reads or changes DNS.` |
| Null, or no such output: no state yet, or a state from before the load balancer | `not_created` | `Public: DOMAIN · no load balancer yet`, then ``Next: Create it with `fffactory apply`, which shows the CNAME target.`` |
| Anything else, such as a URL or an address | `unknown` | `Public: DOMAIN · CNAME target unknown (Terraform's foreman_endpoint_dns_name output is not a DNS name)` |
| The outputs could not be read: Terraform failed, or its tree could not be materialized | `unknown` | `Public: DOMAIN · CNAME target unknown (Terraform's outputs could not be read: REASON)`, REASON fffactory's own words, followed by `; its diagnostics are in PATH` when Terraform's standard error was kept ([provisioning §Diagnostics](provisioning.md#diagnostics)) |

A DNS name is the domain-name rule factory.json applies to `domain_name`,
compared without case: anything else is never printed, since it would become
the operator's CNAME. Status never resolves DNS and never says whether the
CNAME exists: it asks for it every time, unless it already does. The endpoint
is reported, never judged, like the foreman: it never changes a worker's
status, the report's status or the exit code. Without `foreman.public`,
Terraform is never run and nothing of it is shown: the report is what it was.

```text
Foreman: builder-1 · service active · reads 2/2 workers
  Tick: none yet · timer not enabled, inactive, no next run
  Operators: none named · nobody can act through the foreman
  Public: foreman.clientco.example · CNAME target example-foreman-1234567890.us-east-1.elb.amazonaws.com
  Next: Point a CNAME record for foreman.clientco.example at example-foreman-1234567890.us-east-1.elb.amazonaws.com, unless one already does: fffactory never reads or changes DNS.
```

The `Public:` line and its `Next:` follow the foreman's other lines, its
`Operators:` line among them, under an unknown foreman too.

## Readiness

A worker's own document is judged against factory.json
(`readinessVerdict`). Each finding makes it not ready; the first is its
summary and next action, the rest its details, in this order:

| Finding | Next action |
| --- | --- |
| It reports another hostname (compared without case) | Check in the admin console that the device is this factory's worker. |
| Bootstrap has not finished | Wait for the first boot, or check the instance's console output. |
| It is not Amazon Linux 2023 (`amzn`, `2023`) on `x86_64`, or its os-release is unreadable | Check that the machine is the factory's worker. |
| Less than 2 GiB free under `/opt/fffactory/releases` | Free space or grow `hosts[].root_volume_gib`. |
| No release, a damaged one, or another release than the pin | Install the pinned release with `fffactory apply`. |
| A host configuration whose SHA-256 is not that of the [host projection](host-protocol.md#the-host-projection) apply would send it | Repair the worker with `fffactory apply`. |
| No host configuration, or one `fffactory-admin` cannot read | Repair the worker with `fffactory apply`. |
| A service not `active` | Repair the worker with `fffactory apply`. |
| With a release active: an install recorded as running: "An install of release R started at T has not finished; it may still be running" | If it started more than 87 min ago (apply's activation timeout), repair the worker with `fffactory apply`; otherwise wait for it to finish. |
| With a release active: no install record, one that cannot be read, one that failed at a step, outside its steps (naming why) or in verification (naming the failed checks), or one of another release than the active one | Repair the worker with `fffactory apply`. |
| Base software ready, but repositories are unresolved or have never synchronized | Resolve the reported checkouts or run `fffactory apply`. |
| The repository result is unreadable or cannot be observed | Repair the worker with `fffactory apply`. |
| Dispatch is requested and its checked result is pending | Resolve the reported gate blockers, then run `fffactory apply`. |
| Dispatch has not been reconciled, differs from factory.json, or its result/trigger cannot be verified | Repair dispatch with `fffactory apply`. |

The expected digest is that of the projection apply sends the host, built from
factory.json's host for the pinned release by the same `projectHost`
(`src/domain/host-projection.ts`), Paseo secret reference, delivered
credential references and the log archive included. Status compares the whole
file, so a changed credential reference, or the log archive turned on or off,
reads as a configuration to repair with `fffactory apply`, which is how either
is delivered.

A running record may belong to an install that is still going, since an
interrupted or timed-out `fffactory apply` stops waiting but `host apply`
runs on, or to one that was killed; status cannot tell which, and a rerun of
apply is safe either way: it skips a worker whose install still runs
([host protocol §apply](host-protocol.md#apply)).

With none, the last install's verification decides. When an account is not
enrolled, the worker is not ready, software installed and enrollment pending
([readiness](readiness.md)). Each account's steps are status's own, named for
the hostname status resolved, never text from the worker; Paseo clients are
only mentioned, and never keep a worker from being ready:

```text
  not ready  builder-1 (example-builder-1): Software ready on release 0.1.0; enrollment pending: GitHub, OpenAI Codex, Claude Code
             Machine: running (i-0000000000000000a); Tailscale: online; Release: 0.1.0
               GitHub: Authenticate GitHub as factory on example-builder-1: run `tailscale ssh factory@example-builder-1`, then `gh auth login --hostname github.com --git-protocol https --web`, then `gh auth status --hostname github.com --active`
               ...
               Paseo clients: enrollment is checked from each client, not the worker
               Enrollment as `fffactory apply` last verified it, at 2026-09-30T12:09:00.000Z
             Next: Enroll each pending account on example-builder-1 as listed (tailnet SSH policy must let you log in there as `factory`), then verify the enrollment with `fffactory apply` and rerun `fffactory status`.
```

An account factory.json delivers to the host (`deliveredAccounts`, read from
factory.json, never the worker) names storing a valid credential instead,
with no login ([readiness §Enrollment](readiness.md#enrollment)):

```text
               GitHub: Replace the GitHub token, which example-builder-1 did not accept: run `fffactory secret set github-token`, then `fffactory apply`
```

The worker's next action carries the tailnet-policy caveat only while an
account is left to log in to: with only delivered accounts pending it is
"Enroll each pending account on HOST as listed, then verify the enrollment
with `fffactory apply` and rerun `fffactory status`."

Status reads the verification the last install recorded: it runs
unprivileged, and only root can check the runtime account's credentials. With
every account enrolled it is ready: "Ready on release <pin>".

## Statuses and exit codes

Statuses are doctor's: `ready`, `not_ready` (observed, and something is
missing, offline, drifting, unhealthy or pending) and `error` (status could not
observe it). A worker may also be `stopped` ([Workers](#workers)), which counts
as ready. The report's status is the worst of its inventories and workers.

| Exit | When |
| --- | --- |
| 0 | Every inventory and every worker is ready, or stopped; with no worker declared, every inventory is ready. The foreman never changes it ([§Foreman](#foreman)). |
| 2 | Inspection succeeded, but something is not ready, such as an offline worker. |
| 1 | Status failed: invalid arguments, a missing, invalid or incomplete factory.json, another account, or an inventory or worker it could not inspect. |

The full report is printed for exits 0, 2 and 1 alike once inspection starts,
except after an interrupt (SIGINT, SIGTERM or SIGHUP), which stops the tools it
runs: then no report is printed and `fffactory` exits with 128 plus the
signal's number ([plan and apply §Interruption](plan-apply.md#interruption)).

## Output

### Human-readable

```text
fffactory status, release 0.3.0
Factory example in AWS account 123456789012, us-east-1; factory.json pins release 0.1.0

Inventories:
  ready      EC2 instances: 2 instances carry the factory ID
  ready      Tailscale client: Logged in and running; 2 devices visible

Workers:
  not ready  builder-1 (example-builder-1): Offline in the tailnet
             Machine: running (i-0000000000000000a); Tailscale: offline; Release: unknown; Repositories: unknown; Dispatch: unknown
             Agents: unknown
             Next: Check that the instance is running and that Tailscale is up on it, then rerun `fffactory status`.
  ready      builder-2 (example-builder-2): Ready on release 0.1.0
             Machine: running (i-0000000000000000b); Tailscale: online; Release: 0.1.0; Repositories: synchronized; Dispatch: not_requested
             Agents: 1 working, 2 finished (busy)

Foreman: builder-1 · unknown (its host was not inspected: Offline in the tailnet)
  Operators: none named · nobody can act through the foreman

Not ready: 1 of 4 entries needs attention.
```

Each worker has one `Agents:` line: its agents counted by state, in
fffactory's order (`working`, `needing input`, `finished`, `failed`,
`stopped`), then its activity: `1 working, 2 finished (busy)`, `none (idle)`;
`unknown` when they were not read, `unknown (REASON)` when they could not be,
such as `unknown (its release predates fffactory's agent states)`.

After the workers, one `Foreman:` line: its host's key, its service and how
many of the workers its configuration names it reads; then one `Tick:` line;
then each worker it cannot read, unknown with why; then one `Operators:` line;
then, for a public foreman, its `Public:` line and what it leaves to do
([§A public foreman](#a-public-foreman)):

```text
Foreman: builder-1 · service active · reads 1/2 workers
  Tick: last dispatched, finished 2026-12-13T10:00:42.000Z · timer enabled, active, next 2026-12-13T10:15:42.000Z
  builder-2: unknown (Paseo could not be reached)
  Operators: alice@example.com, bob@github
```

The `Operators:` line lists the logins factory.json names, comma-separated,
in its order, or says `Operators: none named · nobody can act through the
foreman`; it is shown under an unknown foreman too, since it is
factory.json's.

The `Tick:` line says the last tick, `last OUTCOME, finished TIME`, `none yet`
before the first, or `last unknown (REASON)` for a record it cannot read; then
its timer, `timer enabled` or `timer not enabled`, its active state and `next
TIME` or `no next run`, or `timer unknown` when systemd could not say. An
inspection that does not report the tick, as from a release before it, says
`Tick: unknown (its inspection does not report the tick)`.

`reads unknown (REASON)` when its configuration was not read, the `Tick:` line
still under it, and `unknown (REASON)` with no `Tick:` line, its `Operators:`
line alone under it, when the foreman was not inspected ([§Foreman](#foreman)); `Foreman: none placed`
without one. It is never counted among the entries that need attention.

A stopped worker is labelled `stopped` and needs no attention; with every other
entry ready, the last line counts it:

```text
  stopped    builder-1 (example-builder-1): Stopped
             Machine: stopped (i-0000000000000000a); Tailscale: not_checked; Release: unknown; Repositories: unknown; Dispatch: unknown
             Agents: unknown
             Next: Start it with `fffactory worker start builder-1`, then rerun `fffactory status`.
  ready      builder-2 (example-builder-2): Ready on release 0.1.0
             ...

Foreman: builder-1 · unknown (its host is stopped)
  Operators: none named · nobody can act through the foreman

Ready: 1 of 2 workers is ready; 1 is stopped.
```

A factory that declares no worker says so, and how to add one; with its
inventories ready, it exits 0:

```text
Workers:
  none declared
  Next: Declare a host in factory.json's hosts, then create it with `fffactory apply`.

Foreman: none placed

Ready: no workers are declared.
```

Its JSON report has `workers: []` and `foreman: null`.

### JSON, schema version 2

`--json` prints one document, indented by two spaces, on standard output and
nothing else. Its structure is published as
[`schemas/status-report.schema.json`](../../schemas/status-report.schema.json);
`tests/cli/fixtures/status-report.json` is the example above:

- `schema_version`, `release` (the running CLI's) and `status`;
- `factory`: `factory_id`, `account_id`, `region` and the pinned `release`;
- `inventories`: checks shaped as doctor's (`id`, `title`, `status`,
  `summary`, `details`, `next_action`);
- `workers`: `key`, `hostname`, `status` (a check's, or `stopped`), `summary`,
  `details`, `next_action`, `machine` (`state`, `instance_id`), `tailnet`,
  `release`, `configuration`, `installation`, `repositories` (`state`,
  `unmanaged`), `dispatch` (`state`, `blockers`), `activity` (`state`:
  `busy`, `idle` or `unknown`; `reason`: why the agents could not be read, else
  null; `agents`: each agent's `id`, `state` and `dispatched`, null unless
  listed, the same object [worker inspect](worker-lifecycle.md#inspect)
  reports) and `enrollment`: null, or
  each account's `id`, `title`, `state` and structured `next_action`
  (`summary`, `login`, `commands`), null exactly when enrolled, for GitHub,
  OpenAI Codex and Claude Code (Paseo clients are not listed until Paseo runs
  on workers). `login` is null for an account factory.json delivers: its
  `commands` run where fffactory does;
- `foreman`: null when factory.json places none, else its host's `key` and
  `hostname`, `state` (`inspected`, or `unknown`: not inspected), `service`
  (the state systemd reports, `unknown` when not inspected), `reason` (why its
  targets were not read, null exactly when they were) and `targets`: null when
  not read, else each target's `key`, `state` (`readable` or `unknown`) and
  `reason` (null exactly when readable), and `tick`: null when the foreman was
  not inspected or its inspection does not report it, else `last` (`state`:
  `none`, `recorded` or `unreadable`; `outcome`, `started` and `finished`,
  null unless recorded; `reason`, why an unreadable record could not be read,
  else null) and `timer` (`enabled`, true, false or null; `active`; `next`, its
  next run or null) ([§Foreman](#foreman)), and `operators`: the logins
  factory.json names, in its order, `[]` when it names none; and, only for a
  public foreman,
  `public`: `domain_name`, `state` (`created`, `not_created` or `unknown`),
  `target`, the load balancer's DNS name, null unless created, and `reason`,
  null unless unknown ([§A public foreman](#a-public-foreman)). Absent
  without one, so a report without one is unchanged.

`next_action` is `null` exactly when `status` is `ready`. Adding a field, a
check or a worker state keeps `schema_version`; consumers ignore what they do
not know. Removing, renaming or redefining a field needs a new version. The
worker status `stopped` is such an addition
([#7](https://github.com/yaunder/fffactory/issues/7)), and so are `activity`
([#101](https://github.com/yaunder/fffactory/issues/101)), `foreman`
([#201](https://github.com/yaunder/fffactory/issues/201)), its `tick`
([#218](https://github.com/yaunder/fffactory/issues/218)), its `public`
([#243](https://github.com/yaunder/fffactory/issues/243)) and its `operators`
([#252](https://github.com/yaunder/fffactory/issues/252)). Version 2 redefined an
enrollment `next_action`'s `login` as nullable, for delivered accounts, and
dropped the tailnet-policy caveat from its `summary`
([#70](https://github.com/yaunder/fffactory/issues/70)). This deliberately
differs from [doctor's rule](doctor.md#json-schema-version-1), under which
changing the set of statuses needs a new version: it holds for every check and
the report's top-level `status`, whose enum stays `ready`, `not_ready` and
`error`, while a worker entry's `status` is its own enum, which may grow.

### What status never prints

Configuration values other than the factory ID, a key that passed its format
check, `aws.account_id`, `aws.region`, a public foreman's
`foreman.public.domain_name`, a validated domain name that DNS and its
certificate publish anyway, and `foreman.operators`' logins, which status
names on purpose: who can act is what the operator reviews
([§Foreman](#foreman)); the Tailscale tag is named only as
`tailscale.tag`. Tool output: not `tailscale`'s (it describes other devices),
not `ssh`'s standard error, not a worker's output that failed to parse. AWS or
SDK messages. It prints hostnames it derived, instance IDs, EC2 states, release
versions and digests the worker reported after validation, and the reasons
`host foreman inspect` reports, in fffactory's words on the worker side and
validated by the CLI side as one line of printable text, and a public
foreman's load balancer DNS name once it passed the domain-name rule. Never the
last tick's summary or why it was skipped or failed, and never Terraform's
output text or standard error, whose diagnostics file it names.

## Layer mapping

| Layer | Module | Responsibility |
| --- | --- | --- |
| Domain | `src/domain/status.ts` | Machines and the EC2 inventory, worker inspections, facts and verdicts (`WorkerState`, with `stopped`); the inventory checks; `machineVerdict`, `stoppedWorkers`, `poweredDownWorkers` (the resize guard's stopped or stopping workers), `locateWorker`, `readinessVerdict`, `inspectionVerdict`; `SUPPORTED_BASE`, `MIN_AVAILABLE_BYTES`; the report, a stopped worker counted ready. Pure. |
| Domain | `src/domain/status.ts` | The foreman as status reports it (`ForemanStatus`, `foremanStatus`), with the operators factory.json names, and why it was not asked (`foremanUnread`); the report carrying it, never judged by it. Pure. |
| Domain | `src/domain/control-plane.ts` | `agentActivity`: a worker's agents as status reports them. Pure. |
| Domain | `src/domain/foreman-endpoint.ts` | A public foreman's endpoint from the factory root's outputs (`ForemanEndpoint`, `foremanEndpointOf`, `endpointUnread`, `FOREMAN_ENDPOINT_OUTPUT`), carried on `ForemanStatus.endpoint`. Pure. |
| Application | `src/application/foreman-endpoint.ts` | `readForemanEndpoint`: the outputs through `Provisioner.output` at the factory root (`factoryTarget`), a failure the endpoint unknown with why; nothing without a public foreman. Shared with apply. |
| Application | `src/application/status.ts` | `factoryStatus`: completeness, the account check, the inventories, each worker, its agents read through `readAgents` (`src/application/control-plane.ts`) once dispatch has been, and on the foreman's host the foreman's inspection through `inspectForeman` (`src/application/inspect-foreman.ts`) beside its repositories and dispatch, with factory.json's `foreman.operators`. |
| Application | `src/application/inspect-dispatch.ts` | Reads dispatch through the fixed activator operation. |
| Application | `src/application/machine-inventory.ts` | The `MachineInventorySource` port. |
| Infrastructure | `src/infrastructure/ec2-inventory.ts` | `ec2MachineInventory` over `DescribeInstances` (AWS SDK for JavaScript v3), paged, within one deadline; also teardown's tagged VPC listing over `DescribeVpcs` ([provisioning §Tagged VPCs](provisioning.md#tagged-vpcs)). |
| CLI adapter | `src/cli/commands/status.ts` | Arguments, the refusals, the human and JSON reports, the exit code, this release's Terraform tree for a public foreman's outputs (`terraformDirectory`, `src/cli/commands/planning.ts`); the `Agents:` line laid out by `src/cli/presentation/agents.ts`, the `Foreman:` lines, the `Operators:` line and the `Public:` line by `src/cli/presentation/foreman.ts`. |

Tests: `tests/domain/status.test.ts` (every finding and its order, a drifted
configuration, every install record state, a running one that may still be
going, a failure outside the steps, enrollment pending with each account's
steps named for the resolved hostname, Paseo clients never counted, every
uninspected outcome (an older protocol's worker brought forward by the pinned
release's apply), the machine and tailnet stages, a stopped machine's own
verdict, the workers stopped and those stopped or stopping, the inventory
checks, the report's status and a stopped worker keeping it ready, the
foreman inspected, its configuration not read, not inspected, why its host was
not asked, its tick as its inspection reports it or none from a release before
it, its operators as given whether or not inspected, and the report carrying
it unjudged, a failed tick and none named too),
`tests/application/status.test.ts` (a ready factory; a duplicate and a missing
hostname, and a device without the factory's tag, refused with the next action
and never connected to; the tag read from factory.json; each worker's
configuration compared with the projection apply would send it; enrollment
pending reported with each account's state, and a delivered account's steps
from factory.json; an offline worker and one SSH
cannot reach with an unknown release; no release; unprovisioned and stopped
machines not connected to, a stopped one with its own verdict; an unreadable
EC2 inventory; Tailscale logged out; another account refused before any
inventory; an incomplete factory.json refused before AWS; each reached
worker's agents read after dispatch and never the work inspection, a busy
worker still ready; a worker not reached with unknown activity and its control
plane never asked; an outdated worker's and a missing control plane's reason;
the foreman inspected on its host beside its repositories and dispatch, a
target it cannot read unknown with why and the report still ready, none placed
and no host asked, its host offline, stopped or without a release reading
unknown and never asked, and an inspection not had unknown in fffactory's words;
the foreman's operators factory.json's, its host reached or not, none named
`[]`, the report still ready;
a public foreman's endpoint read once from the factory root's outputs at the
state bucket, created, not created yet, and unknown with why and its
diagnostics file, or with its Terraform tree unmaterialized, the report still
ready, shown though its host was not reached, and without one Terraform never
asked and no endpoint),
`tests/domain/foreman-endpoint.test.ts` (the output's name, a DNS name the
target, AWS's capitals kept, null or absent not created, anything else unknown
and never printed),
`tests/application/inspect-dispatch.test.ts` (the fixed dispatch inspection
command, exit-status agreement, and fail-closed handling of untrusted answers),
`tests/infrastructure/ec2-inventory.test.ts` (stubbed calls, and the real SDK
against `tests/support/stub-ec2-instances.ts`), `tests/cli/status.test.ts`
(exit codes 0, 2 and 1, no lock taken, no report once interrupted, the human
report, a factory declaring no worker exiting 0 with how to add one and an empty
`workers` in JSON, the JSON report against the fixture and the schema, each worker's
`Agents:` line and its `activity` in JSON, enrollment pending
in both, a delivered credential not accepted in both, with no login, and a stopped worker
exiting 0 with the start command, its JSON
verdict `stopped`, and beside a worker that needs
attention still exiting 2; the `Foreman:` lines and the JSON `foreman` against
the schema, a target unknown with why, an inspection not had, none placed, and
the schema refusing a `foreman` or its `tick` that breaks its rules; the
`Tick:` line and the JSON `tick` for a failed tick, exit 0, for an older
inspection without it and for a record it cannot read; a public foreman's
`Public:` line and its `Next:`, created, not created and unknown, each exiting
0, its JSON `public` against the schema, the schema refusing one that breaks
its rules, and, without one, Terraform never asked and both reports as they
were; the `Operators:` line and the JSON `operators`, named in order and none
named, against the schema, the schema refusing operators that break their
rules), and `tests/cli/status-executable.test.ts` (the
spawned executable with stand-in `tailscale` and `ssh` on a private PATH, STS
and EC2 stubs: an offline worker exits 2 with an unknown release and is never
connected to; a device with the worker's name but not the factory's tag exits
2, is never connected to and has neither tag printed; an unreachable one exits
2; a ready one exits 0, its activity read through the activator and its
foreman inspected as `fffactory-admin`, its tick carried; one without a release reports `none`),
`tests/cli/presentation/agents.test.ts` (the `Agents:` line) and
`tests/cli/presentation/foreman.test.ts` (the `Foreman:` lines and the `Tick:`
line: each outcome, none yet, an unreadable record, a timer unknown or not
enabled, before the workers it cannot read, and an inspection without it; the
`Operators:` line, named in order or none named, after the workers it cannot
read, under an unknown foreman too; the `Public:` line and its `Next:` for
each endpoint state, under an unknown foreman too).

Introduced by v2 epic E2 ([phase 2](../roadmap/fffactory-v2-roadmap/phases/phase-2.md)), with the
configuration comparison, install record and enrollment; the `stopped` verdict by
[#7](https://github.com/yaunder/fffactory/issues/7); delivered accounts' next actions and
schema version 2 by [#70](https://github.com/yaunder/fffactory/issues/70); each worker's
agents by [#101](https://github.com/yaunder/fffactory/issues/101); the foreman by
[#201](https://github.com/yaunder/fffactory/issues/201)
([foreman phase 4](../roadmap/factory-foreman/phases/phase-4.md)); its tick by
[#218](https://github.com/yaunder/fffactory/issues/218)
([foreman phase 6](../roadmap/factory-foreman/phases/phase-6.md)); a public
foreman's endpoint by [#243](https://github.com/yaunder/fffactory/issues/243)
([decision 0004](../decisions/0004-public-foreman.md)); its operators by
[#252](https://github.com/yaunder/fffactory/issues/252)
([decision 0005](../decisions/0005-foreman-roles.md)).
