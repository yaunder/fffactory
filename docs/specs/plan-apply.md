# Plan and apply

`fffactory plan` shows the factory's plan from factory.json and live state, and
saves it; `fffactory apply` applies exactly one approved plan under the
factory-wide lock. Apply is staged: infrastructure is the factory root module's
Terraform; workers install and verify the release; repositories are reconciled;
then the Paseo control plane is installed and reconciled
(v2 epic E2); dispatch is reconciled
from its gates; and the observed outcomes are verified end to end. All stages
run under the same lock, in the same approved plan and operation record. A single `fffactory apply`
therefore provisions a new worker, waits for its first boot, then installs and
verifies it ([below](#waiting-for-a-new-worker)). Design: [fffactory-v2.md §plan](../designs/fffactory-v2.md#plan),
[§apply](../designs/fffactory-v2.md#apply),
[§Failure behavior](../designs/fffactory-v2.md#failure-behavior),
[§Release and compatibility model](../designs/fffactory-v2.md#release-and-compatibility-model),
[§upgrade](../designs/fffactory-v2.md#upgrade) and
[§Refusals until lifecycle work lands](../designs/fffactory-v2.md#refusals-until-lifecycle-work-lands).
`fffactory upgrade` ([below](#upgrade)) runs the same operation after moving
factory.json's release pin to the running release.

## Before anything reaches AWS

Both commands:

1. resolve and validate factory.json, printing first the command's header,
   laid out as [CLI output](cli-output.md) describes:

   ```text
   fffactory plan · release 0.3.0
   Instance  /work/.fffactory/factory.json (nearest .fffactory/factory.json)
   ```

   The path is the selected factory.json's, whole: under the operator's home
   directory it is shown from `~`
   (`Instance  ~/test-factory/.fffactory/factory.json (--instance)`), and it is
   never shortened further, since it is how the operator tells which
   factory.json the command acts on. The source is named in `describeSource`'s
   words, the ones doctor's JSON summary publishes
   ([instance configuration §Instance discovery](instance-configuration.md#instance-discovery)),
   never a second mapping;
2. run the account check and refuse, with doctor's summary, details and next
   action, unless the caller is in `aws.account_id`
   ([instance configuration §Credentials](instance-configuration.md#credentials));
3. materialize this release's assets, whose SHA-256 is the release's asset
   identity, and run the managed Terraform from their `terraform/` tree;
4. refuse unless this fffactory is the release factory.json pins (the CLI/pin
   match guard), and unless factory.json is
   [complete](instance-configuration.md#completeness), listing each missing
   field `is required to plan`.

### How refusals are shown

A refusal of `plan`, `apply` or `upgrade` that concerns its plan (the pin
guard, an incomplete factory.json, an unready state bucket, a held lock, the
D11 and stopped-worker refusals, an unreadable Terraform plan and a saved
plan's) goes to standard error, after a blank line that separates it from the
header on a terminal: an error status line (`✖`), each reason indented under
it, `Nothing was applied.` where the refusal concerns a change, and, where
there is something to do, a closing Next block. A command it names repeats the
`--instance` and `--profile` the refused command was given, quoted for a POSIX
shell. Each example below shows it. The account check's refusal (2) and an
invalid factory.json keep their own lines, as every other command prints them,
until those commands are restyled.

### CLI/pin match guard

Only the release factory.json pins may plan or change the factory
(`pinRefusal`, `src/domain/plan.ts`). The pin is a configuration value, so it
is never echoed:

```text
✖ Refusing to plan: factory.json pins another fffactory release than this one, 0.3.0: only the pinned release may plan or change this factory. Install the release factory.json pins, or move the pin to 0.3.0 with `fffactory upgrade`.
```

When the pin is a later release than the running one, the refusal ends
`Install the release factory.json pins: fffactory never moves a pin back to an
earlier release.` instead. A factory.json without a pin is left to the
completeness check. Moving the pin is [`fffactory upgrade`](#upgrade)'s.

| Command | Guarded | Why |
| --- | --- | --- |
| `plan`, `apply` | Yes | They plan and change the factory. |
| `secret set` | Yes, before reaching AWS: `Refusing to store the secret: ...` | It writes Secrets Manager and factory.json ([secrets](secrets.md)). |
| `upgrade` | By its own rules ([below](#upgrade)) | Moving the pin to the running release is what it does. |
| `worker stop`, `worker start`, `worker terminate` | Yes, after the account check and before the lock: `Refusing to stop the worker: ...` | They change a worker's machine under the lock ([worker lifecycle](worker-lifecycle.md)). |
| `teardown` | Yes, after the account check and before the state bucket is asked anything: `Refusing to remove the factory: ...` | It removes the whole factory ([teardown](teardown.md)). |
| `init` | No | It changes no factory: it pins the running release in a new document and keeps an existing pin. |
| `lock break` | No | It changes no factory state, and an upgrade interrupted before it moved the pin leaves a lock only its later release is at hand to break; confirming the lock ID guards it ([provisioning §Lock](provisioning.md#lock)). |
| `doctor`, `status`, `validate`, `assets`, `host` | No | They read, or act only on this machine or worker: a mismatched CLI may still diagnose. |

## Plan

```text
fffactory plan [--instance PATH] [--profile NAME]
```

Planning changes nothing and takes no lock, not even Terraform's own: its
`terraform plan` runs with `-lock=false`
([provisioning §Operations](provisioning.md#operations)), so a `plan` that is
killed leaves no Terraform state lock behind. Refusing while the factory is
locked (3) and binding the saved plan to the state's revision guard
consistency instead. The plan `apply` makes for itself, under the factory lock,
keeps Terraform's state lock as well.

1. When the state bucket does not exist, the plan is
   [backend bootstrap's](provisioning.md#backend-bootstrap): planned as
   bootstrap plans it, create-only, into a new plan directory's
   `backend.tfplan`, and saved as a [bootstrap plan](#saved-plans). It is
   shown as bootstrap shows it, then where it is saved and how to apply
   exactly it; exit 0:

   ```text
   ── Plan: backend bootstrap ──────────────────────────
     Factory   Test factory (fff-abcd1234)
     Account   123456789012 · eu-west-2
     Release   0.3.0

     State bucket     fff-abcd1234-state, which does not exist yet
     Infrastructure   1 to add, 0 to change, 0 to destroy
       + module.state_bucket.aws_s3_bucket.state

   Saved as plan b7q2m9xk, until 2026-09-30T13:00:00.000Z.
   The factory itself is planned once the state bucket exists.

   ── Next ─────────────────────────────────────────────
     Apply exactly this plan:
       $ fffactory apply --plan-id b7q2m9xk --profile factory
     Then plan the factory:
       $ fffactory plan --profile factory
   ```

   Both commands repeat `--instance` and `--profile` as a factory plan's
   does (5). `fffactory apply --plan-id B` then creates the bucket without a
   terminal and stops
   ([Applying a saved bootstrap plan](#applying-a-saved-bootstrap-plan)); the
   next `fffactory plan` finds the bucket and plans the factory. A bootstrap
   plan Terraform shows doing more than create, or nothing, or that cannot be
   read, is refused as Terraform's plan fffactory cannot apply; it saves
   nothing, and its plan directory is removed. `fffactory apply` at a terminal
   still bootstraps interactively, after its own approval
   ([Apply](#apply) 1).
2. A bucket bootstrap did not finish is refused as bootstrap refuses it.
3. While the factory is locked, planning is refused with the holder
   ([provisioning §Lock](provisioning.md#lock)): a plan made during another
   operation would be stale.
4. The infrastructure stage is planned (next section), with the log archive
   first when factory.json enables it, then the workers stage
   ([below](#the-workers-stage)), Paseo control-plane changes derived from each
   worker's inspection, repository reconciliation for every declared worker,
   the complete requested dispatch projection, the foreman's host's lanes with
   it (or dispatch stopped), and
   end-to-end verification.
5. The plan is printed, as the `Plan` section, then the plan saved, and a
   closing Next block applying exactly it:

   ```text
   fffactory plan · release 0.3.0
   Instance  /work/.fffactory/factory.json (nearest .fffactory/factory.json)

   ── Plan ─────────────────────────────────────────────
     Factory   Test factory (fff-abcd1234)
     Account   123456789012 · eu-west-2
     Release   0.3.0

     Infrastructure   2 to add, 0 to change, 0 to destroy
       + module.network.aws_vpc.this
       + module.hosts.aws_instance.host["builder-1"]
     Workers          one at a time
       ~ builder-1   install release 0.3.0 and host configuration, then verify
     Control plane    before worker activation
       ~ builder-1   paseo-package, service-definition, listen-address, password
     Repositories     one worker at a time
       ~ builder-1   reconcile 0 placed repositories as factory; preserve and report unmanaged checkouts
     Dispatch         after every readiness gate
       ~ builder-1   stop any foreman's tick; remove any legacy dispatch schedule and skill
     Verification     end to end: observe each worker's release, repositories, Paseo and actual dispatch trigger

   Saved as plan k3x9q2ab, until 2026-09-30T13:00:00.000Z.

   ── Next ─────────────────────────────────────────────
     Apply exactly this plan:
       $ fffactory apply --plan-id k3x9q2ab
   ```

   The apply command repeats the `--instance` and `--profile` the plan was
   given, quoted for a POSIX shell where needed (`--instance
   '/elsewhere/it'\''s my factory.json'`), since a saved plan applies only
   with the same factory.json. The section names the factory, its account and
   Region, and the release; the factory.json is the header's. Each stage is a
   row, its label aligned with the others'
   ([CLI output §Rows](cli-output.md#rows)), and its changes are indented under
   it, each worker by its key alone (its hostname is the factory ID and the key).
   The infrastructure row tallies the changes, then shows each with Terraform's
   symbol: `+` create, `~` update, `-` delete, `-/+` and `+/-` replace (in
   color, green, yellow, and red for a delete or replacement); any other set of
   actions is shown by name, and reads and no-ops are left out. Without
   infrastructure changes the row reads `no changes`. A worker's change in a
   stage is marked `~`; a worker the stage sends nothing (stopped, or whose
   Paseo is unchanged) has no glyph. Every plan is saved, even one with nothing
   to change. A factory that declares a worker has the workers, control-plane,
   repository, dispatch and verification stages' changes; one that declares
   none has no stage after the infrastructure
   ([An empty factory](#an-empty-factory)). A saved plan contains the dispatch
   projection; a record without it is damaged and is never applied.

   Each worker's Dispatch row names, before its trigger action, the
   repositories factory.json places on it, which dispatch reconcile registers
   through the worker's execution backend
   ([dispatch §Repository registration](dispatch.md#repository-registration)):

   ```text
     Dispatch         after every readiness gate
       ~ builder-1   register 3 placed repositories as Paseo projects; stop any foreman's tick; remove any legacy dispatch schedule and skill
       ~ builder-2   register 1 placed repository as a Paseo project; remove any legacy dispatch schedule and skill, then enable the foreman's tick …
   ```

   A worker placing none has the trigger action alone, as above: with nothing
   placed the backend is asked nothing, so there is nothing to register. The
   count is the Repositories row's, from factory.json, so a saved plan, bound to
   factory.json's text, records nothing more for it. Apply performs only what
   the reviewed plan described: dispatch reconcile registers the placed
   checkouts present on disk and nothing else, and never deletes a project.

   The trigger action is what `dispatch reconcile` does
   ([dispatch §Activation](dispatch.md#activation)): on the foreman's host with
   dispatch requested, `remove any legacy dispatch schedule and skill, then
   enable the foreman's tick with PROVIDER/MODEL, mode MODE`; on any other
   host, or with dispatch not requested, `stop any foreman's tick; remove any
   legacy dispatch schedule and skill`, worded for a host that never carries
   the tick too. Its launch settings are factory.json's `foreman.dispatch`,
   which the dispatch projection no longer carries
   ([host protocol §The dispatch projection document](host-protocol.md#the-dispatch-projection-document));
   a saved plan records them as `launch` (`provider`, `model`, `mode`), `null`
   when not requested. A record carrying the `schedule` a release before host
   protocol version 2 saved in its place is unreadable, never applied.

   The foreman's host's row ends with its lanes, after its launch settings
   (`…, mode default, lanes epic 2 and issue 1`): a change of them alone
   changes this row, never the Control plane's
   ([dispatch §Activation](dispatch.md#activation)). A saved plan records them
   beside the launch settings, and a requested one without them is damaged.

### An empty factory

factory.json may declare no worker, `hosts: []`, as
[`fffactory worker terminate KEY`](worker-lifecycle.md#terminate-remove) leaves
it after removing the last host; it is complete
([instance configuration §Completeness](instance-configuration.md#completeness)).
Its plan is the factory's shared infrastructure alone: the
[projection](provisioning.md#terraform-inputs) has no hosts and no Paseo
passwords, Terraform plans no instance, and the hosts' policy allows only the
Tailscale enrollment key. In place of the workers and later stages the plan
shows how to add one:

```text
── Plan ─────────────────────────────────────────────
  Factory   Test factory (fff-abcd1234)
  Account   123456789012 · eu-west-2
  Release   0.3.0

  Infrastructure   no changes
  Workers          none declared. Declare a host in factory.json's hosts, then create it with `fffactory apply`.
```

Its `fffactory apply` repeats the `--instance` and `--profile` the plan was
given.

Apply asks for the approval of that plan and applies it as any other, under the
lock and its record. It installs nothing and reaches no worker. Its Result keeps
the guidance, with no repository, control-plane or dispatch rows and no Next
block; exit 0, never partial:

```text
── Result ───────────────────────────────────────────
    Infrastructure     no changes
    Workers            none declared. Declare a host in factory.json's hosts, then create it with `fffactory apply`.
  ✔ Verification       The factory is ready: it declares no workers
    Operation record   s3://fff-abcd1234-state/fff-abcd1234-operations/2026-09-30T12:00:00.000Z-aaaaaaaa.json
```

`upgrade` moves the pin of an empty factory the same way.

A host declared later is a plain create, applied and waited for
([Waiting for a new worker](#waiting-for-a-new-worker)) as any new worker: under
a new key, or under the key just removed, since Terraform no longer records it
and the D11 refusal concerns only a recorded key no longer declared. Its
`instance_type` and `root_volume_gib` need not be the removed host's.

### The infrastructure stage

`planInfrastructure` (`src/application/plan-factory.ts`), which `apply` also
runs under the lock:

1. reads the revision of the factory's Terraform state (below), before
   anything else, so any later state write is seen;
2. with `log_archive.enabled`, checks the log archive
   ([provisioning §Log archive readiness](provisioning.md#log-archive-readiness))
   and plans it (`planArchive`, `src/application/log-archive.ts`, decision D5
   of the worker log archive's Phase 1):
   - missing: the state-less `archive` root module is planned with the
     [archive projection](provisioning.md#terraform-inputs), no backend
     settings, into the plan's private directory as `archive.tfplan`, and read
     back with `showPlan`. It may only create, as backend bootstrap's plan
     may: a plan doing anything else, creating nothing or unreadable is
     refused as Terraform's plan fffactory cannot apply, listing each
     offending resource, and nothing is saved;
   - present and ready: nothing is planned for it. A factory applied again
     after [teardown](teardown.md), which keeps the archive, adopts it;
   - present but lacking any of its settings: refused as an unready state
     bucket is ([provisioning §Log archive readiness](provisioning.md#log-archive-readiness)),
     before anything is planned or saved.

   Without `log_archive.enabled`, nothing is asked of S3 about it and nothing
   is planned for it: the plan, its review and its record are what they were
   before the archive existed;
3. reads the host keys the state records, the factory root's `host_keys`
   output, with `Provisioner.output`. Before the first apply the state has no
   outputs and records none. An output that is not a list of strings is
   refused: `the factory's Terraform state records host keys that cannot be
   read`;
4. refuses removing a recorded host key (D11, below);
5. plans the factory root module with factory.json's
   [projection](provisioning.md#terraform-inputs) and the backend setting
   `bucket`, into the plan's private directory, and reads the saved plan back
   with `showPlan`. A plan that cannot be read, including a change naming no
   action, is refused;
6. refuses a plan that does anything to a host machine but create it, update it
   in place or leave it, such as destroying or replacing it (D11, below).

The log archive is shown in the plan as its own row, before the
infrastructure's: its bucket name
([instance configuration §Log archive](instance-configuration.md#log-archive)),
then `created` when the plan creates it or `present` when it plans nothing for
it. Its resources are the archive root's, never counted in the infrastructure
row's tally or listed under it, which are the factory root's:

```text
── Plan ─────────────────────────────────────────────
  Factory   Test factory (fff-abcd1234)
  Account   123456789012 · eu-west-2
  Release   0.3.0

  Archive          fff-abcd1234-logs-123456789012-eu-west-2-an, created
  Infrastructure   2 to add, 0 to change, 0 to destroy
    + module.network.aws_vpc.this
    + module.hosts.aws_instance.host["builder-1"]
  ...
```

A factory without the archive has no such row.

### The workers stage

Every worker factory.json declares, in its order, gets the release
factory.json pins and its [host projection](host-protocol.md#the-host-projection),
and is verified, whatever it runs now: the steps are idempotent, so rerunning
apply converges what remains. The stage's changes therefore depend only on
factory.json's text and the release, which a saved plan is bound to; they are
shown after the infrastructure's, one line per worker, and approved with them.
`declaredWorkers` (`src/domain/plan.ts`) makes them, and `planSection`
(`src/cli/presentation/plan.ts`) shows them.

Under the lock, after the infrastructure stage (applied, or with no changes
skipped: no Terraform apply runs), `applyWorkers`
(`src/application/apply-workers.ts`) takes the workers one at a time:

1. If the running executable carries no worker executable, as when run from
   source, every worker is skipped before the tailnet is read: `This fffactory
   carries no worker executable: it runs from source, not from a built
   release`.
2. A worker the approved plan skips as stopped is sent nothing
   ([below](#stopped-workers)). The peer view is read once; each other worker
   is found by the [hostname-match rule](host-protocol.md#finding-the-worker),
   or skipped with status's reason and next action. A worker whose machine this
   apply created is instead waited for while it boots
   ([below](#waiting-for-a-new-worker)). Before any upload, an existing worker
   with approved Paseo maintenance is asked for its agents. Busy or unknown
   activity by the [busy rule](control-plane.md#the-busy-rule) defers it
   without upload or activation, leaving its complete current release in
   place: it is skipped, `Paseo maintenance is deferred while agents may be
   busy` ([control plane §Pre-activation
   deferral](control-plane.md#pre-activation-deferral)). Finished agents never
   defer it.
3. The release tarball is uploaded and activated with its embedded digest and
   the host projection on standard input ([host protocol §apply](host-protocol.md#apply)):
   the one `projectHosts` builds from factory.json's hosts, Paseo secret
   reference included, whose digest plan and `status` expect. It carries the
   log archive while factory.json enables it, so enabling or disabling the
   archive is delivered here, as a host install, and plans no Paseo change
   ([host protocol §The host projection](host-protocol.md#the-host-projection)).
   While it works apply streams a row per step into its `Applying` section,
   the worker by its key alone: `KEY   uploading N MiB`, then `KEY   installing
   and verifying (can take many minutes)` ([Apply](#apply)).
4. A worker counts as installed only once `host apply` answered with its
   verification, in a document for that worker and release. A known skip (not
   found, offline, an SSH login refused, an upload SSH could not finish,
   bootstrap not finished, an install still running on it) leaves the rest to
   be attempted; an install or verification failure stops the rollout, and the
   remaining workers are not attempted. A new worker whose first boot did not
   finish in time fails without stopping the rollout: no install step ran on
   it. Each outcome is written to the operation record as it ends. When the
   activation times out or its connection drops, `host apply` may still be
   installing: the worker fails with that said, and its next action is to wait
   for that install, then rerun.

With the log archive enabled, the install's `collector` step installs the
collector and enables its timer
([host protocol §The collector step](host-protocol.md#the-collector-step));
disabled, it removes them. A worker counts as installed once that step has
written them and systemd took the timer: it never waits for a collection or an
upload. The collector's runtime health (its last upload, backlog or last error)
is no part of `host verify`, of the services a worker reports
(`WORKER_SERVICES`: `tailscaled` alone) or of any dispatch gate
([dispatch §Gate matrix](dispatch.md#gate-matrix)): a collector failing, or S3 refusing it, never fails
an install, never makes a worker unready and never holds dispatch back. It
shows only in the archive's heartbeats and the worker's journal
([collector §Credentials and publishing](collector.md#credentials-and-publishing)).
The `collector` step's own failure is another matter: one that cannot write or
remove its files, or whose `systemctl` fails, fails the install like any step,
with its step log, and the worker's `worker_release` dispatch gate
([dispatch §Gate matrix](dispatch.md#gate-matrix)) stays pending until a
rerun installs it.

The install's last step, `foreman`, installs the foreman's service on the host
factory.json places the foreman on, and removes it from every other
([host protocol §The foreman step](host-protocol.md#the-foreman-step)). Unlike
the collector's, the foreman's health is the install's: the step restarts the
service on every activation and succeeds only once it is active and its
health endpoint answers on the host's tailnet address, so a foreman that does
not serve fails its host's install like any step.

Apply's Result then has a row per worker, in factory.json's order, by its key
alone: its workers-stage outcome, then, under it, each later stage that ran for
it ([Apply](#apply)). Every pending action is collected in the one closing Next
block. An installed worker with enrollment pending and a skipped one:

```text
── Result ───────────────────────────────────────────
    Infrastructure     no changes
  ! builder-1          installed and verified · enrollment pending (3)
    ✔ Control plane   applied
    ✔ Repositories    synchronized
      Dispatch        not requested
  ↷ builder-2          skipped · Offline in the tailnet
    ↷ Repositories    skipped
    ↷ Dispatch        skipped
  ! Verification       The factory is not ready: 1 of 2 workers need attention · enrollment pending on 1 worker
    Operation record   s3://fff-abcd1234-state/fff-abcd1234-operations/2026-09-30T12:00:00.000Z-aaaaaaaa.json

── Next ─────────────────────────────────────────────
  builder-2: Check that the instance is running and that Tailscale is up on it, then rerun `fffactory apply`.

  On builder-1, log in as factory (tailnet SSH policy must allow it):
    $ tailscale ssh factory@fff-abcd1234-builder-1

  1. GitHub
     $ gh auth login --hostname github.com --git-protocol https --web
     $ gh auth status --hostname github.com --active
  2. OpenAI Codex
     $ codex login --device-auth
     $ codex login status
  3. Claude Code
     $ claude auth login
     $ claude auth status

  Return to your workstation:
    $ exit
  Refresh enrollment verification, reviewing the new plan:
    $ fffactory apply
  Then confirm:
    $ fffactory status
  Paseo clients: enrollment is checked from each client, not the worker
```

| Worker outcome | Status | Its row says |
| --- | --- | --- |
| Installed, every account enrolled | `✔` ready | `installed and verified · every account enrolled` |
| Installed, accounts to enroll | `!` action needed, never `✔` | `installed and verified · enrollment pending (N)` |
| Skipped | `↷` skipped | `skipped · SUMMARY` |
| Failed | `✖` failed | `failed · SUMMARY` |
| Not attempted after a failure | `◌` not attempted | `not attempted · the rollout stopped at the failure above` |
| Stopped | `◼` stopped | ``stopped · nothing was sent to it; to install it, start it with `fffactory worker start KEY`, then apply again`` |

A worker's status is its worst stage's (a failure, then action needed, then a
skip, then ready): an installed, enrolled worker whose control plane is
deferred or failed, whose repositories are unresolved, or whose dispatch is
pending or failed is not shown ready. A stage row that sends nothing, such as
dispatch not requested, has no glyph; a stopped worker has no stage rows, as no
stage sent it anything. A later stage skipped for the reason the workers stage
already gave says only `skipped`. Summaries are shown as data, never read for
inline code.

A worker whose execution backend left placed checkouts unregistered has a
`Registration` row after its Dispatch row, which still says how dispatch ended,
naming each such checkout with fffactory's short reason, as data, in the words
the verification records; its worker row is then `!`, never `✔`, and the Next
block says ``Rerun `fffactory apply` `` for it once. When every checkout was
registered or already present, or the worker reported no registration, there
is no such row:

```text
  ! builder-1          installed and verified · every account enrolled
    ✔ Control plane   applied
    ✔ Repositories    synchronized
    ✔ Dispatch        active
    ! Registration    1 placed repository not registered
      /workspace/repos/product is not registered: registering it as a Paseo project timed out
  ! Verification       The factory is not ready: 1 of 1 workers need attention
    Operation record   s3://fff-abcd1234-state/fff-abcd1234-operations/2026-09-30T12:00:00.000Z-aaaaaaaa.json

── Next ─────────────────────────────────────────────
  builder-1: Rerun `fffactory apply`
```

Each account's steps are apply's own, named for the hostname it resolved, never
text from the worker ([readiness §Enrollment](readiness.md#enrollment)). An
account whose API credential factory.json delivers to the worker, as the host
projection apply streamed says, is enrolled by apply itself; when the worker
did not accept it, its step comes first, once for every worker it concerns,
with no login: store a valid one, then apply again
([credential delivery §Renewal](credential-delivery.md#renewal)):

```text
── Next: enroll 1 account on builder-1 ──────────────
  Replace the GitHub token, which builder-1 did not accept:
    $ fffactory secret set github-token
  Refresh enrollment verification, reviewing the new plan:
    $ fffactory apply
  Then confirm:
    $ fffactory status
  Paseo clients: enrollment is checked from each client, not the worker
```

Failed and not-attempted workers' rows go to standard error. The exit status is 0 when every
worker was installed and verified or is stopped, 2 when one was skipped and
none failed, and 1 when one failed, including a new worker whose first boot did
not finish in time. A checkout left unregistered also exits 2, never 1, and
never changes a failure's 1. The dispatch stage never fails a skipped worker: it
reports it `skipped` and sends it nothing. A deferred worker also bypasses the
control-plane stage, but one skipped for another reason that the tailnet still
locates goes through the control-plane stage, which may fail it (exit 1). Exit
0 means every worker is ready or stopped, but for the accounts a human
enrolls: fffactory cannot enroll them, so pending enrollment still counts as
installed, and the Next block names each step. A failed install leaves that
worker on the requested release, active and unhealthy; its next action names
the failed step's log, and a rerun repairs it.

`plan` inspects each existing worker through the read-only host protocol to
derive its Paseo changes. A worker created by the Terraform plan is known to
have no active release and is not contacted.

#### Waiting for a new worker

When the infrastructure stage created a worker's machine (the approved plan
creates its `aws_instance`, `module.hosts.aws_instance.host["KEY"]`;
`createdWorkers` in `src/domain/plan.ts`), that worker is still booting when
the workers stage reaches it: cloud-init runs its
[bootstrap](worker-bootstrap.md#steps), which joins the tailnet and then writes
its completion marker. Apply waits for it, so one apply provisions, installs
and verifies it (`awaitFirstBoot`, `src/application/apply-workers.ts`; the
rules in `src/domain/rollout.ts`):

1. While the tailnet shows it as a booting worker does before Tailscale is up
   on it (no device with its name, the device offline, or no Tailscale SSH host
   key or address listed yet), apply looks again every 15 s
   (`FIRST_BOOT_POLL_MS`), reading the peer view afresh.
2. Once the match rule finds it, the release is uploaded once and activated.
   While `host apply` refuses with `bootstrap_incomplete`, apply activates the
   same uploaded tarball again every 15 s.
3. Once `host apply` answers otherwise, the worker's outcome is that answer's,
   as for any worker.

A duplicate name, a device without the factory's tag, or an unavailable peer
view, at the first look or any later one, is refused at once and the worker
skipped, as the match rule says: waiting never makes a guess safe.

The wait is bounded by `FIRST_BOOT_DEADLINE_MS`, 15 minutes from the first
look. A first boot usually takes a few minutes; its long steps are `dnf`
(its RPM-lock retries alone back off for up to 75 s) and the wait for a
Tailscale address (up to 60 s), so 15 minutes is several times a normal first
boot, and a bootstrap unfinished by then has failed or is stuck. Each look
first sleeps a poll, so a clock that stalls cannot stretch the wait past 60
looks. At the deadline the worker fails, `Its first boot did not finish within
15 min (last seen: WHAT IT SHOWED LAST)`, with the
[failed first boot's](worker-bootstrap.md#failed-first-boot) recovery as its
next action: read the bootstrap in the instance's EC2 console output and check
that tailnet policy lets this device see the factory's tag; if the console
output shows the bootstrap failed, terminate it uninspected with `fffactory
worker terminate KEY --keep --force`, or if it is still running wait for it,
then rerun apply. A failure, not a skip, because
apply's exit 0 must mean every worker is ready or stopped, and a machine that never came
up needs the operator; it does not stop the rollout, because no install step
ran on it (the release may have been uploaded and unpacked there, but `host
apply` refused it) and the next worker cannot repeat it.

Only workers this apply created are waited for. A worker whose machine already
existed and is missing from the tailnet, offline or still bootstrapping is
skipped as before: it is not booting because of this apply, and waiting would
hide a real problem behind a quarter of an hour of silence. A rerun installs it
once it is up.

While it waits apply says so in its `Applying` section, then every minute
(`FIRST_BOOT_REPORT_MS`) what it sees, after Terraform's row for the apply that
created the machine:

```text
── Applying ─────────────────────────────────────────
  Infrastructure   applying with Terraform (its output is not shown; can take several minutes)
  builder-1        waiting for its first boot (up to 15 min): this apply just created its machine
  builder-1        still waiting after 1 of up to 15 min: No Tailscale device named fff-abcd1234-builder-1 is visible from this machine
  builder-1        uploading 48.2 MiB
  builder-1        installing and verifying (can take many minutes)
```

A first boot that did not finish in time is the worker's `✖ builder-1 failed ·
Its first boot did not finish within 15 min (last seen: …)` row, on standard
error, and its recovery a step of the Next block.

The wait runs under the same lock and operation record, which shows the
workers stage `installing` throughout; the sleep is injected
(`WorkersStageDependencies.sleep`, `CliContext.sleep`), and `cli/interrupts.ts`'s
wakes at an interrupt. An interrupt while apply waits stops it at once: no
more looks, no more of the record written, the lock kept, and on standard
error ``Interrupted while waiting for KEY to finish its first boot: no install
step ran on it.`` under what the interrupt left
([Interruption](#interruption)). An interrupt while a look's activation runs
is reported as any interrupted install.

### Stopped workers

A worker stopped with `fffactory worker stop` ([worker
lifecycle](worker-lifecycle.md)) is not broken: apply never starts it, sends it
nothing, and it does not make the operation partial. EC2's state is the truth.
Plan and apply read the factory's EC2 inventory (`DescribeInstances`, as
[status](status.md#inventories) lists it), and a declared worker whose one
instance is `stopped` is a stopped worker. One `stopping` or `pending` is not:
the tailnet judges it as before, though a `stopping` one's instance type may
not change ([below](#instance-type-of-a-stopped-worker)). An inventory that
cannot be read names no worker stopped, and the tailnet judges every one, as it
did before stopped workers were planned: a stopped worker is then offline and
skipped, exit 2. The one exception is a change of a worker's instance type,
refused while the inventory cannot be read
([below](#instance-type-of-a-stopped-worker)).

`plan` reads the inventory once, after the lock check and before Terraform
plans. `apply` reads it once under the lock, before it plans or reads back a
saved plan: the plan, its refusals and every stage go by that one look, and
`worker stop|start|terminate` take the same lock, so fffactory changes no
worker's power while apply runs.

- The plan shows a stopped worker's install, and its control-plane, repository
  and dispatch changes, skipped. It is never inspected for its Paseo state:
  its control-plane observation is `stopped`, with no change.

  ```text
    Infrastructure   no changes
    Workers          one at a time
      ~ builder-1   install release 0.3.0 and host configuration, then verify
        builder-2   skipped: stopped; start it with `fffactory worker start builder-2`, then apply again to install it
    Control plane    before worker activation
      ~ builder-1   paseo-package, service-definition
        builder-2   skipped: stopped
    Repositories     one worker at a time
      ~ builder-1   reconcile 0 placed repositories as factory; preserve and report unmanaged checkouts
        builder-2   skipped: stopped
    Dispatch         after every readiness gate
      ~ builder-1   stop any foreman's tick; remove any legacy dispatch schedule and skill
        builder-2   skipped: stopped
    Verification     end to end: observe each worker's release, repositories, Paseo and actual dispatch trigger
  ```

  The start command repeats the `--instance` and `--profile` the plan was
  given.
- A saved plan records them in `stopped_workers`, and is stale once a worker
  has been started or stopped since ([Freshness](#freshness)).
- A plan that changes the instance type of a worker stopped or stopping, or of
  any worker while the inventory cannot be read, is refused
  ([below](#instance-type-of-a-stopped-worker)).
- The workers stage reports a stopped worker `stopped`, on standard output: its
  Result row is ``◼ KEY   stopped · nothing was sent to it; to install it,
  start it with `fffactory worker start KEY`, then apply again``, the start
  command repeating the `--instance` and `--profile` apply was given. It is an
  intentional state, not a skip: it is no error, adds nothing to the Next
  block, the rollout goes on, and the stage still ends `installed`.
- The repository, control-plane and dispatch stages send it nothing either and
  report it `stopped`, so its row has no stage rows under it. End-to-end
  verification reports it `stopped` in every column, never `absent`, and the
  factory is ready once every other worker is: `✔ Verification   The factory is
  ready: every worker but the 1 stopped is verified end to end`.

Apply exits 0 when every other worker succeeded. Starting a stopped worker is
the operator's call: `fffactory worker start KEY`, then a plan installs
whatever it missed while stopped.

#### Instance type of a stopped worker

Verified against the pinned AWS provider, `hashicorp/aws` 6.66.0
(`internal/service/ec2/ec2_instance.go`): an in-place change of
`instance_type` runs `modifyInstanceAttributeWithStopStart`, which stops the
instance (nothing to do for a stopped one), modifies its type, then calls
`StartInstances` and waits for it to run, whatever state it was in. For a
`stopping` instance the stop waits for it to be `stopped`, then the same start
follows. Applying it would start a stopped or stopping worker behind the
operator's back. So a plan that updates such a worker's `aws_instance` with
another instance type, or with one Terraform does not show (failing closed), is
refused by `plan` and `apply` alike, and nothing is saved or applied
(`resizeRefusal`, `src/domain/plan.ts`). Apply judges a saved plan by the
inventory it reads under the lock, so a worker stopped since the plan was made,
or stopping now, is refused too:

```text
✖ Refusing to plan: the plan changes the instance type of a stopped worker, and Terraform starts a stopped instance to change its type:
  builder-1   module.hosts.aws_instance.host["builder-1"] would be updated in place

Nothing was applied.

── Next ─────────────────────────────────────────────
  Start it first:
    $ fffactory worker start builder-1
  Then plan again:
    $ fffactory plan
```

Several workers are each named, and started (`Start each first:`). A stopping
worker's line ends `, and it is stopping`, and the Next block says to start it
once it has stopped (`Start it first, once it has stopped:`; `worker start`
refuses a stopping machine, [worker lifecycle](worker-lifecycle.md)). An
upgrade's refusal plans again with `fffactory upgrade`.

With the inventory unreadable no worker is known not to be stopped, so `plan`
and `apply` (fresh or saved, whose staleness cannot see a worker stopped since)
refuse a change of any worker's instance type, failing closed; everything else
goes on as above:

```text
✖ Refusing to apply: the plan changes the instance type of a worker the EC2 inventory could not be read to check is not stopped, and Terraform starts a stopped instance to change its type:
  builder-1   module.hosts.aws_instance.host["builder-1"] would be updated in place

Nothing was applied.

── Next ─────────────────────────────────────────────
  Plan again once the EC2 inventory can be read:
    $ fffactory plan
```

Other in-place updates of a stopped worker's machine, such as its tags or root
volume size, do not start it and are planned as before; the hosts module
ignores `ami` and `user_data`. Apply checks a saved plan's Terraform plan file
again under the lock.

### Refusals until lifecycle work lands (D11)

A host is removed only by `fffactory worker terminate KEY`, whose scoped
removal plan is the only plan allowed to destroy one host machine
([worker lifecycle §Terminate (remove)](worker-lifecycle.md#terminate-remove));
only teardown's guarded destroy plan, which destroys the whole factory, may
destroy them all ([provisioning §Destroy plan](provisioning.md#destroy-plan)).
Until host replacement lands in milestone M3, `plan` and `apply` refuse,
naming the capability the change needs, and nothing is saved or applied:

| Change | Capability named |
| --- | --- |
| factory.json no longer declares a host key the state records (removed by hand, or renamed) | `host removal`, which only `fffactory worker terminate KEY` does |
| The Terraform plan does anything to an `aws_instance` but create it, update it in place or leave it: deletes, replaces (`delete` then `create`, or `create` then `delete`) or forgets it, or takes any action fffactory does not know | `host replacement` |

```text
✖ Refusing: this change needs host removal, which only `fffactory worker terminate KEY` does (D11):
  hosts: host key "builder-2" is provisioned but no longer declared: host keys cannot be renamed, and only `fffactory worker terminate builder-2` removes a host. Restore it, and declare any new host under a new key beside it

Nothing was applied.

── Next ─────────────────────────────────────────────
  Declare every provisioned host key in factory.json again, then remove a host with `fffactory worker terminate KEY`.
```

```text
✖ Refusing: this change needs host replacement, which fffactory does not have yet (D11; it arrives in milestone M3):
  module.hosts.aws_instance.host["builder-1"] would be replaced

Nothing was applied.

── Next ─────────────────────────────────────────────
  Change factory.json so the plan keeps every host machine, then plan again.
```

A host machine is a resource of type `aws_instance` whose mode is `managed`;
a plan that names no mode or type is judged by an address ending
`aws_instance.NAME[...]`, failing closed. Only the actions `no-op`, `read`,
`create` and `update` leave a host machine be; an in-place update, such as a
new instance type, is not refused. Any other action fails closed too, and is
named: `module.hosts.aws_instance.host["builder-1"] would be changed by an
action fffactory does not know (ACTION)`. Actions must be printable text, or
the plan cannot be read. The removal refusal lists each stable
host key issue ([provisioning §Stable host keys](provisioning.md#stable-host-keys)),
each naming the command for its key. The refusals of an upgrade that needs a newer base generation or
changes the schema version are [upgrade's](#compatibility-refusals-d11).

Every removal command in the headline, host key reasons and Next block repeats
the explicit `--instance` and `--profile` of the refused command, with POSIX
shell quoting for spaces and single quotes. Literal backticks in those values
remain part of the command in both plain and colored output. Replacement and
migration refusals keep their existing guidance without adding a removal command.

## Saved plans

A plan with changes is saved in the operator's local plan store,
`<cache>/plans/<factory ID>/<plan ID>/` (directories 0700, files 0600):

| Entry | Holds |
| --- | --- |
| `factory.tfplan` | The factory root's Terraform plan file, written by Terraform. |
| `backend.tfplan` | Backend bootstrap's plan, as a saved bootstrap plan or on a first apply. |
| `archive.tfplan` | The archive root's plan, when a factory plan creates the log archive. |
| `factory.tfplan.sha256` | A saved factory plan's `factory.tfplan` SHA-256 when it was saved. |
| `backend.tfplan.sha256` | A saved bootstrap plan's `backend.tfplan` SHA-256 when it was saved. |
| `archive.tfplan.sha256` | A saved factory plan's `archive.tfplan` SHA-256 when it was saved, when it creates the log archive. |
| `plan.json` | The plan's record, written last: its presence saves the plan, and removing it spends a saved bootstrap plan. |

The plan ID is eight random lowercase letters or digits. Only a well-formed
plan ID names a plan directory, so `--plan-id` can never name another path.

The record binds the plan to the circumstances it was planned in; it holds no
configuration value:

```json
{
  "schema_version": 1,
  "plan_id": "k3x9q2ab",
  "factory_id": "fff-abcd1234",
  "instance_path": "/work/.fffactory/factory.json",
  "configuration_sha256": "<SHA-256 of factory.json's exact text>",
  "release": "0.3.0",
  "assets_sha256": "<SHA-256 of the release assets>",
  "account_id": "123456789012",
  "state_revision": "<version and entity tag of the state object, or null>",
  "created_at": "2026-09-30T12:00:00.000Z",
  "expires_at": "2026-09-30T13:00:00.000Z",
  "changes": [{ "address": "module.hosts.aws_instance.host[\"builder-1\"]", "type": "aws_instance", "actions": ["create"] }],
  "control_plane": [{ "key": "builder-1", "hostname": "fff-abcd1234-builder-1", "observation": "no-release", "changes": ["paseo-package", "service-definition", "listen-address", "password"] }],
  "stopped_workers": []
}
```

For a factory.json enabling the log archive, a factory plan's record also holds
`"creates_archive"`: `true` when the plan creates it, and is then bound to
`archive.tfplan` beside `factory.tfplan`, or `false` when it found the archive
present and ready. The archive's name is not recorded: factory.json, bound by
its SHA-256, derives it. Without the archive the field is absent, and a record
holding anything but a boolean there is unreadable; one whose field is present
or absent against what the factory.json it is bound to enables is damaged. A
record is read field by field: anything else it holds is dropped, never carried
into the plan applied.

A record has a kind. A record without `kind` is a **factory plan**, as above,
bound to `factory.tfplan`; every record made before bootstrap plans existed is
one and reads unchanged. A record with `"kind": "bootstrap"` is a **bootstrap
plan**: backend bootstrap's plan, made while the state bucket does not exist,
bound to `backend.tfplan`. Any other `kind` is unreadable. `schema_version`
stays 1 for both.

```json
{
  "schema_version": 1,
  "kind": "bootstrap",
  "plan_id": "b00tstr4",
  "factory_id": "fff-abcd1234",
  "instance_path": "/work/.fffactory/factory.json",
  "configuration_sha256": "<SHA-256 of factory.json's exact text>",
  "release": "0.3.0",
  "assets_sha256": "<SHA-256 of the release assets>",
  "account_id": "123456789012",
  "created_at": "2026-09-30T12:00:00.000Z",
  "expires_at": "2026-09-30T13:00:00.000Z",
  "changes": [{ "address": "module.state_bucket.aws_s3_bucket.state", "type": "aws_s3_bucket", "actions": ["create"] }]
}
```

A bootstrap plan has no `state_revision`, `control_plane`, `dispatch`,
`stopped_workers` or `creates_archive`: there is no state, and no worker is
reached, before the bucket exists. A bootstrap record carrying any of them, or with no changes, or
with a change that does anything but create, is unreadable, and so is a factory
record without `state_revision` or `dispatch`.

`fffactory plan` saves a bootstrap plan while the state bucket is missing
([Plan](#plan) 1), and a factory plan once it exists. `apply --plan-id`
applies a bootstrap plan exactly
([Applying a saved bootstrap plan](#applying-a-saved-bootstrap-plan)).

### Freshness

A saved plan may be applied only in the circumstances it was planned in. Its
live assumptions are the AWS account and the factory's Terraform state:

| Bound to | Stale when |
| --- | --- |
| `expires_at` | Now is later: a plan lives an hour (`PLAN_TTL_MS`). |
| `instance_path` | Another factory.json is selected. |
| `configuration_sha256` | factory.json's text changed at all, even its formatting. |
| `release` | Another fffactory release applies it. |
| `assets_sha256` | The same release applies it with other assets (a rebuilt development build). |
| `account_id` | The account check allowed a caller in another account. |
| `state_revision` | The factory's Terraform state object (`factory/terraform.tfstate` in the state bucket) has another revision, or appeared or vanished: another apply, or anything else, wrote it. |
| `control_plane[].observation` | The existing worker's active release or host-projection digest changed before activation. |
| `stopped_workers` | A worker it skipped as stopped is not stopped now, or one it installs is ([Stopped workers](#stopped-workers)); or it skips one and the EC2 inventory cannot be read to check it. A record without the field skips none. |
| `creates_archive` | It creates the log archive and the archive exists now, ready or not: `the log archive was created after it was planned`; or it found the archive present and it is gone: `the log archive no longer exists`. An archive present but no longer ready refuses it as `plan` does. |

A bootstrap plan is bound to the same `expires_at`, `instance_path`,
`configuration_sha256`, `release`, `assets_sha256` and `account_id`, and is
stale for the same reasons. The account is the only part of the AWS caller
either kind binds: the caller's principal ARN, whose role-session name changes
from run to run, is not. A bootstrap plan has no state revision. In its place
it is stale when the state bucket exists at apply, ready or not: `the state
bucket was created after it was planned`. Its plan file is `backend.tfplan`,
bound and checked by its SHA-256 as a factory plan's `factory.tfplan` is: a
missing or changed file makes the plan damaged.

A factory plan creating the log archive binds `archive.tfplan` by its SHA-256
as it binds `factory.tfplan`, checked at the same points: a missing or changed
file makes the plan damaged, and nothing is applied. Under the lock the
archive's presence is read again (`archiveStaleness`) after the state revision
and the stopped workers, and `archive.tfplan` is read back before
`factory.tfplan`: it may only create, or the plan is refused as Terraform's
plan fffactory cannot apply.

Every factory plan with the log archive, saved or made in the run, has its
archive checked once more right after approval, under the lock and before
anything is changed: before an upgrade's pin is written, and before either
Terraform plan file is applied (`approvedArchiveChanged`). An approval takes
as long as the operator does, and the archive may be created, deleted or
changed outside fffactory meanwhile. Live state that changed invalidates the
plan approved, whichever it found: one it creates that exists now, ready or
not, makes it stale (`the log archive was created after it was planned`); one
it found present that is gone makes it stale (`the log archive no longer
exists`); and one it found ready that now lacks a setting the archive root
applies refuses it as `plan` refuses an unready archive
([provisioning §Log archive readiness](provisioning.md#log-archive-readiness)),
with its Next block. Either way nothing is applied and the pin is not moved.

The revision is the state object's S3 version ID and entity tag, read with
HeadObject (`ExpectedBucketOwner` set); every write changes it. It is read
before planning, and compared again under the lock, where nothing else of
fffactory's can write the state. Terraform's own check backs this up: it
refuses a saved plan whose state lineage or serial changed. The plan's
Terraform file must still have the SHA-256 it was saved with, and its record
must read back as this factory's plan with this ID; otherwise the plan is
damaged. The file's SHA-256 is checked when the plan is loaded, before the
lock, and again under the lock, immediately before the file is read back and
immediately before it is applied: it must still be the file loaded, or the plan
is damaged and nothing is applied. Under the lock, the Terraform plan file that
will be applied is read back with `showPlan`: the changes shown for approval,
and checked against D11, are the file's, and a file whose changes differ from
its record's is damaged.

Refusal, each reason under it:

```text
✖ Refusing to apply plan k3x9q2ab: it is no longer the plan to apply:
  factory.json changed after it was planned

Nothing was applied.

── Next ─────────────────────────────────────────────
  Review a new plan:
    $ fffactory plan
```

The other reasons: `it expired at T`, `it was planned for another factory.json,
PATH`, `it was planned by fffactory R, not this release`, `it was planned with
other release assets than this fffactory's` (only when the release is the
same), `it was planned in AWS account A, not this one`, `the factory's
Terraform state changed after it was planned`, `the state bucket no longer
exists`, `the state bucket was created after it was planned` (a bootstrap
plan's), `the log archive was created after it was planned`, `the log archive
no longer exists`, `worker KEY was stopped when it was planned, and is not
now`, `worker KEY is stopped now, and was not when it was planned`, `the EC2 inventory could
not be read to check that worker KEY is still stopped`, and `Paseo state on
HOSTNAME changed after it was planned`. An unknown or pruned plan ID is
refused `✖ There is no saved plan ID for this factory here: it expired, was
applied, or was saved elsewhere`, a damaged one `✖ Saved plan ID cannot be
applied: its record cannot be read, or its Terraform plan changed after it was
saved`, each with the same Next block. The `fffactory plan` it names repeats
the `--instance` and `--profile` apply was given.

A plan made in the run, approved at the terminal by `apply` or `upgrade` and
never saved, can go stale under the lock too (the log archive it creates
appearing before its apply, or the one it found present vanishing, or a
worker's Paseo state changing). Its ID was
never shown, so the refusal names none, and its Next block reruns the command:
`fffactory upgrade` while an upgrade's pin has not moved, `fffactory apply`
otherwise (an upgrade's refusal adds the pin notice, [Upgrade](#upgrade)):

```text
✖ Refusing to upgrade: the plan approved is no longer the plan to apply:
  the log archive was created after it was planned

Nothing was applied.

factory.json's pin was not moved: it still pins the release it pinned.

── Next ─────────────────────────────────────────────
  Review a new plan:
    $ fffactory upgrade
```

An existing worker's Paseo state (`control_plane[].observation`) is compared
again under the lock, as the workers stage reaches the worker:

```text
✖ Refusing to apply plan k3x9q2ab: it is no longer the plan to apply:
  Paseo state on fff-abcd1234-builder-1 changed after it was planned

Nothing was applied.

── Next ─────────────────────────────────────────────
  Review a new plan:
    $ fffactory plan
```

TODO(re-evaluate when [#12](https://github.com/yaunder/fffactory/issues/12)
lands): update this refusal's wording and its test to #12's corrected outcome.
That comparison runs after the infrastructure stage has applied the plan's
Terraform changes, so `Nothing was applied.` is known to be misleading for a
plan with infrastructure changes. It is today's wording, kept unchanged by the
restyling, not the intended contract: #12 moves the check before anything is
applied, or reports what was.

Plans are short-lived. Each `plan` and `apply` first prunes the factory's plans
that expired over a day ago, and plan directories without a record that have
not changed for over a day (`PLAN_KEPT_MS`): never saved, as an interrupted
command leaves one, or spent, as an apply killed outright leaves one. Until then
an expired plan is refused as expired, a plan in use as it expires is never
removed under its apply, and an apply waiting at its approval question keeps
its plan. A saved factory plan is removed once apply held the lock for it,
whatever came of it: it is spent. A saved bootstrap plan is spent earlier,
right before its Terraform apply starts, before any lock exists: its
`plan.json` is removed and the removal flushed to disk, so it can never be
loaded again, while `backend.tfplan` stays for Terraform until the apply
settles and the directory is removed
([Applying a saved bootstrap plan](#applying-a-saved-bootstrap-plan)).

## Apply

```text
fffactory apply [--instance PATH] [--profile NAME] [--plan-id ID]
```

Without `--plan-id`, apply needs a terminal to ask for approval; without one it
is refused before reaching AWS: `Applying needs your approval of the plan:
rerun at a terminal, or save a plan with `fffactory plan` and apply exactly it
with --plan-id ID.` A malformed plan ID is refused before anything else. With
`--plan-id ID`, naming the ID approves exactly that saved plan, of either kind,
and no terminal is needed: a factory plan is applied as below, and a bootstrap
plan creates the state bucket and stops
([Applying a saved bootstrap plan](#applying-a-saved-bootstrap-plan)). Nothing
escalates the approval: a plan ID approves only the plan saved under it.

After the checks above, and a saved plan's local freshness:

1. [`beginFactoryOperation`](provisioning.md#backend-bootstrap) bootstraps the
   backend when it is missing, after its own approval, and takes the
   factory-wide lock, recording the time it is taken, after any bootstrap. An
   interrupt before then takes no lock. A saved factory plan never bootstraps: it was made against an
   existing bucket, so a missing one makes it stale (`the state bucket no
   longer exists`). A saved bootstrap plan is applied exactly instead, and the
   apply ends once it is recorded
   ([below](#applying-a-saved-bootstrap-plan)). A held lock refuses the
   apply, showing its holder.
2. Under the lock, the operation's record is written (next section), led by
   the `backend` stage when this apply created the bucket.
3. With a saved plan, the state revision is compared, the log archive's
   presence too when factory.json enables it ([Freshness](#freshness)), and
   the saved Terraform plan files are read back: an `archive.tfplan` must only
   create, and `factory.tfplan`'s changes, which must be its record's, are the
   plan, and the D11 refusals apply to them. Without one, the infrastructure
   stage is planned afresh, as `plan` plans it, the log archive included, and
   every refusal applies.
4. One approval tied to exactly that plan: the plan is printed as `plan`
   prints its `Plan` section (a first apply's bootstrap as its `Plan: backend
   bootstrap` section), then, after a blank line, at a terminal, `Apply this
   plan? Only "yes" applies it: `. Anything but `yes`
   (Ctrl-C included, which cancels the question) applies nothing: `✖ Not
   approved: nothing was applied` on standard error, exit 1. With `--plan-id`,
   naming the plan ID is the approval of exactly the plan `fffactory plan`
   showed under it, so nothing is asked: `Applying saved plan ID, approved by
   naming its ID.`
5. The `Applying` section begins, its rows streamed as each step starts
   ([below](#what-apply-prints)): `Infrastructure   applying with Terraform
   (its output is not shown; can take several minutes)` when the plan has
   infrastructure changes or creates the log archive. Exactly the saved
   Terraform plan files are applied (`terraform apply PLANFILE`), never a new
   plan. Right after approval and before an upgrade's pin is written
   ([Upgrade](#upgrade)), the log archive is checked again as the plan found it
   ([Freshness](#freshness)): still missing when the plan creates it (one that
   exists by then, ready or not, makes the plan stale, `the log archive was
   created after it was planned`), still present and ready when it found it so
   (gone makes it stale, `the log archive no longer exists`; lacking a setting
   refuses it as unready); either way nothing is applied. A plan creating the
   log archive first applies `archive.tfplan`, then `factory.tfplan`, so the
   archive exists before the hosts' role that may write to it. It is part of
   the infrastructure stage, not a stage of its own: the record shows the
   infrastructure stage `applying`, then `applied`, and a failure of either
   Terraform apply is the infrastructure stage's failure, the factory root not
   applied after a failed archive. A plan without infrastructure changes that
   creates no archive applies none, and has no such row. Then, with
   `foreman.public` declared, whether or not Terraform applied anything, the
   factory root's outputs are read with the managed Terraform
   (`Provisioner.output`, under the lock) for its load balancer's DNS name, the
   CNAME target, which the Result shows ([below](#what-apply-prints)). Outputs
   that cannot be read leave the endpoint unknown with why and fail nothing.
   Without `foreman.public` nothing more is read.
6. The workers stage ([above](#the-workers-stage)). It and every later stage
   send a stopped worker nothing ([Stopped workers](#stopped-workers)).
7. The repository stage, exactly as shown in the plan, under the same lock. A
   worker whose maintenance was deferred while its release speaks another host
   protocol version is sent nothing and `skipped`, with the deferral's next
   action ([control plane §Pre-activation deferral](control-plane.md#pre-activation-deferral)).
8. The control-plane stage installs the approved release assets and performs
   only the approved classified lifecycle action. It is independent of dispatch.
9. The dispatch stage checks adoption without launching work, on the foreman's
   host, of every repository placed on any target, through the foreman's
   configuration the workers stage's `foreman` step wrote; a failure names
   each repository, never the host, and a foreman's host placing nothing
   passes its repository sync
   ([dispatch §Adoption across targets](dispatch.md#adoption-across-targets)).
   It evaluates every
   independent gate, streams the approved desired projection through the fixed
   activator, and observes the resulting trigger: an active projection enables
   the foreman's tick timer, and any other disables it
   ([dispatch §Activation](dispatch.md#activation)). A worker the workers stage
   skipped (its maintenance deferred, offline, ...) or the tailnet no longer
   locates is `skipped` before any gate: it is sent nothing, its trigger left
   as it is, with the skip's reason and next action
   ([dispatch §Skipped workers](dispatch.md#skipped-workers)). Each reconciled
   worker's outcome (`active`, `pending` or `not_requested`, unchanged by it)
   carries the repository registration its dispatch reconcile reported; a
   worker on a release that predates registration reports none, and a skipped
   or stopped one is sent nothing, so neither has one to report.
10. End-to-end verification joins the worker, repository, control-plane and
   observed dispatch outcomes. Pending, deferred or skipped is incomplete
   (exit 2); a failed reconciliation is a command failure (exit 1). A skipped
   worker's release is left as is, never reported absent. A stopped worker is
   not incomplete. A placed checkout the execution backend did not register is
   incomplete too (exit 2, never 1): the worker is not ready, its details naming
   each unregistered checkout with fffactory's reason, then ``Rerun `fffactory
   apply` ``. Every checkout registered or already present changes nothing.
   With a foreman placed, it then verifies what the foreman reads
   ([below](#verifying-the-foreman)): a target it cannot read though the
   tailnet reports it online and EC2 running, or EC2's inventory cannot be
   read, is incomplete too (exit 2).
11. The `Result` section, then the one closing Next block
   ([below](#what-apply-prints)), with the combined exit status of those
   stages. The lock is released.

Every refusal exits 1 and applies nothing. Apply's Terraform deadline is an
hour ([provisioning §Operations](provisioning.md#operations)).

### Verifying the foreman

The install's `foreman` step already requires the foreman's service active and
its health endpoint answering on its host's tailnet address
([host protocol §The foreman step](host-protocol.md#the-foreman-step)). What it
cannot show is whether the foreman reads the workers: each target's execution
backend is reached over the tailnet, on its port, which only the operator's
tailnet policy opens. So, with `foreman` placed in factory.json, the
verification stage runs [`host foreman
inspect`](host-protocol.md#foreman-inspect) on the foreman's host over SSH,
unprivileged as `fffactory-admin`, after dispatch. It reads every target
through the foreman's own reads ([foreman §Reading every
target](foreman.md#reading-every-target)) and reports each `readable` or
`unknown` with its reason, and the service's state. Without a foreman nothing
of it is checked or shown (`verifyForeman`, `src/application/verify-factory.ts`;
the rule, `foremanVerdict`, `src/domain/foreman.ts`).

The rule: **a target EC2 reports running and the tailnet reports online that
the foreman cannot read fails verification**; one that is stopped or offline
is reported unknown and fails nothing. EC2's inventory is read once more for
it, only when some target was not read: a target's one machine `running`, and
the one device carrying its hostname and the factory's tag online in the
operator's tailnet view the stages read. When that inventory cannot be read,
the target is judged by the tailnet alone, as status judges stopped workers
([status §Workers](status.md#workers)): online and not read fails, offline
is unknown. A missing grant never passes for want of EC2's word.

| Observed | Verdict | Ready | Next |
| --- | --- | --- | --- |
| Every target readable, the service `active` | `The foreman on KEY reads every worker` | yes | |
| A target not read, not running or not online | `… reads N of M workers; the others are not running and online`, each such target `KEY is unknown, EC2 not reporting it running: REASON` (or `the tailnet not reporting it online`) | yes | |
| A target not read, running and online | `The foreman on KEY cannot read N of M workers`, each `KEY cannot be read: REASON` | no | the grant, below, for those targets |
| A target not read, EC2's inventory unreadable | online: as running and online, above; offline: `… reads N of M workers; the others are not running and online`, each such target `KEY is unknown, the tailnet not reporting it online and EC2's inventory not read: REASON` | online: no; offline: yes | online: the grant, below |
| The service not `active`, the configuration unreadable, or a declared host it does not name | `The foreman on KEY is not ready`, each said | no | ``Check `systemctl status fffactory-foreman.service` on HOSTNAME, then rerun `fffactory apply`.`` |
| Its host stopped | `The foreman's host KEY is stopped: nothing was checked` | yes | |
| Its host skipped by the workers stage | `The foreman was not inspected: KEY was skipped` | no | the skip's own |
| Its host not located in the tailnet | `The foreman could not be inspected: SUMMARY`, the tailnet's words | no | the tailnet's next action |
| The inspection not had: SSH, a non-zero exit, an answer that is not the document or is for another host | `The foreman could not be inspected: REASON` | no | ``Rerun `fffactory apply` `` |

The grant, for every unreadable target, says once:

```text
Grant the factory's tag (tailscale.tag in factory.json) access to its own hosts on tcp:6767 in the tailnet policy, so the foreman on HOSTNAME can read their agents, then rerun `fffactory apply`.
```

The port is the execution backend's, as its operator-side adapter names it
(`ControlPlane.tailnetPort`, [execution backend §The
boundary](execution-backend.md#the-boundary)); the tag is never echoed.
fffactory does not change tailnet policy.

A foreman that is not ready leaves the factory not ready and the apply
`partial`, exit 2, never 1. The factory's verdict says `the foreman needs
attention`, or `N of M workers and the foreman need attention`; a foreman not
inspected because its host was skipped is that worker's to say, so the verdict
counts the worker alone. Apply's Result shows the foreman's verdict as a
`Foreman` row before `Verification` (`✔` ready, `!` not, no status while its
host is stopped), each target not read and anything else keeping it from ready
under it, and its next actions join the Next block after the stages', each
after the hosts it concerns:

```text
  ! Foreman            The foreman on builder-1 cannot read 1 of 2 workers
    builder-2 cannot be read: Paseo could not be reached
  ! Verification       The factory is not ready: the foreman needs attention
    Operation record   s3://fff-abcd1234-state/fff-abcd1234-operations/2026-09-30T12:00:00.000Z-aaaaaaaa.json

── Next ─────────────────────────────────────────────
  builder-2: Grant the factory's tag (tailscale.tag in factory.json) access to its own hosts on tcp:6767 in the tailnet policy, so the foreman on fff-abcd1234-builder-1 can read their agents, then rerun `fffactory apply`.
```

The operation record's `verification` carries the verdict as `foreman`: its
host's `key` and `hostname`, `state` (`inspected`, `not_inspected` or
`stopped`), `service`, `targets` (each `key` and `reach`, `readable`,
`unknown` or `unreadable`, with the `reason` and the `presence` judged:
`running`, null when EC2's inventory was not read, and `online`; or null when
none were read), `ready`, `summary`, `details` and `nextActions`. A record
without a foreman has none.

Tests: `tests/domain/foreman.test.ts` (the rule's rows, presence from EC2 and
the tailnet, every verdict), `tests/application/verify-factory.test.ts`
(`verifyForeman` over a fake transport: the command and its host, EC2 read
only for a target not read, an unreadable inventory judged by the tailnet, a
stopped, skipped or unlocated host, every inspection not had, and the factory's verdict with the foreman),
`tests/application/apply-factory-pipeline.test.ts` (the inspection after
dispatch, its verdict recorded, an unreadable target leaving the apply
partial, none without a foreman) and `tests/cli/presentation/apply.test.ts`
(the row, its details and the grant in the Next block).

### Applying a saved bootstrap plan

`fffactory apply --plan-id B`, where B is a saved
[bootstrap plan](#saved-plans), is the unattended way to create the state
bucket: it needs no terminal, and naming B approves exactly B. A fresh factory
is created with two exact plans, each approved by naming its ID:

```text
fffactory plan                 # no bucket: saves bootstrap plan B, its Next block names `fffactory apply --plan-id B`
fffactory apply --plan-id B    # applies exactly B, locks, records B, releases, stops
fffactory plan                 # bucket exists: saves factory plan F
fffactory apply --plan-id F    # applies exactly F
```

After the checks every apply runs ([above](#before-anything-reaches-aws): the
account check first, then the assets, the CLI/pin match guard and
completeness), `applySavedBootstrap` (`src/application/bootstrap-backend.ts`):

1. checks B's local [freshness](#freshness): factory.json's path and text, the
   release and its assets, the account, and its expiry. A stale plan is
   refused with the reasons, `✖ Refusing to apply plan B: it is no longer the
   plan to apply:`, as [Freshness](#freshness) shows, and nothing changes;
2. requires the state bucket to be still missing (HeadBucket, as
   [backend bootstrap](provisioning.md#backend-bootstrap) checks it). A bucket
   that exists, ready or not, makes B stale, `the state bucket was created
   after it was planned`, and nothing changes;
3. requires `backend.tfplan` to still have the SHA-256 it was saved with, and
   reads it back with `showPlan`: its changes must be its record's, and may
   only create, and must create something. A file that changed, or whose
   changes differ from the record's, is damaged (`✖ Saved plan B cannot be
   applied: ...`); one that would do more than create, creates nothing or
   cannot be read is refused as Terraform's plan fffactory cannot apply.
   Nothing is applied;
4. shows the plan as its `Plan: backend bootstrap` section, then `Applying
   saved plan B, approved by naming its ID.`, then the `Applying` section's
   `Infrastructure   applying with Terraform (its output is not shown; can
   take several minutes)` row;
5. checks again, immediately before the apply, that the bucket is still
   missing and `backend.tfplan` still the file read back; either refuses as in
   2 or 3;
6. spends B, then applies exactly that file (`terraform apply PLANFILE`),
   never a new plan. Spending removes B's `plan.json` and flushes the removal
   to disk before Terraform starts, so whatever comes of the apply, even a
   second interrupt that exits at once or a kill, B is never found again;
   `backend.tfplan` stays, the file checked in 5, for Terraform to read, and
   B's directory is removed once the apply settles (or pruned, after a kill).
   Only one apply spends B: another that spent it first leaves this one
   refused as no saved plan B, with nothing applied. Any refusal or interrupt
   before this step keeps B;
7. takes the factory-wide lock in the new bucket. A held lock is refused,
   showing its holder, as any apply is ([provisioning §Lock](provisioning.md#lock)),
   with the bucket already created;
8. writes the operation record ([below](#operation-records)): `plan_id` B, the
   one stage `{ "name": "backend", "status": "applied" }`, status
   `succeeded`; then releases the lock.

It then stops, exit 0. It never plans or applies the factory: that is a plan
of its own, with its own approval. Its `Result`, on standard output, is the
bucket it created and the operation record's location, and its Next block
plans the factory:

```text
fffactory apply · release 0.3.0
Instance  /work/.fffactory/factory.json (nearest .fffactory/factory.json)

── Plan: backend bootstrap ──────────────────────────
  Factory   Test factory (fff-abcd1234)
  Account   123456789012 · eu-west-2
  Release   0.3.0

  State bucket     fff-abcd1234-state, which does not exist yet
  Infrastructure   1 to add, 0 to change, 0 to destroy
    + module.state_bucket.aws_s3_bucket.state

Applying saved plan b7q2m9xk, approved by naming its ID.

── Applying ─────────────────────────────────────────
  Infrastructure   applying with Terraform (its output is not shown; can take several minutes)

── Result ───────────────────────────────────────────
  State bucket       created
  Operation record   s3://fff-abcd1234-state/fff-abcd1234-operations/2026-09-30T12:00:00.000Z-aaaaaaaa.json

── Next ─────────────────────────────────────────────
  Plan the factory next:
    $ fffactory plan
```

The `fffactory plan` it names repeats the `--instance` and `--profile` given,
quoted for a POSIX shell, as `plan`'s Next block does. A record that cannot be
written is reported as any apply's final record is, `✖ The operation record
could not be finished: REASON` in the Result, on standard error, and the exit
stays 0.

A Terraform apply that fails is reported as backend bootstrap's failure is,
`fffactory: REASON` and the diagnostics' path, with no record: no lock was
taken. A rerun of `fffactory plan` finds the bucket missing, and a new plan is
needed, or created but unready, and shows how to complete it. An interrupt
before the lock is taken, including one that stops the Terraform apply, takes
none and says so; one once it is taken leaves it, as any interrupted apply does
([Interruption](#interruption)). Either names `fffactory plan` next, never a
rerun of `fffactory apply`, which needs a terminal, while B may be spent. On
standard error:

```text
── Result ───────────────────────────────────────────
  ! Interrupted before the factory was locked: it is not locked
    Saved plan b7q2m9xk may be spent and the state bucket created.

── Next ─────────────────────────────────────────────
  Plan again from what exists now:
    $ fffactory plan
```

With the lock held, its Result says the factory stays locked, as any
interrupted apply's does, and its Next block breaks the lock, then plans the
factory:

```text
── Next ─────────────────────────────────────────────
  Once fffactory has exited, break the lock:
    $ fffactory lock break
  Then plan the factory next:
    $ fffactory plan
```

Each command repeats the `--instance` and `--profile` given, as the Next block
after a created bucket does.

Bootstrap stays the one step before the lock, which lives in the bucket
([provisioning §Backend bootstrap](provisioning.md#backend-bootstrap)). The
lock is taken right after the bucket is created, and the bucket-missing check
comes right before the apply, so another first apply racing B has only that
window. The AWS account is the only part of the caller B binds: the account
check runs again before anything else, and the backend root's
`allowed_account_ids` is Terraform's own backstop.

### What apply prints

After the plan and its approval, apply prints three parts, laid out as
[CLI output](cli-output.md) describes. The 2026-10-05 test-factory apply, which
installed a new release on its one worker and left its three accounts to
enroll, through every stage:

```text
fffactory apply · release 0.0.0
Instance  ~/test-factory/.fffactory/factory.json (nearest .fffactory/factory.json)

── Plan ─────────────────────────────────────────────
  Factory   Test factory (fff-aaaa1111)
  Account   123456789012 · us-east-1
  Release   0.0.0

  Infrastructure   no changes
  Workers          one at a time
    ~ test-builder-1   install release 0.0.0 and host configuration, then verify
  Control plane    before worker activation
    ~ test-builder-1   paseo-package, service-definition, listen-address, password
  Repositories     one worker at a time
    ~ test-builder-1   reconcile 0 placed repositories as factory; preserve and report unmanaged checkouts
  Dispatch         after every readiness gate
    ~ test-builder-1   stop any foreman's tick; remove any legacy dispatch schedule and skill
  Verification     end to end: observe each worker's release, repositories, Paseo and actual dispatch trigger

Apply this plan? Only "yes" applies it: yes

── Applying ─────────────────────────────────────────
  test-builder-1   uploading 35.3 MiB
  test-builder-1   installing and verifying (can take many minutes)

── Result ───────────────────────────────────────────
    Infrastructure     no changes
  ! test-builder-1     installed and verified · enrollment pending (3)
    ✔ Control plane   applied
    ✔ Repositories    synchronized
      Dispatch        not requested
  ! Verification       The factory is ready: every worker is verified end to end · enrollment pending on 1 worker
    Operation record   s3://fff-aaaa1111-state/fff-aaaa1111-operations/2026-10-05T16:05:52.256Z-mlrqnb5n.json

── Next: enroll 3 accounts on test-builder-1 ────────
  Log in as factory (tailnet SSH policy must allow it):
    $ tailscale ssh factory@fff-aaaa1111-test-builder-1

  1. GitHub
     $ gh auth login --hostname github.com --git-protocol https --web
     $ gh auth status --hostname github.com --active
  2. OpenAI Codex
     $ codex login --device-auth
     $ codex login status
  3. Claude Code
     $ claude auth login
     $ claude auth status

  Return to your workstation:
    $ exit
  Refresh enrollment verification, reviewing the new plan:
    $ fffactory apply
  Then confirm:
    $ fffactory status
  Paseo clients: enrollment is checked from each client, not the worker
```

In color the section rules are dim, `!`, `enrollment pending (3)` and
`· enrollment pending on 1 worker` yellow, `✔` green, `✖` red, `$ ` dim and the
commands bold cyan, and the Next heading bold.

- **Applying**, streamed as it happens: a row when Terraform applies the plan,
  an upgrade's `Pin` row ([Upgrade](#the-pin-move-and-the-plan)), and a row per
  worker progress event, the worker by its key alone (its hostname is the
  factory ID and the key), labels as wide as the approved review's widest, so
  the rows align though printed one at a time. A step with nothing to show,
  such as Terraform's for a plan without infrastructure changes, shows no row;
  a run that shows none has no `Applying` section.
- **Result**: the infrastructure's outcome (`applied: matches factory.json`,
  or `no changes`, after `State bucket   created` when the run bootstrapped
  it), a public foreman's endpoint ([A public foreman's
  endpoint](#a-public-foremans-endpoint)), each worker's row with its later stages under it
  ([The workers stage](#the-workers-stage)), the foreman's verdict when one is
  placed ([Verifying the foreman](#verifying-the-foreman)), the end-to-end verification's
  verdict as verification words it (`✔` ready, else `!`), the operation
  record's location, and, on
  standard error, a final record that could not be written
  ([Operation records](#operation-records)). Verification checks the
  software, and counts an account still to enroll only when dispatch needs it
  (GitHub's): while any installed worker has an account to enroll, the
  `Verification` row is `!`, never `✔`, its verdict followed by
  `· enrollment pending on N worker(s)`, so a factory whose enrollment is
  pending is never shown ready, as `status` does not show it ready; the exit
  status is unchanged. No line per worker that is not ready follows it:
  each worker's row and the Next block say what it needs. When nothing is
  left to do, it ends with the muted Paseo clients note.
- **Next**: one block collecting what every stage left for the operator, in
  the stages' order (workers, repositories, control plane, dispatch, the
  foreman's verification), each
  next action once, after the workers it concerns, however many stages and
  workers name it, then a public foreman's CNAME, in a paragraph of its own: a deferred maintenance the workers, control-plane and
  dispatch stages all report is one step. A dispatch gate another stage's
  action already covers is left out: the GitHub credential gate of a worker
  whose GitHub account is to enroll, the repository gate of one whose
  repositories are unresolved or skipped, the Paseo gate of one whose control
  plane failed or was deferred, the release gate of one not installed. Then
  each delivered credential a worker did not accept, once for every worker it
  concerns, with the `fffactory secret set` that replaces it. Then
  each worker's enrollment still to log in to: the login once, with the requirement it carries
  (`WorkerEnrollment.requirement`; [readiness §Where it is
  reported](readiness.md#where-it-is-reported)), its accounts numbered with
  their command lines, then `exit` back to the workstation. After the last
  worker (or the credentials, when no login is left), `fffactory apply`
  delivers and verifies the enrollment again, since `status`
  only reads the verification apply recorded, and `fffactory status`
  confirms. The Paseo clients note ends the block when a worker was
  installed. Its title names the enrollment when that is all it asks
  (`Next: enroll 3 accounts on KEY`, `Next: enroll accounts on 2 workers`),
  and each worker's login names the worker unless the title does. A run that
  leaves nothing to do, a stopped worker included, has no Next block.

Every `fffactory` command the Result or Next block names repeats the
`--instance` and `--profile` apply was given, quoted for a POSIX shell; the
next actions the stages word themselves (status's and the stages' published
`next_action` wording) are shown as they are, so the `fffactory apply` they
name repeats neither, marked
`TODO(re-evaluate when stage next actions carry their fffactory command as data)`
in `src/cli/presentation/apply.ts`.

Each line goes to the stream it always has, whatever the exit status: the
Applying and Result rows to standard output, but for failed and not-attempted
workers' rows and a record that could not be finished, which go to standard
error. The Next block's steps do the same: a failed worker's next action to
standard error, with its row, even when it is one step with the same action
another worker or stage names, so a failed worker's recovery always reaches
standard error; every other step (a skipped worker's and the later stages'
next actions, the enrollment, `exit`, `fffactory apply`, `fffactory status`
and the Paseo clients note) to standard output. A section's rule, the Next
block's included, goes to the stream of its first row or step, the blank line
before a paragraph to its first step's stream, and rows split
between the streams keep one label width and status column, so they align on a
terminal showing both. The Next block is always last, after the record and any
upgrade pin notice, which goes to standard error. A failed or interrupted
run's Next block ([Failure](#failure), [Interruption](#interruption)) is on
standard error.

#### A public foreman's endpoint

With `foreman.public` declared, the Result's `Public foreman` row follows the
infrastructure's, in status's words ([status §A public
foreman](status.md#a-public-foreman)): `domain_name`, then the load balancer's
DNS name from the factory root's `foreman_endpoint_dns_name` output, the
target of the CNAME the operator creates. Apply never resolves DNS and never
says the CNAME exists, so while the load balancer exists the Next block asks
for it on every apply, after the stages' next actions and before any
enrollment, which then no longer titles the Next block; all on standard output:

```text
── Result ───────────────────────────────────────────
    Infrastructure     applied: matches factory.json
    Public foreman     foreman.clientco.example · CNAME target fff-abcd1234-foreman-1234567890.eu-west-2.elb.amazonaws.com
  ✔ builder-1          installed and verified · every account enrolled
    ...

── Next ─────────────────────────────────────────────
  Point a CNAME record for foreman.clientco.example at fff-abcd1234-foreman-1234567890.eu-west-2.elb.amazonaws.com, unless one already does: fffactory never reads or changes DNS.
  Paseo clients: enrollment is checked from each client, not the worker
```

Outputs that could not be read show `CNAME target unknown (REASON)`, and the
Next block's step is to read it again with `fffactory status`; an output that
names no load balancer shows `no load balancer yet` and asks nothing. The
endpoint never changes the exit status, the verification or the operation
record. Without `foreman.public` there is no such row or step: the Result and
Next block are what they were. Domain name, DNS name and reason are data,
shown verbatim.

Tests: `tests/application/apply-factory.test.ts` (the outputs read from the
factory root after the infrastructure stage and carried, read too when it
changed nothing, unknown with why when they cannot be read, the apply still
applied, an interrupt while they are read keeping the lock and record and
installing nothing, and without a public foreman none read after the plan's
and none carried), `tests/cli/presentation/apply.test.ts` (the row after the
infrastructure, the CNAME in the Next block, before the enrollment, which then
no longer titles it, an unknown target with status to read it again, its
reason verbatim, and without one the Result and Next block unchanged) and
`tests/cli/apply-stages.test.ts` (on standard output, the exit code unchanged).

### Failure

A failure planning or applying releases the lock and records the failure. Its
`Result` is a failure status line and what the failure may have left, on
standard error, then the private diagnostics file's path, if any, also on
standard error, and the operation record's location, on standard output, then
a Next block, on standard error, when a rerun converges what remains.
Applying may have changed some infrastructure before Terraform stopped:

```text
── Result ───────────────────────────────────────────
  ✖ Applying failed: `terraform apply` exited with status 1
    Terraform may have changed some of the infrastructure before it stopped.

  Terraform's diagnostics   /home/operator/.cache/fffactory/terraform/diagnostics/20260930T120000Z-apply-Ab12Cd.log
  Operation record          s3://fff-abcd1234-state/fff-abcd1234-operations/2026-09-30T12:00:00.000Z-aaaaaaaa.json

── Next ─────────────────────────────────────────────
  Rerun: it plans again from what exists now and converges what remains:
    $ fffactory apply
```

A planning failure says `✖ Planning failed: REASON`, then `Nothing was
applied.`, and has no Next block.

A Terraform apply that misses its deadline is stopped (SIGINT, then SIGKILL
after the grace period) and reported the same way, as ``did not finish within
3600 s``, even when Terraform happened to finish during the grace period: the
report is conservative, and a rerun plans from what exists. A Terraform killed
by SIGKILL may leave its own S3 state lock held, which fails later plans until
it is released; this is marked
`TODO(re-evaluate when an apply ends with Terraform's state lock left behind)`
in `src/application/apply-factory.ts`.

The reason is fffactory's own message, never Terraform's or AWS's output. It
is shown verbatim, never read for inline code: an unexpected error's message,
an adapter's included, can carry data such as a path.
Terraform's standard error is kept in a private local file
([provisioning §Diagnostics](provisioning.md#diagnostics)), and only its path is
printed, after the failure and before the record's location, as above.

An unexpected error in a later stage is reported the same way and recorded as
that stage `failed`, each with what it may have left and the same Next block:

| Stage | Status line | What it may have left |
| --- | --- | --- |
| Workers, such as the transport failing | `✖ Installing the workers failed: REASON` | `The worker being installed may be on the new release, unhealthy.` |
| Repositories | `✖ Repository synchronization failed: REASON` | `Completed repository changes were left in place.` |
| Control plane | `✖ Control-plane reconciliation failed: REASON` | |
| Dispatch | `✖ Dispatch reconciliation failed: REASON` | |
| Verification | `✖ End-to-end verification failed: REASON` | |

A Terraform command that fails outside the lock, such as `fffactory plan`'s,
prints `fffactory: REASON` and `Terraform's diagnostics: PATH`, until that
command is restyled. Neither the diagnostics nor the file's path reach the
operation record or the state bucket.

### Operation records

Every apply that takes the lock keeps a record of itself in the state bucket
beside the lock, at `<factory ID>-operations/<started_at>-<lock ID>.json`
(`src/domain/operation.ts`), written with PutObject (`ExpectedBucketOwner` set)
when the lock is taken and again at every step:

```json
{
  "schema_version": 1,
  "operation_id": "<the lock ID>",
  "factory_id": "fff-abcd1234",
  "operation": "apply",
  "holder": { "principal": "arn:aws:sts::123456789012:assumed-role/Admin/operator", "host": "operator-laptop" },
  "release": "0.3.0",
  "plan_id": "k3x9q2ab",
  "status": "running",
  "stages": [{ "name": "infrastructure", "status": "applying" }],
  "workers": [],
  "repositories": [],
  "control_plane": [],
  "started_at": "2026-09-30T12:00:00.000Z",
  "updated_at": "2026-09-30T12:00:05.000Z",
  "finished_at": null,
  "failure": null
}
```

`plan_id` is null when apply planned for itself. An apply that created the
state bucket (backend bootstrap) writes its first record, once the lock is
taken, with the stages starting `{ "name": "backend", "status": "applied" }`,
before the infrastructure stage. A saved bootstrap plan's apply writes one
record, with its `plan_id`, that one stage alone and status `succeeded`
([above](#applying-a-saved-bootstrap-plan)). The `backend` stage is only ever `applied`,
and present only when this apply created the bucket: an apply that found the
bucket already there has none. A bootstrap that fails or is declined leaves no
record, since without a bucket there is nowhere to write one and no lock is
taken. `schema_version` stays 1: the stage is an addition. The infrastructure stage goes
`planning`, `awaiting_approval`, `applying`, and ends `applied`, `unchanged`,
`declined`, `refused` or `failed`. The workers stage (`workers`) goes
`installing` and ends `installed`, `partial` or `failed`; `workers` lists each
worker as it ends, `{"key", "hostname", "status", "summary"}`, with status
`installed`, `skipped`, `failed`, `not_attempted` or `stopped` and the summary
of a skip, failure or stop. The operation's `status` is `running` until it ends
`succeeded`, `partial` (a worker was skipped; a stopped one is not),
`declined`, `refused` or `failed`, with `failure` naming why (for a worker,
`worker KEY: SUMMARY`). Records are history: nothing reads them to decide
anything, but for the host keys a teardown remembers in its own record
(`host_keys`), which a later teardown reads back
([teardown §Devices](teardown.md#devices)), passing over those of a teardown
that started before, or in the same millisecond as, an apply's or upgrade's
record whose infrastructure stage is `applying`, `applied` or `failed`, by the
start time each key names; apply's
and the worker operations' records carry no such field and are written as
they always were. A final record that cannot be written after a successful apply does
not fail it: `✖ The operation record could not be finished: REASON`, on
standard error, last in the Result (only the muted Paseo clients note follows
it, when there is no Next block) and before the Next block, which stays on
standard output; exit 0. After a failure, the same line follows the failure's
record location, the failure's report kept whole, and the exit stays 1.

The repository stage (`repositories`) goes `synchronizing`, then
`synchronized`, `partial` or `failed`. Its `repositories` array records each
worker's key, hostname, result (`synchronized`, `unresolved`, `skipped` or
`stopped`), unmanaged paths and summary. An unresolved or skipped repository
result makes the operation `partial` and apply exit 2. The control-plane stage
goes `reconciling`, then `reconciled`, `deferred` or `failed`. Its
`control_plane` array records each worker's key, hostname, safe outcome
(`applied`, `deferred`, `failed` or `stopped`) and summary; it never records
Paseo or secret output. The dispatch stage goes `reconciling`, then `active`,
`pending` or `failed`; a skipped worker leaves it `pending`, like a pending
one, and the operation `partial` unless another stage failed. Its `dispatch`
array records each worker's safe outcome (`not_requested`, `active`, `pending`,
`failed`, `skipped` or `stopped`), blocker gates and summary, never credentials
or tool output. The verification stage goes `reconciling`, then `verified`,
`pending` or `failed`, and records each composite worker verdict; a skipped
worker's `release` is `skipped`, and a stopped worker's every verdict
`stopped`. A worker with checkouts left unregistered keeps its `dispatch`
outcome and verdict, is recorded not ready with each unregistered checkout and
the rerun in its `details`, and leaves the operation `partial`; the dispatch
record has no registration of its own. With a foreman placed, the verification also carries
the foreman's verdict (`foreman`, [Verifying the
foreman](#verifying-the-foreman)); one not ready leaves the stage `pending` and
the operation `partial`.

### Interruption

The first SIGINT, SIGTERM or SIGHUP prints

```text
Interrupted: stopping running tools. Interrupt again to kill them at once (Terraform may lose state).
```

on standard error (only its first sentence when no Terraform is running),
marks the command interrupted, wakes apply if it is sleeping, and stops Terraform
gracefully. Once Terraform has stopped, `fffactory` waits for apply to return and
say what the interrupt left, at most 5 seconds more (`RETURN_GRACE_MS`,
`src/cli/interrupts.ts`), and exits with 128 plus the signal's number
([provisioning §Environment and credentials](provisioning.md#environment-and-credentials)).
Apply returns at once: it starts nothing more, and an interrupt wakes its sleep
while it waits for a new worker. The grace only bounds a return stuck on
something no interrupt reaches, such as an AWS call within its deadline. A
second signal, at any point, kills the running tools and exits at once.

Only a command that checks the interrupt, starts nothing more once it is set
and reports what it left is waited for (`waitsOnInterrupt`): `apply`,
`upgrade`, `doctor`, `status`, `worker`
([worker lifecycle §Interruption](worker-lifecycle.md#interruption)) and
`teardown` ([teardown §Interruption](teardown.md#interruption)). Any other, such as `host apply`, `secret
set` or `lock break`, exits with 128 plus the signal's number as soon as its
running tools have stopped, never waiting for it to return, so it does not go
on with its work after the signal.
From the interrupt on, apply starts nothing more, takes no lock it does not
hold yet, writes no more of its record (even if Terraform finishes during its
grace period, or finishes reading back a plan that would be refused or change
nothing), and never releases its lock (`settleFactoryLock`,
`src/application/factory-lock.ts`), whether its work then fails or finishes. So
an interrupted apply deterministically leaves the lock and its operation record
at the step it reached, with `status` `running`, however the exit races the
work. An interrupt while the lock's conditional write is in flight may leave the
lock without a record.

When apply returns within that grace, as it does, it says what the interrupt
left as its `Result`, on standard error but for the record's location, then how
to recover as its Next block, on standard error, and `fffactory` still exits
with 128 plus the signal's number. Interrupted while a worker's `host apply`
ran, which stopping `ssh` leaves running on the worker, with no terminal to hang
up:

```text
── Result ───────────────────────────────────────────
  ! Interrupted: the factory stays locked, with a record of this operation
    Interrupted while installing on builder-1: host apply may still be running there, and a rerun skips that worker until it has finished.

  Operation record   s3://fff-abcd1234-state/fff-abcd1234-operations/2026-09-30T12:00:00.000Z-aaaaaaaa.json

── Next ─────────────────────────────────────────────
  Once fffactory has exited, break the lock:
    $ fffactory lock break
  Then rerun:
    $ fffactory apply
```

| Left | Status line | Next block |
| --- | --- | --- |
| No lock: interrupted before it was taken | `! Interrupted before the factory was locked: it is not locked` | `Rerun: it plans again from what exists now:`, then `fffactory apply` |
| The lock, and no record written yet | `! Interrupted: the factory stays locked by this apply, which may have no operation record` | As above: break the lock once fffactory has exited, then rerun |
| The lock and its record | `! Interrupted: the factory stays locked, with a record of this operation`, then `Operation record   s3://BUCKET/KEY` on standard output | As above |

An interrupt during the workers stage names the worker it concerned under the
status line: ``Interrupted while installing on KEY: host apply may still be
running there, and a rerun skips that worker until it has finished.`` while
`host apply` ran, or ``Interrupted while waiting for KEY to finish its first
boot: no install step ran on it.`` while apply waited for a new worker. The
commands repeat the `--instance` and `--profile` apply was given; an upgrade
whose pin was not moved reruns `fffactory upgrade`, after its pin notice.
A saved bootstrap plan's apply names `fffactory plan` in place of each rerun
of `fffactory apply`, and an interrupt before the lock says the plan may be
spent ([above](#applying-a-saved-bootstrap-plan)).

TODO(re-evaluate when [#38](https://github.com/yaunder/fffactory/issues/38)
lands): an interrupt during the final operation-record write is reported as
the run's ordinary Result, which says nothing of the lock it leaves. That is
today's behavior, not the intended contract: #38 reports the interruption and
the retained lock, with the recovery above.

A rerun is refused by the lock, which shows the interrupted apply as its
holder. Nothing takes a lock over or expires it, and a rerun cannot resume the
interrupted operation: once the interrupted `fffactory` has exited, the
operator breaks the lock with `fffactory lock break`, confirmed by its lock ID
([provisioning §`fffactory lock break`](provisioning.md#fffactory-lock-break)).
A rerun then plans again from what exists, which is what the interrupted
Terraform persisted, and converges what remains; a saved plan made before the
interruption is stale, since the state changed.

At a terminal, Ctrl-C at an approval question cancels the question instead of
interrupting: the plan is declined and the lock released. An interrupt that
arrives while the question is open wins over the answer: apply reports the
interrupt and keeps the lock, even when the question was declined.

## Upgrade

```text
fffactory upgrade [--instance PATH] [--profile NAME]
```

The minimal upgrade until milestone M3: run by a later fffactory than the
release factory.json pins, it moves the pin to the running release and applies
the factory's complete plan for it, as apply does, under one approval and the
one factory-wide lock (`upgradeFactory`, `src/application/upgrade.ts`). A
schema-1 factory.json is migrated to schema version 2 under the same approval,
every host given one dispatch slot per lane
([From schema version 1](#from-schema-version-1)). The
running release's own embedded bundle is what the workers stage installs, so
the upgrade installs the running release on every declared worker that is not
stopped. A stopped worker is sent nothing, as apply sends it nothing
([Stopped workers](#stopped-workers)): it gets the release once it is started
with `fffactory worker start KEY` and `fffactory apply` runs.

It needs a terminal: without one it is refused before anything else,
`Upgrading needs your approval of the pin move and the plan: rerun at a
terminal.` There is no saved upgrade plan.

### Before anything reaches AWS

1. factory.json is selected (the header, `fffactory upgrade · release R`, then
   `Instance  PATH (SOURCE)`) and read, and its
   `schema_version` is compared with the running release's before it is
   validated, since a release of another schema version could not validate it
   ([below](#compatibility-refusals-d11)). Schema version 1 is read to be
   migrated ([From schema version 1](#from-schema-version-1)).
2. factory.json is validated by its schema version's rule (`upgradeSource`,
   `src/application/upgrade.ts`): an invalid one is refused as `Invalid
   factory.json:` and each issue by field path, exit 1; a schema-1 one is
   then migrated, and refused when its foreman's host is ambiguous or its
   foreman's cron has no interval.
3. The pin is judged (`assessUpgrade`, `src/domain/release-compatibility.ts`),
   in [semantic versioning precedence](https://semver.org/#spec-item-11):
   - the running release: `factory.json already pins this release, 0.3.0:
     there is nothing to upgrade. `fffactory apply` converges the factory to
     it.`, exit 0;
   - a later release (a downgrade, a design non-goal): `Refusing to upgrade:
     factory.json pins a later fffactory release than this one, 0.3.0:
     fffactory never moves a pin back to an earlier release (downgrade is not
     supported). Install the release factory.json pins.`, exit 1;
   - no pin: `Refusing to upgrade: factory.json is not ready:` and `release: is
     required to upgrade`, exit 1;
   - an earlier release whose workers lack the running release's base
     generation: refused ([below](#compatibility-refusals-d11));
   - otherwise, an earlier release: the upgrade goes on.
4. The account check and the release assets, as for [plan and
   apply](#before-anything-reaches-aws).

### The pin move and the plan

apply's operation runs with the lock and its record named `upgrade`, and a
pin move. An upgrade never bootstraps the backend: its one approval is the pin
move's and the plan's. A factory without its state bucket is refused before
anything is shown, asked, created or locked, on standard error, exit 1:

```text
✖ Refusing to upgrade: the factory has no state bucket yet, and an upgrade never creates it

Nothing was created or applied.

factory.json's pin was not moved: it still pins the release it pinned.

── Next ─────────────────────────────────────────────
  Create it with the release factory.json pins, which applies the factory:
    $ fffactory apply
  Then upgrade again:
    $ fffactory upgrade
```

1. Under the lock, the infrastructure stage is planned afresh from
   factory.json as it will be once the pin moves: the document read (migrated,
   when it was schema version 1), with only `release` changed to the running
   release. Every refusal of plan and apply
   applies, and the workers stage installs the running release. A missing log
   archive is planned and created there as apply creates it, after the pin is
   written. Right after approval and before the pin is written, the archive is
   checked again as the plan found it, as apply checks it
   ([Freshness](#freshness)): one created by then, or one found present that is
   gone, makes the plan stale, and one found ready that lacks a setting refuses
   it as unready: the pin is not moved and nothing is applied.
2. The pin move is shown with the plan, beside the release it moves to, and
   approved together:

   ```text
   fffactory upgrade · release 0.3.0
   Instance  /work/repo/.fffactory/factory.json (nearest .fffactory/factory.json)

   ── Plan ─────────────────────────────────────────────
     Factory   Test factory (fff-abcd1234)
     Account   123456789012 · eu-west-2
     Release   0.3.0
     Pin       factory.json's release pin moves from 0.2.0 to 0.3.0, written once you approve this plan, before anything is applied

     Infrastructure   no changes
     Workers          one at a time
       ~ builder-1   install release 0.3.0 and host configuration, then verify
     Control plane    before worker activation
       ~ builder-1   paseo-package, service-definition, listen-address, password
     Repositories     one worker at a time
       ~ builder-1   reconcile 0 placed repositories as factory; preserve and report unmanaged checkouts
     Dispatch         after every readiness gate
       ~ builder-1   stop any foreman's tick; remove any legacy dispatch schedule and skill
     Verification     end to end: observe each worker's release, repositories, Paseo and actual dispatch trigger

   Move the pin and apply this plan? Only "yes" does: yes
   ```

   The plan shows every stage it approves.
   The earlier pin is shown only when it is a plain `MAJOR.MINOR.PATCH`,
   which cannot hold anything else; otherwise `from the release it pins now`.
   A schema-1 factory.json's migration is shown after the `Pin` row
   ([From schema version 1](#from-schema-version-1)).
3. Once approved, and only then, and once the log archive is checked to be
   still as the plan found it (item 1), the new pin is written, the `Applying`
   section's first row, before Terraform's: the document, serialized as `init`
   and `secret set` write it, with only `release` changed (a schema-1 one
   migrated, its text kept first as its backup). It is written only
   while factory.json is still the exact text the plan was made from; otherwise
   nothing is written or applied: `✖ Refusing to upgrade: factory.json changed
   after the plan was made`, `Nothing was applied.`, the pin notice (below),
   and a Next block reviewing a new plan with `fffactory upgrade`, exit 1.
4. Then the plan is applied exactly as apply applies it: the saved Terraform
   plan file, then every stage apply runs, the repository, control-plane and
   dispatch stages and the end-to-end verification included, with apply's
   maintenance deferral, and reported as apply reports it, each stage's rows
   in its Result ([What apply prints](#what-apply-prints)):

   ```text
   ── Applying ─────────────────────────────────────────
     Pin         factory.json now pins release 0.3.0
     builder-1   uploading 48.2 MiB
     builder-1   installing and verifying (can take many minutes)
   ```

So the plan applied is the plan approved, made for the factory.json the pin
write leaves. Freshness needs no saved plan: the plan is made under the lock
and applied in the same operation, and the text comparison under the lock
binds it to factory.json.

The pin is written before anything is applied, so from then on factory.json
pins the release being installed, as the design requires when some workers
are offline or busy. A failure applying or installing, an interrupt, or a
skipped worker leaves the pin moved; the failure's rerun line names
`fffactory apply`, which this release may now run and which converges what
remains. Declined, refused, a planning failure, or an interrupt before the pin
was written leave the pin where it was, and add on standard error
`factory.json's pin was not moved: it still pins the release it pinned.`, after
the outcome and the record and before any Next block; their Next blocks, where
they have one, name `fffactory upgrade`. A failure moving the pin is `✖ Moving
factory.json's pin failed: REASON`, then `Nothing was applied.`. A failure once
the pin was written and before anything is applied (its record could not be
written) says where the pin is, then how to finish:

```text
── Result ───────────────────────────────────────────
  ✖ Upgrading failed once factory.json's pin moved: S3 answered SlowDown
    Nothing was applied.

  Operation record   s3://fff-abcd1234-state/fff-abcd1234-operations/2026-09-30T12:00:00.000Z-aaaaaaaa.json

factory.json pins release 0.3.0.

── Next ─────────────────────────────────────────────
  Finish with this release:
    $ fffactory apply
```

The operation record starts with a `pin` stage, `pending`, before the
infrastructure stage; it ends `written`, `refused` (factory.json changed) or
`failed` (writing it failed). An upgrade that ends before the pin is written,
declined, refused (while planning, or once approved because the log archive
changed from what the plan found) or failed while planning, ends the `pin`
stage the same way (`finishOperation`: a stage still `pending` never
started). A failure after the
pin was written is the infrastructure stage's; the `pin` stage stays
`written`. An interrupt before the pin was written leaves it `pending`, since
nothing more of the record is written after an interrupt. The lock's and the record's `operation` is `upgrade`, and their
`release` the running release. A lock an interrupted upgrade left is broken
with `fffactory lock break`, which the pin guard does not refuse.

The exit status is apply's ([Apply](#apply) 10): 0 once every worker is
installed and verified, or stopped, 2 when anything is pending, deferred or
skipped (a worker skipped, maintenance deferred, a repository gap, dispatch
pending or verification not ready), 1 when anything failed or was refused.

### From schema version 1

This release reads and writes factory.json schema version 2
([instance configuration](instance-configuration.md#document-schema-version-2)).
It reads a schema-1 document only here, to migrate it, by schema version 1's
rule (`parseSchemaV1`, `src/domain/instance-migration.ts`): version 2's, with
each host's `hosts[].dispatch` (`enabled`, `provider`, `model` and `mode` by
the dispatch settings' rule, without `interval`, which version 1 never had, and
with the Paseo schedule's `cron` and `timezone`, non-blank, and `cwd`, an
absolute path) in place of `foreman`, and with a repository a host places more than once allowed. An
invalid one is refused before anything reaches AWS, each issue by its schema-1
field path (`hosts[0].dispatch.cwd: must be an absolute path`).

`migrateToV2` (pure) places the [foreman](foreman.md#placement):

| Schema version 1 | Schema version 2 |
| --- | --- |
| No host declares `dispatch` | No `foreman` |
| Exactly one host's `dispatch.enabled` is true | `foreman: { host, dispatch }` from that host; every other host's settings, none enabled, dropped |
| None enabled, exactly one host declares `dispatch` | `foreman` from that host, `enabled` as declared |
| Several enabled, or several declared and none enabled | Refused |

The refusal names the enabled hosts, or, none enabled, every host declaring
dispatch, on standard error, exit 1, before anything reaches AWS, writing
nothing (`ambiguousDispatch`):

```text
Refusing to upgrade: several hosts declare dispatch (builder-1, builder-2); schema version 2 has one foreman: keep dispatch on one host, with the release factory.json pins, then upgrade
```

The foreman's settings gain `interval`, its tick cadence
([instance configuration](instance-configuration.md#document-schema-version-2)),
from its `cron` (`intervalFromCron`), written in the `cron`'s place; its
`timezone` and `cwd`, which schema version 2 does not have, are dropped
([#220](https://github.com/yaunder/fffactory/issues/220)):

| Schema version 1 `cron` | Schema version 2 `interval` |
| --- | --- |
| `*/N * * * *`, N from 1 to 59 without a leading zero | `Nmin` (`*/15 * * * *` is `15min`) |
| `* * * * *` | `1min` |
| None | None |
| Any other | Refused |

Fields may be apart by several spaces or tabs, and surrounding ones are
ignored. Only the foreman's `cron` is read; a dropped host's never refuses. An
ambiguous foreman is refused first. Any other cron refuses the migration, enabled
or not, since schema version 2 keeps only the interval, on standard error, exit
1, before anything reaches AWS, writing nothing (`unmappableCron`), naming the
cron only when it is five fields of digits, `*`, `,`, `/` and `-` alone, so a
pasted secret is never echoed:

```text
Refusing to upgrade: builder-1's hosts[].dispatch.cron, 0 9 * * 1-5, has no interval: schema version 2's foreman ticks every foreman.dispatch.interval, which the migration takes only from a cron of the form */N * * * * (N from 1 to 59) or * * * * *: set builder-1's cron to that form, with the release factory.json pins, then upgrade
```

Every other field is copied by own entries, in its place: `schema_version`
becomes 2, each host loses `dispatch`, and `foreman` comes last. A repository a
host places more than once, valid in schema version 1 and refused by version 2,
is placed once, its first occurrences kept in their order: placing it again
meant nothing more than placing it once.

Every host, the foreman's or not, gains `"lanes": { "epic": 1, "issue": 1 }`
(`MIGRATED_LANES`), which schema version 2 requires on every host
([instance configuration §Completeness](instance-configuration.md#completeness)):
one slot per lane, the slots dispatch had, fixed in code, under schema version
1, so a migrated factory keeps its capacity, and a complete schema-1 document
migrates to a complete schema-2 one. It is written where schema version 2's
host has it, as in `examples/factory.json`: right after the last of the
host's `key`, `instance_type` and `root_volume_gib`.
The migration never writes other slots; an operator changes them in
factory.json once it is schema version 2.

The upgrade then goes on from the migrated document as from any schema-2 one:
its pin is judged, and its plan is made from it with the pin moved, so dispatch
is planned on the foreman's host alone. The review shows the migration after
the pin move, approved with it by the one question:

```text
  Pin         factory.json's release pin moves from 0.2.0 to 0.3.0, written once you approve this plan, before anything is applied
  Schema      factory.json moves from schema version 1 to 2 with the pin, its schema-1 text kept first as /work/repo/.fffactory/factory.json.schema-1.bak
  Foreman     placed on builder-1, from its hosts[].dispatch; dispatch settings dropped, none enabled, from builder-2
  Interval    15min, from builder-1's hosts[].dispatch.cron, in its place; its timezone and cwd dropped: schema version 2 has neither
  Lanes       one slot per lane, epic 1 and issue 1, written on builder-1, builder-2: the slots dispatch had
  Placement   builder-1 places product once: schema version 2 refuses a repeated placement
```

With no host declaring dispatch the `Foreman` row says `none: no host declares
hosts[].dispatch`. The `Interval` row says what the foreman's settings became
(`MigratedDispatch`): the interval its `cron` gave, in its place, or `none:
builder-1's hosts[].dispatch has no cron`, then those of its `timezone` and
`cwd` it declared, dropped; it is shown only with a foreman that had a cron or
either field. The `Lanes` row, beside it, names every host given lanes,
and is shown only when factory.json declares a host; the `Placement` row is
shown only for a repeated placement.
The rows name host and repository keys, which passed their format checks, the
interval, which the migration made, and no other dispatch setting, never the
cron: the `Dispatch` row shows the foreman's launch settings
as it shows any.

The schema-1 text is kept as `<factory.json>.schema-1.bak`, beside it, where
instance discovery, which matches only `factory.json`, never selects it. It is
written create-only (`InstanceStore.create`), never replacing or following
anything at that path, and appears complete or not at all. What is already at
that path is judged without following a symbolic link
(`InstanceStore.entryKind`): only a regular file holding factory.json's text is
the backup; anything else there, a directory or a symbolic link, dangling or to a
file holding that very text, holds other text, before the plan and under the lock
alike:

- Before the plan, once the account check allowed the caller: a backup that
  already holds other text refuses the upgrade, on standard error, exit 1,
  with nothing locked, planned, asked or written: `Refusing to upgrade: the
  schema-1 backup, PATH, already holds other text than factory.json, and an
  upgrade never replaces it: move it aside, then upgrade again.`
- Once approved, under the lock, and only while factory.json is still the exact
  text read (otherwise neither is written, [above](#the-pin-move-and-the-plan)):
  the backup is created, or one already holding the same text is kept as it
  is; then the schema-2 document with the new pin is written. A backup that
  appeared meanwhile with other text fails moving the pin, never with a
  filesystem error (`✖ Moving
  factory.json's pin failed: PATH holds other text than factory.json's, and the
  schema-1 backup is never replaced`), and nothing is written or applied.

An upgrade that stopped once the backup was kept, before factory.json was
written (writing it failed), leaves factory.json at schema version 1 and the
backup holding its text: a rerun keeps the backup and finishes. Once written,
factory.json is schema version 2 and pins the running release, as any upgrade
leaves it.

### Compatibility refusals (D11)

Each release declares, in its executable (`RELEASE_COMPATIBILITY`,
`src/domain/release-compatibility.ts`):

| Field | Declares |
| --- | --- |
| `schema_version` | The factory.json schema version it reads and writes (`SCHEMA_VERSION`). |
| `base_generation` | The minimum base generation it supports: the base its worker bootstrap sets up, which its install steps and worker executable rely on. |
| `base_generation_since` | The first release that needed that base generation. |

The declaration is not in the bundle's `release.json`, which names the release
alone: the activator every worker's base carries refuses any other
([worker bootstrap §Activator](worker-bootstrap.md#activator)).

Bootstrap sets up a worker's base once, at its first boot, and no upgrade
reruns it, so every worker of a factory pinned to a release earlier than
`base_generation_since` has an older base: no upgrade could have moved that
factory past the release that raised the generation. The CLI therefore judges
the base from the pin alone, without contacting a worker, as `plan` never
does. A schema-1 factory.json under a release of schema version 2 is migrated
([From schema version 1](#from-schema-version-1)). Until schema and base
migrations land in M3, any other upgrade changing the schema version, or
needing a newer base generation, is refused, naming the capability, and nothing
is written or applied:

| Upgrade | Capability named | Reason |
| --- | --- | --- |
| factory.json's `schema_version` is earlier than the running release's, and not schema version 1 under a release of schema version 2 | `schema migration` | `factory.json has schema version 2, and this release reads and writes schema version 3` |
| The pin is earlier than `base_generation_since` | `base migration` | `release 0.3.1 needs base generation 2, which arrived in release 0.3.0: workers set up by the release factory.json pins have an older base` |

```text
✖ Refusing: this change needs base migration, which fffactory does not have yet (D11; it arrives in milestone M3):
  release 0.3.1 needs base generation 2, which arrived in release 0.3.0: workers set up by the release factory.json pins have an older base

Nothing was applied.

── Next ─────────────────────────────────────────────
  factory.json still pins its release; keep using that release until base migration arrives.
```

A factory.json whose `schema_version` is later than the running release's was
written by a later release: it is refused as a downgrade. A `schema_version`
that is not an integer is left to validation.

This release declares schema version 2 and base generation 2 since release
0.0.1, the first release with a worker bootstrap. Generation 2 adds the fixed
dispatch operations to the root activator; the release's worker endpoint
depends on that narrow authority. No released fffactory ever set up a
generation-1 worker, so refusing a pin before 0.0.1 is a precaution, not a
known stranded worker: a factory pinned to 0.0.1 or later may upgrade, and one
pinned to 0.0.0 is refused base migration.
`tests/assets/bootstrap/base-generation.test.ts` records the worker
bootstrap's digest for each base generation, so a change to the bootstrap
fails until whoever changes it decides whether it raises the base generation.
It also requires `base_generation_since` to be no later than the running
release (package.json's version), so the declaration never names a release
that does not exist yet, and checks the shipped declaration: a pin at
`base_generation_since` may move to the running release, and a 0.0.0 pin is
refused (D11).

## Layer mapping

The plan an operator approves reaches the CLI as data: a `PlanReview`
(`src/domain/plan.ts`), either a factory plan (its target, infrastructure
changes, every declared worker with its placed repositories, control-plane
changes, dispatch settings, the workers skipped as stopped, the log archive as
planned (`PlannedArchive`) and, for an upgrade, the pin move) or backend
bootstrap's (its target, bucket and creations). The
`Approval` port takes that review, and `planFactory`, `applyFactory`,
`bootstrapBackend` and `upgradeFactory` return or pass reviews and typed
refusals: each saved plan's staleness is a `StaleReason`, an unreadable or
non-create plan an `UnexpectedPlan`, an unready state bucket or log archive an
`UnreadyBucket`.
Only `src/cli/presentation/` lays any of them out, in the
[layout blocks](cli-output.md#layout-blocks), so what each command prints is
unchanged by where the plan was made.

| Layer | Module | Responsibility |
| --- | --- | --- |
| Domain | `src/domain/plan.ts` | Plan IDs, the CLI/pin match guard, reading a JSON plan's resource changes and comparing them with a record's (`sameChanges`), `ChangeKind` and `changeTally`, `PlanReview` (`factoryPlanReview`, each worker's dispatch with the repositories it registers, `ReviewedDispatch`), `UnexpectedPlan`, the D11 refusals, the refusal to resize a stopped or stopping worker, or any while the EC2 inventory cannot be read (`resizeRefusal`), the saved plan record and its two kinds (`SavedFactoryPlan`, `SavedBootstrapPlan`), its freshness rule as `StaleReason`s (`planStaleness`, `stateStaleness`, `stoppedStaleness`, `archiveStaleness`, and `bootstrapStaleness`), `PlannedArchive` and the record's `creates_archive`, `FACTORY_STATE_KEY`, `PLAN_TTL_MS`. Pure; no text layout. |
| Domain | `src/domain/backend-bootstrap.ts` | The create-only rule a bootstrap or log archive plan is read back by (`createOnlyRefusal`), and the log archive's readiness (`ArchiveReadiness`, `missingArchiveHardening`, `unreadyArchive`). Pure. |
| Domain | `src/domain/release-compatibility.ts` | `RELEASE_COMPATIBILITY`, release precedence, upgrade's assessment of the pin, the schema version check (`schemaVersionChange`: schema version 1 migrated), the base generation and schema D11 refusals, the `PinMove` an upgrade shows (`pinMove`: a pin that is not a plain release is never carried). Pure. |
| Domain | `src/domain/instance-migration.ts` | Schema version 1's rule (`parseSchemaV1`, over `documentIssues` and `SchemaRule` in `src/domain/instance.ts`), `migrateToV2`, the lanes it gives every host (`MIGRATED_LANES`) and the `SchemaMigration` the review shows, with what the foreman's dispatch settings became (`MigratedDispatch`), the ambiguity's words (`ambiguousDispatch`), and the backup's path (`schemaBackupPath`). Pure. |
| Domain | `src/domain/operation.ts` | The operation record, its key, stage transitions (upgrade's `pin` stage too), workers, repositories and control-plane outcomes. Pure. |
| Domain | `src/domain/repository-placement.ts` | The per-worker repository manifest, fixed worker protocol commands, and completed-result parser. Pure. |
| Domain | `src/domain/stable-host-keys.ts` | `recordedHostKeys`, reading the factory root's `host_keys` output. |
| Application | `src/application/plan-factory.ts` | `checkPlannable`, `planInfrastructure` (the log archive's plan first), `planFactory` (a missing bucket's bootstrap plan saved too), `declaredMachines` (the one inventory read: the stopped workers and the resize guard). |
| Application | `src/application/log-archive.ts` | The log archive in the infrastructure stage: `archiveOf` (the archive in the state bucket's account, Region and credentials), `archiveState` (missing, present, or unready), `planArchive` (a missing archive's create-only `archive.tfplan`), `archivePlanFile` and `readBackArchivePlan`. |
| Application | `src/application/apply-factory.ts` | `applyFactory`: saved-plan freshness (the state bucket gone, and a worker's Paseo state changed, as `StaleReason`s too), the review approved, the lock, infrastructure, workers, repository and control-plane stages, operation records, interruption; `PinUpdate`, upgrade's pin write beside the `PinMove` it shows; a saved bootstrap plan routed to `applySavedBootstrap`, then its record; a saved plan's log archive checked as planned and its `archive.tfplan` read back, any plan's log archive rechecked as planned right after approval, before the pin or Terraform (`approvedArchiveChanged`), and the archive applied before the factory root; then a public foreman's endpoint read from the factory root's outputs (`readForemanEndpoint`, `src/application/foreman-endpoint.ts`) and carried on the applied result. |
| Application | `src/application/bootstrap-backend.ts` | `applySavedBootstrap`: a saved bootstrap plan's bucket and file checks, its read-back (its review, a `PlanReview`), its exact apply, then the lock. |
| Application | `src/application/plan-control-plane.ts` | Derives Paseo changes and saved live observations from worker inspections. |
| Application | `src/application/apply-workers.ts` | `applyWorkers`: the workers stage ([host protocol §apply](host-protocol.md#apply)). |
| Application | `src/application/verify-factory.ts`, `src/application/inspect-foreman.ts` | `verifyFactory`, the end-to-end verdict, the foreman's among it; `verifyForeman`, `host foreman inspect` on the foreman's host read by `inspectForeman`, then EC2 once a target was not read ([Verifying the foreman](#verifying-the-foreman)). |
| Domain | `src/domain/foreman.ts` | The foreman inspection's document and parser, a target's presence (`targetPresence`), the verification rule (`targetReach`) and the foreman's verdict and next actions (`foremanVerdict`, `foremanGrant`). Pure. |
| Application | `src/application/apply-repositories.ts` | `applyRepositories`: projects each approved worker manifest through the fixed repository host protocol and records synchronized, unresolved, and unmanaged results. |
| Application | `src/application/upgrade.ts` | `upgradeSource`: factory.json's text read by its schema version's rule, a schema-1 one migrated; `upgradeFactory`: the refusals, the schema-1 backup's check, then apply's operation with the pin move (and any migration) shown in the review, and written under the lock once approved, a migrated document's backup kept first. |
| Application | `src/application/instance-store.ts` | The `InstanceStore` port's create-only write (`create`) and what is at a path, links not followed (`entryKind`), the schema-1 backup's. |
| Infrastructure | `src/infrastructure/filesystem-instance-store.ts` | `create`: a sibling temporary file hard-linked at the path, which fails while anything is there; `entryKind`: `lstat`'s answer. |
| Application | `src/application/set-secret.ts` | The CLI/pin match guard on `secret set`. |
| Domain | `src/domain/rollout.ts` | A worker's outcome (`stoppedOutcome` too), the rollout rule, and the first boot wait's rules: its deadline, poll and report intervals, which tailnet states are still joining, a bootstrap refusal to wait for, and the timed-out failure. Pure. |
| Application | `src/application/plan-store.ts` | The `PlanStore` port, which binds a record to the Terraform plan files it names (`archive.tfplan` too for a factory plan creating the log archive), with `digest` for the check under the lock, `spend` (its record durably removed, its Terraform plan kept), `removeAll` (every plan of a factory, [teardown](teardown.md)'s), and `planStoreDirectory`. |
| Application | `src/application/factory-lock.ts` | `Interrupted` and `settleFactoryLock`: an interrupted operation keeps its lock. |
| Application | `src/application/lock-store.ts` | `writeOperation` and `stateRevision` on the state bucket port; `readOperations`, teardown's alone; `bucketExists` of either `FactoryBucket`, and `archiveReadiness` of the `ArchiveBucket` (D7: no port of its own). |
| Infrastructure | `src/infrastructure/plan-store.ts` | `filesystemPlanStore`: private plan directories, the bound plan files' digest (`factory.tfplan`, with `archive.tfplan` when it creates the log archive, or `backend.tfplan`), spending a plan (unlinking `plan.json`, then fsyncing its directory), pruning either kind and spent leftovers, and removing a factory's directory whole. |
| Infrastructure | `src/infrastructure/aws-s3-lock-store.ts` | PutObject of operation records, and their ListObjectsV2 and GetObject for teardown; HeadObject of the state object; the log archive's HeadBucket and readiness reads. |
| CLI adapter | `src/cli/presentation/plan.ts` | Every plan review and refusal in blocks: `planSection` (the target rows and an upgrade's pin move and schema-1 migration, the log archive's row, the infrastructure tally and changes with Terraform's symbols, then each stage's row with each worker's change), `bootstrapSection`, `reviewBlocks`, `savedPlanReport` and `savedBootstrapPlanReport` (`plan`'s saved plan and Next block), `planRefusalReport` (each `PlanRefusal`), `d11Report`, `staleReport` (a saved plan's) and `staleRunReport` (a plan made in the run, its ID never shown), `unknownPlanReport` and `damagedPlanReport`, with `describeStaleReason` and `describeUnexpectedPlan`, and the unready state bucket's and log archive's AWS CLI commands; `describeRemovalPlan`, still unstyled. |
| CLI adapter | `src/cli/presentation/command-line.ts` | `fffactoryCommand`: a command a Next block names, with the `--instance` and `--profile` given, quoted for a POSIX shell (`shellWord`). |
| CLI adapter | `src/cli/presentation/instance-source.ts` | `instanceHeader`: the command, its release, and the instance (`displayPath`, `describeSource`'s words). |
| CLI adapter | `src/cli/presentation/apply.ts` | Apply's and upgrade's run: the `Applying` rows (`applyingSection`, `applyingRow`, `applyingLabelWidth`, `infrastructureApplyingRow`, `pinnedRow`, `progressRow`), the `Result` (the foreman's row among it, `foremanRow`, and a public foreman's endpoint in status's words, `endpointSpans`, its CNAME `cnameSpans` in the Next block, both from `src/cli/presentation/foreman.ts`) and the one Next block laid out from the complete `FactoryApply`, each line on its stream (`appliedLines`, `bootstrappedLines`, `failedLines`, `interruptedLines`), the runs that applied nothing (`refusedRunReport`), and an upgrade's pin notice (`pinNotice`). |
| CLI adapter | `src/cli/presentation/workers.ts` | A worker's Result row across every stage that ran for it (`workerRow`, its status the worst stage's), and its enrollment's Next steps rendered from its `WorkerEnrollment` (`workerEnrollmentOf`, `enrollmentSteps`; [readiness §Where it is reported](readiness.md#where-it-is-reported)). |
| CLI adapter | `src/cli/presentation/lock.ts` | A held lock and the lock refusal (`describeHeldLock`, `lockRefusalReport`; [provisioning §Lock](provisioning.md#lock)). |
| CLI adapter | `src/cli/commands/plan.ts`, `src/cli/commands/apply.ts`, `src/cli/commands/upgrade.ts`, `src/cli/commands/planning.ts` | The commands, the approval at the terminal (`operatorApproval` shows the review), the `Applying` section as it streams (`applyingProgress`), the exit code of every outcome, writing each line on its stream (`reportApply`), and what they share: the header (`planningBasis`), `printReport` and `printPlanRefusal`, and an upgrade's pin state (`ApplyReporting.pin`). |
| CLI adapter | `src/cli/diagnostics.ts`, `src/cli/run.ts` | The path of a failed Terraform command's diagnostics outside apply's Result, printed with the failure. |
| CLI adapter | `src/cli/interrupts.ts` | `interruptible`: the interrupt notice and flag, the sleep an interrupt wakes, stopping running tools, then, for a command that waits on an interrupt, waiting `RETURN_GRACE_MS` at most for it to return, before exiting with 128 plus the signal's number; a second signal kills and exits at once. |
| CLI adapter | `src/cli/run.ts`, `src/cli/context.ts` | `waitsOnInterrupt`: only `apply`, `upgrade`, `doctor`, `status`, `worker` and `teardown` (`Command.waitsOnInterrupt`) are waited for. |
| CLI adapter | `src/cli/main.ts` | Wires `terraformProvisioner`, `filesystemPlanStore`, and `interruptible` over the process, waiting on an interrupt as `waitsOnInterrupt` says for the command run. |

Tests: `tests/domain/plan.test.ts` (plan IDs, the pin guard, change kinds and
their tally, a plan's changes compared with its record's, a factory review
carrying every stage, both D11 refusals, unknown host machine actions refused,
the record round trip and unreadable records, the bootstrap record's round trip
beside factory records without `kind`, every staleness reason of either kind as
a `StaleReason`, the log archive's `creates_archive` round trip, its unreadable
values, a record's unknown fields dropped, a bootstrap record recording it
unreadable, and its staleness both ways, the workers whose machine a plan creates, the resize of a
stopped or stopping worker, or of any with the inventory unreadable, refused
and an unreadable change failing closed, `stopped_workers` round-tripping and
every stopped staleness reason),
`tests/domain/release-compatibility.test.ts` (the pin move never carrying a pin
that is not a plain release), `tests/cli/presentation/plan.test.ts` (each review
and refusal as plain text, and the plan section's and a refusal's color: the
target, changes and tally, every stage with stopped workers shown skipped, an
empty factory, the pin move, backend bootstrap's plan, `plan`'s Next block and
its quoted instance and profile, the saved bootstrap plan's Next block applying
it and planning the factory, the instance and profile a plan row's command
repeats, data such as the factory name and dispatch values shown verbatim, the
Dispatch row's registration of none, one and several placed repositories, an
unready bucket's guidance, the log archive's row and an unready archive's
guidance, both D11 refusals, the resize refusals, every
`StaleReason`'s words and the stale (a bootstrap plan's bucket reason too),
a plan made in the run gone stale naming no plan ID and rerunning its command,
unknown and damaged plan refusals, the
removal plan), `tests/cli/presentation/instance-source.test.ts` (the header, a
path under home shown from `~`, a path shown verbatim),
`tests/cli/presentation/command-line.test.ts` (POSIX quoting of spaces and
single quotes), `tests/cli/presentation/lock.test.ts` (the lock refusal, its
holder shown verbatim, and its Next block), `tests/domain/rollout.test.ts` (a
stopped worker neither stopping the rollout nor making it partial, the first boot's deadline, the
tailnet states still joining, the bootstrap refusal waited for, the timed-out
failure and the rollout going on after it), `tests/domain/operation.test.ts`
(the backend stage leading a bootstrapping apply's stages, and alone in a saved
bootstrap plan's record),
`tests/domain/stable-host-keys.test.ts` (recorded host keys),
`tests/application/plan-factory.test.ts` (a first plan, the state revision
bound before planning, no infrastructure changes still saved with the workers,
the pin guard, incomplete factory.json, another account, a missing bucket's
bootstrap plan saved into its own `backend.tfplan` and bound to the current
circumstances with no lock taken, one that does more than create or whose
Terraform plan fails saving nothing and leaving no plan directory, an unready bucket, a held lock, host key removal refused before
Terraform plans, a host replacement refused and never saved, unreadable outputs
and plans, a failing Terraform plan, no Terraform state lock, pruning, a
stopped worker's install skipped and saved and never inspected, a stopped or
stopping worker's resize refused and a running one's planned, an unreadable EC2
inventory planning every install and refusing any resize; the log archive
disabled asking S3 nothing and planning nothing for it, missing planned
create-only into `archive.tfplan`, present and ready planning nothing, present
but unready refused, and an archive plan doing more than create or creating
nothing refused and never saved),
`tests/application/apply-factory.test.ts` (against
`tests/support/fake-provisioner.ts`'s `fakeFactoryWorld`, a factory whose
Terraform state changes as plans apply: plan, approve and apply under one lock;
a first apply's two approvals; declining either; both D11 refusals before
apply; the pin guard; a held lock; failing plan and apply; a record that cannot
be finished, after applying or after a failure; a saved plan applied exactly,
refused after factory.json changes, from another release or with other assets,
expired, after the state changed, unknown, damaged, whose record no longer
matches its Terraform plan, unreadable, replacing a host, without its bucket,
for another factory.json or account, after a worker's Paseo state changed,
or whose Terraform plan file was swapped after it was loaded or after it was
read back; the log archive disabled asking S3 nothing, a missing one shown
created and applied after approval before the factory root with no stage of
its own, a rerun planning nothing for it, an unready one refused under the lock,
one appearing after approval making the plan stale, one found present that is
gone after approval making it stale and one found ready that loses a setting
after approval refusing it unready, nothing applied either way, a failed
archive apply an infrastructure-stage failure with the factory root not
applied, and a saved plan applying its `archive.tfplan` then its
`factory.tfplan`, or only the latter when it found the archive present, stale
once the archive appeared or vanished, before its apply or after its approval,
refused unready once the archive it found ready loses a setting after its
approval, damaged once its `archive.tfplan` was swapped before or after its
read-back, and refused when it reads back as more than creates; a saved
bootstrap plan applied exactly, then the lock, its record and the release in
that order and nothing of the factory planned, spent so a rerun names it
missing, refused with nothing applied, locked or recorded when stale
(factory.json, release, assets, path, expiry), when the bucket exists, ready or
not, tampered, read back other than its record or doing more than
create, its failed Terraform apply spending it with no lock or record, an
interrupt before the lock taking none, one after it keeping it, and one once
its record is written keeping the lock and the record, an unwritable record
reported, and a lock held meanwhile refused; a lock taken
after bootstrap and never after an interrupt, and `applySavedBootstrap`'s every
refusal, the bucket rechecked and the file checked again right before the
apply, a declined approval, another account, the plan spent before its
Terraform apply starts and never loadable while it runs, every refusal and an
interrupt before the apply keeping it, one another apply spent first not
found and never applied, a failed or interrupted apply spending the plan
(`tests/application/bootstrap-backend.test.ts`); the workers stage after the
infrastructure under the same lock and record, without infrastructure changes
still approved and installed with no Terraform apply, a failed install stopping
the rollout and failing the operation and a rerun repairing it, a skip making
it partial, an interrupt while installing keeping the lock and record and
naming the worker it was installing, a tailscale.tag missing by then an error
rather than a default, and an unexpected error failing the workers stage; a
stopped worker sent nothing and the operation succeeded with the inventory read
once, an unreadable inventory skipping it by the tailnet as before, a stopped
worker's resize refused under the lock, and any with the inventory unreadable,
a saved plan skipping the workers it planned stopped and stale once one was
started or stopped, the resize refusal checked again on the saved Terraform
plan, and a saved resize planned while every worker ran refused once its worker
is stopping or the inventory cannot be read;
`tests/application/apply-factory-pipeline.test.ts` (a stopped worker sent
nothing by any stage, every stage and the record reporting it `stopped`, the
factory verified ready without it); `tests/application/apply-workers.test.ts`
(a stopped worker sent nothing, the rollout going on, stopped even without a
worker executable; a timeout or dropped connection saying the worker may still
be installing, a busy worker skipped, an answer for another worker failed; a
new worker waited for until it joins the tailnet and until its bootstrap
finishes, uploaded once, failing after 15 minutes with the rollout going on,
reporting every minute, bounded under a stalled clock, refused at once for a
duplicate or untagged device appearing, an interrupt while waiting, and a
worker this apply did not create skipped without waiting); in
`apply-factory.test.ts`, a worker the apply creates waited for and installed in
the same run, a provisioned worker missing skipped without waiting, a first
boot timing out failing the operation, and an interrupt while waiting keeping
the lock and record; an apply interrupted part way through leaving its lock and
record, refused until the lock is broken, then converging; interrupts at
approval, whether approved or declined, while Terraform reads a plan back (no
more of the record written), once the record is written, while taking the lock
and before it), `tests/application/factory-lock.test.ts` (an interrupted
operation keeps its lock), `tests/infrastructure/plan-store.test.ts` (including
the plan file's digest as it is now, a bootstrap plan bound to `backend.tfplan`,
damaged once that file changes or vanishes, and pruned once long expired; a
spent plan missing, its `backend.tfplan` kept unchanged, spent only once, and
pruned once long unchanged; a plan creating the log archive bound to
`archive.tfplan` too, damaged once it changes or vanishes, one finding the
archive present bound to `factory.tfplan` alone, and saving refused without
`archive.tfplan`),
`tests/infrastructure/aws-s3-lock-store.test.ts` (records and state revisions,
and the log archive's HeadBucket answers and readiness, stubbed and against
`tests/support/stub-s3.ts`),
`tests/infrastructure/terminal-prompt.test.ts` (Ctrl-C cancels an echoed
question), `tests/cli/presentation/workers.test.ts` (each worker outcome's
row and status across its later stages, an installed worker never ready while
enrollment or a later stage is pending or failed, a stopped worker's start
command with the instance and profile, the enrollment's login once and its
accounts numbered, delivered accounts grouped apart, the Registration row under
Dispatch naming each unregistered checkout as data, plain and in color, and none
when every checkout registered), `tests/cli/presentation/apply.test.ts` (the 2026-10-05 run
as [What apply prints](#what-apply-prints) shows it, plain and in color; the
Applying rows, Terraform's for a plan that only creates the log archive; the Result and Next block with nothing pending, one and several
workers to enroll, a delivered credential to replace with no login, and once for
several workers before their logins, mixed failed, skipped and not-attempted workers on both
streams in order, a failed worker's next action that a skipped one's shares
on standard error, enrolled workers with pending or failed dispatch and the
gate their enrollment covers said once, a repository gap, a deferred
maintenance said once, stopped workers, an empty factory and a record that
could not be finished; every failure, interrupt and run that applied nothing,
with an upgrade's pin notice before the Next block; a saved bootstrap plan's
Result and Next block, plain and in color, with the instance and profile, a
record that could not be finished, and its interrupts before and after the
lock naming `fffactory plan`), `tests/cli/apply-stages.test.ts`
(the exit code of each stage's outcomes, each line on its stream in the order
written, a failed worker's next action on standard error and the Next block
of a run with no failed worker on standard output, a checkout left unregistered
exiting 2 even without verification and never lowering a failure's 1),
`tests/cli/plan-apply.test.ts` (output, exit codes and every refusal
in process, the log archive's row created or present, an unready archive's
refusal, and a saved plan stale once the archive it creates exists, and an
interactive apply's once it appears while the plan is shown, naming no plan ID
and rerunning `fffactory apply`, the plan's every stage including a placed repository and requested
dispatch, the Dispatch row's registration with dispatch requested or not, a
registration that failed naming the unregistered checkout and a rerun, exiting
2 and leaving the operation partial, and one registered, already present or
not reported leaving the Result and exit 0 as they were,
`plan`'s Next block repeating a quoted instance and profile, a
refusal's Next block repeating them, and human output colored only on the
stream that is, the complete pipeline's Result and enrollment Next block, the
workers' rows and exit codes 0, 2 and 1, mixed outcomes written to both
streams in order with every next action once; an empty factory
planning its shared infrastructure alone with its `Workers` row `none declared`, and
applying it, then nothing, with exit 0; a first apply's record led by
`backend: applied`, and none for an apply that found the bucket; a saved
bootstrap plan applied with no terminal, its output, the next step with the
instance and profile quoted, exit 0 and its record's `plan_id`, then refused as
missing; one refused after factory.json changed or once the bucket exists, and
for another account before anything is planned or applied, with nothing
changed; its failed Terraform apply and an interrupt before the lock, once it
is taken, and once its record is written, printing the record; `plan`
with no bucket printing the bootstrap plan and its Next block, its exact
`apply --plan-id` command and `fffactory plan` with the instance and profile,
exit 0, and saving nothing when refused; the unattended first apply over fakes
with no terminal, `plan` saving B, `apply --plan-id B` creating the bucket,
`plan` saving F and `apply --plan-id F` applying the factory, each command's
account check first and the two records naming B (`backend` alone) then F, and
B applied after factory.json changed refused with nothing changed; a stopped worker
shown skipped in the plan, listed `stopped` by apply with exit 0, its resize
refused, and with the inventory unreadable skipped with exit 2 as before and a
resize refused; one apply creating, waiting for and installing a worker; the
wait's lines and a first boot timing out with exit 1 and its recovery;
instructions a worker sends never printed; what each interrupt left, including
a worker that may still be installing or a new worker being waited for; and,
over the real provisioner and the stand-in Terraform, a failed apply's and
plan's diagnostics kept in a private file whose path alone is printed, out of
the output and the record), `tests/cli/apply-interrupted.test.ts` (the spawned
`fffactory` over the stand-in Terraform and the S3 and STS stubs: SIGINT while
Terraform applies exits 130 with the notice and apply's report of the lock and
record it leaves, and leaves the lock and a `running` record; a rerun is
refused until `lock break`, then applies Terraform and, run from source, skips
the worker; and SIGINT while apply waits for a new worker's first boot, in
`tests/support/apply-first-boot-main.ts` over the in-memory factory, exits 130
only after naming the worker and the lock it keeps),
`tests/cli/interrupts.test.ts` (the exit after the command returns, never
before its tools stop, and at the grace's end at the latest; a command that
does not wait exiting once its tools stop, without waiting for it; each
signal's status; a second signal at once; sleeps woken),
`tests/cli/run.test.ts` (only apply, upgrade, doctor, status, worker and
teardown wait on an interrupt; `host`, `secret` and `lock` do not), `tests/cli/main.test.ts`
(doctor's interrupt notice, which offers no second interrupt; the spawned
`plan`'s header plain on an ordinary pipe, colored there only by `FORCE_COLOR`,
and plain again under `NO_COLOR`, `TERM=dumb` or `FORCE_COLOR=0`), and
`tests/assets/terraform/guardrails.test.ts` (the factory root's backend key is
`FACTORY_STATE_KEY`, and it outputs `host_keys`).

Upgrade: `tests/domain/release-compatibility.test.ts` (release precedence, the
pin assessment: an upgrade, nothing to upgrade, a downgrade, no pin, the base
generation refusal and a pin at the generation's release; the schema version
check before validation, schema version 1 migrated and any other earlier one
refused; the pin move never carrying a prerelease pin),
`tests/domain/instance-migration.test.ts` (schema version 1's rule: `hosts[].dispatch`
by the dispatch settings' rule at its schema-1 path, `foreman` and
`hosts[].dispatch.interval` refused, a repeated placement allowed;
`migrateToV2`'s every row, the refusal's hosts and words, every cron mapped to
its interval or none, the interval written in the cron's place, the timezone
and directory dropped, an unmappable
foreman's cron refused, named only when printable, a dropped host's never read, a repeated placement placed once, every other field copied by own
entries in its place, every host given one slot per lane where schema version
2's host has them, the migrated document valid and complete under schema
version 2; the backup's path), `tests/infrastructure/filesystem-instance-store.test.ts`
(`create` writing a new document, never replacing one, never following a link,
surfacing any other failure; `entryKind` naming a regular file and nothing there,
never following a link, a dangling one, a directory and a link to a file holding
the same text each `other`, and surfacing any other failure),
`tests/cli/presentation/plan.test.ts` (the pin move's preview naming both
releases and never echoing a prerelease pin; a migration's rows, with and
without a foreman, its `Interval` row naming the cron's interval or none and
only the fields dropped, absent with neither, its `Lanes` row naming every host
given lanes and absent without a host),
`tests/domain/plan.test.ts` (the guard's wording for an earlier and a later pin),
`tests/application/upgrade.test.ts` (the pin move shown with the plan for the
running release, written under the lock once approved and before Terraform
applies, the record's `pin` stage and `upgrade` operation; declined, a planning
refusal and a planning failure ending the `pin` stage the same way; no state
bucket refused with nothing bootstrapped, asked, locked or written; factory.json
changed after planning; a failed apply leaving the pin moved and a plain apply
converging; a failure writing the pin; a failure after the pin was written,
recorded as the infrastructure stage's; an interrupt after the pin was written,
its lock broken and apply finishing; a missing log archive created through the
same infrastructure stage after the pin, and one appearing during approval
refusing the plan stale, one found present disappearing during approval refusing
it stale and one found ready losing a setting during approval refusing it
unready, each with the pin not moved and nothing applied; every refusal
before AWS: nothing to upgrade, a downgrade, no pin, base and schema D11, a
document that is not JSON or not a valid schema-2 one; from
schema version 1: the migration shown beside the pin move in one review, the
plan made from the migrated document, the backup kept then the schema-2
document written under the lock, every host written with one slot per lane, a
repeated placement placed once, the foreman's `interval: "15min"` written from
`*/15 * * * *`, ambiguous dispatch, an unmappable cron and an invalid schema-1
document refused before AWS, a backup with
other text refused before the plan, as a dangling link, a directory or a link to
a file holding the same text are, one with the same text kept, neither
written once factory.json changed, a backup appearing during approval failing
the pin's write, as any of those three appearing does, never with a filesystem
error, and a rerun after a failed write keeping the backup and
finishing; a schema-2 document keeping no backup),
`tests/cli/upgrade.test.ts` (the output and question, the pin row before the
install, every stage apply runs in its Result: the control plane applied, Paseo
`install` called, dispatch reconciled and the end-to-end verification; a
deferred maintenance exiting 2 with dispatch `skipped`, Paseo `install` not
called and the pin moved; plan passing the guard once upgraded, declined, a
failed apply naming `fffactory apply`, a failure once the pin moved and how to finish, no state
bucket, factory.json changed, the log archive created while the plan was shown
naming no plan ID and rerunning `fffactory upgrade`, no terminal, a held lock
refusing it, each with
the pin notice before the Next block, nothing to upgrade and the other refusals
without reaching AWS; a schema-1 factory.json's migration rows, its `Lanes`
row among them, backup and schema-2 document carrying lanes, its ambiguous dispatch, unmappable cron and invalid document refused before
AWS, and a backup holding other text refused; usage),
`tests/cli/schema-version.test.ts` (`upgrade` alone reading a schema-1
document, by its own rule),
`tests/application/set-secret.test.ts` and `tests/cli/secret.test.ts` (the guard
on `secret set` before AWS), `tests/cli/lock.test.ts` (`lock break` whatever
the pin), `tests/cli/plan-apply.test.ts` (the guard on plan and apply) and
`tests/assets/bootstrap/base-generation.test.ts` (the bootstrap's digest per
base generation).

Introduced by v2 epic E2 ([phase 2](../roadmap/fffactory-v2-roadmap/phases/phase-2.md)), upgrade
included; stopped workers by
[#7](https://github.com/yaunder/fffactory/issues/7); the schema version 1 to 2
migration by [#182](https://github.com/yaunder/fffactory/issues/182); the
migration's lanes by [#188](https://github.com/yaunder/fffactory/issues/188).
