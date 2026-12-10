import { describe, expect, test } from "bun:test";
import type { ControlPlaneOutcome } from "../../src/application/apply-control-plane";
import type { DispatchOutcome } from "../../src/application/apply-dispatch";
import type { RepositoryOutcome } from "../../src/application/apply-repositories";
import { FOREMAN_INSPECT_TIMEOUT_MS } from "../../src/application/inspect-foreman";
import {
  verifyFactory,
  type VerifyFactoryRequest,
  verifyForeman,
} from "../../src/application/verify-factory";
import type { HostCommandOutcome } from "../../src/application/host-transport";
import {
  FOREMAN_INSPECT_COMMAND,
  type ForemanInspection,
  foremanInspectionJson,
} from "../../src/domain/foreman";
import type { MachineInventory } from "../../src/domain/status";
import type { PeerView } from "../../src/domain/tailnet";
import { fakeTransport, machine, peer, peers, TAG } from "../support/fake-workers";
import type { HostKey } from "../../src/domain/instance";
import type { Verification } from "../../src/domain/readiness";
import { repositoryRegistration } from "../../src/domain/repository-registration";
import type { WorkerIdentity, WorkerOutcome } from "../../src/domain/rollout";

function identity(key: string): WorkerIdentity {
  return { key: key as HostKey, hostname: `fff-abcd1234-${key}` };
}

const VERIFIED: Verification = {
  protocol_version: 1,
  hostname: "fff-abcd1234-builder-1",
  verified_at: "2026-01-01T00:00:00.000Z",
  checks: [],
  enrollment: [{ id: "github", state: "enrolled" }],
};

function installed(key: string): WorkerOutcome {
  return {
    ...identity(key),
    kind: "installed",
    release: "0.3.0",
    verification: VERIFIED,
    delivered: [],
  };
}

function synchronized(key: string): RepositoryOutcome {
  return { ...identity(key), kind: "synchronized", unmanaged: [] };
}

function applied(key: string): ControlPlaneOutcome {
  return { ...identity(key), kind: "applied", live: [], reloaded: false, restarted: false };
}

function activeDispatch(key: string): DispatchOutcome {
  return { ...identity(key), kind: "active", changed: false, gates: [] };
}

function request(overrides: Partial<VerifyFactoryRequest>): VerifyFactoryRequest {
  return {
    workers: [installed("builder-1")],
    repositories: [synchronized("builder-1")],
    controlPlane: [applied("builder-1")],
    dispatch: [activeDispatch("builder-1")],
    ...overrides,
  };
}

describe("end-to-end verification (dispatch §End-to-end verification)", () => {
  test("a fully healthy, dispatching worker verifies the factory ready", () => {
    const verification = verifyFactory(request({}));
    expect(verification.ready).toBe(true);
    const worker = verification.workers[0];
    expect(worker).toMatchObject({
      release: "healthy",
      repositories: "synchronized",
      controlPlane: "applied",
      dispatch: "active",
      ready: true,
    });
  });

  test("a worker whose dispatch is pending is software-ready but the factory is not yet ready", () => {
    const pending: DispatchOutcome = {
      ...identity("builder-1"),
      kind: "pending",
      gates: [],
      blocking: [],
      summary: "Dispatch: pending",
      nextActions: ["enroll GitHub"],
    };
    const verification = verifyFactory(request({ dispatch: [pending] }));
    expect(verification.ready).toBe(false);
    expect(verification.workers[0]?.dispatch).toBe("pending");
    expect(verification.workers[0]?.details).toContain("enroll GitHub");
  });

  test("an unhealthy worker fails the factory verification", () => {
    const failed: WorkerOutcome = {
      ...identity("builder-1"),
      kind: "failed",
      summary: "Verification failed",
      nextAction: "Fix it",
    };
    const verification = verifyFactory(request({ workers: [failed] }));
    expect(verification.ready).toBe(false);
    expect(verification.workers[0]?.release).toBe("unhealthy");
  });

  test("a deferred control plane leaves the factory not ready", () => {
    const deferred: ControlPlaneOutcome = {
      ...identity("builder-1"),
      kind: "deferred",
      pending: ["paseo-package"],
      reloaded: false,
      summary: "Maintenance deferred",
      nextAction: "Close agents",
    };
    const verification = verifyFactory(request({ controlPlane: [deferred] }));
    expect(verification.ready).toBe(false);
    expect(verification.workers[0]?.controlPlane).toBe("deferred");
  });

  test("a worker whose maintenance was deferred stays on its release, named with the deferral's next action, never absent", () => {
    const hostname = "fff-abcd1234-builder-1";
    const close = `Wait until no agent on ${hostname} is working or needs input, then rerun \`fffactory apply\``;
    const deferral = "Paseo maintenance is deferred while agents may be busy";
    const skipped: WorkerOutcome = {
      ...identity("builder-1"),
      kind: "skipped",
      summary: deferral,
      nextAction: close,
    };
    const deferred: ControlPlaneOutcome = {
      ...identity("builder-1"),
      kind: "deferred",
      pending: ["password"],
      reloaded: false,
      summary: "Maintenance (password) was deferred while agents may be busy",
      nextAction: close,
    };
    const dispatch: DispatchOutcome = {
      ...identity("builder-1"),
      kind: "skipped",
      reason: "deferred",
      summary: deferral,
      nextAction: close,
    };
    const verification = verifyFactory(
      request({ workers: [skipped], controlPlane: [deferred], dispatch: [dispatch] }),
    );
    expect(verification.ready).toBe(false);
    expect(verification.workers[0]).toMatchObject({
      release: "skipped",
      controlPlane: "deferred",
      dispatch: "skipped",
      ready: false,
      details: [
        `Release left as is: ${deferral}`,
        "Control plane is deferred",
        "Dispatch left as is",
        close,
      ],
      summary: `${hostname} is not ready: Release left as is: ${deferral}; Control plane is deferred; Dispatch left as is; ${close}`,
    });
  });

  test("an installed worker whose dispatch was skipped names the skip's reason and next action", () => {
    const next =
      "Check that the instance is running and that Tailscale is up on it, then rerun `fffactory apply`.";
    const dispatch: DispatchOutcome = {
      ...identity("builder-1"),
      kind: "skipped",
      reason: "unreachable",
      summary: "Offline in the tailnet",
      nextAction: next,
    };
    const verification = verifyFactory(request({ dispatch: [dispatch] }));
    expect(verification.workers[0]).toMatchObject({
      release: "healthy",
      dispatch: "skipped",
      ready: false,
      details: ["Dispatch left as is: Offline in the tailnet", next],
    });
  });

  test("a stopped worker is reported stopped in every stage and does not hold the factory back (plan-apply §Stopped workers)", () => {
    const stopped = identity("builder-2");
    const verification = verifyFactory({
      workers: [
        installed("builder-1"),
        {
          ...stopped,
          kind: "stopped",
          summary: "Stopped: nothing was sent to it",
          nextAction: "x",
        },
      ],
      repositories: [synchronized("builder-1"), { ...stopped, kind: "stopped" }],
      controlPlane: [applied("builder-1"), { ...stopped, kind: "stopped" }],
      dispatch: [activeDispatch("builder-1"), { ...stopped, kind: "stopped" }],
    });
    expect(verification.ready).toBe(true);
    expect(verification.summary).toBe(
      "The factory is ready: every worker but the 1 stopped is verified end to end",
    );
    expect(verification.workers[1]).toEqual({
      ...stopped,
      release: "stopped",
      repositories: "stopped",
      controlPlane: "stopped",
      dispatch: "stopped",
      ready: false,
      summary: "fff-abcd1234-builder-2 is stopped: nothing was sent to it",
      details: [],
    });
  });

  test("dispatch not requested does not hold the factory back", () => {
    const notRequested: DispatchOutcome = { ...identity("builder-1"), kind: "not_requested" };
    const verification = verifyFactory(request({ dispatch: [notRequested] }));
    expect(verification.ready).toBe(true);
    expect(verification.workers[0]?.dispatch).toBe("not_requested");
  });

  test("a factory that declares no worker is ready, and says so", () => {
    expect(
      verifyFactory({ workers: [], repositories: [], controlPlane: [], dispatch: [] }),
    ).toEqual({
      ready: true,
      workers: [],
      summary: "The factory is ready: it declares no workers",
    });
  });

  test("a worker missing from a later stage is reported unknown, not ready", () => {
    const verification = verifyFactory(
      request({ repositories: [], controlPlane: [], dispatch: [] }),
    );
    expect(verification.ready).toBe(false);
    expect(verification.workers[0]).toMatchObject({
      repositories: "unknown",
      controlPlane: "unknown",
      dispatch: "not_requested",
    });
  });

  test("verifies every declared worker, joining each stage by host", () => {
    const verification = verifyFactory({
      workers: [installed("builder-1"), installed("builder-2")],
      repositories: [synchronized("builder-1"), synchronized("builder-2")],
      controlPlane: [applied("builder-1"), applied("builder-2")],
      dispatch: [activeDispatch("builder-1"), activeDispatch("builder-2")],
    });
    expect(verification.workers.map((worker) => worker.key as string)).toEqual([
      "builder-1",
      "builder-2",
    ]);
    expect(verification.ready).toBe(true);
  });
});

describe("a worker's repository registration in the verification (plan-apply §Apply)", () => {
  const PRODUCT = "/workspace/repos/product";
  const TOOLS = "/workspace/repos/tools";

  test("a failed checkout leaves the worker not ready, naming it and a rerun, its dispatch verdict unchanged", () => {
    const dispatch: DispatchOutcome = {
      ...identity("builder-1"),
      kind: "active",
      changed: false,
      gates: [],
      registration: repositoryRegistration("paseo", [
        { path: PRODUCT, state: "failed", reason: "registering it as a Paseo project timed out" },
        { path: TOOLS, state: "present" },
      ]),
    };
    const verification = verifyFactory(request({ dispatch: [dispatch] }));
    expect(verification.ready).toBe(false);
    expect(verification.summary).toBe("The factory is not ready: 1 of 1 workers need attention");
    expect(verification.workers[0]).toMatchObject({
      release: "healthy",
      repositories: "synchronized",
      controlPlane: "applied",
      dispatch: "active",
      ready: false,
      details: [
        `${PRODUCT} is not registered: registering it as a Paseo project timed out`,
        "Rerun `fffactory apply`",
      ],
    });
  });

  test("a gap on a worker whose dispatch is not requested also leaves it not ready", () => {
    const dispatch: DispatchOutcome = {
      ...identity("builder-1"),
      kind: "not_requested",
      registration: repositoryRegistration("paseo", [
        { path: PRODUCT, state: "failed", reason: "Paseo's project list was invalid" },
      ]),
    };
    const verification = verifyFactory(request({ dispatch: [dispatch] }));
    expect(verification.ready).toBe(false);
    expect(verification.workers[0]?.dispatch).toBe("not_requested");
  });

  test("every checkout registered or present leaves the worker ready, saying nothing more", () => {
    const dispatch: DispatchOutcome = {
      ...identity("builder-1"),
      kind: "active",
      changed: false,
      gates: [],
      registration: repositoryRegistration("paseo", [
        { path: PRODUCT, state: "registered" },
        { path: TOOLS, state: "present" },
      ]),
    };
    const verification = verifyFactory(request({ dispatch: [dispatch] }));
    expect(verification.ready).toBe(true);
    expect(verification.workers[0]?.details).toEqual([]);
  });
});

describe("verifying the foreman (plan and apply §Verifying the foreman)", () => {
  const FOREMAN = "builder-1" as HostKey;
  const WORKERS = [installed("builder-1"), installed("builder-2")];
  const ONLINE = peers(peer("fff-abcd1234-builder-1"), peer("fff-abcd1234-builder-2"));
  const RUNNING: MachineInventory = {
    kind: "machines",
    machines: [machine("builder-1", "running", "i-1"), machine("builder-2", "running", "i-2")],
  };

  function inspectionOf(change: Partial<ForemanInspection> = {}): ForemanInspection {
    return {
      protocol_version: 1,
      hostname: "fff-abcd1234-builder-1",
      service: "active",
      configuration: { state: "read" },
      targets: [
        { key: "builder-1" as HostKey, state: "readable" },
        { key: "builder-2" as HostKey, state: "unknown", reason: "Paseo could not be reached" },
      ],
      ...change,
    };
  }

  const answering = (inspection: ForemanInspection): HostCommandOutcome => ({
    kind: "completed",
    exitCode: 0,
    stdout: foremanInspectionJson(inspection),
  });

  function verify(
    options: {
      readonly answer?: HostCommandOutcome;
      readonly workers?: readonly WorkerOutcome[];
      readonly view?: PeerView;
      readonly inventory?: MachineInventory;
    } = {},
  ) {
    const { transport, calls } = fakeTransport(
      options.answer === undefined ? {} : { "fff-abcd1234-builder-1": options.answer },
    );
    let inventoryReads = 0;
    const result = verifyForeman(
      {
        transport,
        backendPort: "6767",
        machines: async () => {
          inventoryReads += 1;
          return options.inventory ?? RUNNING;
        },
      },
      {
        foreman: FOREMAN,
        workers: options.workers ?? WORKERS,
        view: options.view ?? ONLINE,
        tag: TAG,
      },
    );
    return { result, calls, inventoryReads: () => inventoryReads };
  }

  test("runs host foreman inspect on the foreman's host, and passes when it reads every worker", async () => {
    const all = inspectionOf({
      targets: [
        { key: "builder-1" as HostKey, state: "readable" },
        { key: "builder-2" as HostKey, state: "readable" },
      ],
    });
    const { result, calls, inventoryReads } = verify({ answer: answering(all) });
    const verdict = await result;
    expect(verdict).toMatchObject({
      key: FOREMAN,
      state: "inspected",
      ready: true,
      summary: "The foreman on builder-1 reads every worker",
    });
    expect(
      calls.map(({ worker, command, timeoutMs }) => [worker.hostname, command, timeoutMs]),
    ).toEqual([
      ["fff-abcd1234-builder-1", [...FOREMAN_INSPECT_COMMAND], FOREMAN_INSPECT_TIMEOUT_MS],
    ]);
    // Every target read: EC2 is never asked.
    expect(inventoryReads()).toBe(0);
  });

  test("a target EC2 reports running and the tailnet online that it cannot read fails, naming the grant", async () => {
    const { result, inventoryReads } = verify({ answer: answering(inspectionOf()) });
    const verdict = await result;
    expect(verdict.ready).toBe(false);
    expect(verdict.targets as unknown).toEqual([
      { key: "builder-1", reach: "readable" },
      {
        key: "builder-2",
        reach: "unreadable",
        reason: "Paseo could not be reached",
        presence: { running: true, online: true },
      },
    ]);
    expect(verdict.nextActions as unknown).toEqual([
      {
        keys: ["builder-2"],
        action:
          "Grant the factory's tag (tailscale.tag in factory.json) access to its own hosts on tcp:6767 in the tailnet policy, so the foreman on fff-abcd1234-builder-1 can read their agents, then rerun `fffactory apply`.",
      },
    ]);
    expect(inventoryReads()).toBe(1);
  });

  test.each([
    [
      "stopped",
      {
        inventory: {
          kind: "machines",
          machines: [
            machine("builder-1", "running", "i-1"),
            machine("builder-2", "stopped", "i-2"),
          ],
        } as MachineInventory,
      },
    ],
    [
      "offline",
      {
        view: peers(
          peer("fff-abcd1234-builder-1"),
          peer("fff-abcd1234-builder-2", { online: false }),
        ),
      },
    ],
    [
      "offline, of an EC2 inventory that cannot be read",
      {
        inventory: { kind: "unavailable", reason: "AccessDenied" } as MachineInventory,
        view: peers(
          peer("fff-abcd1234-builder-1"),
          peer("fff-abcd1234-builder-2", { online: false }),
        ),
      },
    ],
  ])("a target it cannot read, %s, is reported unknown and fails nothing", async (_case, given) => {
    const verdict = await verify({ answer: answering(inspectionOf()), ...given }).result;
    expect(verdict.ready).toBe(true);
    expect(verdict.targets?.[1]).toMatchObject({ key: "builder-2", reach: "unknown" });
    expect(verdict.nextActions).toEqual([]);
  });

  test("an EC2 inventory that cannot be read judges by the tailnet: an online target it cannot read fails, naming the grant", async () => {
    const { result, inventoryReads } = verify({
      answer: answering(inspectionOf()),
      inventory: { kind: "unavailable", reason: "AccessDenied" },
    });
    const verdict = await result;
    expect(verdict.ready).toBe(false);
    expect(verdict.targets?.[1] as unknown).toEqual({
      key: "builder-2",
      reach: "unreadable",
      reason: "Paseo could not be reached",
      presence: { running: null, online: true },
    });
    expect(verdict.nextActions.map(({ keys }) => keys) as unknown).toEqual([["builder-2"]]);
    expect(verdict.nextActions[0]?.action).toContain("tcp:6767");
    expect(inventoryReads()).toBe(1);
  });

  test("its host stopped: nothing is checked and nothing fails", async () => {
    const stopped: WorkerOutcome = {
      ...identity("builder-1"),
      kind: "stopped",
      summary: "Stopped: nothing was sent to it",
      nextAction: "Start it",
    };
    const { result, calls } = verify({ workers: [stopped, installed("builder-2")] });
    expect(await result).toMatchObject({ state: "stopped", ready: true });
    expect(calls).toEqual([]);
  });

  test("its host skipped by the workers stage: not inspected, not ready", async () => {
    const skipped: WorkerOutcome = {
      ...identity("builder-1"),
      kind: "skipped",
      summary: "Offline in the tailnet",
      nextAction: "Check that the instance is running",
    };
    const { result, calls } = verify({ workers: [skipped, installed("builder-2")] });
    expect(await result).toMatchObject({ state: "not_inspected", ready: false, nextActions: [] });
    expect(calls).toEqual([]);
  });

  test("its host no longer located in the tailnet: not inspected, in the tailnet's words", async () => {
    const { result, calls } = verify({
      view: peers(
        peer("fff-abcd1234-builder-1", { online: false }),
        peer("fff-abcd1234-builder-2"),
      ),
    });
    const verdict = await result;
    expect(verdict).toMatchObject({
      state: "not_inspected",
      ready: false,
      summary: "The foreman could not be inspected: Offline in the tailnet",
    });
    expect(verdict.nextActions as unknown).toEqual([
      {
        keys: ["builder-1"],
        action:
          "Check that the instance is running and that Tailscale is up on it, then rerun `fffactory apply`.",
      },
    ]);
    expect(calls).toEqual([]);
  });

  test.each([
    ["the connection failing", undefined, "the connection timed out"],
    [
      "a non-zero exit",
      { kind: "completed", exitCode: 1, stdout: "" },
      "the foreman's inspection exited with status 1",
    ],
    [
      "an answer that is not the document",
      { kind: "completed", exitCode: 0, stdout: "{}" },
      "its answer is not a foreman inspection: protocol_version must be an integer",
    ],
    [
      "an answer for another host",
      {
        kind: "completed",
        exitCode: 0,
        stdout: foremanInspectionJson({ ...inspectionOf(), hostname: "elsewhere" }),
      },
      "its answer is for another host",
    ],
  ] as const)(
    "an inspection not had, by %s, fails it with its reason, then a rerun",
    async (_case, answer, reason) => {
      const verdict = await verify(answer === undefined ? {} : { answer }).result;
      expect(verdict).toMatchObject({
        state: "not_inspected",
        ready: false,
        summary: `The foreman could not be inspected: ${reason}`,
        nextActions: [{ keys: ["builder-1"], action: "Rerun `fffactory apply`" }],
      });
    },
  );

  test("the factory is not ready while the foreman is not, and ready with it otherwise", async () => {
    const failing = await verify({ answer: answering(inspectionOf()) }).result;
    const base = request({
      workers: WORKERS,
      repositories: [synchronized("builder-1"), synchronized("builder-2")],
      controlPlane: [applied("builder-1"), applied("builder-2")],
      dispatch: [activeDispatch("builder-1"), activeDispatch("builder-2")],
    });
    const notReady = verifyFactory({ ...base, foreman: failing });
    expect(notReady.ready).toBe(false);
    expect(notReady.foreman).toBe(failing);
    expect(notReady.summary).toBe("The factory is not ready: the foreman needs attention");
    const unhealthy = verifyFactory({
      ...base,
      workers: [
        installed("builder-1"),
        {
          ...identity("builder-2"),
          kind: "failed",
          summary: "x",
          nextAction: "y",
        } as WorkerOutcome,
      ],
      foreman: failing,
    });
    expect(unhealthy.summary).toBe(
      "The factory is not ready: 1 of 2 workers and the foreman need attention",
    );
    const passing = { ...failing, ready: true };
    expect(verifyFactory({ ...base, foreman: passing })).toMatchObject({
      ready: true,
      summary: "The factory is ready: every worker is verified end to end",
    });
    // Its host skipped, the foreman not inspected: the host's skip says it, not the foreman.
    const skippedHost: WorkerOutcome = {
      ...identity("builder-1"),
      kind: "skipped",
      summary: "Offline in the tailnet",
      nextAction: "Check that the instance is running",
    };
    const skippedForeman = await verify({ workers: [skippedHost, installed("builder-2")] }).result;
    expect(
      verifyFactory({
        ...base,
        workers: [skippedHost, installed("builder-2")],
        foreman: skippedForeman,
      }),
    ).toMatchObject({
      ready: false,
      summary: "The factory is not ready: 1 of 2 workers need attention",
    });
    // No foreman placed: nothing is checked, and the verdict has none.
    expect(verifyFactory(base).foreman).toBeUndefined();
  });
});
