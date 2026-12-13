/**
 * Apply's dispatch stage (`docs/specs/dispatch.md`): the last reconciling stage before the
 * end-to-end verification. For each declared worker, it gathers the dispatch gate inputs the
 * earlier stages produced — the worker's release health and GitHub credential (the workers
 * stage), its repository synchronization (the repository stage), Paseo health (the control-plane
 * stage) — reads FFFlow adoption from the `WorkflowQueue`, and lets the pure gates
 * (`domain/dispatch-readiness.ts`) decide. It activates dispatch only when every gate passes and
 * keeps it inactive otherwise, so a later apply activates it automatically once the gates pass.
 *
 * Activating dispatch reconciles the worker's dispatch trigger, a live change: the stage holds
 * no control-plane port and never restarts the execution backend, so rerunning it over an
 * active agent disturbs nothing. One worker's failure never stops the others.
 *
 * A worker an earlier stage skipped (its maintenance deferred, the workers stage skipping it,
 * the tailnet no longer locating it) is skipped here too, before any gate: it is sent nothing,
 * so its existing schedule stays as it is until a later apply reconciles it. Its gates would
 * read its unverified release as failing and turn off a schedule that was dispatching fine.
 * A worker whose machine is stopped is sent nothing either, and reported `stopped`: not a skip.
 *
 * A reconciled worker's outcome carries the repository registration its dispatch reconcile
 * reported (`docs/specs/dispatch.md` §Repository registration), never changing its kind: a
 * checkout that failed to register is a gap a rerun closes (`registrationGap`), never a failure.
 * An older worker reports none, and so carries none.
 */

import { dispatchProjection } from "../domain/dispatch-projection";
import {
  type AdoptionState,
  type DispatchGateResult,
  describeDispatch,
  dispatchNextActions,
  dispatchState,
  type PaseoHealth,
} from "../domain/dispatch-readiness";
import type { DispatchSettings, Lanes } from "../domain/instance";
import type { EnrollmentState } from "../domain/readiness";
import type { RepositoryReadiness } from "../domain/repository-placement";
import type { RepositoryRegistration } from "../domain/repository-registration";
import type { WorkerIdentity } from "../domain/rollout";
import type { WorkerAddress } from "../domain/tailnet";
import type { WorkflowAdoption, WorkflowQueue } from "./workflow-queue";

export interface DispatchStageDependencies {
  readonly workflowQueue: WorkflowQueue;
}

/**
 * One worker's dispatch inputs, gathered by apply from the earlier stages: either its gate inputs
 * and the address to reconcile it at, or why an earlier stage left it as it is. A worker with an
 * address is never skipped, and a skipped one has no address.
 */
export type DispatchWorker = GatedDispatchWorker | SkippedDispatchWorker | StoppedDispatchWorker;

/** A worker whose machine the workers stage found stopped: sent nothing. */
export interface StoppedDispatchWorker {
  readonly worker: WorkerIdentity;
  readonly stopped: true;
}

/** Why the dispatch stage leaves a worker as it is, and the next action that completes it. */
export interface DispatchSkip {
  /**
   * `deferred`: the workers stage deferred its Paseo maintenance while agents may be busy.
   * `worker_skipped`: the workers stage skipped it for another reason (offline, an install still
   * running, ...). `unreachable`: it was installed, but the tailnet no longer locates it.
   */
  readonly reason: "deferred" | "worker_skipped" | "unreachable";
  readonly summary: string;
  readonly nextAction: string;
}

export interface SkippedDispatchWorker {
  readonly worker: WorkerIdentity;
  readonly skip: DispatchSkip;
}

export interface GatedDispatchWorker {
  readonly worker: WorkerIdentity;
  /** The worker's address, located by the hostname-match rule. */
  readonly address: WorkerAddress;
  /**
   * factory.json's complete dispatch settings for this host (`dispatchSettingsOf`): the
   * foreman's on the foreman's host, none on every other.
   */
  readonly settings: DispatchSettings | undefined;
  /**
   * The host's `hosts[].lanes`, which a requested projection carries (`docs/specs/dispatch.md`
   * §Capacity); a projection not requested carries none, whatever the host's.
   */
  readonly lanes: Lanes | undefined;
  /** The workers stage installed and verified the release on it. */
  readonly releaseHealthy: boolean;
  /** The GitHub credential's state from the worker's verification. */
  readonly githubCredential: EnrollmentState;
  /** factory.json delivers the GitHub token to the worker (`deliveredAccounts`). */
  readonly githubDelivered: boolean;
  /** The repository stage's readiness for the worker. */
  readonly repositorySync: RepositoryReadiness;
  /** Paseo's health from the control-plane stage. */
  readonly paseoHealth: PaseoHealth;
}

export interface DispatchStageRequest {
  readonly workers: readonly DispatchWorker[];
}

/**
 * What dispatch reconcile reported registering on a reconciled worker: absent when it reported
 * nothing, as a worker whose release predates registration does.
 */
interface Registered {
  readonly registration?: RepositoryRegistration;
}

/** One worker's dispatch reconciliation outcome. */
export type DispatchOutcome =
  /** factory.json does not request dispatch here; any existing schedule was removed. */
  | (WorkerIdentity & Registered & { readonly kind: "not_requested" })
  /** Every gate passes: dispatch is active. `changed` is false when it already was. */
  | (WorkerIdentity &
      Registered & {
        readonly kind: "active";
        readonly changed: boolean;
        readonly gates: readonly DispatchGateResult[];
      })
  /** A gate blocks dispatch: it is kept inactive, with the blocking gates and their next actions. */
  | (WorkerIdentity &
      Registered & {
        readonly kind: "pending";
        readonly gates: readonly DispatchGateResult[];
        readonly blocking: readonly DispatchGateResult[];
        readonly summary: string;
        readonly nextActions: readonly string[];
      })
  /** Reconciling the schedule did not complete; the schedule may be unchanged. */
  | (WorkerIdentity & {
      readonly kind: "failed";
      readonly summary: string;
      readonly nextAction: string;
    })
  /** An earlier stage skipped the worker: it was sent nothing, its schedule left as it is. */
  | (WorkerIdentity & { readonly kind: "skipped" } & DispatchSkip)
  /** Its machine is stopped: sent nothing, its schedule left as it is, and not a skip. */
  | (WorkerIdentity & { readonly kind: "stopped" });

export interface DispatchStage {
  readonly outcomes: readonly DispatchOutcome[];
}

/** What a registration gap leaves the operator: dispatch reconcile registers again on a rerun. */
export const REGISTRATION_NEXT_ACTION = "Rerun `fffactory apply`";

/**
 * A worker's checkouts its execution backend did not register, each said with fffactory's reason
 * as the worker reported it, and the next action that registers them; undefined when every
 * checkout was registered or already present, or nothing was reported.
 */
export interface RegistrationGap {
  readonly unregistered: readonly string[];
  readonly nextAction: string;
}

export function registrationGap(outcome: DispatchOutcome): RegistrationGap | undefined {
  const checkouts = "registration" in outcome ? (outcome.registration?.checkouts ?? []) : [];
  const unregistered = checkouts.flatMap((checkout) =>
    checkout.state === "failed" ? [`${checkout.path} is not registered: ${checkout.reason}`] : [],
  );
  return unregistered.length === 0
    ? undefined
    : { unregistered, nextAction: REGISTRATION_NEXT_ACTION };
}

function adoptionState(adoption: WorkflowAdoption): AdoptionState {
  return adoption.kind === "failed"
    ? { kind: "failed", repositories: adoption.repositories }
    : { kind: adoption.kind };
}

/** The pending outcome for one worker, with its blocking gates and their next actions. */
function pending(
  worker: WorkerIdentity,
  state: Extract<ReturnType<typeof dispatchState>, { readonly kind: "pending" }>,
): DispatchOutcome {
  return {
    ...worker,
    kind: "pending",
    gates: state.gates,
    blocking: state.blocking,
    summary: describeDispatch(state),
    nextActions: dispatchNextActions(state),
  };
}

/** The registration a reconciled worker's inspection reported, none from an older worker. */
function registeredBy(
  inspection: Extract<ReconciledDispatch, { readonly kind: "reconciled" }>["inspection"],
): Registered {
  return "repository_registration" in inspection && inspection.repository_registration
    ? { registration: inspection.repository_registration }
    : {};
}

type DesiredDispatchState = ReturnType<typeof dispatchState>;
type ReconciledDispatch = Awaited<ReturnType<WorkflowQueue["reconcileDispatch"]>>;

/**
 * Where a failed reconcile's cause is: the worker's reason, which `fffactory status` shows
 * (`Dispatch: REASON`, `docs/specs/status.md` §Workers), naming the trigger's part that failed.
 */
function failedReconcileAction(hostname: string): string {
  return (
    `Read the dispatch reason \`fffactory status\` shows for ${hostname}: the foreman's tick ` +
    "timer, a legacy dispatch schedule or skill left over, or Paseo " +
    "(`systemctl status paseo.service`); then rerun `fffactory apply`"
  );
}

function reconciledOutcome(
  worker: WorkerIdentity,
  state: DesiredDispatchState,
  result: ReconciledDispatch,
): DispatchOutcome {
  if (result.kind === "failed")
    return {
      ...worker,
      kind: "failed",
      summary: `Reconciling dispatch on ${worker.hostname} failed: ${result.reason}`,
      nextAction: failedReconcileAction(worker.hostname),
    };
  const registered = registeredBy(result.inspection);
  if (state.kind === "not_requested" && result.inspection.state === "not_requested")
    return { ...worker, kind: "not_requested", ...registered };
  if (state.kind === "active" && result.inspection.state === "active")
    return {
      ...worker,
      kind: "active",
      changed: result.changed,
      gates: state.gates,
      ...registered,
    };
  if (state.kind === "pending" && result.inspection.state === "pending")
    return { ...pending(worker, state), ...registered };
  return {
    ...worker,
    kind: "failed",
    summary:
      state.kind === "not_requested"
        ? `Dispatch on ${worker.hostname} was not deactivated`
        : `Dispatch on ${worker.hostname} did not reach its gated state`,
    nextAction: `Compare the dispatch \`fffactory status\` shows for ${worker.hostname} with factory.json, then rerun \`fffactory apply\``,
  };
}

/**
 * One worker: skipped, sent nothing, when an earlier stage skipped it; otherwise its gates, then
 * activation when they pass or deactivation when they do not.
 */
async function reconcile(
  deps: DispatchStageDependencies,
  entry: DispatchWorker,
): Promise<DispatchOutcome> {
  const { worker } = entry;
  if ("stopped" in entry) return { ...worker, kind: "stopped" };
  if ("skip" in entry) {
    const { reason, summary, nextAction } = entry.skip;
    return { ...worker, kind: "skipped", reason, summary, nextAction };
  }
  const requested = entry.settings?.enabled === true;

  const adoption = requested
    ? await deps.workflowQueue.adoption(entry.address)
    : ({ kind: "passed" } as const);
  const state = dispatchState(
    requested,
    {
      releaseHealthy: entry.releaseHealthy,
      githubCredential: entry.githubCredential,
      githubDelivered: entry.githubDelivered,
      repositorySync: entry.repositorySync,
      ffflowAdoption: adoptionState(adoption),
      paseoHealth: entry.paseoHealth,
    },
    worker.hostname,
  );
  const active = state.kind === "active";
  const blockers = state.kind === "pending" ? state.blocking.map(({ gate }) => gate) : [];
  const desired = dispatchProjection(
    worker.hostname,
    entry.settings,
    entry.lanes,
    active,
    blockers,
  );
  const result = await deps.workflowQueue.reconcileDispatch(entry.address, desired);
  return reconciledOutcome(worker, state, result);
}

/** The dispatch stage: every declared worker, each reconciled, one failure not stopping another. */
export async function applyDispatch(
  deps: DispatchStageDependencies,
  request: DispatchStageRequest,
): Promise<DispatchStage> {
  const outcomes: DispatchOutcome[] = [];
  for (const entry of request.workers) outcomes.push(await reconcile(deps, entry));
  return { outcomes };
}
