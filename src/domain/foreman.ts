/**
 * The foreman's reads of the factory (`docs/specs/foreman.md` §Reading the factory): its
 * configuration, what it is told on its host, and the three answers its tools give from every
 * target's runs: runs across workers, stuck agents and dispatch status. Each answer reports every
 * target, listed or unknown with the reason it could not be read, never an empty answer in an
 * unknown one's place. Pure: the host reads the targets (`src/host/foreman-read.ts`).
 */
import { busyDispatched, type PerLane } from "./dispatch-policy";
import { canonicalForemanTarget, type ForemanTarget, readForemanTarget } from "./host-projection";
import {
  canonicalDispatchSettings,
  type DispatchSettings,
  type FactoryId,
  type HostKey,
  type Lanes,
  parseFactoryId,
  parseHostKey,
  readDispatchSettings,
} from "./instance";
import {
  array,
  type DocumentParse,
  type Fields,
  HOST_PROTOCOL_VERSION,
  Invalid,
  parseVersioned,
} from "./protocol-fields";
import {
  type Lane,
  type LaunchedWork,
  type PendingRequest,
  type Run,
  WORK_KINDS,
  type WorkerRuns,
} from "./run";

/**
 * Where the foreman reads its configuration on its host: root's, readable by `factory`, holding no
 * secret. Missing or invalid, the foreman reads nothing: it is an error, never a default.
 */
export const FOREMAN_CONFIGURATION = "/etc/fffactory/foreman.json";

/** A target as the foreman is configured to read it: always with its slots per lane. */
export interface ConfiguredTarget extends ForemanTarget {
  readonly lanes: Lanes;
}

/**
 * The foreman's configuration: the factory and the host it is placed on, its dispatch settings as
 * factory.json declares them (`foreman.dispatch`, none defaulted), and the host projection's
 * targets, every host the factory declares, the foreman's own among them.
 */
export interface ForemanConfiguration {
  readonly protocol_version: typeof HOST_PROTOCOL_VERSION;
  readonly factory_id: FactoryId;
  /** The host the foreman is placed on: `foreman.host`. */
  readonly host_key: HostKey;
  readonly dispatch: DispatchSettings;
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

function readConfiguration(document: Fields): ForemanConfiguration {
  const factoryId = parsed(parseFactoryId(asText(document.factory_id)), "factory_id");
  const hostKey = parsed(parseHostKey(asText(document.host_key)), "host_key");
  const dispatch = readDispatchSettings(document.dispatch);
  if (dispatch === undefined) throw new Invalid("dispatch is missing or malformed");
  const targets = array(document.targets, "targets").map((target, index) =>
    readConfiguredTarget(target, factoryId, `targets[${index}]`),
  );
  const keys = targets.map(({ key }) => key);
  if (new Set(keys).size !== keys.length) throw new Invalid("targets name a host twice");
  if (!keys.includes(hostKey)) throw new Invalid("host_key names no target");
  return {
    protocol_version: HOST_PROTOCOL_VERSION,
    factory_id: factoryId,
    host_key: hostKey,
    dispatch,
    targets,
  };
}

/** Reads `/etc/fffactory/foreman.json`'s text. Its problems quote no value. */
export function parseForemanConfiguration(text: string): DocumentParse<ForemanConfiguration> {
  return parseVersioned(text, readConfiguration);
}

/**
 * `/etc/fffactory/foreman.json`'s text: its fields in order, the dispatch settings' in
 * factory.json's (`canonicalDispatchSettings`) and the targets canonical, with one final newline.
 */
export function foremanConfigurationText(configuration: ForemanConfiguration): string {
  const document = {
    protocol_version: HOST_PROTOCOL_VERSION,
    factory_id: configuration.factory_id,
    host_key: configuration.host_key,
    dispatch: canonicalDispatchSettings(configuration.dispatch),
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
  readonly cron?: string;
  readonly timezone?: string;
  readonly provider?: string;
  readonly model?: string;
}

export interface DispatchStatus {
  /** The host the foreman is placed on. */
  readonly host: HostKey;
  readonly dispatch: ShownDispatch;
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

const perLane = (count: (lane: Lane) => number): PerLane =>
  Object.fromEntries(WORK_KINDS.map((lane) => [lane, count(lane)])) as Record<Lane, number>;

/** Dispatch status: the foreman's placement and settings, and each target's lane occupancy. */
export function dispatchStatus(
  configuration: Pick<ForemanConfiguration, "host_key" | "dispatch">,
  reads: readonly TargetRead[],
): DispatchStatus {
  const { enabled, cron, timezone, provider, model } = configuration.dispatch;
  return {
    host: configuration.host_key,
    dispatch: {
      enabled: enabled === true,
      ...(cron === undefined ? {} : { cron }),
      ...(timezone === undefined ? {} : { timezone }),
      ...(provider === undefined ? {} : { provider }),
      ...(model === undefined ? {} : { model }),
    },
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
