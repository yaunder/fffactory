/**
 * Runs on the execution backend (`docs/specs/execution-backend.md` §The run contract): the
 * launch identity's equality the duplicate check uses, its lane, and a worker's runs read as its
 * agents.
 */
import { describe, expect, test } from "bun:test";
import {
  inLane,
  type LaunchedWork,
  type LaunchIdentity,
  laneOf,
  launchedFor,
  PENDING_KINDS,
  type Run,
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
  test("each run is an agent: its ID, state and whether dispatch launched it, nothing else, no lane or wait", () => {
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
            waiting: [{ kind: "tool", name: "Bash", detail: "make test" }],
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

describe("what a waiting run waits on (execution backend §Reading a remote target)", () => {
  test("a pending request is a tool it asks to use or a question it asks, and nothing else", () => {
    expect(PENDING_KINDS).toEqual(["tool", "question"]);
  });
});
