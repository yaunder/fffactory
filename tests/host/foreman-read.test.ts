/**
 * The foreman's reads over the dispatch-target port (`docs/specs/foreman.md` §Reading the
 * factory), against fake targets: its configuration read from a worker laid out in a temporary
 * directory, every target read concurrently within its own budget, a slow or failing one unknown
 * with fffactory's reason and never delaying or emptying another's answer.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  type ConfiguredTarget,
  FOREMAN_CONFIGURATION,
  type ForemanConfiguration,
  foremanConfigurationText,
} from "../../src/domain/foreman";
import type { FactoryId, HostKey, SecretReference } from "../../src/domain/instance";
import type { Run, WorkerRuns } from "../../src/domain/run";
import type { DispatchTarget } from "../../src/host/dispatch-target";
import { type Clock, systemClock } from "../../src/host/clock";
import { foremanReads, readForemanConfiguration, readTargets } from "../../src/host/foreman-read";
import { readTarget } from "../support/fake-dispatch-target";

const FACTORY = "fff-aaaa1111" as FactoryId;

function target(key: string): ConfiguredTarget {
  return {
    key: key as HostKey,
    hostname: `${FACTORY}-${key}`,
    paseo_password_secret:
      `arn:aws:secretsmanager:eu-west-2:123456789012:secret:fff-aaaa1111/paseo-${key}-AbCdEf` as SecretReference,
    lanes: { epic: 1, issue: 1 },
  };
}

const ANSWERED = target("builder-1");
const SLOW = target("slow-1");
const FAILING = target("failing-1");
const UNREADABLE = target("unreadable-1");
const EMPTY = target("empty-1");

const CONFIGURATION: ForemanConfiguration = {
  protocol_version: 1,
  factory_id: FACTORY,
  host_key: ANSWERED.key,
  dispatch: { enabled: false },
  repositories: [],
  targets: [ANSWERED, SLOW, FAILING, UNREADABLE, EMPTY],
};

const WAITS_ON = [{ kind: "tool", name: "Bash", detail: "bun test" }] as const;
const WORK = { kind: "epic", repository: "product", workItem: 101 } as const;
const WAITING: Run = {
  id: "a1",
  state: "needs_input",
  dispatched: true,
  work: WORK,
  lane: "epic",
  waiting: WAITS_ON,
};

/** A message a failure might carry, which must never reach a reason. */
const LEAKY = "connect ECONNREFUSED 100.64.0.7:6767 password=hunter2";

/** Fake targets by key, recording each read as it starts. */
function fakeTargets(answers: Readonly<Record<string, () => Promise<WorkerRuns>>>) {
  const started: string[] = [];
  const targetOf = (configured: ConfiguredTarget): DispatchTarget =>
    readTarget(() => {
      started.push(configured.key);
      const answer = answers[configured.key];
      if (answer === undefined) throw new Error(LEAKY);
      return answer();
    });
  return { started, targetOf };
}

const never = () => new Promise<WorkerRuns>(() => undefined);
const listed =
  (...runs: Run[]) =>
  async (): Promise<WorkerRuns> => ({ kind: "listed", runs });

const FLEET = {
  [ANSWERED.key]: listed(WAITING),
  [SLOW.key]: never,
  [FAILING.key]: () => Promise.reject(new Error(LEAKY)),
  [UNREADABLE.key]: async (): Promise<WorkerRuns> => ({
    kind: "unknown",
    reason: "Paseo refused its password",
  }),
  [EMPTY.key]: listed(),
};

/** A clock whose deadlines expire only when a test says, recording each one asked for. */
function fakeClock() {
  const deadlines: { ms: number; expire: () => void; cancelled: boolean }[] = [];
  const clock: Clock = (ms) => {
    let expire: () => void = () => undefined;
    const expired = new Promise<void>((resolve) => {
      expire = resolve;
    });
    const deadline = { ms, expire, cancelled: false };
    deadlines.push(deadline);
    return {
      expired,
      cancel: () => {
        deadline.cancelled = true;
      },
    };
  };
  return { clock, deadlines };
}

/** Lets every pending callback run. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("reading every target (foreman §Reading the factory)", () => {
  test("every target is read concurrently, each within its own budget", async () => {
    const { clock, deadlines } = fakeClock();
    const { started, targetOf } = fakeTargets(FLEET);
    const reading = readTargets(CONFIGURATION.targets, { budgetMs: 4_000, clock, targetOf });
    await settle();
    expect(started).toEqual(CONFIGURATION.targets.map(({ key }) => key));
    expect(deadlines.map(({ ms }) => ms)).toEqual([4_000, 4_000, 4_000, 4_000, 4_000]);
    // Only the slow target's own deadline expires: every other answered within its own.
    deadlines[1]?.expire();
    const reads = await reading;
    expect(reads.map(({ target, runs }) => [target.key, runs])).toEqual([
      [ANSWERED.key, { kind: "listed", runs: [WAITING] }],
      [SLOW.key, { kind: "unknown", reason: "reading the target timed out" }],
      [FAILING.key, { kind: "unknown", reason: "reading the target failed" }],
      [UNREADABLE.key, { kind: "unknown", reason: "Paseo refused its password" }],
      [EMPTY.key, { kind: "listed", runs: [] }],
    ]);
    expect(deadlines.every(({ cancelled }) => cancelled)).toBe(true);
  });

  test("a target that throws, or cannot be made, is unknown and never says why in its own words", async () => {
    const { clock } = fakeClock();
    const throwing = fakeTargets({}).targetOf;
    const unmade = () => {
      throw new Error(LEAKY);
    };
    for (const targetOf of [throwing, unmade]) {
      const reads = await readTargets([ANSWERED], { budgetMs: 1_000, clock, targetOf });
      expect(reads).toEqual([
        { target: ANSWERED, runs: { kind: "unknown", reason: "reading the target failed" } },
      ]);
      expect(JSON.stringify(reads)).not.toContain("hunter2");
    }
  });

  test("a slow target never delays the answer past its budget", async () => {
    const { targetOf } = fakeTargets(FLEET);
    const started = performance.now();
    const reads = await readTargets([SLOW, ANSWERED], {
      budgetMs: 50,
      clock: systemClock,
      targetOf,
    });
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(reads.map(({ runs }) => runs.kind)).toEqual(["unknown", "listed"]);
  });

  test("a failure arriving after the budget is not left unhandled", async () => {
    let fail: () => void = () => undefined;
    const late = () =>
      new Promise<WorkerRuns>((_, reject) => {
        fail = () => reject(new Error(LEAKY));
      });
    const { clock, deadlines } = fakeClock();
    const reading = readTargets([SLOW], {
      budgetMs: 10,
      clock,
      targetOf: fakeTargets({ [SLOW.key]: late }).targetOf,
    });
    await settle();
    deadlines[0]?.expire();
    expect((await reading)[0]?.runs).toEqual({
      kind: "unknown",
      reason: "reading the target timed out",
    });
    fail();
    await settle();
  });
});

describe("the three reads (foreman §Reading the factory)", () => {
  /** The reads over the fleet, on the system's clock with a short budget for the slow target. */
  function reads() {
    const { started, targetOf } = fakeTargets(FLEET);
    const foreman = foremanReads(CONFIGURATION, { budgetMs: 20, clock: systemClock, targetOf });
    return { started, reads: foreman };
  }

  test("runs across workers reports every target, listed or unknown with its reason", async () => {
    const { reads: foreman } = reads();
    expect(await foreman.runsAcrossWorkers()).toEqual([
      {
        key: ANSWERED.key,
        kind: "listed",
        runs: [{ id: "a1", state: "needs_input", work: WORK, lane: "epic" }],
      },
      { key: SLOW.key, kind: "unknown", reason: "reading the target timed out" },
      { key: FAILING.key, kind: "unknown", reason: "reading the target failed" },
      { key: UNREADABLE.key, kind: "unknown", reason: "Paseo refused its password" },
      { key: EMPTY.key, kind: "listed", runs: [] },
    ]);
  });

  test("stuck agents reports what each waiting agent waits on, every target listed or unknown", async () => {
    const { reads: foreman } = reads();
    const stuck = await foreman.stuckAgents();
    expect(stuck[0]).toEqual({
      key: ANSWERED.key,
      kind: "listed",
      agents: [{ id: "a1", work: WORK, waiting: WAITS_ON }],
    });
    expect(stuck.map(({ kind }) => kind)).toEqual([
      "listed",
      "unknown",
      "unknown",
      "unknown",
      "listed",
    ]);
  });

  test("dispatch status shows the placement, settings and each target's lanes", async () => {
    const { reads: foreman } = reads();
    const status = await foreman.dispatchStatus();
    expect(status.host).toBe(ANSWERED.key);
    expect(status.dispatch).toEqual({ enabled: false });
    expect(status.targets[0]).toEqual({
      key: ANSWERED.key,
      kind: "listed",
      slots: { epic: 1, issue: 1 },
      busy: { epic: 1, issue: 0 },
    });
    expect(status.targets[1]).toEqual({
      key: SLOW.key,
      kind: "unknown",
      reason: "reading the target timed out",
      slots: { epic: 1, issue: 1 },
    });
  });

  test("each read reads every target afresh", async () => {
    const { started, reads: foreman } = reads();
    await foreman.runsAcrossWorkers();
    await foreman.stuckAgents();
    await foreman.dispatchStatus();
    expect(started.length).toBe(3 * CONFIGURATION.targets.length);
  });
});

describe("the foreman's configuration (foreman §Reading the factory)", () => {
  let root: string;
  afterEach(async () => {
    if (root) await rm(root, { recursive: true, force: true });
  });

  async function worker(text?: string) {
    root = await mkdtemp(join(tmpdir(), "foreman-read-"));
    const path = join(root, FOREMAN_CONFIGURATION);
    await mkdir(dirname(path), { recursive: true });
    if (text !== undefined) await writeFile(path, text);
    return { root };
  }

  test("it is read through the worker's root", async () => {
    const system = await worker(foremanConfigurationText(CONFIGURATION));
    expect(await readForemanConfiguration(system)).toEqual({
      ok: true,
      configuration: CONFIGURATION,
    });
  });

  test("missing, it is an error, never a default", async () => {
    expect(await readForemanConfiguration(await worker())).toEqual({
      ok: false,
      missing: true,
      reason: "/etc/fffactory/foreman.json is missing",
    });
  });

  test("unreadable, it is an error naming the system's code alone", async () => {
    const system = await worker();
    await mkdir(join(system.root, FOREMAN_CONFIGURATION));
    expect(await readForemanConfiguration(system)).toEqual({
      ok: false,
      reason: "/etc/fffactory/foreman.json could not be read (EISDIR)",
    });
  });

  test("invalid, it is an error saying why, never quoting a value", async () => {
    const document = JSON.parse(foremanConfigurationText(CONFIGURATION));
    document.dispatch = { enabled: "hunter2" };
    expect(await readForemanConfiguration(await worker(JSON.stringify(document)))).toEqual({
      ok: false,
      reason: "/etc/fffactory/foreman.json is invalid: dispatch is missing or malformed",
    });
    document.protocol_version = 2;
    expect(await readForemanConfiguration(await worker(JSON.stringify(document)))).toEqual({
      ok: false,
      reason: "/etc/fffactory/foreman.json is invalid: protocol version 2 is not supported",
    });
  });
});
