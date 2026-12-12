# Paseo 0.15.0 → 0.20.2 against fffactory's contracts, and what a waiting agent shows

Date: 2026-12-09. Re-checks every contract of
[control-plane §The Paseo pin](../specs/control-plane.md#the-paseo-pin) and
[§Agent states](../specs/control-plane.md#agent-states) before moving the pin from
0.15.0 to the latest 0.20.x, and answers
[#169](https://github.com/yaunder/fffactory/issues/169)'s questions about a waiting
agent ([#171](https://github.com/yaunder/fffactory/issues/171)). The specs do not change
here: task 3 turns each verdict into a test, a `just paseo-check` step or a spec edit.

**0.20.2 is the latest 0.20.x.** On 2026-12-09, `npm view @getpaseo/cli versions` ends at
0.20.2 (published 2026-12-08T03:24Z); no 0.20.3 exists. Its registry integrity is
`sha512-KomWmO3EduM9sb1zQg70WIz/EScGAVKrH/1b2jnCF67eaLimzQ5qmcWNmMESsrG6s0SAtUGiPiIxr4eKT/U5xA==`.
0.20.3 shipped later that day, and task 3 pinned it: see
[0.20.3, pinned in its place](#0203-pinned-in-its-place).

Sources:

- `npm pack @getpaseo/{cli,server,client,protocol}` at 0.15.0 and 0.20.2, unpacked and
  diffed. `S` below is `@getpaseo/server`'s `dist/server/server/` at 0.20.2, `P` is
  `@getpaseo/protocol`'s `dist/`. The 0.20.2 CLI is minified, code-split chunks in
  `dist/chunks/`, each mostly one line. `C` below is that directory, cited by file, not
  by line.
- Release notes: `gh release view vX -R getpaseo/paseo` for every release from v0.15.1 to
  v0.20.2, betas included.
- A live probe of 0.20.2 on Linux (Node.js 22.23.4) with real Claude Code agents, below.
  Every command and output in this note comes from it unless a source line is cited.
- `just paseo-check` was not run against 0.20.2. It needs the pin moved, which is task 3.

## How the probe ran

The host was a factory worker whose own daemon (Paseo 0.13.2, home
`/home/factory/.paseo`) ran the agent doing this research. The probe never addressed that
daemon or read its home:

- `npm install -g --prefix "$S/prefix"` of the packed 0.20.2 CLI into a fresh
  `mktemp -d /tmp/paseo-020-probe.XXXX` (`$S`).
- `$S/home/config.json` held what `paseo-config.sh` merges: `daemon.listen`
  `127.0.0.1:17867` (a port checked free), `daemon.relay.enabled` false, two
  `daemon.hostnames`, a bcrypt hash at cost 12 in `daemon.auth.password`, and dictation and
  voice mode off. The password was random, kept in a mode 0600 file, and never printed.
- The daemon ran as `paseo.service` runs it: `env -i HOME=/home/factory PASEO_HOME=$S/home
  PATH=$S/bin:/usr/bin:/bin $S/prefix/bin/paseo daemon run --home $S/home`. `$S/bin` held
  only `claude` (the worker's Claude Code 2.1.302) and the 0.20.2 `paseo`, so no agent could
  reach the worker's own `paseo`.
- Every CLI call ran under `env -i` with `PASEO_HOME=$S/home`, the password in
  `PASEO_PASSWORD` and an explicit `--host 127.0.0.1:17867`. Agents ran in a scratch Git
  repository, `$S/work/repo`. The probe's own `PASEO_AGENT_ID` and `PASEO_HOME` were never
  passed on.
- Claude agents authenticated with the worker's existing Claude login, which the probe never
  read or printed.
- The non-agent client was a Node.js script importing the installed `@getpaseo/client`
  (`createPaseoClient({url: "ws://127.0.0.1:17867/ws", password})`), with the password read
  from the 0600 file.

## Verdict

Most contracts fffactory relies on hold in 0.20.2. Two changes block the move as it stands,
and several shapes changed.

**Blockers for task 3:**

1. **Claude Code 2.1.326 or later, or Paseo's agent tools turned off.** 0.20.2 gives every
   agent Paseo's MCP tools by default (`daemon.tools.enabled`, default true; 0.15.0's
   `daemon.mcp.injectIntoAgents` defaulted to false). A Claude session with MCP servers
   needs Claude Code 2.1.326 (`S/agent/providers/claude/model-manifest.js:318`, checked at
   `claude/agent.js:1408-1414,3491-3501`; 0.20.0, getpaseo/paseo#11911). The worker pins
   Claude Code 2.1.302 (`assets/steps/versions.env`), so under the merged config every
   Claude agent failed its first turn. `ls` read `error`, and `logs --json` showed:

   ```json
   {"type":"assistant_message","text":"[System Error] Update Claude Code to 2.1.326 or later to use MCP servers with Paseo (found 2.1.302)."}
   ```

   With `daemon.tools.enabled: false` merged and applied by `paseo reload` (no restart),
   agents ran normally. npm's latest Claude Code is 2.1.337. Either fix works:
   - raise the Claude Code pin to 2.1.326 or later; or
   - merge the tools switch off. `daemon.tools` is unknown to 0.15.0's strict `daemon`
     object and stops a 0.15.0 daemon. The legacy `daemon.mcp.injectIntoAgents: false`
     has the same effect and both versions accept it, but it is marked
     `COMPAT(legacyToolsConfig) ... remove after 2027-06-01` (`S/persisted-config.js:240`,
     `S/config.js:335-344`).
2. **Node.js 22.16.0.** cli and server declare `engines.node ">=22.16.0"`. The daemon
   opens `$PASEO_HOME/paseo.db` with `node:sqlite` and fails on an older Node.js
   (`S/database/internal/daemon-database.js:126-141`). The worker's `/usr/bin/node-22` is
   22.23.4, so it meets the floor (task 2's guard).

**Holds**, from the probe unless a source line is cited:

| Contract | Verdict | Evidence |
| --- | --- | --- |
| Hash-only auth: right password connects, wrong is `AUTH_FAILED`, none refused | Holds | Right: `ls --global --background --json` printed `[]`. Wrong: exit 1, `{"error":{"code":"AUTH_FAILED","message":"Cannot connect to daemon at 127.0.0.1:17867: Incorrect password",...}}`. None, from a home without `local-credential`: exit 1, `AUTH_REQUIRED`, `Password required`. HTTP `GET /api/agents` without a password: `401`. |
| `PASEO_PASSWORD` in the environment overrides `config.json` | Holds | `S/config.js:300-308`. It also sets `managedByEnv`, which refuses live password changes. |
| No `PASEO_PASSWORD` in agents | Holds | An agent's `env` names were the daemon's environment plus `PASEO_AGENT_ID`, `PASEO_AGENT_CWD`, `PASEO_HOME`, `PASEO_WORKSPACE_ID` and Claude Code's own; no `PASEO_PASSWORD`. Nothing in 0.20.2 injects one (`S/agent/agent-manager.js:298-306`). |
| `local-credential` | Holds | Still written (`$S/home/local-credential`, mode 0600). A CLI with `PASEO_HOME` set to the daemon's home and no `PASEO_PASSWORD` connected, as specified. `S/local-credential.js` is byte-identical to 0.15.0. |
| `GET /api/health` without a password | Holds | `200 {"status":"ok","timestamp":"..."}`. |
| `Host` rule | Holds | `/api/health` with `Host:` `127.0.0.1:17867`, `localhost:17867`, `probe-host:17867` (listed) and `10.1.2.3:17867`: `200`. `evil.example:17867`: `403 {"error":"Invalid Host header"}`, on `/ws` too. `S/hostnames.js` is byte-identical. |
| `ls --global --background --json`: every non-archived agent, `id`, the five statuses, paging | Holds, **shape grew** | Statuses `initializing`, `running`, `idle`, `error` and `closed` are unchanged (`P/agent-lifecycle.js`). Rows now also carry `labels`. See [Changed shapes](#changed-contracts-and-shapes). Paging, from source: `ls` (`C/chunk-6IHMW6RH.js`) calls a loop in `C/chunk-L3NBVGLH.js` that asks for `page:{limit:200,cursor}` until `pageInfo.nextCursor` is empty. Not probed past 200 agents. |
| `ls --global` and `--background` | Holds (source) | `--background` sets `includeBackground`; without it the daemon hides background agents and every agent in a background workspace (`S/agent/directory.js:52-93`). Without `--global` the CLI sends `scope:"active"`, and the daemon keeps only non-archived agents of active workspaces (`C/chunk-6IHMW6RH.js`, `S/session.js:4829-4834`). No background workspace was probed. |
| `ls --label k=v` keeps agents carrying every label | Holds | `--label factory-dispatch=true --label factory-lane=issue --label factory-issue=12` listed the one agent; `--label factory-issue=999` printed `[]`. |
| `agent inspect ID --json`: `Id`, `PendingPermissions` array | Holds | Same keys as 0.15.0. Each pending element is still only `{"id":"permission-…","tool":"Bash"}`. |
| `run --no-wait --json --label k=v` prints `agentId` on stdout | Holds | stdout: `{"agentId":"24a95a55-…","status":"running","provider":"claude","cwd":"…","title":"…"}`. stderr: `Created workspace wks_… - main` and a `Tip:` line. The ID is a UUID, which `AGENT_ID` accepts. |
| `run --background` deprecated alias | Holds | Exit 0, same JSON on stdout. stderr: `Warning: --background (-d) is deprecated. Use --no-wait instead.` The 2027-04-01 removal date was a source comment in 0.15.0 and cannot be read from 0.20.2's minified chunks. |
| dispatch's `run` flags | Hold | `--new-workspace worktree --worktree-mode branch-off --new-branch --base --cwd --provider P/M --mode` are all in `run --help`. Only `--base`'s help changed: "A bare branch resolves remote-first; use refs/heads/<name> for local commits". Worktree launches were not probed. |
| `project ls --json` / `project create DIR --json` | Holds | `{"projectId":"prj_e7d4b1a8b2dcec66","name":"repo","kind":"git","path":"/tmp/paseo-020-probe.sMMn/work/repo"}`. A second `create` gave the same `projectId`. A missing directory: exit 1, empty stdout, stderr `{"error":{"code":"PROJECT_CREATE_FAILED","message":"Directory not found: …"}}`. Still no `archive` subcommand: `project` has `create`, `ls`, `rename` and `delete`. `ls` still omits archived projects (source: `S/session.js:5758-5762` drops any with `archivedAt`; not probed, as the CLI cannot archive one). A `run` in an unregistered checkout registers it as a project. |
| `daemon reload` | Holds, **output grew** | Prints `{"restartCommand":…,"appliedPaths":["daemon.tools.enabled"],"restartRequiredPaths":[],"overrideControlledPaths":[]}`. It now also applies `daemon.listen` and `daemon.auth.password` live (`S/daemon-config-store.js:551-623`). Top-level `paseo reload` is the same command. |
| Startup rewrite of `running`/`initializing` to `closed`; `resumeOnStartup` default false | Holds | See [Restart](#restart-and-idle-cleanup-observed). `S/agent/restart-recovery/index.js:16-37`, before `listen`. `S/config.js:580`. |
| Idle cleanup: one hour `idle`, then stored `closed` | Holds | See [Restart](#restart-and-idle-cleanup-observed). `S/agent/idle-runtime-cleanup/index.js` is byte-identical: `IDLE_PERIOD_MS = 60 * 60000`, hardcoded, swept every 60 s. No setting lowers it. |
| Merged config keys, strict `agents` and `daemon` | Hold | The merged config loaded unchanged and the daemon never rewrote it. Root, `daemon` and `agents` are still strict (`S/persisted-config.js:225-366`). `version: 1` and the bcrypt regex are unchanged. There are no new required keys. |
| Speech switches | Hold | With both off, the daemon logged `Speech provider reconciliation completed` and made no `models/` directory. Dictation still defaults to on (`S/speech/speech-config-resolver.js:37-38`), so the merge stays needed. |
| Schedule records | Hold | See [the schedule probe](#question-6-the-specs-other-paseo-behaviour). Records are still `$PASEO_HOME/schedules/<id>.json`. Run history is still unbounded (`S/schedule/service.js:689,700`). |
| Provider launch and credentials ([credential delivery](../specs/credential-delivery.md)) | Holds, apart from blocker 1 | Claude still runs through the Agent SDK (0.3.246 → 0.3.326) with `settingSources` `user,project,local` (`S/agent/providers/claude/agent.js:56-60,3467`). It gets the daemon's whole environment plus `CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS=1`. Codex is still one `codex app-server` per agent. Agents authenticated with the worker's existing login, with no onboarding or trust prompt. Paseo does nothing with `apiKeyHelper` itself. |
| Persisted state from 0.15.0 | Holds (source) | Agent records gain only optional fields. `projects.json`, `workspaces.json` and schedules keep their paths. The new `paseo.db` (timelines and the message queue) starts empty and imports nothing. 0.15.0 never reads `paseo.db`, so returning to it loses only those timelines. A merged `daemon.tools` would stop it, as above. Not proved on a real 0.15.0 home; the acceptance upgrade proves it. |

## 0.20-specific risks

- **Reserved `paseo.*` labels.** The rule is `key.trim().toLowerCase().startsWith("paseo.")`,
  on keys only, and only for agent callers of Paseo's MCP tools `create_agent` and
  `update_agent` (`S/agent/agent-caller-policy.js:5-8,102-109`). A violation says `Agent
  callers cannot write reserved Paseo labels: <keys>`. The CLI path is not checked:
  `run --label paseo.probe=x` succeeded and `ls --label paseo.probe=x` listed the agent.
  `factory-*` labels are unaffected everywhere. Paseo sets `paseo.parent-agent-id` itself
  on a child agent.
- **Caller lineage and dispatch's launches.** Lineage gates only agent MCP tools.
  `respond_to_permission` answers only for a descendant: self gets `Agent <id> cannot
  respond to permissions for itself`, an unrelated agent `...target must be a descendant
  agent`. `list_pending_permissions` is filtered to descendants. Mode escalation is capped
  at the caller's own (`S/agent/tools/paseo-tools.js:1343,1608,1868,2757,2776-2781,2808`).
  The CLI is not gated. But a `paseo run` with `PASEO_AGENT_ID` set still makes a *child*:
  with `PASEO_AGENT_ID=<agent A>` the new agent read `"ParentAgentId":"f1b8ccb7-…"` and the
  label `paseo.parent-agent-id`, and without it `"ParentAgentId":null`. Idle cleanup closes
  a parent and its children as one family (`S/agent/idle-runtime-cleanup/index.js`). A
  schedule's run agent is archived when its run ends (observed: `"Status":"closed",
  "Archived":true`). So dispatch must keep stripping `PASEO_AGENT_ID` and
  `PASEO_WORKSPACE_ID`, as it does, or its runs would hang off the scheduled agent.
- **0.19's daemon-state guard** (getpaseo/paseo#11452, `S/daemon-state-guard.js:5-41`). It
  refuses a *client's* file RPCs that read `local-credential*`, `daemon-keypair.json`,
  `hub-*`, `hosts.json` and `terminal-worker/` from the Paseo home. It changes nothing the
  CLI reads from disk: `paseo.pid` for the listen address, `local-credential`, and
  `config.json` only for `daemon status`, `daemon config` and an offline `set-password`.
  `paseo-auth.sh` always sends `PASEO_PASSWORD` and was not affected: password calls
  connected.
- **Exact dependency pins** (0.20.0, getpaseo/paseo#12113). Every caret range in cli and
  server is now an exact version. There are no install scripts in any of the four
  packages, and native dependencies are unchanged (`node-pty`, `sherpa-onnx-node`). `npm
  pack` plus the integrity check plus `npm install -g --prefix` worked as setup does it,
  with the integrity above.
- **Top-level CLI commands: none new, none removed.** 0.20.2's command table
  (`C/chunk-OBNQVKU5.js`, an array of `{name,args,description,load}` entries) and its
  `paseo --help` list exactly the boundary guard's `COMMANDS`
  (`tests/execution-backend-boundary.test.ts`):
  `host`, `ls`, `run`, `import`, `clone`, `attach`, `logs`, `stop`, `delete`, `send`,
  `inspect`, `wait`, `archive`, `onboard`, `start`, `hooks`, `status`, `restart`, `reload`,
  `pair`, `agent`, `daemon`, `hub`, `terminal`, `script`, `schedule`, `heartbeat`, `permit`,
  `provider`, `usage`, `plugin`, `speech`, `project`, `workspace`, plus `worktree`, which
  the table marks `hidden:!0` and `--help` leaves out. 0.15.0's `paseo --help` lists the
  same set.

## Behaviour changes from 0.15.0 to 0.20.2

- **Agent tools on by default (0.19.0, getpaseo/paseo#11189).** See blocker 1. 0.18.2
  still defaulted `daemon.mcp.injectIntoAgents` to false (its `config.js:350`). The
  `COMPAT(legacyToolsConfig): added in v0.18.2` comment dates the legacy key's shim, not
  the default. `daemon.tools.enabled` also reloads live.
- **Built-in plugins.** The daemon loads about twenty built-in plugins at start (for
  example `claude-usage-source`, `codex-usage-source` and `cloudflared-tunnel`). It
  refreshes provider model lists every 30 minutes by spawning the provider CLIs
  (`S/agent/provider-refresh-schedule.js`).
- **New state in the home:** `paseo.db` with `-wal`/`-shm`, plus `agent-requests/`,
  `creations/`, `runtime/` and `daemon-keypair.json`. Node.js prints `ExperimentalWarning:
  SQLite is an experimental feature` on the daemon's stderr.
- **A shared password-attempt limiter** (`S/auth/password-attempt-limiter.js`). After three
  free failures, attempts are delayed 500 ms, doubling up to 5 s, across every client. A
  full queue answers HTTP `429` and closes WebSocket `1013`. Repeated wrong passwords on a
  worker slow the right one that follows.
- **Live passwords (0.20.0).** `daemon reload` and `daemon set-password` apply a password
  without a restart, and password-authenticated sessions are dropped when it changes.
  `set-password` is still bcryptjs at cost 12 and still needs a terminal.
- **`send`.** `--behavior queue|steer|interrupt`; a person interrupts by default and an
  agent steers. `--no-wait --json` prints `{"agentId":…,"status":"sent"|"queued",…}`.
  Without `--no-wait` it waits and prints `"status":"completed"` or `"permission"`. Sends
  from an agent no longer clear the recipient's pending permissions.
- **Each `run` without `--workspace` creates a workspace** (`Created workspace wks_… -
  main` on stderr), even in the same checkout.
- **Schedules** gain `--archive-on-finish` and `ls --all`. Schedule IDs must match
  `^[a-zA-Z0-9_-]+$`. Without `--all`, `ls` still lists only new-agent schedules, as 0.15.0
  did, now saying on stderr how many it hid in table output (not with `--json`); `inspect`,
  `update`, `pause`, `resume`, `logs` and `run-once` still refuse any other with
  `Schedule not found`, and only `delete` takes one.
- **Claude's Bypass mode** approves ask rules and hook asks, but keeps questions and plan
  review interactive (0.16.0, getpaseo/paseo#9760).
- **Allow-always writes to the checkout.** Answering a Bash prompt with its `addRules`
  suggestion wrote `<cwd>/.claude/settings.local.json` holding `"Bash(touch second.txt &&
  echo second)"`. In a dispatched worktree that is an untracked file in the work.

## #169's six questions

The three waiting agents were launched with:

```sh
paseo run --no-wait --json --provider claude/claude-sonnet-5 --mode default \
  --cwd "$S/work/repo" --title probe-text|probe-ask|probe-bash \
  --label factory-dispatch=true --label factory-repository=probe --label factory-lane=issue \
  --label factory-dispatched-at=20261209T0500Z --label factory-issue=N "<prompt>"
```

The prompts were: ask red or blue in plain text and end the turn; ask with the
`AskUserQuestion` tool, options Red and Blue; run `touch probe-bash-ok.txt && echo created`
with Bash. `default` is Claude's "Always Ask" mode.

| How it waited | `ls --json` `status` | `agent inspect` `PendingPermissions` | `permit ls --json` |
| --- | --- | --- | --- |
| Plain-text question | `idle` | `[]` | nothing |
| `AskUserQuestion` | `running` | `[{"id":"permission-06032159-…","tool":"AskUserQuestion"}]` | `{"id":"permission-06032159-…","agentId":"2ece4c07-…","agentShortId":"2ece4c0","name":"AskUserQuestion","description":"Red / Blue"}` |
| Bash permission | `running` | `[{"id":"permission-12f606a2-…","tool":"Bash"}]` | `{"id":"permission-12f606a2-…","agentId":"641d9e72-…","agentShortId":"641d9e7","name":"Bash","description":"-"}` |

### Question 1: does `permit ls --json` or `agent inspect --json` carry a pending permission's input?

**No, neither does.** Both are as in 0.13.2 (above): a name, an ID, and for
`AskUserQuestion` the options joined as `description`. The CLI drops the rest of the
daemon's request (`permit ls`'s `description` is `description ?? title ?? "-"`).

Two other surfaces carry it.

**`paseo logs ID --json`** shows the waiting tool call with its whole input:

```json
{"type":"tool_call","callId":"toolu_01MaiokebAZGqpu9niozfjCm","name":"Bash","detail":{"type":"shell","command":"touch probe-bash-ok.txt && echo created"},"status":"running","error":null}
{"type":"tool_call","callId":"toolu_019o2tfzhk9oPyiff8hxfkUE","name":"AskUserQuestion","detail":{"type":"unknown","input":{"questions":[{"question":"Which colour do you prefer?","header":"Colour","options":[{"label":"Red","description":"You prefer red."},{"label":"Blue","description":"You prefer blue."}],"multiSelect":false}]},"output":null},"status":"running","error":null}
```

**The daemon's agent snapshot through `@getpaseo/client`** (`agent.pendingPermissions`)
carries the full request (`P` `AgentPermissionRequest`). For the Bash prompt:

```json
{
  "id": "permission-12f606a2-4114-4ae3-8fb1-a099f851ace7",
  "provider": "claude",
  "name": "Bash",
  "kind": "tool",
  "input": {"command": "touch probe-bash-ok.txt && echo created", "description": "Create probe-bash-ok.txt file"},
  "detail": {"type": "shell", "command": "touch probe-bash-ok.txt && echo created"},
  "suggestions": [
    {"type": "addRules", "rules": [{"toolName": "Bash", "ruleContent": "touch probe-bash-ok.txt && echo created"}], "behavior": "allow", "destination": "localSettings"},
    {"type": "addDirectories", "directories": ["/tmp/paseo-020-probe.sMMn/work/repo"], "destination": "session"},
    {"type": "setMode", "mode": "acceptEdits", "destination": "session"}
  ],
  "metadata": {"toolUseId": "toolu_01MaiokebAZGqpu9niozfjCm"}
}
```

For `AskUserQuestion` it carries `"kind":"question"`, `"title":"Which colour do you
prefer?"`, `"description":"Red / Blue"` and `input.questions[]` with each option's `label`
and `description`, `multiSelect`, and `allowOther: true`.

The provider's reason is the request's `description`, which 0.20.2 fills from the Agent
SDK's `decisionReason` (`S/agent/providers/claude/agent.js:2031`). This Bash prompt had
none: `input.description` is Claude's own summary of the command, not a reason. A prompt
with a `decisionReason`, from an ask rule or a hook, was not probed.

The snapshot also has `requiresAttention` and `attentionReason`. Every idle agent read
`true`/`"finished"` and every errored one `true`/`"error"`, so they do not tell a plain-text
question from a finished turn.

### Question 2: does `paseo logs ID --json` return JSON?

**Yes** (0.13.2 and 0.15.0 printed text; getpaseo/paseo#8589). Without `-f` it prints one
object, `{"agentId":"<full id>","items":[…]}`. With `-f --json` it prints one item per line.
Observed item types:

- `{"type":"user_message","text":…,"messageId":…,"clientMessageId"?:…}`
- `{"type":"assistant_message","text":…,"messageId":…}`
- `{"type":"tool_call","callId":…,"name":…,"detail":{…},"status":"running"|"completed"|"failed"|"canceled","error":null|{…}}`

`detail` is `{"type":"shell","command":…,"output"?:…}` for Bash, `{"type":"unknown","input":…,
"output":null}` for a waiting `AskUserQuestion`, and `{"type":"plain_text","label":…,"text":…}`
once it is answered. A failed call's `error` is `{"type":"tool_result","content":…,
"is_error":true,"tool_use_id":…}`. A call cut off by a restart reads `"canceled"` with
`"error":null` ([Restart](#restart-and-idle-cleanup-observed); `P/messages.js:577-598`).
The protocol also defines `reasoning`, `todo`, `error`, `notification`, `compaction`,
`plugin` and `provider_switch` (`P/messages.js:608-675`).

`--filter tools|text|errors|permissions` and `--tail N` work. `--tail` applies after the
filter. `paseo logs ID --json --filter text --tail 1` gives the plain-text question:

```json
{"agentId":"f1b8ccb7-…","items":[{"type":"assistant_message","text":"Do you prefer red or blue?","messageId":"msg_011ChqYajPSbGiYbu1cD8f7x"}]}
```

`--filter permissions` printed `"items":[]` while the Bash prompt was pending, so it is not a
way to read prompts.

### Question 3: does `paseo send` resume an agent that idle cleanup closed, in the same session?

**Yes. Observed after a real idle cleanup, not a simulated one.** The threshold cannot be
lowered, so the probe waited the hour:

1. `probe-idle-cleanup` (`f1dd344a-…`) answered `PINEAPPLE-42` and went `idle` at
   04:47:00Z.
2. At 05:47:13Z the daemon logged `{"msg":"Collected idle agent runtime","agentId":"f1dd344a-…","provider":"claude"}`.
   `ls --global --background --json` then read `"status":"closed","archivedAt":null`, and
   `agent inspect` read `"Status":"closed","Archived":false`.
3. Its snapshot through the client held
   `"persistence":{"provider":"claude","sessionId":"e59b6cdf-09de-4180-8ca1-d710c3bac26c",…}`.
4. `paseo send f1dd344a-… "What exact word did you reply with in your previous turn? Reply
   with only that word." --json` printed `{"agentId":…,"status":"completed","message":"Agent
   completed processing the message"}`.
5. The agent answered `PINEAPPLE-42`, read `idle`, and kept the same `sessionId`. `logs
   --json` shows one timeline: the first prompt, `PINEAPPLE-42`, the new prompt, and
   `PINEAPPLE-42`.

The path is `ensureAgentLoaded` → `resumeAgentFromPersistence` with the record's provider
session (`S/agent/agent-loading.js:54-105`), as in 0.15.0. A send also unarchives an archived
agent (`S/agent/agent-prompt.js:249-325`). A restart-closed agent resumes the same way
([below](#restart-and-idle-cleanup-observed)).

### Question 4: is 0.18.2's automatic deny available to `paseo run` launches?

**No.** It fires only when the agent or an ancestor has `owner.kind === "daemon"`, which
only Hub daemon executions set (`S/agent/agent-manager.js:5310-5325`,
`S/agent/unattended-permission-policy.js:13-28`, `S/hub/daemon-executions.js:233-240`). No
`run` flag, mode or config key enables it, and `run --help` has none. When it fires, the
agent's tool call is denied with this message:

> This is an unattended automated run with no person present to approve tool permissions
> or interactive prompts. Rewrite or replace the command so it runs without requiring
> approval (for example, avoid wildcard deletes like `rm -rf ./*` or interactive prompts)
> and continue.

That message is from source; it was not observed, because no Hub was set up. A schedule's
run that waits on a permission fails instead, with `Scheduled agent <id> is waiting for
permission` (`S/schedule/service.js`). An agent from `paseo run` waits for a person, as
observed above.

### Question 5: does the worker's Node.js meet 0.19's 22.16.0 floor?

**Yes.** On this worker, `fff-r29c2un6-builder-1`, the acceptance worker that still runs
Paseo 0.13.2: `/usr/bin/node-22 --version` printed `v22.23.4`. `/usr/bin/npm-22` is npm
10.9.9, whose shebang is `#!/usr/bin/node-22`, and `/usr/bin/node` resolves to
`/usr/bin/node-22`. The 0.20.2 daemon ran on it.

### Question 6: the specs' other Paseo behaviour

- **`factory-*` labels.** `run --label factory-dispatch=true --label factory-repository=probe
  --label factory-lane=issue --label factory-issue=12 --label
  factory-dispatched-at=20261209T0500Z` was accepted. `ls` now prints the labels:
  `"labels":{"factory-dispatch":"true","factory-repository":"probe","factory-lane":"issue","factory-dispatched-at":"20261209T0500Z","factory-issue":"12"}`.
- **`ls --label`, `run --no-wait` and the statuses:** see [Verdict](#verdict). Observed
  statuses were `running` (working, or waiting on a permission), `idle`, `error` and
  `closed`. `initializing` was only seen while waiting for launches to settle.
- **Schedule.** The reconciler's sequence ran against 0.20.2:
  `schedule create --cron "0 0 1 1 *" --timezone UTC --name factory-dispatch --provider
  claude/claude-sonnet-5 --mode bypassPermissions --cwd "$S/work/repo" --max-runs 5 "<prompt>"
  --json`, then `schedule pause`, then `schedule update ID --cron … --timezone … --name …
  --prompt … --provider … --mode … --cwd … --no-max-runs --no-expires-in --json`, then
  `schedule resume`. `ls`, `create`, `pause` and `resume` print the short row
  `{"id":"69aaa227","name":"factory-dispatch","cadence":"cron:0 0 1 1 * (UTC)","target":"new-agent:claude/claude-sonnet-5","status":"active","nextRunAt":…,"lastRunAt":null}`.
  `inspect` and `update` print the full record the reconciler compares:

  ```json
  {"id":"69aaa227","name":"factory-dispatch","prompt":"Probe schedule prompt 2",
   "cadence":{"type":"cron","expression":"0 0 2 1 *","timezone":"UTC"},
   "target":{"type":"new-agent","config":{"provider":"claude","cwd":"…","modeId":"bypassPermissions","model":"claude-sonnet-5"}},
   "status":"active","createdAt":…,"updatedAt":…,"nextRunAt":…,"lastRunAt":null,"pausedAt":null,
   "expiresAt":null,"maxRuns":null,"runs":[]}
  ```

  The flags cleared `maxRuns`, and `thinkingOptionId` is absent, so it reads `null`. One
  `schedule run-once` added a run
  `{"id":…,"scheduledFor":…,"startedAt":…,"endedAt":…,"status":"succeeded","agentId":…,"workspaceId":…,"output":…,"error":null}`.
  Its agent was then `closed` and archived, so a bare `ls` no longer lists it.
- **Merged config keys:** see [Verdict](#verdict).

## The MCP gateway's two questions

**Later direction:** [decision 0003](../decisions/0003-factory-foreman.md) makes this
gateway the [factory foreman's MCP surface](../designs/factory-foreman.md#the-mcp-surface)
rather than a second central service. The findings below are unchanged.

### How an answer is sent

| Wait | CLI | `@getpaseo/client` | What the agent received |
| --- | --- | --- | --- |
| Plain-text question (`idle`) | `paseo send ID "Blue." --json` waits and prints `{"agentId":…,"status":"completed",…}`; `--no-wait` prints `"status":"sent"` | `client.agents.ref(id).send("Dogs.")` | A `user_message` in the same session. It answered `Got it — blue.` and then `Got it — dogs.` |
| `AskUserQuestion`, structured | `paseo permit allow ID REQ --input '<the request's input plus {"answers":{"Which colour do you prefer?":"Blue"}}>' --json` prints `[{"requestId":…,"agentId":…,"agentShortId":…,"name":"AskUserQuestion","result":"allowed"}]` | `respondToPermission({requestId, response:{behavior:"allow", updatedInput:{…input, answers:{"Which do you prefer?":"Cats"}}}})`, sent to a second agent whose own question read `Which do you prefer?` | The tool succeeded with `{"type":"plain_text","label":"Which colour do you prefer?","text":"Which colour do you prefer?\nBlue"}`. It answered `You chose Blue.` The second agent answered `You chose Cats.` Each answer was keyed by its own agent's question. |
| `AskUserQuestion`, `deny --message` | `paseo permit deny ID REQ --message "Coffee" --json` prints `"result":"denied"` | `{behavior:"deny", message}` | The tool *failed*, with `"content":"Coffee","is_error":true`. The agent distrusted it: "That result came back as an error … Could you confirm: did you pick Coffee, or did something go wrong on your end?" |
| Bash, once | `paseo permit allow ID REQ --json` prints `"result":"allowed"` | `{behavior:"allow"}` | The command ran (`"output":"created"`) |
| Bash, allow always | Not possible: `permit allow` has only `--all` and `--input` | `{behavior:"allow", updatedPermissions:[<the request's addRules suggestion>]}` | The command ran, and the rule was written to `<cwd>/.claude/settings.local.json`. The same command asked again in the same session's next turn, so the rule did not stop that prompt. |
| Bash, deny | `paseo permit deny ID REQ --message "Denied by probe: do not create files." --json` | `{behavior:"deny", message, interrupt?}` | The tool failed with that message, and the agent reported the denial |

So **an `AskUserQuestion` takes the chosen option** as `updatedInput.answers`, keyed by the
question's full text or its `header`, with the option's label as the value. An allow
without `answers` is refused and stays pending, with `question_answer_required`
(`S/agent/providers/claude/agent.js:152-170`), so `permit allow --all` cannot answer a
question. **A Bash approval can carry "allow always"**, but only through the daemon API's
`updatedPermissions`: echo one of the request's `suggestions` back. The response type is
the same in 0.15.0 and 0.20.2 (`P` `AgentPermissionResponse`):

```ts
| { behavior: "allow"; selectedActionId?: string; updatedInput?: Record<string, unknown>; updatedPermissions?: Record<string, unknown>[] }
| { behavior: "deny"; selectedActionId?: string; message?: string; interrupt?: boolean }
```

On the wire it is `{"type":"agent_permission_response","agentId":…,"requestId":…,"response":…}`.
The client also has `DaemonClient.respondToPermissionAndWait(agentId, requestId, response,
timeout?)`.

### Who may answer

- **A non-agent client may list and answer any agent's prompts.** The probe's client
  (`clientId` `probe-non-agent`, authenticated by the daemon password) listed every
  agent's `pendingPermissions` through `client.agents.list({})` and answered prompts on
  two agents it had no relation to. The daemon's permission handler checks no lineage
  (`S/session.js:2408,4479-4495`). It needs `workspace.write`
  (`S/authorization/operation-permissions.js:40`), which password and local-credential
  sessions get as owners.
- **The CLI with an agent's identity is not gated either.** With `PASEO_AGENT_ID=<agent A>`
  and the password, `permit ls` listed agent C's Bash prompt, and `permit deny C REQ`
  denied it (`"result":"denied"`). `send C` was accepted as `"status":"queued",
  "activeTurnBehavior":"steer"`.
- **Paseo's MCP tools are only for agents.** `/mcp/agents` takes a per-boot capability token
  given only to the agents the daemon launches, and the caller's ID as `?callerAgentId=`
  (`S/bootstrap.js:421,1290-1342`). Through them `list_pending_permissions` shows only the
  caller's descendants and `respond_to_permission` answers only for them, never for itself
  (see [0.20-specific risks](#020-specific-risks)). A gateway that is not a Paseo agent
  cannot use them, and one that is could answer only agents it launched. **Not observed:**
  the probe's agents ran with `daemon.tools.enabled: false`, because the worker's Claude
  Code 2.1.302 cannot take Paseo's MCP tools (blocker 1). The probe did not install a
  newer Claude Code over the worker's shared `~/.claude`. This answer is from source.

## Restart and idle cleanup, observed

- **Idle cleanup.** An agent idle from 04:47:00Z was collected at 05:47:13Z: stored
  `closed`, still listed, not archived. Details are under
  [question 3](#question-3-does-paseo-send-resume-an-agent-that-idle-cleanup-closed-in-the-same-session).
- **Restart.** `probe-restart2` was `running` with a pending Bash permission. The probe
  sent `SIGTERM` to the throwaway daemon, and the daemon removed `local-credential` and
  left no child process. A daemon then started again on the same home. Every agent then
  read `closed`: the `running` one, the `idle` ones and the `error` ones. `permit ls
  --json` printed `[]`, `agent inspect` read `"PendingPermissions":[]`, and the pending
  Bash call's `logs` entry read `"status":"canceled"`. No turn resumed on its own. `send`
  to it resumed the same provider session (same `sessionId`): asked for the code word from
  its first prompt, it answered `MANGO-7`. A permission pending at a restart is therefore
  lost, not carried over.
- Right after the start, a CLI call can get `DAEMON_UNREACHABLE`, `Unexpected server
  response: 503`, for a moment. It connected on the next try.

## Changed contracts and shapes

What task 3 must act on:

1. **Paseo's agent tools are on by default and need Claude Code 2.1.326** (blocker 1). Pick
   one: raise `CLAUDE_CODE_VERSION`, or merge `daemon.tools.enabled: false` (0.20.2 only)
   or `daemon.mcp.injectIntoAgents: false` (both versions, removed after 2027-06-01).
   `paseo-check`'s stand-in provider cannot show this; a real Claude agent does.
2. **Node.js 22.16.0 floor** (blocker 2; task 2's guard). The worker has 22.23.4.
3. **`ls --json` rows gained** `createdAt`, `updatedAt`, `lastUserMessageAt`, `archivedAt`,
   `background`, `labels`, `workspaceId` and, when present, `backgroundWork`. `labels`
   holds every label, `paseo.*` too. This lifts
   [execution backend §Inspect](../specs/execution-backend.md#inspect)'s "Paseo's list
   prints no label", so one list could serve capacity and duplicates. The spec sentence
   and `control-plane.md`'s "neither its labels nor its pending permissions" are now wrong
   about labels.
4. **`ls --label` with a malformed label** fails with `INVALID_LABEL` (0.15.0 listed every
   agent; getpaseo/paseo#11707).
5. **`logs --json` is JSON**, `{"agentId","items":[…]}`.
6. **`permit ls --json`'s `description`** falls back to the request's `title`
   (`description ?? title ?? "-"`), and it now pages every agent, background and archived
   included (getpaseo/paseo#10655).
7. **`daemon reload`'s output** names the paths it applied, and `daemon.listen` and
   `daemon.auth.password` now apply live.
8. **`run`** creates a new workspace each time and says so on stderr. stdout is unchanged.
9. **New persisted state**, `paseo.db`. A worker returning to 0.15.0 loses its timelines. A
   0.15.0 daemon refuses a config holding `daemon.tools`.
10. **A schedule's run agent is archived** when the run ends, as in 0.15.0: not a change.
    0.15.0's server already archived a run's workspace, and with it the agent, by default
    (`shouldArchiveScheduleRunWorkspace`: `agentId === null || (archiveOnFinish ?? true)`,
    0.15.0's `dist/server/server/schedule/service.js:124-126`); 0.20 only adds the CLI flag
    `--archive-on-finish`.
11. **The password-attempt limiter** delays the right password after repeated wrong ones.
12. **Top-level CLI commands:** unchanged. The boundary guard's `COMMANDS` stays as it is;
    only its comment's version moves.

Unchanged, and so needing only the version named: hash-only auth, `/api/health` and the
`Host` rule, the five statuses, `agent inspect`'s `Id` and `PendingPermissions`, `run
--no-wait --json` and `--background`, `project ls/create`, the startup rewrite and
`resumeOnStartup`, idle cleanup, the strict config objects, the speech switches, the
schedule records and their unbounded history, and the provider launch.

## 0.20.3, pinned in its place

Added by task 3 ([#173](https://github.com/yaunder/fffactory/issues/173)), 2026-12-09.
`npm view @getpaseo/cli time` shows 0.20.3 published 2026-12-09T06:42Z, after this note's
check. Its integrity is
`sha512-jEhPXoXIWYVvuBE7I7gTNlovdIvseVTJx/s61cgVdHnHGoxO2BcEZTIP2fcjPE5SKiIDSkvKWm50W99jhZ0ytA==`
and its `engines.node` is still `>=22.16.0`, in cli and server. Its release notes
(`gh release view v0.20.3 -R getpaseo/paseo`) are app, provider and plugin fixes; the ones near
fffactory are the MCP server and tool name on MCP tool calls (getpaseo/paseo#12492) and
shorter results from the `list_agents` and `list_workspaces` MCP tools (getpaseo/paseo#12224).
No CLI command, flag or config key changes.

`npm pack @getpaseo/{cli,server,protocol,client}` at 0.20.2 and 0.20.3, diffed:

- **CLI.** Of 91 chunks, all but five are byte-identical once their hashed chunk names are
  normalized. Among the identical ones are the command table (so the top-level commands are
  0.20.2's), `ls` with its row (`C/chunk-6IHMW6RH.js` at 0.20.2), `run`, `agent inspect`,
  `project`, the auth and `PASEO_PASSWORD` handling, and `local-credential`. The five that
  differ are the version string, `usage`, and three bundled from the protocol and client
  packages (message schemas and the daemon client).
- **Server.** Byte-identical: `config.js`, `persisted-config.js`, `daemon-config-store.js`,
  `hostnames.js`, `local-credential.js`, `daemon-state-guard.js`,
  `auth/password-attempt-limiter.js`, `agent/agent-caller-policy.js`,
  `agent/restart-recovery/index.js`, `agent/idle-runtime-cleanup/index.js`,
  `schedule/service.js` and `agent/providers/claude/model-manifest.js` (still
  `CLAUDE_MCP_SERVERS_VIA_INITIALIZE_MIN_VERSION = "2.1.326"`). `agent/directory.js` gains
  the paged agent query that `session.js` held; `list` and its background, archive and label
  filter are unchanged, and the query still answers `pageInfo.nextCursor`. The Claude provider
  only adds MCP server names to tool calls.

`just paseo-check` passes against 0.20.3 on Linux (Node.js 22.23.4), with the Claude Code pin
raised as below.

**The two pins in stage order.** One release carries both pins, but a worker meets them one
after the other: the workers stage's `harness` step (`INSTALL_STEPS`,
`src/domain/installation.ts`) installs Claude Code 2.1.337, and only the later control-plane
stage installs Paseo 0.20.3. Between the two, and for good if the Paseo install fails or the
Node.js floor refuses it, 0.15.0 runs beside Claude Code 2.1.337. That pairing was not run.
From `npm pack @getpaseo/server@0.15.0`'s `dist/server/server/`: its Claude Code version
checks are a 2.1.292 runtime floor (`agent/providers/claude/runtime-safety.js:19-24`) and
per-model `minimumClaudeCodeVersion` values (the highest 2.1.293,
`agent/providers/claude/model-manifest.js`), all lower bounds, and it has no MCP-server
version gate; it injects its tools into agents only when `daemon.mcp.injectIntoAgents` is
set, which defaults to false (`config.js:349`).

**Claude Code 2.1.337, pinned with it.** Task 3 raised `CLAUDE_CODE_VERSION` from 2.1.302 to
npm's latest, 2.1.337 (integrity
`sha512-JuH7xI6IzMtpOGblBFQMN9kAWw9WHT5HV8qkg2ITNAjV/57NdLyGASQAfm01lNDl5tnRcP1DHnB+m+sVmQ4GCw==`),
for blocker 1. With `just paseo-check`'s stand-in reporting 2.1.302, 0.20.3 never launched the
agent and logged `Update Claude Code to 2.1.326 or later to use MCP servers with Paseo (found
2.1.302).`; reporting 2.1.337, it did. What fffactory relies on of Claude Code, checked against
`npm pack @anthropic-ai/claude-code@2.1.337` and its `-linux-x64` binary, beside 2.1.302's:

- **Install.** The same shape: `bin/claude.exe`, a `postinstall` of `install.cjs` and
  per-platform optional dependencies at the same version, `engines.node >=22.0.0`. The harness
  step's `npm pack`, integrity check and `npm install --global` are unchanged.
- **The API key helper.** In a private `HOME` with `apiKeyHelper` set in its settings,
  `claude auth status` exits 0 with `"authMethod":"api_key_helper"` and does not run the
  helper, as 2.1.302 does; without it, it exits 1 (`"loggedIn":false`). Managed settings are
  still read from `/etc/claude-code/managed-settings.json` on Linux.
- **Retention.** `cleanupPeriodDays` still defaults to 30, minimum 1, and the cleanup gate
  still honours a `policySettings` value when `--setting-sources` leaves out `userSettings`
  (`if(fe("policySettings")?.cleanupPeriodDays!==void 0)return null`).
- **The collector's names.** Every directory the collector collects (`projects`,
  `file-history`, `paste-cache`, `plans`, `tasks`, `todos`) and every name it never collects
  (`.credentials.json`, `.claude.json.backup`, `.session_ingress_token`,
  `remote-settings.json`, `policy-limits.json`, `session-env`, `shell-snapshots`) is still in
  the binary, as are `subagents`, `tool-results` and `.meta.json`. `auth status` names
  `~/.claude/projects` as the projects directory. 2.1.337 also keeps state under
  `~/.claude/state/`, outside the collector's allowlist. Whether it writes anything new inside
  a collected directory is not established: like the
  [collector's open items](worker-log-archive-collector.md#still-unverified), that needs a
  worker on the release.

## A command in a terminal, for remote preparation

Added by phase 5's task 4 ([#208](https://github.com/yaunder/fffactory/issues/208)),
2026-12-10: the spike its decision requires
([phase-5 decisions](../roadmap/factory-foreman/phases/phase-5/decisions.md) ✓ Remote
worker-side preparation). The question: can the foreman run `fffactory host dispatch prepare
ALIAS --json` on a target through `terminals.create({workspaceId, cwd, command, args})`, as the
daemon's user, capture its output whole and detect its end?

**Verdict: no, not as planned.** The command runs directly, with exactly its arguments, as the
daemon's user, and its end is detectable. But the daemon discards a terminal, its buffer with
it, the moment its command exits. So `capture` never sees the output of a command that has
ended, and the result document, which `prepare` prints just before it exits, is lost. Task 4
stopped here for a re-plan, as its decision says to.

**How it ran.** This was not a worker. It was a throwaway **local Paseo 0.20.3 daemon on
loopback**, with no tailnet. `npm install @getpaseo/cli@0.20.3` (server 0.20.3) went into an
empty `/tmp` directory. The daemon ran under `env -i` with its own `PASEO_HOME` and `HOME`:
`daemon.listen` `127.0.0.1:17923`, relay off, dictation and voice off, and a bcrypt hash of a
random password in `daemon.auth.password`, as `paseo-config.sh` merges them. It ran as this
machine's `factory` user, the account a worker's daemon runs as. The client was the repository's
pinned `@getpaseo/client` 0.20.3, run from a separate script directory against
`ws://127.0.0.1:17923/ws`. The checkout was a scratch Git repository, registered as a worker's
registration does it (`paseo project create PATH --json`). The command was a stand-in for
`/opt/fffactory/current/bin/fffactory`. It printed `id -un`, every argument, its parent's
process name, a 320-character line, a line on standard error, a coloured line and a
one-line 330-character `prepared` document, then slept 0 or 3 seconds and exited 3. The daemon
was stopped and its home removed afterwards.

1. **The checkout's workspace.** Registration makes a project and no workspace: after `project
   create`, `projects.list()` listed it (`projectRootPath` the checkout, `projectKind` `git`)
   and `workspaces.list()` was `[]`. `workspaces.open(CHECKOUT)` (`open_project_request`) finds
   or creates the checkout's own workspace: `workspaceKind` `local_checkout`,
   `workspaceDirectory` the checkout, branch `main`. A second `open` answered the same ID. A
   missing directory is refused, `Directory not found: …`. `open` on a Git directory that was
   never registered also registered it as a project, so a caller that must not register checks
   `projects.list()` for the checkout first (`S/session.js` `handleOpenProjectRequest`,
   `workspaceProvisioning.findOrCreateWorkspaceForDirectory`).
2. **Run directly, as the daemon's user.** The stand-in reported `user=factory`, its parent the
   daemon's terminal worker (`node-22`, the `terminal-worker` process), never a shell. Every
   argument arrived as one argument, unchanged: `$(touch …/pwned)`, `a;b`, `*` and `x y`
   arrived literally, and no `pwned` file was made. node-pty spawns `command` with `args`
   through `execve`, with no shell (0.20.3 server's `dist/server/terminal/terminal.js`, its comment "node-pty spawns
   directly through execve on POSIX, with no shell"). A command that does not exist is refused
   at creation: `…/nope: command not found`.
3. **What capture gives.** While the command runs, `capture({start: 0})` answers the screen and
   scrollback as rows, each `trimEnd`ed, ANSI stripped (`stripAnsi` defaults on) and no `\r`.
   Rows are wrapped at the terminal's width: at the default 80 columns, the 320-character line
   came back as five rows and the document as four. Nothing marks which rows wrap, so
   `parsePreparation`'s last line would be a fragment. `size: {rows, cols}` at creation is
   honoured: at 1000 columns both lines came back whole, and 5000 columns was accepted.
   Standard error is in the same capture, interleaved, since both go to the PTY. No shell
   prompt or exit banner follows the output, because no shell runs. Only blank rows pad the
   screen. **Once the command exits, nothing is left to capture.** The PTY's exit disposes the
   headless terminal and the manager removes the session (`dist/server/terminal/terminal.js`
   `ptyProcess.onExit` then `disposeResources`; `terminal-manager.js` `registerSession`'s
   `onExit` then `removeSessionById`). `capture` of the ended terminal answered `{"lines": [],
   "totalLines": 0}`, an empty answer and not an error. Polling every 20 ms never saw a
   0-second stand-in at all.

   The daemon's terminal stream is the internal `DaemonClient.observeTerminal`, not on the
   public `PaseoClient`. It sends a full-snapshot replay at subscription, with rows wrapped at
   the width rejoined and ANSI kept, then live output, then `terminal_stream_exit`. With the
   3-second stand-in it gave everything, the document whole after ANSI was stripped. With the
   0-second stand-in (10 of 10 runs) and `/usr/bin/printf` (5 of 5), `createTerminal` answered
   after about 55 ms on loopback. By then the command had ended, and the subscription was
   refused: `Terminal not found`. A command that ends before the subscription arrives is lost
   whole. Over the tailnet the window only grows.
4. **Its end.** A terminal whose command has ended leaves `terminals.list({workspaceId})` at
   once, and a stream subscriber gets `terminal_stream_exit`. **The exit status never reaches
   a client.** The daemon keeps it with the last 12 lines (`buildExitInfo`), but no message
   carries it: `terminal_stream_exit` carries only `terminalId`, `subscriptionId` and an
   observation `error`, and the terminal list carries none. `kill` of an ended terminal
   answers success.
5. **Kill.** `kill()` of a running `sleep 120` removed it from the list, and no process of it
   remained (`pgrep`). A second `kill` also answered success.

**What fails, against the decision.** Points 2 and 4 hold. Point 3 does not: the output of a
command that has ended cannot be captured, and `prepare` ends right after printing its
document. Polling `capture` races the command's exit. The internal stream races its start,
and loses every refusal that ends quickly. Either way the answer would depend on timing, not
on the target. Anything that could work changes what runs on the worker. For example,
`prepare` could hold after its document until it is killed, and the adapter would read the
document from a wide capture, then kill it. Or the document could reach the foreman another
way. Each is a change to task 3's contract, for the re-plan. The re-plan chose the hold:
[§Held until killed, confirmed locally](#held-until-killed-confirmed-locally).

### Held until killed, confirmed locally

Added by task 4 ([#208](https://github.com/yaunder/fffactory/issues/208)), 2026-12-11, after
the re-plan chose the hold
([phase-5 decisions](../roadmap/factory-foreman/phases/phase-5/decisions.md) ✓ Remote
worker-side preparation, amended 2026-12-11): `host dispatch prepare ALIAS --json --hold` prints
its document and then stays alive until it is killed, at most 5 minutes; the foreman reads the
document from a wide capture, then kills the terminal. The question: does that work against
0.20.3, driven by the adapter fffactory ships (`paseoRemote(...).prepare`,
[execution backend §Preparing](../specs/execution-backend.md#preparing))?

**Verdict: yes, locally.** Every case answered as designed, within half a second, and left no
terminal and no process.

**How it ran.** As before, not a worker: a throwaway **local Paseo 0.20.3 daemon on loopback**.
`npm pack @getpaseo/cli@0.20.3` into a new empty `/tmp` directory, its integrity checked against
`PASEO_INTEGRITY`, installed with `--ignore-scripts` into a private prefix with a private npm
`HOME` and cache (node-pty's prebuilt `linux-x64` binary is in the package). Its config was
merged by the release's `paseo-config.sh` from the bcrypt hash `tests/paseo/hash-main.ts` makes
of a random password: `127.0.0.1:17931`, relay off, speech off. The daemon ran under `env -i`
with its own `HOME` and `PASEO_HOME`, in a private user, mount and PID namespace: there, a
stand-in directory was bind-mounted on `/opt/fffactory/current/bin` and scratch Git checkouts
on `/workspace/repos`, then a nested user namespace mapped the user back to this machine's
`factory` (uid 1002) before `paseo daemon run`. So the adapter ran unmodified, with the
production executable path and checkout root, and nothing outside the namespace saw either
mount. Three checkouts were registered with `paseo project create PATH --json`, a fourth left
unregistered. The driver, in a separate script directory, imported the repository's
`src/host/paseo-remote.ts` and the pinned `@getpaseo/client`, and connected to
`ws://127.0.0.1:17931/ws` with the password read into memory. The stand-in at
`/opt/fffactory/current/bin/fffactory` logged its user, parent and every argument, trapped
`SIGHUP` and `SIGTERM`, and by its alias: printed an ANSI-coloured line, then a `prepared`
document, then held (`sleep 300`); printed a line on standard error, then a one-line `refused`
document of 7,045 characters, then held; or printed a failure on standard error and exited 1.
Last, it `exec`ed `tests/support/prepare-hold-main.ts` with Bun: the CLI's real `--hold` code,
`cli/interrupts.ts` and the descriptor writers, over a fake worker answering `prepared`. The
daemon was stopped, and its home, the package and the scripts were removed afterwards. Port 6767
and this machine's own daemon were never touched.

| Case | Answer | Time |
| --- | --- | --- |
| `product`, registered: a coloured line, then the document, held | `prepared`, its checkout and base | 469 ms |
| `wide`, registered: standard error, then the 7,045-character document, held | `refused`, its whole 7,000-character reason | 420 ms |
| `fails`, registered: standard error, exit 1 | `unknown`, `no result document: the preparation ended without one` | 496 ms |
| `unregistered` | `unknown`, `no workspace: the checkout is not registered with Paseo` | 321 ms |
| `product`, the real `--hold` code | `prepared` | 408 ms |

1. **What runs.** Every run logged `user=factory`, its parent the daemon's terminal worker
   (`node-22`), six arguments, each exactly `host`, `dispatch`, `prepare`, the alias, `--json`,
   `--hold`.
2. **The wide capture.** At 8192 columns the 7,045-character document came back as one row
   and parsed whole; standard error's line and the ANSI line before a document did not get in
   its way (the capture strips ANSI by default, `stripAnsi: true`).
3. **The end.** After each answer the workspace listed no terminal, and no stand-in or held
   process remained (`pgrep`). Each held stand-in logged `got SIGHUP`: a terminal's kill is
   node-pty's `kill()`, `SIGHUP` on Linux (0.20.3 server's `dist/server/terminal/terminal.js`,
   `killPtyProcess`), which the release's `--hold` handles as an interrupt. The real `--hold`
   code was gone within two seconds of the answer, far inside its 5-minute hold.
4. **A failure.** The stand-in that exited 1 left the list before any capture saw a document,
   so the adapter answered no result document at once rather than waiting out its budget.
5. **No registration by asking.** After the unregistered checkout's answer the daemon still
   listed only the three registered projects: the adapter asked `projects.list` and never
   `workspaces.open` for it.

What this does not show is a worker: the tailnet, a password from Secrets Manager, a checkout
apply's dispatch stage registered, and the release's real executable preparing a real checkout
in the daemon's environment. The spec keeps those `@unverified-intent`
([execution backend §Preparing](../specs/execution-backend.md#preparing)).

## Open upstream issues worth watching

- getpaseo/paseo#7452: Claude permission events reach subscribers before the request can
  be answered. This matters to a gateway that answers as soon as it sees a prompt.
- getpaseo/paseo#8464: idle cleanup resets its clock when a safety probe times out, so
  under memory pressure idle agents are never collected.
- getpaseo/paseo#12368: no notification when an agent asks a question.
- Watched for 0.15.0: getpaseo/paseo#8449 (resume parses the whole transcript) was closed
  as completed on 2026-11-21. getpaseo/paseo#8629 (`EMFILE` scanning agent records at
  startup, reported on Windows) was closed as not planned on 2026-12-04. It may still
  apply on Windows; fffactory's workers run Linux.
  getpaseo/paseo#8681 (OpenCode restart recovery) was closed as completed on 2026-11-03.
  getpaseo/paseo#8696 and getpaseo/paseo#8697 (Pi restart recovery) are still open; they
  touch only the Pi provider, which fffactory does not launch.
