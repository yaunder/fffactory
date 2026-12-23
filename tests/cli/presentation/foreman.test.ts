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
    operators: [],
    ...fields,
  };
}

const NO_TICK_LINE = "  Tick: none yet · timer not enabled, inactive, no next run";
const NONE_NAMED = "  Operators: none named · nobody can act through the foreman";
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
      NONE_NAMED,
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
      NONE_NAMED,
    ]);
  });

  test("a configuration not read: its targets unknown, with why", () => {
    const reason = "/etc/fffactory/foreman.json is missing";
    expect(foremanLines(foreman({ service: "inactive", reason, targets: null }))).toEqual([
      "Foreman: builder-1 · service inactive · reads unknown (/etc/fffactory/foreman.json is missing)",
      NO_TICK_LINE,
      NONE_NAMED,
    ]);
  });

  test("an inspected service systemd reports unknown is not a foreman not inspected", () => {
    const reason = "/etc/fffactory/foreman.json is missing";
    expect(foremanLines(foreman({ service: "unknown", reason, targets: null }))).toEqual([
      "Foreman: builder-1 · service unknown · reads unknown (/etc/fffactory/foreman.json is missing)",
      NO_TICK_LINE,
      NONE_NAMED,
    ]);
  });

  test("a foreman not inspected is unknown, with why", () => {
    const reason = "its host is stopped";
    expect(
      foremanLines(
        foreman({ state: "unknown", service: "unknown", reason, targets: null, tick: null }),
      ),
    ).toEqual(["Foreman: builder-1 · unknown (its host is stopped)", NONE_NAMED]);
  });

  test("none placed", () => {
    expect(foremanLines(null)).toEqual(["Foreman: none placed"]);
  });
});

describe("status's operators line (status §Foreman)", () => {
  test("the operators factory.json names, in its order, after the targets it cannot read", () => {
    const named = foreman({
      targets: [{ key: B2, state: "unknown", reason: "Paseo could not be reached" }],
      operators: ["alice@example.com", "Bob@github"],
    });
    expect(foremanLines(named)).toEqual([
      "Foreman: builder-1 · service active · reads 0/1 workers",
      NO_TICK_LINE,
      "  builder-2: unknown (Paseo could not be reached)",
      "  Operators: alice@example.com, Bob@github",
    ]);
  });

  test("none named: nobody can act through the foreman", () => {
    expect(foremanLines(foreman({ operators: [] })).at(-1)).toBe(NONE_NAMED);
  });

  test("shown though the foreman was not inspected: they are factory.json's", () => {
    const unread = foreman({
      state: "unknown",
      service: "unknown",
      reason: "its host is stopped",
      targets: null,
      tick: null,
      operators: ["alice@example.com"],
    });
    expect(foremanLines(unread)).toEqual([
      "Foreman: builder-1 · unknown (its host is stopped)",
      "  Operators: alice@example.com",
    ]);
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
        NONE_NAMED,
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
      NONE_NAMED,
    ]);
  });

  test("an inspection that does not report it, as a release before it", () => {
    expect(foremanLines(foreman({ targets: [], tick: null }))).toEqual([
      "Foreman: builder-1 · service active · reads 0/0 workers",
      "  Tick: unknown (its inspection does not report the tick)",
      NONE_NAMED,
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
      NONE_NAMED,
    ]);
  });
});

describe("a public foreman's endpoint under its lines (status §Foreman)", () => {
  const DOMAIN = "foreman.clientco.example";
  const TARGET = "example-foreman-1234567890.us-east-1.elb.amazonaws.com";
  const HEAD = "Foreman: builder-1 · service active · reads 0/0 workers";

  test("created: the CNAME target, then the CNAME to point, never claimed done", () => {
    const endpoint = { domainName: DOMAIN, state: "created", target: TARGET } as const;
    expect(foremanLines(foreman({ endpoint }))).toEqual([
      HEAD,
      NO_TICK_LINE,
      NONE_NAMED,
      `  Public: ${DOMAIN} · CNAME target ${TARGET}`,
      `  Next: Point a CNAME record for ${DOMAIN} at ${TARGET}, unless one already does: fffactory never reads or changes DNS.`,
    ]);
  });

  test("not created yet: apply creates it", () => {
    const endpoint = { domainName: DOMAIN, state: "not_created" } as const;
    expect(foremanLines(foreman({ endpoint })).slice(3)).toEqual([
      `  Public: ${DOMAIN} · no load balancer yet`,
      "  Next: Create it with `fffactory apply`, which shows the CNAME target.",
    ]);
  });

  test("unknown: why, and nothing to do it could name", () => {
    const reason = "Terraform's outputs could not be read: `terraform init` exited with status 1";
    const endpoint = { domainName: DOMAIN, state: "unknown", reason } as const;
    expect(foremanLines(foreman({ endpoint })).slice(3)).toEqual([
      `  Public: ${DOMAIN} · CNAME target unknown (${reason})`,
    ]);
  });

  test("shown though the foreman was not inspected", () => {
    const endpoint = { domainName: DOMAIN, state: "created", target: TARGET } as const;
    const unread = foreman({
      state: "unknown",
      service: "unknown",
      reason: "its host is stopped",
      targets: null,
      tick: null,
      endpoint,
    });
    expect(foremanLines(unread)).toEqual([
      "Foreman: builder-1 · unknown (its host is stopped)",
      NONE_NAMED,
      `  Public: ${DOMAIN} · CNAME target ${TARGET}`,
      `  Next: Point a CNAME record for ${DOMAIN} at ${TARGET}, unless one already does: fffactory never reads or changes DNS.`,
    ]);
  });
});
