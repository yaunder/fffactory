/**
 * The foreman's tools that act, as its host runs them (`docs/specs/foreman.md` §The tools that act):
 * each call's role checked first, then the call before anything is read, its target read afresh, acted on through a fake
 * `DispatchTarget` within the budget on a fake clock, and logged under a temporary worker root,
 * one line per call, whatever its outcome.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ActCall, ConfiguredTarget, ForemanConfiguration } from "../../src/domain/foreman";
import { parseForemanAction } from "../../src/domain/foreman-action";
import type { FactoryId, HostKey, SecretReference } from "../../src/domain/instance";
import type { RunActOutcome, WorkerRuns } from "../../src/domain/run";
import type { Clock } from "../../src/host/clock";
import type { Caller } from "../../src/domain/foreman-role";
import { foremanActs, READER_REFUSED } from "../../src/host/foreman-acts";
import { FOREMAN_ACTIONS } from "../../src/host/foreman-actions";
import { actingTarget } from "../support/fake-dispatch-target";

const BUILDER: ConfiguredTarget = {
  key: "builder-1" as HostKey,
  hostname: "fff-aaaa1111-builder-1",
  paseo_password_secret:
    "arn:aws:secretsmanager:eu-west-2:123456789012:secret:fff-aaaa1111/paseo-builder-1-AbCdEf" as SecretReference,
  lanes: { epic: 1, issue: 1 },
};

const CONFIGURATION: ForemanConfiguration = {
  protocol_version: 2,
  factory_id: "fff-aaaa1111" as FactoryId,
  host_key: BUILDER.key,
  dispatch: { enabled: false },
  repositories: [],
  targets: [BUILDER],
};

const OPERATOR_IDENTITY = { kind: "tailnet", login: "operator@example.com" } as const;
const OPERATOR: Caller = { identity: OPERATOR_IDENTITY, role: "operator" };
const AT = new Date("2026-12-22T10:00:00.000Z");
const LISTED: WorkerRuns = {
  kind: "listed",
  runs: [{ id: "a1", state: "working", dispatched: true }],
};
const STOP: ActCall = { tool: "stop_agent", target: "builder-1", agent: "a1" };

/** A clock whose deadlines expire only when a test says, recording each one asked for. */
function fakeClock() {
  const deadlines: { ms: number; expire: () => void }[] = [];
  const clock: Clock = (ms) => {
    let expire: () => void = () => undefined;
    const expired = new Promise<void>((resolve) => {
      expire = resolve;
    });
    deadlines.push({ ms, expire });
    return { expired, cancel: () => undefined };
  };
  return { clock, deadlines };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "fffactory-foreman-acts-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function logged() {
  const text = await readFile(join(root, FOREMAN_ACTIONS), "utf8");
  return text
    .split("\n")
    .slice(0, -1)
    .map((line) => {
      const parsed = parseForemanAction(line);
      if (!parsed.ok) throw new Error("unreadable line");
      return parsed.document;
    });
}

function acts(
  outcome?: Parameters<typeof actingTarget>[1],
  clock: Clock = fakeClock().clock,
  runs: () => Promise<WorkerRuns> = async () => LISTED,
) {
  let reads = 0;
  const target = actingTarget(async () => {
    reads += 1;
    return runs();
  }, outcome);
  const made = foremanActs(CONFIGURATION, {
    budgetMs: 4_000,
    clock,
    targetOf: () => target.target,
    root,
    now: () => AT,
  });
  return { made, acted: target.acts, reads: () => reads };
}

describe("acting on an agent (foreman §The tools that act)", () => {
  test("reads its target afresh for every call before acting", async () => {
    const { made, acted, reads } = acts();
    await made.act(OPERATOR, STOP);
    await made.act(OPERATOR, STOP);
    expect(reads()).toBe(2);
    expect(acted).toEqual([
      { method: "stop", agent: "a1" },
      { method: "stop", agent: "a1" },
    ]);
    expect(await logged()).toHaveLength(2);
  });

  test("a reader's call is refused before anything is read, answered and logged with its role", async () => {
    const { made, acted, reads } = acts();
    const reader: Caller = {
      identity: { kind: "tailnet", login: "reader@example.com" },
      role: "reader",
    };
    const prompt: ActCall = { tool: "send_prompt", target: "builder-1", agent: "a1", text: "hi" };
    for (const call of [STOP, prompt])
      expect(await made.act(reader, call)).toEqual({
        outcome: "refused",
        reason: READER_REFUSED,
        log: { written: true },
      });
    expect(READER_REFUSED).toBe(
      "the caller is a reader and may not act: only an operator, a tailnet login factory.json's foreman.operators names, acts",
    );
    expect(reads()).toBe(0);
    expect(acted).toEqual([]);
    expect(await logged()).toEqual([
      { at: AT, ...reader, ...STOP, outcome: "refused", reason: READER_REFUSED },
      {
        at: AT,
        ...reader,
        tool: "send_prompt",
        target: "builder-1",
        agent: "a1",
        outcome: "refused",
        reason: READER_REFUSED,
        text: {
          length: 2,
          sha256: "8f434346648f6b96df89dda901c5176b10a6d83961dd3c1ac88b59b2dc327aa4",
        },
      },
    ]);
  });

  test("a call refused by its own fields reads nothing, and is logged", async () => {
    const { made, acted, reads } = acts();
    const answer = await made.act(OPERATOR, { ...STOP, agent: "-rf" });
    expect(answer).toEqual({
      outcome: "refused",
      reason: "the agent is not an agent ID: name an agent runs_across_workers lists",
      log: { written: true },
    });
    expect(reads()).toBe(0);
    expect(acted).toEqual([]);
    expect(await logged()).toEqual([
      {
        at: AT,
        identity: OPERATOR_IDENTITY,
        role: "operator",
        tool: "stop_agent",
        target: "builder-1",
        agent: "-rf",
        outcome: "refused",
        reason: "the agent is not an agent ID: name an agent runs_across_workers lists",
      },
    ]);
  });

  test("a target whose read overruns its budget is refused as unreadable, never acted on", async () => {
    const { clock, deadlines } = fakeClock();
    const { made, acted } = acts(undefined, clock, () => new Promise<WorkerRuns>(() => undefined));
    const answering = made.act(OPERATOR, STOP);
    await settle();
    expect(deadlines.map(({ ms }) => ms)).toEqual([4_000]);
    deadlines[0]?.expire();
    expect(await answering).toEqual({
      outcome: "refused",
      reason:
        "builder-1 could not be read: reading the target timed out; act once runs_across_workers lists it",
      log: { written: true },
    });
    expect(acted).toEqual([]);
  });

  test("a fresh read that answers without the call's target is refused, never acted on", async () => {
    const target = actingTarget(async () => LISTED);
    const made = foremanActs(CONFIGURATION, {
      budgetMs: 4_000,
      clock: fakeClock().clock,
      targetOf: () => target.target,
      readTargets: async () => [],
      root,
      now: () => AT,
    });
    const refusal = {
      outcome: "refused",
      reason:
        "builder-1 could not be read: its read did not answer for it; act once runs_across_workers lists it",
    } as const;
    expect(await made.act(OPERATOR, STOP)).toEqual({ ...refusal, log: { written: true } });
    expect(target.acts).toEqual([]);
    expect(await logged()).toEqual([
      {
        at: AT,
        identity: OPERATOR_IDENTITY,
        role: "operator",
        tool: "stop_agent",
        target: "builder-1",
        agent: "a1",
        ...refusal,
      },
    ]);
  });

  test("an act that overruns the budget is unknown: the target may have acted", async () => {
    const { clock, deadlines } = fakeClock();
    const { made, acted } = acts(() => new Promise<RunActOutcome>(() => undefined), clock);
    const answering = made.act(OPERATOR, STOP);
    while (deadlines.length < 2) await settle();
    expect(deadlines.map(({ ms }) => ms)).toEqual([4_000, 4_000]);
    deadlines[1]?.expire();
    expect(await answering).toEqual({
      outcome: "unknown",
      reason: "acting on the target timed out",
      log: { written: true },
    });
    expect(acted).toHaveLength(1);
    expect((await logged()).map(({ outcome }) => outcome)).toEqual(["unknown"]);
  });

  test("a port that throws is unknown in fffactory's words, never its own", async () => {
    const { made } = acts(async () => {
      throw new Error("ws://fff-aaaa1111-builder-1:6767 refused password hunter2");
    });
    const answer = await made.act(OPERATOR, STOP);
    expect(answer).toEqual({
      outcome: "unknown",
      reason: "acting on the target failed before its outcome was had",
      log: { written: true },
    });
    expect(await readFile(join(root, FOREMAN_ACTIONS), "utf8")).not.toContain("hunter2");
  });

  test("a deny without a message denies, with none", async () => {
    const waiting: WorkerRuns = {
      kind: "listed",
      runs: [
        {
          id: "a1",
          state: "needs_input",
          dispatched: false,
          waiting: [{ id: "p-1", kind: "question", name: "AskUserQuestion" }],
        },
      ],
    };
    const { made, acted } = acts(undefined, fakeClock().clock, async () => waiting);
    const call: ActCall = {
      tool: "answer_permission",
      target: "builder-1",
      agent: "a1",
      request: "p-1",
      decision: "deny",
    };
    expect((await made.act(OPERATOR, call)).outcome).toBe("done");
    expect(acted).toEqual([
      { method: "answerPermission", agent: "a1", request: "p-1", answer: { decision: "deny" } },
    ]);
    expect((await logged())[0]).toEqual({
      at: AT,
      identity: OPERATOR_IDENTITY,
      role: "operator",
      tool: "answer_permission",
      target: "builder-1",
      agent: "a1",
      outcome: "done",
      request: "p-1",
      decision: "deny",
    });
  });

  test.each(["allow", "deny"] as const)(
    "an empty message with %s is no message: none sent, none logged",
    async (decision) => {
      const waiting: WorkerRuns = {
        kind: "listed",
        runs: [
          {
            id: "a1",
            state: "needs_input",
            dispatched: false,
            waiting: [{ id: "p-1", kind: "tool", name: "Bash" }],
          },
        ],
      };
      const { made, acted } = acts(undefined, fakeClock().clock, async () => waiting);
      const call: ActCall = {
        tool: "answer_permission",
        target: "builder-1",
        agent: "a1",
        request: "p-1",
        decision,
        message: "",
      };
      expect(await made.act(OPERATOR, call)).toEqual({ outcome: "done", log: { written: true } });
      expect(acted).toEqual([
        { method: "answerPermission", agent: "a1", request: "p-1", answer: { decision } },
      ]);
      expect((await logged())[0]).toEqual({
        at: AT,
        identity: OPERATOR_IDENTITY,
        role: "operator",
        tool: "answer_permission",
        target: "builder-1",
        agent: "a1",
        outcome: "done",
        request: "p-1",
        decision,
      });
    },
  );
});
