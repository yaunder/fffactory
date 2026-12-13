/** The versioned desired and observed dispatch documents exchanged with a worker. */
import type { DispatchGate } from "./dispatch-readiness";
import { DISPATCH_GATES } from "./dispatch-readiness";
import { HOST_PROTOCOL_VERSION, remoteCommand, WORKER_PATHS } from "./host-protocol";
import { type DispatchSettings, isRepositoryKey, type Lanes, readLanes } from "./instance";
import { SENTENCE } from "./protocol-fields";
import {
  parseRepositoryRegistration,
  type RepositoryRegistration,
  repositoryRegistrationDocument,
} from "./repository-registration";

export const DISPATCH_PROJECTION_PATH = "/var/lib/fffactory/dispatch.json";
export const DISPATCH_RESULT_PATH = "/var/lib/fffactory/dispatch-result.json";
export const INSPECT_DISPATCH_COMMAND = remoteCommand([
  "sudo",
  "-n",
  WORKER_PATHS.activator,
  "dispatch",
  "inspect",
]);

export interface DispatchSchedule {
  readonly cron: string;
  readonly timezone: string;
  readonly provider: string;
  readonly model: string;
  readonly mode: string;
  readonly cwd: string;
}

export interface DispatchProjection {
  readonly protocol_version: typeof HOST_PROTOCOL_VERSION;
  readonly hostname: string;
  readonly requested: boolean;
  readonly active: boolean;
  readonly blockers: readonly DispatchGate[];
  readonly schedule: DispatchSchedule | null;
  /**
   * The dispatching host's slots per lane, its `hosts[].lanes` (`docs/specs/dispatch.md`
   * §Activation): non-null exactly when dispatch is requested, as `schedule` is. Written and
   * parsed, but unread: the dispatcher counts every target's slots from the foreman's
   * configuration (§Capacity).
   */
  // TODO(re-evaluate when phase 6 removes the dispatch projection's trigger): drop lanes from the dispatch projection
  readonly lanes: Lanes | null;
}

/**
 * What a reconcile's repository registration did (`docs/specs/dispatch.md` §Repository
 * registration), on every state a reconcile records. Absent from an older worker's result, and
 * when the worker could not read its repository manifest. It never decides the state, the
 * blockers or `changed`, which are the schedule's.
 */
interface Registered {
  readonly repository_registration?: RepositoryRegistration;
}

export type DispatchInspection =
  | {
      readonly protocol_version: typeof HOST_PROTOCOL_VERSION;
      readonly state: "none" | "unreadable";
    }
  | (Registered & {
      readonly protocol_version: typeof HOST_PROTOCOL_VERSION;
      readonly state: "not_requested" | "active";
      readonly blockers: readonly [];
      readonly changed: boolean;
    })
  | (Registered & {
      readonly protocol_version: typeof HOST_PROTOCOL_VERSION;
      readonly state: "pending";
      readonly blockers: readonly DispatchGate[];
      readonly changed: boolean;
    })
  | (Registered & {
      readonly protocol_version: typeof HOST_PROTOCOL_VERSION;
      readonly state: "failed";
      readonly blockers: readonly DispatchGate[];
      readonly reason: string;
    });

/** An inspection a reconcile records: any but `none` and `unreadable`. */
export type RecordedInspection = Exclude<
  DispatchInspection,
  { readonly state: "none" | "unreadable" }
>;

/**
 * The activator's `dispatch adoption` answer: whether every repository the foreman's
 * configuration carries passed FFFlow adoption, and the keys of those that did not, in its order.
 * `failed_repositories` is an addition: a release before it answered without, read as none named.
 */
export type DispatchAdoption = {
  readonly protocol_version: typeof HOST_PROTOCOL_VERSION;
  readonly state: "passed" | "failed";
  readonly failed_repositories: readonly string[];
};

const NON_EMPTY = /\S/;
const HOSTNAME = /^[A-Za-z0-9][A-Za-z0-9.-]*$/;

function absolutePath(value: string): boolean {
  return (
    value.startsWith("/") && !value.includes("\0") && !value.includes("\r") && !value.includes("\n")
  );
}

function scheduleOf(settings: DispatchSettings | undefined): DispatchSchedule | null {
  if (
    settings?.cron === undefined ||
    settings.timezone === undefined ||
    settings.provider === undefined ||
    settings.model === undefined ||
    settings.mode === undefined ||
    settings.cwd === undefined
  )
    return null;
  return {
    cron: settings.cron,
    timezone: settings.timezone,
    provider: settings.provider,
    model: settings.model,
    mode: settings.mode,
    cwd: settings.cwd,
  };
}

/**
 * Builds the exact desired worker state: requested, the schedule from `settings` and the slots
 * from `lanes`, the host's own. Completeness rejects an enabled incomplete schedule and a host
 * without lanes, so neither is ever defaulted here.
 */
export function dispatchProjection(
  hostname: string,
  settings: DispatchSettings | undefined,
  lanes: Lanes | undefined,
  active: boolean,
  blockers: readonly DispatchGate[],
): DispatchProjection {
  const requested = settings?.enabled === true;
  const schedule = requested ? scheduleOf(settings) : null;
  if (requested && schedule === null) throw new Error("enabled dispatch settings are incomplete");
  if (requested && lanes === undefined) throw new Error("requested dispatch has no lanes");
  if (active && (!requested || blockers.length > 0))
    throw new Error("active dispatch must be requested and unblocked");
  return {
    protocol_version: HOST_PROTOCOL_VERSION,
    hostname,
    requested,
    active,
    blockers: [...blockers],
    schedule,
    lanes: requested && lanes !== undefined ? { epic: lanes.epic, issue: lanes.issue } : null,
  };
}

/**
 * The projection that stops dispatch on one host outside apply (`docs/specs/dispatch.md`
 * §Stopping dispatch): not requested, so the activator's `dispatch reconcile` removes the
 * factory's schedule. It is the very document apply sends a host factory.json requests no
 * dispatch on. It can be nothing else: the parser accepts no `active` without a request, and
 * an inactive requested projection needs a blocker.
 */
export function notRequestedDispatchProjection(hostname: string): DispatchProjection {
  return dispatchProjection(hostname, undefined, undefined, false, []);
}

/**
 * How stopping dispatch on one worker ended. `already_stopped`: the worker already held that
 * projection and no schedule, so nothing changed. A failure carries a short reason, never
 * Paseo's output, and the schedule may be unchanged.
 */
export type DispatchStop =
  | { readonly kind: "stopped" }
  | { readonly kind: "already_stopped" }
  | { readonly kind: "failed"; readonly reason: string };

export function dispatchProjectionJson(projection: DispatchProjection): string {
  return `${JSON.stringify(projection, null, 2)}\n`;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function blockersOf(value: unknown): DispatchGate[] | undefined {
  if (!Array.isArray(value)) return undefined;
  if (
    !value.every(
      (item) => typeof item === "string" && DISPATCH_GATES.includes(item as DispatchGate),
    )
  )
    return undefined;
  if (new Set(value).size !== value.length) return undefined;
  return value as DispatchGate[];
}

function scheduleFrom(value: unknown): DispatchSchedule | null | undefined {
  if (value === null) return null;
  const item = record(value);
  if (item === undefined) return undefined;
  const fields = ["cron", "timezone", "provider", "model", "mode", "cwd"] as const;
  if (
    !fields.every(
      (field) => typeof item[field] === "string" && NON_EMPTY.test(item[field] as string),
    )
  )
    return undefined;
  if (!absolutePath(String(item.cwd))) return undefined;
  return Object.fromEntries(
    fields.map((field) => [field, item[field]]),
  ) as unknown as DispatchSchedule;
}

/** A projection's lanes: null, or exactly factory.json's `hosts[].lanes`; undefined otherwise. */
function lanesFrom(value: unknown): Lanes | null | undefined {
  return value === null ? null : readLanes(value);
}

export type DispatchProjectionParse =
  | { readonly ok: true; readonly projection: DispatchProjection }
  | { readonly ok: false; readonly reason: string };

type ProjectionHeader = Pick<DispatchProjection, "hostname" | "requested" | "active">;

function projectionHeader(
  item: Record<string, unknown>,
): { readonly header: ProjectionHeader } | { readonly reason: string } {
  if (item.protocol_version !== HOST_PROTOCOL_VERSION)
    return { reason: "the dispatch projection uses another protocol version" };
  if (typeof item.hostname !== "string" || !HOSTNAME.test(item.hostname))
    return { reason: "the dispatch projection has an invalid hostname" };
  if (typeof item.requested !== "boolean" || typeof item.active !== "boolean")
    return { reason: "the dispatch projection has invalid state" };
  return {
    header: { hostname: item.hostname, requested: item.requested, active: item.active },
  };
}

function dispatchStateFailure(header: ProjectionHeader, blockers: readonly DispatchGate[]) {
  if (header.active && (!header.requested || blockers.length > 0))
    return "active dispatch is not requested and unblocked";
  if (!header.requested && blockers.length > 0)
    return "dispatch blockers exist when dispatch is not requested";
  return header.requested && !header.active && blockers.length === 0
    ? "inactive requested dispatch has no blocker"
    : undefined;
}

function projectionFrom(item: Record<string, unknown>): DispatchProjectionParse {
  const checked = projectionHeader(item);
  if ("reason" in checked) return { ok: false, reason: checked.reason };
  const blockers = blockersOf(item.blockers);
  const schedule = scheduleFrom(item.schedule);
  const lanes = lanesFrom(item.lanes);
  if (blockers === undefined || schedule === undefined || lanes === undefined)
    return { ok: false, reason: "the dispatch projection has invalid settings" };
  const stateFailure = dispatchStateFailure(checked.header, blockers);
  if (stateFailure !== undefined) return { ok: false, reason: stateFailure };
  if (checked.header.requested !== (schedule !== null))
    return { ok: false, reason: "requested dispatch and its schedule disagree" };
  if (checked.header.requested !== (lanes !== null))
    return { ok: false, reason: "requested dispatch and its lanes disagree" };
  const projection: DispatchProjection = {
    protocol_version: HOST_PROTOCOL_VERSION,
    ...checked.header,
    blockers,
    schedule,
    lanes,
  };
  return { ok: true, projection };
}

export function parseDispatchProjection(text: string): DispatchProjectionParse {
  let item: Record<string, unknown> | undefined;
  try {
    item = record(JSON.parse(text));
  } catch {
    return { ok: false, reason: "the dispatch projection is not JSON" };
  }
  if (item === undefined)
    return { ok: false, reason: "the dispatch projection uses another protocol version" };
  const parsed = projectionFrom(item);
  if (!parsed.ok) return parsed;
  return dispatchProjectionJson(parsed.projection) === text
    ? parsed
    : { ok: false, reason: "the dispatch projection is not canonical" };
}

/** The inspection's own fields in a stable order, its registration last as its own document. */
function inspectionDocument(inspection: DispatchInspection) {
  const base = {
    protocol_version: inspection.protocol_version,
    state: inspection.state,
    ...("blockers" in inspection ? { blockers: inspection.blockers } : {}),
    ...("changed" in inspection ? { changed: inspection.changed } : {}),
    ...("reason" in inspection ? { reason: inspection.reason } : {}),
  };
  return "repository_registration" in inspection && inspection.repository_registration
    ? {
        ...base,
        repository_registration: repositoryRegistrationDocument(inspection.repository_registration),
      }
    : base;
}

export function dispatchInspectionJson(inspection: DispatchInspection): string {
  return JSON.stringify(inspectionDocument(inspection), null, 2);
}

export function dispatchInspectionExitCode(inspection: DispatchInspection): 0 | 1 | 2 {
  if (inspection.state === "failed" || inspection.state === "unreadable") return 1;
  return inspection.state === "pending" || inspection.state === "none" ? 2 : 0;
}

function parsedInspection(
  item: Record<string, unknown>,
  blockers: DispatchGate[],
): RecordedInspection | undefined {
  const changed = typeof item.changed === "boolean" ? item.changed : undefined;
  if ((item.state === "not_requested" || item.state === "active") && blockers.length === 0)
    return changed === undefined
      ? undefined
      : {
          protocol_version: HOST_PROTOCOL_VERSION,
          state: item.state,
          blockers: [],
          changed,
        };
  if (item.state === "pending" && changed !== undefined && blockers.length > 0)
    return { protocol_version: HOST_PROTOCOL_VERSION, state: "pending", blockers, changed };
  if (item.state === "failed") return failedInspection(item.reason, blockers);
  return undefined;
}

/**
 * A failed inspection, its reason fffactory's words as every reason a worker gives the CLI is
 * (`SENTENCE`: printable ASCII, one line, at most 400 characters), and never blank; any other
 * invalidates the document, as a foreman target's or a last tick's does.
 */
function failedInspection(
  reason: unknown,
  blockers: DispatchGate[],
): RecordedInspection | undefined {
  return typeof reason === "string" && SENTENCE.test(reason) && NON_EMPTY.test(reason)
    ? { protocol_version: HOST_PROTOCOL_VERSION, state: "failed", blockers, reason }
    : undefined;
}

export function parseDispatchInspection(text: string): DispatchInspection | undefined {
  let item: Record<string, unknown> | undefined;
  try {
    item = record(JSON.parse(text));
  } catch {
    return undefined;
  }
  if (item === undefined || item.protocol_version !== HOST_PROTOCOL_VERSION) return undefined;
  if (item.state === "none" || item.state === "unreadable")
    return { protocol_version: HOST_PROTOCOL_VERSION, state: item.state };
  const blockers = blockersOf(item.blockers);
  const inspection = blockers === undefined ? undefined : parsedInspection(item, blockers);
  const registration = parseRepositoryRegistration(item.repository_registration);
  return inspection === undefined || registration === undefined
    ? inspection
    : { ...inspection, repository_registration: registration };
}

export function dispatchAdoptionJson(adoption: DispatchAdoption): string {
  return JSON.stringify(adoption, null, 2);
}

export function dispatchAdoptionExitCode(adoption: DispatchAdoption): 0 | 2 {
  return adoption.state === "passed" ? 0 : 2;
}

export function parseDispatchAdoption(text: string): DispatchAdoption | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  const item = record(value);
  if (item?.protocol_version !== HOST_PROTOCOL_VERSION) return undefined;
  if (item.state !== "passed" && item.state !== "failed") return undefined;
  const failed = failedRepositories(item.failed_repositories);
  if (failed === undefined || (item.state === "passed" && failed.length > 0)) return undefined;
  return {
    protocol_version: HOST_PROTOCOL_VERSION,
    state: item.state,
    failed_repositories: failed,
  };
}

/** The repository keys an adoption names, each once; none when absent; undefined if malformed. */
function failedRepositories(value: unknown): readonly string[] | undefined {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return undefined;
  const keys = value.filter(
    (key): key is string => typeof key === "string" && isRepositoryKey(key),
  );
  return keys.length === value.length && new Set(keys).size === keys.length ? keys : undefined;
}
