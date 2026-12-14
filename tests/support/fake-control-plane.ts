/**
 * The ports apply's control-plane and dispatch stages drive (`docs/specs/control-plane.md`,
 * `docs/specs/dispatch.md`), as in-memory fakes that answer as given and record every call, so
 * a test can tell what apply asked a worker's Paseo and dispatch, and what it never asked.
 */
import type { ControlPlane } from "../../src/application/control-plane";
import type { AgentState, AgentsObservation, WorkerAgents } from "../../src/domain/control-plane";
import type { WorkflowAdoption, WorkflowQueue } from "../../src/application/workflow-queue";
import type { DispatchInspection } from "../../src/domain/dispatch-projection";
import type { HostProjection } from "../../src/domain/host-projection";
import type { RepositoryRegistration } from "../../src/domain/repository-registration";

/** A worker listing one agent in each of `states`, the first dispatched. */
export function agentsIn(...states: AgentState[]): WorkerAgents {
  return {
    kind: "listed",
    agents: states.map((state, index) => ({
      id: `agent-${index + 1}`,
      state,
      dispatched: index === 0,
    })),
  };
}

/**
 * A control plane answering `health` and `agents` as given, and a version-1 worker's agents as
 * `versionOne` says (`agents` unless given). It records every call in `calls`, and in
 * `installed` the projection each `install` received.
 */
export function fakeControlPlane(
  health: "healthy" | "unhealthy" | "unreachable",
  agents: AgentsObservation,
  versionOne: AgentsObservation = agents,
) {
  const calls: string[] = [];
  const installed: HostProjection[] = [];
  const controlPlane: ControlPlane = {
    tailnetPort: "6767",
    health: async () => {
      calls.push("health");
      return health;
    },
    agents: async () => {
      calls.push("agents");
      return agents;
    },
    // Only records and answers as given: the version-1 parsing is tested over the real adapter
    // (`tests/application/upgrade.test.ts`, `tests/infrastructure/paseo-control-plane.test.ts`).
    versionOneAgents: async () => {
      calls.push("versionOneAgents");
      return versionOne;
    },
    install: async (_worker, projection) => {
      calls.push("install");
      installed.push(projection);
      return { kind: "done" };
    },
    reload: async () => {
      calls.push("reload");
      return { kind: "done" };
    },
    restart: async () => {
      calls.push("restart");
      return { kind: "done" };
    },
  };
  return { controlPlane, calls, installed };
}

/** The inspection a worker reports once it reconciled `projection`. */
function dispatchInspection(
  projection: Parameters<WorkflowQueue["reconcileDispatch"]>[1],
  changed: boolean,
): DispatchInspection {
  if (!projection.requested)
    return { protocol_version: 2 as const, state: "not_requested" as const, blockers: [], changed };
  return projection.active
    ? { protocol_version: 2 as const, state: "active" as const, blockers: [], changed }
    : {
        protocol_version: 2 as const,
        state: "pending" as const,
        blockers: projection.blockers,
        changed,
      };
}

/**
 * A workflow queue reporting `adoption` (passed by default) and reconciling every projection it is
 * sent, unless `failure` makes reconciling fail; its inspection carries `registration` when given,
 * as a worker whose release registers the placed checkouts reports it, and none otherwise, a
 * document without the field. It counts adoption checks in `adoptions` and records each
 * projection's `active` in `reconcile`: both stay empty for a worker sent nothing.
 */
export function fakeWorkflowQueue(
  options: {
    adoption?: WorkflowAdoption;
    changed?: boolean;
    failure?: string;
    registration?: RepositoryRegistration;
  } = {},
) {
  const reconcile: boolean[] = [];
  const adoptions = { count: 0 };
  const queue: WorkflowQueue = {
    adoption: async () => {
      adoptions.count += 1;
      return options.adoption ?? { kind: "passed" };
    },
    reconcileDispatch: async (_worker, projection) => {
      reconcile.push(projection.active);
      if (options.failure !== undefined) return { kind: "failed", reason: options.failure };
      return {
        kind: "reconciled",
        changed: options.changed ?? true,
        inspection: {
          ...dispatchInspection(projection, options.changed ?? true),
          ...(options.registration === undefined
            ? {}
            : { repository_registration: options.registration }),
        },
      };
    },
    inspectDispatch: async () => ({ protocol_version: 2, state: "none" }),
  };
  return { queue, reconcile, adoptions };
}
