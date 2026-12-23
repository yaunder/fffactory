# Instance configuration

A v2 factory instance is one user-owned, non-secret document,
`.fffactory/factory.json`. It is the only editable desired state; generated
Terraform files and host projections are never a second source. Design:
[fffactory-v2.md §Instance configuration](../designs/fffactory-v2.md#instance-configuration).

## Instance discovery

A command selects exactly one instance document, in this order:

1. `--instance PATH`;
2. `FFFACTORY_INSTANCE`, when set and non-empty;
3. the nearest `.fffactory/factory.json`, searching upward from the current
   directory to the filesystem root;
4. `~/.fffactory/factory.json`;
5. otherwise the command fails and tells the operator to run `fffactory init`
   or select an instance with `--instance PATH` or `FFFACTORY_INSTANCE`.

Rules:

- `PATH` and `FFFACTORY_INSTANCE` name the document file itself. A relative
  path resolves against the current directory.
- An explicitly selected path that is not a regular file is an error. It never
  falls back to a lower-precedence source.
- The upward search matches only a regular file named `factory.json`. A v1
  `.fffactory/` directory holding `config.json` and Terraform inputs, or a
  directory named `factory.json`, is skipped and the search continues upward.
- Discovery only checks for files; it reads no document contents.
- There is no implicit default instance.

## Document, schema version 2

Field names are `snake_case`. Unknown fields are rejected at every level, so a
release that does not know a field refuses a document that sets it. An
optional field whose absence leaves every existing document valid and meaning
what it did, such as `tailscale.admin_client_secret`, keeps the version: an
earlier release refuses a document that sets it rather than ignore it. A field
that changes what an existing document means, or that existing documents would
have to gain because it is required, arrives with a new schema version, which
needs schema migration
([plan and apply §Compatibility refusals](plan-apply.md#compatibility-refusals-d11)).
An editor-only `$schema` string is allowed at the root. The published JSON
Schema is [`schemas/factory.schema.json`](../../schemas/factory.schema.json), and
[`examples/factory.json`](../../examples/factory.json) is a complete example;
[`examples/factory-public-foreman.json`](../../examples/factory-public-foreman.json)
is the same factory with its foreman public
([Public foreman](#public-foreman)).

Schema version 2 replaced version 1's per-host dispatch settings,
`hosts[].dispatch`, with one placed [foreman](foreman.md#placement), added
each host's dispatch lanes, `hosts[].lanes`, and refuses a repository a host
places twice. See
[Schema version 1](#schema-version-1) for what this release does with an
earlier document.

| Field | Rule |
| --- | --- |
| `schema_version` | Required. Exactly `2`. |
| `release` | Pinned factory release, `MAJOR.MINOR.PATCH` with an optional `-prerelease`. |
| `factory_id` | Permanent factory ID. See below. |
| `name` | Human-readable name; not blank. |
| `aws.account_id` | Expected AWS account, 12 digits. |
| `aws.region` | Expected AWS Region, such as `us-east-1`. |
| `state_backend.bucket` | State bucket name (S3 bucket name rules: 3-63 of `a-z`, `0-9`, `.`, `-`), starting with the factory ID and a hyphen. See below. |
| `log_archive.enabled` | Optional; whether the factory has a worker log archive (required inside `log_archive`). Its bucket name is derived. See [Log archive](#log-archive). |
| `network.vpc_cidr`, `network.public_subnet_cidr` | IPv4 CIDR blocks. |
| `network.availability_zone` | Availability zone, such as `us-east-1a`. |
| `network.secondary_availability_zone`, `network.secondary_public_subnet_cidr` | Optional, set together: a second public subnet's availability zone, another than `network.availability_zone`, and its IPv4 CIDR block, inside `network.vpc_cidr` and not overlapping `network.public_subnet_cidr`. Required by a public foreman. See [Public foreman](#public-foreman). |
| `tailscale.tag` | Tailscale tag, such as `tag:software-factory`. |
| `tailscale.auth_key_secret` | Secret reference to the factory's Tailscale enrollment key. |
| `tailscale.admin_client_secret` | Secret reference to the client secret of the operator's Tailscale OAuth client with the `devices:core` scope, the factory's admin client ([secrets](secrets.md#the-tailscale-admin-client)). Workers never receive it. |
| `credentials.github_token_secret`, `credentials.anthropic_api_key_secret`, `credentials.openai_api_key_secret` | Optional secret references to the factory's GitHub token, Anthropic API key and OpenAI API key, for the `github`, `anthropic` and `openai` accounts. See [API credentials](#api-credentials). |
| `repositories[]` | Repository inventory. Each entry requires `key`, `remote` (`https://github.com/OWNER/NAME`), `path` (relative checkout path; no empty, `.` or `..` segments) and `branch`. |
| `hosts[]` | Stable hosts, possibly none. Each entry requires `key`. |
| `hosts[].instance_type`, `hosts[].root_volume_gib` | Machine declaration: EC2 instance type; root volume of 8-16384 GiB. |
| `hosts[].lanes` | Dispatch slots per lane: exactly `epic` and `issue`, each an integer 0-16, how many epics and standalone issues may run on the host at once. 0 keeps the host off that kind of work; 16 only catches typos. Required on every host for completeness; no runtime default. |
| `hosts[].paseo_password_secret` | Secret reference to the host's Paseo password, which every host needs ([control plane §The daemon password](control-plane.md#the-daemon-password)). |
| `hosts[].repositories[]` | Repository placement: keys of declared repositories, each at most once. |
| `hosts[].interactive_logins[]` | Accounts kept on a human's login on this host, each at most once: `github`, `openai`, `anthropic`. See [API credentials](#api-credentials). |
| `foreman` | Optional; the factory's one foreman. Absent, dispatch is requested on no host. See [foreman §Placement](foreman.md#placement). |
| `foreman.host` | Required inside `foreman`: the key of a host `hosts[]` declares, where the foreman is placed and dispatch is requested, placing repositories or none ([A host that runs only the foreman](#a-host-that-runs-only-the-foreman)). Removing that host with [`fffactory worker terminate KEY`](worker-lifecycle.md#the-foremans-host) removes `foreman` with it. |
| `foreman.public` | Optional; the foreman reachable from the internet, signing in one Google Workspace. Absent, it is reached on the tailnet alone. Requires `domain_name`, `certificate_arn` and `identity`. See [Public foreman](#public-foreman). |
| `foreman.public.domain_name` | The name the foreman is reached by: a lowercase DNS name of two or more labels, never an IP address. |
| `foreman.public.certificate_arn` | An ACM certificate ARN, `arn:aws:acm:REGION:ACCOUNT:certificate/ID`, in `aws.region` and `aws.account_id`. |
| `foreman.public.allowed_cidrs[]` | Optional; the only source IPv4 CIDR blocks admitted, at least one, each of prefix `/1` or longer and written as its network address. Absent, every source is. |
| `foreman.public.identity` | Who may sign in. Requires `kind`, exactly `google_workspace`, `hosted_domain`, a domain name as `domain_name` is, and `client_id`, a Google OAuth client ID ending in `.apps.googleusercontent.com`. |
| `foreman.public.identity.client_secret_secret` | Secret reference to the Google OAuth client's secret ([secrets](secrets.md#the-public-foremans-google-client)). Required for completeness. |
| `foreman.operators[]` | Optional; the tailnet logins of the callers the foreman serves as operators, at least one, each one token without blanks of at most 320 characters, none twice compared without case. Absent, nobody acts through the foreman. See [The foreman's operators](#the-foremans-operators). |
| `foreman.dispatch` | Desired dispatch settings: `enabled` (boolean), `interval` (see below), and the launch settings `provider`, `model` and `mode` (non-blank strings). When enabled, every one is required; no runtime default is applied. Any other field is refused as unrecognized, the Paseo schedule's `cron`, `timezone` and `cwd` among them, which schema version 1 had ([#220](https://github.com/yaunder/fffactory/issues/220)). |
| `foreman.dispatch.interval` | The foreman's tick cadence, a systemd time span written verbatim into its tick timer: one or more `<integer><unit>` components, one space apart, each integer without a leading zero, units `s`, `min` and `h` only (systemd's canonical spellings; `m`, `sec`, `minutes` and the rest are refused), totalling 1min to 24h. For example `15min`, `1h`, `1h 30min`. The JSON Schema's pattern holds the grammar; only validation holds the bounds. |

### Schema version 1

Schema version 1 declared dispatch per host, `hosts[].dispatch`, with the
settings `foreman.dispatch` holds but `interval`, and the Paseo schedule's
`cron`, `timezone` and `cwd` (an absolute path) beside them, and had no
`hosts[].lanes`; version 2 is
otherwise version 1, save that a host may place a repository only once, and
that it may declare a [public foreman](#public-foreman) and its second subnet,
`network.secondary_*`, which version 1 refuses as unrecognized. This
release reads only version 2.
Every command but `fffactory upgrade` refuses a version-1 document before
anything reaches AWS, with this issue alone and no other, and leaves it as it
is:

```text
Invalid factory.json:
  schema_version: factory.json has schema version 1; this release reads schema version 2: `fffactory upgrade` migrates it
```

`init` included: it never fills in a version-1 document. `fffactory upgrade`
alone reads it, by version 1's rule, and migrates it to version 2 with the pin
move, under one approval: the host whose `dispatch.enabled` is true, or the one
host declaring `dispatch`, becomes the foreman, several hosts declaring it are
refused, naming them, the foreman's `interval` is derived from its `cron`
(`*/N * * * *` becomes `Nmin`, `* * * * *` becomes `1min`, any other cron
refused, naming it) and takes the cron's place, its `timezone` and `cwd`
dropped, a repository a host placed more than once is placed once,
every host is given `"lanes": { "epic": 1, "issue": 1 }`, the slots dispatch
had, so a complete version-1 document migrates to a complete version-2 one,
and the version-1 text is kept, create-only, as `<factory.json>.schema-1.bak`
([plan and apply §From schema version 1](plan-apply.md#from-schema-version-1)).

### Factory ID

3-20 characters of lowercase letters, digits and single hyphens, starting with
a letter and not ending with a hyphen (`^[a-z][a-z0-9]*(-[a-z0-9]+)*$`). The ID
namespaces AWS resource names and Tailscale hostnames, so it is restricted to
what both accept and short enough to prefix them.

### Host keys

1-32 characters with the same character rules as the factory ID, so a
namespaced hostname `<factory_id>-<host key>` is at most 53 characters and fits
in a DNS label. Host keys are unique within the document and are never
renamed: replacing a host means declaring a new key. Planning rejects a
document that no longer declares a key the factory has provisioned
([provisioning §Stable host keys](provisioning.md#stable-host-keys)); only
[`fffactory worker terminate KEY`](worker-lifecycle.md#terminate-remove)
removes a host, and Terraform's record of its key with it, after which the key
may be declared again as a new host.

### State bucket

Every name a factory gives an AWS resource carries its factory ID
([provisioning §Names](provisioning.md#names)). The state bucket's name is
chosen in factory.json, since S3 bucket names are global, so validation
requires it to start with the factory ID and a hyphen, such as
`fff-k3x9q2ab-state-123456789012` for factory `fff-k3x9q2ab`. The rule
applies once both `factory_id` and `state_backend.bucket` are set and well
formed; the JSON Schema cannot express it.

The state bucket is never the log archive's bucket: validation refuses
`state_backend.bucket` equal to the archive's derived name
([Log archive](#log-archive)), once `factory_id`, `aws.account_id` and
`aws.region` are well formed, whether `log_archive.enabled` is true, false or
absent, with a message naming the rule, never a configured value. An archive
kept after teardown already passes as a ready state bucket, so `apply` would
adopt it as one, and teardown, which deletes the state bucket, would then
delete the archive it says it keeps. Reserving the name while the archive is
disabled keeps evidence archived before it was disabled safe the same way.
The JSON Schema cannot express this rule.

### Log archive

`log_archive.enabled: true` gives the factory a worker log archive, an S3
bucket meant to keep workers' logs after the workers, and the factory, are
gone. Absent or `false`, the factory has none. `log_archive` holds only
`enabled`, and requires it. The field is optional, so it kept the schema
version it arrived in, and `fffactory init` never writes it: init fills only
what fffactory generates, never an operator's choice. Enabling it makes `fffactory plan` and
`apply` create the archive when it is missing, in the factory's reviewed plan
([plan and apply §The infrastructure stage](plan-apply.md#the-infrastructure-stage)),
and lets each host's role write new objects under its own prefix of the bucket
([provisioning §Log archive access](provisioning.md#log-archive-access)).
Each host's projection then carries the archive's bucket and Region
([host protocol §The host projection](host-protocol.md#the-host-projection)),
and its `credentials` step keeps Claude Code's session history
(`cleanupPeriodDays: 3650`,
[credential delivery §Managed settings](credential-delivery.md#managed-settings))
so nothing is cleaned up before it is collected. Enabling or disabling the
archive therefore changes every worker's projection digest: `status` reads it
as a configuration `fffactory apply` has not delivered yet, and the next
apply's workers stage installs it, with no Paseo change
([control plane §Planned state](control-plane.md#planned-state)).
fffactory itself writes nothing in the archive yet, and never removes it:
[teardown](teardown.md) keeps it and says so. What workers collect into it,
and the archive's format, are in [collector](collector.md).

The archive's bucket name is derived, never configured:
`<factory_id>-logs-<aws.account_id>-<aws.region>-an`, such as
`fff-k3x9q2ab-logs-123456789012-us-east-1-an`. The `-an` suffix puts it in S3's
account-regional namespace, where no other account can ever take the name, and
it carries the factory ID as every factory resource name does
([provisioning §Names](provisioning.md#names)). Deriving it does not keep the
factory's own configurable state bucket from that name; validation does
([State bucket](#state-bucket)). `archiveBucketName` in
`src/domain/resource-naming.ts` is the one statement of this rule; it gives no
name while the archive is not enabled or `factory_id`, `aws.account_id` or
`aws.region` is absent.

The name must fit S3's 63 characters. A factory ID has at most 20, which leaves
21 for the Region; every AWS Region name today is shorter, but the Region
format has no length bound. Validation therefore refuses
`log_archive.enabled: true` whose derived name would exceed 63 characters,
once `factory_id`, `aws.account_id` and `aws.region` are well formed, with a
message naming the rule and the name's length, never a configured value.

The account-regional namespace is unavailable in `me-south-1` and
`me-central-1`, so validation refuses `log_archive.enabled: true` in either,
once `aws.region` names it, with a message naming the Region; `false` is
accepted anywhere. The JSON Schema cannot express this rule.

### Public foreman

`foreman.public` makes the foreman reachable from the internet, by a client
team off the operator's tailnet signing in with their own Google Workspace
accounts ([decision 0004](../decisions/0004-public-foreman.md)). It is
optional and kept the schema version, as `network.secondary_*` did: a document
without them is valid, complete and means what it did. `fffactory init`
writes none of these fields.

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
    "domain_name": "foreman.clientco.example",
    "certificate_arn": "arn:aws:acm:us-east-1:123456789012:certificate/0f1e2d3c-4b5a-4978-8a9b-0c1d2e3f4a5b",
    "allowed_cidrs": ["203.0.113.0/24"],
    "identity": {
      "kind": "google_workspace",
      "hosted_domain": "clientco.example",
      "client_id": "123456789012-abcdefghijklmnopqrstuvwxyz012345.apps.googleusercontent.com",
      "client_secret_secret": "arn:aws:secretsmanager:us-east-1:123456789012:secret:example/foreman-google-client-AbCdEf"
    }
  }
}
```

- `domain_name` is the name the foreman is served at; `certificate_arn` is
  the ACM certificate it is served with, which must be the factory's own, in
  `aws.region` and `aws.account_id`, each checked once that field is set and
  well formed, as a secret's ARN is ([Secret references](#secret-references)).
  Whether the certificate covers `domain_name` is AWS's to check.
- `allowed_cidrs`, when present, lists the only sources admitted, at least
  one: an empty list would admit no one, so it is refused rather than read as
  either. A block of prefix `/0`, `0.0.0.0/0` say, is refused too, naming the
  entry by its path: AWS WAF's IP sets refuse it, but only at apply. To admit
  every source, leave `allowed_cidrs` out. A block not written as its network
  address is refused the same way, host bits set (`198.51.100.7/24` for
  `198.51.100.0/24`) or an octet with a leading zero (`010.0.0.0/8` for
  `10.0.0.0/8`): the hosts' security group rule refuses it, but only at plan.
- `identity.kind` names the provider, `google_workspace` alone in this
  release; another is added by a release, with no new schema version.
  `hosted_domain` is the Workspace's primary domain, one alone, and
  `client_id` its OAuth client's ID. The client's secret is a reference,
  `client_secret_secret`, set with `fffactory secret set
  foreman-google-client` ([secrets](secrets.md#the-public-foremans-google-client)):
  a public foreman is complete only with it.
- A public foreman's load balancer needs subnets in two availability zones,
  so it requires the second public subnet: both `network.secondary_*` fields,
  each missing one reported as `is required for a public foreman,
  foreman.public: its load balancer needs subnets in two availability zones`.
  Public or not, the two are set together (one without the other is `is
  required with network.FIELD`), the zone differs from
  `network.availability_zone`, and the block lies inside `network.vpc_cidr`
  and, once it does, does not overlap `network.public_subnet_cidr`, each
  compared once both sides are well formed.

This release reads and validates these fields, `secret set` stores the
client secret, and the foreman's host is told them, all but the certificate,
in its projection and its configuration
([foreman §What the foreman is told](foreman.md#what-the-foreman-is-told)):
declaring them changes that host's configuration, which apply installs, and
the factory's infrastructure, below.
The foreman then also listens on its host's private address, signing accounts
in with Google ([foreman §The public listener](foreman.md#the-public-listener)).
The factory's Terraform builds its front door from them: the second public
subnet, an internet-facing load balancer serving `certificate_arn` and
forwarding the MCP and OAuth paths to that listener, admitting `allowed_cidrs`
alone when set, behind a WAF web ACL, and the hosts' role reading the client
secret ([provisioning §A public foreman's front door](provisioning.md#a-public-foremans-front-door)).
`domain_name` and the rest of `identity` reach no Terraform input: the
operator points `domain_name` at the load balancer, and fffactory manages no
DNS. Without `foreman.public`, `network.secondary_*` alone builds nothing. The
JSON Schema holds the fields' formats, the pair set together and a public
foreman's need of both; the certificate's Region and account, an admitted
block's network address, the zone and the block are validation's alone.

### The foreman's operators

`foreman.operators` names who acts through the foreman: the tailnet logins of
the callers it serves as operators, every other caller it admits a reader
([decision 0005](../decisions/0005-foreman-roles.md),
[foreman §Authorization](foreman.md#authorization)). Only whoever can plan and
apply against the factory's account names one, in a plan they approve. It is
optional and kept the schema version: a document without it is valid,
complete and means what it did, and an earlier release refuses a document that
sets it as an unrecognized field. `fffactory init` writes none.

```json
"foreman": {
  "host": "builder-1",
  "operators": ["alice@example.com", "bob@github"]
}
```

- Each entry is a tailnet login, the action log's login rule (`isLogin`):
  one token without blanks, at most 320 characters
  ([foreman §The action log](foreman.md#the-action-log)). An entry that is
  not is refused by its index, `foreman.operators[N]: must be a tailnet login:
  one token without blanks, at most 320 characters`, never quoted.
- Logins compare without case, as the foreman compares a caller's
  (`roleOf`), so one named twice without case is refused by its index and the
  index it repeats, `foreman.operators[N]: duplicates foreman.operators[M]:
  logins compare without case`, quoting neither.
- An empty list would name nobody, so it is refused, `must list at least one
  tailnet login`, rather than read as absent: leave it out to name none.

The foreman's host is told them, in their order, only while declared, in its
projection and its configuration
([foreman §What the foreman is told](foreman.md#what-the-foreman-is-told)):
every projection of a factory without them is byte for byte what it was, and
declaring them changes the foreman's host's projection alone, which apply
installs. `fffactory status` names them, or says none is named and nobody can
act through the foreman ([status §Foreman](status.md#foreman)). The JSON
Schema holds the entries' format and exact repeats; repeats without case are
validation's alone.

### Secret references

A secret field (`tailscale.auth_key_secret`, `tailscale.admin_client_secret`,
`credentials.github_token_secret`, `credentials.anthropic_api_key_secret`,
`credentials.openai_api_key_secret`, `hosts[].paseo_password_secret`,
`foreman.public.identity.client_secret_secret`) holds
only a Secrets Manager secret ARN,
`arn:aws:secretsmanager:REGION:ACCOUNT:secret:NAME`. Any other string, such as
a pasted key or password, is rejected as a raw secret value. `fffactory secret
set` stores a secret in Secrets Manager and sets its field to the ARN
([secrets](secrets.md)).

Every secret lives in the factory's own Region and account: a worker's first
boot reads its Tailscale key in `aws.region`, and its role has no access to
another account, so a secret elsewhere would pass planning and fail on the
worker. The admin client, which only the operator reads, follows the same rule,
so every secret is the factory's own. Validation requires each secret ARN's
Region to be `aws.region` and its account `aws.account_id`, each check once
that field is set and well formed; the JSON Schema cannot express it.

### API credentials

A worker's three accounts, the readiness enrollments `github`, `openai` and
`anthropic` ([readiness](readiness.md)), are satisfied either by a human's
login on the worker or by an API credential the factory delivers. The
`credentials` object holds the factory-wide references, one per account:

| Account | Reference |
| --- | --- |
| `github` | `credentials.github_token_secret` |
| `openai` | `credentials.openai_api_key_secret` |
| `anthropic` | `credentials.anthropic_api_key_secret` |

A host's `interactive_logins` lists the accounts it keeps on a human's login.

An account is *delivered* to a host when its reference is set and the host does
not list it in `interactive_logins`. Listing an account without a reference
changes nothing: it is on a human's login either way. A host factory.json does
not declare is delivered nothing. `deliveredAccounts` in
`src/domain/instance.ts` is the one statement of this rule, and gives each
delivered account with its reference in `ENROLLMENTS`' order (`github`,
`openai`, `anthropic`).

All of these fields are optional. A document without them is valid, complete
and means what it did before: every account stays on a human's login.
The host projection carries each host's delivered references
([host protocol §The host projection](host-protocol.md#the-host-projection)),
and the hosts' role may read every reference set
([provisioning §Terraform inputs](provisioning.md#terraform-inputs)). Each
host's `credentials` install step delivers them
([credential delivery](credential-delivery.md)).

Validation rejects an unknown field under `credentials`, a raw secret value in
any of them, an `interactive_logins` entry that is not one of the three account
IDs, and an account listed twice on one host. Messages name the field, never
the value; a duplicate names the account, which has passed its format check.

## Validation

Validation reports every issue, each with a field path such as `factory_id`,
`tailscale.auth_key_secret` or `hosts[2].key`. It rejects:

- a document that is not a JSON object, or is not valid JSON;
- a missing or unsupported `schema_version`, and a schema-1 document with the
  upgrade advice alone ([Schema version 1](#schema-version-1));
- unknown fields and values of the wrong type or format;
- an invalid factory ID or host key;
- a raw secret value in a secret field;
- duplicate host keys, repository keys or repository checkout paths;
- a state bucket whose name does not start with the factory ID and a hyphen,
  or is the log archive's derived bucket name, whether or not the archive is
  enabled;
- `log_archive` without `enabled`, and `log_archive.enabled: true` in
  `me-south-1` or `me-central-1`, or with a derived bucket name over 63
  characters;
- a secret reference in another Region than `aws.region` or another account
  than `aws.account_id`;
- placement of a repository that is not declared in `repositories`, or that a
  host already places;
- `foreman` without `host`, or with a `host` that `hosts[]` does not declare;
- a `foreman.public` without `domain_name`, `certificate_arn` or `identity`,
  an `identity` without `kind`, `hosted_domain` or `client_id`, or with a
  `kind` other than `google_workspace`; a `domain_name` or `hosted_domain`
  that is not a domain name, a `certificate_arn` that is not an ACM
  certificate ARN or names another Region than `aws.region` or another account
  than `aws.account_id`, an empty `allowed_cidrs` or an entry that is not an
  IPv4 CIDR block, is one of prefix `/0` or is not written as its network
  address, and a `client_id` not ending in
  `.apps.googleusercontent.com`;
- an empty `foreman.operators`, an entry that is not a tailnet login, and one
  that repeats an earlier entry compared without case;
- a public foreman without both `network.secondary_*` fields, one of them
  without the other, a `network.secondary_availability_zone` equal to
  `network.availability_zone`, and a `network.secondary_public_subnet_cidr`
  outside `network.vpc_cidr` or overlapping `network.public_subnet_cidr`;
- a `foreman.dispatch.interval` that is not a span of `s`, `min` and `h`
  components from 1min to 24h, reported as `must be a systemd time span of
  space-separated <integer><unit> components, units s, min and h, from 1min to
  24h, such as 15min or 1h 30min`;
- `hosts[].lanes` that is not an object, lacks `epic` or `issue`, has any
  other key, or holds a value that is not an integer from 0 to 16;
- an `interactive_logins` entry that is not an account ID, or that repeats one.

Messages never echo field values, except keys and `aws.region` that already
passed their format check, so a secret pasted into any field cannot leak
through validation output.

## Completeness

A valid document may be partial; only `schema_version` is required.
Completeness is reported separately from validity. A valid document is complete
when it has `release`, `factory_id`, `name`, `aws.account_id`, `aws.region`,
`state_backend.bucket`, `network.vpc_cidr`, `network.public_subnet_cidr`,
`network.availability_zone`, `tailscale.tag`, `tailscale.auth_key_secret`,
`hosts`, and `instance_type`, `root_volume_gib`, `lanes` and
`paseo_password_secret` for every host, a public foreman's
`foreman.public.identity.client_secret_secret`, and, while `foreman.dispatch.enabled`
is true, every other `foreman.dispatch` field, `interval` first. The report lists missing fields
by path in that order. A public foreman signs no one in without its client
secret, so the report names the command that stores it, `fffactory secret set
foreman-google-client`. Every host needs its `lanes`, the foreman's or not, and
nothing stands in for them: a host without them is reported as
`hosts[i].lanes`, never given a default. `{ "epic": 0, "issue": 0 }` is
complete: that host takes no dispatched work. A worker is
ready only once its Paseo daemon runs, and the daemon never starts without a
password ([control plane §The daemon password](control-plane.md#the-daemon-password)),
so a host without one could be created but never made ready; the report names
the command that stores it, `fffactory secret set paseo-password --host KEY`
for that host's key. `hosts` may be an empty list: a factory may declare no
worker, as [`fffactory worker terminate KEY`](worker-lifecycle.md#terminate-remove)
leaves it after removing the last host, and its plan is then its shared
infrastructure alone
([plan-apply §An empty factory](plan-apply.md#an-empty-factory)). An absent
`hosts` is still reported missing, so a new document is not taken for a factory
deliberately without workers. Repositories, the foreman,
`tailscale.admin_client_secret`, `credentials`, `interactive_logins` and
`log_archive` are optional for completeness. `plan`, `apply`, `upgrade`,
`status`, `teardown` and the `worker` commands refuse an incomplete document;
`secret set` does not, as it is how a secret reference is filled in.

### A host that runs only the foreman

`foreman.host` may name a host that places no repositories, a node that runs
only the [foreman](foreman.md#dispatching-across-targets) while other hosts
place the work. It is an ordinary `hosts[]` entry without `repositories`; no
field marks it, and completeness asks of it what it asks of every host:
`instance_type`, `root_volume_gib`, `lanes` and `paseo_password_secret`. It
runs Paseo and the foreman's tick timer, which runs the dispatcher, and the foreman reads
and reaches it as a target like any other
([foreman §What the foreman is told](foreman.md#what-the-foreman-is-told)).
It never takes work, since it places nothing
([dispatch §Choosing a target](dispatch.md#choosing-a-target)), whatever its
`lanes`; `{ "epic": 0, "issue": 0 }` says so. Its GitHub credential, which the
tick reads GitHub with, is the factory-wide one, as on every host:
`credentials.github_token_secret` delivered to it, or a human's login when no
reference is set or its `interactive_logins` lists `github`
([API credentials](#api-credentials)). Its repository sync passes,
placing nothing
([dispatch §Adoption across targets](dispatch.md#adoption-across-targets)).

## `fffactory validate`

`fffactory validate [--instance PATH]` resolves the instance, then prints the
resolved path and its discovery source.

- Valid: prints the schema version and either `Complete` or the list of fields
  still needed, and exits 0. An incomplete document still exits 0. A field
  that a command fills is listed with it, as
  ``hosts[0].paseo_password_secret: store it with `fffactory secret set paseo-password --host builder-1` ``.
- Invalid: prints `path: message` for every issue to standard error and exits 1.
- No instance found, or the selected file cannot be read: prints the reason to
  standard error and exits 1.

## Initialization

`fffactory init [PATH]` creates or fills in a partial instance document. It
writes `./.fffactory/factory.json` under the current directory, or `PATH`.

- `PATH` names the document file itself, exactly as `--instance PATH` does, and
  a relative path resolves against the current directory. Missing parent
  directories are created. `init` does not search upward and ignores
  `FFFACTORY_INSTANCE`: without `PATH` it always targets the current directory.
- A new document holds `schema_version`, `release` and `factory_id`, and is a
  valid partial document.
- `release` is the running CLI's release version. Its single source is the
  `version` in `package.json`, which `src/cli/release.ts` imports so that
  `bun build --compile` inlines it into the executable. A version that is not a
  valid release fails the test suite.
- `factory_id` is generated once: `fff-` followed by eight random lowercase
  letters or digits, such as `fff-k3x9q2ab` (12 characters, about 41 bits of
  randomness). Randomness comes from the platform's cryptographic source and is
  sampled without bias. The ID is permanent; `init` never regenerates it.
- Rerunning on a valid document keeps every value already set, including the
  factory ID and a release pin that differs from the running CLI, and fills
  only fields that are absent. Nested objects are filled field by field;
  arrays and scalar values that are present are never changed. Existing field
  order is kept and filled fields are appended.
- If nothing is missing, the file is not rewritten.
- An existing document that is not valid JSON or not a valid schema v2
  document, a schema-1 document among them, is refused: `init` prints every issue by field path to standard
  error, exits 1 and leaves the file as it is.
- Writes are atomic: the document is written to a temporary file in the same
  directory, flushed and renamed over the target, so a failure never truncates
  an existing document. A symbolic link is followed and the file it names is
  replaced, leaving the link intact. Each relative link target resolves against
  its link's directory and chains are followed. A dangling link's target is
  created, with any missing parent directories. A link loop, or a chain of more
  than 40 links, is refused with an error and nothing is written. An existing
  file keeps its permissions.
- `init` never contacts AWS or any other network service and provisions
  nothing. Its only capabilities are the `InstanceStore` and a random byte
  source.

Output, on standard output, exit 0:

- `Created PATH.`, `Updated PATH.` or `Unchanged PATH: nothing to fill.`;
- `New factory ID: …` and `Release pin: …` for whichever of those `init` just
  wrote. Values that were already in the file are never echoed;
- the completeness report, as `fffactory validate` prints it;
- while `hosts` is still missing, ``Every host needs a Paseo password before
  apply: `fffactory secret set paseo-password --host KEY`.``: a declared host
  without one is already listed with that command.

## Credentials

AWS credentials are operator-local and never desired state: factory.json
holds no profile name, key or token, and no command writes one into it. A
command that talks to AWS selects credentials in this order:

1. `--profile NAME` (accepted by `fffactory doctor`, `secret set` and
   `lock break`, and by every later command that talks to AWS; commands that
   never call AWS, such as `init` and `validate`, reject it as an unknown
   option);
2. `AWS_PROFILE`, when set and non-empty;
3. otherwise the standard AWS credential chain of the AWS SDK for JavaScript
   v3: environment keys, the `default` profile of the shared config and
   credentials files (including SSO and `credential_process`), web identity,
   and container or EC2 instance metadata.

A selected profile, whether from `--profile` or `AWS_PROFILE`, is resolved from
the shared config and credentials files only (`AWS_CONFIG_FILE` and
`AWS_SHARED_CREDENTIALS_FILE` locate them). It never falls through to
environment keys or instance metadata: a profile that does not exist, or
configures no credentials, is reported as such, never silently replaced by an
EC2 host's instance role. Refreshing an expired SSO session is left to
`aws sso login`; fffactory runs no login flow of its own.

Before any plan or mutation of AWS or factory infrastructure (local-only
writes such as `init` and `assets` excluded), the command resolves the caller with STS
`GetCallerIdentity` in the factory Region (`aws.region`) and refuses to
continue unless the caller's account is exactly `aws.account_id`
([doctor §AWS account](doctor.md#aws-account)). A missing `aws.account_id`, a
missing or invalid instance, or credentials that cannot be resolved are
refusals too, never a default. The operator's own configured Region never
selects the factory Region. Commands that later hand credentials to Terraform
pass the same selection and the factory Region.

## Layer mapping

| Layer | Module | Responsibility |
| --- | --- | --- |
| Domain | `src/domain/instance.ts`, `src/domain/validation.ts`, `src/domain/initialization.ts`, `src/domain/resource-naming.ts` | `FactoryInstance`, `FactoryId`, `HostKey`, `Release`, secret references, a public foreman (`PublicForeman`, its `ForemanIdentity`) and the second public subnet's rules, validation rules (`documentIssues` over a schema version's `SchemaRule`, a host's `Lanes` and their rule, version 2's alone, version 1's kept in `src/domain/instance-migration.ts` for `upgrade`'s migration alone), the schema-1 refusal, the delivered-account rule (`deliveredAccounts`), the foreman's placement rule (`dispatchSettingsOf`, [foreman](foreman.md)), the foreman's operators' rule (`isLogin`, the action log's too, and `readOperators`), the dispatch interval's span rule, completeness report, factory ID generation from injected random bytes, the gap-filling merge, and the log archive's derived bucket name (`archiveBucketName`). Pure. |
| Application | `src/application/resolve-instance.ts`, `src/application/validate-instance.ts`, `src/application/init-instance.ts`, `src/application/instance-store.ts` | Discovery precedence, reading and validating a document, initialization, the `InstanceStore` port. `describeSource`, each discovery source's words, is published wording: doctor's JSON `summary` embeds it, so it stays here. |
| CLI adapter | `src/cli/presentation/instance-source.ts` | `instanceLine`, the `Instance: PATH (SOURCE)` line commands print, and `instanceHeader`, the restyled commands' header (`fffactory COMMAND · release R`, then `Instance  PATH (SOURCE)`, a path under home shown from `~`; [plan and apply §Before anything reaches AWS](plan-apply.md#before-anything-reaches-aws)), both in `describeSource`'s words. |
| Infrastructure | `src/infrastructure/filesystem-instance-store.ts` | Filesystem `InstanceStore`, including the atomic write and the create-only one (`create`, `upgrade`'s schema-1 backup). |
| CLI adapter | `src/cli/` | Argument parsing, output and exit codes; `src/cli/release.ts` holds the release version. |

Tests: `tests/domain/instance.test.ts` (the schema-1 refusal, the foreman,
`foreman.dispatch.interval`'s grammar, units and bounds, and required with
`enabled` beside the launch settings, `cron`, `timezone` and `cwd` refused as
unrecognized, duplicate placement, `hosts[].lanes`' bounds, keys and completeness, a
foreman's host placing no repositories complete and delivered the GitHub
credential; a public foreman: each field's rule refusing and accepting, no
message carrying a value, the certificate's and client secret's Region and
account, the second subnet required, set together, in another zone, inside
the VPC and clear of the first subnet, and the client secret's completeness
with its command; the foreman's operators: distinct logins accepted, absent
meaning what it did, each entry's rule by its index, an empty list, and a
login repeated without case refused naming the index it repeats, no message
carrying a login),
`tests/domain/instance-schema.test.ts` (JSON Schema agrees with the domain,
the foreman's operators' repeats without case validation's alone,
and the public foreman's example is `examples/factory.json` with its foreman
public, valid and complete),
`tests/domain/instance-migration.test.ts` (schema version 1 refuses
`hosts[].lanes`, `hosts[].dispatch.interval` and `network.secondary_*`, and its migration gives every
host one slot per lane and the foreman its interval in its cron's place,
dropping its timezone and directory, refusing a cron of any other form, the
migrated document complete), `tests/application/plan-factory.test.ts` and
`tests/cli/plan-apply.test.ts` (plan and apply refuse a host without `lanes`,
naming `hosts[i].lanes`), `tests/domain/host-removal.test.ts` (a removed
host's lanes go with its entry), `tests/cli/schema-version.test.ts`
(every command but `upgrade` refuses a schema-1 document, before AWS, leaving it
as it is), `tests/domain/initialization.test.ts`,
`tests/domain/resource-naming.test.ts` (the log archive's bucket name, and a
public foreman's resource names),
`tests/cli/teardown.test.ts` (a state bucket named as the log archive refused
before teardown reads anything of AWS, the archive left in place),
`tests/application/resolve-instance.test.ts`,
`tests/application/doctor.test.ts` (each source's words in doctor's summary),
`tests/cli/presentation/instance-source.test.ts` (the instance line for each
source), `tests/application/validate-instance.test.ts`,
`tests/application/init-instance.test.ts` (never merging into a schema-1
document), `tests/cli/init.test.ts` (writing no public foreman, and leaving a
public one as it is),
`tests/infrastructure/filesystem-instance-store.test.ts`, `tests/cli/`.
`tests/cli/init-offline.test.ts` proves `init` is offline two ways: it runs
`init` while `fetch` is replaced by a fake that fails on use, and it walks the
import graph of the init command and the filesystem store, failing on any
non-relative import outside a local-only allowlist or any network global.

Credential selection and the account check live in `src/domain/aws-account.ts`,
`src/application/caller-identity.ts`,
`src/application/require-expected-account.ts` and
`src/infrastructure/aws-sts-caller-identity.ts`; the layer mapping and tests
are in [doctor §Layer mapping](doctor.md#layer-mapping).

The Terraform input projection and the stable host key check are specified
in [provisioning §Resources and namespacing](provisioning.md#resources-and-namespacing).

Introduced by v2 epic E1 ([phase 1](../roadmap/fffactory-v2-roadmap/phases/phase-1.md)), with
initialization and credentials; the state bucket rule by v2 epic E2
([phase 2](../roadmap/fffactory-v2-roadmap/phases/phase-2.md)); API
credential references and interactive logins by
[#66](https://github.com/yaunder/fffactory/issues/66); the log archive, and the
state bucket's refusal of its name, by
[#110](https://github.com/yaunder/fffactory/issues/110); schema version 2, the
foreman in place of `hosts[].dispatch`, by
[#181](https://github.com/yaunder/fffactory/issues/181); `upgrade`'s migration
of a schema-1 document by [#182](https://github.com/yaunder/fffactory/issues/182), its
lanes by [#188](https://github.com/yaunder/fffactory/issues/188); the public
foreman and its second subnet by
[#239](https://github.com/yaunder/fffactory/issues/239); the foreman's
operators by [#252](https://github.com/yaunder/fffactory/issues/252).
