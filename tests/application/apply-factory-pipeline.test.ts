/**
 * The full apply pipeline wired into applyFactory: workers → repositories → control-plane →
 * dispatch → end-to-end verify (docs/specs/dispatch.md). The control-plane stage is independent;
 * the dispatch stages run when the workflow-queue port is also wired.
 */
import { describe, expect, test } from "bun:test";
import { applyFactory, type FactoryApplyRequest } from "../../src/application/apply-factory";
import type { ControlPlane } from "../../src/application/control-plane";
import type { WorkflowAdoption, WorkflowQueue } from "../../src/application/workflow-queue";
import type { Approval } from "../../src/application/approval";
import { factoryStatus } from "../../src/application/status";
import { statusTerraform } from "../support/fake-provisioner";
import { planFactory } from "../../src/application/plan-factory";
import {
  controlPlaneProjection,
  type HostProjection,
  hostProjection,
  hostProjectionJson,
  parseHostProjection,
} from "../../src/domain/host-projection";
import type { HostInspection } from "../../src/domain/host-protocol";
import type { FactoryInstance, HostKey, SecretReference } from "../../src/domain/instance";
import type { PlanReview } from "../../src/domain/plan";
import {
  type DispatchProjection,
  dispatchProjection,
  notRequestedDispatchProjection,
} from "../../src/domain/dispatch-projection";
import { OUTDATED_AGENTS } from "../../src/domain/control-plane";
import { replaceOutdatedWorker } from "../../src/domain/worker-lifecycle";
import { sha256Text } from "../../src/infrastructure/release-tarball";
import { fakeCallerIdentity } from "../support/doctor-fakes";
import {
  agentsIn,
  fakeControlPlane,
  fakeWorkflowQueue as fakeQueue,
} from "../support/fake-control-plane";
import {
  appliedRecord,
  fakeMachineInventory,
  inspection,
  installableWorker,
  machine,
  peer,
  peers,
  verification,
} from "../support/fake-workers";
import {
  ARCHIVE,
  archiving,
  currentWorker,
  declaring,
  FACTORY,
  NOW,
  factory,
  PASEO_PASSWORD_ARN,
  planRequest,
  RELEASE,
  requestingDispatch,
  WORKER_TAG,
  workerFleet,
} from "../support/factory-world";

/**
 * An enrolled worker fleet: builder-1 installs with every account enrolled, and already runs the
 * pinned release holding `held`, the host projection factory.json gives it by default.
 */
function enrolledFleet(held: HostInspection = currentWorker("builder-1")) {
  const name = `${FACTORY}-builder-1`;
  const worker = installableWorker(
    appliedRecord(name, "0.3.0", { verification: verification(name, "enrolled") }),
    { inspection: held },
  );
  return { ...workerFleet(["builder-1"], { [name]: worker }), worker };
}

const B1 = `${FACTORY}-builder-1`;
/** The workers stage's skip of a worker whose Paseo maintenance it deferred. */
const DEFERRED = "Paseo maintenance is deferred while agents may be busy";
const WAIT_FOR_AGENTS = `Wait until no agent on ${B1} is working or needs input, then rerun \`fffactory apply\``;

function staleFleet() {
  const name = `${FACTORY}-builder-1`;
  return workerFleet(["builder-1"], {
    [name]: installableWorker(appliedRecord(name), {
      inspection: inspection(
        name,
        {
          release: { state: "active", version: "0.2.0", sha256: "c".repeat(64) },
        },
        "0.2.0",
      ),
    }),
  });
}

function approval(...answers: boolean[]): Approval {
  const queue = [...answers];
  return { approve: async () => queue.shift() ?? true };
}

function pipeline(
  instance: FactoryInstance,
  ports: { controlPlane: ControlPlane; workflowQueue?: WorkflowQueue },
  fleet: ReturnType<typeof workerFleet> = enrolledFleet(),
) {
  const world = factory({ hosts: ["builder-1"], workers: fleet });
  const deps = {
    ...world.deps,
    approval: approval(true),
    interrupted: () => false,
    ...ports,
  };
  const { now: _now, ...base } = planRequest();
  const request: FactoryApplyRequest = {
    ...base,
    instance,
    host: "operator-laptop",
    clock: () => new Date(NOW.getTime() + 1000),
  };
  return { deps, request, fleet, world };
}

describe("apply's full pipeline (dispatch §Requested versus active, §End-to-end verification)", () => {
  test("installs, synchronizes, reconciles the control plane, activates dispatch, and verifies ready", async () => {
    const { controlPlane } = fakeControlPlane("healthy", agentsIn());
    const { queue, reconcile } = fakeQueue({ changed: true });
    const {
      deps,
      request,
      world: { lockStore },
    } = pipeline(requestingDispatch(), {
      controlPlane,
      workflowQueue: queue,
    });
    const result = await applyFactory(deps, request);
    if (result.kind !== "applied") throw new Error(`expected applied, got ${result.kind}`);
    expect(result.workers.map((w) => w.kind)).toEqual(["installed"]);
    expect(result.repositories?.map((r) => r.kind)).toEqual(["synchronized"]);
    expect(result.controlPlane?.map((c) => c.kind)).toEqual(["applied"]);
    expect(result.dispatch?.map((d) => d.kind)).toEqual(["active"]);
    expect(reconcile).toEqual([true]);
    expect(result.verification?.ready).toBe(true);
    expect(lockStore.operationWrites.at(-1)).toMatchObject({
      status: "succeeded",
      stages: expect.arrayContaining([
        { name: "dispatch", status: "active" },
        { name: "verification", status: "verified" },
      ]),
      dispatch: [{ status: "active", blockers: [] }],
      verification: { ready: true, workers: [{ dispatch: "active", ready: true }] },
    });
  });

  test("a failing gate (FFFlow adoption) keeps dispatch pending and the factory not ready", async () => {
    const { controlPlane } = fakeControlPlane("healthy", agentsIn());
    const { queue, reconcile } = fakeQueue({
      adoption: { kind: "failed", reason: "no .ffflow", repositories: ["product"] },
    });
    const {
      deps,
      request,
      world: { lockStore },
    } = pipeline(requestingDispatch(), {
      controlPlane,
      workflowQueue: queue,
    });
    const result = await applyFactory(deps, request);
    if (result.kind !== "applied") throw new Error("expected applied");
    expect(result.dispatch?.[0]?.kind).toBe("pending");
    // Kept inactive: the reconcile was asked for false.
    expect(reconcile).toEqual([false]);
    expect(result.verification?.ready).toBe(false);
    expect(lockStore.operationWrites.at(-1)).toMatchObject({
      status: "partial",
      stages: expect.arrayContaining([
        { name: "dispatch", status: "pending" },
        { name: "verification", status: "pending" },
      ]),
      dispatch: [{ status: "pending", blockers: ["ffflow_adoption"] }],
      verification: { ready: false, workers: [{ dispatch: "pending", ready: false }] },
    });
  });

  test("a delivered GitHub token not accepted blocks dispatch with storing a valid one, never a login", async () => {
    const { controlPlane } = fakeControlPlane("healthy", agentsIn());
    const { queue, reconcile } = fakeQueue({ changed: true });
    const github =
      "arn:aws:secretsmanager:eu-west-2:123456789012:secret:fff-abcd1234/github-token-AbCdEf" as SecretReference;
    const fleet = workerFleet(["builder-1"], {
      [B1]: installableWorker(
        appliedRecord(B1, "0.3.0", {
          verification: verification(B1, "enrolled", {
            enrollment: [
              { id: "github", state: "pending" },
              { id: "openai", state: "enrolled" },
              { id: "anthropic", state: "enrolled" },
            ],
          }),
        }),
        { inspection: currentWorker("builder-1") },
      ),
    });
    const instance = { ...requestingDispatch(), credentials: { github_token_secret: github } };
    const { deps, request } = pipeline(instance, { controlPlane, workflowQueue: queue }, fleet);
    const result = await applyFactory(deps, request);
    if (result.kind !== "applied") throw new Error(`expected applied, got ${result.kind}`);
    expect(result.workers).toMatchObject([{ kind: "installed", delivered: ["github"] }]);
    const dispatch = result.dispatch?.[0];
    if (dispatch?.kind !== "pending") throw new Error("expected dispatch pending");
    expect(reconcile).toEqual([false]);
    expect(dispatch.nextActions).toEqual([
      `GitHub is not authenticated for the runtime account on ${B1}: Replace the GitHub token, ` +
        `which ${B1} did not accept: run \`fffactory secret set github-token\`, then \`fffactory apply\``,
    ]);
  });

  test("a failed dispatch reconciliation fails the recorded dispatch and verification stages", async () => {
    const { controlPlane } = fakeControlPlane("healthy", agentsIn());
    const { queue } = fakeQueue({ failure: "enabling the tick timer exited 1" });
    const {
      deps,
      request,
      world: { lockStore },
    } = pipeline(requestingDispatch(), {
      controlPlane,
      workflowQueue: queue,
    });
    const result = await applyFactory(deps, request);
    if (result.kind !== "applied") throw new Error("expected applied result");
    expect(result.dispatch?.[0]?.kind).toBe("failed");
    expect(lockStore.operationWrites.at(-1)).toMatchObject({
      status: "failed",
      stages: expect.arrayContaining([
        { name: "dispatch", status: "failed" },
        { name: "verification", status: "failed" },
      ]),
    });
  });

  test("rerunning with a busy agent is a no-op for Paseo and the agent", async () => {
    const { controlPlane, calls } = fakeControlPlane("healthy", agentsIn("working"));
    const { queue } = fakeQueue({ changed: false });
    const { deps, request } = pipeline(requestingDispatch(), {
      controlPlane,
      workflowQueue: queue,
    });
    const result = await applyFactory(deps, request);
    if (result.kind !== "applied") throw new Error("expected applied");
    expect(result.dispatch?.[0]?.kind).toBe("active");
    if (result.dispatch?.[0]?.kind === "active") expect(result.dispatch[0].changed).toBe(false);
    // Only the health probe runs; no Paseo CLI or lifecycle action touches the busy agent.
    expect(calls).toEqual(["health"]);
  });

  test("maintenance is detected before activation, so a busy agent leaves the old release complete", async () => {
    const { controlPlane, calls } = fakeControlPlane("healthy", agentsIn("working"));
    const { queue, reconcile, adoptions } = fakeQueue();
    const {
      deps,
      request,
      fleet,
      world: { lockStore },
    } = pipeline(requestingDispatch(), { controlPlane, workflowQueue: queue }, staleFleet());
    const result = await applyFactory(deps, request);
    if (result.kind !== "applied") throw new Error(`expected applied, got ${result.kind}`);
    expect(result.workers[0]?.kind).toBe("skipped");
    expect(result.controlPlane?.[0]?.kind).toBe("deferred");
    expect(calls).toEqual(["agents"]);
    expect(fleet.transport.calls.some((call) => call.command[0] === "dd")).toBe(false);
    expect(
      fleet.transport.calls.some(
        (call) => call.command[0] === "sudo" && !call.command.includes("repositories"),
      ),
    ).toBe(false);
    // Deferred, not unreachable (#134): dispatch sends the worker nothing, so its existing
    // trigger stays as it is, and the deferral's next action is the one named.
    expect(result.dispatch).toEqual([
      {
        key: "builder-1" as HostKey,
        hostname: B1,
        kind: "skipped",
        reason: "deferred",
        summary: DEFERRED,
        nextAction: WAIT_FOR_AGENTS,
      },
    ]);
    expect(adoptions.count).toBe(0);
    expect(reconcile).toEqual([]);
    expect(result.verification?.workers).toMatchObject([
      { release: "skipped", controlPlane: "deferred", dispatch: "skipped", ready: false },
    ]);
    const verified = result.verification?.workers[0];
    expect(verified?.details).toContain(`Release left as is: ${DEFERRED}`);
    expect(verified?.details).toContain(WAIT_FOR_AGENTS);
    expect(verified?.summary).not.toContain("absent");
    expect(lockStore.operationWrites.at(-1)).toMatchObject({
      status: "partial",
      failure: null,
      stages: expect.arrayContaining([
        { name: "control-plane", status: "deferred" },
        { name: "dispatch", status: "pending" },
        { name: "verification", status: "pending" },
      ]),
      control_plane: [
        {
          key: "builder-1",
          hostname: "fff-abcd1234-builder-1",
          status: "deferred",
          summary: `Maintenance (paseo-package, service-definition, listen-address, password) was deferred while 1 agent is working on ${B1}; it stays on its complete current release`,
        },
      ],
      dispatch: [{ key: "builder-1", status: "skipped", blockers: [], summary: DEFERRED }],
      verification: { ready: false, workers: [{ release: "skipped", dispatch: "skipped" }] },
    });
  });

  test("runs and records Paseo reconciliation without requiring the dispatch stage", async () => {
    const { controlPlane, calls } = fakeControlPlane("healthy", agentsIn());
    const {
      deps,
      request,
      world: { lockStore },
    } = pipeline(declaring("builder-1"), { controlPlane });
    const result = await applyFactory(deps, request);
    if (result.kind !== "applied") throw new Error(`expected applied, got ${result.kind}`);
    expect(result.controlPlane?.map((outcome) => outcome.kind)).toEqual(["applied"]);
    expect(result.dispatch).toBeUndefined();
    expect(calls).toContain("health");
    expect(lockStore.operationWrites.at(-1)).toMatchObject({
      stages: expect.arrayContaining([{ name: "control-plane", status: "reconciled" }]),
      control_plane: [
        {
          key: "builder-1",
          hostname: "fff-abcd1234-builder-1",
          status: "applied",
          summary: null,
        },
      ],
    });
  });

  test("a failed Paseo install fails the recorded operation", async () => {
    const control = fakeControlPlane("unhealthy", agentsIn());
    control.controlPlane.install = async () => {
      control.calls.push("install");
      return { kind: "failed", reason: "setup exited 1" };
    };
    const {
      deps,
      request,
      world: { lockStore },
    } = pipeline(declaring("builder-1"), { controlPlane: control.controlPlane }, staleFleet());
    const result = await applyFactory(deps, request);
    if (result.kind !== "applied") throw new Error(`expected applied result, got ${result.kind}`);
    expect(result.controlPlane?.[0]?.kind).toBe("failed");
    expect(lockStore.operationWrites.at(-1)).toMatchObject({
      status: "failed",
      failure: "control-plane builder-1: Paseo installation failed: setup exited 1",
      stages: expect.arrayContaining([{ name: "control-plane", status: "failed" }]),
    });
  });

  test("a later idle apply completes previously deferred maintenance", async () => {
    const { controlPlane, calls } = fakeControlPlane("healthy", agentsIn());
    const { queue } = fakeQueue();
    const { deps, request, fleet } = pipeline(
      requestingDispatch(),
      { controlPlane, workflowQueue: queue },
      staleFleet(),
    );
    const result = await applyFactory(deps, request);
    if (result.kind !== "applied") throw new Error(`expected applied, got ${result.kind}`);
    expect(result.workers[0]?.kind).toBe("installed");
    expect(result.controlPlane?.[0]?.kind).toBe("applied");
    expect(calls).toEqual(["agents", "agents", "install", "restart", "health"]);
    expect(fleet.transport.calls.some((call) => call.command[0] === "dd")).toBe(true);
  });

  test("a worker with only finished agents gets its maintenance: the release activates and Paseo restarts", async () => {
    // The busy rule (#92): finished, failed and stopped agents never defer maintenance.
    const { controlPlane, calls } = fakeControlPlane(
      "healthy",
      agentsIn("finished", "finished", "failed", "stopped"),
    );
    const { queue } = fakeQueue();
    const { deps, request, fleet } = pipeline(
      requestingDispatch(),
      { controlPlane, workflowQueue: queue },
      staleFleet(),
    );
    const result = await applyFactory(deps, request);
    if (result.kind !== "applied") throw new Error(`expected applied, got ${result.kind}`);
    expect(result.workers[0]?.kind).toBe("installed");
    expect(result.controlPlane?.[0]).toMatchObject({ kind: "applied", restarted: true });
    expect(calls).toEqual(["agents", "agents", "install", "restart", "health"]);
    expect(fleet.transport.calls.some((call) => call.command[0] === "dd")).toBe(true);
  });

  test("a worker on a release from before agent states defers, every stage naming its replacement", async () => {
    const { controlPlane, calls } = fakeControlPlane("healthy", { kind: "outdated" });
    const { queue, reconcile } = fakeQueue();
    const { deps, request, fleet } = pipeline(
      requestingDispatch(),
      { controlPlane, workflowQueue: queue },
      staleFleet(),
    );
    const result = await applyFactory(deps, request);
    if (result.kind !== "applied") throw new Error(`expected applied, got ${result.kind}`);
    const replace = replaceOutdatedWorker({ key: "builder-1" as HostKey, hostname: B1 });
    expect(calls).toEqual(["agents"]);
    expect(fleet.transport.calls.some((call) => call.command[0] === "dd")).toBe(false);
    expect(result.workers[0]).toMatchObject({
      kind: "skipped",
      summary: DEFERRED,
      nextAction: replace,
    });
    expect(result.controlPlane?.[0]).toMatchObject({
      kind: "deferred",
      summary: `Maintenance (paseo-package, service-definition, listen-address, password) was deferred while agents may be busy on ${B1} (${OUTDATED_AGENTS}); it stays on its complete current release`,
      nextAction: replace,
    });
    expect(result.dispatch).toMatchObject([
      { kind: "skipped", reason: "deferred", summary: DEFERRED, nextAction: replace },
    ]);
    expect(reconcile).toEqual([]);
  });

  test("unknown activity defers before activation just like busy activity", async () => {
    const { controlPlane, calls } = fakeControlPlane("unreachable", {
      kind: "unknown",
      reason: "activity endpoint did not answer",
    });
    const { queue, reconcile } = fakeQueue();
    const {
      deps,
      request,
      fleet,
      world: { lockStore },
    } = pipeline(requestingDispatch(), { controlPlane, workflowQueue: queue }, staleFleet());
    const result = await applyFactory(deps, request);
    if (result.kind !== "applied") throw new Error(`expected applied, got ${result.kind}`);
    expect(result.workers[0]?.kind).toBe("skipped");
    expect(result.controlPlane?.[0]?.kind).toBe("deferred");
    expect(calls).toEqual(["agents"]);
    expect(fleet.transport.calls.some((call) => call.command[0] === "dd")).toBe(false);
    expect(result.dispatch).toMatchObject([{ kind: "skipped", reason: "deferred" }]);
    expect(reconcile).toEqual([]);
    expect(result.verification?.workers).toMatchObject([{ release: "skipped" }]);
    expect(lockStore.operationWrites.at(-1)).toMatchObject({ status: "partial", failure: null });
  });

  test("a deferred worker's dispatch skip names the deferral, even when no worker executable skipped it first", async () => {
    const { controlPlane } = fakeControlPlane("healthy", agentsIn("working"));
    const { queue, reconcile } = fakeQueue();
    const { deps, request } = pipeline(
      requestingDispatch(),
      { controlPlane, workflowQueue: queue },
      staleFleet(),
    );
    const result = await applyFactory(
      { ...deps, assets: { ...deps.assets, workerRelease: async () => undefined } },
      request,
    );
    if (result.kind !== "applied") throw new Error(`expected applied, got ${result.kind}`);
    expect(result.workers[0]).toMatchObject({
      kind: "skipped",
      summary: expect.stringContaining("no worker executable"),
    });
    expect(result.controlPlane?.[0]?.kind).toBe("deferred");
    // The reason and its words come from the one deferral, never mixed with the workers stage's.
    expect(result.dispatch).toEqual([
      {
        key: "builder-1" as HostKey,
        hostname: B1,
        kind: "skipped",
        reason: "deferred",
        summary: DEFERRED,
        nextAction: WAIT_FOR_AGENTS,
      },
    ]);
    expect(reconcile).toEqual([]);
  });

  test("an offline worker the workers stage skipped is sent nothing by dispatch, and is not a failure", async () => {
    const { controlPlane, calls } = fakeControlPlane("healthy", agentsIn());
    const { queue, reconcile, adoptions } = fakeQueue();
    const offline = workerFleet(["builder-1"], {}, () =>
      peers(peer(B1, { tags: [WORKER_TAG], online: false })),
    );
    const {
      deps,
      request,
      world: { lockStore },
    } = pipeline(requestingDispatch(), { controlPlane, workflowQueue: queue }, offline);
    const result = await applyFactory(deps, request);
    if (result.kind !== "applied") throw new Error(`expected applied, got ${result.kind}`);
    const skipped = result.workers[0];
    if (skipped?.kind !== "skipped") throw new Error(`expected skipped, got ${skipped?.kind}`);
    expect(skipped.summary).toBe("Offline in the tailnet");
    // The workers stage's skip, carried as it is: its reason and next action, never "unreachable".
    expect(result.dispatch).toEqual([
      {
        key: "builder-1" as HostKey,
        hostname: B1,
        kind: "skipped",
        reason: "worker_skipped",
        summary: skipped.summary,
        nextAction: skipped.nextAction,
      },
    ]);
    expect(adoptions.count).toBe(0);
    expect(reconcile).toEqual([]);
    expect(calls).toEqual([]);
    const verified = result.verification?.workers[0];
    expect(verified).toMatchObject({ release: "skipped", dispatch: "skipped", ready: false });
    expect(verified?.details).toContain("Release left as is: Offline in the tailnet");
    expect(verified?.details).toContain(skipped.nextAction);
    expect(verified?.summary).not.toContain("absent");
    expect(lockStore.operationWrites.at(-1)).toMatchObject({
      status: "partial",
      failure: null,
      stages: expect.arrayContaining([
        { name: "dispatch", status: "pending" },
        { name: "verification", status: "pending" },
      ]),
      dispatch: [{ status: "skipped", summary: "Offline in the tailnet" }],
    });
  });

  test("an installed worker that went offline before dispatch is skipped as unreachable, not failed", async () => {
    const { controlPlane } = fakeControlPlane("healthy", agentsIn());
    const { queue, reconcile } = fakeQueue();
    const worker = installableWorker(
      appliedRecord(B1, "0.3.0", { verification: verification(B1, "enrolled") }),
      { inspection: currentWorker("builder-1") },
    );
    // Online until the worker has received its projection, offline from then on.
    const fleet = workerFleet(["builder-1"], { [B1]: worker }, () =>
      peers(peer(B1, { tags: [WORKER_TAG], online: worker.projections.length === 0 })),
    );
    const {
      deps,
      request,
      world: { lockStore },
    } = pipeline(requestingDispatch(), { controlPlane, workflowQueue: queue }, fleet);
    const result = await applyFactory(deps, request);
    if (result.kind !== "applied") throw new Error(`expected applied, got ${result.kind}`);
    expect(result.workers.map((outcome) => outcome.kind)).toEqual(["installed"]);
    expect(result.dispatch).toEqual([
      {
        key: "builder-1" as HostKey,
        hostname: B1,
        kind: "skipped",
        reason: "unreachable",
        summary: "Offline in the tailnet",
        nextAction:
          "Check that the instance is running and that Tailscale is up on it, then rerun `fffactory apply`.",
      },
    ]);
    expect(reconcile).toEqual([]);
    expect(result.verification?.workers).toMatchObject([
      { release: "healthy", dispatch: "skipped", ready: false },
    ]);
    expect(result.verification?.workers[0]?.details).toContain(
      "Dispatch left as is: Offline in the tailnet",
    );
    expect(lockStore.operationWrites.at(-1)).toMatchObject({ status: "partial", failure: null });
  });

  test("dispatch is requested on the foreman's host alone; every other host's trigger is stopped (foreman §Placement)", async () => {
    const { controlPlane } = fakeControlPlane("healthy", agentsIn());
    const { queue } = fakeQueue({ changed: true });
    const projections: DispatchProjection[] = [];
    const recording: WorkflowQueue = {
      ...queue,
      reconcileDispatch: async (worker, projection) => {
        projections.push(projection);
        return queue.reconcileDispatch(worker, projection);
      },
    };
    const B2 = `${FACTORY}-builder-2`;
    const enrolled = (name: string, key: string) =>
      installableWorker(
        appliedRecord(name, "0.3.0", { verification: verification(name, "enrolled") }),
        {
          inspection: currentWorker(key),
        },
      );
    const fleet = workerFleet(["builder-1", "builder-2"], {
      [B1]: enrolled(B1, "builder-1"),
      [B2]: enrolled(B2, "builder-2"),
    });
    const world = factory({ hosts: ["builder-1", "builder-2"], workers: fleet });
    const base = requestingDispatch("builder-2");
    const instance: FactoryInstance = {
      ...base,
      hosts: [
        // builder-1's own lanes reach no projection: dispatch is not requested there.
        ...(declaring("builder-1").hosts ?? []),
        ...(base.hosts ?? []).map((host) => ({ ...host, lanes: { epic: 2, issue: 0 } })),
      ],
    };
    const { now: _now, ...request } = planRequest();
    const result = await applyFactory(
      {
        ...world.deps,
        approval: approval(true),
        interrupted: () => false,
        controlPlane,
        workflowQueue: recording,
      },
      {
        ...request,
        instance,
        host: "operator-laptop",
        clock: () => new Date(NOW.getTime() + 1000),
      },
    );
    if (result.kind !== "applied") throw new Error(`expected applied, got ${result.kind}`);
    expect(result.dispatch?.map((d): string[] => [d.key, d.kind])).toEqual([
      ["builder-1", "not_requested"],
      ["builder-2", "active"],
    ]);
    expect(projections).toEqual([
      notRequestedDispatchProjection(B1),
      dispatchProjection(B2, true, true, []),
    ]);
  });

  test("a stopped worker is sent nothing by any stage, and the factory is ready without it (plan-apply §Stopped workers)", async () => {
    const { controlPlane } = fakeControlPlane("healthy", agentsIn());
    const { queue, reconcile, adoptions } = fakeQueue({ changed: true });
    const B2 = `${FACTORY}-builder-2`;
    const enrolled = installableWorker(
      appliedRecord(B1, "0.3.0", { verification: verification(B1, "enrolled") }),
      { inspection: currentWorker("builder-1") },
    );
    // Just stopped: the tailnet may still show the device online for a while.
    const fleet = workerFleet(["builder-1", "builder-2"], { [B1]: enrolled });
    fleet.machines.inventory = {
      kind: "machines",
      machines: [machine("builder-1"), machine("builder-2", "stopped", "i-0000000000000000b")],
    };
    const world = factory({ hosts: ["builder-1", "builder-2"], workers: fleet });
    const shown: PlanReview[] = [];
    const deps = {
      ...world.deps,
      approval: {
        approve: async (review: PlanReview) => {
          shown.push(review);
          return true;
        },
      },
      interrupted: () => false,
      controlPlane,
      workflowQueue: queue,
    };
    const base = requestingDispatch();
    const instance: FactoryInstance = {
      ...base,
      hosts: [...(base.hosts ?? []), ...(declaring("builder-2").hosts ?? [])],
    };
    const { now: _now, ...request } = planRequest();
    const result = await applyFactory(deps, {
      ...request,
      instance,
      host: "operator-laptop",
      clock: () => new Date(NOW.getTime() + 1000),
    });
    if (result.kind !== "applied") throw new Error(`expected applied, got ${result.kind}`);
    // Every stage the plan shows for the stopped worker is skipped, not left out.
    const keys = ["builder-1", "builder-2"];
    expect(shown[0]).toMatchObject({
      kind: "factory",
      workers: keys.map((key) => ({ key })),
      repositories: keys.map((key) => ({ key })),
      controlPlane: keys.map((key) => ({ key })),
      dispatch: keys.map((key) => ({ key })),
      stopped: ["builder-2"],
    });
    expect(result.workers.map((w) => w.kind)).toEqual(["installed", "stopped"]);
    expect(result.repositories?.map((r) => r.kind)).toEqual(["synchronized", "stopped"]);
    expect(result.controlPlane?.map((c) => c.kind)).toEqual(["applied", "stopped"]);
    expect(result.dispatch?.map((d) => d.kind)).toEqual(["active", "stopped"]);
    expect(result.verification).toMatchObject({
      ready: true,
      summary: "The factory is ready: every worker but the 1 stopped is verified end to end",
    });
    // Nothing reached builder-2: no SSH, no Paseo, no dispatch.
    expect(fleet.transport.calls.map(({ worker }) => worker.hostname)).not.toContain(B2);
    expect(reconcile).toEqual([true]);
    expect(adoptions.count).toBe(1);
    expect(world.lockStore.operationWrites.at(-1)).toMatchObject({
      status: "succeeded",
      failure: null,
      stages: expect.arrayContaining([
        { name: "workers", status: "installed" },
        { name: "repositories", status: "synchronized" },
        { name: "control-plane", status: "reconciled" },
        { name: "dispatch", status: "active" },
        { name: "verification", status: "verified" },
      ]),
      workers: [{ status: "installed" }, { status: "stopped" }],
      repositories: [{ status: "synchronized" }, { status: "stopped" }],
      control_plane: [{ status: "applied" }, { status: "stopped" }],
      dispatch: [{ status: "active" }, { status: "stopped" }],
      verification: {
        ready: true,
        workers: [
          { ready: true },
          { release: "stopped", repositories: "stopped", dispatch: "stopped", ready: false },
        ],
      },
    });
  });

  test("dispatch not requested does not block a ready factory", async () => {
    const { controlPlane } = fakeControlPlane("healthy", agentsIn());
    const { queue } = fakeQueue();
    const base = declaring("builder-1");
    const instance: FactoryInstance = {
      ...base,
      hosts: (base.hosts ?? []).map((host) => ({ ...host })),
    };
    const { deps, request } = pipeline(instance, { controlPlane, workflowQueue: queue });
    const result = await applyFactory(deps, request);
    if (result.kind !== "applied") throw new Error("expected applied");
    expect(result.dispatch?.[0]?.kind).toBe("not_requested");
    expect(result.verification?.ready).toBe(true);
  });
});

describe("a lane change on the foreman's host (dispatch §Capacity, foreman §Placement)", () => {
  test("changing only lanes plans no Paseo change and changes the host projection in its foreman targets alone; apply reconciles dispatch with them", async () => {
    const { controlPlane } = fakeControlPlane("healthy", agentsIn());
    const { queue } = fakeQueue({ changed: true });
    const projections: DispatchProjection[] = [];
    const recording: WorkflowQueue = {
      ...queue,
      reconcileDispatch: async (worker, projection) => {
        projections.push(projection);
        return queue.reconcileDispatch(worker, projection);
      },
    };
    const instance = requestingDispatch();
    const relaned: FactoryInstance = {
      ...instance,
      hosts: (instance.hosts ?? []).map((host) => ({ ...host, lanes: { epic: 2, issue: 1 } })),
    };
    const fleet = enrolledFleet();
    const { deps, request, world } = pipeline(
      instance,
      { controlPlane, workflowQueue: recording },
      fleet,
    );
    const first = await applyFactory(deps, request);
    if (first.kind !== "applied") throw new Error(`expected applied, got ${first.kind}`);

    // 1. The plan of the new lanes: infrastructure and Paseo unchanged, and the review's dispatch
    // carries them.
    const planned = await planFactory(
      world.deps,
      planRequest({
        instance: relaned,
        now: new Date(NOW.getTime() + 2000),
        randomBytes: (count) => new Uint8Array(count).fill(4),
      }),
    );
    if (planned.kind !== "planned") throw new Error(`expected planned, got ${planned.kind}`);
    expect(planned.saved.changes).toEqual([]);
    expect(planned.saved.control_plane).toMatchObject([{ key: "builder-1", changes: [] }]);
    expect(planned.review.dispatch).toMatchObject([
      { key: "builder-1", requested: true, lanes: { epic: 2, issue: 1 } },
    ]);

    // 2. Applied, the host projection the workers stage sends differs from the one held only in
    // its foreman targets' lanes (foreman §What the foreman is told), never its control-plane
    // part; the dispatch projection, which carries no lanes, is the same.
    const second = await applyFactory(deps, { ...request, instance: relaned });
    if (second.kind !== "applied") throw new Error(`expected applied, got ${second.kind}`);
    expect(second.dispatch?.map((d) => d.kind)).toEqual(["active"]);
    const [held, resent] = fleet.worker.projections.map((text): HostProjection => {
      const parsed = parseHostProjection(text);
      if (!parsed.ok) throw new Error("expected a host projection");
      return parsed.document;
    });
    if (held?.foreman === undefined || resent === undefined)
      throw new Error("expected the foreman's host's projections");
    expect(controlPlaneProjection(resent)).toEqual(controlPlaneProjection(held));
    expect(resent).toEqual({
      ...held,
      foreman: {
        dispatch: held.foreman.dispatch,
        repositories: held.foreman.repositories,
        targets: held.foreman.targets.map((target) => ({
          ...target,
          lanes: { epic: 2, issue: 1 },
        })),
      },
    });
    const [before, after] = projections;
    expect(after).toEqual(before as DispatchProjection);
  });
});

describe("a password-bearing host (host protocol §The host projection, #132)", () => {
  /** factory.json declaring builder-1 with its Paseo password reference. */
  const PASSWORD_BEARING = declaring({
    key: "builder-1",
    paseo_password_secret: PASEO_PASSWORD_ARN,
  });

  test("host apply and the Paseo install get the projection with its secret reference, so the rerun's plan and status find it current", async () => {
    const { controlPlane, installed } = fakeControlPlane("healthy", agentsIn());
    // The worker starts holding the projection the 0.0.1 workers stage sent, without the
    // reference, so this apply has a drifted configuration to replace and must send one.
    const fleet = enrolledFleet(currentWorker("builder-1", null));
    const { deps, request, world } = pipeline(PASSWORD_BEARING, { controlPlane }, fleet);
    const applied = await applyFactory(deps, request);
    if (applied.kind !== "applied") throw new Error(`expected applied, got ${applied.kind}`);
    expect(applied.workers.map((worker) => worker.kind)).toEqual(["installed"]);

    // 1. The workers stage streamed the canonical projection, reference included.
    const sent = hostProjectionJson(
      hostProjection(FACTORY, "builder-1" as HostKey, RELEASE, PASEO_PASSWORD_ARN),
    );
    expect(fleet.worker.projections).toEqual([sent]);

    // 2. The control-plane stage installed Paseo from that same projection.
    expect(installed.map(hostProjectionJson)).toEqual([sent]);

    // 3. Planning again finds no control-plane change for the host.
    const replanned = await planFactory(
      world.deps,
      planRequest({ instance: PASSWORD_BEARING, now: new Date(NOW.getTime() + 2000) }),
    );
    if (replanned.kind !== "planned") throw new Error(`expected planned, got ${replanned.kind}`);
    expect(replanned.saved.control_plane).toMatchObject([{ key: "builder-1", changes: [] }]);

    // 4. Status finds the host configuration the one factory.json projects.
    const status = await factoryStatus(
      {
        identity: fakeCallerIdentity().identity,
        machines: fakeMachineInventory({ kind: "machines", machines: [machine("builder-1")] })
          .machines,
        peers: fleet.tailnet.tailnet,
        transport: fleet.transport.transport,
        controlPlane: undefined,
        sha256: sha256Text,
        ...statusTerraform(),
      },
      { instance: PASSWORD_BEARING, credentials: request.credentials, running: request.release },
    );
    if (status.kind !== "report") throw new Error(`expected a report, got ${status.kind}`);
    expect(status.report.workers).toMatchObject([
      { key: "builder-1", status: "ready", configuration: sha256Text(sent) },
    ]);
  });
});

describe("a host delivered credential references (control plane §Planned state, D3)", () => {
  const GITHUB_TOKEN_ARN =
    "arn:aws:secretsmanager:eu-west-2:123456789012:secret:fff-abcd1234/github-token-AbCdEf" as SecretReference;
  const ROTATED_ARN =
    "arn:aws:secretsmanager:eu-west-2:123456789012:secret:fff-abcd1234/github-token-2-AbCdEf" as SecretReference;
  /** factory.json declaring builder-1 with its Paseo password, delivered `credentials`. */
  function delivering(credentials: FactoryInstance["credentials"]): FactoryInstance {
    return {
      ...declaring({ key: "builder-1", paseo_password_secret: PASEO_PASSWORD_ARN }),
      credentials,
    };
  }

  test("adding, changing or removing a reference plans no Paseo change, and apply delivers it", async () => {
    const { controlPlane, installed } = fakeControlPlane("healthy", agentsIn());
    // The worker holds the projection a release from before credential references sent.
    const fleet = enrolledFleet(currentWorker("builder-1", PASEO_PASSWORD_ARN));
    const instance = delivering({ github_token_secret: GITHUB_TOKEN_ARN });
    const { deps, request, world } = pipeline(instance, { controlPlane }, fleet);
    const plan = async (planned: FactoryInstance, offset: number) => {
      const result = await planFactory(
        world.deps,
        planRequest({
          instance: planned,
          now: new Date(NOW.getTime() + offset),
          randomBytes: (count) => new Uint8Array(count).fill(offset / 500),
        }),
      );
      if (result.kind !== "planned") throw new Error(`expected planned, got ${result.kind}`);
      return result.saved.control_plane;
    };

    // 1. Adding a reference plans no Paseo change on the worker from before.
    expect(await plan(instance, 500)).toMatchObject([{ key: "builder-1", changes: [] }]);

    const applied = await applyFactory(deps, request);
    if (applied.kind !== "applied") throw new Error(`expected applied, got ${applied.kind}`);

    // 2. The workers stage streamed the projection with the delivered reference.
    const sent = hostProjectionJson(
      hostProjection(FACTORY, "builder-1" as HostKey, RELEASE, PASEO_PASSWORD_ARN, {
        github_token_secret: GITHUB_TOKEN_ARN,
      }),
    );
    expect(fleet.worker.projections).toEqual([sent]);
    expect(installed.map(hostProjectionJson).every((text) => text === sent)).toBe(true);

    // 3. Unchanged, changed or removed, the reference plans no Paseo change.
    for (const [planned, offset] of [
      [instance, 2000],
      [delivering({ github_token_secret: ROTATED_ARN }), 3000],
      [delivering({ openai_api_key_secret: ROTATED_ARN }), 4000],
      [declaring({ key: "builder-1", paseo_password_secret: PASEO_PASSWORD_ARN }), 5000],
    ] as const)
      expect(await plan(planned, offset)).toMatchObject([{ key: "builder-1", changes: [] }]);

    // 4. Status finds the delivered projection current, and a changed reference not yet applied.
    const status = async (judged: FactoryInstance) => {
      const report = await factoryStatus(
        {
          identity: fakeCallerIdentity().identity,
          machines: fakeMachineInventory({ kind: "machines", machines: [machine("builder-1")] })
            .machines,
          peers: fleet.tailnet.tailnet,
          transport: fleet.transport.transport,
          controlPlane: undefined,
          sha256: sha256Text,
          ...statusTerraform(),
        },
        { instance: judged, credentials: request.credentials, running: request.release },
      );
      if (report.kind !== "report") throw new Error(`expected a report, got ${report.kind}`);
      return report.report.workers[0];
    };
    expect(await status(instance)).toMatchObject({ status: "ready" });
    expect(await status(delivering({ github_token_secret: ROTATED_ARN }))).toMatchObject({
      status: "not_ready",
    });
  });
});

describe("a factory with the log archive (host protocol §The host projection, worker log archive S3)", () => {
  const ARCHIVE_SETTINGS = { bucket: ARCHIVE, region: "eu-west-2" };

  test("toggling the archive plans a host install, never a Paseo change, and apply delivers it", async () => {
    const { controlPlane, installed } = fakeControlPlane("healthy", agentsIn());
    // The worker holds the projection from before the archive was enabled.
    const fleet = enrolledFleet(currentWorker("builder-1", PASEO_PASSWORD_ARN));
    const instance = archiving({ key: "builder-1", paseo_password_secret: PASEO_PASSWORD_ARN });
    const plain = declaring({ key: "builder-1", paseo_password_secret: PASEO_PASSWORD_ARN });
    const { deps, request, world } = pipeline(instance, { controlPlane }, fleet);
    const plan = async (planned: FactoryInstance, offset: number) => {
      const result = await planFactory(
        world.deps,
        planRequest({
          instance: planned,
          now: new Date(NOW.getTime() + offset),
          randomBytes: (count) => new Uint8Array(count).fill(offset / 500),
        }),
      );
      if (result.kind !== "planned") throw new Error(`expected planned, got ${result.kind}`);
      return result.saved.control_plane;
    };
    const status = async (judged: FactoryInstance) => {
      const report = await factoryStatus(
        {
          identity: fakeCallerIdentity().identity,
          machines: fakeMachineInventory({ kind: "machines", machines: [machine("builder-1")] })
            .machines,
          peers: fleet.tailnet.tailnet,
          transport: fleet.transport.transport,
          controlPlane: undefined,
          sha256: sha256Text,
          ...statusTerraform(),
        },
        { instance: judged, credentials: request.credentials, running: request.release },
      );
      if (report.kind !== "report") throw new Error(`expected a report, got ${report.kind}`);
      return report.report.workers[0];
    };

    // 1. Enabling the archive: the worker's configuration is pending, Paseo unchanged.
    expect(await status(instance)).toMatchObject({ status: "not_ready" });
    expect(await plan(instance, 500)).toMatchObject([{ key: "builder-1", changes: [] }]);

    const applied = await applyFactory(deps, request);
    if (applied.kind !== "applied") throw new Error(`expected applied, got ${applied.kind}`);

    // 2. The workers stage streamed the projection carrying the archive.
    const sent = hostProjectionJson(
      hostProjection(
        FACTORY,
        "builder-1" as HostKey,
        RELEASE,
        PASEO_PASSWORD_ARN,
        undefined,
        ARCHIVE_SETTINGS,
      ),
    );
    expect(fleet.worker.projections).toEqual([sent]);
    expect(installed.map(hostProjectionJson).every((text) => text === sent)).toBe(true);

    // 3. Applied, the archive is current; disabling it again plans no Paseo change either, and
    // status sees it as a configuration to deliver.
    expect(await status(instance)).toMatchObject({ status: "ready" });
    for (const [planned, offset] of [
      [instance, 2000],
      [plain, 3000],
    ] as const)
      expect(await plan(planned, offset)).toMatchObject([{ key: "builder-1", changes: [] }]);
    expect(await status(plain)).toMatchObject({ status: "not_ready" });
  });
});

describe("verifying the foreman's reach (plan-apply §Verifying the foreman)", () => {
  /** builder-1, the foreman's host, whose foreman reads its targets as `unreadable` says. */
  function foremanFleet(unreadableTargets: Readonly<Record<string, string>> = {}) {
    const name = `${FACTORY}-builder-1`;
    const worker = installableWorker(
      appliedRecord(name, "0.3.0", { verification: verification(name, "enrolled") }),
      { inspection: currentWorker("builder-1"), unreadableTargets },
    );
    return workerFleet(["builder-1"], { [name]: worker });
  }

  test("runs host foreman inspect on the foreman's host after dispatch, and records its verdict", async () => {
    const fleet = foremanFleet();
    const {
      deps,
      request,
      world: { lockStore },
    } = pipeline(
      requestingDispatch(),
      {
        controlPlane: fakeControlPlane("healthy", agentsIn()).controlPlane,
        workflowQueue: fakeQueue({ changed: true }).queue,
      },
      fleet,
    );
    const result = await applyFactory(deps, request);
    if (result.kind !== "applied") throw new Error(`expected applied, got ${result.kind}`);
    expect(result.verification?.foreman).toMatchObject({
      key: "builder-1",
      state: "inspected",
      ready: true,
      targets: [{ key: "builder-1", reach: "readable" }],
    });
    expect(result.verification?.ready).toBe(true);
    const inspections = fleet.transport.calls.filter(({ command }) => command.includes("foreman"));
    expect(inspections.map(({ worker, command }) => [worker.hostname, command])).toEqual([
      [B1, ["/opt/fffactory/current/bin/fffactory", "host", "foreman", "inspect", "--json"]],
    ]);
    // Every target read: EC2 was read once, for the stopped workers, never again.
    expect(fleet.machines.reads).toBe(1);
    expect(lockStore.operationWrites.at(-1)).toMatchObject({
      status: "succeeded",
      verification: { ready: true, foreman: { key: "builder-1", ready: true } },
    });
  });

  test("a running, online worker it cannot read leaves the apply partial, naming the grant", async () => {
    const fleet = foremanFleet({ "builder-1": "Paseo could not be reached" });
    fleet.machines.inventory = { kind: "machines", machines: [machine("builder-1", "running")] };
    const {
      deps,
      request,
      world: { lockStore },
    } = pipeline(
      requestingDispatch(),
      {
        controlPlane: fakeControlPlane("healthy", agentsIn()).controlPlane,
        workflowQueue: fakeQueue({ changed: true }).queue,
      },
      fleet,
    );
    const result = await applyFactory(deps, request);
    if (result.kind !== "applied") throw new Error(`expected applied, got ${result.kind}`);
    expect(result.verification).toMatchObject({
      ready: false,
      summary: "The factory is not ready: the foreman needs attention",
      foreman: {
        ready: false,
        targets: [{ key: "builder-1", reach: "unreadable", reason: "Paseo could not be reached" }],
        nextActions: [{ keys: ["builder-1"], action: expect.stringContaining("tcp:6767") }],
      },
    });
    // Once for the stopped workers, once more for the target it did not read.
    expect(fleet.machines.reads).toBe(2);
    expect(lockStore.operationWrites.at(-1)).toMatchObject({
      status: "partial",
      stages: expect.arrayContaining([{ name: "verification", status: "pending" }]),
    });
  });

  test("without a foreman placed, nothing of it is checked", async () => {
    const fleet = foremanFleet();
    const { deps, request } = pipeline(
      declaring("builder-1"),
      {
        controlPlane: fakeControlPlane("healthy", agentsIn()).controlPlane,
        workflowQueue: fakeQueue({ changed: true }).queue,
      },
      fleet,
    );
    const result = await applyFactory(deps, request);
    if (result.kind !== "applied") throw new Error(`expected applied, got ${result.kind}`);
    expect(result.verification?.foreman).toBeUndefined();
    expect(fleet.transport.calls.some(({ command }) => command.includes("foreman"))).toBe(false);
  });
});

describe("a foreman's host placing no repository (dispatch §Gate matrix, plan-apply §Apply)", () => {
  const B2 = `${FACTORY}-builder-2`;

  /** The foreman on builder-1, which places nothing; builder-2 alone places `product`. */
  function foremanPlacingNothing(): FactoryInstance {
    const base = requestingDispatch("builder-1");
    return {
      ...base,
      hosts: [
        ...(declaring("builder-1").hosts ?? []),
        ...(declaring("builder-2").hosts ?? []).map((host) => ({
          ...host,
          repositories: ["product"],
        })),
      ],
    };
  }

  /**
   * Apply over both enrolled workers, the queue answering `adoption` and recording which host it
   * was asked of.
   */
  async function applied(adoption: WorkflowAdoption) {
    const { controlPlane } = fakeControlPlane("healthy", agentsIn());
    const { queue } = fakeQueue({ changed: true, adoption });
    const askedOf: string[] = [];
    const recording: WorkflowQueue = {
      ...queue,
      adoption: async (worker) => {
        askedOf.push(worker.hostname);
        return queue.adoption(worker);
      },
    };
    const enrolled = (name: string, key: string) =>
      installableWorker(
        appliedRecord(name, "0.3.0", { verification: verification(name, "enrolled") }),
        { inspection: currentWorker(key) },
      );
    const fleet = workerFleet(["builder-1", "builder-2"], {
      [B1]: enrolled(B1, "builder-1"),
      [B2]: enrolled(B2, "builder-2"),
    });
    const world = factory({ hosts: ["builder-1", "builder-2"], workers: fleet });
    const { now: _now, ...request } = planRequest();
    const result = await applyFactory(
      {
        ...world.deps,
        approval: approval(true),
        interrupted: () => false,
        controlPlane,
        workflowQueue: recording,
      },
      {
        ...request,
        instance: foremanPlacingNothing(),
        host: "operator-laptop",
        clock: () => new Date(NOW.getTime() + 1000),
      },
    );
    if (result.kind !== "applied") throw new Error(`expected applied, got ${result.kind}`);
    // The manifest the repository stage streamed the foreman's host places nothing.
    const manifests = fleet.transport.calls.filter(
      ({ worker, command }) => worker.hostname === B1 && command.includes("repositories"),
    );
    const manifest = JSON.parse(new TextDecoder().decode(manifests[0]?.stdin));
    expect(manifest).toMatchObject({ repositories: {}, repository_sets: { placed: [] } });
    return { result, askedOf, lockStore: world.lockStore };
  }

  test("is synchronized, and once every repository on any worker passes adoption its dispatch becomes active", async () => {
    const { result, askedOf } = await applied({ kind: "passed" });
    expect(result.repositories?.map((r): string[] => [r.key, r.kind])).toEqual([
      ["builder-1", "synchronized"],
      ["builder-2", "synchronized"],
    ]);
    expect(result.dispatch?.map((d): string[] => [d.key, d.kind])).toEqual([
      ["builder-1", "active"],
      ["builder-2", "not_requested"],
    ]);
    // Adoption is the foreman's host's check alone, for every placed repository.
    expect(askedOf).toEqual([B1]);
    expect(result.verification?.ready).toBe(true);
  });

  test("a repository placed only on another worker failing adoption holds the foreman's dispatch pending, naming the repository", async () => {
    const { result, askedOf, lockStore } = await applied({
      kind: "failed",
      reason: "a placed repository is not FFFlow-adopted",
      repositories: ["product"],
    });
    expect(askedOf).toEqual([B1]);
    const [foreman, other] = result.dispatch ?? [];
    expect(other).toMatchObject({ key: "builder-2", kind: "not_requested" });
    if (foreman?.kind !== "pending") throw new Error("expected the foreman's dispatch pending");
    expect(foreman.blocking.map(({ gate, summary }) => [gate, summary])).toEqual([
      ["ffflow_adoption", "Repository product does not pass FFFlow adoption"],
    ]);
    expect(foreman.nextActions).toEqual([
      "Repository product does not pass FFFlow adoption: Adopt FFFlow (`.ffflow/config.yaml`) on product, then rerun `fffactory apply`",
    ]);
    expect(result.verification?.ready).toBe(false);
    expect(lockStore.operationWrites.at(-1)).toMatchObject({
      status: "partial",
      dispatch: [
        { key: "builder-1", status: "pending", blockers: ["ffflow_adoption"] },
        { key: "builder-2", status: "not_requested" },
      ],
    });
  });
});
