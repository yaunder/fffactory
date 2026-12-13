/**
 * The foreman's last tick (`docs/specs/foreman.md` §The tick): `last-tick.json`, in the tick
 * service's state directory, its started and finished times, its outcome and the tick's summary or
 * the reason it was skipped or failed, written and read back exactly. Pure.
 */
import { describe, expect, test } from "bun:test";
import type { TargetsDispatchSummary } from "../../src/domain/dispatch-policy";
import {
  FOREMAN_TICK_STATE,
  FOREMAN_TICK_STATE_DIRECTORY,
  LAST_TICK,
  type LastTick,
  lastTickJson,
  parseLastTick,
} from "../../src/domain/foreman-tick";
import type { HostKey } from "../../src/domain/instance";

const SUMMARY: TargetsDispatchSummary = {
  host: "fff-aaaa1111-builder-1",
  cap: { "builder-1": { epic: 1, issue: 1 } },
  running: { "builder-1": { epic: 0, issue: 0 } },
  unknown: [{ key: "builder-2" as HostKey, reason: "reading the target timed out" }],
  considered: [{ repository: "product", epic: 101 }],
  skipped: [],
  started: [
    { repository: "product", epic: 101, target: "builder-1" as HostKey, agent_id: "agent-1" },
  ],
  running_after: { "builder-1": { epic: 1, issue: 0 } },
};

const DISPATCHED: LastTick = {
  started: "2026-12-13T10:00:00.000Z",
  finished: "2026-12-13T10:00:42.000Z",
  outcome: "dispatched",
  summary: SUMMARY,
};
const SKIPPED: LastTick = {
  started: "2026-12-13T10:00:00.000Z",
  finished: "2026-12-13T10:00:00.000Z",
  outcome: "skipped",
  reason: "another dispatch tick holds its lock",
};
const FAILED: LastTick = {
  started: "2026-12-13T10:00:00.000Z",
  finished: "2026-12-13T10:00:03.000Z",
  outcome: "failed",
  reason: "invalid JSON from gh: unexpected token",
};

describe("where the last tick is kept (foreman §The tick)", () => {
  test("in the tick service's own state directory, under /var/lib", () => {
    expect(FOREMAN_TICK_STATE_DIRECTORY).toBe("fffactory-foreman-tick");
    expect(FOREMAN_TICK_STATE).toBe("/var/lib/fffactory-foreman-tick");
    expect(LAST_TICK).toBe("/var/lib/fffactory-foreman-tick/last-tick.json");
  });
});

describe("the last tick's document (foreman §The tick)", () => {
  test("a dispatched tick carries its times, its outcome and its summary, in that order", () => {
    const text = lastTickJson(DISPATCHED);
    expect(text.endsWith("}\n")).toBe(true);
    const document = JSON.parse(text);
    expect(Object.keys(document)).toEqual([
      "protocol_version",
      "started",
      "finished",
      "outcome",
      "summary",
    ]);
    expect(document).toEqual({ protocol_version: 1, ...DISPATCHED });
  });

  test.each([
    ["skipped", SKIPPED],
    ["failed", FAILED],
  ] as const)("a %s tick carries its reason in place of a summary", (_, tick) => {
    const document = JSON.parse(lastTickJson(tick));
    expect(Object.keys(document)).toEqual([
      "protocol_version",
      "started",
      "finished",
      "outcome",
      "reason",
    ]);
    expect(document).toEqual({ protocol_version: 1, ...tick });
  });

  test.each([DISPATCHED, SKIPPED, FAILED])("is read back exactly ($outcome)", (tick) => {
    expect(parseLastTick(lastTickJson(tick))).toEqual({ ok: true, document: tick });
  });

  test("ignores fields it does not know", () => {
    const text = JSON.stringify({ ...JSON.parse(lastTickJson(SKIPPED)), later: true });
    expect(parseLastTick(text)).toEqual({ ok: true, document: SKIPPED });
  });

  test("refuses another protocol version before reading anything else", () => {
    const text = JSON.stringify({ protocol_version: 2, outcome: "unknown" });
    expect(parseLastTick(text)).toEqual({ ok: false, kind: "unsupported_version", version: 2 });
  });

  test.each([
    ["not JSON", "{", "the output is not JSON"],
    ["no start", { ...SKIPPED, started: undefined }, "started must be a time"],
    ["a finish that is no time", { ...SKIPPED, finished: "soon" }, "finished must be a time"],
    ["an unknown outcome", { ...SKIPPED, outcome: "ran" }, "outcome is not a known state"],
    ["a skip without its reason", { ...SKIPPED, reason: 7 }, "reason is missing or malformed"],
    ["a failure with an empty reason", { ...FAILED, reason: "" }, "reason is missing or malformed"],
    [
      "a dispatched tick without a summary",
      { ...DISPATCHED, summary: [] },
      "summary must be an object",
    ],
    [
      "a summary missing its lists",
      { ...DISPATCHED, summary: { ...SUMMARY, started: undefined } },
      "summary.started must be an array",
    ],
    [
      "a summary without its host",
      { ...DISPATCHED, summary: { ...SUMMARY, host: 1 } },
      "summary.host is missing or malformed",
    ],
  ])("refuses %s, quoting no value", (_, value, problem) => {
    const text =
      typeof value === "string" ? value : JSON.stringify({ protocol_version: 1, ...value });
    expect(parseLastTick(text)).toEqual({ ok: false, kind: "invalid", problem });
  });
});
