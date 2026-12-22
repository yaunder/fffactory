/**
 * The foreman's MCP server (`docs/specs/foreman.md` §The MCP surface, §Authorization): the driving
 * adapter `fffactory host foreman serve` runs as `factory` on the foreman's host. fastmcp over
 * streamable HTTP, bound to the host's tailnet IPv4 address on `FOREMAN_PORT` and nowhere else,
 * serving four read-only tools that answer from the foreman's reads (`foreman-read.ts`), each
 * reading every target afresh, the run reads and blocked work every repository's open pull requests
 * too, and a health endpoint of its own (fastmcp's would also serve `/ready`, the open sessions'
 * count, to any peer). Every MCP request is authorized through the authorization seam
 * (`peer-identity.ts`) by its peer's address, the session keeping who it accepted
 * (`ForemanSession`); a request from a browser page is refused before it. fastmcp is imported only
 * once a server starts, so no other command loads it, and logs nothing: what it would say can
 * carry a peer's request. Its transport, mcp-proxy, is not given that logger and writes its own
 * lines (a session's log ID, the first 8 hex characters of the SHA-256 of its session ID, a
 * reconnecting client's `Last-Event-ID`, and its own errors, which can quote part of a malformed
 * request body) to standard output and error, the service's journal; no password passes through
 * the server.
 */
import type { FastMCP } from "fastmcp";
import { type ConfiguredTarget, FOREMAN_PORT, type ForemanConfiguration } from "../domain/foreman";
import type { CallerIdentity } from "../domain/foreman-action";
import type { Release } from "../domain/instance";
import type { ProcessRunner } from "../infrastructure/local-tool-probe";
import type { ApplySystem } from "./apply";
import { type DispatchTarget, hostTargets } from "./dispatch-target";
import { errorCode } from "./failures";
import { type Clock, systemClock } from "./clock";
import {
  type ForemanReads,
  foremanReads,
  ghPullRequests,
  type PullRequestSource,
  readForemanConfiguration,
  readTick,
} from "./foreman-read";
import { type Authorize, type PeerIdentities, tailnetAuthorization } from "./peer-identity";
import { INSTANCE_ROLE_AWS_ENV } from "./secret-value";
import { type TailnetAddress, tailscaled } from "./tailscaled";

/** The four read-only tools and what each tells its caller, the only ones the foreman serves. */
export const FOREMAN_TOOLS = {
  runs_across_workers:
    "Every worker's agents: each one's ID and state, the work and lane dispatch launched it for when reported, its workspace (branch, base and project) when reported, and its pr: the open pull request headed by its branch in its repository (number, title, branch, URL, author, draft), none, or unknown with why when its repository's pull requests could not be listed. A worker the foreman cannot read is unknown with its reason, never an empty list.",
  stuck_agents:
    "Every worker's agents waiting on a person (needs_input), each with the work it was launched for when reported, its workspace and pr as runs_across_workers shows them, and what it waits on: a tool it asks to use or a question, by ID, name, title and detail. A worker the foreman cannot read is unknown with its reason.",
  dispatch_status:
    "The host the foreman is placed on, its dispatch settings (enabled, interval, provider, model), its tick, and per worker its dispatch slots per lane against its busy dispatched runs. The tick is the last one, when it started and finished, its outcome and its summary or why it was skipped or failed (state none before the first, unreadable with why), and its timer: whether it is enabled, its active state and its next run. A worker the foreman cannot read shows its slots and its reason, its busy runs unknown.",
  blocked_work:
    "Why the last tick skipped work and which agents hold it: each skip as recorded (its repository, epic or issue, reason, and blocker when the skip names one: an open pull request, an existing dispatched run or an existing epic branch), with held_by, the agents holding it now on any worker, each as runs_across_workers shows it. A pull request or branch blocker is held by every agent whose workspace is on that branch in that repository; a run blocker by that agent as read now, or not_listed; a skip without one by none. A worker the foreman cannot read is unknown with its reason, never taken for holding nothing. With no tick yet, an unreadable record, or a tick skipped or failed whole, it answers the tick as dispatch_status reports it. It reports the last tick only.",
} as const;

type ToolName = keyof typeof FOREMAN_TOOLS;

/** Where the MCP endpoint and the health endpoint are served. */
export const FOREMAN_MCP_PATH = "/mcp";
export const FOREMAN_HEALTH_PATH = "/health";

/**
 * A target's read, its password's included, and a repository's pull request list end within this;
 * the foreman's read of each just after.
 */
const TARGET_BUDGET_MS = 10_000;
const READ_BUDGET_MS = TARGET_BUDGET_MS + 2_000;

/** JSON-RPC's code for a request the server refuses, in MCP's implementation-defined range. */
const REFUSED = -32001;

export interface ForemanServerOptions {
  readonly reads: ForemanReads;
  readonly authorize: Authorize;
  /** The address it listens on: the host's tailnet IPv4 address on a host, loopback in tests. */
  readonly host: string;
  readonly port: number;
  /** The running release, the version the server reports. */
  readonly release: Release;
}

export interface RunningServer {
  readonly url: string;
  stop(): Promise<void>;
}

export type ServerStart =
  | { readonly ok: true; readonly server: RunningServer }
  | { readonly ok: false; readonly reason: string };

/** A refusal as MCP's HTTP transport answers one: 403 with a JSON-RPC error in fffactory's words. */
function forbidden(reason: string): Response {
  const body = { jsonrpc: "2.0", id: null, error: { code: REFUSED, message: reason } };
  return new Response(JSON.stringify(body), {
    status: 403,
    headers: { "content-type": "application/json" },
  });
}

// TODO(re-evaluate when fastmcp hands its logger to mcp-proxy's HTTP server): drop the note on mcp-proxy's own lines
const quiet = (): void => undefined;
const SILENT = { debug: quiet, error: quiet, info: quiet, log: quiet, warn: quiet };

/**
 * A session as fastmcp keeps it: who the seam accepted, handed on to every tool's call
 * (`context.session`), so a tool that acts logs it (`foreman-actions.ts`).
 */
export type ForemanSession = { readonly identity: CallerIdentity };

/** The answer each tool gives: its read's, as indented JSON. */
function answers(reads: ForemanReads): Record<ToolName, () => Promise<unknown>> {
  return {
    runs_across_workers: () => reads.runsAcrossWorkers(),
    stuck_agents: () => reads.stuckAgents(),
    dispatch_status: () => reads.dispatchStatus(),
    blocked_work: () => reads.blockedWork(),
  };
}

function registerTools(server: FastMCP<ForemanSession>, reads: ForemanReads): void {
  for (const [name, read] of Object.entries(answers(reads))) {
    server.addTool({
      name,
      description: FOREMAN_TOOLS[name as ToolName],
      annotations: { readOnlyHint: true, openWorldHint: false },
      execute: async () => JSON.stringify(await read(), null, 2),
    });
  }
}

/** Starts the server on `options.host` and `options.port` alone; a failure to listen in fffactory's words. */
export async function startForemanServer(options: ForemanServerOptions): Promise<ServerStart> {
  const { FastMCP } = await import("fastmcp");
  const server = new FastMCP<ForemanSession>({
    name: "fffactory-foreman",
    version: options.release as `${number}.${number}.${number}`,
    logger: SILENT,
    roots: { enabled: false },
    // fastmcp's own health endpoint also serves /ready, which tells anyone the open sessions' count
    health: { enabled: false },
    authenticate: async (request) => {
      if (request.headers.origin !== undefined)
        throw forbidden("the foreman's MCP answers no browser page");
      const verdict = await options.authorize(request.socket.remoteAddress);
      if (!verdict.ok) throw forbidden(verdict.reason);
      return { identity: verdict.identity };
    },
  });
  registerTools(server, options.reads);
  server.getApp().get(FOREMAN_HEALTH_PATH, (context) => context.text("ok"));
  try {
    await server.start({
      transportType: "httpStream",
      httpStream: {
        host: options.host,
        port: options.port,
        endpoint: FOREMAN_MCP_PATH,
        basePath: "/",
        cors: false,
        sseEndpoint: null,
        stateless: false,
      },
    });
  } catch (error) {
    return {
      ok: false,
      reason: `the foreman could not listen on ${options.host}:${options.port} (${errorCode(error)})`,
    };
  }
  return {
    ok: true,
    server: {
      url: `http://${options.host}:${options.port}${FOREMAN_MCP_PATH}`,
      stop: () => server.stop(),
    },
  };
}

/** What `host foreman serve` was given on a host, and fakes in tests. */
export interface ForemanSeams {
  readonly port: number;
  /** The host's tailnet IPv4 address, the only one it listens on. */
  readonly address: TailnetAddress;
  readonly identities: PeerIdentities;
  readonly targetOf: (target: ConfiguredTarget) => DispatchTarget;
  /** Each repository's open pull requests: gh as the service's account, `factory`, on a host. */
  readonly pullRequests: PullRequestSource;
  readonly clock: Clock;
  readonly budgetMs: number;
}

/**
 * A host's seams: port 6768, tailscaled for the address and every peer's identity, each target
 * through the one selection point, its password read with the AWS CLI as `factory` with the
 * instance role alone (`INSTANCE_ROLE_AWS_ENV`), or, for `host foreman inspect`, as
 * `fffactory-admin` (`ADMIN_INSTANCE_ROLE_AWS_ENV`), and each repository's open pull requests
 * with gh as the process's own account (`ghPullRequests`), which the inspection never asks.
 */
export function foremanSeams(
  system: { readonly run: ProcessRunner },
  awsEnv: Readonly<Record<string, string>> = INSTANCE_ROLE_AWS_ENV,
): ForemanSeams {
  const node = tailscaled(system.run);
  const targetOf = hostTargets(system.run, awsEnv);
  return {
    port: FOREMAN_PORT,
    address: node,
    identities: node,
    targetOf: (target) => targetOf(target, TARGET_BUDGET_MS),
    pullRequests: ghPullRequests(system.run, TARGET_BUDGET_MS),
    clock: systemClock,
    budgetMs: READ_BUDGET_MS,
  };
}

/** The foreman serving, until it stops (`closed`); or why it could not start. */
export type ForemanServing =
  | {
      readonly kind: "serving";
      readonly url: string;
      readonly closed: Promise<void>;
      stop(): Promise<void>;
    }
  | { readonly kind: "failed"; readonly reason: string };

export interface ForemanEndpoint {
  /** `host foreman serve`: reads the configuration, then serves the foreman's MCP. */
  serveForeman(): Promise<ForemanServing>;
}

const failed = (reason: string): ForemanServing => ({ kind: "failed", reason });

async function serve(
  configuration: ForemanConfiguration,
  host: string,
  system: Pick<ApplySystem, "root" | "run" | "release">,
  seams: ForemanSeams,
): Promise<ForemanServing> {
  const reads = foremanReads(
    configuration,
    {
      budgetMs: seams.budgetMs,
      clock: seams.clock,
      targetOf: seams.targetOf,
      pullRequests: seams.pullRequests,
    },
    () => readTick(system),
  );
  const started = await startForemanServer({
    reads,
    authorize: tailnetAuthorization(seams.identities),
    host,
    port: seams.port,
    release: system.release,
  });
  if (!started.ok) return failed(started.reason);
  let settle = (): void => undefined;
  const closed = new Promise<void>((resolve) => {
    settle = resolve;
  });
  return {
    kind: "serving",
    url: started.server.url,
    closed,
    stop: async () => {
      await started.server.stop();
      settle();
    },
  };
}

/**
 * The foreman on this host: its configuration, missing or invalid an error, then the tailnet
 * address to listen on, none an error, never another address; only then does anything listen.
 */
export function workerForeman(
  system: Pick<ApplySystem, "root" | "run" | "release">,
  seams: ForemanSeams = foremanSeams(system),
): ForemanEndpoint {
  return {
    async serveForeman() {
      const configuration = await readForemanConfiguration(system);
      if (!configuration.ok) return failed(configuration.reason);
      const address = await seams.address.ipv4();
      if (!address.ok) return failed(address.reason);
      return serve(configuration.configuration, address.address, system, seams);
    },
  };
}
