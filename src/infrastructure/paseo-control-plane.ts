import type {
  ControlPlane,
  ControlPlaneAction,
  ControlPlaneHealth,
} from "../application/control-plane";
import type { HostCommandOutcome, HostTransport } from "../application/host-transport";
import {
  type ActivityParse,
  type AgentsObservation,
  parseActivityDocument,
  parseControlPlaneActionDocument,
  parseVersionOneActivity,
  VERSION_ONE,
} from "../domain/control-plane";
import { remoteCommand, WORKER_PATHS, type RemoteCommand } from "../domain/host-protocol";
import { hostProjectionJson, type HostProjection } from "../domain/host-projection";
import { type DocumentParse, HOST_PROTOCOL_VERSION } from "../domain/protocol-fields";
import type { WorkerAddress } from "../domain/tailnet";

/**
 * Paseo's daemon port, on a worker's tailnet address: its one TypeScript definition. The health probe
 * and the grant apply names (`tailnetPort`) use it, and so does the foreman's remote adapter
 * (`host/paseo-remote.ts`).
 */
export const PASEO_PORT = "6767";
export const CONTROL_PLANE_TIMEOUT_MS = 2 * 60_000;

function activator(action: "activity" | "install" | "reload" | "restart"): RemoteCommand {
  return remoteCommand(["sudo", "-n", WORKER_PATHS.activator, "control-plane", action]);
}

function healthCommand(worker: WorkerAddress): RemoteCommand {
  return remoteCommand([
    "curl",
    "--fail",
    "--silent",
    "--show-error",
    "--noproxy",
    worker.address,
    "--connect-timeout",
    "2",
    "--max-time",
    "120",
    "--retry",
    "30",
    "--retry-delay",
    "2",
    "--retry-connrefused",
    `http://${worker.address}:${PASEO_PORT}/api/health`,
  ]);
}

function failed(outcome: HostCommandOutcome, what: string): ControlPlaneAction {
  if (outcome.kind !== "completed") return { kind: "failed", reason: `${what} ${outcome.kind}` };
  return { kind: "failed", reason: `${what} exited ${outcome.exitCode}` };
}

/** Why an answer could not be read: another host protocol version, named, or invalid data. */
function unreadable(
  parsed: Extract<DocumentParse<unknown>, { readonly ok: false }>,
  what: string,
  expected: number = HOST_PROTOCOL_VERSION,
): string {
  return parsed.kind === "unsupported_version"
    ? `${what} answered in host protocol version ${parsed.version}, not ${expected}`
    : `${what} returned invalid data`;
}

function readAction(outcome: HostCommandOutcome, what: string): ControlPlaneAction {
  if (outcome.kind !== "completed" || outcome.exitCode !== 0) return failed(outcome, what);
  const parsed = parseControlPlaneActionDocument(outcome.stdout);
  return parsed.ok ? parsed.document.result : { kind: "failed", reason: unreadable(parsed, what) };
}

/** The worker's agents from an activity answer read by `parse`, which expects `version`. */
function readAgents(
  outcome: HostCommandOutcome,
  parse: (text: string) => ActivityParse,
  version: number,
): AgentsObservation {
  if (outcome.kind !== "completed" || outcome.exitCode !== 0)
    return { kind: "unknown", reason: "Paseo activity could not be read" };
  const parsed = parse(outcome.stdout);
  if (parsed.ok) return parsed.document;
  if (parsed.kind === "outdated") return { kind: "outdated" };
  return { kind: "unknown", reason: unreadable(parsed, "Paseo activity", version) };
}

export function paseoControlPlane(transport: HostTransport): ControlPlane {
  const run = (worker: WorkerAddress, command: RemoteCommand, stdin?: Uint8Array) =>
    transport.run(worker, command, {
      timeoutMs: CONTROL_PLANE_TIMEOUT_MS,
      ...(stdin ? { stdin } : {}),
    });
  return {
    tailnetPort: PASEO_PORT,
    async health(worker): Promise<ControlPlaneHealth> {
      const outcome = await run(worker, healthCommand(worker));
      if (outcome.kind !== "completed") return "unreachable";
      return outcome.exitCode === 0 ? "healthy" : "unhealthy";
    },
    async agents(worker): Promise<AgentsObservation> {
      const outcome = await run(worker, activator("activity"));
      return readAgents(outcome, parseActivityDocument, HOST_PROTOCOL_VERSION);
    },
    async versionOneAgents(worker): Promise<AgentsObservation> {
      // The same command, nothing on its standard input: a version-1 release's activity reads
      // none, and this worker is never sent a version-2 document.
      const outcome = await run(worker, activator("activity"));
      return readAgents(outcome, parseVersionOneActivity, VERSION_ONE);
    },
    async install(worker, projection: HostProjection): Promise<ControlPlaneAction> {
      return readAction(
        await run(
          worker,
          activator("install"),
          new TextEncoder().encode(hostProjectionJson(projection)),
        ),
        "Paseo install",
      );
    },
    async reload(worker): Promise<ControlPlaneAction> {
      return readAction(await run(worker, activator("reload")), "Paseo reload");
    },
    async restart(worker): Promise<ControlPlaneAction> {
      return readAction(await run(worker, activator("restart")), "Paseo restart");
    },
  };
}
