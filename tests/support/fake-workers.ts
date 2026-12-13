/**
 * Fakes for status and the host protocol: the EC2 inventory, the operator's tailnet view, an
 * SSH transport scripted per worker hostname, and this machine as a worker. None of them
 * runs `ssh` or `tailscale` or reaches AWS.
 */
import type { HostCommandOutcome, HostTransport } from "../../src/application/host-transport";
import type { MachineInventorySource } from "../../src/application/machine-inventory";
import type {
  MachineControl,
  MachineRequest,
  MachineTarget,
} from "../../src/application/machine-control";
import type { ObservedMachineState } from "../../src/domain/worker-lifecycle";
import type { TailnetAdmin, TailnetDeviceList } from "../../src/application/tailnet-admin";
import type { TailnetPeers } from "../../src/application/tailnet-peers";
import type { CredentialSelection } from "../../src/domain/aws-account";
import {
  controlPlaneProjection,
  type HostCredentials,
  type HostForeman,
  type HostLogArchive,
  hostProjection,
  hostProjectionJson,
  parseHostProjection,
} from "../../src/domain/host-projection";
import {
  HOST_PROTOCOL_VERSION,
  type HostInspection,
  hostInspectionJson,
} from "../../src/domain/host-protocol";
import { type ForemanInspection, foremanInspectionJson } from "../../src/domain/foreman";
import type { InspectedTick } from "../../src/domain/foreman-tick";
import {
  type HostApplyRecord,
  type HostApplyResult,
  hostApplyJson,
  INSTALL_STEPS,
  pendingSteps,
  type RecordedInstallation,
  withStep,
} from "../../src/domain/installation";
import type { FactoryId, HostKey, Release, SecretReference } from "../../src/domain/instance";
import { repositoryInspectionJson } from "../../src/domain/repository-placement";
import {
  dispatchInspectionJson,
  type DispatchInspection,
} from "../../src/domain/dispatch-projection";
import { ENROLLMENTS, type EnrollmentState, type Verification } from "../../src/domain/readiness";
import {
  type RepositoryWork,
  type WorkArchive,
  type WorkInspection,
  workInspectionJson,
} from "../../src/domain/work-inspection";
import type { Machine, MachineInventory } from "../../src/domain/status";
import type { VpcInventory } from "../../src/domain/teardown";
import type { PeerView, TailnetDevice, TailnetPeer, WorkerAddress } from "../../src/domain/tailnet";
import type { WorkerEndpoint } from "../../src/host/endpoint";
import { sha256Text } from "../../src/infrastructure/release-tarball";

/** An ed25519 public key in OpenSSH's format; test data, never a real host's. */
export const HOST_KEY =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIFakeHostKeyForTestsOnly0123456789abcdefghij";

/** The factory's tag: `tailscale.tag` in `examples/factory.json`. */
export const TAG = "tag:software-factory";

/** An online tailnet device carrying `hostname` and `TAG`, with a Tailscale SSH host key. */
export function peer(hostname: string, overrides: Partial<TailnetPeer> = {}): TailnetPeer {
  return {
    hostName: hostname,
    dnsName: `${hostname}.example-tailnet.ts.net.`,
    addresses: ["100.64.0.10", "fd7a:115c:a1e0::a"],
    online: true,
    sshHostKeys: [HOST_KEY],
    tags: [TAG],
    ...overrides,
  };
}

export function peers(...devices: TailnetPeer[]): PeerView {
  return { kind: "peers", peers: devices };
}

/**
 * TailnetPeers returning a fixed view, or the view `view` gives for each read (1 for the
 * first), as the tailnet changes while a new worker boots; counting reads.
 */
export function fakeTailnet(view: PeerView | ((read: number) => PeerView) = peers()) {
  let reads = 0;
  const tailnet: TailnetPeers = {
    view: async () => {
      reads += 1;
      return typeof view === "function" ? view(reads) : view;
    },
  };
  return { tailnet, reads: () => reads };
}

/**
 * A clock that moves only when apply sleeps, as a booting worker's wait does, recording each
 * sleep; `onSleep` runs after each, such as an interrupt arriving while apply waits.
 */
export function fakeTime(start: Date, onSleep: (slept: number) => void = () => {}) {
  let elapsed = 0;
  const sleeps: number[] = [];
  return {
    clock: () => new Date(start.getTime() + elapsed),
    sleep: async (ms: number) => {
      sleeps.push(ms);
      elapsed += ms;
      onSleep(sleeps.length);
    },
    sleeps,
  };
}

export function machine(
  hostKey: string,
  state: Machine["state"] = "running",
  instanceId = "i-0123456789abcdef0",
): Machine {
  return { instanceId, state, hostKey };
}

/**
 * MachineInventorySource returning fixed machines and tagged VPCs (none by default), recording
 * each request: machine listings in `requests`, VPC listings in `vpcRequests`.
 */
export function fakeMachineInventory(
  inventory: MachineInventory = { kind: "machines", machines: [] },
  vpcs: VpcInventory = { kind: "vpcs", vpcIds: [] },
) {
  type Request = { credentials: CredentialSelection; region: string; factoryId: FactoryId };
  const requests: Request[] = [];
  const vpcRequests: Request[] = [];
  const machines: MachineInventorySource = {
    list: async (credentials, region, factoryId) => {
      requests.push({ credentials, region, factoryId });
      return inventory;
    },
    listVpcs: async (credentials, region, factoryId) => {
      vpcRequests.push({ credentials, region, factoryId });
      return vpcs;
    },
  };
  return { machines, requests, vpcRequests };
}

/**
 * MachineControl answering every request with `request` (by default `requested`), and each state
 * read with the next of `states`, the last one repeated; an `undefined` entry is a read that
 * failed. Records every call, as `stop`, `start`, `terminate` or `state` with the instance ID, and each
 * target, so a test can tell that EC2 was never asked to change anything.
 */
export function fakeMachineControl(
  options: {
    readonly states?: readonly (ObservedMachineState | undefined)[];
    readonly request?: MachineRequest;
  } = {},
) {
  const calls: string[] = [];
  const targets: MachineTarget[] = [];
  const states = [...(options.states ?? [])];
  const ask = (action: string) => async (target: MachineTarget) => {
    calls.push(`${action} ${target.instanceId}`);
    targets.push(target);
    return options.request ?? ({ kind: "requested" } as const);
  };
  const control: MachineControl = {
    stop: ask("stop"),
    start: ask("start"),
    terminate: ask("terminate"),
    state: async (target) => {
      calls.push(`state ${target.instanceId}`);
      const state = states.length > 1 ? states.shift() : states[0];
      return state === undefined
        ? { kind: "unavailable", reason: "EC2 DescribeInstances failed: timed out after 15 s" }
        : { kind: "state", state };
    },
  };
  /** The calls that ask EC2 to change something. */
  const mutations = () => calls.filter((call) => !call.startsWith("state"));
  return { control, calls, targets, mutations };
}

/** The host configuration's digest in `inspection`, and what `FAKE_SHA256` computes. */
export const CONFIGURATION_SHA256 = "b".repeat(64);

/** A stand-in SHA-256 that gives every text `CONFIGURATION_SHA256`. */
export const FAKE_SHA256 = (_text: string) => CONFIGURATION_SHA256;

/** A verification on `hostname` that passed every check, with every account in `state`. */
export function verification(
  hostname: string,
  state: EnrollmentState = "enrolled",
  overrides: Partial<Verification> = {},
): Verification {
  return {
    protocol_version: HOST_PROTOCOL_VERSION,
    hostname,
    verified_at: "2026-09-30T11:00:00.000Z",
    checks: [{ id: "toolchain", status: "passed", summary: "Every tool runs" }],
    enrollment: ENROLLMENTS.map(({ id }) => ({ id, state })),
    ...overrides,
  };
}

/** A finished install of `release` whose verification is `verified`. */
export function installed(release: string, verified: Verification | null): RecordedInstallation {
  return {
    state: "succeeded",
    release,
    configuration_sha256: CONFIGURATION_SHA256,
    failed_step: null,
    started_at: "2026-09-30T10:55:00.000Z",
    finished_at: "2026-09-30T11:00:00.000Z",
    verification: verified,
    failure: null,
  };
}

/** The SHA-256 of the host projection apply sends `key` of `factoryId` on `release`. */
export function projectionSha256(
  factoryId: string,
  key: string,
  release: string,
  paseoPasswordSecret?: SecretReference,
  credentials?: HostCredentials,
  logArchive?: HostLogArchive,
  foreman?: HostForeman,
): string {
  return sha256Text(
    hostProjectionJson(
      hostProjection(
        factoryId as FactoryId,
        key as HostKey,
        release as Release,
        paseoPasswordSecret,
        credentials,
        logArchive,
        foreman,
      ),
    ),
  );
}

/**
 * The inspection of a ready worker `key` of `factoryId` on `release`, holding the host
 * projection factory.json gives it: what the CLI, which digests projections for real, sees.
 */
export function readyWorker(
  factoryId: string,
  key: string,
  release: string,
  paseoPasswordSecret?: SecretReference,
  credentials?: HostCredentials,
  logArchive?: HostLogArchive,
  foreman?: HostForeman,
): HostInspection {
  const hostname = `${factoryId}-${key}`;
  const sha256 = projectionSha256(
    factoryId,
    key,
    release,
    paseoPasswordSecret,
    credentials,
    logArchive,
    foreman,
  );
  return inspection(
    hostname,
    {
      configuration: { state: "present", sha256 },
      installation: {
        ...installed(release, verification(hostname)),
        configuration_sha256: sha256,
      },
    },
    release,
  );
}

/** A ready worker's inspection on `release`: installed, verified and every account enrolled. */
export function inspection(
  hostname: string,
  overrides: Partial<HostInspection> = {},
  release = "0.3.0",
): HostInspection {
  return {
    protocol_version: HOST_PROTOCOL_VERSION,
    hostname,
    release: { state: "active", version: release, sha256: "a".repeat(64) },
    configuration: { state: "present", sha256: CONFIGURATION_SHA256 },
    installation: installed(release, verification(hostname)),
    services: [{ name: "tailscaled", state: "active" }],
    evidence: {
      bootstrap_complete: true,
      os: { id: "amzn", version_id: "2023" },
      architecture: "x86_64",
      available_bytes: 20 * 1024 ** 3,
    },
    ...overrides,
  };
}

/** A worker answering `host inspect` with this document. */
export function answers(document: HostInspection): HostCommandOutcome {
  return { kind: "completed", exitCode: 0, stdout: hostInspectionJson(document) };
}

/** The activator's answer to `dispatch inspect` or `dispatch reconcile`, at its exit status. */
export function dispatchAnswer(dispatch: DispatchInspection): HostCommandOutcome {
  const failed = dispatch.state === "failed" || dispatch.state === "unreadable";
  const pending = dispatch.state === "pending" || dispatch.state === "none";
  return {
    kind: "completed",
    exitCode: failed ? 1 : pending ? 2 : 0,
    stdout: dispatchInspectionJson(dispatch),
  };
}

function repositoriesAnswer(
  state: "synchronized" | "unresolved" | "none" | "unreadable",
  unmanaged: readonly string[],
): HostCommandOutcome {
  const inspected =
    state === "synchronized" || state === "unresolved"
      ? { protocol_version: 2 as const, state, unmanaged }
      : { protocol_version: 2 as const, state };
  return {
    kind: "completed",
    exitCode: state === "unresolved" || state === "unreadable" ? 1 : 0,
    stdout: repositoryInspectionJson(inspected),
  };
}

/**
 * `host work inspect`'s answer for `hostname`: its checkouts and worktrees as `repositories`
 * (none by default), inspected to the end unless `complete` says otherwise, and the log
 * archive's backlog as `archive` (none, a document without the field, unless given).
 */
export function workAnswer(
  hostname: string,
  repositories: readonly RepositoryWork[] = [],
  complete = true,
  archive?: WorkArchive,
): HostCommandOutcome {
  const document: WorkInspection = {
    protocol_version: HOST_PROTOCOL_VERSION,
    hostname,
    complete,
    repositories,
    ...(archive === undefined ? {} : { archive }),
  };
  return { kind: "completed", exitCode: 0, stdout: workInspectionJson(document) };
}

/** The foreman's tick before the first: no record, its timer written and never enabled. */
export const DORMANT_TICK: InspectedTick = {
  last: { state: "none" },
  timer: { enabled: false, active: "inactive", next: null },
};

/**
 * `host foreman inspect`'s answer on `hostname`: its service `service`, each of `targets`
 * readable, or unknown with the reason it maps to, and its tick (`DORMANT_TICK` unless given;
 * null answers as a release before the tick does).
 */
export function foremanInspectionAnswer(
  hostname: string,
  targets: Readonly<Record<string, string | null>>,
  service: ForemanInspection["service"] = "active",
  tick: InspectedTick | null = DORMANT_TICK,
): HostCommandOutcome {
  const inspection: ForemanInspection = {
    protocol_version: HOST_PROTOCOL_VERSION,
    hostname,
    service,
    configuration: { state: "read" },
    targets: Object.entries(targets).map(([key, reason]) =>
      reason === null
        ? { key: key as HostKey, state: "readable" as const }
        : { key: key as HostKey, state: "unknown" as const, reason },
    ),
    ...(tick === null ? {} : { tick }),
  };
  return { kind: "completed", exitCode: 0, stdout: foremanInspectionJson(inspection) };
}

/**
 * A worker answering status's read-only host protocol commands, `host foreman inspect` with
 * `foreman` (by default as a shell that cannot find it), and terminate's work inspection with
 * `work` (by default: no checkout holds any work).
 */
export function statusAnswers(
  document: HostInspection,
  repositories: "synchronized" | "unresolved" | "none" | "unreadable" = "synchronized",
  unmanaged: readonly string[] = [],
  dispatch: DispatchInspection = {
    protocol_version: HOST_PROTOCOL_VERSION,
    state: "not_requested",
    blockers: [],
    changed: false,
  },
  work: HostCommandOutcome = workAnswer(document.hostname),
  foreman: HostCommandOutcome = NOT_FOUND,
): Answer {
  return (command) => {
    if (command.includes("foreman")) return foreman;
    if (command.includes("work")) return work;
    if (command.includes("dispatch")) return dispatchAnswer(dispatch);
    return command.includes("repositories")
      ? repositoriesAnswer(repositories, unmanaged)
      : answers(document);
  };
}

/** A worker's scripted answer: one outcome for every command, or one chosen by command. */
export type Answer =
  | HostCommandOutcome
  | ((command: readonly string[], stdin: Uint8Array | undefined) => HostCommandOutcome);

/**
 * HostTransport answering by the worker's hostname, recording every call and the standard
 * input it streamed. A worker with no scripted answer is unreachable.
 */
export function fakeTransport(script: Record<string, Answer> = {}) {
  const calls: {
    worker: WorkerAddress;
    command: readonly string[];
    timeoutMs: number;
    stdin?: Uint8Array;
  }[] = [];
  const transport: HostTransport = {
    run: async (worker, command, { timeoutMs, stdin }) => {
      calls.push({ worker, command: [...command], timeoutMs, ...(stdin ? { stdin } : {}) });
      const answer = script[worker.hostname];
      if (answer === undefined) return { kind: "unreachable", reason: "the connection timed out" };
      return typeof answer === "function" ? answer(command, stdin) : answer;
    },
  };
  return { transport, calls };
}

/** What `host dispatch inspect` answers when factory.json requests no dispatch. */
const NOT_REQUESTED: DispatchInspection = {
  protocol_version: HOST_PROTOCOL_VERSION,
  state: "not_requested",
  blockers: [],
  changed: false,
};

/**
 * `document` as the worker reports it once it keeps `projection`: its configuration, and its
 * install record's, are that text's real SHA-256, as `host apply` records them, and a
 * projection carrying credential references or the log archive has its control-plane part
 * digested apart, as `host inspect` does.
 */
function holding(document: HostInspection, projection: string | undefined): HostInspection {
  if (projection === undefined) return document;
  const sha256 = sha256Text(projection);
  const parsed = parseHostProjection(projection);
  const controlPlane = parsed.ok
    ? hostProjectionJson(controlPlaneProjection(parsed.document))
    : projection;
  const part =
    controlPlane === projection ? {} : { control_plane_sha256: sha256Text(controlPlane) };
  const { installation } = document;
  return {
    ...document,
    configuration: { state: "present", sha256, ...part },
    installation:
      "configuration_sha256" in installation
        ? { ...installation, configuration_sha256: sha256 }
        : installation,
  };
}

/**
 * A worker that takes an upload and answers the activator with `result` (host apply's
 * document, printed as it prints it), `host inspect` as `inspection`, its repositories as
 * synchronized and its dispatch as `dispatch` (by default not requested). Like `host apply`, it
 * keeps the projection the activator streamed it, which `projections` lists: from then on its
 * inspection reports that text's real SHA-256 as its configuration, so a test sees exactly the
 * drift, or the clean rerun, the CLI's real digests would.
 */
export function installableWorker(
  result: HostApplyResult,
  options: {
    upload?: HostCommandOutcome;
    activation?: HostCommandOutcome;
    inspection?: HostInspection;
    dispatch?: DispatchInspection;
    /** The targets `host foreman inspect` reads as unknown, by key, with their reasons. */
    unreadableTargets?: Readonly<Record<string, string>>;
  } = {},
): Answer & { readonly projections: readonly string[] } {
  const projections: string[] = [];
  const uploaded = uploadAnswer(options.upload);
  const dispatched = dispatchAnswer(options.dispatch ?? NOT_REQUESTED);
  const activate = (stdin: Uint8Array | undefined): HostCommandOutcome => {
    const activated = activationAnswer(result, options.activation);
    if (activated.kind === "completed" && stdin !== undefined)
      projections.push(new TextDecoder().decode(stdin));
    return activated;
  };
  const inspect = (): HostCommandOutcome =>
    options.inspection === undefined
      ? NOT_FOUND
      : answers(holding(options.inspection, projections.at(-1)));
  // By the first of these words a command carries, in this order: `foreman inspect` and
  // `dispatch inspect` are not `host inspect`.
  const byWord: readonly (readonly [string, () => HostCommandOutcome])[] = [
    ["foreman", () => foremanAnswer(projections.at(-1), options.unreadableTargets)],
    ["dispatch", () => dispatched],
    ["inspect", inspect],
    ["repositories", () => repositoriesAnswer("synchronized", [])],
  ];
  const answer = (command: readonly string[], stdin: Uint8Array | undefined) => {
    if (command[0] === "dd") return uploaded;
    const known = byWord.find(([word]) => command.includes(word));
    if (known !== undefined) return known[1]();
    return command[0] === "sudo" ? activate(stdin) : NOT_FOUND;
  };
  return Object.assign(answer, { projections });
}

/**
 * `host foreman inspect`'s answer on a worker keeping `projection`: its service active and every
 * target its foreman is told of readable, or, without the foreman in it, its service inactive and
 * its configuration missing. `unreadable` names targets read as unknown.
 */
export function foremanAnswer(
  projection: string | undefined,
  unreadable: Readonly<Record<string, string>> = {},
): HostCommandOutcome {
  const parsed = projection === undefined ? undefined : parseHostProjection(projection);
  const document = parsed?.ok === true ? parsed.document : undefined;
  const targets = document?.foreman?.targets;
  const inspection: ForemanInspection = {
    protocol_version: HOST_PROTOCOL_VERSION,
    hostname: document?.hostname ?? "unknown",
    service: targets === undefined ? "inactive" : "active",
    configuration:
      targets === undefined
        ? { state: "unreadable", reason: "/etc/fffactory/foreman.json is missing" }
        : { state: "read" },
    targets:
      targets?.map(({ key }) => {
        const reason = unreadable[key];
        return reason === undefined
          ? { key, state: "readable" as const }
          : { key, state: "unknown" as const, reason };
      }) ?? null,
    tick: DORMANT_TICK,
  };
  return { kind: "completed", exitCode: 0, stdout: foremanInspectionJson(inspection) };
}

/** What the worker's shell answers for a command it cannot find. */
const NOT_FOUND: HostCommandOutcome = { kind: "completed", exitCode: 127, stdout: "" };

function uploadAnswer(upload: HostCommandOutcome | undefined): HostCommandOutcome {
  return upload ?? { kind: "completed", exitCode: 0, stdout: "" };
}

function activationAnswer(
  result: HostApplyResult,
  activation: HostCommandOutcome | undefined,
): HostCommandOutcome {
  if (activation !== undefined) return activation;
  return {
    kind: "completed",
    exitCode: result.state === "succeeded" ? 0 : 1,
    stdout: hostApplyJson(result),
  };
}

/** host apply's record of a verified install of `release` on `hostname`. */
export function appliedRecord(
  hostname: string,
  release = "0.3.0",
  overrides: Partial<HostApplyRecord> = {},
): HostApplyRecord {
  return {
    protocol_version: HOST_PROTOCOL_VERSION,
    hostname,
    state: "succeeded",
    release,
    configuration_sha256: CONFIGURATION_SHA256,
    started_at: "2026-09-30T12:00:00.000Z",
    finished_at: "2026-09-30T12:09:00.000Z",
    steps: INSTALL_STEPS.reduce(
      (steps, { name }) => withStep(steps, name, "succeeded"),
      pendingSteps(),
    ),
    verification: verification(hostname, "pending"),
    failure: null,
    ...overrides,
  };
}

/**
 * This machine as a worker, answering `host inspect` with a fixed document, and `host apply`
 * and `host verify` as `overrides` say (by default they throw: nothing should call them).
 */
export function fakeWorker(
  document: HostInspection,
  overrides: Partial<WorkerEndpoint> = {},
): WorkerEndpoint {
  return {
    inspect: async () => document,
    apply: async () => {
      throw new Error("host apply was not expected");
    },
    verify: async () => {
      throw new Error("host verify was not expected");
    },
    inspectRepositories: async () => ({ protocol_version: 2, state: "none" }),
    reconcileRepositories: async () => {
      throw new Error("host repositories --apply was not expected");
    },
    activity: async () => ({ kind: "listed", agents: [] }),
    agents: async () => ({ kind: "listed", agents: [] }),
    install: async () => ({ kind: "done" }),
    reload: async () => ({ kind: "done" }),
    restart: async () => ({ kind: "done" }),
    adoption: async () => ({ protocol_version: 2, state: "passed", failed_repositories: [] }),
    reconcileDispatch: async () => ({
      protocol_version: 2,
      state: "not_requested",
      blockers: [],
      changed: false,
    }),
    inspectDispatch: async () => ({ protocol_version: 2, state: "none" }),
    runDispatch: async () => {
      throw new Error("host dispatch run was not expected");
    },
    runForemanTick: async () => {
      throw new Error("host foreman tick was not expected");
    },
    prepareDispatch: async () => {
      throw new Error("host dispatch prepare was not expected");
    },
    inspectWork: async () => {
      throw new Error("host work inspect was not expected");
    },
    collect: async () => ({ kind: "not_configured" }),
    serveForeman: async () => {
      throw new Error("host foreman serve was not expected");
    },
    inspectForeman: async () => {
      throw new Error("host foreman inspect was not expected");
    },
    isRoot: () => false,
    ...overrides,
  };
}

/**
 * The Tailscale API as the admin client sees it: a tailnet of `devices`, from which `remove`
 * deletes one unless `failing` names it. `open` fails when `open` says so, and the listing
 * when `listing` does. Records every call (`open`, `devices`, `remove ID`) and the secret each
 * `open` was given, so a test can tell what reached the API and that nothing was deleted.
 */
export function fakeTailnetAdmin(
  options: {
    readonly devices?: readonly TailnetDevice[];
    readonly open?: { readonly kind: "failed"; readonly reason: string };
    readonly listing?: Extract<TailnetDeviceList, { readonly kind: "failed" }>;
    readonly failing?: Readonly<Record<string, string>>;
  } = {},
) {
  const calls: string[] = [];
  const secrets: string[] = [];
  let devices = [...(options.devices ?? [])];
  const admin: TailnetAdmin = {
    open: async (secret) => {
      calls.push("open");
      secrets.push(secret.reveal());
      if (options.open) return options.open;
      return {
        kind: "open",
        session: {
          devices: async () => {
            calls.push("devices");
            return options.listing ?? { kind: "devices", devices: [...devices] };
          },
          remove: async (id) => {
            calls.push(`remove ${id}`);
            const reason = options.failing?.[id];
            if (reason !== undefined) return { kind: "failed", reason };
            devices = devices.filter((device) => device.id !== id);
            return { kind: "removed" };
          },
        },
      };
    },
  };
  return { admin, calls, secrets, devices: () => devices };
}

/** A tailnet device as the Tailscale API lists it. */
export function tailnetDevice(
  id: string,
  hostName: string,
  tags: readonly string[],
  dnsName = `${hostName}.example-tailnet.ts.net`,
): TailnetDevice {
  return { id, hostName, dnsName, tags };
}
