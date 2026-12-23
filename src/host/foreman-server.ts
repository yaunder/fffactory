/**
 * The foreman's MCP server (`docs/specs/foreman.md` §The MCP surface, §Authorization): the driving
 * adapter `fffactory host foreman serve` runs as `factory` on the foreman's host. fastmcp over
 * streamable HTTP, bound to the host's tailnet IPv4 address on `FOREMAN_PORT` and nowhere else,
 * serving three read-only tools that answer from the foreman's reads (`foreman-read.ts`), each
 * reading every target afresh, and a health endpoint of its own (fastmcp's would also serve
 * `/ready`, the open sessions' count, to any peer). A public foreman has a second listener, on the
 * host's private VPC address (`instance-metadata.ts`) and `FOREMAN_PUBLIC_PORT`, serving the same
 * tools and health, and alone the OAuth routes of its sign-in (`google-identity.ts`), its Google
 * client secret read at start; each listener has exactly one rule, tailnet identity on the first,
 * Google Workspace identity on the second, and the foreman serves on both or on neither. Every MCP
 * request is authorized through the authorization seam (`peer-identity.ts`), given its peer's
 * address and its headers; a request from a browser page is refused before it. fastmcp is
 * imported only once a server starts, so no other command loads it,
 * and logs nothing: what it would say can carry a peer's request. Its transport, mcp-proxy, is not
 * given that logger and writes its own lines (a session's log ID, the first 8 hex characters of
 * the SHA-256 of its session ID, a reconnecting client's `Last-Event-ID`, and its own errors,
 * which can quote part of a malformed request body) to standard output and error, the service's
 * journal; no password, client secret or token passes through them.
 */
import type { FastMCP } from "fastmcp";
import type { AuthProvider, OAuthSession } from "fastmcp/auth";
import {
  type ConfiguredPublic,
  type ConfiguredTarget,
  FOREMAN_PORT,
  FOREMAN_PUBLIC_PORT,
  type ForemanConfiguration,
} from "../domain/foreman";
import type { Release, SecretReference } from "../domain/instance";
import type { SecretMaterial } from "../domain/secrets";
import type { ProcessRunner } from "../infrastructure/local-tool-probe";
import type { ApplySystem } from "./apply";
import { type DispatchTarget, hostTargets } from "./dispatch-target";
import { errorCode } from "./failures";
import { type Clock, systemClock } from "./clock";
import {
  type ForemanReads,
  foremanReads,
  readForemanConfiguration,
  readTick,
} from "./foreman-read";
import { type GoogleSignIn, googleSignIn, googleWorkspaceAuthorization } from "./google-identity";
import { instanceMetadata, type PrivateAddress } from "./instance-metadata";
import { type Authorize, type PeerIdentities, tailnetAuthorization } from "./peer-identity";
import { INSTANCE_ROLE_AWS_ENV, readSecretValue, type SecretValue } from "./secret-value";
import { type TailnetAddress, tailscaled } from "./tailscaled";

/** The three read-only tools and what each tells its caller, the only ones the foreman serves. */
export const FOREMAN_TOOLS = {
  runs_across_workers:
    "Every worker's agents: each one's ID and state, and the work and lane dispatch launched it for when reported. A worker the foreman cannot read is unknown with its reason, never an empty list.",
  stuck_agents:
    "Every worker's agents waiting on a person (needs_input), each with the work it was launched for when reported and what it waits on: a tool it asks to use or a question, by name, title and detail. A worker the foreman cannot read is unknown with its reason.",
  dispatch_status:
    "The host the foreman is placed on, its dispatch settings (enabled, interval, provider, model), its tick, and per worker its dispatch slots per lane against its busy dispatched runs. The tick is the last one, when it started and finished, its outcome and its summary or why it was skipped or failed (state none before the first, unreadable with why), and its timer: whether it is enabled, its active state and its next run. A worker the foreman cannot read shows its slots and its reason, its busy runs unknown.",
} as const;

type ToolName = keyof typeof FOREMAN_TOOLS;

/** Where the MCP endpoint and the health endpoint are served. */
export const FOREMAN_MCP_PATH = "/mcp";
export const FOREMAN_HEALTH_PATH = "/health";

/** A target's read, its password's included, ends within this; the foreman's read just after. */
const TARGET_BUDGET_MS = 10_000;
const READ_BUDGET_MS = TARGET_BUDGET_MS + 2_000;
/** A public foreman's client secret is read within this, once, at its start. */
const SECRET_BUDGET_MS = 10_000;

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
  /**
   * The provider of a listener offering sign-in, a public foreman's (`google-identity.ts`): its
   * OAuth routes and their metadata are served, and a request with no identity is answered with
   * its challenge. Absent, as on the tailnet listener, there are neither.
   */
  readonly signIn?: AuthProvider<OAuthSession>;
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
 * What a request's authorization gives fastmcp: the accepted login, or no identity at all, which
 * mcp-proxy answers 401 with the challenge and its protected-resource metadata, in fffactory's words.
 */
type Login = { readonly login: string } | { readonly authenticated: false; readonly error: string };

/** The answer each tool gives: its read's, as indented JSON. */
function answers(reads: ForemanReads): Record<ToolName, () => Promise<unknown>> {
  return {
    runs_across_workers: () => reads.runsAcrossWorkers(),
    stuck_agents: () => reads.stuckAgents(),
    dispatch_status: () => reads.dispatchStatus(),
  };
}

function registerTools(server: FastMCP<Login>, reads: ForemanReads): void {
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
  const server = new FastMCP<Login>({
    name: "fffactory-foreman",
    version: options.release as `${number}.${number}.${number}`,
    logger: SILENT,
    roots: { enabled: false },
    // fastmcp's own health endpoint also serves /ready, which tells anyone the open sessions' count
    health: { enabled: false },
    // Given both, fastmcp asks `authenticate` alone, and serves the provider's routes and metadata
    ...(options.signIn === undefined ? {} : { auth: options.signIn }),
    authenticate: async (request) => {
      if (request.headers.origin !== undefined)
        throw forbidden("the foreman's MCP answers no browser page");
      const verdict = await options.authorize({
        address: request.socket.remoteAddress,
        headers: request.headers,
      });
      if (verdict.ok) return { login: verdict.login };
      if (verdict.unauthenticated === true) return { authenticated: false, error: verdict.reason };
      throw forbidden(verdict.reason);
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
  /** The host's tailnet IPv4 address, the only one it listens on unless public. */
  readonly address: TailnetAddress;
  readonly identities: PeerIdentities;
  readonly targetOf: (target: ConfiguredTarget) => DispatchTarget;
  readonly clock: Clock;
  readonly budgetMs: number;
  /** A public foreman's second listener's port. */
  readonly publicPort: number;
  /** The host's private VPC IPv4 address, where a public foreman's second listener listens. */
  readonly privateAddress: PrivateAddress;
  /** A public foreman's Google client secret, read by its reference. */
  readonly clientSecret: (reference: SecretReference) => Promise<SecretValue>;
  /** A public foreman's sign-in, given its settings and its client secret. */
  readonly signIn: (
    settings: ConfiguredPublic,
    clientSecret: SecretMaterial,
  ) => Promise<GoogleSignIn>;
}

/**
 * A host's seams: port 6768, tailscaled for the address and every peer's identity, and each
 * target through the one selection point, its password read with the AWS CLI as `factory` with
 * the instance role alone (`INSTANCE_ROLE_AWS_ENV`), or, for `host foreman inspect`, as
 * `fffactory-admin` (`ADMIN_INSTANCE_ROLE_AWS_ENV`); for a public foreman, port 6769 on the
 * private address instance metadata reports, the Google client secret read the same way, and
 * fastmcp's `GoogleProvider`.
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
    clock: systemClock,
    budgetMs: READ_BUDGET_MS,
    publicPort: FOREMAN_PUBLIC_PORT,
    privateAddress: instanceMetadata(system.run),
    clientSecret: (reference) =>
      readSecretValue((argv) => system.run(argv, SECRET_BUDGET_MS, { env: awsEnv }), reference),
    signIn: googleSignIn,
  };
}

/** The foreman serving, until it stops (`closed`); or why it could not start. */
export type ForemanServing =
  | {
      readonly kind: "serving";
      readonly url: string;
      /** A public foreman's second listener, on the host's private address. */
      readonly publicUrl?: string;
      readonly closed: Promise<void>;
      stop(): Promise<void>;
    }
  | { readonly kind: "failed"; readonly reason: string };

export interface ForemanEndpoint {
  /** `host foreman serve`: reads the configuration, then serves the foreman's MCP. */
  serveForeman(): Promise<ForemanServing>;
}

const failed = (reason: string): ForemanServing => ({ kind: "failed", reason });

/** A public foreman's second listener, as read before anything listens. */
interface PublicListener {
  readonly settings: ConfiguredPublic;
  readonly address: string;
  readonly clientSecret: SecretMaterial;
}

/**
 * A public foreman's private address and client secret, each missing an error; nothing at all
 * for a foreman that is not public, which asks neither.
 */
async function publicListener(
  settings: ConfiguredPublic | undefined,
  seams: ForemanSeams,
): Promise<
  | { readonly ok: true; readonly listener?: PublicListener }
  | { readonly ok: false; readonly reason: string }
> {
  if (settings === undefined) return { ok: true };
  const address = await seams.privateAddress.ipv4();
  if (!address.ok) return address;
  const secret = await seams.clientSecret(settings.identity.client_secret_secret);
  if (!secret.ok) return { ok: false, reason: `Google client secret: ${secret.reason}` };
  if (secret.value.reveal() === "")
    return { ok: false, reason: "Google client secret: it is empty" };
  return { ok: true, listener: { settings, address: address.address, clientSecret: secret.value } };
}

async function serve(
  configuration: ForemanConfiguration,
  host: string,
  exposed: PublicListener | undefined,
  system: Pick<ApplySystem, "root" | "run" | "release">,
  seams: ForemanSeams,
): Promise<ForemanServing> {
  const reads = foremanReads(
    configuration,
    { budgetMs: seams.budgetMs, clock: seams.clock, targetOf: seams.targetOf },
    () => readTick(system),
  );
  const signIn =
    exposed === undefined ? undefined : await seams.signIn(exposed.settings, exposed.clientSecret);
  const started = await startForemanServer({
    reads,
    authorize: tailnetAuthorization(seams.identities),
    host,
    port: seams.port,
    release: system.release,
  });
  if (!started.ok) {
    signIn?.stop();
    return failed(started.reason);
  }
  const servers = [started.server];
  if (exposed !== undefined && signIn !== undefined) {
    const second = await startForemanServer({
      reads,
      authorize: googleWorkspaceAuthorization(
        signIn.sessions,
        exposed.settings.identity.hosted_domain,
      ),
      host: exposed.address,
      port: seams.publicPort,
      release: system.release,
      signIn: signIn.provider,
    });
    if (!second.ok) {
      await started.server.stop();
      signIn.stop();
      return failed(second.reason);
    }
    servers.push(second.server);
  }
  let settle = (): void => undefined;
  const closed = new Promise<void>((resolve) => {
    settle = resolve;
  });
  const publicUrl = servers[1]?.url;
  return {
    kind: "serving",
    url: started.server.url,
    ...(publicUrl === undefined ? {} : { publicUrl }),
    closed,
    stop: async () => {
      for (const server of servers) await server.stop();
      signIn?.stop();
      settle();
    },
  };
}

/**
 * The foreman on this host: its configuration, missing or invalid an error, then the tailnet
 * address to listen on, none an error, never another address, and, for a public foreman, the
 * private address and its client secret, each missing an error; only then does anything listen.
 * A public foreman listens on both, or on neither.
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
      const exposed = await publicListener(configuration.configuration.public, seams);
      if (!exposed.ok) return failed(exposed.reason);
      return serve(configuration.configuration, address.address, exposed.listener, system, seams);
    },
  };
}
