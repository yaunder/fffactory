# tests/assets: static checks of the release assets

`bun test` checks what `assets/` ships without running it: no Terraform, no install step.

- `terraform/` checks the shipped modules with `support/hcl.ts`, a structural HCL reader, and
  `support/terraform-guardrails.ts`, the D5 guardrails, against the real modules and against
  deliberately broken modules in `terraform/fixtures/`, every security group and WAF
  description against the characters AWS accepts, and a public foreman's front door to
  each of its protections, reading the modules' blocks. Running the modules
  with the managed Terraform is `scripts/terraform-check.ts` (`just terraform-check`, in CI).
- `steps/` checks the install steps: one script per shell step in `INSTALL_STEPS`, `bash -n` and
  executable, no marker polling or v1 inputs, jq's re-evaluation markers, `packages.sh`'s
  pinned tools (each installed through its one checked installer, from its pinned URL,
  checksum before install, skipped at its pin), and the plugin manifest passing the native
  TypeScript validator, and that the Claude Code pin is one the Paseo pin's agent tools accept
  (the two move together). It also scans the whole worker path, from the workers
  stage to the steps, for SSM. The Paseo programs in `control-plane/` it checks parse, are
  executable and name no v1 paths or markers, that `setup-host.sh` hands the worker's
  addresses and the password hash (never as an argument) to `paseo-config.sh`, whose own
  Python tests sit beside it, that `versions.env` names the Node.js floor and setup requires it
  and runs `node-floor.sh` before it changes anything, and that `paseo.service` starts the
  daemon directly, never with `PASEO_PASSWORD`, and only with a stored password.
- `bootstrap/` renders the worker user data with `support/templatefile.ts`, the subset of
  Terraform's `templatefile` it uses, through `support/user-data.ts`.
  `base-generation.test.ts` records the bootstrap's digest for each base generation, so a
  bootstrap change forces a decision about `RELEASE_COMPATIBILITY`, and checks the shipped
  declaration against package.json's version (`RELEASE`): `base_generation_since` is never
  a later release.
- Running the bootstrap is `tests/bootstrap/`, not here.
