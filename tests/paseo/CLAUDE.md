# tests/paseo: the pinned Paseo against what fffactory writes

`hash-only-daemon.sh` (`just paseo-check`) runs the real Paseo pinned in
`assets/steps/control-plane/versions.env` against the password hash fffactory writes, the
merged speech switches, the `paseo run` flags whose requests the foreman's launch makes
(`docs/specs/execution-backend.md` §The same launch as `paseo run`) and the `ls` flags of the
Paseo adapter's runs (`src/host/paseo-backend.ts`), the `ls` rows and `agent inspect` fields the worker's agent
adapter reads, the labels 0.20's rows print, the `project ls` and `project create` behavior
repository registration relies on, and that it launches an agent on the Claude Code pinned in
`assets/steps/versions.env` (`docs/specs/control-plane.md` §The Paseo pin, §Agent states). It
downloads the package, so neither `bun test` nor `just check-all` runs it; run it whenever the
pin, the unit, the config merge, the hashing, the launch's flags, what its run
adapter (`paseoRuns`) reads, the Paseo project commands fffactory uses or the Claude Code pin
change. Never by `bun test`: `hash-main.ts` is its helper, not a test.

- Use the real programs: the hash from `workerControlPlane`'s install (`hash-main.ts`), the merge
  by `paseo-config.sh` handed the hash as `setup-host.sh` hands it, the daemon started by
  `paseo.service`'s own `ExecStartPre` and `ExecStart`, and CLI calls through `paseo-auth.sh`.
  Stand in only for AWS (`aws-right`, `aws-wrong`) and the provider (`claude`), which reports
  the pinned Claude Code's version, since Paseo checks it before every launch, and records the
  launch's environment apart from that check's.
- Never touch this machine's Paseo: npm runs with a private `HOME`, cache and prefix and
  `--ignore-scripts`; the daemon runs in `unshare --user --net --pid`, loopback only, every
  process under `env -i`, so a worker's own `PASEO_PASSWORD` or `PASEO_HOME` never reaches it
  and no daemon or agent outlives the check, even when it fails.
- Shellcheck-clean (CI checks it).
