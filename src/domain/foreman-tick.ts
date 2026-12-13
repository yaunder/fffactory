/**
 * The foreman's last tick (`docs/specs/foreman.md` §The tick): what each `host foreman tick` writes
 * into its service's state directory, `last-tick.json`: when it started and finished, its outcome,
 * and the tick's summary once it dispatched, or why it was skipped or failed. Pure: the tick
 * (`host/dispatcher.ts`) writes it.
 */
import type { TargetsDispatchSummary } from "./dispatch-policy";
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
  if (typeof document.reason !== "string" || document.reason === "")
    throw new Invalid("reason is missing or malformed");
  return { started, finished, outcome, reason: document.reason };
}

/** Reads `last-tick.json`'s text. Its problems quote no value. */
export function parseLastTick(text: string): DocumentParse<LastTick> {
  return parseVersioned(text, readLastTick);
}
