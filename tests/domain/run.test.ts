/**
 * Runs on the execution backend (`docs/specs/execution-backend.md` §The run contract): the
 * launch identity's equality the duplicate check uses, its lane, a worker's runs read as its
 * agents, where a run works, and a pending request's ID.
 */
import { describe, expect, test } from "bun:test";
import {
  inLane,
  type LaunchedWork,
  type LaunchIdentity,
  laneOf,
  launchedFor,
  isRequestId,
  PENDING_KINDS,
  type Run,
  runWorkspace,
  sameWork,
  WORK_KINDS,
  workerAgents,
} from "../../src/domain/run";

const PRODUCT_101: LaunchedWork = { kind: "epic", repository: "product", workItem: 101 };

describe("the launch identity (execution backend §The run contract)", () => {
  test("two launches are for the same work when their kind, repository and work item are, whatever the attempt", () => {
    const first = { ...PRODUCT_101, attempt: "20261109T070503Z" };
    const retry = { ...PRODUCT_101, attempt: "20261110T000000Z" };
    expect(sameWork(first, retry)).toBe(true);
    expect(sameWork(first, PRODUCT_101)).toBe(true);
    expect(sameWork(first, { ...PRODUCT_101, workItem: 102 })).toBe(false);
    expect(sameWork(first, { ...PRODUCT_101, repository: "other" })).toBe(false);
    expect(sameWork(first, { ...PRODUCT_101, kind: "issue" })).toBe(false);
  });

  test("work is an epic or an issue, and a launch's lane is its kind's own", () => {
    expect(WORK_KINDS).toEqual(["epic", "issue"]);
    expect(laneOf(PRODUCT_101)).toBe("epic");
    const issue: LaunchIdentity = { ...PRODUCT_101, kind: "issue", attempt: "20261109T070503Z" };
    expect(laneOf(issue)).toBe("issue");
  });

  test("the runs launched for some work are the dispatched ones the backend reports for it, in any state", () => {
    const runs: Run[] = [
      { id: "a", state: "finished", dispatched: true, work: PRODUCT_101 },
      { id: "b", state: "stopped", dispatched: true, work: { ...PRODUCT_101, workItem: 102 } },
      { id: "c", state: "working", dispatched: true },
      { id: "d", state: "working", dispatched: false },
      { id: "e", state: "failed", dispatched: true, work: PRODUCT_101 },
    ];
    expect(launchedFor(runs, PRODUCT_101).map(({ id }) => id)).toEqual(["a", "e"]);
    expect(launchedFor(runs, { ...PRODUCT_101, repository: "other" })).toEqual([]);
    expect(launchedFor(runs, { ...PRODUCT_101, kind: "issue" })).toEqual([]);
  });

  test("a run dispatch did not launch is never one launched for any work", () => {
    const run: Run = { id: "a", state: "working", dispatched: false, work: PRODUCT_101 };
    expect(launchedFor([run], PRODUCT_101)).toEqual([]);
  });
});

describe("a lane's runs (dispatch §Capacity)", () => {
  test("are the dispatched runs the backend reports in it, in any state", () => {
    const runs: Run[] = [
      { id: "a", state: "working", dispatched: true, lane: "epic" },
      { id: "b", state: "finished", dispatched: true, lane: "issue" },
      { id: "c", state: "stopped", dispatched: true, lane: "epic" },
      { id: "d", state: "working", dispatched: false, lane: "epic" },
    ];
    expect(inLane(runs, "epic").map(({ id }) => id)).toEqual(["a", "c"]);
    expect(inLane(runs, "issue").map(({ id }) => id)).toEqual(["b"]);
  });

  test("a run launched before lanes, with none reported, is in no lane", () => {
    const run: Run = { id: "a", state: "working", dispatched: true, work: PRODUCT_101 };
    expect(inLane([run], "epic")).toEqual([]);
    expect(inLane([run], "issue")).toEqual([]);
  });
});

describe("a worker's runs as its agents (control plane §Agent states)", () => {
  test("each run is an agent: its ID, state and whether dispatch launched it, nothing else, no lane, workspace or wait", () => {
    expect(
      workerAgents({
        kind: "listed",
        runs: [
          {
            id: "a",
            state: "needs_input",
            dispatched: true,
            work: PRODUCT_101,
            lane: "epic",
            workspace: { branch: "epic/101", base: "origin/main", project: "/workspace/repos/p" },
            waiting: [{ id: "permission-1", kind: "tool", name: "Bash", detail: "make test" }],
          },
          { id: "b", state: "working", dispatched: false },
        ],
      }),
    ).toEqual({
      kind: "listed",
      agents: [
        { id: "a", state: "needs_input", dispatched: true },
        { id: "b", state: "working", dispatched: false },
      ],
    });
  });

  test("runs that could not be read are unknown agents, for the same reason", () => {
    const unknown = { kind: "unknown", reason: "Paseo activity could not be read" } as const;
    expect(workerAgents(unknown)).toEqual(unknown);
  });
});

describe("what a waiting run waits on (execution backend §A remote target)", () => {
  test("a pending request is a tool it asks to use or a question it asks, and nothing else", () => {
    expect(PENDING_KINDS).toEqual(["tool", "question"]);
  });
});

describe("where a run works (execution backend §Reading)", () => {
  test("a reported branch is its workspace, with the base and project reported", () => {
    expect(
      runWorkspace({ branch: "epic/270", base: "origin/main", project: "/workspace/repos/p" }),
    ).toEqual({ branch: "epic/270", base: "origin/main", project: "/workspace/repos/p" });
    expect(runWorkspace({ branch: "epic/270" })).toEqual({ branch: "epic/270" });
    expect(runWorkspace({ branch: "epic/270", base: null, project: null })).toEqual({
      branch: "epic/270",
    });
  });

  test.each([
    [{}],
    [{ branch: null, base: "origin/main", project: "/workspace/repos/p" }],
    [{ branch: "" }],
    [{ branch: "has space" }],
    [{ branch: "ünïcode" }],
    [{ branch: `b${"x".repeat(200)}` }],
  ])("no printable branch is no workspace, never a guess: %j", (reported) => {
    expect(runWorkspace(reported)).toBeUndefined();
  });

  test("a base or project that is not printable is left out, the branch kept", () => {
    expect(runWorkspace({ branch: "epic/1", base: "has space", project: "relative/p" })).toEqual({
      branch: "epic/1",
    });
    expect(runWorkspace({ branch: "epic/1", base: "", project: "/p\nq" })).toEqual({
      branch: "epic/1",
    });
    expect(runWorkspace({ branch: "epic/1", base: "main", project: "/p q" })).toEqual({
      branch: "epic/1",
      base: "main",
      project: "/p q",
    });
  });
});

describe("a pending request's ID (execution backend §Reading)", () => {
  test("is a printable token without blanks, at most 256 characters", () => {
    expect(isRequestId("permission-12f606a2")).toBe(true);
    expect(isRequestId("call_01:ab/cd")).toBe(true);
    expect(isRequestId("x".repeat(256))).toBe(true);
    for (const id of ["", "has space", "tab\t", "x".repeat(257), "ünïcode", "line\nbreak"])
      expect(isRequestId(id)).toBe(false);
  });
});
