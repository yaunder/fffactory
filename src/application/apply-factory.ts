/**
 * `fffactory apply`: one plan, one approval tied to exactly that plan, then the change, all
 * under the one factory-wide lock. Apply is staged: the infrastructure stage (the log
 * archive's root when the plan creates the archive, then the factory root's Terraform, then,
 * for a public foreman, its endpoint read from the factory root's outputs), the workers stage
 * (`applyWorkers`), then repository reconciliation.
 * Every stage is in the approved plan and the same lock and operation record. Workers first wait
 * for any worker whose machine the infrastructure stage created to finish its first boot. On
 * a first apply, backend bootstrap comes first with its own approval. A worker whose machine
 * is stopped is sent nothing by any stage, and does not make the operation partial
 * (`docs/specs/plan-apply.md` §Stopped workers).
 *
 * Without a plan ID, apply plans afresh under the lock and asks for approval. With one, it
 * applies that saved plan only while it is fresh: the same factory.json text, release and
 * assets, and account, within its lifetime (checked before the lock), and the same Terraform
 * state revision (checked under the lock). Naming the plan ID is the approval of exactly
 * that plan, which `fffactory plan` showed.
 *
 * A saved bootstrap plan, made while the state bucket did not exist, is applied exactly by
 * `applySavedBootstrap`; apply then takes the lock, records the bootstrap and stops: the
 * factory is planned next, for its own approval.
 *
 * An operation record in the state bucket follows each step, led by the backend stage when
 * this apply created the state bucket. An interrupted apply changes
 * nothing more and leaves its lock and record; after `fffactory lock break`, a rerun plans
 * again from what exists and converges.
 *
 * `fffactory upgrade` runs the same operation with a `PinUpdate`: its plan is made for the
 * running release, shown after the pin move and approved with it, and the new pin is written
 * under the lock once approved, before anything is applied.
 */
import {
  type DispatchSettings,
  dispatchSettingsOf,
  type FactoryId,
  type FactoryInstance,
  type HostKey,
} from "../domain/instance";
import {
  BACKEND_STAGE,
  finishOperation,
  INFRASTRUCTURE_STAGE,
  type OperationRecord,
  PIN_STAGE,
  REPOSITORIES_STAGE,
  type OperationStatus,
  operationKey,
  type StageStatus,
  startOperation,
  startStageOperation,
  WORKERS_STAGE,
  withStage,
  withRepositories,
  withWorkers,
  withControlPlane,
  CONTROL_PLANE_STAGE,
  DISPATCH_STAGE,
  VERIFICATION_STAGE,
  withDispatch,
  withVerification,
} from "../domain/operation";
import {
  archiveStaleness,
  changesSomething,
  createdWorkers,
  declaredWorkers,
  type FactoryPlanReview,
  factoryPlanReview,
  hostMachineRefusal,
  newPlanId,
  type PlannedArchive,
  type PlannedControlPlane,
  resizeRefusal,
  type PlannedDispatch,
  type PlanTarget,
  planStaleness,
  type ResourceChange,
  resourceChanges,
  sameChanges,
  type SavedBootstrapPlan,
  type SavedFactoryPlan,
  type StaleReason,
  stateStaleness,
  stoppedStaleness,
  plannedDispatch,
} from "../domain/plan";
import type { ForemanEndpoint } from "../domain/foreman-endpoint";
import type { SchemaMigration } from "../domain/instance-migration";
import type { PinMove } from "../domain/release-compatibility";
import { rolloutResult, skipped, type WorkerIdentity, type WorkerOutcome } from "../domain/rollout";
import {
  type ChangeType,
  classifyChange,
  type Deferral,
  maintenanceDeferral,
  preActivationDeferral,
} from "../domain/change-classification";
import { workerActivity } from "../domain/control-plane";
import { HOST_PROTOCOL_VERSION } from "../domain/protocol-fields";
import { otherProtocolRepositories } from "../domain/repository-placement";
import { githubCredential, type PaseoHealth } from "../domain/dispatch-readiness";
import { locateWorker, type TailnetLocation, thenRerunApply } from "../domain/status";
import type { PeerView } from "../domain/tailnet";
import { type HostProjection, projectHost, projectHosts } from "../domain/host-projection";
import { applyWorkers, type WorkersStageDependencies } from "./apply-workers";
import {
  applyRepositories,
  type RepositoryOutcome,
  type RepositorySkip,
} from "./apply-repositories";
import { applyControlPlane, type ControlPlaneOutcome } from "./apply-control-plane";
import { applyDispatch, type DispatchOutcome, type DispatchWorker } from "./apply-dispatch";
import { verifyFactory, type FactoryVerification, verifyForeman } from "./verify-factory";
import type { ControlPlane, ControlPlaneHealth } from "./control-plane";
import type { WorkflowQueue } from "./workflow-queue";
import type { Approval } from "./approval";
import { applySavedBootstrap, beginFactoryOperation } from "./bootstrap-backend";
import { archiveOf, archivePlanFile, archiveState, readBackArchivePlan } from "./log-archive";
import { type FactoryLock, type Interrupted, settleFactoryLock } from "./factory-lock";
import type { ArchiveBucket } from "./lock-store";
import {
  checkPlannable,
  circumstances,
  declaredMachines,
  type DeclaredMachines,
  type FactoryPlanDependencies,
  type FactoryPlanRequest,
  factoryTarget,
  type InfrastructurePlan,
  type PlanRefusal,
  planInfrastructure,
} from "./plan-factory";
import type { PlanFiles, StoredPlan } from "./plan-store";
import { diagnosticsFileOf, type SavedPlanRequest } from "./provisioner";
import { observeControlPlane, planControlPlane } from "./plan-control-plane";
import { readForemanEndpoint } from "./foreman-endpoint";

export interface FactoryApplyDependencies
  extends FactoryPlanDependencies,
    /** The workers stage's clock is the request's. */
    Omit<WorkersStageDependencies, "clock"> {
  /** Asks the operator to approve each plan it is shown: bootstrap's, then the factory's. */
  readonly approval: Approval;
  readonly interrupted: Interrupted;
  /**
   * Paseo's control plane drives its own recorded stage after repositories. The optional
   * FFFlow/GitHub queue adds dispatch and end-to-end verification after that stage.
   */
  readonly controlPlane?: ControlPlane;
  readonly workflowQueue?: WorkflowQueue;
}

/**
 * `fffactory upgrade`'s move of factory.json's release pin to the running release, approved
 * with the plan and written under the lock once approved, before anything is applied.
 */
export interface PinUpdate {
  /** The pin move the plan's review shows first; only shown, never what writes the pin. */
  readonly move: PinMove;
  /** A schema-1 factory.json's migration, shown beside the pin move; only shown, too. */
  readonly migration?: SchemaMigration;
  /**
   * Writes the new pin, and a migrated document's schema-1 backup first. False, writing
   * nothing, when factory.json is no longer the text the plan was made from.
   */
  readonly write: () => Promise<boolean>;
}

export interface FactoryApplyRequest extends Omit<FactoryPlanRequest, "now"> {
  /** A saved plan to apply exactly. Without one, apply plans afresh under the lock. */
  readonly planId?: string;
  /** The operation the lock and its record name; `apply` unless given. */
  readonly operation?: string;
  /** Upgrade's pin move. Never with a saved plan: an upgrade always plans afresh. */
  readonly pinUpdate?: PinUpdate;
  /** This machine's name, recorded as the lock holder's host. */
  readonly host: string;
  readonly clock: () => Date;
}

/** Where the operation's record is in the state bucket. */
export interface OperationLocation {
  readonly bucket: string;
  readonly key: string;
}

export type FactoryApply =
  | PlanRefusal
  | { readonly kind: "no_plan"; readonly planId: string }
  /** The saved plan's record cannot be read, or its Terraform plan changed after saving. */
  | { readonly kind: "damaged_plan"; readonly planId: string }
  | { readonly kind: "stale"; readonly planId: string; readonly reasons: readonly StaleReason[] }
  | { readonly kind: "declined"; readonly stage: "backend" | "infrastructure" }
  /** factory.json changed after the upgrade's plan was made: the pin was not moved. */
  | { readonly kind: "configuration_changed" }
  /**
   * An upgrade found no state bucket: an upgrade never bootstraps it, so nothing was created,
   * locked or applied.
   */
  | { readonly kind: "no_state_bucket" }
  /**
   * fffactory was interrupted before the lock was taken: it takes none. `bootstrapPlan` is the
   * saved bootstrap plan being applied, if one was: it may be spent, so the factory is planned
   * again rather than applied.
   */
  | { readonly kind: "interrupted"; readonly locked: false; readonly bootstrapPlan?: string }
  /**
   * fffactory was interrupted holding the lock: the lock and the operation record stay as
   * they were. `record` is where the record is, once a write of it finished; `installing` the
   * worker whose `host apply` was running, which may still be installing; `waiting` the new
   * worker whose first boot apply was waiting for, on which no install step ran;
   * `bootstrapPlan` the saved bootstrap plan applied, if one was: the bucket exists, and the
   * factory is planned next.
   */
  | {
      readonly kind: "interrupted";
      readonly locked: true;
      readonly bootstrapPlan?: string;
      readonly record: OperationLocation | undefined;
      readonly installing?: WorkerIdentity | undefined;
      readonly waiting?: WorkerIdentity;
    }
  /**
   * A saved bootstrap plan created the state bucket: the lock was taken, the operation
   * recorded and the lock released. Nothing of the factory was planned or applied.
   */
  | {
      readonly kind: "bootstrapped";
      readonly planId: string;
      readonly operation: OperationLocation;
      /** Why the operation's record could not be written, when it could not. */
      readonly recordFailure: string | undefined;
    }
  | {
      readonly kind: "applied";
      readonly bootstrapped: boolean;
      /** Whether Terraform applied changes, or the plan had none for it. */
      readonly infrastructure: "applied" | "unchanged";
      /**
       * A public foreman's endpoint, read from the factory root's outputs right after the
       * infrastructure stage, applied or unchanged; absent without a public foreman.
       */
      readonly endpoint?: ForemanEndpoint;
      /** Each declared worker's outcome, in the order they were updated. */
      readonly workers: readonly WorkerOutcome[];
      /**
       * The phase-3 stages' outcomes, present when they ran (the control-plane and workflow-queue
       * ports were wired and the workers rollout did not fail): each worker's repository
       * synchronization, control-plane reconciliation and dispatch state, then the end-to-end
       * verdict.
       */
      readonly repositories?: readonly RepositoryOutcome[];
      readonly controlPlane?: readonly ControlPlaneOutcome[];
      readonly dispatch?: readonly DispatchOutcome[];
      readonly verification?: FactoryVerification;
      readonly operation: OperationLocation;
      /** Why the operation's final record could not be written, when it could not. */
      readonly recordFailure: string | undefined;
    }
  | {
      readonly kind: "failed";
      /**
       * Planning changes nothing; pinning (upgrade's) applies nothing, though the pin may
       * have been written; pinned (upgrade's) applies nothing, and the pin was written;
       * applying may have changed some infrastructure; installing may have changed the worker
       * it was installing.
       */
      readonly step: Progress["step"];
      readonly reason: string;
      /** The private local file keeping the failed Terraform command's diagnostics, if any. */
      readonly diagnosticsFile: string | undefined;
      readonly operation: OperationLocation;
      /** Why the operation's final record could not be written, when it could not. */
      readonly recordFailure: string | undefined;
    };

type Found = Extract<StoredPlan, { readonly kind: "found" }>;

/** A loaded saved plan that is a factory plan. */
type FoundFactoryPlan = Omit<Found, "plan"> & { readonly plan: SavedFactoryPlan };

/** A loaded saved plan that is a bootstrap plan. */
type FoundBootstrapPlan = Omit<Found, "kind" | "plan"> & {
  readonly kind: "found_bootstrap";
  readonly plan: SavedBootstrapPlan;
};

type SavedPlanChoice =
  | { readonly kind: "none" }
  | FoundFactoryPlan
  | FoundBootstrapPlan
  | Extract<FactoryApply, { readonly kind: "no_plan" | "damaged_plan" | "stale" }>;

/**
 * The saved plan the request names, of either kind, only if it is fresh as far as can be told
 * locally, before anything reaches AWS.
 */
async function savedPlan(
  deps: FactoryApplyDependencies,
  request: FactoryApplyRequest,
  target: PlanTarget,
  now: Date,
): Promise<SavedPlanChoice> {
  const { planId } = request;
  if (planId === undefined) return { kind: "none" };
  const stored = await deps.planStore.load(target.factoryId, planId);
  if (stored.kind === "missing") return { kind: "no_plan", planId };
  if (stored.kind === "damaged") return { kind: "damaged_plan", planId };
  const { plan } = stored;
  const reasons = planStaleness(plan, circumstances({ ...request, now }, target));
  if (reasons.length > 0) return { kind: "stale", planId, reasons };
  if (plan.kind === "bootstrap") return { ...stored, kind: "found_bootstrap", plan };
  return { ...stored, plan };
}

/**
 * Records a saved bootstrap plan's operation under the lock it took once the bucket existed:
 * one record, `plan_id` the plan's, the applied backend stage alone, succeeded. Then releases
 * the lock, unless interrupted, which leaves it and writes nothing more.
 */
async function recordBootstrap(
  deps: FactoryApplyDependencies,
  request: FactoryApplyRequest,
  lock: FactoryLock,
  planId: string,
): Promise<FactoryApply> {
  const record = finishOperation(
    startStageOperation(lock.record, BACKEND_STAGE, "applied", planId),
    "succeeded",
    request.clock(),
  );
  const operation = { bucket: lock.bucket.bucket, key: operationKey(record) };
  try {
    if (deps.interrupted())
      return { kind: "interrupted", locked: true, record: undefined, bootstrapPlan: planId };
    const recordFailure = await deps.lockStore
      .writeOperation(lock.bucket, record)
      .then(() => undefined, reasonOf);
    if (deps.interrupted())
      return {
        kind: "interrupted",
        locked: true,
        record: recordFailure === undefined ? operation : undefined,
        bootstrapPlan: planId,
      };
    return { kind: "bootstrapped", planId, operation, recordFailure };
  } finally {
    await settleFactoryLock(deps.lockStore, lock, deps.interrupted);
  }
}

/**
 * Applies exactly a saved bootstrap plan, already fresh as far as can be told locally, then
 * takes the lock, records it and stops (D2): the factory is planned next.
 */
async function applyBootstrapPlan(
  deps: FactoryApplyDependencies,
  request: FactoryApplyRequest,
  target: PlanTarget,
  found: FoundBootstrapPlan,
): Promise<FactoryApply> {
  const start = await applySavedBootstrap(deps, {
    ...request,
    operation: request.operation ?? "apply",
    saved: found.plan,
    files: found.files,
    digest: found.digest,
    current: circumstances({ ...request, now: request.clock() }, target),
  });
  switch (start.kind) {
    case "acquired":
      return recordBootstrap(deps, request, start.lock, found.plan.plan_id);
    case "declined":
      return { kind: "declined", stage: "backend" };
    case "interrupted":
      return { kind: "interrupted", locked: false, bootstrapPlan: found.plan.plan_id };
    default:
      return start;
  }
}

/**
 * What the lock is held for: one apply's plan files, and its saved plan, if any, with the
 * SHA-256 its Terraform plan file had when it was loaded.
 */
interface LockedApply {
  readonly lock: FactoryLock;
  readonly target: PlanTarget;
  readonly files: PlanFiles;
  readonly saved: SavedFactoryPlan | undefined;
  readonly savedDigest: string | undefined;
  readonly bootstrapped: boolean;
  readonly planId: string;
}

type InfrastructureChanges =
  | Exclude<InfrastructurePlan, { readonly kind: "planned" }>
  | Extract<FactoryApply, { readonly kind: "stale" | "damaged_plan" }>
  | {
      readonly kind: "ready";
      /** The factory root's changes. */
      readonly changes: readonly ResourceChange[];
      /** The log archive as planned; undefined when factory.json does not enable it. */
      readonly archive: PlannedArchive | undefined;
    };

/**
 * The saved plan's log archive, while it is as planned: still missing when the plan creates it,
 * still present and ready when it found it so. Its `archive.tfplan` is checked with the plan's
 * other file (`swappedPlanFile`) and read back before the factory's.
 */
async function savedArchive(
  deps: FactoryApplyDependencies,
  saved: SavedFactoryPlan,
  instance: FactoryInstance,
  { lock }: LockedApply,
): Promise<
  | Exclude<InfrastructureChanges, { readonly kind: "ready" }>
  | { readonly kind: "as_planned"; readonly archive: PlannedArchive | undefined }
> {
  const archive = archiveOf(instance, lock.bucket);
  // factory.json's text is bound, so a record disagreeing with it about the archive is damaged.
  if ((archive === undefined) !== (saved.creates_archive === undefined))
    return { kind: "damaged_plan", planId: saved.plan_id };
  if (archive === undefined || saved.creates_archive === undefined)
    return { kind: "as_planned", archive: undefined };
  const changed = await archiveChanged(deps, saved.plan_id, archive, saved.creates_archive);
  if (changed !== undefined) return changed;
  return {
    kind: "as_planned",
    archive: { bucket: archive.bucket, creates: saved.creates_archive },
  };
}

/**
 * The log archive, read now, against what its plan found: the plan's staleness once it exists
 * though the plan creates it (`archive_created`, ready or not), or is gone though the plan found
 * it present (`archive_missing`); refused as unready once the one the plan found ready lacks a
 * setting the archive root applies; undefined while it is as planned.
 */
async function archiveChanged(
  deps: FactoryApplyDependencies,
  planId: string,
  archive: ArchiveBucket,
  creates: boolean,
): Promise<Extract<FactoryApply, { readonly kind: "stale" | "unready_archive" }> | undefined> {
  const state = await archiveState(deps.lockStore, archive);
  const stale = archiveStaleness({ creates_archive: creates }, state.kind !== "missing");
  if (stale !== undefined) return { kind: "stale", planId, reasons: [stale] };
  if (state.kind === "unready") return { kind: "unready_archive", bucket: state.bucket };
  return undefined;
}

/** This apply's archive root plan file, for a plan creating the log archive. */
function archiveFileOf(
  { instance, terraformDirectory }: Pick<FactoryApplyRequest, "instance" | "terraformDirectory">,
  locked: LockedApply,
): SavedPlanRequest {
  const archive = archiveOf(instance, locked.lock.bucket);
  if (archive === undefined) throw new Error("a plan creating the log archive has none");
  return archivePlanFile(archive, terraformDirectory, locked.files.archive);
}

/**
 * A saved plan creating the log archive is refused when its `archive.tfplan`, read back, does
 * more than create, creates nothing or cannot be read. Undefined when it may be applied, or
 * when the plan creates no archive.
 */
async function archiveReadBack(
  deps: FactoryApplyDependencies,
  archive: PlannedArchive | undefined,
  request: Pick<FactoryApplyRequest, "instance" | "terraformDirectory">,
  locked: LockedApply,
): Promise<Extract<InfrastructureChanges, { readonly kind: "unexpected_plan" }> | undefined> {
  if (archive?.creates !== true) return undefined;
  const unexpected = await readBackArchivePlan(deps.provisioner, archiveFileOf(request, locked));
  return unexpected === undefined ? undefined : { kind: "unexpected_plan", unexpected };
}

/**
 * Whether the saved plan is still fresh under the lock: the state the revision it was planned
 * against, the same workers stopped, and the log archive as planned.
 */
async function savedFreshness(
  deps: FactoryApplyDependencies,
  saved: SavedFactoryPlan,
  instance: FactoryInstance,
  locked: LockedApply,
  machines: DeclaredMachines,
): ReturnType<typeof savedArchive> {
  const stale = stateStaleness(saved, await deps.lockStore.stateRevision(locked.lock.bucket));
  if (stale !== undefined) return { kind: "stale", planId: saved.plan_id, reasons: [stale] };
  const restarted = stoppedStaleness(
    saved,
    machines.stopped?.map(({ key }) => key),
  );
  if (restarted.length > 0) return { kind: "stale", planId: saved.plan_id, reasons: restarted };
  return savedArchive(deps, saved, instance, locked);
}

/**
 * A saved plan is damaged once its Terraform plan file is not the one loaded before the lock,
 * whose changes are shown, checked and applied. Undefined while it is, or without one.
 */
async function swappedPlanFile(
  deps: FactoryApplyDependencies,
  { saved, savedDigest }: LockedApply,
): Promise<Extract<FactoryApply, { readonly kind: "damaged_plan" }> | undefined> {
  if (saved === undefined) return undefined;
  const digest = await deps.planStore.digest(saved);
  return digest === savedDigest ? undefined : { kind: "damaged_plan", planId: saved.plan_id };
}

/**
 * The saved plan's changes, read from the Terraform plan file that will be applied, only
 * while the state is the revision it was planned against, the same workers are stopped, the
 * log archive is as planned, and the files are still the ones loaded before the lock, its
 * `archive.tfplan` only creating and its `factory.tfplan` making the changes its record shows.
 * The resize refusal goes by `machines`, read now: a worker may have stopped since.
 */
async function savedChanges(
  deps: FactoryApplyDependencies,
  saved: SavedFactoryPlan,
  { instance, terraformDirectory }: Pick<FactoryApplyRequest, "instance" | "terraformDirectory">,
  locked: LockedApply,
  machines: DeclaredMachines,
): Promise<InfrastructureChanges> {
  const { lock } = locked;
  const archive = await savedFreshness(deps, saved, instance, locked, machines);
  if (archive.kind !== "as_planned") return archive;
  const unusable =
    (await swappedPlanFile(deps, locked)) ??
    (await archiveReadBack(deps, archive.archive, { instance, terraformDirectory }, locked));
  if (unusable !== undefined) return unusable;
  const plan = await deps.provisioner.showPlan({
    ...factoryTarget(lock.bucket, terraformDirectory),
    planFile: locked.files.factory,
  });
  const shown = resourceChanges(plan);
  if (shown === undefined)
    return { kind: "unexpected_plan", unexpected: [{ kind: "unreadable_plan" }] };
  const changes = shown.filter(changesSomething);
  if (!sameChanges(changes, saved.changes)) return { kind: "damaged_plan", planId: saved.plan_id };
  const lost = hostMachineRefusal(changes);
  if (lost !== undefined) return { kind: "d11", refusal: lost };
  const resized = resizeRefusal(plan, machines.resizeGuard);
  if (resized !== undefined) return { kind: "stopped_resize", ...resized };
  return { kind: "ready", changes, archive: archive.archive };
}

/**
 * The infrastructure stage's changes: the saved plan's while it is fresh, or a fresh plan's;
 * either refused when it changes the instance type of a worker stopped or stopping now, or of
 * any worker while the EC2 inventory cannot be read.
 */
async function infrastructureChanges(
  deps: FactoryApplyDependencies,
  instance: FactoryInstance,
  terraformDirectory: string,
  locked: LockedApply,
  machines: DeclaredMachines,
): Promise<InfrastructureChanges> {
  const { saved, lock } = locked;
  if (saved !== undefined)
    return savedChanges(deps, saved, { instance, terraformDirectory }, locked, machines);
  const planned = await planInfrastructure(deps, {
    instance,
    bucket: lock.bucket,
    terraformDirectory,
    planFile: locked.files.factory,
    archivePlanFile: locked.files.archive,
    underFactoryLock: true,
    resizeGuard: machines.resizeGuard,
  });
  if (planned.kind !== "planned") return planned;
  return { kind: "ready", changes: planned.changes, archive: planned.archive };
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Records each step of the operation in the state bucket, as it happens. From an interrupt
 * on it writes nothing more, so the record stays at the step the interrupt found.
 */
function operationLog(
  deps: FactoryApplyDependencies,
  locked: LockedApply,
  request: FactoryApplyRequest,
) {
  const { clock } = request;
  let record = startOperation(locked.lock.record, locked.saved?.plan_id, {
    pending: request.pinUpdate === undefined ? [] : [PIN_STAGE],
    bootstrapped: locked.bootstrapped,
  });
  let written = false;
  const write = async (next: OperationRecord) => {
    if (deps.interrupted()) return;
    record = next;
    await deps.lockStore.writeOperation(locked.lock.bucket, next);
    written = true;
  };
  return {
    location: { bucket: locked.lock.bucket.bucket, key: operationKey(record) },
    /** Whether a write of the record has finished. */
    written: () => written,
    start: () => write(record),
    stage: (status: StageStatus, stage = INFRASTRUCTURE_STAGE) =>
      write(withStage(record, stage, status, clock())),
    workers: (outcomes: readonly WorkerOutcome[]) => write(withWorkers(record, outcomes, clock())),
    repositories: (outcomes: readonly RepositoryOutcome[]) =>
      write(withRepositories(record, outcomes, clock())),
    controlPlane: (outcomes: readonly ControlPlaneOutcome[]) =>
      write(withControlPlane(record, outcomes, clock())),
    dispatch: (outcomes: readonly DispatchOutcome[]) =>
      write(withDispatch(record, outcomes, clock())),
    verification: (verification: FactoryVerification) =>
      write(withVerification(record, verification, clock())),
    finish: (
      status: StageStatus,
      outcome: Exclude<OperationStatus, "running">,
      reason?: string,
      stage = INFRASTRUCTURE_STAGE,
    ) =>
      write(finishOperation(withStage(record, stage, status, clock()), outcome, clock(), reason)),
  };
}

/**
 * Ends the time under the lock: releases it unless interrupted, then removes a saved plan,
 * which is spent once apply held the lock for it, whether applied, failed or stale.
 */
async function settle(deps: FactoryApplyDependencies, locked: LockedApply): Promise<void> {
  await settleFactoryLock(deps.lockStore, locked.lock, deps.interrupted);
  if (locked.saved !== undefined && !deps.interrupted())
    await deps.planStore.remove(locked.target.factoryId, locked.saved.plan_id);
}

type OperationLog = ReturnType<typeof operationLog>;

/**
 * How far the operation got: planning changes nothing; pinning (upgrade's) may have moved
 * the pin; pinned (upgrade's) moved it, and nothing is applied yet; applying may have changed
 * some infrastructure; installing may have changed a worker.
 */
interface Progress {
  step:
    | "planning"
    | "pinning"
    | "pinned"
    | "applying"
    | "installing"
    | "repositories"
    | "control-plane"
    | "dispatch"
    | "verification";
}

/** The stage of the record each step belongs to. */
const STAGE_OF: Readonly<Record<Progress["step"], string>> = {
  planning: INFRASTRUCTURE_STAGE,
  pinning: PIN_STAGE,
  pinned: INFRASTRUCTURE_STAGE,
  applying: INFRASTRUCTURE_STAGE,
  installing: WORKERS_STAGE,
  repositories: REPOSITORIES_STAGE,
  "control-plane": CONTROL_PLANE_STAGE,
  dispatch: DISPATCH_STAGE,
  verification: VERIFICATION_STAGE,
};

/** The operation's record, and how far it got. */
interface Tracking {
  readonly log: OperationLog;
  readonly progress: Progress;
}

/** Interrupted under the lock: the lock stays, with the record if a write of it finished. */
function interruptedUnder(
  log: OperationLog,
  installing?: WorkerIdentity,
  waiting?: WorkerIdentity,
): FactoryApply {
  return {
    kind: "interrupted",
    locked: true,
    record: log.written() ? log.location : undefined,
    installing,
    ...(waiting === undefined ? {} : { waiting }),
  };
}

/**
 * Upgrade's pin, once its plan is approved: written unless factory.json changed after the
 * plan was made. Undefined when the operation may go on.
 */
async function movePin(
  deps: FactoryApplyDependencies,
  pinUpdate: PinUpdate,
  { log, progress }: Tracking,
): Promise<FactoryApply | undefined> {
  progress.step = "pinning";
  const written = await pinUpdate.write();
  // Past pinning once the pin is written: a later failure is not the pin's.
  if (written) progress.step = "pinned";
  if (deps.interrupted()) return interruptedUnder(log);
  if (!written) {
    await log.finish("refused", "refused", undefined, PIN_STAGE);
    return { kind: "configuration_changed" };
  }
  await log.stage("written", PIN_STAGE);
  return undefined;
}

/**
 * Right after the plan is approved, before anything is changed: the log archive as the plan
 * found it, still missing when it creates it, still present and ready when it found it so.
 * Another apply racing this one, or anything outside fffactory, may have made, deleted or
 * changed it while the approval was asked. Undefined without one.
 */
async function approvedArchiveChanged(
  deps: FactoryApplyDependencies,
  request: FactoryApplyRequest,
  locked: LockedApply,
  planned: PlannedArchive | undefined,
): ReturnType<typeof archiveChanged> {
  if (planned === undefined) return undefined;
  const archive = archiveOf(request.instance, locked.lock.bucket);
  if (archive === undefined) throw new Error("a plan with a log archive has none");
  return archiveChanged(deps, locked.planId, archive, planned.creates);
}

/**
 * Applies exactly the approved plan's Terraform plan files: the archive root's first when it
 * creates the log archive, then the factory root's when it changes anything. Whether Terraform
 * applied anything, or that an interrupt stopped it.
 */
async function applyInfrastructure(
  deps: FactoryApplyDependencies,
  request: FactoryApplyRequest,
  locked: LockedApply,
  { log, progress }: Tracking,
  { changes, archive }: Pick<FactoryPlanReview, "changes" | "archive">,
): Promise<"applied" | "unchanged" | "interrupted"> {
  const createsArchive = archive?.creates === true;
  if (!createsArchive && changes.length === 0) return "unchanged";
  await log.stage("applying");
  progress.step = "applying";
  if (createsArchive) {
    await deps.provisioner.applyPlan(archiveFileOf(request, locked));
    if (deps.interrupted()) return "interrupted";
  }
  if (changes.length > 0) {
    await deps.provisioner.applyPlan({
      ...factoryTarget(locked.lock.bucket, request.terraformDirectory),
      planFile: locked.files.factory,
    });
    if (deps.interrupted()) return "interrupted";
  }
  return "applied";
}

/**
 * From the approval question on: asks, checks a saved plan's files are still the ones loaded
 * and the log archive still as planned (`approvedArchiveChanged`), moves an upgrade's pin,
 * applies exactly the archive's plan file when it creates the archive, then the factory's when
 * it changes anything, then runs the workers stage.
 */
async function approveAndApply(
  deps: FactoryApplyDependencies,
  request: FactoryApplyRequest,
  locked: LockedApply,
  tracking: Tracking,
  review: FactoryPlanReview,
): Promise<FactoryApply> {
  const { changes, workers, controlPlane, dispatch, stopped, archive } = review;
  const { log } = tracking;
  await log.stage("awaiting_approval");
  const approved = await deps.approval.approve(review);
  if (deps.interrupted()) return interruptedUnder(log);
  if (!approved) {
    await log.finish("declined", "declined");
    return { kind: "declined", stage: "infrastructure" };
  }
  // Refused before an upgrade's pin is written, so a refusal leaves the pin where it was.
  const refusal =
    (await swappedPlanFile(deps, locked)) ??
    (await approvedArchiveChanged(deps, request, locked, archive));
  if (refusal !== undefined) {
    await log.finish("refused", "refused");
    return refusal;
  }
  if (deps.interrupted()) return interruptedUnder(log);
  if (request.pinUpdate !== undefined) {
    const stopped = await movePin(deps, request.pinUpdate, tracking);
    if (stopped !== undefined) return stopped;
  }
  const infrastructure = await applyInfrastructure(deps, request, locked, tracking, review);
  if (infrastructure === "interrupted") return interruptedUnder(log);
  // Read whether or not Terraform applied anything, so every apply shows the CNAME target.
  const endpoint = await readForemanEndpoint(deps.provisioner, request.instance, async () =>
    factoryTarget(locked.lock.bucket, request.terraformDirectory),
  );
  if (deps.interrupted()) return interruptedUnder(log);
  // Only the machines this apply just created are still booting; their first boot is waited for.
  const created = createdWorkers(changes, workers);
  return workersStage(deps, request, locked, tracking, {
    infrastructure,
    endpoint,
    created,
    controlPlane,
    dispatch,
    stopped,
  });
}

/**
 * The workers stage under the lock, after the infrastructure stage: installs the release on
 * each worker the plan names, recording each worker's outcome, and ends the operation.
 */
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: this is the single ordered pre-activation safety boundary
async function workersStage(
  deps: FactoryApplyDependencies,
  request: FactoryApplyRequest,
  locked: LockedApply,
  { log, progress }: Tracking,
  applied: {
    readonly infrastructure: "applied" | "unchanged";
    readonly endpoint: ForemanEndpoint | undefined;
    readonly created: readonly HostKey[];
    readonly controlPlane: readonly PlannedControlPlane[];
    readonly dispatch: readonly PlannedDispatch[];
    readonly stopped: readonly HostKey[];
  },
): Promise<FactoryApply> {
  const { infrastructure, endpoint, created, controlPlane } = applied;
  const { bootstrapped } = locked;
  const finished = (
    outcomes: readonly WorkerOutcome[],
    recordFailure: string | undefined,
    post?: PostWorkers,
  ) =>
    ({
      kind: "applied",
      bootstrapped,
      infrastructure,
      ...(endpoint === undefined ? {} : { endpoint }),
      workers: outcomes,
      ...(post ?? {}),
      operation: log.location,
      recordFailure,
    }) as const;
  await log.stage(infrastructure);
  await log.stage("installing", WORKERS_STAGE);
  progress.step = "installing";
  const tag = requireTag(request.instance);
  const observed = await observeControlPlane(
    deps,
    locked.target,
    tag,
    request.instance,
    request.assetsSha256,
    new Set(created),
    new Set(applied.stopped),
  );
  const currentControlPlane = observed.planned;
  for (const approved of controlPlane) {
    if (created.includes(approved.key)) continue;
    const current = currentControlPlane.find((item) => item.key === approved.key);
    if (current === undefined || current.observation !== approved.observation) {
      await log.finish("refused", "refused", undefined, WORKERS_STAGE);
      return {
        kind: "stale",
        planId: locked.planId,
        reasons: [{ kind: "paseo_changed", key: approved.key, hostname: approved.hostname }],
      };
    }
  }
  let activityView: PeerView | undefined;
  const deferred = new Map<HostKey, Deferral>();
  const unsynchronized = new Map<HostKey, RepositorySkip>();
  const deferredControl: ControlPlaneOutcome[] = [];
  for (const plan of controlPlane) {
    // A worker answering in an older host protocol version (`unavailable:unsupported_protocol`,
    // as every release before version 2 does) still has its agents read, in its own version,
    // read-only, so an upgrade never installs under busy agents; one answering in a newer
    // version is not asked, and defers like unknown activity (§Pre-activation deferral).
    const version = observed.otherProtocol.get(plan.key);
    if (
      created.includes(plan.key) ||
      !(plan.observation.startsWith("{") || version !== undefined) ||
      !plan.changes.some((change) => classifyChange(change) === "maintenance")
    )
      continue;
    activityView ??= await deps.peers.view();
    const location = locateWorker(activityView, plan, tag);
    const activity = workerActivity(
      version !== undefined && version > HOST_PROTOCOL_VERSION
        ? { kind: "unknown", reason: "its release speaks a newer host protocol version" }
        : location.kind === "found" && deps.controlPlane !== undefined
          ? await (version !== undefined
              ? deps.controlPlane.versionOneAgents(location.worker)
              : deps.controlPlane.agents(location.worker))
          : { kind: "unknown", reason: "worker activity could not be read" },
    );
    if (activity.kind !== "idle") {
      const pending = plan.changes.filter((change) => classifyChange(change) === "maintenance");
      const deferral = maintenanceDeferral(plan, pending, activity);
      deferred.set(plan.key, deferral);
      // Its release's repository sync would answer in its own version, which this one cannot
      // read: the repositories stage sends it nothing, with the deferral's own next action.
      if (version !== undefined)
        unsynchronized.set(plan.key, {
          summary: otherProtocolRepositories(version, locked.target.release),
          nextAction: deferral.nextAction,
        });
      deferredControl.push({
        key: plan.key,
        hostname: plan.hostname,
        kind: "deferred",
        pending,
        reloaded: false,
        ...deferral,
      });
    }
  }
  const stage = await applyWorkers(
    { ...deps, clock: request.clock },
    {
      tag,
      release: locked.target.release,
      projections: projectHosts(request.instance, locked.target.factoryId, locked.target.release),
      created,
      deferred,
      stopped: applied.stopped,
    },
    (outcomes) => log.workers(outcomes),
  );
  if (stage.kind === "interrupted") return interruptedUnder(log, stage.installing, stage.waiting);
  if (deps.interrupted()) return interruptedUnder(log);
  const result = rolloutResult(stage.outcomes);
  const status = result === "installed" ? "succeeded" : result;
  const failure = stage.outcomes.find((outcome) => outcome.kind === "failed");
  const reason =
    failure?.kind === "failed" ? `worker ${failure.key}: ${failure.summary}` : undefined;
  const finishWorkers = () =>
    log.finish(result, status, reason, WORKERS_STAGE).then(() => undefined, reasonOf);

  // A failed worker rollout stops before repository mutation.
  if (result === "failed") return finished(stage.outcomes, await finishWorkers());
  return repositoriesStage(
    deps,
    request,
    locked,
    { log, progress },
    stage.outcomes,
    result,
    controlPlane,
    deferredControl,
    unsynchronized,
    finished,
  );
}

/** Repository reconciliation under the same approved plan, lock and operation record. */
async function repositoriesStage(
  deps: FactoryApplyDependencies,
  request: FactoryApplyRequest,
  locked: LockedApply,
  { log, progress }: Tracking,
  workerOutcomes: readonly WorkerOutcome[],
  workerResult: "installed" | "partial",
  controlPlanePlan: readonly PlannedControlPlane[],
  deferredControl: readonly ControlPlaneOutcome[],
  unsynchronized: ReadonlyMap<HostKey, RepositorySkip>,
  finished: (
    outcomes: readonly WorkerOutcome[],
    recordFailure: string | undefined,
    post?: PostWorkers,
  ) => Extract<FactoryApply, { readonly kind: "applied" }>,
): Promise<FactoryApply> {
  const tag = requireTag(request.instance);
  await log.stage(workerResult, WORKERS_STAGE);
  await log.stage("synchronizing", REPOSITORIES_STAGE);
  progress.step = "repositories";
  const repositoryStage = await applyRepositories(
    { peers: deps.peers, transport: deps.transport },
    {
      factoryId: locked.target.factoryId,
      tag,
      hosts: request.instance.hosts ?? [],
      repositories: request.instance.repositories ?? [],
      stopped: workerOutcomes.filter((outcome) => outcome.kind === "stopped").map(({ key }) => key),
      unsynchronized,
    },
  );
  if (deps.interrupted()) return interruptedUnder(log);
  await log.repositories(repositoryStage.outcomes);
  const repositoryStatus = repositoryStage.outcomes.every(repositoriesComplete)
    ? "synchronized"
    : "partial";
  await log.stage(repositoryStatus, REPOSITORIES_STAGE);
  const operationStatus =
    workerResult === "partial" || repositoryStatus === "partial" ? "partial" : "succeeded";
  const finishRepositories = () =>
    log
      .finish(repositoryStatus, operationStatus, undefined, REPOSITORIES_STAGE)
      .then(() => undefined, reasonOf);
  const { controlPlane, workflowQueue } = deps;
  if (controlPlane === undefined)
    return finished(workerOutcomes, await finishRepositories(), {
      repositories: repositoryStage.outcomes,
    });
  return phaseThree(
    { deps, controlPlane, workflowQueue, request, locked, log, progress },
    {
      tag,
      result: workerResult,
      outcomes: workerOutcomes,
      repositories: repositoryStage.outcomes,
      controlPlanePlan,
      deferredControl,
    },
    async (post, recordFailure) => finished(workerOutcomes, recordFailure, post),
  );
}

/** A worker's repositories are as complete as this apply makes them: synchronized, or stopped. */
function repositoriesComplete(outcome: RepositoryOutcome): boolean {
  return outcome.kind === "synchronized" || outcome.kind === "stopped";
}

/** factory.json's `tailscale.tag`; missing is an error, never a default (`checkPlannable` has it). */
function requireTag(instance: FactoryInstance): string {
  const tag = instance.tailscale?.tag;
  if (tag === undefined)
    throw new Error("factory.json has no tailscale.tag, which every worker's device must carry");
  return tag;
}

function controlPlaneStageStatus(outcomes: readonly ControlPlaneOutcome[]) {
  if (outcomes.some((outcome) => outcome.kind === "failed")) return "failed";
  return outcomes.some((outcome) => outcome.kind === "deferred") ? "deferred" : "reconciled";
}

/** A skipped worker, like a pending one, leaves the stage pending: a later apply completes it. */
function dispatchStageStatus(outcomes: readonly DispatchOutcome[]) {
  if (outcomes.some((outcome) => outcome.kind === "failed")) return "failed";
  return outcomes.some((outcome) => outcome.kind === "pending" || outcome.kind === "skipped")
    ? "pending"
    : "active";
}

function phaseThreeCallbacks(log: OperationLog, progress: Progress) {
  return {
    onControlPlane: async (outcomes: readonly ControlPlaneOutcome[]) => {
      await log.controlPlane(outcomes);
      await log.stage(controlPlaneStageStatus(outcomes), CONTROL_PLANE_STAGE);
    },
    beforeDispatch: async () => {
      progress.step = "dispatch";
      await log.stage("reconciling", DISPATCH_STAGE);
    },
    onDispatch: async (outcomes: readonly DispatchOutcome[]) => {
      await log.dispatch(outcomes);
      await log.stage(dispatchStageStatus(outcomes), DISPATCH_STAGE);
    },
    beforeVerification: async () => {
      progress.step = "verification";
      await log.stage("reconciling", VERIFICATION_STAGE);
    },
  };
}

/** Runs the phase-3 stages under the lock, recording the workers stage done first. */
async function phaseThree(
  ctx: {
    readonly deps: FactoryApplyDependencies;
    readonly controlPlane: ControlPlane;
    readonly workflowQueue?: WorkflowQueue;
    readonly request: FactoryApplyRequest;
    readonly locked: LockedApply;
    readonly log: OperationLog;
    readonly progress: Progress;
  },
  about: {
    readonly tag: string;
    readonly result: "installed" | "partial";
    readonly outcomes: readonly WorkerOutcome[];
    readonly repositories: readonly RepositoryOutcome[];
    readonly controlPlanePlan: readonly PlannedControlPlane[];
    readonly deferredControl: readonly ControlPlaneOutcome[];
  },
  applied: (post: PostWorkers, recordFailure: string | undefined) => Promise<FactoryApply>,
): Promise<FactoryApply> {
  const { deps, controlPlane, workflowQueue, request, locked, log, progress } = ctx;
  if (deps.interrupted()) return interruptedUnder(log);
  progress.step = "control-plane";
  await log.stage("reconciling", CONTROL_PLANE_STAGE);
  const post = await postWorkersStages(deps, controlPlane, workflowQueue, request, {
    factoryId: locked.target.factoryId,
    region: locked.target.region,
    tag: about.tag,
    workers: about.outcomes,
    repositories: about.repositories,
    controlPlanePlan: about.controlPlanePlan,
    deferredControl: about.deferredControl,
    ...phaseThreeCallbacks(log, progress),
  });
  if ("interrupted" in post) return interruptedUnder(log);
  return finishPhaseThree(log, about, post, applied);
}

/** The phase-3 stages' outcomes, carried in the applied result. */
interface PostWorkers {
  readonly repositories: readonly RepositoryOutcome[];
  readonly controlPlane?: readonly ControlPlaneOutcome[];
  readonly dispatch?: readonly DispatchOutcome[];
  readonly verification?: FactoryVerification;
}

function phaseThreePartial(
  about: {
    readonly result: "installed" | "partial";
    readonly repositories: readonly RepositoryOutcome[];
  },
  post: PostWorkers & { readonly verification: FactoryVerification },
): boolean {
  return (
    about.result === "partial" ||
    !about.repositories.every(repositoriesComplete) ||
    post.controlPlane?.some((outcome) => outcome.kind === "deferred") === true ||
    !post.verification.ready
  );
}

function reconciliationFailure(
  post: PostWorkers,
): DispatchOutcome | ControlPlaneOutcome | undefined {
  return (
    post.dispatch?.find((outcome) => outcome.kind === "failed") ??
    post.controlPlane?.find((outcome) => outcome.kind === "failed")
  );
}

function reconciliationFailureReason(
  failure: DispatchOutcome | ControlPlaneOutcome | undefined,
): string | undefined {
  if (failure === undefined) return undefined;
  const key = "key" in failure ? `${failure.key}: ` : "";
  return `${key}${"summary" in failure ? failure.summary : "phase-three reconciliation failed"}`;
}

async function finishPhaseThree(
  log: OperationLog,
  about: {
    readonly result: "installed" | "partial";
    readonly repositories: readonly RepositoryOutcome[];
  },
  post: PostWorkers,
  applied: (post: PostWorkers, recordFailure: string | undefined) => Promise<FactoryApply>,
): Promise<FactoryApply> {
  if (post.verification === undefined) return finishUnverified(log, about, post, applied);
  const verified = { ...post, verification: post.verification };
  return finishVerified(log, about, verified, applied);
}

async function finishUnverified(
  log: OperationLog,
  about: {
    readonly result: "installed" | "partial";
    readonly repositories: readonly RepositoryOutcome[];
  },
  post: PostWorkers,
  applied: (post: PostWorkers, recordFailure: string | undefined) => Promise<FactoryApply>,
): Promise<FactoryApply> {
  const incomplete = about.result === "partial" || !about.repositories.every(repositoriesComplete);
  const recordFailure = await finishControlPlane(
    log,
    incomplete ? "partial" : "succeeded",
    post.controlPlane ?? [],
  );
  return applied(post, recordFailure);
}

async function finishVerified(
  log: OperationLog,
  about: {
    readonly result: "installed" | "partial";
    readonly repositories: readonly RepositoryOutcome[];
  },
  verified: PostWorkers & { readonly verification: FactoryVerification },
  applied: (post: PostWorkers, recordFailure: string | undefined) => Promise<FactoryApply>,
): Promise<FactoryApply> {
  await log.verification(verified.verification);
  const failure = reconciliationFailure(verified);
  const outcome =
    failure === undefined
      ? phaseThreePartial(about, verified)
        ? "partial"
        : "succeeded"
      : "failed";
  const stageStatus =
    failure === undefined ? (verified.verification.ready ? "verified" : "pending") : "failed";
  const recordFailure = await log
    .finish(stageStatus, outcome, reconciliationFailureReason(failure), VERIFICATION_STAGE)
    .then(() => undefined, reasonOf);
  return applied(verified, recordFailure);
}

async function finishControlPlane(
  log: OperationLog,
  baseStatus: "succeeded" | "partial",
  outcomes: readonly ControlPlaneOutcome[],
): Promise<string | undefined> {
  const failure = outcomes.find((outcome) => outcome.kind === "failed");
  const deferred = outcomes.some((outcome) => outcome.kind === "deferred");
  const operationStatus =
    failure !== undefined
      ? "failed"
      : baseStatus === "partial" || deferred
        ? "partial"
        : "succeeded";
  const stageStatus = failure !== undefined ? "failed" : deferred ? "deferred" : "reconciled";
  const reason =
    failure?.kind === "failed" ? `control-plane ${failure.key}: ${failure.summary}` : undefined;
  return log
    .finish(stageStatus, operationStatus, reason, CONTROL_PLANE_STAGE)
    .then(() => undefined, reasonOf);
}

function paseoHealthOf(health: ControlPlaneHealth): PaseoHealth {
  if (health === "healthy") return "healthy";
  return health === "unhealthy" ? "unhealthy" : "unknown";
}

/**
 * One worker's control-plane reconciliation and Paseo health, or unknown when it was not
 * reconciled, and where the tailnet locates it, or why it does not.
 */
interface WorkerControlPlane {
  readonly control: ControlPlaneOutcome | undefined;
  readonly location: TailnetLocation;
  readonly paseoHealth: PaseoHealth;
}

async function reconcileWorkerControlPlane(
  controlPlane: ControlPlane,
  view: PeerView,
  tag: string,
  worker: WorkerOutcome,
  projection: HostProjection,
  changes: readonly ChangeType[],
  observation: string | undefined,
): Promise<WorkerControlPlane> {
  const identity: WorkerIdentity = { key: worker.key, hostname: worker.hostname };
  const location = locateWorker(view, identity, tag, thenRerunApply);
  if (location.kind !== "found") return { control: undefined, location, paseoHealth: "unknown" };
  const control = await applyControlPlane(
    { controlPlane },
    {
      worker: identity,
      address: location.worker,
      changes,
      projection,
      ...(observation === "no-release" ? { activity: { kind: "idle" as const } } : {}),
    },
  );
  if (control.kind === "failed") return { control, location, paseoHealth: "unknown" };
  const health = await controlPlane.health(location.worker);
  const paseoHealth = paseoHealthOf(health);
  if (health === "healthy") return { control, location, paseoHealth };
  return {
    control: {
      ...identity,
      kind: "failed",
      summary: `Paseo health verification was ${health}`,
      nextAction: `Check \`systemctl status paseo.service\` on ${worker.hostname}, then rerun \`fffactory apply\``,
    },
    location,
    paseoHealth,
  };
}

/**
 * The dispatch inputs for one worker the workers stage did not defer, from the earlier stages'
 * outcomes and factory.json: the workers stage's skip, carried as it is; the tailnet's reason
 * when it no longer locates an installed worker; otherwise its gate inputs and address.
 */
function dispatchInputFor(
  worker: WorkerOutcome,
  settings: DispatchSettings | undefined,
  repo: RepositoryOutcome | undefined,
  cp: WorkerControlPlane,
): DispatchWorker {
  const identity: WorkerIdentity = { key: worker.key, hostname: worker.hostname };
  if (worker.kind === "skipped")
    return { worker: identity, skip: { reason: "worker_skipped", ...outcomeWords(worker) } };
  // A failed rollout returns before the phase-3 stages, so only installed workers remain.
  if (worker.kind !== "installed")
    throw new Error(`worker ${worker.key} reached the dispatch stage after a failed rollout`);
  if (cp.location.kind !== "found")
    return {
      worker: identity,
      skip: { reason: "unreachable", ...outcomeWords(skipped(identity, cp.location.verdict)) },
    };
  return {
    worker: identity,
    address: cp.location.worker,
    settings,
    releaseHealthy: true,
    githubCredential: githubCredential(worker.verification),
    githubDelivered: worker.delivered.includes("github"),
    repositorySync: repo?.kind === "synchronized" ? "ready" : "pending",
    paseoHealth: cp.paseoHealth,
  };
}

/** A skip's own words: its summary and next action. */
function outcomeWords(outcome: { readonly summary: string; readonly nextAction: string }) {
  return { summary: outcome.summary, nextAction: outcome.nextAction };
}

/**
 * Apply's phase-3 stages under the lock, after the workers stage: the repository stage, then for
 * each worker the control-plane stage and its Paseo health, then the dispatch stage over the gate
 * inputs the earlier stages produced, and finally the end-to-end verification. Each stage keeps
 * the skip-not-stopping discipline; an interrupt between stages ends them at once.
 */
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: stage ordering and interrupt checks remain explicit
async function postWorkersStages(
  deps: FactoryApplyDependencies,
  controlPlane: ControlPlane,
  workflowQueue: WorkflowQueue | undefined,
  request: FactoryApplyRequest,
  about: {
    readonly factoryId: FactoryId;
    readonly region: string;
    readonly tag: string;
    readonly workers: readonly WorkerOutcome[];
    readonly repositories: readonly RepositoryOutcome[];
    readonly controlPlanePlan: readonly PlannedControlPlane[];
    readonly deferredControl: readonly ControlPlaneOutcome[];
    readonly onControlPlane: (outcomes: readonly ControlPlaneOutcome[]) => Promise<void>;
    readonly beforeDispatch: () => Promise<void>;
    readonly onDispatch: (outcomes: readonly DispatchOutcome[]) => Promise<void>;
    readonly beforeVerification: () => Promise<void>;
  },
): Promise<PostWorkers | { readonly interrupted: true }> {
  const { tag, workers, repositories, controlPlanePlan, deferredControl } = about;
  const hosts = request.instance.hosts ?? [];

  const view = await deps.peers.view();
  if (deps.interrupted()) return { interrupted: true };
  const hostByKey = new Map(hosts.map((host) => [host.key, host]));
  const repoByKey = new Map(repositories.map((outcome) => [outcome.key, outcome]));
  const controlOutcomes: ControlPlaneOutcome[] = [...deferredControl];
  const dispatchWorkers: DispatchWorker[] = [];
  for (const worker of workers) {
    const host = hostByKey.get(worker.key);
    // The workers stage projected exactly factory.json's hosts, so each worker has its host.
    if (host === undefined)
      throw new Error(`worker ${worker.key} is not one of factory.json's hosts`);
    // A stopped worker is sent nothing by any stage.
    if (worker.kind === "stopped") {
      const identity = { key: worker.key, hostname: worker.hostname };
      controlOutcomes.push({ ...identity, kind: "stopped" });
      if (workflowQueue !== undefined) dispatchWorkers.push({ worker: identity, stopped: true });
      continue;
    }
    // A deferred worker bypasses the control-plane stage, its outcome already the deferral, and
    // dispatch sends it nothing, naming the deferral even if the workers stage skipped it for
    // another reason first. Any other skipped worker the tailnet locates is still reconciled.
    // TODO(re-evaluate when a worker the workers stage skipped for a reason other than deferral
    // fails an apply in the control-plane stage): skip the control-plane stage for every
    // workers-stage skip, as dispatch does, not only a deferral.
    const deferral = deferredControl.find((item) => item.key === worker.key);
    if (deferral?.kind === "deferred") {
      if (workflowQueue !== undefined)
        dispatchWorkers.push({
          worker: { key: worker.key, hostname: worker.hostname },
          skip: { reason: "deferred", ...preActivationDeferral(deferral) },
        });
      continue;
    }
    const cp = await reconcileWorkerControlPlane(
      controlPlane,
      view,
      tag,
      worker,
      projectHost(request.instance, about.factoryId, request.release, host),
      controlPlanePlan.find((item) => item.key === worker.key)?.changes ?? [],
      controlPlanePlan.find((item) => item.key === worker.key)?.observation,
    );
    if (deps.interrupted()) return { interrupted: true };
    if (cp.control !== undefined) controlOutcomes.push(cp.control);
    if (workflowQueue !== undefined)
      dispatchWorkers.push(
        dispatchInputFor(
          worker,
          dispatchSettingsOf(request.instance, host.key),
          repoByKey.get(worker.key),
          cp,
        ),
      );
  }
  await about.onControlPlane(controlOutcomes);
  if (workflowQueue === undefined) return { repositories, controlPlane: controlOutcomes };
  await about.beforeDispatch();
  const dispatch = await applyDispatch({ workflowQueue }, { workers: dispatchWorkers });
  if (deps.interrupted()) return { interrupted: true };
  await about.onDispatch(dispatch.outcomes);
  await about.beforeVerification();
  const placed = request.instance.foreman?.host;
  const foreman =
    placed === undefined
      ? undefined
      : await verifyForeman(
          {
            transport: deps.transport,
            backendPort: controlPlane.tailnetPort,
            machines: () => deps.machines.list(request.credentials, about.region, about.factoryId),
          },
          { foreman: placed, workers, view, tag },
        );
  if (deps.interrupted()) return { interrupted: true };
  const verification = verifyFactory({
    workers,
    repositories,
    controlPlane: controlOutcomes,
    dispatch: dispatch.outcomes,
    ...(foreman === undefined ? {} : { foreman }),
  });
  return {
    repositories,
    controlPlane: controlOutcomes,
    dispatch: dispatch.outcomes,
    verification,
  };
}

/** The infrastructure stage under the lock: its changes, then their approval and application. */
async function infrastructureStage(
  deps: FactoryApplyDependencies,
  request: FactoryApplyRequest,
  locked: LockedApply,
  tracking: Tracking,
): Promise<FactoryApply> {
  const { log } = tracking;
  await log.start();
  if (deps.interrupted()) return interruptedUnder(log);
  // Read once, under the lock that `worker stop|start` also take: the plan approved, its
  // refusals and the stages after it all go by this one look at which machines are stopped.
  const machines = await declaredMachines(deps.machines, request, locked.target);
  if (deps.interrupted()) return interruptedUnder(log);
  const ready = await infrastructureChanges(
    deps,
    request.instance,
    request.terraformDirectory,
    locked,
    machines,
  );
  if (deps.interrupted()) return interruptedUnder(log);
  if (ready.kind !== "ready") {
    await log.finish("refused", "refused");
    return ready;
  }
  // A saved plan skips the workers stopped when it was made, which are stopped still.
  const stopped = locked.saved?.stopped_workers ?? (machines.stopped ?? []).map(({ key }) => key);
  const controlPlane =
    locked.saved?.control_plane ??
    (await planControlPlane(
      deps,
      locked.target,
      requireTag(request.instance),
      request.instance,
      request.assetsSha256,
      new Set(
        createdWorkers(ready.changes, declaredWorkers(request.instance, locked.target.factoryId)),
      ),
      new Set(stopped),
    ));
  const dispatch =
    locked.saved?.dispatch ?? plannedDispatch(request.instance, locked.target.factoryId);
  const review = factoryPlanReview({
    target: locked.target,
    changes: ready.changes,
    instance: request.instance,
    controlPlane,
    dispatch,
    stopped,
    pinMove: request.pinUpdate?.move,
    migration: request.pinUpdate?.migration,
    archive: ready.archive,
  });
  return approveAndApply(deps, request, locked, tracking, review);
}

/** Every step of the operation that runs under the lock, which it settles at the end. */
async function underLock(
  deps: FactoryApplyDependencies,
  request: FactoryApplyRequest,
  locked: LockedApply,
): Promise<FactoryApply> {
  const log = operationLog(deps, locked, request);
  const progress: Progress = { step: "planning" };
  try {
    return await infrastructureStage(deps, request, locked, { log, progress });
  } catch (error) {
    if (deps.interrupted()) return interruptedUnder(log);
    // TODO(re-evaluate when an apply ends with Terraform's state lock left behind): a Terraform
    // killed at its deadline's grace period can leave its S3 state lock held, which fails later
    // plans; offer a guided unlock instead of leaving it to Terraform's error.
    const reason = reasonOf(error);
    // The failure, and what Terraform may have changed, are reported even when its record is not.
    const recordFailure = await log
      .finish("failed", "failed", reason, STAGE_OF[progress.step])
      .then(() => undefined, reasonOf);
    return {
      kind: "failed",
      step: progress.step,
      reason,
      diagnosticsFile: diagnosticsFileOf(error),
      operation: log.location,
      recordFailure,
    };
  } finally {
    await settle(deps, locked);
  }
}

/**
 * Takes the lock, bootstrapping the backend first when allowed, then runs under it. Neither a
 * saved plan, made against an existing bucket, nor an upgrade, whose approval is its pin
 * move's and plan's, ever bootstraps.
 */
async function lockAndApply(
  deps: FactoryApplyDependencies,
  request: FactoryApplyRequest,
  prepared: Omit<LockedApply, "lock" | "bootstrapped"> & { readonly planId: string },
): Promise<FactoryApply> {
  const { files, saved, planId } = prepared;
  const start = await beginFactoryOperation(deps, {
    ...request,
    planFile: files.backend,
    operation: request.operation ?? "apply",
    mayBootstrap: saved === undefined && request.pinUpdate === undefined,
  });
  switch (start.kind) {
    case "acquired":
      if (deps.interrupted()) return { kind: "interrupted", locked: true, record: undefined };
      return underLock(deps, request, {
        ...prepared,
        lock: start.lock,
        bootstrapped: start.bootstrapped,
      });
    case "missing":
      if (request.pinUpdate !== undefined) return { kind: "no_state_bucket" };
      return { kind: "stale", planId, reasons: [{ kind: "state_bucket_missing" }] };
    case "declined":
      return { kind: "declined", stage: "backend" };
    case "interrupted":
      return { kind: "interrupted", locked: false };
    default:
      return start;
  }
}

/**
 * Applies the factory after the account check allowed the caller: the CLI/pin match guard
 * and factory.json's completeness first, then a named saved plan's local freshness, then
 * backend bootstrap if needed and the lock, then under the lock the infrastructure stage and
 * the workers stage. A named saved bootstrap plan is applied exactly instead, and apply stops
 * once it is recorded.
 */
export async function applyFactory(
  deps: FactoryApplyDependencies,
  request: FactoryApplyRequest,
): Promise<FactoryApply> {
  const plannable = checkPlannable(request);
  if (!plannable.ok) return plannable.refusal;
  const { bucket, target } = plannable;
  const now = request.clock();
  await deps.planStore.prune(bucket.factoryId, now);
  const choice = await savedPlan(deps, request, target, now);
  if (choice.kind === "found_bootstrap") return applyBootstrapPlan(deps, request, target, choice);
  if (choice.kind !== "none" && choice.kind !== "found") return choice;
  const saved = choice.kind === "found" ? choice : undefined;
  const planId = saved?.plan.plan_id ?? newPlanId(request.randomBytes);
  const files = saved?.files ?? (await deps.planStore.create(bucket.factoryId, planId));
  try {
    return await lockAndApply(deps, request, {
      target,
      files,
      saved: saved?.plan,
      savedDigest: saved?.digest,
      planId,
    });
  } finally {
    if (saved === undefined) await deps.planStore.remove(bucket.factoryId, planId);
  }
}
