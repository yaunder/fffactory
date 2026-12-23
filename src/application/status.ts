/**
 * `fffactory status`: every declared host as the factory's EC2 instances, the operator's
 * tailnet view and the worker's own inspection show it now, the foreman as `host foreman
 * inspect` on its host shows it, and a public foreman's endpoint as the factory root's Terraform
 * outputs name it. Read-only: it takes no lock, writes nothing and stores no result, so an
 * unreachable worker's release, and an unreachable foreman, are unknown.
 */
import type { AccountExpectation, CredentialSelection } from "../domain/aws-account";
import { accountExpectation } from "../domain/aws-account";
import { agentActivity } from "../domain/control-plane";
import { hostProjectionSha256, projectHost, type Sha256 } from "../domain/host-projection";
import {
  assessCompleteness,
  deliveredAccounts,
  dispatchSettingsOf,
  type FactoryId,
  type FactoryInstance,
  type Host,
  parseRelease,
  type Release,
} from "../domain/instance";
import { hostName } from "../domain/resource-naming";
import type { ForemanRead } from "../domain/foreman";
import {
  ec2InventoryCheck,
  foremanStatus,
  foremanUnread,
  inspectionVerdict,
  locateWorker,
  type MachineInventory,
  machineFacts,
  machineVerdict,
  type StatusReport,
  statusReport,
  tailnetCheck,
  type WorkerStatus,
} from "../domain/status";
import type { PeerView, WorkerAddress } from "../domain/tailnet";
import type { CallerIdentity } from "./caller-identity";
import { type ControlPlane, readAgents } from "./control-plane";
import type { HostTransport } from "./host-transport";
import { inspectForeman } from "./inspect-foreman";
import { inspectWorker } from "./inspect-worker";
import { inspectRepositories, type RepositoryObservation } from "./inspect-repositories";
import { inspectDispatch } from "./inspect-dispatch";
import type { DispatchInspection } from "../domain/dispatch-projection";
import type { MachineInventorySource } from "./machine-inventory";
import type { ForemanEndpoint } from "../domain/foreman-endpoint";
import { stateBucketOf } from "./factory-lock";
import { readForemanEndpoint } from "./foreman-endpoint";
import { factoryTarget } from "./plan-factory";
import type { Provisioner } from "./provisioner";
import { type AccountRequirement, requireExpectedAccount } from "./require-expected-account";
import type { TailnetPeers } from "./tailnet-peers";

export interface StatusDependencies {
  readonly identity: CallerIdentity;
  readonly machines: MachineInventorySource;
  readonly peers: TailnetPeers;
  readonly transport: HostTransport;
  /** Reads each reached worker's agents; without one, their activity is unknown. */
  readonly controlPlane: ControlPlane | undefined;
  /** Digests the host projection each worker should hold. */
  readonly sha256: Sha256;
  /** Reads the factory root's Terraform outputs, only for a public foreman's endpoint. */
  readonly provisioner: Provisioner;
  /** This release's Terraform tree, materialized only when the outputs are read. */
  readonly terraformDirectory: () => Promise<string>;
}

export interface StatusRequest {
  readonly instance: FactoryInstance;
  readonly credentials: CredentialSelection;
  /** The release this fffactory is (`cli/release.ts`). */
  readonly running: Release;
}

/** The factory the report is about. */
export interface StatusTarget {
  readonly factoryId: FactoryId;
  readonly accountId: string;
  readonly region: string;
  /** The release factory.json pins. */
  readonly release: Release;
}

export type StatusOutcome =
  /** factory.json cannot be inspected until these fields are set. */
  | { readonly kind: "incomplete"; readonly missing: readonly string[] }
  | {
      readonly kind: "account_refused";
      readonly requirement: Extract<AccountRequirement, { readonly allowed: false }>;
      readonly expectation: AccountExpectation;
    }
  | { readonly kind: "report"; readonly target: StatusTarget; readonly report: StatusReport };

interface Observed {
  readonly inventory: MachineInventory;
  readonly view: PeerView;
  /** factory.json's `tailscale.tag`, which the worker's device must carry. */
  readonly tag: string;
  /** The release this fffactory is, which a verdict's next action may name for apply. */
  readonly running: Release;
}

/**
 * A worker's status, and on the foreman's host the foreman's inspection, read beside the
 * worker's other reads once it shows an active release; undefined when it was not asked.
 */
interface HostStatus {
  readonly worker: WorkerStatus;
  readonly foreman: ForemanRead | undefined;
}

async function hostStatus(
  deps: Pick<StatusDependencies, "transport" | "controlPlane" | "sha256">,
  target: StatusTarget,
  observed: Observed,
  instance: FactoryInstance,
  host: Host,
): Promise<HostStatus> {
  let foreman: Promise<ForemanRead> | undefined;
  const asksForeman = instance.foreman?.host === host.key;
  const worker = await workerStatus(deps, target, observed, instance, host, (address) => {
    if (asksForeman) foreman = inspectForeman(deps.transport, address);
  });
  return { worker, foreman: await foreman };
}

async function workerStatus(
  {
    transport,
    controlPlane,
    sha256,
  }: Pick<StatusDependencies, "transport" | "controlPlane" | "sha256">,
  target: StatusTarget,
  observed: Observed,
  instance: FactoryInstance,
  host: Host,
  /** Called once the worker is reached with an active release, beside its other reads. */
  reached: (worker: WorkerAddress) => void,
): Promise<WorkerStatus> {
  const hostname = hostName(target.factoryId, host.key);
  const identity = { key: host.key, hostname };
  const machine = machineFacts(observed.inventory, host.key);
  const facts = { machine: machine.machine, instanceId: machine.instanceId };
  const unknown = {
    release: "unknown",
    configuration: "unknown",
    installation: "unknown",
    enrollment: null,
    repositories: "unknown" as const,
    unmanagedRepositories: null,
    dispatch: "unknown" as const,
    dispatchBlockers: null,
    activity: agentActivity(undefined),
  };
  const blocked = machineVerdict(machine, host.key);
  if (blocked) return { ...identity, ...facts, tailnet: "not_checked", ...unknown, ...blocked };
  const location = locateWorker(observed.view, identity, observed.tag);
  if (location.kind === "blocked")
    return { ...identity, ...facts, ...unknown, tailnet: location.tailnet, ...location.verdict };
  const inspection = await inspectWorker(transport, location.worker);
  const { verdict, ...inspected } = inspectionVerdict(inspection, {
    hostname,
    release: target.release,
    running: observed.running,
    configurationSha256: hostProjectionSha256(
      projectHost(instance, target.factoryId, target.release, host),
      sha256,
    ),
    delivered: deliveredAccounts(instance, host.key).map(({ id }) => id),
  });
  if (inspection.kind !== "inspected" || inspection.inspection.release.state !== "active")
    return {
      ...identity,
      ...facts,
      tailnet: "online",
      ...inspected,
      repositories: "unknown",
      unmanagedRepositories: null,
      dispatch: "unknown",
      dispatchBlockers: null,
      activity: agentActivity(undefined),
      ...verdict,
    };
  const reads = Promise.all([
    inspectRepositories(transport, location.worker),
    inspectDispatch(transport, location.worker),
  ]);
  // The foreman's inspection runs as fffactory-admin, never through the activator, so it goes
  // beside them.
  reached(location.worker);
  const [repository, dispatch] = await reads;
  // Only once dispatch has been read: both go through the worker's activator, which runs one
  // operation at a time. The work inspection is never asked for: it can hold the activator for
  // minutes (D12).
  const agents = await readAgents(controlPlane, location.worker);
  const repositoryFacts = {
    repositories: repository.state,
    unmanagedRepositories:
      repository.state === "synchronized" || repository.state === "unresolved"
        ? repository.unmanaged
        : null,
  } as const;
  const repositoryVerdict = assessRepositories(repository, verdict);
  const dispatchVerdict = assessDispatch(
    dispatch,
    dispatchSettingsOf(instance, host.key)?.enabled === true,
    repositoryVerdict,
  );
  return {
    ...identity,
    ...facts,
    tailnet: "online",
    ...inspected,
    ...repositoryFacts,
    dispatch: dispatch.state,
    dispatchBlockers: "blockers" in dispatch ? dispatch.blockers : null,
    activity: agentActivity(agents),
    ...dispatchVerdict,
  };
}

/** A failed dispatch's reason, the worker's in fffactory's words, such as what drifted. */
function failureDetails(dispatch: DispatchInspection): string[] {
  return dispatch.state === "failed" ? [`Dispatch: ${dispatch.reason}`] : [];
}

function assessDispatch(
  dispatch: DispatchInspection,
  requested: boolean,
  base: Pick<WorkerStatus, "status" | "summary" | "details" | "nextAction">,
): Pick<WorkerStatus, "status" | "summary" | "details" | "nextAction"> {
  const blockerDetails =
    "blockers" in dispatch ? dispatch.blockers.map((gate) => `Dispatch blocker: ${gate}`) : [];
  if (base.status !== "ready") return { ...base, details: [...base.details, ...blockerDetails] };
  if (!requested && dispatch.state === "not_requested") return base;
  if (requested && dispatch.state === "active") return base;
  if (dispatch.state === "pending")
    return {
      status: "not_ready",
      summary: "Dispatch is pending",
      details: blockerDetails,
      nextAction: "Resolve the dispatch blockers, then rerun `fffactory apply`.",
    };
  if (dispatch.state === "none")
    return {
      status: "not_ready",
      summary: "Dispatch has not been reconciled",
      details: [],
      nextAction: "Reconcile dispatch with `fffactory apply`, then rerun `fffactory status`.",
    };
  return {
    status: "error",
    summary:
      dispatch.state === "active" || dispatch.state === "not_requested"
        ? "Dispatch does not match factory.json"
        : "Dispatch state could not be verified",
    details: [...blockerDetails, ...failureDetails(dispatch)],
    nextAction: "Repair dispatch with `fffactory apply`, then rerun `fffactory status`.",
  };
}

function assessRepositories(
  repositories: RepositoryObservation,
  base: Pick<WorkerStatus, "status" | "summary" | "details" | "nextAction">,
): Pick<WorkerStatus, "status" | "summary" | "details" | "nextAction"> {
  const unmanaged =
    repositories.state === "synchronized" || repositories.state === "unresolved"
      ? repositories.unmanaged.map((path) => `Unmanaged repository: ${path}`)
      : [];
  if (base.status !== "ready") return { ...base, details: [...base.details, ...unmanaged] };
  switch (repositories.state) {
    case "synchronized":
      return { ...base, details: [...base.details, ...unmanaged] };
    case "unresolved":
      return {
        status: "not_ready",
        summary: "One or more placed repositories are unresolved",
        details: unmanaged,
        nextAction: "Resolve the reported checkouts, then rerun `fffactory apply`.",
      };
    case "none":
      return {
        status: "not_ready",
        summary: "Repositories have not been synchronized",
        details: [],
        nextAction: "Synchronize them with `fffactory apply`, then rerun `fffactory status`.",
      };
    case "unreadable":
    case "unknown":
      return {
        status: "error",
        summary: "The worker's repository result could not be read",
        details: [],
        nextAction: "Repair the worker with `fffactory apply`, then rerun `fffactory status`.",
      };
  }
}

/**
 * The foreman as its host's status read it, with the operators factory.json names: none without
 * one placed, unknown with why when its host was not asked.
 */
function foremanOf(
  instance: FactoryInstance,
  hosts: readonly HostStatus[],
  endpoint: ForemanEndpoint | undefined,
) {
  const placed = hosts.find(({ worker }) => worker.key === instance.foreman?.host);
  if (placed === undefined) return null;
  const { worker, foreman } = placed;
  const status = foremanStatus(
    worker,
    foreman ?? { kind: "not_read", reason: foremanUnread(worker) },
    instance.foreman?.operators ?? [],
  );
  return endpoint === undefined ? status : { ...status, endpoint };
}

/**
 * A public foreman's endpoint, from the factory root's Terraform outputs in the state bucket,
 * read with no lock; undefined without one, which runs no Terraform.
 */
function endpointOf(
  {
    provisioner,
    terraformDirectory,
  }: Pick<StatusDependencies, "provisioner" | "terraformDirectory">,
  instance: FactoryInstance,
  credentials: CredentialSelection,
): Promise<ForemanEndpoint | undefined> {
  return readForemanEndpoint(provisioner, instance, async () => {
    const bucket = stateBucketOf(instance, credentials);
    if (!bucket.ok) throw new Error("factory.json does not name its state bucket");
    return factoryTarget(bucket.bucket, await terraformDirectory());
  });
}

/**
 * Checks the account first, even though status changes nothing, then reads the EC2
 * inventory and the tailnet view once and inspects every reachable worker at once.
 */
export async function factoryStatus(
  deps: StatusDependencies,
  { instance, credentials, running }: StatusRequest,
): Promise<StatusOutcome> {
  const { missing } = assessCompleteness(instance);
  const { factory_id: factoryId, aws } = instance;
  const tag = instance.tailscale?.tag;
  const pinned = parseRelease(instance.release ?? "");
  if (missing.length > 0 || !factoryId || !aws?.account_id || !aws.region || !pinned.ok || !tag)
    return { kind: "incomplete", missing };
  const release = pinned.value;
  const expectation = accountExpectation(instance);
  const requirement = await requireExpectedAccount(deps.identity, { expectation, credentials });
  if (!requirement.allowed) return { kind: "account_refused", requirement, expectation };
  const target = { factoryId, accountId: aws.account_id, region: aws.region, release };
  const [inventory, view] = await Promise.all([
    deps.machines.list(credentials, aws.region, factoryId),
    deps.peers.view(),
  ]);
  const [hosts, endpoint] = await Promise.all([
    Promise.all(
      (instance.hosts ?? []).map((host) =>
        hostStatus(deps, target, { inventory, view, tag, running }, instance, host),
      ),
    ),
    endpointOf(deps, instance, credentials),
  ]);
  const workers = hosts.map(({ worker }) => worker);
  return {
    kind: "report",
    target,
    report: statusReport(
      [ec2InventoryCheck(inventory), tailnetCheck(view)],
      workers,
      foremanOf(instance, hosts, endpoint),
    ),
  };
}
