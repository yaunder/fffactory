import { describe, expect, test } from "bun:test";
import {
  type DispatchInspection,
  dispatchAdoptionExitCode,
  dispatchInspectionExitCode,
  dispatchInspectionJson,
  dispatchProjection,
  dispatchProjectionJson,
  notRequestedDispatchProjection,
  parseDispatchAdoption,
  parseDispatchInspection,
  parseDispatchProjection,
} from "../../src/domain/dispatch-projection";

const HOSTNAME = "fff-abcd1234-builder-1";
const SETTINGS = {
  enabled: true,
  cron: "*/15 * * * *",
  timezone: "America/Chicago",
  provider: "codex",
  model: "configured-model",
  mode: "default",
  cwd: "/home/factory",
} as const;
const LANES = { epic: 2, issue: 0 } as const;

describe("the versioned dispatch host protocol", () => {
  test("round-trips the complete authoritative schedule as canonical JSON", () => {
    const projection = dispatchProjection(HOSTNAME, SETTINGS, LANES, true, []);
    expect(parseDispatchProjection(dispatchProjectionJson(projection))).toEqual({
      ok: true,
      projection,
    });
    expect(projection.schedule).toEqual({
      cron: "*/15 * * * *",
      timezone: "America/Chicago",
      provider: "codex",
      model: "configured-model",
      mode: "default",
      cwd: "/home/factory",
    });
  });

  test("represents disabled dispatch only as an unblocked absent schedule", () => {
    const projection = dispatchProjection(HOSTNAME, undefined, LANES, false, []);
    expect(projection).toMatchObject({
      requested: false,
      active: false,
      blockers: [],
      schedule: null,
      lanes: null,
    });
    expect(parseDispatchProjection(dispatchProjectionJson(projection)).ok).toBe(true);
  });

  test("stops dispatch on one host with the not-requested projection the parser accepts", () => {
    const projection = notRequestedDispatchProjection(HOSTNAME);
    expect(projection).toEqual({
      protocol_version: 1,
      hostname: HOSTNAME,
      requested: false,
      active: false,
      blockers: [],
      schedule: null,
      lanes: null,
    });
    expect(parseDispatchProjection(dispatchProjectionJson(projection))).toEqual({
      ok: true,
      projection,
    });
    // The very document apply sends a host factory.json requests no dispatch on, so a host
    // already reconciled that way finds it unchanged.
    expect(dispatchProjectionJson(projection)).toBe(
      dispatchProjectionJson(dispatchProjection(HOSTNAME, undefined, LANES, false, [])),
    );
  });

  test("refuses incomplete, contradictory, and noncanonical desired state", () => {
    expect(() =>
      dispatchProjection(HOSTNAME, { enabled: true, cron: "* * * * *" }, LANES, false, [
        "worker_release",
      ]),
    ).toThrow("incomplete");
    expect(() => dispatchProjection(HOSTNAME, SETTINGS, LANES, true, ["worker_release"])).toThrow(
      "unblocked",
    );

    const pending = dispatchProjection(HOSTNAME, SETTINGS, LANES, false, ["worker_release"]);
    const contradictory = { ...pending, blockers: [] };
    expect(parseDispatchProjection(dispatchProjectionJson(contradictory))).toEqual({
      ok: false,
      reason: "inactive requested dispatch has no blocker",
    });
    expect(parseDispatchProjection(JSON.stringify(pending))).toEqual({
      ok: false,
      reason: "the dispatch projection is not canonical",
    });
  });

  test("reads only coherent observations and adoption results", () => {
    const active = {
      protocol_version: 1 as const,
      state: "active" as const,
      blockers: [] as const,
      changed: false,
    };
    expect(parseDispatchInspection(JSON.stringify(active))).toEqual(active);
    expect(
      parseDispatchInspection(
        JSON.stringify({ protocol_version: 1, state: "pending", blockers: [], changed: false }),
      ),
    ).toBeUndefined();
    expect(
      parseDispatchAdoption('{"protocol_version":1,"state":"passed","failed_repositories":[]}'),
    ).toEqual({ protocol_version: 1, state: "passed", failed_repositories: [] });
    expect(
      parseDispatchAdoption(
        '{"protocol_version":1,"state":"failed","failed_repositories":["product","tools"]}',
      ),
    ).toEqual({ protocol_version: 1, state: "failed", failed_repositories: ["product", "tools"] });
    expect(parseDispatchAdoption('{"protocol_version":2,"state":"passed"}')).toBeUndefined();
  });

  test("reads an adoption result without names, as a release before them printed it, naming none", () => {
    expect(parseDispatchAdoption('{"protocol_version":1,"state":"passed"}')).toEqual({
      protocol_version: 1,
      state: "passed",
      failed_repositories: [],
    });
    expect(parseDispatchAdoption('{"protocol_version":1,"state":"failed"}')).toEqual({
      protocol_version: 1,
      state: "failed",
      failed_repositories: [],
    });
  });

  test.each([
    ["a passed one naming a repository", { state: "passed", failed_repositories: ["product"] }],
    ["names that are no list", { state: "failed", failed_repositories: "product" }],
    ["a name that is no repository key", { state: "failed", failed_repositories: ["a b"] }],
    ["a name that is no text", { state: "failed", failed_repositories: [1] }],
    ["a name twice", { state: "failed", failed_repositories: ["product", "product"] }],
  ])("refuses an adoption result with %s", (_name, fields) => {
    expect(
      parseDispatchAdoption(JSON.stringify({ protocol_version: 1, ...fields })),
    ).toBeUndefined();
  });

  test("binds each observed state to its host-command exit status", () => {
    expect(
      dispatchAdoptionExitCode({ protocol_version: 1, state: "passed", failed_repositories: [] }),
    ).toBe(0);
    expect(
      dispatchAdoptionExitCode({
        protocol_version: 1,
        state: "failed",
        failed_repositories: ["product"],
      }),
    ).toBe(2);
    expect(dispatchInspectionExitCode({ protocol_version: 1, state: "none" })).toBe(2);
    expect(
      dispatchInspectionExitCode({
        protocol_version: 1,
        state: "failed",
        blockers: [],
        reason: "drift",
      }),
    ).toBe(1);
  });

  test("reads a failed one only with fffactory's words for its reason: printable, one line, bounded", () => {
    const failed = (reason: unknown) =>
      parseDispatchInspection(
        JSON.stringify({ protocol_version: 1, state: "failed", blockers: [], reason }),
      );
    const bounded = "x".repeat(400);
    expect(failed(bounded)).toEqual({
      protocol_version: 1,
      state: "failed",
      blockers: [],
      reason: bounded,
    });
    for (const reason of [
      "",
      " ",
      "x".repeat(401),
      "the timer\nrun this instead",
      "the timer \u001b[31mred\u001b[0m",
      "the timer\tis off",
      "the timer is café",
      7,
    ])
      expect(failed(reason)).toBeUndefined();
  });
});

describe("the projection's lanes (host protocol §The dispatch projection, dispatch §Activation)", () => {
  const active = dispatchProjection(HOSTNAME, SETTINGS, LANES, true, []);
  const text = (document: Record<string, unknown>) => `${JSON.stringify(document, null, 2)}\n`;

  test("a requested projection carries the host's lanes, after its schedule, epic then issue", () => {
    expect(active.lanes).toEqual({ epic: 2, issue: 0 });
    const json = dispatchProjectionJson(
      dispatchProjection(HOSTNAME, SETTINGS, { issue: 0, epic: 2 }, true, []),
    );
    expect(Object.keys(JSON.parse(json))).toEqual([
      "protocol_version",
      "hostname",
      "requested",
      "active",
      "blockers",
      "schedule",
      "lanes",
    ]);
    expect(Object.keys(JSON.parse(json).lanes)).toEqual(["epic", "issue"]);
    expect(parseDispatchProjection(json)).toEqual({ ok: true, projection: active });
  });

  test("a projection not requested carries none, whatever lanes the host has", () => {
    expect(dispatchProjection(HOSTNAME, undefined, LANES, false, []).lanes).toBeNull();
    expect(
      dispatchProjection(HOSTNAME, { ...SETTINGS, enabled: false }, LANES, false, []).lanes,
    ).toBeNull();
    expect(dispatchProjection(HOSTNAME, undefined, undefined, false, []).lanes).toBeNull();
  });

  test("requested dispatch without lanes is refused: completeness requires them, never a default", () => {
    expect(() => dispatchProjection(HOSTNAME, SETTINGS, undefined, true, [])).toThrow(
      "requested dispatch has no lanes",
    );
  });

  test("the parser refuses a requested projection without lanes, as an earlier release persisted it", () => {
    const { lanes: _lanes, ...earlier } = active;
    expect(parseDispatchProjection(text(earlier))).toEqual({
      ok: false,
      reason: "the dispatch projection has invalid settings",
    });
    const { lanes: _none, ...stopped } = notRequestedDispatchProjection(HOSTNAME);
    expect(parseDispatchProjection(text(stopped))).toEqual({
      ok: false,
      reason: "the dispatch projection has invalid settings",
    });
  });

  test("the parser refuses lanes that disagree with the request", () => {
    expect(parseDispatchProjection(text({ ...active, lanes: null }))).toEqual({
      ok: false,
      reason: "requested dispatch and its lanes disagree",
    });
    expect(
      parseDispatchProjection(text({ ...notRequestedDispatchProjection(HOSTNAME), lanes: LANES })),
    ).toEqual({ ok: false, reason: "requested dispatch and its lanes disagree" });
  });

  test.each([
    ["epic above 16", { epic: 17, issue: 1 }],
    ["issue below 0", { epic: 1, issue: -1 }],
    ["a fraction", { epic: 1.5, issue: 1 }],
    ["a string", { epic: "1", issue: 1 }],
    ["a missing lane", { epic: 1 }],
    ["another lane", { epic: 1, issue: 1, review: 1 }],
    ["an array", [1, 1]],
  ])("the parser refuses lanes with %s", (_name, lanes) => {
    expect(parseDispatchProjection(text({ ...active, lanes }))).toEqual({
      ok: false,
      reason: "the dispatch projection has invalid settings",
    });
  });

  test("the bounds are factory.json's: 0 and 16 are accepted", () => {
    for (const lanes of [
      { epic: 0, issue: 16 },
      { epic: 16, issue: 0 },
    ]) {
      const projection = dispatchProjection(HOSTNAME, SETTINGS, lanes, true, []);
      expect(parseDispatchProjection(dispatchProjectionJson(projection))).toEqual({
        ok: true,
        projection,
      });
    }
  });
});

describe("the inspection's repository registration (host protocol, dispatch §Repository registration)", () => {
  const registration = {
    backend: "paseo",
    changed: true,
    checkouts: [
      { path: "/workspace/repos/alpha", state: "registered" },
      {
        path: "/workspace/repos/beta",
        state: "failed",
        reason: "listing Paseo's projects timed out",
      },
    ],
  } as const;

  test("is the last key, the registration's own document, on every reconciled or failed state", () => {
    const inspections: DispatchInspection[] = [
      { protocol_version: 1, state: "active", blockers: [], changed: false },
      { protocol_version: 1, state: "pending", blockers: ["worker_release"], changed: true },
      { protocol_version: 1, state: "not_requested", blockers: [], changed: true },
      { protocol_version: 1, state: "failed", blockers: [], reason: "drift" },
    ];
    for (const inspection of inspections) {
      // Built out of order: the serializer, not the object, fixes the order.
      const built = {
        repository_registration: {
          checkouts: registration.checkouts,
          changed: true,
          backend: "paseo",
        },
        ...inspection,
      } as DispatchInspection;
      const text = dispatchInspectionJson(built);
      expect(Object.keys(JSON.parse(text))).toEqual([
        ...Object.keys(inspection),
        "repository_registration",
      ]);
      expect(text).toBe(
        JSON.stringify({ ...inspection, repository_registration: registration }, null, 2),
      );
      expect(parseDispatchInspection(text)).toEqual({
        ...inspection,
        repository_registration: registration,
      } as DispatchInspection);
    }
  });

  test("absent, as an older worker's, the inspection parses with none", () => {
    const older = { protocol_version: 1, state: "active", blockers: [], changed: true };
    const parsed = parseDispatchInspection(JSON.stringify(older));
    expect(parsed).toEqual(older as DispatchInspection);
    expect(parsed !== undefined && "repository_registration" in parsed).toBe(false);
  });

  test("malformed, it is dropped and never invalidates the inspection", () => {
    const inspection = { protocol_version: 1, state: "active", blockers: [], changed: true };
    const parsed = parseDispatchInspection(
      JSON.stringify({ ...inspection, repository_registration: { backend: "herdr" } }),
    );
    expect(parsed).toEqual(inspection as DispatchInspection);
    expect(parsed !== undefined && "repository_registration" in parsed).toBe(false);
  });
});
