import { describe, expect, test } from "bun:test";
import {
  type AdoptionState,
  describeDispatch,
  DISPATCH_GATES,
  type DispatchGate,
  type DispatchGateInputs,
  dispatchNextActions,
  dispatchReadiness,
  dispatchState,
  evaluateDispatchGates,
  githubCredential,
  type PaseoHealth,
} from "../../src/domain/dispatch-readiness";
import {
  describeNextAction,
  enrollmentNextAction,
  type Verification,
} from "../../src/domain/readiness";
import { HOST_PROTOCOL_VERSION } from "../../src/domain/protocol-fields";

const HOSTNAME = "fff-abcd1234-builder-1";

/** Inputs where every dispatch gate passes. */
const PASSING: DispatchGateInputs = {
  releaseHealthy: true,
  githubCredential: "enrolled",
  githubDelivered: false,
  repositorySync: "ready",
  ffflowAdoption: { kind: "passed" },
  paseoHealth: "healthy",
};

/** The single input that makes `gate` fail, leaving the others passing. */
const FAILS: Readonly<Record<DispatchGate, Partial<DispatchGateInputs>>> = {
  worker_release: { releaseHealthy: false },
  github_credential: { githubCredential: "pending" },
  repository_sync: { repositorySync: "pending" },
  ffflow_adoption: { ffflowAdoption: { kind: "failed", repositories: ["product"] } },
  paseo_health: { paseoHealth: "unhealthy" as PaseoHealth },
};

function verification(enrollment: Verification["enrollment"]): Verification {
  return {
    protocol_version: HOST_PROTOCOL_VERSION,
    hostname: HOSTNAME,
    verified_at: "2026-01-01T00:00:00.000Z",
    checks: [],
    enrollment,
  };
}

describe("dispatch readiness gates (dispatch §Gate matrix)", () => {
  test("every gate passing makes requested dispatch active", () => {
    const state = dispatchState(true, PASSING, HOSTNAME);
    expect(state.kind).toBe("active");
    expect(dispatchReadiness(state)).toBe("active");
  });

  test.each([...DISPATCH_GATES])("gate %s independently keeps dispatch inactive", (gate) => {
    const state = dispatchState(true, { ...PASSING, ...FAILS[gate] }, HOSTNAME);
    expect(state.kind).toBe("pending");
    expect(dispatchReadiness(state)).toBe("pending");
    if (state.kind !== "pending") throw new Error("expected pending");
    expect(state.blocking.map((result) => result.gate)).toEqual([gate]);
    const blocked = state.blocking[0];
    expect(blocked?.passed).toBe(false);
    expect(blocked?.nextAction).not.toBeNull();
  });

  test("dispatch not requested in factory.json is never evaluated", () => {
    const state = dispatchState(false, { ...PASSING, releaseHealthy: false }, HOSTNAME);
    expect(state.kind).toBe("not_requested");
    expect(dispatchReadiness(state)).toBe("not_requested");
    expect(dispatchNextActions(state)).toEqual([]);
  });

  test("a missing GitHub credential keeps dispatch inactive and surfaces the enrollment next action", () => {
    const state = dispatchState(true, { ...PASSING, githubCredential: "pending" }, HOSTNAME);
    expect(state.kind).toBe("pending");
    expect(dispatchNextActions(state)).toEqual([
      `GitHub is not authenticated for the runtime account on ${HOSTNAME}: ` +
        describeNextAction(enrollmentNextAction("github", HOSTNAME, false)),
    ]);
  });

  test("a delivered GitHub token not accepted names storing a valid one, never a login", () => {
    for (const githubCredential of ["pending", "unknown"] as const) {
      const state = dispatchState(
        true,
        { ...PASSING, githubCredential, githubDelivered: true },
        HOSTNAME,
      );
      if (state.kind !== "pending") throw new Error("expected pending");
      expect(state.blocking.map(({ gate, nextAction }) => [gate, nextAction])).toEqual([
        [
          "github_credential",
          `Replace the GitHub token, which ${HOSTNAME} did not accept: run ` +
            "`fffactory secret set github-token`, then `fffactory apply`",
        ],
      ]);
    }
  });

  test("an unknown GitHub credential also blocks dispatch", () => {
    const state = dispatchState(true, { ...PASSING, githubCredential: "unknown" }, HOSTNAME);
    expect(state.kind).toBe("pending");
    if (state.kind !== "pending") throw new Error("expected pending");
    expect(state.blocking.map((result) => result.gate)).toEqual(["github_credential"]);
  });

  test("multiple failing gates all block, in gate order", () => {
    const state = dispatchState(
      true,
      { ...PASSING, releaseHealthy: false, paseoHealth: "unknown" },
      HOSTNAME,
    );
    if (state.kind !== "pending") throw new Error("expected pending");
    expect(state.blocking.map((result) => result.gate)).toEqual(["worker_release", "paseo_health"]);
  });

  test("evaluateDispatchGates reports every gate, in order", () => {
    const results = evaluateDispatchGates(PASSING, HOSTNAME);
    expect(results.map((result) => result.gate)).toEqual([...DISPATCH_GATES]);
    expect(results.every((result) => result.passed)).toBe(true);
    expect(results.every((result) => result.nextAction === null)).toBe(true);
  });

  test.each([
    [
      "one repository",
      { kind: "failed", repositories: ["product"] },
      "Repository product does not pass FFFlow adoption",
      "Adopt FFFlow (`.ffflow/config.yaml`) on product, then rerun `fffactory apply`",
    ],
    [
      "two repositories",
      { kind: "failed", repositories: ["product", "tools"] },
      "Repositories product and tools do not pass FFFlow adoption",
      "Adopt FFFlow (`.ffflow/config.yaml`) on product and tools, then rerun `fffactory apply`",
    ],
    [
      "three repositories",
      { kind: "failed", repositories: ["product", "tools", "site"] },
      "Repositories product, tools and site do not pass FFFlow adoption",
      "Adopt FFFlow (`.ffflow/config.yaml`) on product, tools and site, then rerun `fffactory apply`",
    ],
    [
      "none named, as a release before the names answers",
      { kind: "failed", repositories: [] },
      "A placed repository does not pass FFFlow adoption",
      "Adopt FFFlow (`.ffflow/config.yaml`) on the placed repositories and rerun `fffactory apply`",
    ],
  ] as const)(
    "a failed adoption with %s names the repositories, never the host that checked them",
    (_name, ffflowAdoption: AdoptionState, summary, nextAction) => {
      const state = dispatchState(true, { ...PASSING, ffflowAdoption }, HOSTNAME);
      if (state.kind !== "pending") throw new Error("expected pending");
      expect(state.blocking).toEqual([
        { gate: "ffflow_adoption", passed: false, summary, nextAction },
      ]);
      expect(summary).not.toContain(HOSTNAME);
    },
  );

  test("an adoption that could not be checked names the host that checks it", () => {
    const state = dispatchState(
      true,
      { ...PASSING, ffflowAdoption: { kind: "unknown" } },
      HOSTNAME,
    );
    if (state.kind !== "pending") throw new Error("expected pending");
    expect(state.blocking.map(({ gate, summary }) => [gate, summary])).toEqual([
      ["ffflow_adoption", `FFFlow adoption could not be checked on ${HOSTNAME}`],
    ]);
  });

  test("describeDispatch names the state", () => {
    expect(describeDispatch(dispatchState(false, PASSING, HOSTNAME))).toContain("not requested");
    expect(describeDispatch(dispatchState(true, PASSING, HOSTNAME))).toContain("active");
    expect(
      describeDispatch(dispatchState(true, { ...PASSING, repositorySync: "pending" }, HOSTNAME)),
    ).toContain("pending");
  });
});

describe("githubCredential (dispatch §Required credentials)", () => {
  test("reads the GitHub enrollment state the worker verified", () => {
    expect(githubCredential(verification([{ id: "github", state: "enrolled" }]))).toBe("enrolled");
    expect(githubCredential(verification([{ id: "github", state: "pending" }]))).toBe("pending");
  });

  test("is unknown without a verification or a GitHub entry", () => {
    expect(githubCredential(null)).toBe("unknown");
    expect(githubCredential(verification([{ id: "openai", state: "enrolled" }]))).toBe("unknown");
  });
});
