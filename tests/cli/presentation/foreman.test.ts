import { describe, expect, test } from "bun:test";
import { foremanLines } from "../../../src/cli/presentation/foreman";
import type { HostKey } from "../../../src/domain/instance";
import type { InspectedLastTick, TickOutcome, TickTimer } from "../../../src/domain/foreman-tick";
import type { ForemanStatus } from "../../../src/domain/status";

const ENABLED: TickTimer = { enabled: true, active: "active", next: "2026-12-13T10:15:42.000Z" };
const DORMANT: TickTimer = { enabled: false, active: "inactive", next: null };
const KEY = "builder-1" as HostKey;
const B2 = "builder-2" as HostKey;

function foreman(fields: Partial<ForemanStatus>): ForemanStatus {
  return {
    key: KEY,
    hostname: "example-builder-1",
    state: "inspected",
    service: "active",
    reason: null,
    targets: [],
    tick: { last: { state: "none" }, timer: DORMANT },
    ...fields,
  };
}

const NO_TICK_LINE = "  Tick: none yet · timer not enabled, inactive, no next run";
const ticked = (last: InspectedLastTick, timer: TickTimer = ENABLED) =>
  foreman({ targets: [{ key: KEY, state: "readable" }], tick: { last, timer } });

describe("status's foreman lines (status §Foreman)", () => {
  test("its host, its service and how many workers it reads", () => {
    const targets = [
      { key: KEY, state: "readable" as const },
      { key: B2, state: "readable" as const },
    ];
    expect(foremanLines(foreman({ targets }))).toEqual([
      "Foreman: builder-1 · service active · reads 2/2 workers",
      NO_TICK_LINE,
    ]);
  });

  test("each target it cannot read, unknown with why", () => {
    const targets = [
      { key: KEY, state: "readable" as const },
      { key: B2, state: "unknown" as const, reason: "Paseo could not be reached" },
    ];
    expect(foremanLines(foreman({ service: "failed", targets }))).toEqual([
      "Foreman: builder-1 · service failed · reads 1/2 workers",
      NO_TICK_LINE,
      "  builder-2: unknown (Paseo could not be reached)",
    ]);
  });

  test("a configuration not read: its targets unknown, with why", () => {
    const reason = "/etc/fffactory/foreman.json is missing";
    expect(foremanLines(foreman({ service: "inactive", reason, targets: null }))).toEqual([
      "Foreman: builder-1 · service inactive · reads unknown (/etc/fffactory/foreman.json is missing)",
      NO_TICK_LINE,
    ]);
  });

  test("an inspected service systemd reports unknown is not a foreman not inspected", () => {
    const reason = "/etc/fffactory/foreman.json is missing";
    expect(foremanLines(foreman({ service: "unknown", reason, targets: null }))).toEqual([
      "Foreman: builder-1 · service unknown · reads unknown (/etc/fffactory/foreman.json is missing)",
      NO_TICK_LINE,
    ]);
  });

  test("a foreman not inspected is unknown, with why", () => {
    const reason = "its host is stopped";
    expect(
      foremanLines(
        foreman({ state: "unknown", service: "unknown", reason, targets: null, tick: null }),
      ),
    ).toEqual(["Foreman: builder-1 · unknown (its host is stopped)"]);
  });

  test("none placed", () => {
    expect(foremanLines(null)).toEqual(["Foreman: none placed"]);
  });
});

describe("status's tick line (status §Foreman)", () => {
  const recorded = (outcome: TickOutcome): InspectedLastTick => ({
    state: "recorded",
    started: "2026-12-13T10:00:00.000Z",
    finished: "2026-12-13T10:00:42.000Z",
    outcome,
  });

  test.each(["dispatched", "skipped", "failed"] as const)(
    "the last tick %s, when it finished, and the next run, one line under the foreman's",
    (outcome) => {
      expect(foremanLines(ticked(recorded(outcome)))).toEqual([
        "Foreman: builder-1 · service active · reads 1/1 workers",
        `  Tick: last ${outcome}, finished 2026-12-13T10:00:42.000Z · timer enabled, active, next 2026-12-13T10:15:42.000Z`,
      ]);
    },
  );

  test("no tick yet, the timer not enabled and no next run", () => {
    expect(foremanLines(ticked({ state: "none" }, DORMANT))[1]).toBe(NO_TICK_LINE);
  });

  test("a record it cannot read, with why", () => {
    const last = {
      state: "unreadable",
      reason: "last-tick.json could not be read (EACCES)",
    } as const;
    expect(foremanLines(ticked(last))[1]).toBe(
      "  Tick: last unknown (last-tick.json could not be read (EACCES)) · timer enabled, active, next 2026-12-13T10:15:42.000Z",
    );
  });

  test("a timer systemd could not report", () => {
    const timer: TickTimer = { enabled: null, active: "unknown", next: null };
    expect(foremanLines(ticked({ state: "none" }, timer))[1]).toBe(
      "  Tick: none yet · timer unknown",
    );
  });

  test("before the targets it cannot read", () => {
    const unread = foreman({
      targets: [{ key: B2, state: "unknown", reason: "Paseo could not be reached" }],
      tick: { last: { state: "none" }, timer: DORMANT },
    });
    expect(foremanLines(unread)).toEqual([
      "Foreman: builder-1 · service active · reads 0/1 workers",
      NO_TICK_LINE,
      "  builder-2: unknown (Paseo could not be reached)",
    ]);
  });

  test("an inspection that does not report it, as a release before it", () => {
    expect(foremanLines(foreman({ targets: [], tick: null }))).toEqual([
      "Foreman: builder-1 · service active · reads 0/0 workers",
      "  Tick: unknown (its inspection does not report the tick)",
    ]);
  });

  test("its configuration not read, the tick still shown", () => {
    const reason = "/etc/fffactory/foreman.json is missing";
    expect(
      foremanLines(
        foreman({
          service: "inactive",
          reason,
          targets: null,
          tick: { last: { state: "none" }, timer: DORMANT },
        }),
      ),
    ).toEqual([
      "Foreman: builder-1 · service inactive · reads unknown (/etc/fffactory/foreman.json is missing)",
      NO_TICK_LINE,
    ]);
  });
});
