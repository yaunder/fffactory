# Plan: foreman-read-surface

Level: L1 · Stack: typescript · Roadmap: docs/roadmap/factory-foreman (phase 4)

## Phase 1 — Understanding

_Confirmed by the user 2026-12-10._

**Problem.** Supervision is split across workers: each run is reachable only through its own
worker's Paseo daemon, and nothing shows in one place what every worker runs or waits on
(docs/designs/factory-foreman.md §Why). The foreman is placed (phase 2) but only dispatches for
its own host. Phase 4 gives the operator one read-only view, served by the foreman: the agents on
every worker, which are waiting, and on what.

**Who benefits.** The operator: one MCP client connection instead of one Paseo client per worker.
Phase 5 reuses the remote read for per-target capacity.

**What exists.**
- `ExecutionBackend` (`src/host/execution-backend.ts`) is worker-local; the Paseo adapter
  (`src/host/paseo-backend.ts`) shells out to the `paseo` CLI as `factory` against the local
  daemon via `paseo-auth.sh`. `Run` carries `needs_input` but not what the agent waits on.
- Each daemon listens on `<tailnet IPv4>:6767` behind its own password; the shared host role can
  read every host's password ARN. The CLI accepts `--host` + `PASEO_PASSWORD`; `@getpaseo/client`
  (`agents.list`) returns each agent's full `pendingPermissions` (kind tool|question, title,
  input, options) — docs/research/paseo-0.20.x.md §Who may answer.
- No MCP code, no `@getpaseo/*` or MCP dependency.
- `status` reads workers over Tailscale SSH via the host protocol; unread is `unknown`, never empty.
- The activator's words are fixed for a worker's life (no bootstrap change allowed); a new
  operation must ride `host apply` install steps or the `dispatch reconcile` projection.
- fffactory does not manage tailnet policy; whether tagged hosts may reach each other's 6767 is
  the operator's grant.

**In scope.** Remote read of every worker's runs and pending prompts from the foreman's host; the
read-only MCP tools (dispatch status, runs across workers, stuck agents and what they wait on);
how an MCP client reaches and is authorized; apply installing and verifying it; `status` showing
the foreman. Specs: foreman, execution-backend, status, host-protocol (+ plan-apply as touched).

**Out of scope.** Remote launch and worker-side preparation (phase 5); MCP tools that act;
the tick moving into the foreman (phase 6); managing tailnet policy; narrowing the host role's
secret access (#64); plain-text questions (Paseo reads them as finished — research §Q1).

**Constraints.** No worker bootstrap change; no new activator word. Passwords never logged,
printed or put in arguments. Foreman never takes the factory-wide lock or mutates infrastructure.
Unreachable worker = unknown with a reason. Paseo pin 0.20.3.

**Success.** From an MCP client on the tailnet the operator lists the agents on every worker and
sees which are waiting and on what; an unreachable worker reads as unknown, never empty; apply
installs and verifies the foreman's read surface; `status` shows the foreman.

## Phase 2 — Architecture / Approach

_All decisions resolved in decisions.md._

A long-running HTTP MCP service, `fffactory-foreman.service`, runs on the foreman's host. It is
the release's own binary (`/opt/fffactory/current/bin/fffactory host foreman serve`), built on the
TypeScript `fastmcp` over streamable HTTP, bound to the host's tailnet address. Each tool call
reads every target worker's Paseo daemon live over the tailnet with that worker's password from
Secrets Manager; a worker it cannot read is `unknown` with a reason.

Hexagonal mapping (L1):

| Concern | Layer | Where (indicative) |
| --- | --- | --- |
| Targets from factory.json (key, tailnet name, password ARN); the fleet view: per worker `listed` runs or `unknown(reason)`; a waiting agent's request (kind tool/question, name, title, detail); the tools' result shapes | domain (pure) | `src/domain/foreman.ts` (new), `src/domain/run.ts`, `src/domain/host-projection.ts` |
| Reading every target with a per-target budget, failures → unknown; one read per tool | host (worker-side use case, as the dispatcher) | `src/host/foreman-read.ts` (new) |
| The port: one dispatch target's runs (phase 5 adds `startRun`) | host | its own file under `src/host/`, beside `execution-backend.ts` |
| Reading one remote daemon (runs + pending permissions) | infrastructure, driven | `@getpaseo/client` adapter in `src/host/`, on the boundary allow-list, pinned to `PASEO_VERSION` |
| MCP server: fastmcp streamable HTTP on `<tailnet IPv4>:6768`, tools, tailnet-identity authorization seam (refuses tagged peers) | driving adapter | `fffactory host foreman serve` (location fixed at breakdown) |
| Host projection's `foreman` (targets) on the foreman's host only; `foreman` install step: `/etc/fffactory/foreman.json`, `fffactory-foreman.service` (User=factory), restart, removal, health check | domain + host | `src/domain/host-projection.ts`, `src/domain/installation.ts`, a host step beside the collector's |
| Verifying reach: `host foreman inspect --json`; running-and-online-but-unreadable fails verification | application | `src/application/verify-factory.ts` |
| `status` shows the foreman | application + cli | `src/application/status.ts`, presentation |


## Phase 3 — Path

Rough cut for /fff:plan-breakdown. Each step is one commit and ships its spec delta.

1. **Targets in the host projection.** `foreman` on the foreman's host's projection (targets:
   key, tailnet hostname, password ARN, lanes), absent elsewhere, out of
   `controlPlaneProjection`; the plan shows it as that host's configuration change.
   Specs: host-protocol §host projection, foreman. Depends on phase 3's `lanes` (#187).
2. **The remote read port and its Paseo adapter.** The port, `Run.waiting`, the shared Paseo
   status mapping, the `@getpaseo/client` adapter with its version-pin test and boundary
   allow-list entry; first, prove the client bundles into the compiled binary.
   Specs: execution-backend (remote read).
3. **Reading the fleet.** Use cases over the port: every target read concurrently within a
   per-target budget, failure → unknown with a reason; runs across workers, stuck agents and
   what they wait on, dispatch status with lane occupancy. Specs: foreman. Depends on 1, 2.
4. **The MCP server.** `host foreman serve`: fastmcp streamable HTTP on the tailnet IPv4:6768,
   the three tools, a health endpoint, the authorization seam refusing tagged and unresolved
   peers (with the TODO); first, prove a non-root account can call tailscaled's whois on a host.
   Specs: foreman. Depends on 3.
5. **The foreman install step.** Writes the config and unit, enables and restarts the service,
   checks health; removes both when the projection has no `foreman`.
   Specs: host-protocol §The foreman step. Depends on 1, 4.
6. **Verifying reach.** `host foreman inspect --json` and apply's verification rule (running +
   online + unreadable fails, Next names the grant). Specs: plan-apply, readiness.
   Depends on 3, 5.
7. **Status shows the foreman; docs.** status's Foreman section and JSON object; the design's
   phase 4 questions answered; MACHINE_ONBOARDING: the grants (tagged hosts → :6767, the
   operator → foreman :6768) and MCP client setup. Specs: status. Depends on 6.

Natural parallelism: 1 and 2 are independent; 5 can start once 1 and 4 land.

