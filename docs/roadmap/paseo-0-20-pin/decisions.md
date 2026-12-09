# Decisions: paseo-0-20-pin

✓ Plan scope
   Chose: #169 only. Move the pin, re-prove the contracts, write the research note, and add the gateway's questions to the research list.
   Rationale: the gateway needs facts before it can be designed. Mixing a dependency move with a new capability makes both harder to review.
   Rejected alternatives:
     - #169 plus the gateway design: a bigger plan that couples an upgrade with new behaviour.

✓ What the MCP gateway is (context for the research)
   Chose: an MCP server that fronts Paseo. People or the dispatcher use it to see and answer pending permissions, AskUserQuestion prompts and plain-text stops.
   Rejected alternatives:
     - agents ask through the gateway's own MCP tool (ask_human)
     - both

✓ Target version
   Chose: 0.20.2, the latest on npm as of 2026-12-08 (integrity sha512-KomWmO3E…/U5xA==).
   Rationale: the issue asks for the latest 0.20.x. If a newer 0.20.x ships before the work starts, the implementer re-reads npm and takes it.
   Outcome: task 3 (#173) took 0.20.3 (published 2026-12-09) instead, after diffing it against 0.20.2 (docs/research/paseo-0.20.x.md §0.20.3).

✓ Gateway questions added to #169's list
   Chose: (a) answer surface: the exact CLI and daemon-API shapes of permit allow/deny and send, whether AskUserQuestion takes a structured answer (the chosen option) rather than `deny --message`, and whether a Bash approval can carry "allow always"; (b) who may answer: whether a non-agent client (through @getpaseo/client, or Paseo's own MCP list_pending_permissions and respond_to_permission) can list and answer any agent's prompts, and what 0.20's caller-lineage rules allow.
   Rationale: the user picked these. They decide whether the gateway can be a thin client of Paseo.
   Rejected alternatives:
     - push vs poll (event stream for new prompts): not asked now, so the gateway plan finds it out itself.
     - prompt lifecycle (restart, idle cleanup, timeouts, ID stability): not asked now, so the gateway plan finds it out itself.

✓ Node.js floor
   Chose: a setup guard. setup-host.sh refuses a Node.js below the pin's floor (22.16.0 for 0.20.2) and names the floor and the version it found, before it downloads anything. The floor sits in versions.env next to the pin (for example PASEO_NODE_MIN=22.16.0), so the two move together. Spec entry in control-plane.md §The Paseo pin; test in tests/assets/steps/steps.test.ts.
   Rationale: npm only warns about `engines`, so an old Node would show up later as an unexplained failed health probe. Failing early with the reason costs little, and an invalid host is an error, never a default.
   Rejected alternatives:
     - document only: no code, but the failure would come late and without a clear cause.

✓ Research evidence
   Chose: a source diff plus a live probe. Diff `npm pack @getpaseo/{cli,server,client,protocol}` from 0.15.0 to 0.20.2 for the contracts, and read the release notes from v0.16.0 to v0.20.2. Run a throwaway 0.20.2 daemon (private --home and port, never the factory's own daemon) with a real Claude agent to capture `permit ls --json`, `agent inspect --json`, `logs --json`, permit allow/deny, send to a closed agent, and the auto-deny surface, for: a plain-text stop, AskUserQuestion, and a Bash permission. `just paseo-check` re-proves the existing contracts. The acceptance factory's upgrade is the last proof.
   Rationale: the gateway needs observed output, not output inferred from code. The stand-in provider in paseo-check cannot raise real prompts.
   Rejected alternatives:
     - source diff only: weak ground for the gateway.
     - live probe on the acceptance worker only: needs a release first and uses the factory's own daemon.

✓ paseo-check scope
   Chose: unchanged in scope. It re-proves today's contracts against 0.20.2, and its fixtures and steps change only where 0.20 changed a shape. It does not prove the waiting-agent surface.
   Rationale: paseo-check proves what fffactory relies on, and nothing relies on the permission surface until the gateway does.
   Rejected alternatives:
     - grow it now: needs a stand-in provider that raises permission requests through Paseo's Claude SDK path, which is a large harness for a contract nobody relies on yet.

✓ Status of the gateway answers
   Chose: research only, in docs/research/paseo-0.20.x.md. The specs change only for contracts fffactory relies on today. The existing `PendingPermissions` contract is updated if its shape changed.
   Rationale: FFFlow treats a spec entry without a test as documentation. The gateway plan promotes the answers it relies on into specs, with tests.
   Rejected alternatives:
     - an "observed, not relied on" subsection in control-plane.md: a spec entry with no test behind it.

✓ Claude Code pin
   Chose: raise CLAUDE_CODE_VERSION to 2.1.337 (npm's latest, integrity sha512-JuH7xI6I…mQ4GCw==) in task 3, with the Paseo pin.
   Rationale: Paseo 0.19+ turns agent MCP tools on by default (`daemon.tools.enabled`), and 0.20+ refuses them to a Claude Code older than 2.1.326; under the merged config every Claude agent on the 2.1.302 pin fails its first turn (found by task 1's probe). A steps test and `just paseo-check` now hold the two pins together.
   Rejected alternatives:
     - merging `daemon.mcp.injectIntoAgents: false`: the legacy key is removed after 2027-06-01, and it keeps agents without Paseo's tools.
     - both: raising the pin alone suffices, and the merge would still drop the tools.
     - deferring the pin: every Claude agent would fail under 0.20.
