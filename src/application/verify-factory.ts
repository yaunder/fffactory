/**
 * Apply's end-to-end verification stage (`docs/specs/dispatch.md` §End-to-end verification): the
 * last stage, after dispatch. It joins every declared worker's outcome across the reconciling
 * stages — the workers stage's install and verification, the repository stage's synchronization,
 * the control-plane stage's reconciliation, and the dispatch stage's activation — into one
 * composite verdict per worker and for the factory as a whole. It is pure: it reads the outcomes
 * the stages already produced and reaches no worker itself.
 *
 * The factory is ready only when every worker's release is healthy, its repositories are
 * synchronized, its control plane was fully applied (not deferred or failed), and its requested
 * dispatch is active. A pending dispatch, a deferred maintenance or a skipped worker is not a
 * failure, but the factory has not reached its requested end state until a later apply completes
 * it. A worker the workers stage skipped keeps whatever release it had: its release is left as
 * it is, never absent, and its verdict names the skip and its next action. A worker whose
 * machine is stopped is sent nothing by any stage: it is reported `stopped`, and does not keep
 * the factory from being ready.
 *
 * A reconciled worker whose execution backend did not register every placed checkout present
 * (`registrationGap`, `docs/specs/dispatch.md` §Repository registration) is not ready either,
 * its dispatch verdict left as it is: its details name each unregistered checkout, then a rerun.
 *
 * With a foreman placed, the stage also verifies what the foreman reads (`verifyForeman`,
 * `docs/specs/plan-apply.md` §Verifying the foreman): the one part that reaches a worker, running
 * `host foreman inspect` on the foreman's host and, only once a target was not read, asking EC2
 * which machines run. The factory is not ready while the foreman is not.
 */
import type { ControlPlaneOutcome } from "./apply-control-plane";
import { type DispatchOutcome, REGISTRATION_NEXT_ACTION, registrationGap } from "./apply-dispatch";
import type { RepositoryOutcome } from "./apply-repositories";
import {
  type ForemanObservation,
  type ForemanVerification,
  foremanVerdict,
  targetPresence,
} from "../domain/foreman";
import type { HostKey } from "../domain/instance";
import type { WorkerOutcome } from "../domain/rollout";
import { locateWorker, type MachineInventory, thenRerunApply } from "../domain/status";
import type { PeerView } from "../domain/tailnet";
import type { HostTransport } from "./host-transport";
import { inspectForeman } from "./inspect-foreman";

export interface VerifyFactoryRequest {
  readonly workers: readonly WorkerOutcome[];
  readonly repositories: readonly RepositoryOutcome[];
  readonly controlPlane: readonly ControlPlaneOutcome[];
  readonly dispatch: readonly DispatchOutcome[];
  /** The foreman's verdict, when factory.json places one; without one nothing of it is checked. */
  readonly foreman?: ForemanVerification;
}

/**
 * `skipped`: the workers stage skipped the worker, leaving its release as it is. `absent`: the
 * rollout stopped before it (`not_attempted`), which no verified apply reaches. `stopped`: its
 * machine is stopped, and no stage sent it anything.
 */
export type ReleaseVerdict = "healthy" | "unhealthy" | "skipped" | "absent" | "stopped";
export type RepositoriesVerdict = "synchronized" | "unresolved" | "skipped" | "unknown" | "stopped";
export type ControlPlaneVerdict = "applied" | "deferred" | "failed" | "unknown" | "stopped";
export type DispatchVerdict =
  | "active"
  | "pending"
  | "not_requested"
  | "failed"
  | "skipped"
  | "stopped";

/** One worker's composite end-to-end verdict. */
export interface WorkerVerification {
  readonly key: HostKey;
  readonly hostname: string;
  readonly release: ReleaseVerdict;
  readonly repositories: RepositoriesVerdict;
  readonly controlPlane: ControlPlaneVerdict;
  readonly dispatch: DispatchVerdict;
  /** Whether the worker reached its requested end state. */
  readonly ready: boolean;
  readonly summary: string;
  /** Anything not ready, in fffactory's own words. */
  readonly details: readonly string[];
}

export interface FactoryVerification {
  readonly ready: boolean;
  readonly workers: readonly WorkerVerification[];
  readonly summary: string;
  /** The foreman's verdict; absent when no foreman is placed. */
  readonly foreman?: ForemanVerification;
}

function releaseVerdict(outcome: WorkerOutcome): ReleaseVerdict {
  if (outcome.kind === "installed") return "healthy";
  if (outcome.kind === "failed") return "unhealthy";
  if (outcome.kind === "stopped") return "stopped";
  return outcome.kind === "skipped" ? "skipped" : "absent";
}

function repositoriesVerdict(outcome: RepositoryOutcome | undefined): RepositoriesVerdict {
  return outcome?.kind ?? "unknown";
}

function controlPlaneVerdict(outcome: ControlPlaneOutcome | undefined): ControlPlaneVerdict {
  return outcome?.kind ?? "unknown";
}

function dispatchVerdict(outcome: DispatchOutcome | undefined): DispatchVerdict {
  return outcome?.kind ?? "not_requested";
}

/** Indexes outcomes by host key, keeping the first for each (one outcome per worker per stage). */
function byKey<T extends { readonly key: HostKey }>(outcomes: readonly T[]): Map<HostKey, T> {
  const map = new Map<HostKey, T>();
  for (const outcome of outcomes) if (!map.has(outcome.key)) map.set(outcome.key, outcome);
  return map;
}

function releaseDetail(outcome: WorkerOutcome): string {
  return outcome.kind === "skipped"
    ? `Release left as is: ${outcome.summary}`
    : `Release is ${releaseVerdict(outcome)}`;
}

/** A skipped dispatch's line: its reason, unless the workers stage's skip already named it. */
function dispatchDetails(outcome: WorkerOutcome, dispatch: DispatchOutcome | undefined): string[] {
  if (dispatch?.kind === "failed") return ["Dispatch reconciliation failed"];
  if (dispatch?.kind === "pending") return [...dispatch.nextActions];
  if (dispatch?.kind !== "skipped") return [];
  return [
    outcome.kind === "skipped" ? "Dispatch left as is" : `Dispatch left as is: ${dispatch.summary}`,
  ];
}

/** The next actions of the skips, each named once: the workers stage's, then dispatch's. */
function skipActions(outcome: WorkerOutcome, dispatch: DispatchOutcome | undefined): string[] {
  const actions = [
    ...(outcome.kind === "skipped" ? [outcome.nextAction] : []),
    ...(dispatch?.kind === "skipped" ? [dispatch.nextAction] : []),
  ];
  return [...new Set(actions)];
}

/** Each checkout dispatch's registration left unregistered, then the rerun; none without a gap. */
function registrationDetails(dispatch: DispatchOutcome | undefined): string[] {
  const gap = dispatch === undefined ? undefined : registrationGap(dispatch);
  return gap === undefined ? [] : [...gap.unregistered, gap.nextAction];
}

/** A stopped worker: no stage sent it anything, so there is nothing to verify. */
function stoppedWorker(outcome: WorkerOutcome): WorkerVerification {
  return {
    key: outcome.key,
    hostname: outcome.hostname,
    release: "stopped",
    repositories: "stopped",
    controlPlane: "stopped",
    dispatch: "stopped",
    ready: false,
    summary: `${outcome.hostname} is stopped: nothing was sent to it`,
    details: [],
  };
}

function verifyWorker(
  outcome: WorkerOutcome,
  repositories: RepositoryOutcome | undefined,
  controlPlane: ControlPlaneOutcome | undefined,
  dispatch: DispatchOutcome | undefined,
): WorkerVerification {
  if (outcome.kind === "stopped") return stoppedWorker(outcome);
  const release = releaseVerdict(outcome);
  const repos = repositoriesVerdict(repositories);
  const control = controlPlaneVerdict(controlPlane);
  const disp = dispatchVerdict(dispatch);
  const details: string[] = [];
  if (release !== "healthy") details.push(releaseDetail(outcome));
  if (repos !== "synchronized") details.push(`Repositories are ${repos}`);
  if (control !== "applied") details.push(`Control plane is ${control}`);
  details.push(...dispatchDetails(outcome, dispatch), ...skipActions(outcome, dispatch));
  const unregistered = registrationDetails(dispatch);
  details.push(...unregistered);

  const ready =
    release === "healthy" &&
    repos === "synchronized" &&
    control === "applied" &&
    (disp === "active" || disp === "not_requested") &&
    unregistered.length === 0;
  return {
    key: outcome.key,
    hostname: outcome.hostname,
    release,
    repositories: repos,
    controlPlane: control,
    dispatch: disp,
    ready,
    summary: ready
      ? `${outcome.hostname} is ready${disp === "active" ? " and dispatching" : ""}`
      : `${outcome.hostname} is not ready: ${details.join("; ")}`,
    details,
  };
}

/**
 * The end-to-end verdict: every declared worker joined across the stages, and the factory total,
 * ready once every worker but the stopped ones is, and so when it declares none, and the foreman,
 * when one is placed.
 */
export function verifyFactory(request: VerifyFactoryRequest): FactoryVerification {
  const repositories = byKey(request.repositories);
  const controlPlane = byKey(request.controlPlane);
  const dispatch = byKey(request.dispatch);
  const workers = request.workers.map((outcome) =>
    verifyWorker(
      outcome,
      repositories.get(outcome.key),
      controlPlane.get(outcome.key),
      dispatch.get(outcome.key),
    ),
  );
  const { foreman } = request;
  const ready = workers.every(isReady) && (foreman?.ready ?? true);
  return {
    ready,
    workers,
    summary: factorySummary(workers, foreman),
    ...(foreman === undefined ? {} : { foreman }),
  };
}

/** A worker that is ready, or stopped, which does not keep the factory from being ready. */
const isReady = (worker: WorkerVerification): boolean =>
  worker.ready || worker.release === "stopped";

/**
 * The factory's verdict in words: what is verified, or what needs attention, the foreman among
 * them unless its host's skip kept it from being inspected, which that worker's verdict says.
 */
function factorySummary(
  workers: readonly WorkerVerification[],
  foreman: ForemanVerification | undefined,
): string {
  const notReady = workers.filter((worker) => !isReady(worker)).length;
  if (notReady === 0 && foreman?.ready !== false)
    return `The factory is ready: ${verifiedWords(workers)}`;
  const skippedHost =
    foreman?.state === "not_inspected" &&
    workers.find(({ key }) => key === foreman.key)?.release === "skipped";
  const attention = [
    ...(notReady === 0 ? [] : [`${notReady} of ${workers.length} workers`]),
    ...(foreman?.ready === false && !skippedHost ? ["the foreman"] : []),
  ];
  return `The factory is not ready: ${attention.join(" and ")} ${notReady === 0 ? "needs" : "need"} attention`;
}

/** What a ready factory's verification covered. */
function verifiedWords(workers: readonly WorkerVerification[]): string {
  const stopped = workers.filter((worker) => worker.release === "stopped").length;
  if (workers.length === 0) return "it declares no workers";
  return stopped === 0
    ? "every worker is verified end to end"
    : `every worker but the ${stopped} stopped is verified end to end`;
}

export interface ForemanVerifyDependencies {
  readonly transport: HostTransport;
  /** The port the foreman reads each target's execution backend on (`ControlPlane.tailnetPort`). */
  readonly backendPort: string;
  /** EC2's inventory of the factory's machines: asked only once a target was not read. */
  readonly machines: () => Promise<MachineInventory>;
}

export interface ForemanVerifyRequest {
  /** The host factory.json places the foreman on (`foreman.host`). */
  readonly foreman: HostKey;
  /** Every declared worker's outcome from the workers stage: the foreman's targets. */
  readonly workers: readonly WorkerOutcome[];
  /** The operator's tailnet view, as the stages before read it. */
  readonly view: PeerView;
  readonly tag: string;
}

/** A foreman not inspected for want of an answer: rerunning apply inspects it again. */
const RERUN_APPLY = REGISTRATION_NEXT_ACTION;

/** What apply observes of the foreman, by its host's outcome and the tailnet, then its inspection. */
async function observeForeman(
  transport: HostTransport,
  host: WorkerOutcome,
  request: ForemanVerifyRequest,
): Promise<ForemanObservation> {
  if (host.kind === "stopped") return { kind: "stopped" };
  // A failed rollout ends before verification, so a host that was not installed was skipped.
  if (host.kind !== "installed") return { kind: "skipped" };
  const location = locateWorker(request.view, host, request.tag, thenRerunApply);
  if (location.kind !== "found")
    return {
      kind: "not_read",
      reason: location.verdict.summary,
      nextAction: location.verdict.nextAction ?? RERUN_APPLY,
    };
  const read = await inspectForeman(transport, location.worker);
  if (read.kind === "not_read")
    return { kind: "not_read", reason: read.reason, nextAction: RERUN_APPLY };
  return read;
}

/**
 * The foreman's verdict (`docs/specs/plan-apply.md` §Verifying the foreman): `host foreman
 * inspect` run on its host over SSH, unless that host is stopped or was skipped; then, once a
 * target was not read, EC2's inventory read once, so that only a target the tailnet reports
 * online and EC2 running fails it, or, when that inventory cannot be read, by the tailnet alone.
 */
export async function verifyForeman(
  deps: ForemanVerifyDependencies,
  request: ForemanVerifyRequest,
): Promise<ForemanVerification> {
  const host = request.workers.find(({ key }) => key === request.foreman);
  // Validation places the foreman on a declared host, and the workers stage reports every one.
  if (host === undefined)
    throw new Error(`the foreman's host ${request.foreman} is not one of the declared workers`);
  const declared = request.workers.map(({ key, hostname }) => ({ key, hostname }));
  const observation = await observeForeman(deps.transport, host, request);
  const notRead =
    observation.kind === "inspected" &&
    (observation.inspection.targets ?? []).some(({ state }) => state === "unknown");
  const inventory = notRead ? await deps.machines() : undefined;
  const hostnames = new Map(declared.map(({ key, hostname }) => [key, hostname]));
  const foreman = { key: host.key, hostname: host.hostname };
  return foremanVerdict({ foreman, declared, port: deps.backendPort }, observation, (key) => {
    const hostname = hostnames.get(key);
    return hostname === undefined
      ? { running: false, online: false }
      : targetPresence(inventory, request.view, { key, hostname }, request.tag);
  });
}
