# Phase 4: The foreman service and the MCP read surface

**Kind:** design-slice
**Status:** not-started
**Roadmap:** docs/roadmap/factory-foreman/roadmap.md

**Scope:** A long-running foreman service on the foreman's host, installed and verified by apply. It reads every worker's runs over the tailnet (the `ExecutionBackend` `runs` against a remote host's Paseo daemon with that host's password) and serves read-only MCP tools: dispatch status, runs across workers, stuck agents and what they wait on. MCP transport and tailnet authorization decided here. `fffactory status` shows the foreman. Specs: foreman, execution-backend (remote access), status, host-protocol.

**Out of scope:** Launching anything remotely (phase 5); MCP tools that act (answer, tick, pause); moving the tick into the service (phase 6).

**Success:** From an MCP client on the tailnet the operator lists the agents on every worker and sees which are waiting and on what; an unreachable worker reads as unknown, never empty; apply installs and verifies the service.

**Depends on:** Phase 2

**Estimated tasks:** 6-8

## Handoff
When ready to execute this phase:
  /plan-chat

The handoff skill will read this file as its starting point. Direction-level decisions: docs/roadmap/factory-foreman/direction/decisions.md
