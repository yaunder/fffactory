# Plan: paseo-0-20-pin

- Slug: `paseo-0-20-pin`
- Level: L1 (typescript)
- Issue: [#169](https://github.com/yaunder/fffactory/issues/169)
- Created: 2026-12-09

## Phase 1 — Understanding

### Problem

Workers pin `@getpaseo/cli` 0.15.0 (`assets/steps/control-plane/versions.env`).
The latest release is 0.20.2 (npm, 2026-12-08, `engines.node >=22.16.0`). We
want the new pin for its fixes. We also need facts for the **MCP gateway**, a
later plan for an MCP server that fronts Paseo. People or the dispatcher would
use it to see why a dispatched agent is stuck and answer it:

- a pending permission (Bash and other tools),
- an `AskUserQuestion` prompt,
- a plain-text question asked at the end of a turn (`idle`).

The spike on 0.13.2 showed that a plain-text stop works end to end. A pending
permission or `AskUserQuestion` exposes no content (`permit ls` gives only the
options, or `description: "-"`), so answering one from outside would be blind.

### Who benefits

- Operators: workers run a current Paseo; fffactory's Paseo contracts are
  re-proved against it.
- The MCP gateway plan: it starts from tested answers about what a waiting
  agent exposes and how to answer it, not from guesses.

### This plan delivers

1. `versions.env` pins 0.20.2 with its registry integrity, and `just paseo-check`
   passes against it on Linux.
2. Every Paseo contract fffactory relies on is re-proved or updated in
   `control-plane.md`, `execution-backend.md`, `dispatch.md`,
   `dispatch-trigger.md` and `credential-delivery.md`. The tests and fixtures
   that name 0.15.0 now name the new pin.
3. `docs/research/paseo-0.20.x.md` answers #169's questions and the gateway's
   questions (see decisions), each with its exact command and output shape.
4. A release carries the pin, and the acceptance factory moves to it through
   `fffactory upgrade` and `apply`. No persisted-state migration is needed,
   or the migration is documented.

### Out of scope

- Designing or building the MCP gateway (its own plan, which uses the research
  note).
- Changing how dispatch or the busy rule treats a waiting agent, unless 0.20
  breaks a contract.
- Turning on 0.18.2's automatic deny for unattended runs. We only find out
  whether it applies to our launches.
- #128 (installing from release-shipped lockfiles).

### Constraints

- AGENTS.md: a factory changes only through the release its factory.json pins.
  The pin moves only through `fffactory upgrade`. Pushing a release tag is
  outward-facing and happens only on the user's request.
- 0.19 needs Node.js ≥22.16.0. AL2023's `nodejs22` is 22.23.4 today (checked
  on this host).
- 0.20 reserves `paseo.*` labels and adds caller-lineage rules on agent MCP
  tools. fffactory uses `factory-*` labels, and #164's boundary guard keeps
  Paseo's labels inside the adapter.
- The rollout is maintenance (`paseo-package`, `service-definition`). The
  pre-activation deferral holds it while agents are busy.

## Phase 2 — Architecture / Approach

Same shape as the 0.15.0 move (commit `25cf9e8`): research, then the pin, then
the specs and fixtures, with one source of evidence per claim. No domain change
is expected. If 0.20 breaks a contract the adapter relies on, the fix goes in
the adapter, and the domain stays as it is.

### Layer mapping

| Concern | Layer | Where |
| --- | --- | --- |
| The pin and its integrity | release asset (infrastructure) | `assets/steps/control-plane/versions.env` |
| Node.js floor guard (`PASEO_NODE_MIN`) | release asset | `assets/steps/control-plane/versions.env`, `setup-host.sh`; test in `tests/assets/steps/steps.test.ts` |
| Proving the pin's contracts | contract check | `tests/paseo/hash-only-daemon.sh` (`just paseo-check`) |
| Paseo's JSON shapes (`ls`, `agent inspect`, `run --no-wait`, `project`, `schedule`) | Paseo adapter (infrastructure, `src/host/…`) | fixtures in `tests/host/paseo-backend.test.ts`, `protocol-contract.test.ts`, `dispatcher.test.ts`; `assets/steps/dispatch/tests/test_dispatch_schedule.py` |
| The pinned CLI's top-level commands | boundary guard | `tests/execution-backend-boundary.test.ts` and the command list in `execution-backend.md` |
| Evergreen contracts | specs | `control-plane.md` §The Paseo pin and §Agent states, `execution-backend.md`, `dispatch.md`, `dispatch-trigger.md`, `credential-delivery.md` |
| Evidence and the answers about waiting agents | research | `docs/research/paseo-0.20.x.md` |

### Contracts to re-prove (from control-plane.md §The Paseo pin)

Hash-only auth and no `PASEO_PASSWORD` leak. The `/api/health` exemption and
the `Host` rule. `ls --global --background --json` with its five statuses and
paging. `agent inspect --json` with `Id` and `PendingPermissions`.
`run --no-wait --json --label`, and `ls --label`. `project ls/create`.
`daemon reload`. The startup rewrite to `closed`, with `resumeOnStartup` off
by default. Idle cleanup. The config keys the release merges, and the strict
`agents`/`daemon` objects. The speech switches. Schedule records. That the
provider launch passes no credentials. The `run --background` deprecation date.

0.20-specific risks to check: the reserved `paseo.*` labels against
`factory-*`. The caller-lineage rules against dispatch's launches. 0.19's
change that keeps clients from reading the daemon's state in the Paseo home
(the `local-credential` file and anything the release reads there). The
exact-dependency pins against `npm pack` and the integrity check.

### Questions the research note answers

The six questions in #169, plus the gateway's (see decisions.md): the answer
surface, and who may answer.

## Phase 3 — Path

1. **Research (no code changes).** Diff `@getpaseo/{cli,server,client,protocol}`
   from 0.15.0 to 0.20.2, and read the release notes from v0.16.0 to v0.20.2.
   Probe a throwaway 0.20.2 daemon (private `--home` and port) with a real
   Claude agent in three waits: a plain-text stop, `AskUserQuestion`, and a
   Bash permission. Draft `docs/research/paseo-0.20.x.md`: a verdict per
   contract, the behaviour changes, #169's six answers, and the gateway's two
   (answer surface, who may answer), each with its exact command and output
   shape. Output: the list of contracts that changed, which feeds steps 2 and 3.
   *Commit: the research note.*
2. **Node.js floor guard (red, then green).** Spec entry in `control-plane.md`
   §The Paseo pin. A failing steps test: setup refuses Node.js below
   `PASEO_NODE_MIN` and names both versions. Then `versions.env` gains
   `PASEO_NODE_MIN=22.16.0` and `setup-host.sh` checks it before download.
   This step does not depend on the pin.
   *Commit: the guard.*
3. **Move the pin.** `versions.env` takes 0.20.2 and its integrity. Run
   `just paseo-check` and adapt the script only where 0.20 changed a command,
   a flag or the config. For each shape that changed: update the adapter
   fixture to 0.20.2's output, watch the adapter test fail, then fix the
   adapter. Fixtures that didn't change only get their version renamed.
   Refresh the boundary guard's list of top-level commands from 0.20.2's
   `createCli`, in both the test and `execution-backend.md`. The specs name
   0.20.2 where they name 0.15.0 today and record the behaviour changes
   (`control-plane.md`, `execution-backend.md`, `dispatch.md`,
   `dispatch-trigger.md`, `credential-delivery.md`, `tests/host/CLAUDE.md`).
   *Commit: the pin, with its specs and fixtures.*
4. **Gate and PR.** Run `just check-all`, `just paseo-check` on Linux, and
   `just bootstrap-test` if setup changed. Self-review. One PR (steps 1 to 3)
   that references #169 but does not close it.
5. **Release and acceptance (operational).** The user cuts the release; pushing
   the tag is outward-facing and happens only on request. On the acceptance
   factory, the new release runs `fffactory upgrade`, then `plan` and `apply`.
   Record the result in the research note: no migration, or the migration
   needed. That is a small docs PR that closes #169.

Dependencies: 1 → 3 (research finds what changed). 2 is independent and may
land first. 3 → 4 → 5.

