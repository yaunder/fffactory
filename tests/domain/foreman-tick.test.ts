/**
 * The foreman's last tick (`docs/specs/foreman.md` §The tick): `last-tick.json`, in the tick
 * service's state directory, its started and finished times, its outcome and the tick's summary or
 * the reason it was skipped or failed, written and read back exactly; as its readers find it, none
 * yet, recorded or unreadable with why, with its timer as systemd reports it, and as the foreman's
 * inspection carries it, without the summary or reason (host protocol §foreman inspect). Pure.
 */
import { describe, expect, test } from "bun:test";
import type { TargetsDispatchSummary } from "../../src/domain/dispatch-policy";
import {
  FOREMAN_TICK_STATE,
  FOREMAN_TICK_STATE_DIRECTORY,
  type InspectedTick,
  inspectedTick,
  inspectedTickFields,
  LAST_TICK,
  type LastTick,
  lastTickJson,
  lastTickOf,
  NO_TICK,
  parseLastTick,
  readInspectedTick,
  tickTimer,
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
    expect(document).toEqual({ protocol_version: 2, ...DISPATCHED });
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
    expect(document).toEqual({ protocol_version: 2, ...tick });
  });

  test.each([DISPATCHED, SKIPPED, FAILED])("is read back exactly ($outcome)", (tick) => {
    expect(parseLastTick(lastTickJson(tick))).toEqual({ ok: true, document: tick });
  });

  test("a summary whose skips carry their blockers is read back exactly", () => {
    const tick: LastTick = {
      ...DISPATCHED,
      summary: {
        ...SUMMARY,
        skipped: [
          {
            repository: "product",
            epic: 270,
            reason: "task #272 has open PR #273",
            blocker: {
              kind: "pull_request",
              number: 273,
              branch: "task/foreman-acting-tools/task-3",
              url: "https://github.com/acme/product/pull/273",
              author: "ngallardo",
              draft: false,
            },
          },
          {
            repository: "product",
            issue: 7,
            reason: "existing dispatched agent",
            blocker: { kind: "run", target: "builder-1" as HostKey, agent_id: "agent-1" },
          },
          {
            repository: "product",
            epic: 101,
            reason: "remote branch epic/101 already exists",
            blocker: { kind: "branch", branch: "epic/101" },
          },
          { repository: "product", issue: 8, reason: "issue lane full" },
          { repository: "tools", reason: "FFFlow adoption check failed: x" },
        ],
      },
    };
    expect(parseLastTick(lastTickJson(tick))).toEqual({ ok: true, document: tick });
  });

  test("a record the previous release wrote, its skips without blockers, still reads", () => {
    const text = `{
  "protocol_version": 2,
  "started": "2026-12-13T10:00:00.000Z",
  "finished": "2026-12-13T10:00:42.000Z",
  "outcome": "dispatched",
  "summary": {
    "host": "fff-aaaa1111-builder-1",
    "cap": { "builder-1": { "epic": 1, "issue": 1 } },
    "running": { "builder-1": { "epic": 0, "issue": 0 } },
    "unknown": [],
    "considered": [{ "repository": "product", "epic": 270 }],
    "skipped": [{ "repository": "product", "epic": 270, "reason": "task #272 has open PR #273" }],
    "started": [],
    "running_after": { "builder-1": { "epic": 0, "issue": 0 } }
  }
}
`;
    const parsed = parseLastTick(text);
    expect(
      parsed.ok && parsed.document.outcome === "dispatched" && parsed.document.summary.skipped,
    ).toEqual([{ repository: "product", epic: 270, reason: "task #272 has open PR #273" }]);
  });

  test("ignores fields it does not know", () => {
    const text = JSON.stringify({ ...JSON.parse(lastTickJson(SKIPPED)), later: true });
    expect(parseLastTick(text)).toEqual({ ok: true, document: SKIPPED });
  });

  test("refuses another protocol version before reading anything else", () => {
    const text = JSON.stringify({ protocol_version: 3, outcome: "unknown" });
    expect(parseLastTick(text)).toEqual({ ok: false, kind: "unsupported_version", version: 3 });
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
      typeof value === "string" ? value : JSON.stringify({ protocol_version: 2, ...value });
    expect(parseLastTick(text)).toEqual({ ok: false, kind: "invalid", problem });
  });
});

describe("the last tick as a reader finds it (foreman §The last tick)", () => {
  test.each([DISPATCHED, SKIPPED, FAILED])("a record is the tick it records ($outcome)", (tick) => {
    expect(lastTickOf(lastTickJson(tick))).toEqual({ state: "recorded", ...tick });
  });

  test.each([
    ["not JSON", "{", "last-tick.json is invalid: the output is not JSON"],
    [
      "malformed",
      JSON.stringify({ protocol_version: 2, ...SKIPPED, outcome: "ran" }),
      "last-tick.json is invalid: outcome is not a known state",
    ],
    [
      "of another protocol version",
      JSON.stringify({ protocol_version: 3 }),
      "last-tick.json is invalid: protocol version 3 is not supported",
    ],
  ])("a record %s is unreadable with why, never an empty tick", (_, text, reason) => {
    expect(lastTickOf(text)).toEqual({ state: "unreadable", reason });
  });

  test("before the first tick there is none", () => {
    expect(NO_TICK).toEqual({ state: "none" });
  });
});

describe("the tick's timer as systemd reports it (foreman §The last tick)", () => {
  const UNIT = "fffactory-foreman-tick.timer";
  const shown = (unitFile: string, active: string) =>
    `ActiveState=${active}\nUnitFileState=${unitFile}\n`;
  const listed = (next: number | null, unit = UNIT) =>
    JSON.stringify([{ next, left: next, last: null, passed: null, unit, activates: "x" }]);

  test("enabled and active, its next run from list-timers in UTC", () => {
    expect(tickTimer(UNIT, shown("enabled", "active"), listed(1797185421127128))).toEqual({
      enabled: true,
      active: "active",
      next: "2026-12-13T18:10:21.127Z",
    });
  });

  test.each([
    ["disabled", "disabled", "inactive"],
    ["not installed", "", "inactive"],
    ["masked", "masked", "inactive"],
    ["static", "static", "failed"],
  ] as const)("%s is not enabled, its active state as systemd prints it", (_, unitFile, active) => {
    expect(tickTimer(UNIT, shown(unitFile, active), "[]")).toEqual({
      enabled: false,
      active,
      next: null,
    });
  });

  test("enabled at runtime is enabled", () => {
    expect(tickTimer(UNIT, shown("enabled-runtime", "active"), "[]").enabled).toBe(true);
  });

  test("an active state systemd has no word for here is unknown", () => {
    expect(tickTimer(UNIT, shown("enabled", "garbled"), "[]").active).toBe("unknown");
  });

  test.each([
    ["no answer", undefined],
    ["no properties", "Description=x\n"],
  ])("show with %s leaves enabled and active unknown", (_, text) => {
    expect(tickTimer(UNIT, text, listed(1797185421127128))).toEqual({
      enabled: null,
      active: "unknown",
      next: "2026-12-13T18:10:21.127Z",
    });
  });

  test.each([
    ["no answer", undefined],
    ["not JSON", "NEXT LEFT"],
    ["not a list", "{}"],
    ["no entry for the timer", listed(1797185421127128, "other.timer")],
    ["no next elapse", listed(null)],
    ["a next elapse that is no time", JSON.stringify([{ unit: UNIT, next: "soon" }])],
    ["a negative next elapse", listed(-1)],
  ])("no next run with %s", (_, text) => {
    expect(tickTimer(UNIT, shown("enabled", "active"), text).next).toBeNull();
  });
});

const TIMER = { enabled: true, active: "active", next: "2026-12-13T10:15:42.000Z" } as const;

describe("the tick as the foreman's inspection carries it (host protocol §foreman inspect)", () => {
  test.each([
    ["none yet", { state: "none" }, { state: "none" }, ["state"]],
    [
      "a dispatched tick, without its summary",
      { state: "recorded", ...DISPATCHED },
      {
        state: "recorded",
        started: DISPATCHED.started,
        finished: DISPATCHED.finished,
        outcome: "dispatched",
      },
      ["state", "started", "finished", "outcome"],
    ],
    [
      "a failed tick, without its reason",
      { state: "recorded", ...FAILED },
      { state: "recorded", started: FAILED.started, finished: FAILED.finished, outcome: "failed" },
      ["state", "started", "finished", "outcome"],
    ],
    [
      "an unreadable record, with why",
      { state: "unreadable", reason: "last-tick.json could not be read (EACCES)" },
      { state: "unreadable", reason: "last-tick.json could not be read (EACCES)" },
      ["state", "reason"],
    ],
  ] as const)("%s, its fields in order, read back exactly", (_, last, carried, keys) => {
    const inspected = inspectedTick({ last, timer: TIMER });
    expect(inspected).toEqual({ last: carried, timer: TIMER });
    const fields = inspectedTickFields(inspected);
    expect(Object.keys(fields)).toEqual(["last", "timer"]);
    expect(Object.keys(fields.last)).toEqual([...keys]);
    expect(Object.keys(fields.timer)).toEqual(["enabled", "active", "next"]);
    expect(readInspectedTick(JSON.parse(JSON.stringify(fields)))).toEqual(inspected);
  });

  test("a timer unknown and without a next run is read back too", () => {
    const tick: InspectedTick = {
      last: { state: "none" },
      timer: { enabled: null, active: "unknown", next: null },
    };
    expect(readInspectedTick(JSON.parse(JSON.stringify(inspectedTickFields(tick))))).toEqual(tick);
  });

  test("what it does not know is ignored", () => {
    const fields = {
      last: { state: "recorded", ...FAILED, later: 1 },
      timer: { ...TIMER, later: 2 },
      later: 3,
    };
    expect(readInspectedTick(fields)).toEqual({
      last: {
        state: "recorded",
        started: FAILED.started,
        finished: FAILED.finished,
        outcome: "failed",
      },
      timer: TIMER,
    });
  });

  test.each([
    ["absent", undefined],
    ["not an object", []],
    ["an unknown last state", { last: { state: "ran" }, timer: TIMER }],
    [
      "a record without its times",
      { last: { state: "recorded", outcome: "skipped" }, timer: TIMER },
    ],
    [
      "a record with an unknown outcome",
      { last: { state: "recorded", ...SKIPPED, outcome: "ran" }, timer: TIMER },
    ],
    [
      "an unreadable reason that is not one printable line",
      { last: { state: "unreadable", reason: "a\nb" }, timer: TIMER },
    ],
    ["no timer", { last: { state: "none" } }],
    [
      "an enabled that is no boolean",
      { last: { state: "none" }, timer: { ...TIMER, enabled: "yes" } },
    ],
    [
      "an unknown active state",
      { last: { state: "none" }, timer: { ...TIMER, active: "running" } },
    ],
    ["a next run that is no time", { last: { state: "none" }, timer: { ...TIMER, next: "soon" } }],
  ])("one %s is not read", (_, value) => {
    expect(readInspectedTick(value)).toBeUndefined();
  });
});
