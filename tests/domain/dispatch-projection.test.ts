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
import { HOST_PROTOCOL_VERSION } from "../../src/domain/host-protocol";

const HOSTNAME = "fff-abcd1234-builder-1";

describe("the versioned dispatch host protocol", () => {
  test("round-trips a requested, active projection as canonical JSON, its state alone", () => {
    const projection = dispatchProjection(HOSTNAME, true, true, []);
    expect(projection).toEqual({
      protocol_version: HOST_PROTOCOL_VERSION,
      hostname: HOSTNAME,
      requested: true,
      active: true,
      blockers: [],
    });
    expect(parseDispatchProjection(dispatchProjectionJson(projection))).toEqual({
      ok: true,
      projection,
    });
  });

  test("represents disabled dispatch only as unrequested and unblocked", () => {
    const projection = dispatchProjection(HOSTNAME, false, false, []);
    expect(projection).toMatchObject({ requested: false, active: false, blockers: [] });
    expect(parseDispatchProjection(dispatchProjectionJson(projection)).ok).toBe(true);
  });

  test("stops dispatch on one host with the not-requested projection the parser accepts", () => {
    const projection = notRequestedDispatchProjection(HOSTNAME);
    expect(projection).toEqual({
      protocol_version: HOST_PROTOCOL_VERSION,
      hostname: HOSTNAME,
      requested: false,
      active: false,
      blockers: [],
    });
    expect(parseDispatchProjection(dispatchProjectionJson(projection))).toEqual({
      ok: true,
      projection,
    });
    // The very document apply sends a host factory.json requests no dispatch on, so a host
    // already reconciled that way finds it unchanged.
    expect(dispatchProjectionJson(projection)).toBe(
      dispatchProjectionJson(dispatchProjection(HOSTNAME, false, false, [])),
    );
  });

  test("refuses contradictory and noncanonical desired state", () => {
    expect(() => dispatchProjection(HOSTNAME, true, true, ["worker_release"])).toThrow("unblocked");
    expect(() => dispatchProjection(HOSTNAME, false, true, [])).toThrow("unblocked");

    const pending = dispatchProjection(HOSTNAME, true, false, ["worker_release"]);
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
      protocol_version: 2 as const,
      state: "active" as const,
      blockers: [] as const,
      changed: false,
    };
    expect(parseDispatchInspection(JSON.stringify(active))).toEqual(active);
    expect(
      parseDispatchInspection(
        JSON.stringify({ protocol_version: 2, state: "pending", blockers: [], changed: false }),
      ),
    ).toBeUndefined();
    expect(
      parseDispatchAdoption('{"protocol_version":2,"state":"passed","failed_repositories":[]}'),
    ).toEqual({ protocol_version: 2, state: "passed", failed_repositories: [] });
    expect(
      parseDispatchAdoption(
        '{"protocol_version":2,"state":"failed","failed_repositories":["product","tools"]}',
      ),
    ).toEqual({ protocol_version: 2, state: "failed", failed_repositories: ["product", "tools"] });
    expect(parseDispatchAdoption('{"protocol_version":3,"state":"passed"}')).toBeUndefined();
  });

  test("reads an adoption result without names, as a release before them printed it, naming none", () => {
    expect(parseDispatchAdoption('{"protocol_version":2,"state":"passed"}')).toEqual({
      protocol_version: 2,
      state: "passed",
      failed_repositories: [],
    });
    expect(parseDispatchAdoption('{"protocol_version":2,"state":"failed"}')).toEqual({
      protocol_version: 2,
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
      parseDispatchAdoption(JSON.stringify({ protocol_version: 2, ...fields })),
    ).toBeUndefined();
  });

  test("binds each observed state to its host-command exit status", () => {
    expect(
      dispatchAdoptionExitCode({ protocol_version: 2, state: "passed", failed_repositories: [] }),
    ).toBe(0);
    expect(
      dispatchAdoptionExitCode({
        protocol_version: 2,
        state: "failed",
        failed_repositories: ["product"],
      }),
    ).toBe(2);
    expect(dispatchInspectionExitCode({ protocol_version: 2, state: "none" })).toBe(2);
    expect(
      dispatchInspectionExitCode({
        protocol_version: 2,
        state: "failed",
        blockers: [],
        reason: "drift",
      }),
    ).toBe(1);
  });

  test("reads a failed one only with fffactory's words for its reason: printable, one line, bounded", () => {
    const failed = (reason: unknown) =>
      parseDispatchInspection(
        JSON.stringify({ protocol_version: 2, state: "failed", blockers: [], reason }),
      );
    const bounded = "x".repeat(400);
    expect(failed(bounded)).toEqual({
      protocol_version: 2,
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

describe("what the projection no longer carries (host protocol §The dispatch projection document)", () => {
  const text = (document: Record<string, unknown>) => `${JSON.stringify(document, null, 2)}\n`;
  const SCHEDULE = {
    cron: "*/15 * * * *",
    timezone: "UTC",
    provider: "codex",
    model: "configured-model",
    mode: "default",
    cwd: "/home/factory",
  };

  test.each([
    ["a requested", dispatchProjection(HOSTNAME, true, true, []), SCHEDULE, { epic: 1, issue: 1 }],
    ["a not-requested", notRequestedDispatchProjection(HOSTNAME), null, null],
  ])(
    "the parser refuses %s projection carrying protocol version 1's schedule or lanes",
    (_name, projection, schedule, lanes) => {
      for (const extra of [{ schedule }, { lanes }, { schedule, lanes }])
        expect(parseDispatchProjection(text({ ...projection, ...extra }))).toEqual({
          ok: false,
          reason: "the dispatch projection is not canonical",
        });
    },
  );

  test("the parser refuses protocol version 1's projection, schedule and lanes and all", () => {
    const earlier = {
      ...dispatchProjection(HOSTNAME, true, true, []),
      protocol_version: 1,
      schedule: SCHEDULE,
      lanes: { epic: 1, issue: 1 },
    };
    expect(parseDispatchProjection(text(earlier))).toEqual({
      ok: false,
      reason: "the dispatch projection uses another protocol version",
    });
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
      { protocol_version: 2, state: "active", blockers: [], changed: false },
      { protocol_version: 2, state: "pending", blockers: ["worker_release"], changed: true },
      { protocol_version: 2, state: "not_requested", blockers: [], changed: true },
      { protocol_version: 2, state: "failed", blockers: [], reason: "drift" },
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

  test("absent, a document without the field, the inspection parses with none", () => {
    const older = { protocol_version: 2, state: "active", blockers: [], changed: true };
    const parsed = parseDispatchInspection(JSON.stringify(older));
    expect(parsed).toEqual(older as DispatchInspection);
    expect(parsed !== undefined && "repository_registration" in parsed).toBe(false);
  });

  test("malformed, it is dropped and never invalidates the inspection", () => {
    const inspection = { protocol_version: 2, state: "active", blockers: [], changed: true };
    const parsed = parseDispatchInspection(
      JSON.stringify({ ...inspection, repository_registration: { backend: "herdr" } }),
    );
    expect(parsed).toEqual(inspection as DispatchInspection);
    expect(parsed !== undefined && "repository_registration" in parsed).toBe(false);
  });
});
