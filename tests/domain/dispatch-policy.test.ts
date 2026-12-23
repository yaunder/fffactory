/**
 * Dispatch policy (`docs/specs/dispatch.md` §The dispatcher, §Capacity): the pure rules the
 * worker's dispatcher applies to what it observed. One case per rule the Python dispatcher's
 * tests held.
 */
import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { AGENT_STATES, parseActivityDocument } from "../../src/domain/control-plane";
import {
  branchExistsSkip,
  busyDispatched,
  capacityReached,
  dispatchBranch,
  dispatchRepositories,
  dispatchStamp,
  dispatchSummaryJson,
  epicBranch,
  externalDependencies,
  githubSlug,
  invocationFor,
  isClosed,
  isOpen,
  isPickupMarker,
  issueBranch,
  openPullRequestList,
  openPullRequestSkip,
  type Pickup,
  type PullRequest,
  pickupComment,
  pickupCommentFailed,
  pullRequestFor,
  readPullRequests,
  SKIPS,
  standaloneIssue,
  summaryWork,
  toolText,
  type TargetRunsRead,
  takeSlot,
  targetChoice,
  targetsDispatchSummary,
  tickTargets,
  workEpicInvocation,
  workIssueInvocation,
} from "../../src/domain/dispatch-policy";
import type { HostKey } from "../../src/domain/instance";
import type { LaunchedWork, Run } from "../../src/domain/run";

const key = (text: string) => text as HostKey;

describe("capacity by lane (dispatch §Capacity)", () => {
  test("a lane holds as many dispatched runs as its configured slots", () => {
    const lanes = { epic: 2, issue: 1 };
    expect([0, 1, 2, 3].map((running) => capacityReached("epic", running, lanes))).toEqual([
      false,
      false,
      true,
      true,
    ]);
    expect([0, 1, 2].map((running) => capacityReached("issue", running, lanes))).toEqual([
      false,
      true,
      true,
    ]);
  });

  test("a lane with 0 slots is always full, whatever the other lane holds", () => {
    expect(capacityReached("epic", 0, { epic: 0, issue: 16 })).toBe(true);
    expect(capacityReached("issue", 0, { epic: 16, issue: 0 })).toBe(true);
    expect(capacityReached("epic", 15, { epic: 16, issue: 0 })).toBe(false);
  });

  test("counts only the lane's dispatched runs working or needing input, by the busy rule", () => {
    const counted = AGENT_STATES.flatMap((state) =>
      [true, false].map((dispatched) => ({
        state,
        dispatched,
        busy: busyDispatched([{ id: "a", state, dispatched, lane: "epic" }], "epic"),
      })),
    );
    expect(counted.filter(({ busy }) => busy === 1)).toEqual([
      { state: "working", dispatched: true, busy: 1 },
      { state: "needs_input", dispatched: true, busy: 1 },
    ]);
    expect(counted.filter(({ busy }) => busy !== 0 && busy !== 1)).toEqual([]);
  });

  test("a run counts only in its own lane, and one without a lane in none", () => {
    const runs: Run[] = [
      { id: "a", state: "working", dispatched: true, lane: "issue" },
      { id: "b", state: "needs_input", dispatched: true },
    ];
    expect(busyDispatched(runs, "epic")).toBe(0);
    expect(busyDispatched(runs, "issue")).toBe(1);
  });

  test("the activity document host agents prints, its agents launched before lanes, holds no slot", async () => {
    const text = await readFile(
      join(import.meta.dir, "../host/fixtures/activity-agents.json"),
      "utf8",
    );
    const parsed = parseActivityDocument(text);
    if (!parsed.ok || parsed.document.kind !== "listed") throw new Error("fixture unreadable");
    expect(busyDispatched(parsed.document.agents, "epic")).toBe(0);
    const inEpic = parsed.document.agents.map((agent) => ({ ...agent, lane: "epic" as const }));
    expect(busyDispatched(inEpic, "epic")).toBe(1);
  });

  test("a launch takes the slot it found free", () => {
    const launched: Run[] = [{ id: "agent-1", state: "working", dispatched: true, lane: "epic" }];
    const lanes = { epic: 1, issue: 1 };
    expect(capacityReached("epic", busyDispatched(launched, "epic"), lanes)).toBe(true);
    expect(capacityReached("issue", busyDispatched(launched, "issue"), lanes)).toBe(false);
  });
});

describe("choosing a target (dispatch §Choosing a target)", () => {
  const epic: LaunchedWork = { kind: "epic", repository: "product", workItem: 101 };
  const issue: LaunchedWork = { kind: "issue", repository: "product", workItem: 7 };
  const busy = (lane: "epic" | "issue", count: number): Run[] =>
    Array.from({ length: count }, (_, index) => ({
      id: `${lane}-${index}`,
      state: "working" as const,
      dispatched: true,
      lane,
    }));
  const listed = (
    name: string,
    lanes: { epic: number; issue: number },
    runs: Run[] = [],
    /** The keys it places; `null` leaves them out, as a target placing nothing does. */
    repositories: string[] | null = ["product"],
  ): TargetRunsRead => ({
    target: { key: key(name), lanes, ...(repositories === null ? {} : { repositories }) },
    runs: { kind: "listed", runs },
  });
  const unknown = (name: string, repositories: string[] = ["product"]): TargetRunsRead => ({
    target: { key: key(name), lanes: { epic: 4, issue: 4 }, repositories },
    runs: { kind: "unknown", reason: "the target's Paseo daemon could not be reached" },
  });
  const choose = (reads: TargetRunsRead[], work: LaunchedWork = epic) =>
    targetChoice(tickTargets(reads), work);

  test("a candidate places the repository, was read, and has a free slot in the work's lane", () => {
    expect(
      choose([
        listed("a", { epic: 1, issue: 1 }),
        listed("b", { epic: 1, issue: 1 }, [], ["other"]),
        listed("c", { epic: 1, issue: 1 }, [], null),
        listed("d", { epic: 1, issue: 1 }, busy("epic", 1)),
        unknown("e", ["other"]),
        listed("f", { epic: 1, issue: 1 }, busy("issue", 1)),
      ]),
    ).toEqual({ kind: "candidates", targets: [key("a"), key("f")] });
  });

  test("each target's lanes are counted from its own runs by the busy rule", () => {
    const finished: Run[] = [
      { id: "x", state: "finished", dispatched: true, lane: "epic" },
      { id: "y", state: "working", dispatched: false, lane: "epic" },
      { id: "z", state: "needs_input", dispatched: true },
    ];
    expect(
      choose([
        listed("a", { epic: 1, issue: 1 }, busy("epic", 1)),
        listed("b", { epic: 1, issue: 1 }, finished),
      ]),
    ).toEqual({ kind: "candidates", targets: [key("b")] });
  });

  test("candidates are ordered by most free slots in the lane, ties in hosts[] order", () => {
    expect(
      choose([
        listed("a", { epic: 2, issue: 0 }, busy("epic", 1)),
        listed("b", { epic: 3, issue: 0 }),
        listed("c", { epic: 4, issue: 0 }, busy("epic", 3)),
        listed("d", { epic: 3, issue: 9 }, busy("epic", 0)),
      ]),
    ).toEqual({ kind: "candidates", targets: [key("b"), key("d"), key("a"), key("c")] });
    expect(
      choose([listed("a", { epic: 9, issue: 1 }), listed("b", { epic: 0, issue: 2 })], issue),
    ).toEqual({ kind: "candidates", targets: [key("b"), key("a")] });
  });

  test("each launch in the tick takes its slot before the next choice", () => {
    const start = tickTargets([
      listed("a", { epic: 2, issue: 1 }),
      listed("b", { epic: 1, issue: 1 }),
    ]);
    const once = takeSlot(start, key("a"), "epic");
    expect(targetChoice(once, epic)).toEqual({ kind: "candidates", targets: [key("a"), key("b")] });
    const twice = takeSlot(once, key("a"), "epic");
    expect(targetChoice(twice, epic)).toEqual({ kind: "candidates", targets: [key("b")] });
    const full = takeSlot(twice, key("b"), "epic");
    expect(targetChoice(full, epic)).toEqual({ kind: "skipped", reason: "host cap reached" });
    expect(targetChoice(full, issue)).toEqual({
      kind: "candidates",
      targets: [key("a"), key("b")],
    });
    expect(targetChoice(start, epic)).toEqual({
      kind: "candidates",
      targets: [key("a"), key("b")],
    });
  });

  test("a slot is taken only on a listed target", () => {
    const targets = tickTargets([listed("a", { epic: 1, issue: 1 }), unknown("b")]);
    expect(() => takeSlot(targets, key("b"), "epic")).toThrow();
    expect(() => takeSlot(targets, key("c"), "epic")).toThrow();
  });

  test("a run launched for the work on any listed target holds it, finished or not", () => {
    const held: Run[] = [{ id: "old", state: "finished", dispatched: true, work: epic }];
    expect(
      choose([listed("a", { epic: 1, issue: 1 }), listed("b", { epic: 1, issue: 1 }, held, [])]),
    ).toEqual({
      kind: "skipped",
      reason: "existing dispatched agent",
      blocker: { kind: "run", target: key("b"), agent_id: "old" },
    });
    const elsewhere: Run[] = [
      { id: "o1", state: "working", dispatched: true, work: { ...epic, workItem: 102 } },
      { id: "o2", state: "working", dispatched: true, work: { ...epic, repository: "other" } },
      { id: "o3", state: "working", dispatched: true, work: { ...epic, kind: "issue" } },
      { id: "o4", state: "working", dispatched: false, work: epic },
    ];
    expect(
      choose([
        listed("a", { epic: 1, issue: 1 }),
        listed("b", { epic: 1, issue: 1 }, elsewhere, []),
      ]),
    ).toEqual({ kind: "candidates", targets: [key("a")] });
  });

  test("the run holding the work is its blocker: the first, by target in hosts[] order", () => {
    const run = (id: string): Run => ({ id, state: "finished", dispatched: true, work: epic });
    const choice = choose([
      listed("a", { epic: 1, issue: 1 }, [{ ...run("other"), work: { ...epic, workItem: 9 } }]),
      listed("b", { epic: 1, issue: 1 }, [run("first"), run("second")], []),
      listed("c", { epic: 1, issue: 1 }, [run("third")]),
    ]);
    expect(choice).toEqual({
      kind: "skipped",
      reason: SKIPS.dispatched,
      blocker: { kind: "run", target: key("b"), agent_id: "first" },
    });
  });

  test("an unknown target or a full lane names no blocker", () => {
    const full = [listed("a", { epic: 0, issue: 0 })];
    expect(choose(full)).not.toHaveProperty("blocker");
    expect(choose([unknown("a")])).not.toHaveProperty("blocker");
  });

  test("an unknown target placing the repository skips its work, never a slot or no duplicate", () => {
    expect(choose([listed("a", { epic: 4, issue: 4 }), unknown("b"), unknown("c")])).toEqual({
      kind: "skipped",
      reason: "a target placing the repository could not be read: b",
    });
    expect(choose([unknown("b")], issue)).toEqual({
      kind: "skipped",
      reason: "a target placing the repository could not be read: b",
    });
    expect(SKIPS.targetUnknown(key("b"))).toBe(
      "a target placing the repository could not be read: b",
    );
  });

  test("every candidate that failed to prepare is named with its reason, in the order tried", () => {
    expect(
      SKIPS.unprepared([
        { key: key("a"), kind: "refused", reason: "/workspace/repos/product: checkout is dirty" },
        { key: key("b"), kind: "unknown", reason: "Paseo could not be reached" },
      ]),
    ).toBe(
      "no target prepared the checkout: a refused: /workspace/repos/product: checkout is dirty; " +
        "b unknown: Paseo could not be reached",
    );
    expect(SKIPS.unprepared([{ key: key("a"), kind: "refused", reason: "AHEAD" }])).toBe(
      "no target prepared the checkout: a refused: AHEAD",
    );
  });

  test("a run its target could not start names the kind, the target and the target's reason", () => {
    expect(SKIPS.notStarted("epic", key("b"), "starting a Paseo run timed out")).toBe(
      "the epic's run could not be started on b: starting a Paseo run timed out",
    );
    expect(SKIPS.notStarted("issue", key("a"), "Paseo could not be reached")).toBe(
      "the issue's run could not be started on a: Paseo could not be reached",
    );
  });

  test("an unknown target not placing the repository leaves other work to proceed", () => {
    expect(choose([unknown("a", ["other"]), listed("b", { epic: 1, issue: 1 })])).toEqual({
      kind: "candidates",
      targets: [key("b")],
    });
  });

  test("a 0-slot lane is never a candidate for its kind of work", () => {
    const reads = [listed("a", { epic: 0, issue: 1 }), listed("b", { epic: 0, issue: 0 })];
    expect(choose(reads, epic)).toEqual({ kind: "skipped", reason: "host cap reached" });
    expect(choose(reads, issue)).toEqual({ kind: "candidates", targets: [key("a")] });
  });

  test("no listed target with a free slot skips with its lane's full words", () => {
    const reads = [listed("a", { epic: 1, issue: 1 }, [...busy("epic", 1), ...busy("issue", 1)])];
    expect(choose(reads, epic)).toEqual({ kind: "skipped", reason: SKIPS.laneFull.epic });
    expect(choose(reads, issue)).toEqual({ kind: "skipped", reason: SKIPS.laneFull.issue });
    expect([SKIPS.laneFull.epic, SKIPS.laneFull.issue]).toEqual([
      "host cap reached",
      "issue lane full",
    ]);
  });

  test("an unknown placing target is said before a full lane, a full lane before a duplicate", () => {
    const held: Run[] = [
      { id: "old", state: "working", dispatched: true, lane: "epic", work: epic },
    ];
    expect(choose([listed("a", { epic: 1, issue: 1 }, held), unknown("b")])).toEqual({
      kind: "skipped",
      reason: "a target placing the repository could not be read: b",
    });
    expect(choose([listed("a", { epic: 1, issue: 1 }, held)])).toEqual({
      kind: "skipped",
      reason: "host cap reached",
    });
  });

  test("a repository placed nowhere is not a skip: its work is not dispatched", () => {
    expect(choose([listed("a", { epic: 1, issue: 1 }, [], ["other"]), unknown("b", [])])).toEqual({
      kind: "unplaced",
    });
    expect(choose([])).toEqual({ kind: "unplaced" });
  });

  test("the summary: cap, running and running_after per target per lane, unknown targets apart", () => {
    const start = tickTargets([
      listed("a", { epic: 2, issue: 1 }, busy("issue", 1)),
      unknown("b"),
      listed("c", { epic: 0, issue: 3 }, busy("epic", 1)),
    ]);
    const after = takeSlot(takeSlot(start, key("a"), "epic"), key("c"), "issue");
    const summary = targetsDispatchSummary("foreman-host", after, {
      considered: [{ repository: "product", epic: 101 }],
      skipped: [
        { repository: "product", issue: 8, reason: "issue lane full" },
        {
          repository: "product",
          epic: 103,
          reason: "remote branch epic/103 already exists",
          blocker: { kind: "branch", branch: "epic/103" },
        },
      ],
      started: [{ repository: "product", epic: 101, agent_id: "agent-1", target: key("a") }],
    });
    expect(JSON.parse(dispatchSummaryJson(summary))).toEqual({
      host: "foreman-host",
      cap: { a: { epic: 2, issue: 1 }, c: { epic: 0, issue: 3 } },
      running: { a: { epic: 0, issue: 1 }, c: { epic: 1, issue: 0 } },
      unknown: [{ key: "b", reason: "the target's Paseo daemon could not be reached" }],
      considered: [{ repository: "product", epic: 101 }],
      skipped: [
        { repository: "product", issue: 8, reason: "issue lane full" },
        {
          repository: "product",
          epic: 103,
          reason: "remote branch epic/103 already exists",
          blocker: { kind: "branch", branch: "epic/103" },
        },
      ],
      started: [{ repository: "product", epic: 101, agent_id: "agent-1", target: "a" }],
      running_after: { a: { epic: 1, issue: 1 }, c: { epic: 1, issue: 1 } },
    });
    expect(Object.keys(summary)).toEqual([
      "host",
      "cap",
      "running",
      "unknown",
      "considered",
      "skipped",
      "started",
      "running_after",
    ]);
    expect(Object.keys(JSON.parse(dispatchSummaryJson(summary)).cap)).toEqual(["a", "c"]);
  });
});

describe("the repositories placed on the worker", () => {
  const manifest = (hosts: unknown, repositories?: unknown) =>
    JSON.stringify({
      version: 2,
      repositories: repositories ?? {
        zeta: { remote: "https://github.com/acme/zeta", path: "zeta", branch: "main" },
        alpha: { remote: "https://github.com/acme/alpha", path: "a/alpha", branch: "develop" },
      },
      repository_sets: { placed: ["zeta", "alpha"], other: ["alpha"] },
      hosts,
    });

  test("are every set the host names, by alias, sorted", () => {
    const placed = dispatchRepositories(
      manifest({ "test-host": { repository_sets: ["placed", "other"] } }),
      "test-host",
    );
    expect(placed).toEqual({
      ok: true,
      repositories: [
        {
          alias: "alpha",
          remote: "https://github.com/acme/alpha",
          path: "a/alpha",
          branch: "develop",
        },
        { alias: "zeta", remote: "https://github.com/acme/zeta", path: "zeta", branch: "main" },
      ],
    });
  });

  test("a host the manifest does not name is refused", () => {
    expect(dispatchRepositories(manifest({ other: { repository_sets: [] } }), "test-host")).toEqual(
      { ok: false, reason: "host test-host is absent from the deployed manifest" },
    );
  });

  test.each([
    ["not JSON", "{", "the repository manifest is not JSON"],
    ["a set it does not hold", manifest({ h: { repository_sets: ["missing"] } }), undefined],
    [
      "a repository without a branch",
      manifest({ h: { repository_sets: ["placed"] } }, { zeta: { remote: "r", path: "zeta" } }),
      undefined,
    ],
    [
      "an absolute path",
      manifest(
        { h: { repository_sets: ["placed"] } },
        { zeta: { remote: "r", path: "/zeta", branch: "main" } },
      ),
      undefined,
    ],
  ])("a manifest with %s is refused", (_name, text, reason) => {
    expect(dispatchRepositories(text, "h")).toEqual({
      ok: false,
      reason: reason ?? "the repository manifest is invalid",
    });
  });
});

describe("GitHub remotes", () => {
  test.each([
    ["https://github.com/Acme/Product.git", "acme/product"],
    ["http://github.com/acme/product/", "acme/product"],
    ["git@github.com:acme/product.git", "acme/product"],
    ["ssh://git@github.com/acme/my.repo", "acme/my.repo"],
    ["git://GITHUB.com/acme/product", "acme/product"],
  ])("%s names %s", (remote, slug) => {
    expect(githubSlug(remote)).toBe(slug);
  });

  test.each([
    "https://gitlab.com/acme/product",
    "https://github.com/acme",
    "https://github.com/acme/product/tree",
    "https://github.com/acme/product\n",
  ])("%s is unsupported", (remote) => {
    expect(githubSlug(remote)).toBeUndefined();
  });
});

describe("the open pull request list (dispatch §The dispatcher, foreman §The reads)", () => {
  test("gh lists a repository's open pull requests, up to 1000, with the fields asked", () => {
    expect(openPullRequestList("acme/product", "number,headRefName")).toEqual([
      ...["gh", "pr", "list", "--repo", "acme/product", "--state", "open", "--limit", "1000"],
      ...["--json", "number,headRefName"],
    ]);
  });

  test("each pull request reads with what gh gave: a text missing as none, a draft only when true", () => {
    expect(
      readPullRequests([
        {
          number: 273,
          title: "T3",
          body: "Closes #232",
          headRefName: "feat/x",
          url: "https://github.com/acme/product/pull/273",
          author: { login: "octocat" },
          isDraft: true,
        },
        { number: 274, author: null, isDraft: "yes" },
      ]),
    ).toEqual([
      {
        number: 273,
        title: "T3",
        body: "Closes #232",
        branch: "feat/x",
        url: "https://github.com/acme/product/pull/273",
        author: "octocat",
        draft: true,
      },
      { number: 274, title: "", body: "", branch: "", url: "", author: "", draft: false },
    ]);
  });

  test("whether a pull request's head is in another repository reads only when gh says a boolean", () => {
    expect(
      readPullRequests([
        { number: 1, isCrossRepository: false },
        { number: 2, isCrossRepository: true },
        { number: 3, isCrossRepository: "false" },
        { number: 4 },
      ]).map(({ number, crossRepository }) => ({ number, crossRepository })),
    ).toEqual([
      { number: 1, crossRepository: false },
      { number: 2, crossRepository: true },
      { number: 3, crossRepository: undefined },
      { number: 4, crossRepository: undefined },
    ]);
    expect(Object.keys(readPullRequests([{ number: 4 }])[0] ?? {})).not.toContain(
      "crossRepository",
    );
  });

  test.each([
    [{ number: 1 }, "the pull request list is not a list"],
    [["secret-looking"], "a pull request is not an object"],
    [[{ title: "secret-looking" }], "a pull request has no number"],
  ])("a malformed list is invalid, naming what and quoting nothing", (value, problem) => {
    expect(() => readPullRequests(value)).toThrow(problem);
  });
});

describe("an epic's readiness", () => {
  const issue = (body: string, ...comments: string[]) => ({ body, comments });

  test("a task's dependency outside the epic, in its body or a comment, by number", () => {
    expect(
      externalDependencies(
        issue("Acceptance\n- Depends on: #300\n", "* depends on #12", "Depends on: #102"),
        new Set([102]),
      ),
    ).toEqual([12, 300]);
  });

  test("names a dependency only at the start of a line", () => {
    expect(externalDependencies(issue("see Depends on: #5"), new Set())).toEqual([]);
    expect(externalDependencies(issue("x\r\nDepends on: #5"), new Set())).toEqual([5]);
    expect(externalDependencies(issue("\n\n  Depends on: #6"), new Set())).toEqual([6]);
  });

  test("every number on a `Depends on` line, in its body or a comment", () => {
    expect(
      externalDependencies(
        issue("- Depends on: #163, #164, #165\nsee #9", "Depends on #7 and #8"),
        new Set([164]),
      ),
    ).toEqual([7, 8, 163, 165]);
    expect(externalDependencies(issue("Depends on: #5, #6a, x#7, #8."), new Set())).toEqual([5, 8]);
  });

  test("a line naming no number first is no `Depends on` line", () => {
    expect(externalDependencies(issue("Depends on nothing; see #5, #6"), new Set())).toEqual([]);
  });

  test("a number running into a word character is no dependency", () => {
    expect(externalDependencies(issue("Depends on: #7a"), new Set())).toEqual([]);
    expect(externalDependencies(issue("Depends on: #7."), new Set())).toEqual([7]);
  });

  /** An open pull request as the tick lists it, its fields beside those given made up. */
  const pr = (number: number, title: string, body = ""): PullRequest => ({
    number,
    title,
    body,
    branch: `task/${number}`,
    url: `https://github.com/acme/product/pull/${number}`,
    author: "someone",
    draft: false,
  });

  test("an open pull request naming the task holds it, by its exact number", () => {
    const prs = [pr(7, "Fix #1020"), pr(8, "Fix", "Closes #102")];
    expect(pullRequestFor(102, prs)?.number).toBe(8);
    expect(pullRequestFor(10, prs)).toBeUndefined();
    expect(pullRequestFor(1, [pr(9, "x#1")])?.number).toBe(9);
  });

  test("an open pull request naming the task is its skip's blocker: number, branch, URL, author, draft", () => {
    const held = {
      number: 273,
      title: "T3: runs show their PR",
      body: "Closes #272",
      branch: "task/foreman-acting-tools/task-3",
      url: "https://github.com/acme/product/pull/273",
      author: "ngallardo",
      draft: true,
    };
    expect(openPullRequestSkip(272, [pr(270, "Epic #2720"), held])).toEqual({
      reason: "task #272 has open PR #273",
      blocker: {
        kind: "pull_request",
        number: 273,
        branch: "task/foreman-acting-tools/task-3",
        url: "https://github.com/acme/product/pull/273",
        author: "ngallardo",
        draft: true,
      },
    });
    expect(openPullRequestSkip(271, [held])).toBeUndefined();
  });

  test("an existing remote epic branch is its skip's blocker", () => {
    expect(branchExistsSkip(101)).toEqual({
      reason: "remote branch epic/101 already exists",
      blocker: { kind: "branch", branch: "epic/101" },
    });
  });

  test("states are read regardless of case", () => {
    expect(isOpen("open")).toBe(true);
    expect(isOpen("CLOSED")).toBe(false);
    expect(isClosed("closed")).toBe(true);
    expect(isClosed("MERGED")).toBe(false);
  });

  test("its reasons", () => {
    expect(SKIPS.noTasks).toBe("no captured tasks");
    expect(SKIPS.taskNotOpen(102)).toBe("task #102 is not open");
    expect(SKIPS.openDependency(102, 300)).toBe("task #102 has open external dependency #300");
    expect(SKIPS.openPullRequest(102, 8)).toBe("task #102 has open PR #8");
    expect(SKIPS.branchExists(101)).toBe("remote branch epic/101 already exists");
    expect(SKIPS.laneFull).toEqual({ epic: "host cap reached", issue: "issue lane full" });
    expect(SKIPS.dispatched).toBe("existing dispatched agent");
    expect(SKIPS.adoption("x: y")).toBe("FFFlow adoption check failed: x: y");
    expect(SKIPS.pickedUp).toBe("picked up by dispatch");
  });
});

describe("a standalone issue's eligibility (dispatch §The dispatcher)", () => {
  test("is ready and an FFFlow task, under no epic and no epic itself, labels in any case", () => {
    expect(standaloneIssue(["ready", "ffflow-task"])).toBe(true);
    expect(standaloneIssue(["bug", "Ready", "FFFlow-Task"])).toBe(true);
  });

  test.each([
    ["an epic's task", ["ready", "ffflow-task", "epic-161"]],
    ["an epic's task, its label in another case", ["ready", "ffflow-task", "Epic-161"]],
    ["anything labelled epic-*", ["ready", "ffflow-task", "epic-later"]],
    ["an epic", ["ready", "ffflow-task", "ffflow-epic"]],
    ["not ready", ["ffflow-task"]],
    ["not an FFFlow task", ["ready"]],
    ["unlabelled", []],
  ])("%s is not one", (_name, labels) => {
    expect(standaloneIssue(labels)).toBe(false);
  });

  test("a label that merely mentions an epic is not an epic's", () => {
    expect(standaloneIssue(["ready", "ffflow-task", "needs-epic-review"])).toBe(true);
  });

  test("is held by its dependencies alone, none of them a sibling", () => {
    const issue = { body: "Depends on: #12, #3", comments: ["Depends on #7"] };
    expect(externalDependencies(issue, new Set())).toEqual([3, 7, 12]);
  });
});

describe("the summary's work (dispatch §The dispatcher)", () => {
  test("names an epic `epic: N` and an issue `issue: N`, after its repository", () => {
    expect(summaryWork({ kind: "epic", repository: "product", workItem: 101 })).toEqual({
      repository: "product",
      epic: 101,
    });
    const issue = summaryWork({ kind: "issue", repository: "product", workItem: 7 });
    expect(issue).toEqual({ repository: "product", issue: 7 });
    expect(Object.keys(issue)).toEqual(["repository", "issue"]);
  });
});

describe("the pickup comment (dispatch §The pickup comment)", () => {
  const pickup: Pickup = {
    work: { kind: "epic", repository: "product", workItem: 101 },
    factory: "fff-aaaa1111",
    worker: "builder-1",
    agentId: "agent-1",
    launchedAt: new Date("2026-11-09T07:05:03.999Z"),
  };

  test("names the factory, the worker, the run's agent and its UTC launch time, then its marker", () => {
    expect(pickupComment(pickup)).toBe(
      [
        "Dispatch picked up this epic.",
        "",
        "- Factory: `fff-aaaa1111`",
        "- Worker: `builder-1`",
        "- Agent: `agent-1`",
        "- Launched: 2026-11-09T07:05:03Z",
        "",
        "Dispatch will not launch it again while this comment stands. Delete it to let " +
          "dispatch pick the epic up again.",
        "",
        "<!-- fffactory:dispatched kind=epic repository=product work_item=101 " +
          "factory=fff-aaaa1111 worker=builder-1 agent=agent-1 launched_at=2026-11-09T07:05:03Z -->",
      ].join("\n"),
    );
  });

  test("says which kind of work it picked up", () => {
    const issue = pickupComment({ ...pickup, work: { ...pickup.work, kind: "issue" } });
    expect(issue).toStartWith("Dispatch picked up this issue.\n");
    expect(issue).toContain("pick the issue up again.");
    expect(issue).toContain("<!-- fffactory:dispatched kind=issue ");
  });

  test("its marker stays one HTML comment, each value encoded, whatever the agent's ID", () => {
    const body = pickupComment({ ...pickup, agentId: "a --> b" });
    expect(body).toContain(" agent=a%20--%3E%20b ");
    expect(body.split("-->")).toHaveLength(3);
    expect(body.endsWith(" -->")).toBe(true);
  });

  test("only a marker dispatch's own login wrote holds the work, its login in any case", () => {
    const body = pickupComment(pickup);
    expect(isPickupMarker(body, "factory-bot", "factory-bot")).toBe(true);
    expect(isPickupMarker(body, "Factory-Bot", "factory-bot")).toBe(true);
    expect(isPickupMarker(`Quoted:\n\n${body}\n`, "factory-bot", "factory-bot")).toBe(true);
    expect(isPickupMarker(body, "someone-else", "factory-bot")).toBe(false);
    expect(isPickupMarker(body, "", "")).toBe(false);
    expect(isPickupMarker("Dispatch picked up this epic.", "factory-bot", "factory-bot")).toBe(
      false,
    );
    expect(isPickupMarker("<!-- fffactory:dispatchedx -->", "factory-bot", "factory-bot")).toBe(
      false,
    );
  });

  test("a failed post's words", () => {
    expect(pickupCommentFailed("gh issue comment: HTTP 403")).toBe(
      "pickup comment failed: gh issue comment: HTTP 403",
    );
  });
});

describe("the launch's inputs", () => {
  test("the dispatch branch carries the epic and the UTC stamp", () => {
    const stamp = dispatchStamp(new Date("2026-11-09T07:05:03.999Z"));
    expect(stamp).toBe("20261109T070503Z");
    expect(dispatchBranch("epic", 101, stamp)).toBe("dispatch/epic-101-20261109T070503Z");
    expect(epicBranch(101)).toBe("epic/101");
  });

  test("an issue's dispatch branch carries the issue and the stamp", () => {
    expect(dispatchBranch("issue", 7, "20261109T070503Z")).toBe(
      "dispatch/issue-7-20261109T070503Z",
    );
    expect(issueBranch(7)).toBe("issue/7");
  });

  test("the issue's invocation works it in the fresh worktree, its branch from the declared one", () => {
    expect(workIssueInvocation(7, "origin/develop")).toBe(
      "/fff:work-issue 7\n\nThis fresh worktree starts on a dispatch branch; create the " +
        "issue's work branch from origin/develop here, named by its Branch: line, or issue/7 " +
        "when it has none.",
    );
  });

  test("each kind of work has its own invocation", () => {
    const work = { repository: "product", workItem: 7 };
    expect(invocationFor({ ...work, kind: "epic" }, "origin/main")).toBe(
      workEpicInvocation(7, "origin/main"),
    );
    expect(invocationFor({ ...work, kind: "issue" }, "origin/main")).toBe(
      workIssueInvocation(7, "origin/main"),
    );
  });

  test("the invocation works the epic in the fresh worktree, its branch from the declared one", () => {
    expect(workEpicInvocation(101, "origin/develop")).toBe(
      "/fff:work-epic 101\n\nThis fresh worktree starts on a dispatch branch; create " +
        "epic/101 from origin/develop here as work-epic requires.",
    );
  });
});

describe("how the dispatcher reads its tools' text", () => {
  test("strips the whitespace around it", () => {
    expect(toolText("\n\t main  \n")).toBe("main");
    expect(toolText("a\nb\n")).toBe("a\nb");
  });
});

describe("the printed summaries, as JSON indented by two", () => {
  test("the tick's summary, its slots per target per lane, its unknown targets apart", () => {
    expect(
      dispatchSummaryJson({
        host: "test-host",
        cap: { host: { epic: 1, issue: 1 } },
        running: { host: { epic: 0, issue: 1 } },
        unknown: [{ key: key("other"), reason: "Paseo could not be reached" }],
        considered: [{ repository: "product", epic: 101 }],
        skipped: [
          {
            repository: "product",
            epic: 101,
            reason: "checkout is not at origin/main: café 😀",
          },
        ],
        started: [],
        running_after: { host: { epic: 0, issue: 1 } },
      }),
    ).toBe(
      [
        "{",
        '  "host": "test-host",',
        '  "cap": {',
        '    "host": {',
        '      "epic": 1,',
        '      "issue": 1',
        "    }",
        "  },",
        '  "running": {',
        '    "host": {',
        '      "epic": 0,',
        '      "issue": 1',
        "    }",
        "  },",
        '  "unknown": [',
        "    {",
        '      "key": "other",',
        '      "reason": "Paseo could not be reached"',
        "    }",
        "  ],",
        '  "considered": [',
        "    {",
        '      "repository": "product",',
        '      "epic": 101',
        "    }",
        "  ],",
        '  "skipped": [',
        "    {",
        '      "repository": "product",',
        '      "epic": 101,',
        '      "reason": "checkout is not at origin/main: café 😀"',
        "    }",
        "  ],",
        '  "started": [],',
        '  "running_after": {',
        '    "host": {',
        '      "epic": 0,',
        '      "issue": 1',
        "    }",
        "  }",
        "}",
      ].join("\n"),
    );
  });

  test("an issue's entries carry `issue: N` where an epic's carry `epic: N`, a start its target", () => {
    const json = dispatchSummaryJson({
      host: "test-host",
      cap: { host: { epic: 1, issue: 1 } },
      running: { host: { epic: 0, issue: 0 } },
      unknown: [],
      considered: [{ repository: "product", issue: 7 }],
      skipped: [{ repository: "product", issue: 8, reason: "issue lane full" }],
      started: [{ repository: "product", issue: 7, target: key("host"), agent_id: "agent-1" }],
      running_after: { host: { epic: 0, issue: 1 } },
    });
    expect(JSON.parse(json)).toMatchObject({
      considered: [{ repository: "product", issue: 7 }],
      skipped: [{ repository: "product", issue: 8, reason: "issue lane full" }],
      started: [{ repository: "product", issue: 7, target: "host", agent_id: "agent-1" }],
    });
    expect(json).not.toContain('"epic": 7');
  });
});
