/**
 * The foreman's last tick (`docs/specs/foreman.md` §The tick): what each `host foreman tick` writes
 * into its service's state directory, `last-tick.json`: when it started and finished, its outcome,
 * and the tick's summary once it dispatched, or why it was skipped or failed. Then how its readers
 * find it (§The last tick): none yet, recorded, or unreadable with why, beside the tick's timer as
 * systemd reports it, and the tick as `host foreman inspect` carries it. Pure: the tick
 * (`host/dispatcher.ts`) writes it, `host/foreman-read.ts` reads it.
 */
import type { TargetsDispatchSummary } from "./dispatch-policy";
import { SERVICE_STATES, type ServiceState } from "./host-protocol";
import {
  array,
  type DocumentParse,
  type Fields,
  HOST_PROTOCOL_VERSION,
  Invalid,
  isoTime,
  oneOf,
  parseVersioned,
  record,
  SENTENCE,
  string,
} from "./protocol-fields";

/** The tick service's state directory's name under `/var/lib`: the unit's `StateDirectory=`. */
export const FOREMAN_TICK_STATE_DIRECTORY = "fffactory-foreman-tick";
/** The tick service's state directory: the last tick's record, nothing else. */
export const FOREMAN_TICK_STATE = `/var/lib/${FOREMAN_TICK_STATE_DIRECTORY}`;
/** The last tick's record. */
export const LAST_TICK = `${FOREMAN_TICK_STATE}/last-tick.json`;

/** How a tick ended: it ran across the targets, it did nothing and why, or it failed and why. */
export const TICK_OUTCOMES = ["dispatched", "skipped", "failed"] as const;
export type TickOutcome = (typeof TICK_OUTCOMES)[number];

interface TickTimes {
  /** When the tick started and finished, as `Date.toISOString` writes them. */
  readonly started: string;
  readonly finished: string;
}

/** How a tick ended: dispatched with its summary, or skipped or failed with why. */
export type TickEnd =
  | { readonly outcome: "dispatched"; readonly summary: TargetsDispatchSummary }
  | { readonly outcome: "skipped" | "failed"; readonly reason: string };

/** One tick as `last-tick.json` records it. */
export type LastTick = TickTimes & TickEnd;

/** `last-tick.json`'s text: its fields in order, with one final newline. */
export function lastTickJson(tick: LastTick): string {
  const { started, finished, outcome } = tick;
  const document = {
    protocol_version: HOST_PROTOCOL_VERSION,
    started,
    finished,
    outcome,
    ...(tick.outcome === "dispatched" ? { summary: tick.summary } : { reason: tick.reason }),
  };
  return `${JSON.stringify(document, null, 2)}\n`;
}

const ANY_TEXT = /^[\s\S]+$/;

/**
 * The summary as the tick wrote it: its host, its per-target counts and its lists, each of the
 * shape it has; the entries are the tick's own and read as written.
 */
function readSummary(value: unknown): TargetsDispatchSummary {
  const summary = record(value, "summary");
  string(summary.host, "summary.host", ANY_TEXT);
  for (const field of ["cap", "running", "running_after"])
    record(summary[field], `summary.${field}`);
  for (const field of ["unknown", "considered", "skipped", "started"])
    array(summary[field], `summary.${field}`);
  return summary as unknown as TargetsDispatchSummary;
}

function readLastTick(document: Fields): LastTick {
  const started = isoTime(document.started, "started");
  const finished = isoTime(document.finished, "finished");
  const outcome = oneOf(document.outcome, "outcome", TICK_OUTCOMES);
  if (outcome === "dispatched")
    return { started, finished, outcome, summary: readSummary(document.summary) };
  return { started, finished, outcome, reason: string(document.reason, "reason", ANY_TEXT) };
}

/** Reads `last-tick.json`'s text. Its problems quote no value. */
export function parseLastTick(text: string): DocumentParse<LastTick> {
  return parseVersioned(text, readLastTick);
}

/**
 * The last tick as a reader finds it: `none` before the first tick (no record), the tick its
 * record holds, or `unreadable` with why, never an empty tick in an unreadable one's place.
 */
export type LastTickRead =
  | { readonly state: "none" }
  | ({ readonly state: "recorded" } & LastTick)
  | { readonly state: "unreadable"; readonly reason: string };

/** No tick has run yet: there is no record. */
export const NO_TICK: LastTickRead = { state: "none" };

/** `last-tick.json`'s text as a reader finds it: its tick, or unreadable with why. */
export function lastTickOf(text: string): LastTickRead {
  const parsed = parseLastTick(text);
  if (parsed.ok) return { state: "recorded", ...parsed.document };
  const problem =
    parsed.kind === "invalid"
      ? parsed.problem
      : `protocol version ${parsed.version} is not supported`;
  return { state: "unreadable", reason: `last-tick.json is invalid: ${problem}` };
}

/**
 * The tick's timer as systemd reports it: whether its unit file is enabled (null when systemd
 * could not say), its active state (`unknown` then), and its next run in UTC, as
 * `Date.toISOString` writes it, or null when it has none (disabled, inactive, a tick running)
 * or systemd could not say.
 */
export interface TickTimer {
  readonly enabled: boolean | null;
  readonly active: ServiceState;
  readonly next: string | null;
}

/** The unit file states in which a unit is enabled. */
const ENABLED = ["enabled", "enabled-runtime"];

/** `systemctl show`'s `NAME=VALUE` lines. */
function properties(text: string): ReadonlyMap<string, string> {
  const entries = text.split("\n").flatMap((line) => {
    const equals = line.indexOf("=");
    return equals < 0 ? [] : [[line.slice(0, equals), line.slice(equals + 1).trim()] as const];
  });
  return new Map(entries);
}

/**
 * The timer's next run from `systemctl list-timers --all --output=json UNIT`: its entry's `next`,
 * microseconds since the epoch; none without an entry (a timer not loaded) or a `next`.
 */
function nextRun(unit: string, listed: string): string | null {
  let entries: unknown;
  try {
    entries = JSON.parse(listed);
  } catch {
    return null;
  }
  if (!Array.isArray(entries)) return null;
  const entry: unknown = entries.find(
    (candidate: unknown) =>
      typeof candidate === "object" && candidate !== null && (candidate as Fields).unit === unit,
  );
  const next = (entry as Fields | undefined)?.next;
  if (typeof next !== "number" || !Number.isSafeInteger(next) || next <= 0) return null;
  return new Date(Math.floor(next / 1000)).toISOString();
}

/**
 * The timer `unit` from `systemctl show UNIT --property=UnitFileState,ActiveState`'s answer and
 * `systemctl list-timers`' (`nextRun`), each undefined when it could not be had.
 */
export function tickTimer(
  unit: string,
  shown: string | undefined,
  listed: string | undefined,
): TickTimer {
  const shownProperties = properties(shown ?? "");
  const unitFile = shownProperties.get("UnitFileState");
  const active = shownProperties.get("ActiveState");
  const next = listed === undefined ? null : nextRun(unit, listed);
  if (unitFile === undefined || active === undefined)
    return { enabled: null, active: "unknown", next };
  return {
    enabled: ENABLED.includes(unitFile),
    active: SERVICE_STATES.includes(active as ServiceState) ? (active as ServiceState) : "unknown",
    next,
  };
}

/** The foreman's tick as `dispatch_status` reports it: the last tick and the timer that starts the next. */
export interface ForemanTick {
  readonly last: LastTickRead;
  readonly timer: TickTimer;
}

/**
 * The last tick as `host foreman inspect` carries it: its times and outcome, never its summary or
 * reason, which can carry a command's output; an unreadable record's reason, fffactory's own.
 */
export type InspectedLastTick =
  | { readonly state: "none" }
  | {
      readonly state: "recorded";
      readonly started: string;
      readonly finished: string;
      readonly outcome: TickOutcome;
    }
  | { readonly state: "unreadable"; readonly reason: string };

/** The foreman's tick as `host foreman inspect` carries it. */
export interface InspectedTick {
  readonly last: InspectedLastTick;
  readonly timer: TickTimer;
}

/** The last tick's fields the inspection carries, in order; a record's summary and reason left out. */
function inspectedLast(last: InspectedLastTick): InspectedLastTick {
  if (last.state === "none") return { state: last.state };
  if (last.state === "unreadable") return { state: last.state, reason: last.reason };
  const { state, started, finished, outcome } = last;
  return { state, started, finished, outcome };
}

/** The tick as the inspection carries it: its summary and reason left out. */
export function inspectedTick(tick: ForemanTick): InspectedTick {
  return { last: inspectedLast(tick.last), timer: tick.timer };
}

/** The inspection's tick, its fields in order. */
export function inspectedTickFields(tick: InspectedTick) {
  const { enabled, active, next } = tick.timer;
  return { last: inspectedLast(tick.last), timer: { enabled, active, next } };
}

const LAST_STATES = ["none", "recorded", "unreadable"] as const;

function readInspectedLast(value: unknown): InspectedLastTick {
  const fields = record(value, "tick.last");
  const state = oneOf(fields.state, "tick.last.state", LAST_STATES);
  if (state === "none") return { state };
  if (state === "unreadable")
    return { state, reason: string(fields.reason, "tick.last.reason", SENTENCE) };
  return {
    state,
    started: isoTime(fields.started, "tick.last.started"),
    finished: isoTime(fields.finished, "tick.last.finished"),
    outcome: oneOf(fields.outcome, "tick.last.outcome", TICK_OUTCOMES),
  };
}

function readTimer(value: unknown): TickTimer {
  const fields = record(value, "tick.timer");
  if (fields.enabled !== null && typeof fields.enabled !== "boolean")
    throw new Invalid("tick.timer.enabled is missing or malformed");
  return {
    enabled: fields.enabled,
    active: oneOf(fields.active, "tick.timer.active", SERVICE_STATES),
    next: fields.next === null ? null : isoTime(fields.next, "tick.timer.next"),
  };
}

/**
 * The tick as the inspection carries it; undefined when it is absent, as from a release before it
 * (unreachable since version 2: the TODO at `HOST_PROTOCOL_VERSION`), or malformed, so it never
 * invalidates the inspection carrying it.
 */
export function readInspectedTick(value: unknown): InspectedTick | undefined {
  try {
    const fields = record(value, "tick");
    return { last: readInspectedLast(fields.last), timer: readTimer(fields.timer) };
  } catch (error) {
    if (error instanceof Invalid) return undefined;
    throw error;
  }
}
