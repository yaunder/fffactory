/**
 * The host protocol's contract: one set of fixtures, produced by the worker side and read by the
 * CLI side (but `work-before-archive.json`, `dispatch-before-registration.json` and
 * `foreman-before-tick.json`, documents without a field the worker side now writes, read only; the
 * TODO at `HOST_PROTOCOL_VERSION`), and four, `dispatch-not-requested.json`,
 * `projection-log-archive.json`, `projection-foreman.json` and `projection-public-foreman.json`,
 * produced by the CLI side and read by the worker side. A change that breaks either side against the fixtures breaks the protocol.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspectForeman } from "../../src/application/inspect-foreman";
import { inspectWork } from "../../src/application/inspect-work";
import { inspectWorker } from "../../src/application/inspect-worker";
import {
  activityJson,
  parseActivityDocument,
  workerActivity,
} from "../../src/domain/control-plane";
import {
  dispatchInspectionJson,
  dispatchProjection,
  dispatchProjectionJson,
  notRequestedDispatchProjection,
  parseDispatchInspection,
  parseDispatchProjection,
} from "../../src/domain/dispatch-projection";
import {
  type ConfiguredTarget,
  FOREMAN_CONFIGURATION,
  FOREMAN_INSPECT_COMMAND,
  type ForemanConfiguration,
  foremanConfigurationText,
  foremanInspectionJson,
  parseForemanInspection,
} from "../../src/domain/foreman";
import { FOREMAN_TICK_STATE, LAST_TICK, lastTickJson } from "../../src/domain/foreman-tick";
import { foremanConfigurationOf } from "../../src/domain/foreman-installation";
import type { WorkerRuns } from "../../src/domain/run";
import { workerForemanInspector } from "../../src/host/foreman-inspect";
import { systemClock } from "../../src/host/clock";
import {
  controlPlaneProjection,
  hostProjectionJson,
  parseHostProjection,
  projectHosts,
} from "../../src/domain/host-projection";
import {
  HOST_PROTOCOL_VERSION,
  hostInspectionJson,
  INSPECT_COMMAND,
  parseHostInspection,
  WORKER_PATHS,
} from "../../src/domain/host-protocol";
import { hostApplyJson, parseHostApply, readActivation } from "../../src/domain/installation";
import type {
  FactoryId,
  FactoryInstance,
  HostKey,
  Release,
  Repository,
  SecretReference,
} from "../../src/domain/instance";
import { enrollmentReport, parseVerification, verificationJson } from "../../src/domain/readiness";
import {
  REPOSITORY_MANIFEST_PATH,
  repositoryManifest,
  repositoryManifestJson,
} from "../../src/domain/repository-placement";
import { activationOutcome } from "../../src/domain/rollout";
import { inspectionVerdict } from "../../src/domain/status";
import { resolveWorker } from "../../src/domain/tailnet";
import {
  INSPECT_WORK_COMMAND,
  parseWorkInspection,
  workFindings,
  workInspectionJson,
} from "../../src/domain/work-inspection";
import { workerApplier } from "../../src/host/apply";
import { workerControlPlane } from "../../src/host/control-plane";
import { workerDispatch } from "../../src/host/dispatch";
import { workerInspector } from "../../src/host/inspect";
import { flockExclusive } from "../../src/host/install-lock";
import { workerVerifier } from "../../src/host/verify";
import { workerWork } from "../../src/host/work";
import type { ProcessRunner } from "../../src/infrastructure/local-tool-probe";
import { sha256Text } from "../../src/infrastructure/release-tarball";
import { ffflowGithubWorkflowQueue } from "../../src/infrastructure/ffflow-github-workflow-queue";
import { paseoControlPlane } from "../../src/infrastructure/paseo-control-plane";
import { readTarget } from "../support/fake-dispatch-target";
import { fakeTransport, peer, TAG } from "../support/fake-workers";
import {
  applyingSystem,
  DORMANT_TIMER,
  HOST_CONFIGURATION_SHA256,
  installedTools,
  SCENARIOS,
  system,
  systemctl,
  unpackedWorker,
  WORKER_HOSTNAME,
} from "./worker-scenarios";
import { archivingWorker, gitWorld, unresolvedWorker } from "./work-scenarios";

const FIXTURES = join(import.meta.dir, "fixtures");

function fixture(name: string): Promise<string> {
  return Bun.file(join(FIXTURES, name)).text();
}

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "fffactory-worker-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("host inspect, worker side", () => {
  for (const scenario of SCENARIOS)
    test(`produces ${scenario.fixture} for ${scenario.description}`, async () => {
      const document = await workerInspector(await scenario.build(root)).inspect();
      expect(`${hostInspectionJson(document)}\n`).toBe(await fixture(scenario.fixture));
    });
});

describe("host inspect, CLI side", () => {
  for (const scenario of SCENARIOS)
    test(`reads ${scenario.fixture} without losing anything`, async () => {
      const text = await fixture(scenario.fixture);
      const parsed = parseHostInspection(text);
      if (!parsed.ok) throw new Error(`rejected: ${JSON.stringify(parsed)}`);
      expect(`${hostInspectionJson(parsed.inspection)}\n`).toBe(text);
    });

  test("reads each fixture as the worker's answer over the transport", async () => {
    const resolution = resolveWorker([peer(WORKER_HOSTNAME)], WORKER_HOSTNAME, TAG);
    if (resolution.kind !== "found") throw new Error("not found");
    const expected = {
      hostname: WORKER_HOSTNAME,
      release: "0.3.0",
      running: "0.3.0",
      configurationSha256: HOST_CONFIGURATION_SHA256,
      delivered: [],
    };
    const verdicts: Record<string, unknown> = {};
    for (const { fixture: name } of SCENARIOS) {
      const stdout = await fixture(name);
      const { transport, calls } = fakeTransport({
        [WORKER_HOSTNAME]: { kind: "completed", exitCode: 0, stdout },
      });
      const inspection = await inspectWorker(transport, resolution.worker);
      expect(calls.map((call) => call.command)).toEqual([[...INSPECT_COMMAND]]);
      const { verdict, release, configuration, installation } = inspectionVerdict(
        inspection,
        expected,
      );
      verdicts[name] = {
        release,
        configuration,
        installation,
        status: verdict.status,
        summary: verdict.summary,
      };
    }
    expect(verdicts).toEqual({
      "inspect-ready.json": {
        release: "0.3.0",
        configuration: HOST_CONFIGURATION_SHA256,
        installation: "succeeded",
        status: "not_ready",
        summary:
          "Software ready on release 0.3.0; enrollment pending: GitHub, OpenAI Codex, Claude Code",
      },
      "inspect-credentials.json": {
        release: "0.3.0",
        configuration: "0483f3ed80f40341536db0dda462383c77df787a8058e23cb50e86a5c74a617b",
        installation: "succeeded",
        status: "not_ready",
        summary: "Its host configuration is not the one factory.json projects for it",
      },
      "inspect-failed-install.json": {
        release: "0.3.0",
        configuration: HOST_CONFIGURATION_SHA256,
        installation: "failed",
        status: "not_ready",
        summary: "Its install of release 0.3.0 failed at step harness",
      },
      "inspect-no-release.json": {
        release: "none",
        configuration: "none",
        installation: "none",
        status: "not_ready",
        summary: "No release is active",
      },
      "inspect-damaged.json": {
        release: "broken",
        configuration: "unreadable",
        installation: "unreadable",
        status: "not_ready",
        summary: "Its bootstrap has not finished",
      },
    });
  });

  test("the worker speaks the version the CLI reads, and the CLI rejects any other major", async () => {
    const text = await fixture("inspect-ready.json");
    const document = JSON.parse(text);
    expect(document.protocol_version).toBe(HOST_PROTOCOL_VERSION);
    for (const version of [HOST_PROTOCOL_VERSION + 1, 0, 99])
      expect(
        parseHostInspection(JSON.stringify({ ...document, protocol_version: version })),
      ).toEqual({ ok: false, kind: "unsupported_version", version });
  });

  test("a worker holding credential references reports its control-plane part apart (D3)", async () => {
    const parsed = parseHostInspection(await fixture("inspect-credentials.json"));
    expect(parsed.ok && parsed.inspection.configuration).toEqual({
      state: "present",
      sha256: "0483f3ed80f40341536db0dda462383c77df787a8058e23cb50e86a5c74a617b",
      control_plane_sha256: HOST_CONFIGURATION_SHA256,
    });
  });

  test("a worker from before installs were recorded reports none", async () => {
    const { installation: _, ...older } = JSON.parse(await fixture("inspect-no-release.json"));
    const parsed = parseHostInspection(JSON.stringify(older));
    expect(parsed.ok && parsed.inspection.installation).toEqual({ state: "none" });
  });

  test("an addition within the major version is ignored", async () => {
    const document = JSON.parse(await fixture("inspect-ready.json"));
    const extended = {
      ...document,
      repositories: [],
      evidence: { ...document.evidence, kernel: "6.1" },
      installation: { ...document.installation, duration_ms: 1200 },
      release: { ...document.release, activated_at: "2026-09-30T12:00:00Z" },
    };
    const parsed = parseHostInspection(JSON.stringify(extended));
    expect(parsed.ok && hostInspectionJson(parsed.inspection)).toBe(
      (await fixture("inspect-ready.json")).trimEnd(),
    );
  });
});

/** What `host apply` answers, and how the CLI reads each answer for builder-1 on 0.3.0. */
const APPLY_SCENARIOS = [
  {
    fixture: "apply-succeeded.json",
    description: "an install whose steps and checks all pass, GitHub alone enrolled",
    exitCode: 0,
    build: async (root: string) => {
      await unpackedWorker(root);
      return installedTools();
    },
    hold: false,
  },
  {
    fixture: "apply-failed.json",
    description: "an install whose harness step fails",
    exitCode: 1,
    build: async (root: string) => {
      await unpackedWorker(root);
      return installedTools(["harness"]);
    },
    hold: false,
  },
  {
    fixture: "apply-busy.json",
    description: "an install refused while another holds the install lock",
    exitCode: 1,
    build: async (root: string) => {
      await unpackedWorker(root);
      return installedTools();
    },
    hold: true,
  },
] as const;

const WORKER = { key: "builder-1" as HostKey, hostname: WORKER_HOSTNAME };
const THEN = ", then rerun `fffactory apply`.";

describe("host apply and host verify, worker side", () => {
  for (const scenario of APPLY_SCENARIOS)
    test(`host apply produces ${scenario.fixture} for ${scenario.description}`, async () => {
      const run = await scenario.build(root);
      const system = applyingSystem(root, run);
      const held = scenario.hold
        ? await flockExclusive(join(root, "/run/fffactory-host-apply.lock"))
        : undefined;
      try {
        const result = await workerApplier(system, workerVerifier(system)).apply();
        expect(`${hostApplyJson(result)}\n`).toBe(await fixture(scenario.fixture));
      } finally {
        held?.release();
      }
    });

  test("host verify produces verify-pending.json for a worker with GitHub alone enrolled", async () => {
    await unpackedWorker(root);
    const verification = await workerVerifier(applyingSystem(root, installedTools())).verify();
    expect(`${verificationJson(verification)}\n`).toBe(await fixture("verify-pending.json"));
  });
});

describe("host apply and host verify, CLI side", () => {
  test("reads each apply fixture back without losing anything", async () => {
    for (const { fixture: name } of APPLY_SCENARIOS) {
      const text = await fixture(name);
      const parsed = parseHostApply(text);
      if (!parsed.ok) throw new Error(`rejected ${name}: ${JSON.stringify(parsed)}`);
      expect(`${hostApplyJson(parsed.document)}\n`).toBe(text);
    }
  });

  test("reads each activator answer into the worker's outcome", async () => {
    const outcomes: Record<string, unknown> = {};
    for (const { fixture: name, exitCode } of APPLY_SCENARIOS) {
      const outcome = activationOutcome(
        WORKER,
        "0.3.0",
        readActivation(exitCode, await fixture(name)),
        [],
      );
      outcomes[name] =
        outcome.kind === "installed"
          ? {
              kind: outcome.kind,
              release: outcome.release,
              enrollment: enrollmentReport(outcome.verification, WORKER.hostname, []).map(
                ({ id, state }) => `${id}:${state}`,
              ),
            }
          : outcome;
    }
    expect(outcomes).toEqual({
      "apply-succeeded.json": {
        kind: "installed",
        release: "0.3.0",
        enrollment: ["github:enrolled", "openai:pending", "anthropic:pending"],
      },
      "apply-failed.json": {
        ...WORKER,
        kind: "failed",
        summary: "Step harness failed: exited with status 1; release 0.3.0 is active but unhealthy",
        nextAction:
          `Read its output with \`tailscale ssh fffactory-admin@${WORKER_HOSTNAME} cat /var/log/fffactory/harness.log\` ` +
          `and fix the cause; the steps are idempotent, so rerunning repairs the worker${THEN}`,
      },
      "apply-busy.json": {
        ...WORKER,
        kind: "skipped",
        summary: `An install is still running on ${WORKER_HOSTNAME}`,
        nextAction: `Wait for it to finish (\`fffactory status\` shows when it has)${THEN}`,
      },
    });
  });

  test("reads the verify fixture back without losing anything", async () => {
    const text = await fixture("verify-pending.json");
    const parsed = parseVerification(text);
    if (!parsed.ok) throw new Error(`rejected: ${JSON.stringify(parsed)}`);
    expect(`${verificationJson(parsed.document)}\n`).toBe(text);
    expect(
      enrollmentReport(parsed.document, WORKER_HOSTNAME, []).map(
        ({ id, state }) => `${id}:${state}`,
      ),
    ).toEqual(["github:enrolled", "openai:pending", "anthropic:pending"]);
  });
});

describe("host work inspect, both sides", () => {
  test("the worker produces work-unresolved.json byte for byte for the reviewer's worker", async () => {
    // Synchronized, then an untracked file in the checkout and a Paseo worktree's commit
    // pushed nowhere: real Git, read as the runtime account would.
    const world = await gitWorld();
    try {
      await unresolvedWorker(world);
      const document = await workerWork(world.system()).inspectWork();
      expect(`${workInspectionJson(document)}\n`).toBe(await fixture("work-unresolved.json"));
    } finally {
      await world.remove();
    }
  });

  test("the CLI reads it back without loss, over the transport, into a refused terminate", async () => {
    const text = await fixture("work-unresolved.json");
    const parsed = parseWorkInspection(text);
    if (!parsed.ok) throw new Error(`rejected: ${JSON.stringify(parsed)}`);
    expect(`${workInspectionJson(parsed.document)}\n`).toBe(text);
    const resolution = resolveWorker([peer(WORKER_HOSTNAME)], WORKER_HOSTNAME, TAG);
    if (resolution.kind !== "found") throw new Error("not found");
    const transport = fakeTransport({
      [WORKER_HOSTNAME]: { kind: "completed", exitCode: 0, stdout: text },
    });
    const observation = await inspectWork(transport.transport, resolution.worker);
    expect(observation).toEqual({ kind: "inspected", inspection: parsed.document });
    expect(transport.calls.map(({ command }) => command)).toEqual([[...INSPECT_WORK_COMMAND]]);
    if (observation.kind !== "inspected") throw new Error("not inspected");
    expect(workFindings(observation.inspection, ["acme/widget"])).toEqual({
      unresolved: [
        "/workspace/repos/acme/widget: 1 commit on local branches not on any remote (epic/5)",
        "/workspace/repos/acme/widget (branch main): 1 untracked file",
        "/home/factory/.paseo/worktrees/abc123/serious-goose (branch epic/5): 1 commit not on any remote",
      ],
      uninspected: [],
    });
  });

  test("the worker produces work-archive-backlog.json byte for byte for an archiving worker", async () => {
    const world = await gitWorld();
    try {
      await archivingWorker(world);
      const document = await workerWork(world.system()).inspectWork();
      expect(`${workInspectionJson(document)}\n`).toBe(await fixture("work-archive-backlog.json"));
    } finally {
      await world.remove();
    }
  });

  test("the CLI reads the archive's backlog back without loss, never as work", async () => {
    const text = await fixture("work-archive-backlog.json");
    const parsed = parseWorkInspection(text);
    if (!parsed.ok) throw new Error(`rejected: ${JSON.stringify(parsed)}`);
    expect(`${workInspectionJson(parsed.document)}\n`).toBe(text);
    expect(parsed.document.archive).toEqual({
      state: "collected",
      complete: true,
      unarchived_files: 2,
      unarchived_bytes: 16,
      last_success_at: "2026-10-30T10:15:00.000Z",
    });
    expect(workFindings(parsed.document, [])).toEqual({ unresolved: [], uninspected: [] });
  });

  test("a document without the archive still reads (work-before-archive.json)", async () => {
    // The worker side no longer produces it.
    const text = await fixture("work-before-archive.json");
    const parsed = parseWorkInspection(text);
    if (!parsed.ok) throw new Error(`rejected: ${JSON.stringify(parsed)}`);
    expect(parsed.document.archive).toBeUndefined();
    expect(`${workInspectionJson(parsed.document)}\n`).toBe(text);
    const current = parseWorkInspection(await fixture("work-unresolved.json"));
    if (!current.ok) throw new Error("rejected");
    const { archive: _, ...withoutArchive } = current.document;
    expect(parsed.document).toEqual(withoutArchive);
  });

  test("an addition within the major version is ignored; another major is rejected", async () => {
    const document = JSON.parse(await fixture("work-unresolved.json"));
    expect(parseWorkInspection(JSON.stringify({ ...document, later: [1] })).ok).toBe(true);
    expect(
      parseWorkInspection(
        JSON.stringify({ ...document, protocol_version: HOST_PROTOCOL_VERSION + 1 }),
      ),
    ).toEqual({ ok: false, kind: "unsupported_version", version: HOST_PROTOCOL_VERSION + 1 });
  });
});

/**
 * A worker's Paseo, as 0.20.3 answers, its rows trimmed: a dispatched agent waiting on a
 * permission, an agent at work, a dispatched agent whose turn ended, and one not loaded.
 */
const PASEO: ProcessRunner = async (argv) => {
  const rows = [
    { id: "4f1c2a9e-0b7d-4c3e-9a51-6d2e8f0b1c3a", status: "running", dispatched: true },
    { id: "7d3e5b1a-2c4f-4e6a-8b9c-0d1e2f3a4b5c", status: "running", dispatched: false },
    { id: "9a8b7c6d-5e4f-4a3b-2c1d-0e9f8a7b6c5d", status: "idle", dispatched: true },
    { id: "1b2c3d4e-5f6a-4b7c-8d9e-0f1a2b3c4d5e", status: "closed", dispatched: false },
  ];
  const json = (value: unknown) => ({
    kind: "exited" as const,
    exitCode: 0,
    stdout: JSON.stringify(value),
    stderr: "",
  });
  const ls = argv.indexOf("ls");
  if (ls !== -1)
    return json(
      rows
        .filter((row) => !argv.includes("--label") || row.dispatched)
        .map(({ id, status }) => ({ id, name: "Work an epic", provider: "claude", status })),
    );
  const id = argv.at(-2);
  return json({
    Id: id,
    Status: "running",
    PendingPermissions: id === rows[0]?.id ? [{ id: "permission-1", tool: "Bash" }] : [],
  });
};

describe("host control-plane activity, both sides", () => {
  test("the worker produces activity-agents.json byte for byte from its Paseo", async () => {
    const agents = await workerControlPlane(applyingSystem(root, PASEO)).activity();
    expect(`${activityJson(agents)}\n`).toBe(await fixture("activity-agents.json"));
  });

  test("host agents, run as factory for the dispatcher, produces the same document", async () => {
    const worker = { ...applyingSystem(root, PASEO), isRoot: () => false };
    const agents = await workerControlPlane(worker).agents();
    expect(`${activityJson(agents)}\n`).toBe(await fixture("activity-agents.json"));
  });

  test("the CLI reads it back without loss, over the transport, into the busy rule's activity", async () => {
    const text = await fixture("activity-agents.json");
    const parsed = parseActivityDocument(text);
    if (!parsed.ok) throw new Error(`rejected: ${JSON.stringify(parsed)}`);
    expect(`${activityJson(parsed.document)}\n`).toBe(text);
    const resolution = resolveWorker([peer(WORKER_HOSTNAME)], WORKER_HOSTNAME, TAG);
    if (resolution.kind !== "found") throw new Error("not found");
    const transport = fakeTransport({
      [WORKER_HOSTNAME]: { kind: "completed", exitCode: 0, stdout: text },
    });
    const agents = await paseoControlPlane(transport.transport).agents(resolution.worker);
    expect(agents).toEqual(parsed.document);
    // One working and one needing input; the finished and stopped agents never count.
    expect(workerActivity(agents)).toEqual({ kind: "busy", working: 1, needsInput: 1 });
  });

  test("an addition within the major version is ignored; another major is rejected", async () => {
    const document = JSON.parse(await fixture("activity-agents.json"));
    expect(parseActivityDocument(JSON.stringify({ ...document, later: [1] })).ok).toBe(true);
    expect(
      parseActivityDocument(
        JSON.stringify({ ...document, protocol_version: HOST_PROTOCOL_VERSION + 1 }),
      ),
    ).toEqual({ ok: false, kind: "unsupported_version", version: HOST_PROTOCOL_VERSION + 1 });
  });
});

describe("the not-requested dispatch projection, both sides", () => {
  // The other direction: the CLI produces this document and the worker reads it. The worker's
  // endpoint (`dispatch.test.ts`) takes this very file.
  test("the CLI produces dispatch-not-requested.json byte for byte to stop dispatch", async () => {
    expect(dispatchProjectionJson(notRequestedDispatchProjection(WORKER_HOSTNAME))).toBe(
      await fixture("dispatch-not-requested.json"),
    );
  });

  test("the worker's parser reads it back without loss", async () => {
    const text = await fixture("dispatch-not-requested.json");
    const parsed = parseDispatchProjection(text);
    if (!parsed.ok) throw new Error(`rejected: ${parsed.reason}`);
    expect(dispatchProjectionJson(parsed.projection)).toBe(text);
  });
});

describe("a requested, active dispatch projection, both sides", () => {
  // The CLI sends it to the foreman's host; the worker persists it, and the foreman's tick reads it.
  test("the CLI produces dispatch-active.json byte for byte", async () => {
    expect(dispatchProjectionJson(dispatchProjection(WORKER_HOSTNAME, true, true, []))).toBe(
      await fixture("dispatch-active.json"),
    );
  });

  test("the worker's parser reads it back without loss", async () => {
    const text = await fixture("dispatch-active.json");
    const parsed = parseDispatchProjection(text);
    if (!parsed.ok) throw new Error(`rejected: ${parsed.reason}`);
    expect(dispatchProjectionJson(parsed.projection)).toBe(text);
  });
});

describe("dispatch reconcile with its repository registration, both sides", () => {
  const projection = dispatchProjection(WORKER_HOSTNAME, true, true, []);

  /**
   * A worker placing alpha, team/beta, gamma and delta, gamma not yet cloned, whose trigger
   * reconciles and whose Paseo, as 0.20.3 answers, already has alpha and refuses delta.
   */
  async function registeringWorker(): Promise<ProcessRunner> {
    const repositories: Repository[] = ["alpha", "team/beta", "gamma", "delta"].map((path) => ({
      key: path.replace("/", "-"),
      remote: `https://github.com/yaunder/${path.replace("/", "-")}`,
      path,
      branch: "main",
    }));
    const files: [string, string][] = [
      [
        REPOSITORY_MANIFEST_PATH,
        repositoryManifestJson(
          repositoryManifest(
            "fff-aaaa1111" as FactoryId,
            { key: "builder-1" as HostKey, repositories: repositories.map((item) => item.key) },
            repositories,
          ),
        ),
      ],
    ];
    for (const [path, text] of files) {
      await mkdir(join(root, path, ".."), { recursive: true });
      await writeFile(join(root, path), text);
    }
    for (const path of ["alpha", "team/beta", "delta"])
      await mkdir(join(root, "/workspace/repos", path), { recursive: true });
    const exited = (exitCode: number, stdout = "") => ({
      kind: "exited" as const,
      exitCode,
      stdout,
      stderr: "",
    });
    // The trigger: no legacy schedule left in Paseo, and the tick's timer enabled and running.
    const trigger = (argv: readonly string[]) => {
      const command = argv.join(" ");
      if (command.endsWith("schedule ls --json")) return exited(0, "[]\n");
      if (argv[0] !== "/usr/bin/systemctl") return undefined;
      return command.includes(" show ")
        ? exited(0, "UnitFileState=enabled\nActiveState=active\n")
        : exited(0);
    };
    return async (argv) => {
      const answered = trigger(argv);
      if (answered !== undefined) return answered;
      const project = argv.indexOf("project");
      if (argv[project + 1] === "ls")
        return exited(
          0,
          JSON.stringify([
            { projectId: "p1", name: "alpha", kind: "git", path: "/workspace/repos/alpha" },
          ]),
        );
      return argv[project + 2] === "/workspace/repos/delta"
        ? exited(1)
        : exited(0, JSON.stringify({ projectId: "p2", path: argv[project + 2] }));
    };
  }

  test("the worker produces dispatch-registered.json byte for byte", async () => {
    const run = await registeringWorker();
    const result = await workerDispatch({
      ...applyingSystem(root, run),
      readInput: async () => dispatchProjectionJson(projection),
    }).reconcileDispatch();
    expect(`${dispatchInspectionJson(result)}\n`).toBe(await fixture("dispatch-registered.json"));
  });

  test("the CLI reads it back without loss, and over the transport into the reconcile", async () => {
    const text = await fixture("dispatch-registered.json");
    const parsed = parseDispatchInspection(text);
    if (parsed === undefined) throw new Error("rejected");
    expect(`${dispatchInspectionJson(parsed)}\n`).toBe(text);
    const resolution = resolveWorker([peer(WORKER_HOSTNAME)], WORKER_HOSTNAME, TAG);
    if (resolution.kind !== "found") throw new Error("not found");
    const { transport } = fakeTransport({
      [WORKER_HOSTNAME]: { kind: "completed", exitCode: 0, stdout: text },
    });
    expect(
      await ffflowGithubWorkflowQueue(transport).reconcileDispatch(resolution.worker, projection),
    ).toEqual({ kind: "reconciled", changed: true, inspection: parsed });
  });

  test("dispatch-before-registration.json, a document without the registration, reads as no registration", async () => {
    const text = await fixture("dispatch-before-registration.json");
    const parsed = parseDispatchInspection(text);
    if (parsed === undefined) throw new Error("rejected");
    expect(`${dispatchInspectionJson(parsed)}\n`).toBe(text);
    const current = parseDispatchInspection(await fixture("dispatch-registered.json"));
    if (current === undefined) throw new Error("rejected");
    const { repository_registration: _, ...withoutRegistration } = current as Record<
      string,
      unknown
    >;
    expect(parsed).toEqual(withoutRegistration as never);
  });
});

describe("the host projection with the log archive, both sides (host protocol §The host projection)", () => {
  // The CLI projects this for builder-1 of an archiving fff-aaaa1111 on 0.3.0; `host apply`
  // keeps it, the credentials step reads its `log_archive`, and `host inspect` reports it.
  const archiving: FactoryInstance = {
    schema_version: 2,
    factory_id: "fff-aaaa1111" as FactoryId,
    aws: { account_id: "123456789012", region: "eu-west-2" },
    log_archive: { enabled: true },
    hosts: [{ key: "builder-1" as HostKey }],
  };

  test("the CLI produces projection-log-archive.json byte for byte", async () => {
    const [projection] = projectHosts(archiving, "fff-aaaa1111" as FactoryId, "0.3.0" as Release);
    expect(projection && hostProjectionJson(projection)).toBe(
      await fixture("projection-log-archive.json"),
    );
  });

  test("the worker reads it back without loss, and reports its control-plane part apart", async () => {
    const text = await fixture("projection-log-archive.json");
    const parsed = parseHostProjection(text);
    if (!parsed.ok) throw new Error(`rejected: ${parsed.kind}`);
    expect(hostProjectionJson(parsed.document)).toBe(text);
    await mkdir(join(root, "var/lib/fffactory"), { recursive: true });
    await writeFile(join(root, WORKER_PATHS.configuration), text);
    const { configuration } = await workerInspector(system(root)).inspect();
    expect(configuration).toEqual({
      state: "present",
      sha256: sha256Text(text),
      control_plane_sha256: HOST_CONFIGURATION_SHA256,
    });
  });
});

describe("the foreman's host's projection with its targets, both sides (host protocol §The host projection)", () => {
  // The CLI projects this for builder-1, the foreman's host, of fff-aaaa1111 on 0.3.0, which
  // also declares builder-2; `host apply` keeps it, and `host inspect` reports it.
  const password = (key: string) =>
    `arn:aws:secretsmanager:eu-west-2:123456789012:secret:fff-aaaa1111/paseo-password-${key}-AbCdEf` as SecretReference;
  const repository = (key: string) => ({
    key,
    remote: `https://github.com/example/${key}`,
    path: key,
    branch: "main",
  });
  const placed: FactoryInstance = {
    schema_version: 2,
    factory_id: "fff-aaaa1111" as FactoryId,
    // A repository placed nowhere is not told; each placed one is told once.
    repositories: [repository("product"), repository("unplaced"), repository("tools")],
    hosts: [
      {
        key: "builder-1" as HostKey,
        lanes: { epic: 1, issue: 1 },
        paseo_password_secret: password("builder-1"),
        repositories: ["product"],
      },
      {
        key: "builder-2" as HostKey,
        lanes: { epic: 2, issue: 0 },
        paseo_password_secret: password("builder-2"),
        repositories: ["tools", "product"],
      },
    ],
    foreman: {
      host: "builder-1" as HostKey,
      // Declared out of factory.json's order: the projection carries them in it.
      dispatch: {
        mode: "default",
        enabled: true,
        interval: "15min",
        provider: "claude",
        model: "claude-sonnet-5",
      },
    },
  };

  test("the CLI produces projection-foreman.json byte for byte", async () => {
    const [projection, other] = projectHosts(
      placed,
      "fff-aaaa1111" as FactoryId,
      "0.3.0" as Release,
    );
    expect(projection && hostProjectionJson(projection)).toBe(
      await fixture("projection-foreman.json"),
    );
    expect(other !== undefined && "foreman" in other).toBe(false);
  });

  test("the worker reads it back without loss, and reports its control-plane part apart", async () => {
    const text = await fixture("projection-foreman.json");
    const parsed = parseHostProjection(text);
    if (!parsed.ok) throw new Error(`rejected: ${parsed.kind}`);
    expect(hostProjectionJson(parsed.document)).toBe(text);
    expect(parsed.document.foreman?.targets.map(({ key }) => key)).toEqual([
      "builder-1" as HostKey,
      "builder-2" as HostKey,
    ]);
    expect(parsed.document.foreman?.repositories).toEqual([
      repository("product"),
      repository("tools"),
    ]);
    expect(parsed.document.foreman?.targets.map(({ repositories }) => repositories)).toEqual([
      ["product"],
      ["tools", "product"],
    ]);
    expect(Object.keys(parsed.document.foreman?.dispatch ?? {})).toEqual([
      "enabled",
      "interval",
      "provider",
      "model",
      "mode",
    ]);
    await mkdir(join(root, "var/lib/fffactory"), { recursive: true });
    await writeFile(join(root, WORKER_PATHS.configuration), text);
    const { configuration } = await workerInspector(system(root)).inspect();
    expect(configuration).toEqual({
      state: "present",
      sha256: sha256Text(text),
      control_plane_sha256: sha256Text(hostProjectionJson(controlPlaneProjection(parsed.document))),
    });
  });

  // The same factory, its foreman public: its certificate is never told.
  const CERTIFICATE =
    "arn:aws:acm:eu-west-2:123456789012:certificate/0e5f1c2a-3b4d-4e6f-8a9b-1c2d3e4f5a6b";
  const CLIENT_SECRET =
    "arn:aws:secretsmanager:eu-west-2:123456789012:secret:fff-aaaa1111/foreman-google-client-AbCdEf" as SecretReference;
  const foreman = placed.foreman;
  if (foreman === undefined) throw new Error("expected the foreman");
  const declared: FactoryInstance = {
    ...placed,
    foreman: {
      ...foreman,
      public: {
        domain_name: "foreman.clientco.com",
        certificate_arn: CERTIFICATE,
        allowed_cidrs: ["203.0.113.0/24"],
        identity: {
          kind: "google_workspace",
          hosted_domain: "clientco.com",
          client_id: "1234-abc.apps.googleusercontent.com",
          client_secret_secret: CLIENT_SECRET,
        },
      },
    },
  };

  test("the CLI produces projection-public-foreman.json byte for byte, without the certificate", async () => {
    const [projection, other] = projectHosts(
      declared,
      "fff-aaaa1111" as FactoryId,
      "0.3.0" as Release,
    );
    const text = await fixture("projection-public-foreman.json");
    expect(projection && hostProjectionJson(projection)).toBe(text);
    expect(text).not.toContain(CERTIFICATE);
    // Every other host's projection is what it was without it.
    const [, before] = projectHosts(placed, "fff-aaaa1111" as FactoryId, "0.3.0" as Release);
    expect(other && hostProjectionJson(other)).toBe(before && hostProjectionJson(before));
  });

  test("the worker reads projection-public-foreman.json back without loss, and installs its settings", async () => {
    const text = await fixture("projection-public-foreman.json");
    const parsed = parseHostProjection(text);
    if (!parsed.ok) throw new Error(`rejected: ${parsed.kind}`);
    expect(hostProjectionJson(parsed.document)).toBe(text);
    expect(parsed.document.foreman?.public?.identity.client_secret_secret).toBe(CLIENT_SECRET);
    const configured = foremanConfigurationOf(parsed.document);
    if (configured.kind !== "configured") throw new Error("expected a configuration");
    expect<unknown>(configured.configuration.public).toEqual(parsed.document.foreman?.public);
    // Its control-plane part is the one without it: declaring it plans no Paseo change.
    const without = parseHostProjection(await fixture("projection-foreman.json"));
    if (!without.ok) throw new Error(`rejected: ${without.kind}`);
    expect(hostProjectionJson(controlPlaneProjection(parsed.document))).toBe(
      hostProjectionJson(controlPlaneProjection(without.document)),
    );
  });
});

describe("host foreman inspect, both sides (host protocol §foreman inspect)", () => {
  const FACTORY_ID = "fff-aaaa1111" as FactoryId;
  const target = (key: string): ConfiguredTarget => ({
    key: key as HostKey,
    hostname: `${FACTORY_ID}-${key}`,
    paseo_password_secret:
      `arn:aws:secretsmanager:eu-west-2:123456789012:secret:fff-aaaa1111/paseo-password-${key}-AbCdEf` as SecretReference,
    lanes: { epic: 1, issue: 1 },
  });
  const configuration: ForemanConfiguration = {
    protocol_version: HOST_PROTOCOL_VERSION,
    factory_id: FACTORY_ID,
    host_key: "builder-1" as HostKey,
    dispatch: { enabled: true },
    repositories: [],
    targets: [target("builder-1"), target("builder-2")],
  };
  /** builder-1 read, builder-2's Paseo unreachable. */
  const seams = {
    targetOf: (configured: ConfiguredTarget) =>
      readTarget(
        async (): Promise<WorkerRuns> =>
          configured.key === "builder-1"
            ? { kind: "listed", runs: [] }
            : { kind: "unknown", reason: "Paseo could not be reached" },
      ),
    clock: systemClock,
    budgetMs: 1_000,
  };

  async function configured(text: string | undefined) {
    if (text === undefined) return;
    const path = join(root, FOREMAN_CONFIGURATION);
    await mkdir(join(root, "etc", "fffactory"), { recursive: true });
    await writeFile(path, text);
  }

  /** A dispatched last tick, its summary and the timer enabled with its next run. */
  async function ticked() {
    await mkdir(join(root, FOREMAN_TICK_STATE), { recursive: true });
    await writeFile(
      join(root, LAST_TICK),
      lastTickJson({
        started: "2026-12-13T10:00:00.000Z",
        finished: "2026-12-13T10:00:42.000Z",
        outcome: "dispatched",
        summary: {
          host: "fff-aaaa1111-builder-1",
          cap: {},
          running: {},
          unknown: [],
          considered: [],
          skipped: [],
          started: [],
          running_after: {},
        },
      }),
    );
  }
  const ENABLED_TIMER = { unitFile: "enabled", active: "active", next: 1797156942000000 };

  test.each([
    [
      "foreman-inspection.json",
      "its targets read, a tick dispatched and the timer enabled",
      foremanConfigurationText(configuration),
      "active",
    ],
    [
      "foreman-unconfigured.json",
      "its configuration missing, no tick yet, the timer dormant",
      undefined,
      "inactive",
    ],
  ])("the worker produces %s byte for byte, %s", async (name, _case, text, state) => {
    await configured(text);
    if (text !== undefined) await ticked();
    const timer = text === undefined ? DORMANT_TIMER : ENABLED_TIMER;
    const inspection = await workerForemanInspector(
      system(root, { run: systemctl(state, timer) }),
      seams,
    ).inspectForeman();
    expect(`${foremanInspectionJson(inspection)}\n`).toBe(await fixture(name));
  });

  test("the CLI reads foreman-before-tick.json, a document without the tick, as no tick reported", async () => {
    const parsed = parseForemanInspection(await fixture("foreman-before-tick.json"));
    if (!parsed.ok) throw new Error(`rejected: ${JSON.stringify(parsed)}`);
    expect("tick" in parsed.document).toBe(false);
    expect(parsed.document.targets?.length).toBe(2);
  });

  test.each(["foreman-inspection.json", "foreman-unconfigured.json"])(
    "the CLI reads %s back without loss, over the transport, from the host it asked",
    async (name) => {
      const text = await fixture(name);
      const parsed = parseForemanInspection(text);
      if (!parsed.ok) throw new Error(`rejected: ${JSON.stringify(parsed)}`);
      expect(`${foremanInspectionJson(parsed.document)}\n`).toBe(text);
      const resolution = resolveWorker([peer(WORKER_HOSTNAME)], WORKER_HOSTNAME, TAG);
      if (resolution.kind !== "found") throw new Error("not found");
      const transport = fakeTransport({
        [WORKER_HOSTNAME]: { kind: "completed", exitCode: 0, stdout: text },
      });
      expect(await inspectForeman(transport.transport, resolution.worker)).toEqual({
        kind: "inspected",
        inspection: parsed.document,
      });
      expect(transport.calls.map(({ command }) => command)).toEqual([[...FOREMAN_INSPECT_COMMAND]]);
    },
  );

  test("an addition within the major version is ignored; another major is rejected", async () => {
    const document = JSON.parse(await fixture("foreman-inspection.json"));
    expect(parseForemanInspection(JSON.stringify({ ...document, later: [1] })).ok).toBe(true);
    expect(
      parseForemanInspection(
        JSON.stringify({ ...document, protocol_version: HOST_PROTOCOL_VERSION + 1 }),
      ),
    ).toEqual({ ok: false, kind: "unsupported_version", version: HOST_PROTOCOL_VERSION + 1 });
  });
});
