import { describe, expect, test } from "bun:test";
import {
  applyDispatch,
  type DispatchOutcome,
  type DispatchSkip,
  type DispatchStageRequest,
  type DispatchWorker,
  type GatedDispatchWorker,
  REGISTRATION_NEXT_ACTION,
  registrationGap,
} from "../../src/application/apply-dispatch";
import type { WorkflowAdoption, WorkflowQueue } from "../../src/application/workflow-queue";
import type { DispatchInspection, DispatchProjection } from "../../src/domain/dispatch-projection";
import { DISPATCH_GATES, type DispatchGate } from "../../src/domain/dispatch-readiness";
import type { HostKey } from "../../src/domain/instance";
import { describeNextAction, enrollmentNextAction } from "../../src/domain/readiness";
import {
  type RepositoryRegistration,
  repositoryRegistration,
} from "../../src/domain/repository-registration";
import type { WorkerIdentity } from "../../src/domain/rollout";
import { resolveWorker, type WorkerAddress } from "../../src/domain/tailnet";
import { peer, TAG } from "../support/fake-workers";

const HOSTNAME = "fff-abcd1234-builder-1";
const WORKER: WorkerIdentity = { key: "builder-1" as HostKey, hostname: HOSTNAME };
const SETTINGS = {
  enabled: true,
  cron: "*/15 * * * *",
  timezone: "UTC",
  provider: "claude",
  model: "configured-model",
  mode: "default",
  cwd: "/home/factory",
} as const;

function address(): WorkerAddress {
  const resolution = resolveWorker([peer(HOSTNAME)], HOSTNAME, TAG);
  if (resolution.kind !== "found") throw new Error(`worker did not resolve: ${resolution.kind}`);
  return resolution.worker;
}

/** A worker whose every gate passes and whose dispatch factory.json requests. */
function worker(overrides: Partial<GatedDispatchWorker> = {}): GatedDispatchWorker {
  return {
    worker: WORKER,
    address: address(),
    settings: SETTINGS,
    lanes: { epic: 1, issue: 1 },
    releaseHealthy: true,
    githubCredential: "enrolled",
    githubDelivered: false,
    repositorySync: "ready",
    paseoHealth: "healthy",
    ...overrides,
  };
}

/** The single field that makes `gate` fail. */
const FAILS: Readonly<Record<DispatchGate, Partial<GatedDispatchWorker>>> = {
  worker_release: { releaseHealthy: false },
  github_credential: { githubCredential: "pending" },
  repository_sync: { repositorySync: "pending" },
  ffflow_adoption: {}, // driven by the adoption the queue reports
  paseo_health: { paseoHealth: "unhealthy" },
};

function inspectionFor(
  projection: Parameters<WorkflowQueue["reconcileDispatch"]>[1],
  changed: boolean,
): DispatchInspection {
  if (!projection.requested)
    return { protocol_version: 1 as const, state: "not_requested" as const, blockers: [], changed };
  return projection.active
    ? { protocol_version: 1 as const, state: "active" as const, blockers: [], changed }
    : {
        protocol_version: 1 as const,
        state: "pending" as const,
        blockers: projection.blockers,
        changed,
      };
}

/**
 * A workflow queue reporting a fixed adoption and reconcile result, recording its calls; its
 * inspection carries `registration` when given, as a worker on a release that registers does.
 */
function fakeQueue(
  options: {
    adoption?: WorkflowAdoption;
    changed?: boolean;
    reconcileFails?: boolean;
    registration?: RepositoryRegistration;
  } = {},
) {
  const calls: { adoption: number; reconcile: { active: boolean }[] } = {
    adoption: 0,
    reconcile: [],
  };
  const sent: DispatchProjection[] = [];
  const queue: WorkflowQueue = {
    adoption: async () => {
      calls.adoption += 1;
      return options.adoption ?? { kind: "passed" };
    },
    reconcileDispatch: async (_worker, projection) => {
      calls.reconcile.push({ active: projection.active });
      sent.push(projection);
      return options.reconcileFails && calls.reconcile.length === 1
        ? { kind: "failed", reason: "paseo schedule create failed" }
        : {
            kind: "reconciled",
            changed: options.changed ?? true,
            inspection: {
              ...inspectionFor(projection, options.changed ?? true),
              ...(options.registration === undefined
                ? {}
                : { repository_registration: options.registration }),
            },
          };
    },
    inspectDispatch: async () => ({ protocol_version: 1, state: "none" }),
  };
  return { queue, calls, sent };
}

function run(workers: DispatchWorker[], queue: WorkflowQueue) {
  const request: DispatchStageRequest = { workers };
  return applyDispatch({ workflowQueue: queue }, request);
}

describe("the dispatch stage (dispatch §Requested versus active)", () => {
  test("activates dispatch when requested and every gate passes", async () => {
    const { queue, calls } = fakeQueue({ changed: true });
    const { outcomes } = await run([worker()], queue);
    expect(outcomes[0]?.kind).toBe("active");
    if (outcomes[0]?.kind === "active") expect(outcomes[0].changed).toBe(true);
    expect(calls.reconcile).toEqual([{ active: true }]);
  });

  test.each([...DISPATCH_GATES])("gate %s failing keeps dispatch inactive", async (gate) => {
    const adoption: WorkflowAdoption =
      gate === "ffflow_adoption"
        ? { kind: "failed", reason: "no .ffflow", repositories: ["product"] }
        : { kind: "passed" };
    const { queue, calls } = fakeQueue({ adoption });
    const { outcomes } = await run([worker(FAILS[gate])], queue);
    expect(outcomes[0]?.kind).toBe("pending");
    if (outcomes[0]?.kind !== "pending") throw new Error("expected pending");
    expect(outcomes[0].blocking.map((result) => result.gate)).toEqual([gate]);
    // Kept inactive, never activated.
    expect(calls.reconcile).toEqual([{ active: false }]);
  });

  test("a later apply activates dispatch after adoption becomes ready", async () => {
    const { queue, calls } = fakeQueue();
    let adopted = false;
    queue.adoption = async () =>
      adopted
        ? { kind: "passed" }
        : { kind: "failed", reason: "no .fflow", repositories: ["product"] };

    const first = await run([worker()], queue);
    expect(first.outcomes[0]?.kind).toBe("pending");

    adopted = true;
    const second = await run([worker()], queue);
    expect(second.outcomes[0]?.kind).toBe("active");
    expect(calls.reconcile).toEqual([{ active: false }, { active: true }]);
  });

  test("a missing GitHub credential keeps dispatch inactive and shows the next action", async () => {
    const { queue } = fakeQueue();
    const { outcomes } = await run([worker({ githubCredential: "pending" })], queue);
    const outcome = outcomes[0];
    expect(outcome?.kind).toBe("pending");
    if (outcome?.kind !== "pending") throw new Error("expected pending");
    expect(outcome.nextActions).toEqual([
      `GitHub is not authenticated for the runtime account on ${HOSTNAME}: ` +
        describeNextAction(enrollmentNextAction("github", HOSTNAME, false)),
    ]);
  });

  test("a delivered GitHub token not accepted names storing a valid one", async () => {
    const { queue } = fakeQueue();
    const { outcomes } = await run(
      [worker({ githubCredential: "pending", githubDelivered: true })],
      queue,
    );
    const outcome = outcomes[0];
    if (outcome?.kind !== "pending") throw new Error("expected pending");
    expect(outcome.nextActions).toEqual([
      `GitHub is not authenticated for the runtime account on ${HOSTNAME}: ` +
        describeNextAction(enrollmentNextAction("github", HOSTNAME, true)),
    ]);
  });

  test("rerunning with an active agent is a no-op: dispatch stays active and nothing restarts", async () => {
    // The schedule already matches, so the reconcile changes nothing; the stage never reaches
    // Paseo's daemon (it holds no control-plane port), so no agent is disturbed.
    const { queue, calls } = fakeQueue({ changed: false });
    const { outcomes } = await run([worker()], queue);
    expect(outcomes[0]?.kind).toBe("active");
    if (outcomes[0]?.kind === "active") expect(outcomes[0].changed).toBe(false);
    expect(calls.reconcile).toEqual([{ active: true }]);
  });

  test("dispatch not requested actively removes an existing schedule", async () => {
    const { queue, calls } = fakeQueue();
    const { outcomes } = await run([worker({ settings: undefined, releaseHealthy: false })], queue);
    expect(outcomes[0]?.kind).toBe("not_requested");
    expect(calls).toEqual({ adoption: 0, reconcile: [{ active: false }] });
  });

  test("a failed reconcile is reported without stopping the other workers", async () => {
    const { queue } = fakeQueue({ reconcileFails: true });
    const second = worker({
      worker: { key: "builder-2" as HostKey, hostname: "h2" },
      settings: undefined,
    });
    const { outcomes } = await run([worker(), second], queue);
    expect(outcomes.map((outcome) => outcome.kind)).toEqual(["failed", "not_requested"]);
  });

  test("a failed reconcile's next action points at the reason status shows, the trigger's or Paseo's (dispatch §Activation)", async () => {
    const { queue } = fakeQueue({ reconcileFails: true });
    const { outcomes } = await run([worker()], queue);
    expect(outcomes[0]).toEqual({
      ...WORKER,
      kind: "failed",
      summary: `Reconciling dispatch on ${HOSTNAME} failed: paseo schedule create failed`,
      nextAction:
        `Read the dispatch reason \`fffactory status\` shows for ${HOSTNAME}: the foreman's ` +
        "tick timer, a legacy dispatch schedule or skill left over, or Paseo " +
        "(`systemctl status paseo.service`); then rerun `fffactory apply`",
    });
  });

  test.each([
    [
      worker(),
      {
        protocol_version: 1 as const,
        state: "pending" as const,
        blockers: [] as const,
        changed: true,
      },
    ],
    [
      worker({ settings: undefined }),
      {
        protocol_version: 1 as const,
        state: "active" as const,
        blockers: [] as const,
        changed: true,
      },
    ],
  ])(
    "fails closed when the reconciled schedule disagrees with the gated state",
    async (entry, inspection) => {
      const { queue } = fakeQueue();
      queue.reconcileDispatch = async () => ({ kind: "reconciled", changed: true, inspection });

      const { outcomes } = await run([entry], queue);

      expect(outcomes[0]).toMatchObject({
        kind: "failed",
        nextAction: `Compare the dispatch \`fffactory status\` shows for ${HOSTNAME} with factory.json, then rerun \`fffactory apply\``,
      });
    },
  );

  test("a stopped worker is sent nothing and reported stopped (plan-apply §Stopped workers)", async () => {
    const { queue, calls } = fakeQueue();
    const { outcomes } = await run([{ worker: WORKER, stopped: true }, worker()], queue);
    expect(outcomes[0]).toEqual({ ...WORKER, kind: "stopped" });
    expect(calls).toEqual({ adoption: 1, reconcile: [{ active: true }] });
  });

  test("adoption the queue cannot check keeps dispatch inactive", async () => {
    const { queue } = fakeQueue({ adoption: { kind: "unknown", reason: "gh timed out" } });
    const { outcomes } = await run([worker()], queue);
    expect(outcomes[0]?.kind).toBe("pending");
    if (outcomes[0]?.kind === "pending")
      expect(outcomes[0].blocking.map((result) => result.gate)).toEqual(["ffflow_adoption"]);
  });

  test.each<DispatchSkip>([
    {
      reason: "deferred",
      summary: "Paseo maintenance is deferred while agents may be busy",
      nextAction: `Wait until no agent on ${HOSTNAME} is working or needs input, then rerun \`fffactory apply\``,
    },
    {
      reason: "worker_skipped",
      summary: "Offline in the tailnet",
      nextAction:
        "Check that the instance is running and that Tailscale is up on it, then rerun `fffactory apply`.",
    },
    {
      reason: "unreachable",
      summary: "Offline in the tailnet",
      nextAction:
        "Check that the instance is running and that Tailscale is up on it, then rerun `fffactory apply`.",
    },
  ])(
    "a skipped worker ($reason) is sent nothing and reported skipped with its next action",
    async (skip) => {
      const { queue, calls } = fakeQueue();
      const skipped: DispatchWorker = { worker: WORKER, skip };
      const { outcomes } = await run([skipped, worker()], queue);
      expect(outcomes[0]).toEqual({ ...WORKER, kind: "skipped", ...skip });
      // Neither adoption nor the schedule is touched for it: its existing schedule stays as it is.
      // The next worker is still reconciled.
      expect(calls).toEqual({ adoption: 1, reconcile: [{ active: true }] });
      expect(outcomes[1]?.kind).toBe("active");
    },
  );
});

const PRODUCT = "/workspace/repos/product";
const TOOLS = "/workspace/repos/tools";
const DOCS = "/workspace/repos/docs";
const REGISTERED = repositoryRegistration("paseo", [
  { path: PRODUCT, state: "registered" },
  { path: TOOLS, state: "present" },
]);
const UNREGISTERED = repositoryRegistration("paseo", [
  { path: PRODUCT, state: "failed", reason: "registering it as a Paseo project timed out" },
  { path: TOOLS, state: "present" },
  { path: DOCS, state: "failed", reason: "listing Paseo's projects exited with status 1" },
]);

describe("the projection's lanes (dispatch §Activation, §Capacity)", () => {
  test("the foreman's host is sent a projection with its lanes, every gate passing or not", async () => {
    const { queue, sent } = fakeQueue();
    await run(
      [
        worker({ lanes: { epic: 2, issue: 0 } }),
        worker({
          worker: { key: "builder-2" as HostKey, hostname: "fff-abcd1234-builder-2" },
          lanes: { epic: 3, issue: 1 },
          releaseHealthy: false,
        }),
      ],
      queue,
    );
    expect(sent.map(({ active, lanes }) => [active, lanes])).toEqual([
      [true, { epic: 2, issue: 0 }],
      [false, { epic: 3, issue: 1 }],
    ]);
  });

  test("a host dispatch is not requested on is sent the not-requested projection, without lanes", async () => {
    const { queue, sent } = fakeQueue();
    await run([worker({ settings: undefined, lanes: { epic: 2, issue: 1 } })], queue);
    expect(sent.map(({ requested, lanes }) => [requested, lanes])).toEqual([[false, null]]);
  });

  test("a lane-only change reconciles dispatch alone: the projection differs only in its lanes", async () => {
    const { queue, sent, calls } = fakeQueue();
    await run([worker({ lanes: { epic: 1, issue: 1 } })], queue);
    await run([worker({ lanes: { epic: 2, issue: 1 } })], queue);
    const [before, after] = sent;
    expect(after).toEqual({ ...before, lanes: { epic: 2, issue: 1 } } as DispatchProjection);
    expect(calls.reconcile).toEqual([{ active: true }, { active: true }]);
  });
});

describe("the dispatch stage's repository registration (dispatch §Repository registration)", () => {
  test.each([
    ["active", worker()],
    ["pending", worker({ repositorySync: "pending" })],
    ["not_requested", worker({ settings: undefined })],
  ] as const)(
    "a %s outcome carries the registration dispatch reconcile reported, its kind unchanged",
    async (kind, entry) => {
      const { queue } = fakeQueue({ registration: UNREGISTERED });
      const { outcomes } = await run([entry], queue);
      expect(outcomes[0]?.kind).toBe(kind);
      expect(outcomes[0]).toMatchObject({ registration: UNREGISTERED });
    },
  );

  test("an older worker's inspection without one carries none", async () => {
    const { queue } = fakeQueue();
    const { outcomes } = await run([worker({ settings: undefined })], queue);
    expect(outcomes[0]).toEqual({ ...WORKER, kind: "not_requested" });
  });

  test("a schedule that did not reconcile carries none: it fails the worker as before", async () => {
    const { queue } = fakeQueue({ registration: UNREGISTERED, reconcileFails: true });
    const { outcomes } = await run([worker()], queue);
    expect(outcomes[0]?.kind).toBe("failed");
    expect(outcomes[0]).not.toHaveProperty("registration");
  });

  test("a failed checkout is a gap: each unregistered checkout with its reason, then a rerun", async () => {
    const { queue } = fakeQueue({ registration: UNREGISTERED });
    const { outcomes } = await run([worker()], queue);
    expect(registrationGap(outcomes[0] as DispatchOutcome)).toEqual({
      unregistered: [
        `${PRODUCT} is not registered: registering it as a Paseo project timed out`,
        `${DOCS} is not registered: listing Paseo's projects exited with status 1`,
      ],
      nextAction: "Rerun `fffactory apply`",
    });
    expect(REGISTRATION_NEXT_ACTION).toBe("Rerun `fffactory apply`");
  });

  test.each<[string, DispatchOutcome]>([
    [
      "every checkout registered or present",
      { ...WORKER, kind: "not_requested", registration: REGISTERED },
    ],
    [
      "no checkout placed",
      { ...WORKER, kind: "not_requested", registration: repositoryRegistration("paseo", []) },
    ],
    ["no registration reported", { ...WORKER, kind: "not_requested" }],
    [
      "a skipped worker",
      { ...WORKER, kind: "skipped", reason: "worker_skipped", summary: "s", nextAction: "n" },
    ],
    ["a stopped worker", { ...WORKER, kind: "stopped" }],
  ])("%s is no gap", (_, outcome) => {
    expect(registrationGap(outcome)).toBeUndefined();
  });
});
