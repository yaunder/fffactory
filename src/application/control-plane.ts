import type { WorkerAddress } from "../domain/tailnet";
import type { AgentsObservation, ControlPlaneAction } from "../domain/control-plane";
import type { HostProjection } from "../domain/host-projection";

export type { AgentsObservation, ControlPlaneAction } from "../domain/control-plane";

/**
 * Port: maintenance of the worker's execution backend, driven over the host protocol; Paseo's
 * adapter is `infrastructure/paseo-control-plane.ts`, and the worker answers through its
 * `ExecutionBackend`. Apply reads health and the worker's agents to decide what a plan's changes
 * may do, then reloads or restarts the backend when a change requires it. A restart ends busy
 * agents, so the stage restarts only when the busy rule (`workerActivity`) finds the worker idle;
 * no raw password passes through here: the worker reads it by its reference.
 */
export interface ControlPlane {
  /**
   * The tailnet port the execution backend listens on, where another of the factory's hosts, the
   * foreman's, reads it: what tailnet policy must let the factory's tag reach.
   */
  readonly tailnetPort: string;
  /** Whether the worker's execution backend answers its health check. */
  health(worker: WorkerAddress): Promise<ControlPlaneHealth>;
  /**
   * The worker's agents in fffactory's states, or why they could not be read, so a maintenance
   * change or a removal never interrupts a busy one.
   */
  agents(worker: WorkerAddress): Promise<AgentsObservation>;
  /**
   * The agents of a worker whose release speaks host protocol version 1, read-only by the same
   * activity command, which sends it nothing, and its version-1 answer accepted: for the
   * pre-activation deferral alone, so an upgrade from such a release never installs under busy
   * agents (`docs/specs/control-plane.md` §Pre-activation deferral).
   */
  versionOneAgents(worker: WorkerAddress): Promise<AgentsObservation>;
  /**
   * Installs the release-owned package, settings (the password as its hash only), auth wrapper
   * and service without lifecycle action.
   */
  install(worker: WorkerAddress, projection: HostProjection): Promise<ControlPlaneAction>;
  /** Asks the execution backend to reload its configuration, without ending any agent's turn. */
  reload(worker: WorkerAddress): Promise<ControlPlaneAction>;
  /** Restarts the execution backend, ending agents' turns: only when none is busy. */
  restart(worker: WorkerAddress): Promise<ControlPlaneAction>;
}

/** The execution backend's health on a worker as the adapter found it. */
export type ControlPlaneHealth = "healthy" | "unhealthy" | "unreachable";

/** Why a worker's agents cannot be read when this fffactory has no control plane to ask. */
const NO_CONTROL_PLANE = "this fffactory cannot reach the worker's control plane";

/** The worker's agents through `controlPlane`; unknown when there is none to ask. */
export function readAgents(
  controlPlane: ControlPlane | undefined,
  worker: WorkerAddress,
): Promise<AgentsObservation> {
  if (controlPlane === undefined)
    return Promise.resolve({ kind: "unknown", reason: NO_CONTROL_PLANE });
  return controlPlane.agents(worker);
}
