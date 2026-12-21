/**
 * The foreman's reads of the factory (`docs/specs/foreman.md` §Reading the factory): its
 * configuration, what it is told on its host, and the three answers its tools give from every
 * target's runs: runs across workers, stuck agents and dispatch status. Each answer reports every
 * target, listed or unknown with the reason it could not be read, never an empty answer in an
 * unknown one's place. Then what apply verifies of it (`docs/specs/plan-apply.md` §Verifying the
 * foreman): `host foreman inspect`'s document, each target readable or unknown with its reason,
 * and the rule judging it, under which only a target the tailnet reports online, and EC2 running
 * unless its inventory cannot be read, that the foreman cannot read fails. Pure: the host reads the targets
 * (`src/host/foreman-read.ts`), the CLI runs the inspection (`src/application/verify-factory.ts`).
 */
import { busyDispatched, type PerLane, perLane } from "./dispatch-policy";
import {
  type ForemanTick,
  type InspectedTick,
  inspectedTickFields,
  readInspectedTick,
} from "./foreman-tick";
import {
  canonicalForemanTarget,
  canonicalRepository,
  type ForemanTarget,
  readForemanRepositories,
  readForemanTarget,
} from "./host-projection";
import {
  remoteCommand,
  SERVICE_STATES,
  type ServiceState,
  WORKER_EXECUTABLE,
} from "./host-protocol";
import {
  canonicalDispatchSettings,
  canonicalPublicSettings,
  type DispatchSettings,
  type FactoryId,
  type ForemanIdentity,
  type HostKey,
  type Lanes,
  parseFactoryId,
  parseHostKey,
  type PublicSettings,
  readDispatchSettings,
  readPublicSettings,
  type Repository,
  type SecretReference,
} from "./instance";
import {
  array,
  type DocumentParse,
  type Fields,
  HOST_PROTOCOL_VERSION,
  Invalid,
  oneOf,
  parseVersioned,
  record,
  SENTENCE,
  string,
  TOKEN,
} from "./protocol-fields";
import type { Lane, LaunchedWork, PendingRequest, Run, WorkerRuns } from "./run";
import { machineFacts, type MachineInventory, thenRerunApply } from "./status";
import { type PeerView, resolveWorker } from "./tailnet";

/**
 * Where the foreman reads its configuration on its host: root's, readable by `factory`, holding no
 * secret. Missing or invalid, the foreman reads nothing: it is an error, never a default.
 */
export const FOREMAN_CONFIGURATION = "/etc/fffactory/foreman.json";

/** The foreman's service, which runs its MCP server on its host. */
export const FOREMAN_SERVICE = "fffactory-foreman.service";

/** A target as the foreman is configured to read it: always with its slots per lane. */
export interface ConfiguredTarget extends ForemanTarget {
  readonly lanes: Lanes;
}

/** Who signs in to a public foreman as it is configured: always with its client secret's reference. */
export interface ConfiguredIdentity extends ForemanIdentity {
  readonly client_secret_secret: SecretReference;
}

/** A public foreman's settings as it is configured with them: its identity's secret referenced. */
export interface ConfiguredPublic extends PublicSettings {
  readonly identity: ConfiguredIdentity;
}

/**
 * The foreman's configuration: the factory and the host it is placed on, its public settings while
 * factory.json declares them (`foreman.public` but its certificate), its dispatch settings as
 * factory.json declares them (`foreman.dispatch`, none defaulted), every repository placed on some
 * host, and the host projection's targets, every host the factory declares, the foreman's own
 * among them, each with the keys it places.
 */
export interface ForemanConfiguration {
  readonly protocol_version: typeof HOST_PROTOCOL_VERSION;
  readonly factory_id: FactoryId;
  /** The host the foreman is placed on: `foreman.host`. */
  readonly host_key: HostKey;
  /** Absent, the foreman is reached on the tailnet alone. */
  readonly public?: ConfiguredPublic;
  readonly dispatch: DispatchSettings;
  /** Every repository some host places, in factory.json's `repositories[]` order. */
  readonly repositories: readonly Repository[];
  readonly targets: readonly ConfiguredTarget[];
}

function parsed<T>(result: { ok: true; value: T } | { ok: false }, field: string): T {
  if (!result.ok) throw new Invalid(`${field} is missing or malformed`);
  return result.value;
}

const asText = (value: unknown): string => (typeof value === "string" ? value : "");

function readConfiguredTarget(
  value: unknown,
  factoryId: FactoryId,
  path: string,
): ConfiguredTarget {
  const target = readForemanTarget(value, factoryId, path);
  const { lanes } = target;
  if (lanes === undefined) throw new Invalid(`${path}.lanes is missing or malformed`);
  return { ...target, lanes };
}

/** Public settings by factory.json's own rules (`readPublicSettings`), their secret referenced. */
function readConfiguredPublic(value: unknown): ConfiguredPublic {
  const settings = readPublicSettings(value);
  if (settings === undefined) throw new Invalid("public is missing or malformed");
  const { identity } = settings;
  const { client_secret_secret } = identity;
  if (client_secret_secret === undefined)
    throw new Invalid("public.identity.client_secret_secret is missing or malformed");
  return { ...settings, identity: { ...identity, client_secret_secret } };
}

function readConfiguration(document: Fields): ForemanConfiguration {
  const factoryId = parsed(parseFactoryId(asText(document.factory_id)), "factory_id");
  const hostKey = parsed(parseHostKey(asText(document.host_key)), "host_key");
  const settings =
    document.public === undefined ? undefined : readConfiguredPublic(document.public);
  const dispatch = readDispatchSettings(document.dispatch);
  if (dispatch === undefined) throw new Invalid("dispatch is missing or malformed");
  const repositories = readForemanRepositories(document.repositories, "repositories");
  const carried = repositories.map(({ key }) => key);
  if (!distinct(carried)) throw new Invalid("repositories name a repository twice");
  const targets = array(document.targets, "targets").map((target, index) =>
    readConfiguredTarget(target, factoryId, `targets[${index}]`),
  );
  targets.forEach(({ repositories: placed = [] }, index) => {
    if (!distinct(placed))
      throw new Invalid(`targets[${index}].repositories name a repository twice`);
    if (!placed.every((key) => carried.includes(key)))
      throw new Invalid(
        `targets[${index}].repositories name a repository the configuration does not carry`,
      );
  });
  const keys = targets.map(({ key }) => key);
  if (!distinct(keys)) throw new Invalid("targets name a host twice");
  if (!keys.includes(hostKey)) throw new Invalid("host_key names no target");
  return {
    protocol_version: HOST_PROTOCOL_VERSION,
    factory_id: factoryId,
    host_key: hostKey,
    ...(settings === undefined ? {} : { public: settings }),
    dispatch,
    repositories,
    targets,
  };
}

const distinct = (keys: readonly string[]): boolean => new Set(keys).size === keys.length;

/** Reads `/etc/fffactory/foreman.json`'s text. Its problems quote no value. */
export function parseForemanConfiguration(text: string): DocumentParse<ForemanConfiguration> {
  return parseVersioned(text, readConfiguration);
}

/**
 * `/etc/fffactory/foreman.json`'s text: its fields in order, the public settings' while it has
 * them and the dispatch settings' in factory.json's (`canonicalPublicSettings`,
 * `canonicalDispatchSettings`), the repositories and the targets canonical, with one final newline.
 */
export function foremanConfigurationText(configuration: ForemanConfiguration): string {
  const settings = configuration.public;
  const document = {
    protocol_version: HOST_PROTOCOL_VERSION,
    factory_id: configuration.factory_id,
    host_key: configuration.host_key,
    ...(settings === undefined ? {} : { public: canonicalPublicSettings(settings) }),
    dispatch: canonicalDispatchSettings(configuration.dispatch),
    repositories: configuration.repositories.map(canonicalRepository),
    targets: configuration.targets.map(canonicalForemanTarget),
  };
  return `${JSON.stringify(document, null, 2)}\n`;
}

/** One target and its runs as the foreman read them, listed or unknown with a reason. */
export interface TargetRead {
  readonly target: ConfiguredTarget;
  readonly runs: WorkerRuns;
}

/** A target that could not be read: its reason, never an empty answer. */
export interface UnknownTarget {
  readonly key: HostKey;
  readonly kind: "unknown";
  readonly reason: string;
}

/** A run as runs across workers shows it: its ID, state, and the work and lane when reported. */
export interface RunSeen {
  readonly id: string;
  readonly state: Run["state"];
  readonly work?: LaunchedWork;
  readonly lane?: Lane;
}

export type TargetRuns =
  | { readonly key: HostKey; readonly kind: "listed"; readonly runs: readonly RunSeen[] }
  | UnknownTarget;

/** An agent waiting on a person: its ID, the work it was launched for, and what it waits on. */
export interface StuckAgent {
  readonly id: string;
  readonly work?: LaunchedWork;
  readonly waiting: readonly PendingRequest[];
}

export type TargetStuck =
  | { readonly key: HostKey; readonly kind: "listed"; readonly agents: readonly StuckAgent[] }
  | UnknownTarget;

/**
 * A target's lanes: its configured slots against its dispatched runs busy by the busy rule
 * (`busyDispatched`); unreadable, its slots alone, its busy runs unknown.
 */
export type TargetLanes =
  | {
      readonly key: HostKey;
      readonly kind: "listed";
      readonly slots: PerLane;
      readonly busy: PerLane;
    }
  | (UnknownTarget & { readonly slots: PerLane });

/** The dispatch settings dispatch status shows: enabled only while they say so; the rest as declared. */
export interface ShownDispatch {
  readonly enabled: boolean;
  readonly interval?: string;
  readonly provider?: string;
  readonly model?: string;
}

export interface DispatchStatus {
  /** The host the foreman is placed on. */
  readonly host: HostKey;
  readonly dispatch: ShownDispatch;
  /** The last tick and the timer that starts the next, as read on the foreman's host. */
  readonly tick: ForemanTick;
  readonly targets: readonly TargetLanes[];
}

/** Each target as `listed` maps its runs, or unknown with its reason. */
function perTarget<T extends { readonly kind: "listed" }>(
  reads: readonly TargetRead[],
  listed: (key: HostKey, runs: readonly Run[]) => T,
): (T | UnknownTarget)[] {
  return reads.map(({ target, runs }) =>
    runs.kind === "listed"
      ? listed(target.key, runs.runs)
      : { key: target.key, kind: "unknown", reason: runs.reason },
  );
}

/** Runs across workers: every target's runs, with their state, work and lane. */
export function runsAcrossWorkers(reads: readonly TargetRead[]): TargetRuns[] {
  return perTarget(reads, (key, runs) => ({
    key,
    kind: "listed" as const,
    runs: runs.map(({ id, state, work, lane }) => ({
      id,
      state,
      ...(work === undefined ? {} : { work }),
      ...(lane === undefined ? {} : { lane }),
    })),
  }));
}

/**
 * Stuck agents: every target's agents in `needs_input`, each with what it waits on; one whose
 * requests were not reported waits on none known, and is still listed.
 */
export function stuckAgents(reads: readonly TargetRead[]): TargetStuck[] {
  return perTarget(reads, (key, runs) => ({
    key,
    kind: "listed" as const,
    agents: runs
      .filter(({ state }) => state === "needs_input")
      .map(({ id, work, waiting }) => ({
        id,
        ...(work === undefined ? {} : { work }),
        waiting: waiting ?? [],
      })),
  }));
}

/**
 * Dispatch status: the foreman's placement and settings, its tick as read, and each target's lane
 * occupancy.
 */
export function dispatchStatus(
  configuration: Pick<ForemanConfiguration, "host_key" | "dispatch">,
  reads: readonly TargetRead[],
  tick: ForemanTick,
): DispatchStatus {
  const { enabled, interval, provider, model } = configuration.dispatch;
  return {
    host: configuration.host_key,
    dispatch: {
      enabled: enabled === true,
      ...(interval === undefined ? {} : { interval }),
      ...(provider === undefined ? {} : { provider }),
      ...(model === undefined ? {} : { model }),
    },
    tick,
    targets: reads.map(({ target, runs }) => {
      const slots = perLane((lane) => target.lanes[lane]);
      if (runs.kind === "unknown")
        return { key: target.key, kind: "unknown", reason: runs.reason, slots };
      return {
        key: target.key,
        kind: "listed",
        slots,
        busy: perLane((lane) => busyDispatched(runs.runs, lane)),
      };
    }),
  };
}

/** The port the foreman's MCP listens on, on its host's tailnet IPv4 address alone. */
export const FOREMAN_PORT = 6768;

/** Tailscale's IPv4 range, 100.64.0.0/10: the only addresses the foreman ever listens on. */
const TAILNET_FIRST = 100;
const TAILNET_SECOND_MIN = 64;
const TAILNET_SECOND_MAX = 127;
const OCTET = /^(?:0|[1-9][0-9]{0,2})$/;

/**
 * The address the foreman listens on, from what tailscaled reports as its tailnet IPv4 address
 * (`tailscale ip -4`): exactly one address in Tailscale's range, 100.64.0.0/10. Anything else,
 * every address (`0.0.0.0`), loopback, an IPv6 address, another network's or several, is none:
 * the foreman never listens there.
 */
export function tailnetListenAddress(text: string): string | undefined {
  const lines = text.split("\n").filter((line) => line.trim() !== "");
  if (lines.length !== 1) return undefined;
  const address = (lines[0] ?? "").trim();
  const parts = address.split(".");
  if (parts.length !== 4 || !parts.every((part) => OCTET.test(part))) return undefined;
  const [first, second, third, fourth] = parts.map(Number);
  if ([third, fourth].some((octet) => octet === undefined || octet > 255)) return undefined;
  if (first !== TAILNET_FIRST || second === undefined) return undefined;
  return second >= TAILNET_SECOND_MIN && second <= TAILNET_SECOND_MAX ? address : undefined;
}

/**
 * The port a public foreman's second listener serves on, on its host's private VPC IPv4 address
 * alone, where the factory's load balancer forwards to it.
 */
export const FOREMAN_PUBLIC_PORT = 6769;

/**
 * The idle timeout, in seconds, of a public foreman's load balancer (`modules/foreman-endpoint`'s
 * `idle_timeout`). AWS requires the target's keep-alive to outlast it, or the load balancer may
 * reuse a connection the foreman has just closed and answer 502: the public listener keeps an
 * idle connection 300 s (mcp-proxy's default, which fastmcp gives no option to change). fastmcp
 * pings an open MCP session every 5 s and a tool answers within seconds, so no stream idles this
 * long.
 */
export const FOREMAN_ENDPOINT_IDLE_TIMEOUT_S = 240;

/**
 * The address a public foreman's second listener listens on, from what instance metadata reports
 * as the host's private IPv4 address (`local-ipv4`): exactly one unicast IPv4 address. Anything
 * else, every address (0.0.0.0/8), loopback, link-local, multicast or broadcast, an IPv6 address
 * or several, is none: the foreman never listens there.
 */
export function privateListenAddress(text: string): string | undefined {
  const lines = text.split("\n").filter((line) => line.trim() !== "");
  if (lines.length !== 1) return undefined;
  const address = (lines[0] ?? "").trim();
  const parts = address.split(".");
  if (parts.length !== 4 || !parts.every((part) => OCTET.test(part))) return undefined;
  const [first = 0, second = 0, third = 0, fourth = 0] = parts.map(Number);
  if ([first, second, third, fourth].some((octet) => octet > 255)) return undefined;
  if (first === 0 || first === 127 || first >= 224) return undefined;
  return first === 169 && second === 254 ? undefined : address;
}

/** `host foreman inspect --json`, run with the active release over SSH as `fffactory-admin`. */
export const FOREMAN_INSPECT_COMMAND = remoteCommand([
  WORKER_EXECUTABLE,
  "host",
  "foreman",
  "inspect",
  "--json",
]);

/** A target as the foreman's inspection read it: readable, or unknown with the reason. */
export type InspectedTarget =
  | { readonly key: HostKey; readonly state: "readable" }
  | { readonly key: HostKey; readonly state: "unknown"; readonly reason: string };

/** The foreman's configuration as the inspection found it: read, or why not. */
export type InspectedConfiguration =
  | { readonly state: "read" }
  | { readonly state: "unreadable"; readonly reason: string };

/**
 * `host foreman inspect`'s document: the host it ran on, the foreman's service state, every target
 * its configuration names, read through the foreman's own reads, and its tick, without its summary
 * or reason. `targets` is null exactly when the configuration was not read, so an unconfigured
 * foreman never reads as one with none. `tick` is absent from a release before it (unreachable
 * since version 2: the TODO at `HOST_PROTOCOL_VERSION`), and read as absent when malformed.
 */
export interface ForemanInspection {
  readonly protocol_version: typeof HOST_PROTOCOL_VERSION;
  readonly hostname: string;
  readonly service: ServiceState;
  readonly configuration: InspectedConfiguration;
  readonly targets: readonly InspectedTarget[] | null;
  readonly tick?: InspectedTick;
}

/** `host foreman inspect` as the CLI had it: its document, or why it was not read. */
export type ForemanRead =
  | { readonly kind: "inspected"; readonly inspection: ForemanInspection }
  | { readonly kind: "not_read"; readonly reason: string };

/** Each target read: `listed` is readable, unknown keeps its reason. */
export function inspectedTargets(reads: readonly TargetRead[]): InspectedTarget[] {
  return reads.map(({ target, runs }) =>
    runs.kind === "listed"
      ? { key: target.key, state: "readable" }
      : { key: target.key, state: "unknown", reason: runs.reason },
  );
}

const TARGET_STATES = ["readable", "unknown"] as const;
const CONFIGURATION_STATES = ["read", "unreadable"] as const;

/** The document as the worker prints it, its fields in order, indented by two spaces. */
export function foremanInspectionJson(inspection: ForemanInspection): string {
  const document = {
    protocol_version: HOST_PROTOCOL_VERSION,
    hostname: inspection.hostname,
    service: inspection.service,
    configuration:
      inspection.configuration.state === "read"
        ? { state: "read" }
        : { state: "unreadable", reason: inspection.configuration.reason },
    targets:
      inspection.targets?.map((target) =>
        target.state === "readable"
          ? { key: target.key, state: "readable" }
          : { key: target.key, state: "unknown", reason: target.reason },
      ) ?? null,
    ...(inspection.tick === undefined ? {} : { tick: inspectedTickFields(inspection.tick) }),
  };
  return JSON.stringify(document, null, 2);
}

function readInspectedTarget(value: unknown, path: string): InspectedTarget {
  const fields = record(value, path);
  const key = parsed(parseHostKey(asText(fields.key)), `${path}.key`);
  const state = oneOf(fields.state, `${path}.state`, TARGET_STATES);
  if (state === "readable") return { key, state };
  return { key, state, reason: string(fields.reason, `${path}.reason`, SENTENCE) };
}

function readInspectedConfiguration(value: unknown): InspectedConfiguration {
  const fields = record(value, "configuration");
  const state = oneOf(fields.state, "configuration.state", CONFIGURATION_STATES);
  if (state === "read") return { state };
  return { state, reason: string(fields.reason, "configuration.reason", SENTENCE) };
}

function readInspection(document: Fields): ForemanInspection {
  const hostname = string(document.hostname, "hostname", TOKEN);
  const service = oneOf(document.service, "service", SERVICE_STATES);
  const configuration = readInspectedConfiguration(document.configuration);
  if ((document.targets === null) !== (configuration.state === "unreadable"))
    throw new Invalid("targets must be null exactly when the configuration was not read");
  const targets =
    document.targets === null
      ? null
      : array(document.targets, "targets").map((target, index) =>
          readInspectedTarget(target, `targets[${index}]`),
        );
  const tick = readInspectedTick(document.tick);
  return {
    protocol_version: HOST_PROTOCOL_VERSION,
    hostname,
    service,
    configuration,
    targets,
    ...(tick === undefined ? {} : { tick }),
  };
}

/** Reads `host foreman inspect`'s answer. Its problems name a field, never quote its value. */
export function parseForemanInspection(text: string): DocumentParse<ForemanInspection> {
  return parseVersioned(text, readInspection);
}

/**
 * What EC2 and the operator's tailnet view say of a target as apply verifies the foreman: whether
 * EC2 reports its one machine running, null when its inventory was not read, and whether the one
 * device carrying its hostname and the factory's tag is online, false when the view says nothing
 * of it. Without EC2's word the target is judged by the tailnet alone, as status judges a stopped
 * worker (`stoppedWorkers`).
 */
export interface TargetPresence {
  readonly running: boolean | null;
  readonly online: boolean;
}

/** A target's presence from EC2's inventory (undefined when not read) and the tailnet's view. */
export function targetPresence(
  inventory: MachineInventory | undefined,
  view: PeerView,
  target: { readonly key: HostKey; readonly hostname: string },
  tag: string,
): TargetPresence {
  const running =
    inventory === undefined || inventory.kind === "unavailable"
      ? null
      : machineFacts(inventory, target.key).machine === "running";
  if (view.kind !== "peers") return { running, online: false };
  const resolution = resolveWorker(view.peers, target.hostname, tag).kind;
  return { running, online: resolution === "found" || resolution === "no_ssh" };
}

/**
 * A target as apply judges the foreman's read of it: `readable`; `unreadable`, not read though the
 * tailnet reports it online and EC2 running, or EC2's inventory was not read, which fails
 * verification; or `unknown`, not read while either does not, which fails nothing.
 */
export type TargetReach =
  | { readonly key: HostKey; readonly reach: "readable" }
  | {
      readonly key: HostKey;
      readonly reach: "unknown" | "unreadable";
      readonly reason: string;
      readonly presence: TargetPresence;
    };

/**
 * The verification rule: online, running or not known by EC2, and not read fails; anything else
 * not read is unknown.
 */
export function targetReach(target: InspectedTarget, presence: TargetPresence): TargetReach {
  if (target.state === "readable") return { key: target.key, reach: "readable" };
  const reach = presence.online && presence.running !== false ? "unreadable" : "unknown";
  return { key: target.key, reach, reason: target.reason, presence };
}

/** The foreman's host, by its key and tailnet hostname. */
export interface ForemanHost {
  readonly key: HostKey;
  readonly hostname: string;
}

/**
 * What apply observed of the foreman: its host stopped, or skipped by the workers stage, so not
 * inspected; its inspection not had, with why and the next action; or its inspection.
 */
export type ForemanObservation =
  | { readonly kind: "stopped" }
  | { readonly kind: "skipped" }
  | { readonly kind: "not_read"; readonly reason: string; readonly nextAction: string }
  | { readonly kind: "inspected"; readonly inspection: ForemanInspection };

/** A next action the foreman's verification leaves, and the hosts it is for. */
export interface ForemanAction {
  readonly keys: readonly HostKey[];
  readonly action: string;
}

/**
 * Apply's verdict on the foreman (`docs/specs/plan-apply.md` §Verifying the foreman): `inspected`,
 * with its service's state and each target's reach, or null for those its configuration could not
 * give; `not_inspected`; or `stopped`, its host stopped and nothing checked. Ready when its service
 * is active, its configuration names every declared host, and no target is unreadable; a stopped
 * host is ready, as a stopped worker does not keep the factory from it.
 */
export interface ForemanVerification extends ForemanHost {
  readonly state: "inspected" | "not_inspected" | "stopped";
  readonly service: ServiceState | null;
  readonly targets: readonly TargetReach[] | null;
  readonly ready: boolean;
  readonly summary: string;
  /** Anything not read or not ready, in fffactory's own words. */
  readonly details: readonly string[];
  readonly nextActions: readonly ForemanAction[];
}

/**
 * What a verdict on the foreman is judged against: its host, every declared host, and the port
 * each target's execution backend is read on, as its adapter names it (`ControlPlane.tailnetPort`).
 */
export interface ForemanContext {
  readonly foreman: ForemanHost;
  readonly declared: readonly ForemanHost[];
  readonly port: string;
}

/**
 * The tailnet grant a foreman needs to read every target: the factory's tag to itself on the
 * backend's port. The tag is never echoed: its format could hold a pasted secret.
 */
export function foremanGrant({ foreman, port }: Pick<ForemanContext, "foreman" | "port">): string {
  return thenRerunApply(
    `Grant the factory's tag (tailscale.tag in factory.json) access to its own hosts on tcp:${port} in the tailnet policy, ` +
      `so the foreman on ${foreman.hostname} can read their agents`,
  );
}

function checkService(foreman: ForemanHost): string {
  return thenRerunApply(`Check \`systemctl status ${FOREMAN_SERVICE}\` on ${foreman.hostname}`);
}

function reachDetail(target: TargetReach): string[] {
  if (target.reach === "readable") return [];
  if (target.reach === "unreadable") return [`${target.key} cannot be read: ${target.reason}`];
  const why =
    target.presence.running === null
      ? "the tailnet not reporting it online and EC2's inventory not read"
      : target.presence.running
        ? "the tailnet not reporting it online"
        : "EC2 not reporting it running";
  return [`${target.key} is unknown, ${why}: ${target.reason}`];
}

function notInspected(
  foreman: ForemanHost,
  summary: string,
  nextActions: readonly ForemanAction[],
): ForemanVerification {
  return {
    ...foreman,
    state: "not_inspected",
    service: null,
    targets: null,
    ready: false,
    summary,
    details: [],
    nextActions,
  };
}

/** What keeps the foreman itself from being ready: its service, configuration and coverage. */
function foremanProblems(
  declared: readonly ForemanHost[],
  inspection: ForemanInspection,
  targets: readonly TargetReach[] | null,
): string[] {
  const named = new Set(targets?.map(({ key }) => key));
  const unnamed = targets === null ? [] : declared.filter(({ key }) => !named.has(key));
  return [
    ...(inspection.service === "active" ? [] : [`${FOREMAN_SERVICE} is ${inspection.service}`]),
    ...(inspection.configuration.state === "read" ? [] : [inspection.configuration.reason]),
    ...unnamed.map(({ key }) => `Its configuration does not name ${key}`),
  ];
}

function inspectedSummary(
  foreman: ForemanHost,
  problems: readonly string[],
  targets: readonly TargetReach[],
): string {
  const count = (reach: TargetReach["reach"]) =>
    targets.filter((target) => target.reach === reach).length;
  if (problems.length > 0) return `The foreman on ${foreman.key} is not ready`;
  const unreadable = count("unreadable");
  if (unreadable > 0)
    return `The foreman on ${foreman.key} cannot read ${unreadable} of ${targets.length} workers`;
  const read = count("readable");
  return read === targets.length
    ? `The foreman on ${foreman.key} reads every worker`
    : `The foreman on ${foreman.key} reads ${read} of ${targets.length} workers; the others are not running and online`;
}

function inspectedVerdict(
  context: ForemanContext,
  inspection: ForemanInspection,
  presence: (key: HostKey) => TargetPresence,
): ForemanVerification {
  const { foreman, declared } = context;
  const targets =
    inspection.targets?.map((target) => targetReach(target, presence(target.key))) ?? null;
  const problems = foremanProblems(declared, inspection, targets);
  const unreadable = (targets ?? []).filter(({ reach }) => reach === "unreadable");
  const nextActions: ForemanAction[] = [];
  if (problems.length > 0) nextActions.push({ keys: [foreman.key], action: checkService(foreman) });
  if (unreadable.length > 0)
    nextActions.push({ keys: unreadable.map(({ key }) => key), action: foremanGrant(context) });
  return {
    ...foreman,
    state: "inspected",
    service: inspection.service,
    targets,
    ready: nextActions.length === 0,
    summary: inspectedSummary(foreman, problems, targets ?? []),
    details: [...problems, ...(targets ?? []).flatMap(reachDetail)],
    nextActions,
  };
}

/**
 * The foreman's verdict from what apply observed of it, judged against its context, and each
 * target's presence, asked only of a target not read.
 */
export function foremanVerdict(
  context: ForemanContext,
  observation: ForemanObservation,
  presence: (key: HostKey) => TargetPresence,
): ForemanVerification {
  const { foreman } = context;
  switch (observation.kind) {
    case "stopped":
      return {
        ...foreman,
        state: "stopped",
        service: null,
        targets: null,
        ready: true,
        summary: `The foreman's host ${foreman.key} is stopped: nothing was checked`,
        details: [],
        nextActions: [],
      };
    case "skipped":
      return notInspected(foreman, `The foreman was not inspected: ${foreman.key} was skipped`, []);
    case "not_read":
      return notInspected(foreman, `The foreman could not be inspected: ${observation.reason}`, [
        { keys: [foreman.key], action: observation.nextAction },
      ]);
    case "inspected":
      return inspectedVerdict(context, observation.inspection, presence);
  }
}
