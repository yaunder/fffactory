# scripts: build, sign, smoke-test and release the fffactory executables; check its Terraform

- `build.ts` is the single build entry point; CI and the justfile (`just build`,
  `build-all`, `smoke`) call it and nothing else builds executables. It compiles the
  linux-x64 worker executable first, without a bundle, packs it into the bundle as
  `bin/fffactory`, then compiles each target with that bundle
  ([docs/specs/release.md](../docs/specs/release.md) §Worker executable). Every compilation
  leaves out `unbundled.ts`'s `UNBUNDLED` (fastmcp's schema converter's optional peers, not
  installed and never loaded); a test or fixture compiling as `build.ts` does passes the same
  list, which `tests/scripts/unbundled.test.ts` checks of every compilation of the CLI.
- `terraform-check.ts` (`just terraform-check`, CI's Terraform job) checks `assets/terraform`
  with the managed Terraform only: `fmt`, `validate` against the shipped lockfiles, and plans
  of every root module (`factory`, `backend`, `archive`) for two factory IDs whose JSON must
  keep every name in its own namespace. Its plans reach no AWS: an override in its private copy gives the provider
  example keys and points every endpoint at a local stand-in, and Terraform runs with
  `AWS_CONFIG_FILE` and `AWS_SHARED_CREDENTIALS_FILE` at `/dev/null` and
  `AWS_EC2_METADATA_DISABLED=true`, so no local AWS profile or credential can be read. It
  downloads Terraform and the provider, so `check-all` does not run it.
- `terraform-check.ts` also compares each planned host's `user_data` with the rendering the
  bootstrap tests use (`tests/support/user-data.ts`); requires each archive plan to only create
  the derived log archive bucket with exactly its settings (`ARCHIVE_SETTINGS`) and the TLS-only
  Deny; requires each factory plan's hosts' role to hold exactly the `read_secrets` and
  `write_archive` inline policies, the latter named `<id>-write-archive` and exactly
  `writeArchivePolicy` for the bucket that factory ID's archive plan creates; and plans the
  factory root without hosts, an empty factory: no instance, the shared infrastructure kept, the
  hosts' policy allowing only the Tailscale enrollment key; with every credential reference set,
  the hosts' policy allowing exactly the enrollment key, the Paseo password and those
  references; and without `log_archive`, the hosts' role holding only `read_secrets`. Its public
  foreman check requires the example's factory plans to hold exactly `PRIVATE_FACTORY_RESOURCES`,
  the resources they held before a public foreman could be declared, and plans
  `examples/factory-public-foreman.json` for both factory IDs, admitting its block and every
  source, each holding exactly those and the front door's (`publicForemanProblems`), then requires
  the factory root to refuse one admitting a `/0` block, which WAF refuses only at apply, or a
  block not written as its network address, which the ingress rule refuses only at plan
  (`refusedSourcesCheck`).
- `terraform-check.ts` last checks `worker terminate`'s scoped removal rule against real
  Terraform removal plans (`terraform-removal-check.ts`): states for several hosts (two with
  their own Paseo passwords, one sharing another's) and for one, every host with a password
  as completeness requires, synthesized offline by `terraform-state-fixture.ts` (each `-refresh=false` plan's
  resources written into a local state, unknown values filled with fake but well-formed IDs,
  a create waiting while a reference it is configured with is unknown, until Terraform plans no
  resource change; that last plan, changing only outputs, applied
  with no API call), each removal planned as fffactory plans it but with `-refresh=false`,
  its JSON judged by `removalPlanRefusal`. Its provisioner calls (`showPlan`, `output`) run in the
  FFFactory cache, as fffactory's do. Add a case there whenever the rule or the modules
  change what a removal plans.
- `terraform-check.ts` then checks teardown's guarded destroy plan rule against real
  `plan -destroy` plans (`terraform-destroy-check.ts`), in the removal check's tree and state
  file: states with one host, with two, and with one host and a public foreman's front door,
  synthesized the same way, an empty state, and the
  one-host state stripped to its root outputs, each plan deleting every managed resource and
  root output of its prior state and nothing else, its exit code agreeing (`destroyPlanMismatch`),
  passed by `destroyPlanRefusal` with the state's instances listed and refused with none,
  another, or any one resource or output change tampered into a non-delete
  ([docs/specs/provisioning.md](../docs/specs/provisioning.md) §Destroy plan).
- `bootstrap-test.sh` (`just bootstrap-test`, CI's bootstrap job) runs each case of
  `tests/bootstrap/*.test.sh` in its own pinned `amazonlinux:2023` container with no network
  and the hostname `fff-aaaa1111-builder-1`, which `host apply`'s cases need.
  It needs Docker, so `check-all` does not run it. Spec:
  [docs/specs/worker-bootstrap.md](../docs/specs/worker-bootstrap.md).
- Shell scripts run on macOS's bash 3.2: no `mapfile`, `${x,,}` or associative arrays.
- `smoke-test.sh` runs with no Bun, Node or checkout, AWS sealed off and no network.
- `sign-macos.sh` runs after the build and changes the file: digest a darwin
  executable only after signing.
- `assemble-release.sh` is the release workflow's only logic: `check-tag` (tag is
  `v` + package.json version) and `assemble` (the four assets and `SHA256SUMS`, digested
  from the files as published). Keep workflow YAML to wiring; put checks here, tested by
  `tests/scripts/assemble-release.test.ts`.
- `install.sh` at the repository root is POSIX `sh`, not bash: no `local`, arrays,
  `[[`, `pipefail` or `$'…'`. It runs as `curl | sh` under dash and macOS bash 3.2,
  keeps all work in `main` called on the last line, never passes the token as an
  argument (curl reads headers from `--config -`), starts every curl call with `-q` so
  no `.curlrc` can print or forward the token, never uses sudo, and needs no jq.
  Check it with `shellcheck -s sh`.
- Keep every script shellcheck-clean.
- Spec: [docs/specs/release.md](../docs/specs/release.md).
