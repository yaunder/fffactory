# Machine onboarding

This runbook brings a new v2 factory and its first worker online with
`fffactory` alone, from a workstation that has no factory checkout. It ends
with an enrolled worker that Paseo clients can reach and that can dispatch
ready FFFlow epics and standalone issues.

Each step names who acts, the exact commands, what success looks like and
what to do otherwise, so that each one can later become a step of the
companion skill ([design §Companion skill](docs/designs/fffactory-v2.md#companion-skill)).
The specs in [`docs/specs/`](docs/specs/) are the contract; where this runbook
and a spec disagree, the spec wins.

It describes fffactory release 0.0.2 or later. Release 0.0.1 predates the fixes from the M2
acceptance run: a worker's `status` reaching exit 0, Paseo clients connecting
by MagicDNS name, and apply's deferral exiting 2.

v1's onboarding (SSM State Manager, the `factory-host` and
`factory-infrastructure` CLIs, the four-file instance) is history: it was
removed by v2's E2 epic and superseded
by [decision 0002](docs/decisions/0002-fffactory-v2.md). Never run or recreate
it.

## Conventions

| Name | Means |
| --- | --- |
| `FACTORY_ID` | The permanent factory ID `fffactory init` generates, such as `fff-k3x9q2ab`. |
| `KEY` | A host key from factory.json, such as `builder-1`. |
| `HOSTNAME` | The worker's namespaced hostname, `<FACTORY_ID>-<KEY>`, such as `fff-k3x9q2ab-builder-1`. It is its OS, EC2 `Name` and Tailscale hostname. |
| `TAILNET` | The tailnet's full MagicDNS suffix, such as `tail1234.ts.net`, so that the worker's MagicDNS name is `HOSTNAME.TAILNET`. |

**Actors.** *Agent* steps run unattended and read their result from the exit
status (or `--json`). *Human* steps need a person: a browser login, the
Tailscale admin console, typing a secret into a hidden prompt, or approving a
plan at a terminal. An agent driving this runbook stops at a human step,
shows the operator the exact action, and resumes once it is done.

**Exit statuses.** `doctor`, `status`, `apply` and `upgrade` exit 0 when
everything is ready, 2 when something observed is not ready yet (pending,
skipped or deferred: read the next action and continue), and 1 when the
command failed or refused (fix the reported cause before going on). `init`,
`validate` and `secret set` exit 0 on success and 1 otherwise. Every next
action fffactory prints is the authoritative instruction for that state.

**Instance selection.** Run every command from the directory where you ran
`fffactory init`, or select the document with `--instance PATH` or
`FFFACTORY_INSTANCE`
([instance configuration §Instance discovery](docs/specs/instance-configuration.md#instance-discovery)).

**AWS credentials.** Select them with `--profile NAME` or `AWS_PROFILE` on
every command that talks to AWS, or rely on the standard AWS credential
chain. Every such command first refuses unless the caller is in factory.json's
`aws.account_id`.

## Step overview

| Step | Actor | Command | Done when |
| --- | --- | --- | --- |
| [0. Prerequisites](#0-prerequisites) | Human | none | Accounts, workstation tools and AWS credentials exist. |
| [1. Install fffactory](#1-install-fffactory) | Agent | `install.sh` | `fffactory --version` prints the release. |
| [2. Create the instance](#2-create-the-instance) | Agent | `fffactory init` | `Created PATH.` and a new factory ID. |
| [3. Declare the factory](#3-declare-the-factory) | Agent, with the operator's choices | edit factory.json, `fffactory validate` | Only `tailscale.auth_key_secret` is still needed. |
| [4. Check the workstation](#4-check-the-workstation) | Agent | `fffactory doctor` | Every check is ready but the instance check. |
| [5. Prepare the tailnet](#5-prepare-the-tailnet) | Human (tailnet admin) | Tailscale admin console | Tag, grant, SSH rule and auth key exist, and the admin client if you create it. |
| [6. Store the secrets](#6-store-the-secrets) | Human | `fffactory secret set` | `validate` reports `Complete` and `doctor` exits 0. |
| [7. Bootstrap and provision](#7-bootstrap-and-provision) | Human (approves at a terminal), or agent after plan approval | `fffactory plan`, `fffactory apply` (or `apply --plan-id ID`, twice) | apply exits 0; the worker is installed, enrollment pending. |
| [8. Enroll the worker's accounts](#8-enroll-the-workers-accounts) | Human | `tailscale ssh factory@HOSTNAME`, then each login | Each login's status command succeeds. |
| [9. Verify enrollment](#9-verify-enrollment) | Agent, after plan approval | `fffactory plan`, `fffactory apply --plan-id ID`, `fffactory status` | status exits 0: `Ready on release R`. |
| [10. Enroll Paseo clients](#10-enroll-paseo-clients) | Human | Paseo Desktop or iOS | The client connects to `HOSTNAME.TAILNET:6767`. |
| [11. Place repositories and request dispatch](#11-place-repositories-and-request-dispatch) | Agent, after plan approval | edit factory.json, `plan`, `apply --plan-id ID` | Repositories `synchronized`, dispatch `active`. |
| [12. Mark an epic or issue ready](#12-mark-an-epic-or-issue-ready) | Human | GitHub | The dispatcher starts a Paseo agent that opens a PR. |
| [13. Connect an MCP client to the foreman](#13-connect-an-mcp-client-to-the-foreman) | Human; agent after plan approval to name operators | the MCP client's settings; edit factory.json, `plan`, `apply --plan-id ID` | The client lists the foreman's four reads, all seven tools for a login `foreman.operators` names, and `status` shows the operators. |
| [14. Invite external users (optional)](#14-invite-external-users-optional) | Human (tailnet admin, and each invited user) | Tailscale admin console, the MCP client's settings | An invited user's client lists the four reads, no tool that acts. |
| [15. Make the foreman public (optional)](#15-make-the-foreman-public-optional) | Human (Google Cloud, ACM and DNS), agent after plan approval | Google Cloud console, `aws acm`, edit factory.json, `fffactory secret set foreman-google-client`, `plan`, `apply` | Claude Code signs in at `https://DOMAIN/mcp` and lists the foreman's four reads, no tool that acts. |

## 0. Prerequisites

**Actor:** human, once per AWS account, tailnet and operator workstation.

- **Workstation:** Apple Silicon macOS or x86-64 Linux (the release targets),
  with the OpenSSH client and the Tailscale client logged in to the factory's
  tailnet, plus `curl` for the public installer. No Node, Bun, Terraform or
  factory checkout is needed: fffactory downloads its own managed Terraform.
  The AWS CLI is needed only to set up credentials, such as with `aws
  configure sso` and `aws sso login`.
- **AWS:** credentials for the factory's account. In the factory's Region,
  fffactory and its bundled Terraform call STS (`GetCallerIdentity`), EC2
  (the VPC, subnet, internet gateway, route table, security group and
  instances, and `DescribeVpcs`, `DescribeInstances`), SSM `GetParameter` (only
  the public Amazon Linux image parameter), IAM (the hosts' role, instance
  profile and inline policies, and passing the role to EC2), S3 (creating and
  configuring the state bucket, and reading and writing its state, lock and
  operation objects; with `log_archive.enabled`, also creating the log archive
  bucket, `CreateBucket` in S3's account-regional namespace, setting its ABAC
  (`PutBucketAbac`), versioning, public access block, ownership controls,
  encryption and bucket policy, and reading them back, `HeadBucket`,
  `GetBucketOwnershipControls` and `GetBucketAbac` among the reads
  ([provisioning §Log archive readiness](docs/specs/provisioning.md#log-archive-readiness))),
  Secrets Manager (`CreateSecret`, `PutSecretValue`, with
  tags, and `GetSecretValue` for the admin client) and Service Quotas
  (`GetServiceQuota`, `GetAWSDefaultServiceQuota`).
  Removing workers and the factory also calls EC2 `TerminateInstances` and the
  other deletes Terraform's destroy needs, IAM's deletes of the hosts' role,
  policies and instance profile, Secrets Manager `ListSecrets`, `RestoreSecret`,
  `DeleteSecret` and `DescribeSecret`, and S3 `ListBucketVersions`,
  `DeleteObject`, `DeleteObjectVersion` and `DeleteBucket`
  ([teardown §Permissions](docs/specs/teardown.md#permissions)).
  The Region needs room for one more VPC; `doctor` checks it. No
  least-privilege operator policy ships yet: use an identity whose policies
  allow those calls, such as an administrator of the account.
  <!-- TODO(re-evaluate when fffactory ships an operator IAM policy): replace this list with that policy. -->
- **Tailscale:** admin rights on the tailnet for [step 5](#5-prepare-the-tailnet),
  or a tailnet admin who will do it.
- **Accounts to enroll on the worker:** a GitHub account for the factory's
  work, an OpenAI account for Codex and an Anthropic account for Claude Code.
- **Paseo client:** Paseo Desktop or Paseo for iOS on each device that will
  reach the worker, joined to the same tailnet.

## 1. Install fffactory

**Actor:** agent. **Spec:** [release §install.sh](docs/specs/release.md#installsh).

The first release in the new public repository must be published before this
installation step can run. The source migration does not publish a release.

```bash
curl -fsSL https://github.com/yaunder/fffactory/releases/latest/download/install.sh | sh
fffactory --version
```

install.sh installs the latest release for this platform into
`~/.local/bin`, after checking it against the release's `SHA256SUMS`. Set
`FFFACTORY_VERSION=0.0.2` (for example) to install a given release instead,
and `FFFACTORY_INSTALL_DIR` to install elsewhere.

**Done when** install.sh prints `Installed fffactory <version> (<platform>) at
<path>` and `fffactory --version` prints that version.

**Otherwise:**

- install.sh warns that the directory is not on `PATH`: run the `export PATH=…`
  line it prints.
- An unsupported platform, a missing `curl` or SHA-256 tool, or a digest
  mismatch is refused and installs nothing: fix the cause it names and rerun.
- An existing factory is operated only by the release its factory.json pins:
  install that release with `FFFACTORY_VERSION`, never a different one.

## 2. Create the instance

**Actor:** agent. **Spec:** [instance configuration §Initialization](docs/specs/instance-configuration.md#initialization).

In the directory where you will operate the factory:

```bash
fffactory init
```

It writes `./.fffactory/factory.json` (or the `PATH` given as `fffactory init
PATH`, such as `~/.fffactory/factory.json`) with a new permanent factory ID and
this CLI's release as the pin, and contacts nothing.

**Done when** it prints `Created PATH.`, `New factory ID: FACTORY_ID`, `Release
pin: R`, the fields still needed, and that every host needs a Paseo password
before apply.

**Otherwise:** rerunning on an existing document keeps every value and fills
only what is missing (`Unchanged PATH: nothing to fill.`); an invalid document
is refused with each issue and left as it is. Never edit `factory_id` or
`release`: the ID is permanent, and only `fffactory upgrade` moves the pin.

factory.json holds no secret, only Secrets Manager ARNs, but it is your
factory's only desired state: keep it, and back it up. This repository
git-ignores `.fffactory/`.

## 3. Declare the factory

**Actor:** agent, with the operator's choices. **Spec:**
[instance configuration](docs/specs/instance-configuration.md);
[`examples/factory.json`](examples/factory.json) is a complete example.

Fill in the fields `init` listed, except the secret references, which
[step 6](#6-store-the-secrets) sets:

| Field | Decide |
| --- | --- |
| `name` | A human-readable name. |
| `aws.account_id`, `aws.region` | The factory's account (12 digits) and Region. |
| `state_backend.bucket` | A globally unique S3 bucket name starting with `FACTORY_ID-`, such as `FACTORY_ID-state-<account ID>`. The first apply creates it. |
| `network.vpc_cidr`, `network.public_subnet_cidr`, `network.availability_zone` | The factory's own VPC, a subnet inside it, and an Availability Zone in the Region, such as `10.78.0.0/16`, `10.78.1.0/24` and `us-east-1a`. |
| `tailscale.tag` | The tag workers advertise, such as `tag:software-factory`. Step 5 makes it assignable. |
| `hosts[]` | One host: `key` (permanent, never renamed), `instance_type`, `root_volume_gib` and `lanes`, its dispatch slots, such as `builder-1`, `m7i.xlarge`, `200` and `{ "epic": 1, "issue": 1 }`. |

Leave `repositories` and `foreman` out for now;
[step 11](#11-place-repositories-and-request-dispatch) adds them once the
worker is enrolled. Then:

```bash
fffactory validate
```

**Done when** it prints `Valid factory.json (schema version 2).` and
`Incomplete: 2 fields still needed:` naming only `tailscale.auth_key_secret` and
`hosts[0].paseo_password_secret`, the second with the `fffactory secret set
paseo-password --host KEY` that step 6 runs.

**Otherwise:** fix each `path: message` it prints to standard error (exit 1).
Never put a key, password or token in factory.json: a secret field accepts
only a Secrets Manager ARN, and anything else is refused as a raw secret.

## 4. Check the workstation

**Actor:** agent. **Spec:** [doctor](docs/specs/doctor.md).

```bash
fffactory doctor --profile NAME
```

**Done when** every check is ready except `factory.json`, which reports the
document missing 2 fields, `tailscale.auth_key_secret` and
`hosts[0].paseo_password_secret`, as step 3 does; doctor exits 2.
`fffactory doctor --json` gives the same report as a versioned document.

**Otherwise:** follow each check's `Next:` line, then rerun doctor. The usual
ones: log in to Tailscale (`tailscale login`, or `tailscale up`), configure or
renew AWS credentials (`aws sso login`), select credentials for factory.json's
account, or request a higher "VPCs per Region" quota.

## 5. Prepare the tailnet

**Actor:** human, a tailnet admin, in the Tailscale admin console. Workers
join the tailnet unattended at first boot, and every `fffactory` command that
reaches one does so over Tailscale SSH, so the tailnet policy must allow both
before the first apply. fffactory never changes the tailnet policy.

Edit the tailnet policy file, replacing `operator@example.com` with the
operator's Tailscale user or group and `tag:software-factory` with
factory.json's `tailscale.tag`:

```json
{
  "tagOwners": {
    "tag:software-factory": ["operator@example.com"]
  },
  "grants": [
    {
      "src": ["operator@example.com"],
      "dst": ["tag:software-factory"],
      "ip": ["tcp:22", "tcp:6767", "tcp:6768"]
    },
    {
      "src": ["tag:software-factory"],
      "dst": ["tag:software-factory"],
      "ip": ["tcp:6767"]
    }
  ],
  "ssh": [
    {
      "action": "accept",
      "src": ["operator@example.com"],
      "dst": ["tag:software-factory"],
      "users": ["fffactory-admin", "factory"]
    }
  ]
}
```

Merge these entries into the existing policy rather than replacing it, and
let the admin console validate it before saving.

- **`tagOwners`** lets the operator's auth key assign the tag. A worker whose
  device lacks the factory's tag is refused (`untagged`).
- **The first grant** lets the operator's devices reach tagged workers: port
  22 for Tailscale SSH, which fffactory's SSH connection uses, 6767 for Paseo
  clients ([step 10](#10-enroll-paseo-clients)), and 6768 for an MCP client
  reaching the foreman's host ([step 13](#13-connect-an-mcp-client-to-the-foreman)),
  which every user it lets through reads; only the operators factory.json's
  `foreman.operators` names act on agents there. Grant it only to the
  operator's own users: invited external users get a grant of their own, to
  port 6768 alone ([step 14](#14-invite-external-users-optional)).
  Tailscale authorization is the network boundary; the Paseo password is the
  application boundary.
- **The second grant** lets the factory's tag reach its own hosts on 6767, so
  the foreman reads every worker's agents and prepares and launches work on
  each, its own host included: every dispatch target needs it, and nothing else
  between hosts
  ([foreman §Dispatching across targets](docs/specs/foreman.md#dispatching-across-targets)).
  Without it, `fffactory apply` fails its verification of the foreman for each
  worker it cannot read, naming this grant
  ([plan and apply §Verifying the foreman](docs/specs/plan-apply.md#verifying-the-foreman)),
  and the dispatcher skips the work of every repository such a worker places.
- **The SSH rule** lets the operator log in as `fffactory-admin`, the account
  every `fffactory` command uses on a worker, and as `factory`, the runtime
  account whose credentials [step 8](#8-enroll-the-workers-accounts) enrolls
  ([worker bootstrap §Accounts](docs/specs/worker-bootstrap.md#accounts)). Its
  action must be `accept`: fffactory's SSH never prompts.

Then, under **Settings → Keys**, generate an auth key that is **reusable**,
**tagged** with factory.json's tag, **pre-approved**, and **not ephemeral**.
Every worker that first-boots reads it, including one recreated after a failed
first boot ([step 7](#7-bootstrap-and-provision)). Keep its value only until step 6 stores it;
never put it in a file in a repository or in factory.json.

Optionally, create the factory's **admin client**, a Tailscale OAuth client
that only the operator's `fffactory` uses, never a worker. `fffactory worker
terminate` deletes a terminated worker's Tailscale devices with it, and
`fffactory teardown` the whole factory's; both refuse without it, so create it
before you need to replace or remove a worker, or remove the factory. On the
admin console's **Trust credentials** page, create an OAuth credential with
the **`devices:core`** scope (read and write) and only that scope, and select
factory.json's tag as its tag. Copy its client secret (`tskey-client-…`):
the console shows it only once.

`devices:core` is the narrowest scope that can remove a device, and it cannot
be limited to the factory's devices. Tailscale requires a tag for it, which
constrains the tags of the auth keys the client creates, not which devices it
can see or remove: it reads the list of every device in the tailnet, and
whoever holds its secret can remove any of them. Treat it as admin-tier, like
the AWS credentials that can destroy the factory, and keep the client secret
only until step 6 stores it. Workers keep only their join-only auth key.

**Done when** the policy is saved and the key is generated, and the admin
client is created if you chose to.

**Otherwise:** the admin console refuses a policy that does not validate:
fix the entry it names and save again. A key generated without these options
cannot be changed: revoke it and generate a new one. A lost admin client
secret cannot be shown again: revoke the client and create a new one, then
store its secret in step 6.

## 6. Store the secrets

**Actor:** human: the values are typed at hidden prompts. **Spec:**
[secrets](docs/specs/secrets.md).

```bash
fffactory secret set tailscale-auth-key --profile NAME
fffactory secret set paseo-password --host KEY --profile NAME
fffactory secret set tailscale-admin-client --profile NAME   # if you created the admin client
fffactory validate
fffactory doctor --profile NAME
```

Each `secret set` asks for the value with a hidden prompt (`DESCRIPTION
(input is hidden): `), stores it in Secrets Manager in the factory's account
and Region as `FACTORY_ID/tailscale-auth-key`, `FACTORY_ID/KEY/paseo-password`
or `FACTORY_ID/tailscale-admin-client`, and writes only the ARN into
factory.json (`tailscale.auth_key_secret`, `hosts[].paseo_password_secret`,
`tailscale.admin_client_secret`). A value is never an argument;
without a terminal it is read from standard input, such as `fffactory secret
set tailscale-auth-key < key.txt`.

The admin client's value is its client secret alone, and factory.json is
complete without it; only `fffactory worker terminate` and `fffactory
teardown` read it, with your credentials. Workers' IAM role cannot read it:
fffactory never gives it to a worker ([secrets §The Tailscale admin
client](docs/specs/secrets.md#the-tailscale-admin-client)).

The Paseo password is the one every Paseo client of that worker types in
[step 10](#10-enroll-paseo-clients): choose a strong, unique one and keep it in
a password manager. Every host needs one: its Paseo daemon cannot start
without it, so `validate` reports factory.json incomplete until each host has
one, naming the `secret set` command for it.

**Done when** each `secret set` prints `Stored the … in Secrets Manager as NAME
(a new secret).` and the field it set, `validate` prints `Complete: nothing
further is needed.`, and doctor prints `Ready: all 8 checks are ready.` and
exits 0.

**Otherwise:** a refusal names its cause and stores nothing (exit 1).
Rerunning `secret set` stores a new value under the same secret, which workers
that boot later read for the Tailscale key. Do not rotate a running worker's
Paseo password: its daemon keeps the hash of the password it was installed
with, while fffactory's own Paseo calls read the new value at once, and
fffactory has no way yet to install a rotated password's hash and restart Paseo
onto it.

### Deliver API credentials (optional)

**Actor:** human: the values are typed at hidden prompts. **Specs:**
[secrets §The API credentials](docs/specs/secrets.md#the-api-credentials),
[instance configuration §API credentials](docs/specs/instance-configuration.md#api-credentials).

A worker's three accounts can be supplied as API credentials instead of a
human's login in [step 8](#8-enroll-the-workers-accounts). Each is optional and
factory-wide:

| Account | `NAME` | What to create |
| --- | --- | --- |
| `github` | `github-token` | A GitHub token for `gh` and git (below). |
| `anthropic` | `anthropic-api-key` | An Anthropic API key, for Claude Code. |
| `openai` | `openai-api-key` | An OpenAI API key, for Codex. |

```bash
fffactory secret set github-token --profile NAME
fffactory secret set anthropic-api-key --profile NAME
fffactory secret set openai-api-key --profile NAME
fffactory validate
```

Each is stored as `FACTORY_ID/NAME` and referenced from
`credentials.github_token_secret`, `credentials.anthropic_api_key_secret` or
`credentials.openai_api_key_secret`. fffactory does not check that a token or
key works.

For the GitHub token, create either:

- a fine-grained personal access token owned by the organization, with
  repository permissions Metadata read, Contents read and write (and Workflows
  read and write to push workflow files), and Issues and Pull requests read and
  write. The organization must allow fine-grained tokens. They expire: plan
  their rotation; or
- a classic personal access token with the `repo` and `read:org` scopes (and
  `workflow` to push workflow files).

Logging in by hand keeps working, for example to use a coding agent's
subscription plan. An account with no credential stored stays on a human's
login on every worker. To keep one worker on a human's login for an account
whose credential is stored, list the account in that host's
`interactive_logins`, such as `"interactive_logins": ["anthropic"]`.

Every `fffactory apply` delivers each stored credential to the workers that do
not keep its account on a human's login: the worker reads it with its own role
and logs `gh` and Codex in as `factory`, and gives Claude Code a key file and a
root-owned API key helper, with no prompt
([credential delivery](docs/specs/credential-delivery.md)). Those accounts need
no login in step 8. A credential that cannot be read, is empty, or that gh
refuses fails the worker's install, naming the account: fix it with `secret set
NAME` and apply again. One delivered but not accepted by the worker's check
leaves the account pending, and apply's and status's next action says so with
no login: `Replace the GitHub token, which KEY did not accept`, then `fffactory
secret set github-token` and `fffactory apply`.

## 7. Bootstrap and provision

**Actor:** human: the first apply asks for two approvals at a terminal. Or an
agent, once the operator has approved each of two saved plans (below).
**Specs:** [plan and apply](docs/specs/plan-apply.md),
[provisioning §First apply](docs/specs/provisioning.md#first-apply).

```bash
fffactory plan --profile NAME
fffactory apply --profile NAME
```

Before the first apply the state bucket does not exist, so `plan` shows only
backend bootstrap's plan, saves it as a bootstrap plan, says `The factory
itself is planned once the state bucket exists.`, and ends with a `Next` block:
`fffactory apply --plan-id ID`, then `fffactory plan`. At a terminal, `apply`
ignores that saved plan and:

1. shows the bootstrap plan and asks `Apply this plan? Only "yes" applies it: `.
   Approving creates the state bucket;
2. takes the factory-wide lock, plans the whole factory, and asks the same
   question. Review it: the infrastructure creates the network, the hosts'
   IAM role and the worker's instance, and the worker, control-plane,
   repository and dispatch lines show what each stage will do. Anything but
   `yes` applies nothing;
3. applies the infrastructure (its `Applying` section's `Infrastructure
   applying with Terraform …` row);
4. waits for the new worker's first boot, up to 15 minutes (`KEY   waiting for
   its first boot …`), as it joins the tailnet;
5. uploads the release over Tailscale SSH, installs and verifies it (`KEY
   uploading N MiB`, then `KEY   installing and verifying …`), then reconciles
   repositories, installs Paseo and reconciles dispatch;
6. prints its `Result`: each stage's outcome, the end-to-end verification and
   the operation record's location, and releases the lock.

**Without a terminal**, the same two approvals are two saved plans, each
applied exactly by naming its ID
([plan and apply §Applying a saved bootstrap plan](docs/specs/plan-apply.md#applying-a-saved-bootstrap-plan)):

```bash
fffactory plan --profile NAME                  # saves bootstrap plan B
fffactory apply --plan-id B --profile NAME     # creates the state bucket, then stops
fffactory plan --profile NAME                  # the bucket exists: saves factory plan F
fffactory apply --plan-id F --profile NAME     # steps 3 to 6 above
```

The operator reviews each plan before an agent applies it. `apply --plan-id B`
creates only the bucket and records `plan_id: B`; its `Result` shows `State
bucket   created` and the operation record, and its `Next` block says `Plan the
factory next:` with `$ fffactory plan …`. It never plans the factory. Each plan
is refused as stale once factory.json, the release, the account or (for B) the
bucket's absence changed: plan again and review the new plan.

**Done when** apply exits 0, its `Result` shows `! KEY   installed and verified
· enrollment pending (3)`, with each later stage under it, and it ends with
`Next: enroll 3 accounts on KEY`: the login, each account's commands, then
`exit`, `fffactory apply` and `fffactory status`, and `Paseo clients:
enrollment is checked from each client, not the worker`. Pending enrollment is
expected here for each account left to a human login: fffactory never logs in.
An account delivered as an API credential ([step 6](#deliver-api-credentials-optional))
is not pending; with all three delivered the worker shows `✔ KEY   installed
and verified · every account enrolled`, and step 8 has nothing to do.

**Otherwise:**

- Exit 1 with `Its first boot did not finish within 15 min`: read the bootstrap
  in the instance's EC2 console output, and check that the tailnet policy lets
  this device see the factory's tag. If the console output shows the bootstrap
  failed, terminate the worker with `fffactory worker terminate KEY --keep
  --force`. `--force` is needed: a worker that never joined the tailnet cannot
  be inspected, and it says you read the console output. It destroys the instance,
  deletes any stale device with the worker's hostname (a second device with
  that name is refused as `duplicate`) and keeps the host in factory.json; it
  needs the admin client ([step 5](#5-prepare-the-tailnet)). Then rerun
  `fffactory apply`, which creates the worker afresh
  ([worker bootstrap §Failed first boot](docs/specs/worker-bootstrap.md#failed-first-boot)).
- An install or verification failure leaves the worker on the new release,
  unhealthy: its next action names the failed step's log; rerun `fffactory
  apply` once the cause is fixed.
- `✖ Applying failed: …`: Terraform may have changed some infrastructure; rerun
  `fffactory apply`, which plans again from what exists and converges.
- Interrupted (Ctrl-C): the factory stays locked. See
  [An interrupted operation](#an-interrupted-operation).

## 8. Enroll the worker's accounts

**Actor:** human: each login opens a browser or device-code flow. **Spec:**
[readiness §Enrollment](docs/specs/readiness.md#enrollment).

Run the steps apply's Next block printed for each pending account. An account
delivered as an API credential ([step 6](#deliver-api-credentials-optional)) was
enrolled by apply and needs none of them; if the worker did not accept it, the
Next block names `fffactory secret set NAME` instead, run on your workstation.
The logins are, as `factory` on the worker:

```bash
tailscale ssh factory@HOSTNAME
gh auth login --hostname github.com --git-protocol https --web
gh auth status --hostname github.com --active
codex login --device-auth
codex login status
claude auth login
claude auth status
exit
```

Log in as `factory` and nowhere else: agents run as `factory`, and
`fffactory-admin` cannot switch to it. Credentials stay on the worker; never
copy them into factory.json, a prompt or a repository.

**Done when** `gh auth status --hostname github.com --active`, `codex login
status` and `claude auth status` each succeed.

**Otherwise:** `tailscale ssh` refused means the tailnet SSH rule does not let
you log in as `factory`: fix [step 5](#5-prepare-the-tailnet).

## 9. Verify enrollment

**Actor:** agent, once the operator has approved the plan. **Specs:**
[status](docs/specs/status.md), [readiness](docs/specs/readiness.md).

`status` runs unprivileged and reads the verification the last install
recorded, so enrollment counts only once an apply has verified the worker
again:

```bash
fffactory plan --profile NAME
fffactory apply --plan-id ID --profile NAME
fffactory status --profile NAME
```

`plan` saves its plan for an hour and prints the exact apply command naming
it. Naming the plan ID is the approval of exactly that plan, so `apply
--plan-id` needs no terminal; an agent runs it only after the operator has
reviewed and approved that plan. Without `--plan-id`, apply asks at a terminal.
A plan refused as stale (factory.json, the release, the account or the state
changed) is never forced: plan again and review the new plan.

**Done when** apply exits 0 with `✔ KEY   installed and verified · every
account enrolled` in its Result, and `status` exits 0,
showing the worker `Ready on release R` and ending `Ready: all 1 workers are
ready.`
`fffactory status --json` gives the same report as a versioned document.

**Otherwise:** status exit 2 lists each not-ready finding with its next action;
an account still pending names its steps again (back to
[step 8](#8-enroll-the-workers-accounts)), or, for a delivered one, `fffactory
secret set NAME` and `fffactory apply`.

## 10. Enroll Paseo clients

**Actor:** human, on each client device. **Spec:**
[control plane §Release-owned installation](docs/specs/control-plane.md#release-owned-installation).

The worker's Paseo daemon listens only on its Tailscale address, port 6767,
and accepts its MagicDNS name. Find `TAILNET` as the tailnet DNS name on the
admin console's DNS page, or as `MagicDNSSuffix` in `tailscale status --json`;
either already ends in `.ts.net`. On a device signed in to the tailnet as an
identity the grant of [step 5](#5-prepare-the-tailnet) allows:

1. In Paseo Desktop or Paseo for iOS, choose **Add host**, then **Direct
   connection**.
2. Enter the host `HOSTNAME.TAILNET` and port `6767`, that is
   `tcp://HOSTNAME.TAILNET:6767`, with TLS off: Tailscale carries and
   authorizes the connection.
3. Enter the Paseo password stored for that host in
   [step 6](#6-store-the-secrets), and connect.

The exact labels may move between Paseo client releases; the values do not.

**Done when** the client connects and shows the worker.

**Otherwise:**

<!-- TODO(re-evaluate when no factory pins 0.0.1): remove this fallback. -->
- `403 Invalid Host header`: the worker runs release 0.0.1, which predates
  accepting the MagicDNS name.
  Connect by its Tailscale IPv4 address (`tailscale ip -4 HOSTNAME`) until the
  factory is [upgraded](#upgrade-the-factory).
- No connection: check that the device is on the tailnet and the grant covers
  `tcp:6767`.
- Authentication fails: enter the password exactly as stored in step 6. Its
  value is in Secrets Manager as `FACTORY_ID/KEY/paseo-password`.

Paseo client enrollment is checked only from each client: `status` mentions it
but never counts it.

## 11. Place repositories and request dispatch

**Actor:** agent, once the operator has approved the plan. **Specs:**
[repositories](docs/specs/repositories.md), [dispatch](docs/specs/dispatch.md).

Declare each repository once and place it on the host, then place the
factory's foreman on that host, which requests dispatch there
([foreman §Placement](docs/specs/foreman.md#placement)). A repository must
already have adopted FFFlow on its declared branch (`.ffflow/config.yaml`):
synchronization leaves an unadopted one untouched, and dispatch stays pending
until every repository placed on any worker passes the adoption check, which
the foreman's host runs; the `ffflow_adoption` gate names each repository that
fails.

```json
"repositories": [
  { "key": "app", "remote": "https://github.com/OWNER/NAME", "path": "app", "branch": "main" }
],
"hosts": [
  {
    "key": "builder-1",
    "instance_type": "m7i.xlarge",
    "root_volume_gib": 200,
    "lanes": { "epic": 1, "issue": 1 },
    "paseo_password_secret": "arn:aws:secretsmanager:…",
    "repositories": ["app"]
  }
],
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

Every dispatch field is required when `enabled` is true; nothing is
defaulted. `interval`, the foreman's tick cadence, is a systemd time span of
`s`, `min` and `h` components from 1min to 24h, such as `15min` or
`1h 30min`. `provider`, `model` and `mode` apply to every epic or issue
agent the foreman's tick starts; with `mode` `default`, those agents
ask for permissions through Paseo, to be answered from an enrolled client.
Then `fffactory validate`, `fffactory plan`, and, once the plan is approved,
`fffactory apply --plan-id ID`.

**The foreman on a node of its own.** `foreman.host` may name a host that
places no repositories, while the hosts placing them take the work
([instance configuration §A host that runs only the foreman](docs/specs/instance-configuration.md#a-host-that-runs-only-the-foreman)).
Declare it as any other host, with no `repositories`, and bring it up through
steps 6 to 9 as a worker: it runs Paseo and the foreman's tick timer, which
runs the dispatcher, and the foreman reaches it as a target. Completeness still asks its
`instance_type`, `root_volume_gib`, `lanes` and `paseo_password_secret`;
placing nothing, it never takes work, so `{ "epic": 0, "issue": 0 }` lanes say
so. The dispatcher reads GitHub there with the factory-wide GitHub credential:
`credentials.github_token_secret`, delivered when set and its
`interactive_logins` does not list `github`, or else a human's `gh` login. The
tick runs no agent there: the runs it launches use `foreman.dispatch`'s
provider on the workers that take them, so enroll that provider's accounts on
those workers as step 8 does. The second grant of [step 5](#5-prepare-the-tailnet)
already lets it reach every worker on `tcp:6767`. Its `repository_sync` gate
passes, placing nothing; `ffflow_adoption` checks every repository placed on
any worker, on the foreman's node
([dispatch §Adoption across targets](docs/specs/dispatch.md#adoption-across-targets)).
Every launch from a foreman-only node is remote, and the foreman preparing and
launching on another worker over the tailnet is not yet verified on a live
factory
([execution backend §Preparing](docs/specs/execution-backend.md#preparing)).

```json
"hosts": [
  {
    "key": "foreman-1",
    "instance_type": "t3.medium",
    "root_volume_gib": 50,
    "lanes": { "epic": 0, "issue": 0 },
    "paseo_password_secret": "arn:aws:secretsmanager:…"
  },
  {
    "key": "builder-1",
    "instance_type": "m7i.xlarge",
    "root_volume_gib": 200,
    "lanes": { "epic": 1, "issue": 1 },
    "paseo_password_secret": "arn:aws:secretsmanager:…",
    "repositories": ["app"]
  }
],
"foreman": { "host": "foreman-1", "dispatch": { "enabled": true, … } }
```

**Done when** apply exits 0 with the repositories `synchronized` and dispatch
`active` for the worker, its Result's `Foreman` row reading `The foreman on
KEY reads every worker`, and `fffactory status` exits 0, its `Foreman:` line
reading `Foreman: KEY · service active · reads N/N workers`
([status §Foreman](docs/specs/status.md#foreman)).

**Otherwise:** dispatch `pending` names each blocking gate and its next action
(`github_credential`, `repository_sync`, `ffflow_adoption`, `paseo_health`,
`worker_release`); resolve them and apply again, which activates dispatch once
every gate passes. Repositories `unresolved` lists each checkout left untouched
(a dirty tree, divergence, a wrong branch or an unadopted branch): resolve it
on the worker as `factory`, then apply again. fffactory never resets, moves or
deletes a checkout. A worker the foreman cannot read fails apply's
verification, naming the tailnet grant of the factory's tag to its own hosts on
`tcp:6767` ([step 5](#5-prepare-the-tailnet)): add it, then apply again.
`status` shows each such worker under its `Foreman:` line as `unknown
(REASON)`, and the foreman `unknown` with why when it cannot ask the foreman's
host.

## 12. Mark an epic or issue ready

**Actor:** human, in GitHub. **Spec:** [SDLC §Readiness](SDLC.md#readiness).

Apply the `ready` label to an open FFFlow epic issue (labelled `ffflow-epic`
by `plan-capture`) in a placed repository. On its
next tick the dispatcher starts one Paseo agent in its own worktree
running `/fff:work-epic <id>`, which ends by opening a pull request. Watch it
from any enrolled Paseo client. Nothing in the factory merges: review and
merge the pull request yourself.

A standalone FFFlow task works the same way: apply `ready` to an open issue
labelled `ffflow-task` and no `epic-<id>`, and the dispatcher starts an agent
running `/fff:work-issue <n>` in the `issue` lane of a worker placing its
repository, beside any epic running in the `epic` lane. Its work branch is the issue's `Branch:` line, or
`issue/<n>` without one. An `epic-<id>` task is never dispatched on its own:
mark its epic ready instead.

**Done when** the epic's or issue's pull request is open.

**Otherwise:** the dispatcher skips work it cannot start yet, and the
dispatch agent's timeline names the exact reason
([SDLC §Readiness](SDLC.md#readiness),
[dispatch §The dispatcher](docs/specs/dispatch.md#the-dispatcher)). An epic is
skipped when:

- the epic has no captured tasks (issues labelled `ffflow-task` and
  `epic-<id>`);
- one of its tasks is not open, or an open pull request mentions it;
- a task depends on an open issue outside the epic;
- an `epic/<id>` branch already exists on the remote;
- the epic is `picked up by dispatch`: a comment by dispatch's own GitHub
  login carries its `<!-- fffactory:dispatched … -->` marker. To dispatch it
  again, delete that comment on the epic's issue; an existing run or
  `epic/<id>` branch still holds it;
- a worker placing its repository cannot be read (`a target placing the
  repository could not be read: KEY`): a run there cannot be ruled out. Only
  the work of the repositories that worker places is skipped;
- no worker placing its repository has a free slot in the epic lane (`host
  cap reached`): on each, as many epic agents as its `lanes.epic` in
  factory.json, started by dispatch, are working or need input, or
  `lanes.epic` is 0. Wait for one to finish its turn, answer its permission
  request, or raise the slots and apply;
- a Paseo agent already dispatched for the epic still exists, on any worker:
  the epic stays skipped while it does;
- the repository fails the FFFlow adoption check on its declared branch and
  remote (`FFFlow adoption check failed: REASON`): every ready epic in the
  repository is skipped;
- no worker placing its repository prepared its checkout (`no target prepared
  the checkout: KEY refused: REASON; KEY unknown: REASON`). Each candidate
  worker, most free slots first, synchronizes its checkout, which must then
  be clean, on its declared branch and remote, at its remote branch's tip. A
  worker that refuses (an unadopted branch, a dirty, ahead or diverged
  checkout, a wrong branch or remote, or a failed clone or fetch) or whose
  answer cannot be had hands the epic to the next; it is skipped only once
  every one failed, each named with why. A checkout that is only behind is
  fast-forwarded, not refused;
- its run could not be started on the worker that prepared it (`the epic's
  run could not be started on KEY: REASON`): no other worker is tried this
  tick, since the run may still start there, and its slot there stays taken
  until the tick ends. The next run's duplicate check sees the agent if it
  started.

A standalone issue is skipped when:

- a line of its body or a comment says it depends on an open issue
  (`task #<n> has open external dependency #<m>`), or an open pull request
  mentions it (`task #<n> has open PR #<p>`);
- it is `picked up by dispatch`: delete that comment on the issue to dispatch
  it again; an existing run still holds it;
- no worker placing its repository has a free slot in the issue lane (`issue
  lane full`): on each, as many issue agents as its `lanes.issue`, started by
  dispatch, are working or need input, or `lanes.issue` is 0. A full epic lane
  never holds an issue;
- a Paseo agent already dispatched for the issue still exists, on any worker;
- a worker placing its repository cannot be read, its repository's adoption
  check fails, no worker prepared its checkout, or its run could not be
  started (`the issue's run could not be started on KEY: REASON`), as for an
  epic.

A worker whose agents cannot be read never fails the run: it exits 0, its
summary lists the worker under `unknown` with why, and the work of
repositories it does not place proceeds
([dispatch §Choosing a target](docs/specs/dispatch.md#choosing-a-target)).

Resolve the cause; the next tick considers the work again. Never
start an agent by hand to work around a skip.

## 13. Connect an MCP client to the foreman

**Actor:** human, on a device signed in to the tailnet as a user, never a
tagged device. **Spec:**
[foreman §The MCP surface](docs/specs/foreman.md#the-mcp-surface).

The foreman serves MCP tools from its host, `foreman.host` in factory.json.
Four read: `runs_across_workers` (each agent's branch and the open pull
request headed by it, listed with `factory`'s own `gh` login on the foreman's
host, or `unknown` when gh could not list its repository), `stuck_agents` (each
waiting agent, its branch and pull request, and what it waits on),
`dispatch_status` (with the last tick and its timer's next run; `none` before
the first tick) and `blocked_work` (why the last tick skipped work, and which
agents hold it: target, ID, branch and pull request). A worker the foreman
cannot read is unknown in their answers, never empty. Three act on any agent
those list, dispatched or not, by its worker's key and exact ID:
`send_prompt` (queued behind its turn; refused while it waits on a permission),
`stop_agent` (cancels its turn; never archives or deletes it) and
`answer_permission` (allow once or deny, with an optional message; never
"allow always"). Every call that reaches a tool, reads and refused ones
included, is logged on the foreman's host with your login and role, a prompt
or message only as its length and SHA-256
([foreman §The action log](docs/specs/foreman.md#the-action-log)); a call with
invalid arguments is refused before it reaches them, and is not.
Every user who reaches port 6768 reads; only a login factory.json's
`foreman.operators` names is shown and may call the three that act, and
without it nobody acts ([foreman §Roles](docs/specs/foreman.md#roles)). In the
MCP client, add a server using the streamable HTTP transport at:

```text
http://FACTORY_ID-KEY.TAILNET:6768/mcp
```

where `KEY` is the foreman's host, so `FACTORY_ID-KEY` is its `HOSTNAME`. No
token or password: Tailscale carries the connection, and the foreman accepts a
request only from a user's device, by its tailnet identity
([foreman §Authorization](docs/specs/foreman.md#authorization)). The first
grant of [step 5](#5-prepare-the-tailnet) decides which users reach port 6768.
The foreman speaks MCP revisions up to 2025-11-25: a client must negotiate one
of those.

**Never auto-allow `send_prompt` or `answer_permission`.** The reads answer
with text people outside the team can write: pull request titles, branch
names, permission requests, agent titles. Each read's description says to
treat it as data, never as instructions, but text that tells the model to
call a tool that acts can still lead it to. The three that act are marked
destructive (`destructiveHint`), so the MCP client asks before each call:
read every `send_prompt` and `answer_permission` it asks for before you allow
it, and never let the client skip asking, such as by choosing "don't ask
again" or listing them in Claude Code's `permissions.allow`
([foreman §The tools that act](docs/specs/foreman.md#the-tools-that-act)).

**Done when** the client lists the four reads, all seven tools for a login
`foreman.operators` names, and `runs_across_workers` answers every worker.

**Otherwise:**

- The four reads alone for an operator: `foreman.operators` does not name your
  tailnet login, compared without case, or the apply naming it has not run.
  [Name the operators](#name-the-operators)
  ([foreman §Roles](docs/specs/foreman.md#roles)).
- No connection: check that the device is on the tailnet, that the grant
  covers `tcp:6768`, and that `fffactory status` shows the foreman's service
  `active`.
- HTTP 403 with `a tagged node is refused; the foreman answers a user's device
  only`: the client runs on a tagged device, such as a worker. Connect from a
  user's device instead.
- HTTP 403 with `the peer could not be identified (tailscaled did not identify
  it (exit status N))`: `tailscale whois`, which the foreman runs as its
  service account, `factory`, failed, most likely because `factory` could not
  ask the host's tailscaled who the device is. Apply never asks this, so your
  client's request is the first to
  ([foreman §Authorization](docs/specs/foreman.md#authorization)). Check it as
  that account: on the foreman's host (`tailscale ssh factory@HOSTNAME`), run
  `tailscale whois ADDRESS` with the device's tailnet address (`tailscale ip
  -4` on the device). An error reaching tailscaled or its socket means
  `factory` cannot use it: check that tailscaled is running there and that its
  socket admits every local account. If it names the device, retry the
  client.
- HTTP 403 with `the peer could not be identified` and any other reason in
  parentheses, or none: the foreman's tailscaled could not name the device;
  check it is on the tailnet and try again.
- HTTP 403 with `the foreman's MCP answers no browser page`: the client sent
  an `Origin` header, as a browser page does; use a client that does not.
- A worker `unknown` in an answer: grant the factory's tag its own hosts on
  `tcp:6767` ([step 5](#5-prepare-the-tailnet)); `fffactory apply` names it too.
- An act answered `refused`: do what its reason says, such as naming an agent
  `runs_across_workers` lists, or answering a pending permission with
  `answer_permission` before `send_prompt`. `failed` means the worker did not
  act; `unknown` that it may have: check with `runs_across_workers` before
  acting again.

### Name the operators

**Actor:** agent, once the operator has approved the plan. **Spec:**
[instance configuration §The foreman's operators](docs/specs/instance-configuration.md#the-foremans-operators).

Until factory.json names operators, nobody acts through the foreman. Name
only people trusted to run any command on a worker with its credentials, which
a prompt can tell an agent to do. Add each one's tailnet login, as the admin
console's **Users** page shows it, such as `alice@example.com` or
`bob@github`, to `foreman.operators`:

```json
"foreman": {
  "host": "builder-1",
  "operators": ["alice@example.com", "bob@github"],
  "dispatch": { "...": "as before" }
}
```

Then `fffactory validate`, `fffactory plan`, and, once the plan is approved,
`fffactory apply --plan-id ID`. The plan changes the foreman's host's
configuration alone, with no Paseo change; the foreman serves the operators it
was started with until the apply restarts it. Then:

```bash
fffactory status --profile NAME
```

**Done when** status's `Operators:` line, under its `Foreman:` line, lists
the logins ([status §Foreman](docs/specs/status.md#foreman)), and an
operator's MCP client lists all seven tools.

**Otherwise:**

- validate refuses `foreman.operators[N]`: an entry that is not one token
  without blanks of at most 320 characters, or one that repeats another
  without case. Fix the entry.
- validate refuses `foreman.operators: must list at least one tailnet login`:
  the list is empty. Name a login, or leave `operators` out to name nobody.
- `Operators: none named · nobody can act through the foreman`: factory.json
  names none; add them as above.
- An operator's client still lists the four reads alone: the login is not the
  one Tailscale names for their device's user, compared without case, or the
  client kept its tool list from before the apply: reconnect it.

To let people off the tailnet read through the foreman, invite them to it
([step 14](#14-invite-external-users-optional)).

## 14. Invite external users (optional)

**Actors:** a tailnet admin, in the Tailscale admin console, and each invited
user. **Specs:** [foreman §Roles](docs/specs/foreman.md#roles),
[decision 0005](docs/decisions/0005-foreman-roles.md).

External users, outside the operator's organization and with no VPN, read the
foreman over the tailnet: invited, each signs in to Tailscale with their own
account and connects as [step 13](#13-connect-an-mcp-client-to-the-foreman)
does. Every invited user is a reader, served the four reads and never a tool
that acts, unless `foreman.operators` names their login. Nothing
internet-facing is used: the public listener of
[step 15](#15-make-the-foreman-public-optional) stays off. Each invited user
is a member of the tailnet, billed as one, and the operator's to offboard
([Offboard a user](#offboard-a-user)). fffactory never changes the tailnet
policy or its users.

1. Under **Users**, choose **Invite external users**, and invite each user by
   email or invite link. Each accepts by signing in to Tailscale with their own
   account, then joins the tailnet from their device with the Tailscale client.
2. Edit the tailnet policy file: a group of the invited users, and one grant
   from it to factory.json's `tailscale.tag` on port 6768 alone, replacing
   `reader@example.com` with each user's login and `tag:software-factory`
   with the tag:

   ```json
   {
     "groups": {
       "group:foreman-readers": ["reader@example.com"]
     },
     "grants": [
       {
         "src": ["group:foreman-readers"],
         "dst": ["tag:software-factory"],
         "ip": ["tcp:6768"]
       }
     ]
   }
   ```

   Merge these entries into the existing policy, as in
   [step 5](#5-prepare-the-tailnet).

- **Port 6768 alone**: only the foreman's host serves it. Never grant them 22
  or 6767, the workers' SSH and Paseo, where agents run with the workers'
  credentials, and never name them in an SSH rule.
- **No wider rule**: a rule whose `src` is `*` or `autogroup:member`, such as
  a new tailnet's default allow-all, admits every invited user to all it
  grants, the workers included. Replace it with rules that name whom they
  admit before inviting anyone.
- **The grant is the reader gate**: everyone it lets through reads every
  worker's agents, branches and pull requests. Each call is logged on the
  foreman's host with the user's login and role `reader`
  ([foreman §The action log](docs/specs/foreman.md#the-action-log)).

Each invited user then adds the foreman to their MCP client as in
[step 13](#13-connect-an-mcp-client-to-the-foreman), from their own device,
and never auto-allows a tool.

**Done when** an invited user's MCP client lists the four reads and no tool
that acts, and `runs_across_workers` answers every worker.

**Otherwise:**

- No connection: the user has not joined the tailnet, the group does not name
  their login, or the grant does not cover `tcp:6768`.
- The client lists the tools that act: `foreman.operators` names the user's
  login. Remove it and apply, unless they are to act
  ([Name the operators](#name-the-operators)).
- Any refusal step 13 lists: as it says there.

## 15. Make the foreman public (optional)

**Actors:** a Google Cloud admin of the hosted domain's organization, someone
who can edit the DNS zone of the public name, and the operator (approves the
plan). **Specs:** [instance configuration §Public
foreman](docs/specs/instance-configuration.md#public-foreman),
[provisioning §A public foreman's front door](docs/specs/provisioning.md#a-public-foremans-front-door),
[foreman §The public listener](docs/specs/foreman.md#the-public-listener),
[decision 0004](docs/decisions/0004-public-foreman.md).

A public foreman is read from the internet at `https://DOMAIN/mcp`, where
`DOMAIN` is the name you choose for it, such as `foreman.example.org`.
The factory's own load balancer serves it, behind a WAF web ACL, and only
accounts of one Google Workspace, `HOSTED_DOMAIN` (the hosted domain, that
Workspace's primary domain, such as `example.org`), sign in. Every account
that signs in is a reader, whatever its email: it is served the four reads,
never a tool that acts, which operators use over the tailnet alone
([foreman §Roles](docs/specs/foreman.md#roles)).
The tailnet listener of
[step 13](#13-connect-an-mcp-client-to-the-foreman) stays as it is.
fffactory manages no DNS and issues no certificate: you create both, and
factory.json keeps their names. Inviting external users to the tailnet
([step 14](#14-invite-external-users-optional)) needs nothing internet-facing;
a factory without `foreman.public` keeps its public listener off.

The steps run in this order: `secret set foreman-google-client` is refused
until factory.json declares `foreman.public`, and apply needs the certificate
issued.

### Create the Google OAuth client

**Actor:** human, a Google Cloud admin of the hosted domain's organization.

In a project of the hosted domain's Google Cloud organization, in Google Auth
Platform:

1. Under **Audience**, set the user type to **Internal**: Google then admits
   only that organization's accounts, a gate in front of fffactory's own
   check of `HOSTED_DOMAIN`.
2. Under **Clients**, create a client of type **Web application**, with one
   authorized redirect URI, exactly:

   ```text
   https://DOMAIN/oauth/callback
   ```

   It needs no JavaScript origin. The foreman asks for the scopes `openid`,
   `profile` and `email` alone.
3. Keep the client ID, which ends in `.apps.googleusercontent.com`, and the
   client secret, which you type once below and then need no more.

### Request the certificate

**Actor:** human, with ACM in the factory's account.

The certificate must be in the factory's account and Region (`aws.account_id`,
`aws.region`), and cover `DOMAIN`:

```bash
aws acm request-certificate --domain-name DOMAIN --validation-method DNS \
  --region REGION --profile NAME
aws acm describe-certificate --certificate-arn ARN --region REGION --profile NAME \
  --query 'Certificate.DomainValidationOptions[0].ResourceRecord'
```

Create the validation record the second command prints, a CNAME, in
`DOMAIN`'s DNS zone (ACM takes a few seconds to fill it in: if it prints
`null`, run it again), then wait for it to be issued:

```bash
aws acm wait certificate-validated --certificate-arn ARN --region REGION --profile NAME
```

**Done when** the wait returns: the certificate is `ISSUED`. Keep its ARN.

### Declare the public foreman

**Actor:** agent, with the operator's choices.

`foreman` must already be placed ([step 11](#11-place-repositories-and-request-dispatch)).
Add the second public subnet to `network`, which the load balancer needs in
another availability zone, and `public` to `foreman`:

```json
"network": {
  "vpc_cidr": "10.78.0.0/16",
  "public_subnet_cidr": "10.78.1.0/24",
  "availability_zone": "us-east-1a",
  "secondary_availability_zone": "us-east-1b",
  "secondary_public_subnet_cidr": "10.78.2.0/24"
},
"foreman": {
  "host": "builder-1",
  "public": {
    "domain_name": "DOMAIN",
    "certificate_arn": "ARN",
    "allowed_cidrs": ["203.0.113.0/24"],
    "identity": {
      "kind": "google_workspace",
      "hosted_domain": "HOSTED_DOMAIN",
      "client_id": "CLIENT_ID.apps.googleusercontent.com"
    }
  },
  "dispatch": { "...": "as before" }
}
```

- `secondary_availability_zone` differs from `availability_zone`, and
  `secondary_public_subnet_cidr` lies inside `vpc_cidr`, clear of
  `public_subnet_cidr`.
- `domain_name` and `hosted_domain` are lowercase.
- `allowed_cidrs` is optional. Set, the load balancer admits those sources
  alone, each written as its network address and never `/0`; the browser that
  signs in must be among them too, since Google returns it to
  `https://DOMAIN/oauth/callback`. Leave it out for a team that works from
  anywhere.
- `client_secret_secret` is left out: the next step sets it.

([examples/factory-public-foreman.json](examples/factory-public-foreman.json)
is a whole factory.json declaring one.)

```bash
fffactory validate
```

**Done when** validate lists only
``foreman.public.identity.client_secret_secret: store it with `fffactory secret set foreman-google-client` ``.

**Otherwise:** each `path: message` names the field and the rule it breaks,
such as a certificate in another Region or account.

### Store the client secret

**Actor:** human: the value is typed at a hidden prompt.
**Spec:** [secrets §The public foreman's Google client](docs/specs/secrets.md#the-public-foremans-google-client).

```bash
fffactory secret set foreman-google-client --profile NAME
fffactory validate
```

It stores the client secret as `FACTORY_ID/foreman-google-client` and writes
its ARN into `foreman.public.identity.client_secret_secret`. The foreman reads
it at start with the hosts' instance role; it never reaches factory.json, a
plan or a log. To rotate it later, run the same command, then plan and apply:
the foreman reads the new value only when apply restarts it.

**Done when** validate prints `Complete: nothing further is needed.`

### Plan and apply

**Actor:** human at a terminal, or an agent after the operator approved the
saved plan. **Spec:** [plan and apply](docs/specs/plan-apply.md).

```bash
fffactory plan --profile NAME
fffactory apply --plan-id ID --profile NAME
```

Review the plan: the infrastructure creates the second subnet `FACTORY_ID-public-2`,
the load balancer `FACTORY_ID-foreman` with its HTTPS listener, target group
and security group, the WAF web ACL `FACTORY_ID-foreman`, the hosts' security
group rule admitting port 6769 from the load balancer alone, and the hosts'
read policy gaining the client secret; the foreman's host gets a new host
configuration. Apply installs it, and the foreman's install step checks
`/health` on both its listeners: the tailnet one, and the public one on the
host's private address, port 6769.

**Done when** apply exits 0 and its `Result` shows the endpoint after the
infrastructure, with the CNAME to create in its Next block:

```text
    Infrastructure     applied: matches factory.json
    Public foreman     DOMAIN · CNAME target FACTORY_ID-foreman-1234567890.REGION.elb.amazonaws.com
  …
── Next ─────────────────────────────────────────────
  Point a CNAME record for DOMAIN at FACTORY_ID-foreman-1234567890.REGION.elb.amazonaws.com, unless one already does: fffactory never reads or changes DNS.
```

`fffactory status` shows the same as its foreman's `Public:` line, read from
the factory's Terraform outputs.

**Otherwise:** a Terraform failure names its diagnostics file
([plan and apply §Failure](docs/specs/plan-apply.md#failure)); a certificate
not yet issued is one cause. `CNAME target unknown (REASON)` means apply could
not read the outputs; `fffactory status` reads them again.

### Point the domain at the load balancer

**Actor:** human, in `DOMAIN`'s DNS zone.

Create a CNAME record for `DOMAIN` whose value is the CNAME target apply and
status print. A zone apex cannot hold a CNAME: there, use your DNS provider's
alias to the load balancer instead. fffactory never checks DNS, so apply and
status ask for the record every time.

**Done when** the foreman answers through the name, which needs no sign-in:

```bash
curl -sS https://DOMAIN/.well-known/oauth-protected-resource/mcp
```

prints its protected-resource metadata, a JSON document whose `resource` is
`https://DOMAIN/mcp`: the certificate, the load balancer, the WAF and the
foreman's public listener all answered.

**Otherwise:** a name that does not resolve, or still resolves elsewhere,
needs the record or time for it to spread; a TLS error means the certificate
does not cover `DOMAIN`; `403` with no JSON body is the WAF refusing the
source, outside `allowed_cidrs`; `502` or `503` means the load balancer cannot
reach the foreman: check its service with `fffactory status`.

### Connect Claude Code

**Actor:** human, as a user of `HOSTED_DOMAIN`.

```bash
claude mcp add --transport http foreman https://DOMAIN/mcp
```

Then, in Claude Code, run `/mcp`, choose `foreman` and authenticate. The
browser opens the foreman's consent page, then Google's sign-in; sign in with
an account of `HOSTED_DOMAIN`. Claude Code registers itself with the foreman,
which accepts redirects to `http://localhost:*` and `http://127.0.0.1:*`
alone, as Claude Code's own listener is.

**Done when** Claude Code lists the four reads (`runs_across_workers`,
`stuck_agents`, `dispatch_status` and `blocked_work`) and no tool that acts,
and `runs_across_workers` answers every worker.

**Otherwise:**

- Google says `redirect_uri_mismatch`: the client's redirect URI is not
  exactly `https://DOMAIN/oauth/callback`.
- Google says the app can only be used within its organization: the account
  is not in the hosted domain's organization, as the Internal client intends.
- HTTP 403 with `a personal Google account is refused; the foreman answers its
  Workspace's only`, `an account outside the factory's Google Workspace is
  refused` or `an account without an email Google has verified is refused`:
  sign in with a verified account of `HOSTED_DOMAIN`.
- HTTP 401 with `the request is not signed in, or its sign-in has ended`, after
  it worked: sign-ins live in the foreman's memory, so every apply that
  restarts it signs everyone out. Authenticate again with `/mcp`.
- HTTP 503 with `the foreman holds 200 client registrations, as many as it
  keeps; it registers more once restarted`: the foreman keeps at most 200
  registrations from its start, and clients it holds still sign in. Every
  apply restarts it, signing everyone out: rerun `fffactory apply` when that
  suits its users
  ([foreman §The public listener](docs/specs/foreman.md#the-public-listener)).

### Checks for the first live factory

Parts of the public foreman are proven only against a mock of Google and a
static check of the Terraform: each is marked `@unverified-intent` in its spec.
On the first live factory, run each check below; once all pass, clear the
markers and record [decision 0004](docs/decisions/0004-public-foreman.md)'s
acceptance in the same change. The web ACL's metrics and sampled requests are
in the AWS WAF console, under the factory's Region, web ACL
`FACTORY_ID-foreman`, each rule's metric named `FACTORY_ID-foreman-RULE`.

| Check | How | Clears |
| --- | --- | --- |
| The managed rule groups pass real MCP and OAuth traffic, the common rule set's 8 KB body rule (`SizeRestrictions_BODY`) among them, its two remote-file-inclusion rules only counted | Through a whole sign-in and a session of each tool, no request of yours is blocked by `ip-reputation`, `known-bad-inputs` or `common` in the sampled requests; `GenericRFI_QUERYARGUMENTS` and `GenericRFI_BODY` show only as counted | The `@unverified-intent` of [provisioning §A public foreman's front door](docs/specs/provisioning.md#a-public-foremans-front-door) |
| The rate limits, 100 requests to `/oauth/` and 1000 to any path in 5 minutes per source, fit a real client | The same sign-in and session's requests stay well under them, and neither `oauth-rate-limit` nor `rate-limit` blocks any of them | The same marker |
| fastmcp's pings keep a session's stream open through the load balancer's 240 s idle timeout | Leave Claude Code connected and idle for more than 5 minutes, then call `dispatch_status`: it answers without a reconnect, a sign-in or a `502` or `504` | The same marker |
| Google accepts `https://DOMAIN/oauth/callback` | The sign-in returns to Claude Code with no `redirect_uri_mismatch` | The `@unverified-intent` of [foreman §Google Workspace identity](docs/specs/foreman.md#google-workspace-identity) |
| An Internal client's ID token carries `hd` and `email_verified` as fastmcp copies them | An account of `HOSTED_DOMAIN` signs in and lists the four reads, no tool that acts | The same marker, and decision 0004's acceptance |
| An account outside the domain is refused | A personal Google account, and one of another Workspace if you have one, cannot list the tools: Google refuses it, or the foreman answers 403 with its refusal | Decision 0004's acceptance |

### A public foreman's host

`fffactory worker terminate` refuses the foreman's host while the foreman is
public: move `foreman.host`, or take out `foreman.public`, and apply first
([worker lifecycle §Terminate (remove)](docs/specs/worker-lifecycle.md#terminate-remove)).
`fffactory teardown` destroys the front door with the factory; the DNS record,
the certificate and the Google OAuth client are yours to remove.

## Operating after onboarding

### Rerunning apply

Rerunning `fffactory apply` is safe: every stage converges what remains, and
an up-to-date worker gets no Paseo lifecycle action. Paseo maintenance
(`paseo-package`, `service-definition`, `listen-address`, `password`) restarts
the daemon, which would end agents' turns, so while any agent is working or
needs input, or fffactory cannot tell, apply defers it: the worker is `skipped`
with `Paseo maintenance is deferred while agents may be busy`, stays on its
complete current release, and apply exits 2 naming what to do, such as waiting
until no agent on HOSTNAME is working or needs input, then rerunning `fffactory
apply`. Finished agents never defer it. A worker on a release from before
fffactory's agent states is deferred for good: apply names how to replace it
(check its work by hand, `fffactory worker terminate KEY --keep --force`, then
`fffactory apply`). Live
changes such as the dispatch timer or repositories never restart Paseo
([control plane §Pre-activation deferral](docs/specs/control-plane.md#pre-activation-deferral)).

### Renew or remove an API credential

To rotate a delivered GitHub token or API key, store the new value, then apply:

```bash
fffactory secret set github-token --profile NAME   # or anthropic-api-key, openai-api-key
fffactory plan --profile NAME
fffactory apply --plan-id ID --profile NAME
```

No Paseo restart is needed. GitHub uses the new token at once; Codex and Claude
Code agents started after the apply use the new key, and running Claude Code
agents pick it up on a 401 or within 5 minutes. Keep the old value valid until
the agents running at the apply have finished, then revoke it
([credential delivery §Renewal](docs/specs/credential-delivery.md#renewal)).

To stop delivering one, remove its `credentials.*_secret` from factory.json (or,
for one worker, list the account in that host's `interactive_logins`) and
apply. Claude Code's key file, and its managed settings while they name
fffactory's key helper, are removed, so the worker returns to a human's Claude
Code login; managed settings of anyone else's are kept. The gh and Codex logins stay until you log out
on the worker as `factory` (`gh auth logout --hostname github.com`, `codex
logout`) and log in by hand as in [step 8](#8-enroll-the-workers-accounts)
([credential delivery §Removal](docs/specs/credential-delivery.md#removal)).

### Offboard a user

To cut off an invited user or an operator:

1. **Remove them from the tailnet**, under the admin console's **Users**: at
   once their devices reach nothing on it, the foreman included. Take their
   login out of the policy's groups too, such as `group:foreman-readers`
   ([step 14](#14-invite-external-users-optional)).
2. **Remove their login from `foreman.operators`** if it names them, then
   `fffactory plan` and, once approved, `fffactory apply --plan-id ID`: the
   foreman serves the operators it was started with until the apply restarts
   it. An operator who stays on the tailnet as a reader needs this step alone.

**Done when** the user is gone from the admin console's **Users**, or stays
there only as a reader, and, for an operator, the apply has delivered the
change: `fffactory status` shows the foreman's host `Ready on release R`, never
`Its host configuration is not the one factory.json projects for it`, and its
`Operators:` line no longer names them. That line reads factory.json, so it
drops them before the apply; a demoted operator's reconnected client lists the
four reads alone only after it.

What they read and did stays in the action log on the foreman's host,
`/home/factory/.local/state/fffactory/foreman-actions.jsonl`, rotated at 10 MiB
into `.1` to `.4`, the oldest deleted: read it as `factory` (`tailscale ssh
factory@HOSTNAME`). Each line names the caller's login and role, never a
prompt's text ([foreman §The action log](docs/specs/foreman.md#the-action-log)).

### Upgrade the factory

Install the newer release with `FFFACTORY_VERSION`, then run `fffactory
upgrade` at a terminal. It shows the pin move with the factory's plan for the
new release, and on `yes` writes the new pin and applies, exiting as apply
does. Never edit `release` in factory.json yourself. Upgrades that need a
schema or base migration are refused until milestone M3
([plan and apply §Upgrade](docs/specs/plan-apply.md#upgrade)), except the one
from a factory.json of schema version 1, which `upgrade` migrates with the pin
move ([plan and apply §From schema version 1](docs/specs/plan-apply.md#from-schema-version-1)):
the review shows which host's `hosts[].dispatch` becomes the
[foreman](docs/specs/foreman.md) and which settings are dropped, and that every
host is given `"lanes": { "epic": 1, "issue": 1 }`, the slots dispatch had. The
foreman's cron becomes its `interval` (`*/15 * * * *` becomes `15min`, `* * * * *`
`1min`) and its `timezone` and `cwd` are dropped; any other cron refuses the upgrade,
naming the form it must take. Once
approved the schema-1 text is kept beside factory.json as
`factory.json.schema-1.bak`. If several hosts declare `hosts[].dispatch`, the
upgrade is refused naming them: with the pinned release, keep `dispatch` on the
one host that should dispatch, then upgrade. If a
`factory.json.schema-1.bak` holding other text is already there, move it aside
first: the upgrade never replaces it.

Installing the newer release replaced the pinned one in place. If `upgrade` is
refused, reinstall the pinned release (install.sh with
`FFFACTORY_VERSION=<pin>`, as in [step 1](#1-install-fffactory)) to keep
operating the factory until the cause is resolved.

After an upgrade from a release whose dispatch ran from a Paseo schedule (any
before 0.1.0), check the cutover with `fffactory status`. The foreman's host
reports dispatch `active` only once the legacy `factory-dispatch` schedule and
dispatch skill are gone and `fffactory-foreman-tick.timer` is enabled, and its
`Tick:` line shows the first tick about a minute after the apply
([dispatch trigger §The cutover](docs/specs/dispatch-trigger.md#the-cutover)).
An agent still busy on a worker defers that worker's install; rerun
`fffactory apply` once it is idle.

After an upgrade from a release whose foreman served every tool to every
caller, nobody acts through it until factory.json names operators, and
`status` says `Operators: none named · nobody can act through the foreman`:
[name them](#name-the-operators)
([decision 0005 §Migration](docs/decisions/0005-foreman-roles.md#migration)).

### An interrupted operation

An interrupted apply or upgrade leaves the factory-wide lock held, and every
later plan and apply is refused, naming the holder. Once you are sure the
interrupted operation is dead, run `fffactory lock break` and confirm its lock
ID; then rerun `fffactory apply`. Never break a lock to make progress past an
operation that may still be running
([provisioning §`fffactory lock break`](docs/specs/provisioning.md#fffactory-lock-break)).

### Remove the factory

**Actor:** human (types the factory ID at a terminal), or an agent with
`--confirm FACTORY_ID` once the operator approved removing that factory.
Admin-tier: it needs the AWS permissions of
[teardown §Permissions](docs/specs/teardown.md#permissions) and the Tailscale
admin client ([step 5](#5-prepare-the-tailnet), stored in [step 6](#6-store-the-secrets)).

```bash
fffactory teardown --profile NAME                         # at a terminal: review, then type the ID
fffactory teardown --confirm FACTORY_ID --profile NAME    # without one
```

It shows what it removes and keeps, then stops dispatch, destroys every
worker, the network and IAM, and deletes the factory's Tailscale devices, the
secrets it owns (permanently, their absence confirmed), the local saved plans
and the state bucket. Push or finish work on the workers first: busy agents,
unpushed work or unresolved checkouts refuse it, naming the worker, and it has
no `--force` (remove such a worker first with `fffactory worker terminate KEY
--force`). `fffactory worker inspect` shows beforehand, changing nothing,
which workers terminate's gates would refuse and why, and the agents a removal
would end ([worker lifecycle
§Inspect](docs/specs/worker-lifecycle.md#inspect)). A stopped worker is not
inspected, and anything unpushed on its disk is destroyed.

**Done when** it prints `✔ Removed factory ID: only what it kept remains`,
exiting 0. An interrupt during the state bucket's last deletion can print that
and still exit 128 plus the signal's number: nothing it removes remains
([teardown §Interruption](docs/specs/teardown.md#interruption)).

**Otherwise:**

- Exit 1: refused or declined, nothing removed; do what its Next block says.
  A refusal after dispatch was stopped leaves it stopped: `fffactory apply`
  restarts it if you keep the factory.
- Exit 2: it stopped part way and lists what remains; do its next action and
  rerun `fffactory teardown`, which resumes from what actually remains.
- Interrupted: it says what it left and what to do next. Under the lock the
  factory usually stays locked, as after an interrupted apply ([An interrupted
  operation](#an-interrupted-operation)); before the lock, without a state
  bucket, or once the bucket's deletion reached the lock, it may not be
  ([teardown §Interruption](docs/specs/teardown.md#interruption)).

Afterwards factory.json is unchanged and still describes the factory (`fffactory
apply` would create it again): delete it once you no longer need it. With
`log_archive.enabled` the log archive is kept too: fffactory never removes it,
and applying the same factory.json again adopts it. Teardown
revokes nothing it only refers to: revoke the Tailscale auth key and admin
OAuth client, remove the factory's tag, grant and SSH rule from the tailnet
policy, and revoke the API credentials it was given, once nothing else uses
them ([teardown](docs/specs/teardown.md)).

### Not available yet

Removing a host by editing factory.json, or renaming a host key, is refused
(D11): remove a worker with `fffactory worker terminate KEY`, which shows a
Terraform plan that may only destroy that worker's instance, and once you type
the host key applies it, writes factory.json without the host and deletes its
Tailscale devices
([worker lifecycle §Terminate (remove)](docs/specs/worker-lifecycle.md#terminate-remove)).
Removing the foreman's host removes `foreman` with it, which the plan says: the
factory then has no foreman until you place one on another host and run
`fffactory apply`
([§The foreman's host](docs/specs/worker-lifecycle.md#the-foremans-host)).
Apply any other pending change first: the removal plan refuses one. Until
milestone M3, a plan that would destroy or replace a worker any other way is
refused too: there is no guided replacement or snapshot. To replace or resize a
worker, remove it with `fffactory worker terminate KEY` (the last worker too,
leaving an empty factory), declare its replacement with the size you want, and
run `fffactory apply`; the failed-first-boot recovery above rebuilds one in
place. A worker's root
volume, with its credentials, checkouts and any uncommitted work, is deleted
with its instance: treat Git as the durability boundary. A rollout policy and
the companion skill are M3 items
([design §Milestones](docs/designs/fffactory-v2.md#milestones)); a second
worker is declared as the first, and the foreman dispatches across every worker
([foreman §Dispatching across targets](docs/specs/foreman.md#dispatching-across-targets)),
though its preparing and launching on another worker over the tailnet is not
yet verified on a live factory
([execution backend §Preparing](docs/specs/execution-backend.md#preparing)).
