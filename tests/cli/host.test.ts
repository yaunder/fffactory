import { afterEach, describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { run } from "../../src/cli/run";
import { hostInspectionJson, parseHostInspection } from "../../src/domain/host-protocol";
import {
  type HostApplyResult,
  hostApplyJson,
  pendingSteps,
  withStep,
} from "../../src/domain/installation";
import { verificationJson } from "../../src/domain/readiness";
import { repositoryInspectionJson } from "../../src/domain/repository-placement";
import { type Agent, activityJson, controlPlaneActionJson } from "../../src/domain/control-plane";
import { dispatchAdoptionJson, dispatchInspectionJson } from "../../src/domain/dispatch-projection";
import {
  adoptionReportJson,
  type TargetsDispatchSummary,
  dispatchSummaryJson,
} from "../../src/domain/dispatch-policy";
import {
  NOT_PLACED,
  PREPARATION_HOLD_MS,
  type Preparation,
  parsePreparation,
  preparationJson,
} from "../../src/domain/dispatch-preparation";
import type { DispatchPreparation, DispatchTick, ForemanTickRun } from "../../src/host/dispatcher";
import { type WorkInspection, workInspectionJson } from "../../src/domain/work-inspection";
import type { CollectionReport } from "../../src/host/collect";
import type { HostCollection } from "../../src/host/collection";
import type { ForemanServing } from "../../src/host/foreman-server";
import { type ForemanInspection, foremanInspectionJson } from "../../src/domain/foreman";
import type { HostKey } from "../../src/domain/instance";
import { harness } from "../support/cli-harness";
import { fakeWorker, inspection, verification } from "../support/fake-workers";
import { MemoryInstanceStore } from "../support/memory-instance-store";
import { eventually, goneWithin, killSurvivors } from "../support/processes";

describe("fffactory host inspect", () => {
  test("prints the worker's inspection as the protocol's JSON document, needing no factory.json", async () => {
    const document = inspection("fff-aaaa1111-builder-1", { release: { state: "none" } });
    const { context, out, err } = harness(
      new MemoryInstanceStore(),
      {},
      {
        worker: fakeWorker(document),
      },
    );
    expect(await run(["host", "inspect", "--json"], context)).toBe(0);
    expect(err).toEqual([]);
    expect(out).toEqual([hostInspectionJson(document)]);
    expect(parseHostInspection(out[0] ?? "")).toEqual({ ok: true, inspection: document });
  });

  test("needs --json, a known subcommand and no other arguments", async () => {
    for (const args of [
      ["host", "inspect"],
      ["host"],
      ["host", "inspect", "--json", "extra"],
      ["host", "apply", "--json"],
      ["host", "verify"],
      ["host", "repositories"],
      ["host", "repositories", "--json", "--apply"],
      ["host", "dispatch"],
      ["host", "dispatch", "arbitrary"],
      ["host", "dispatch", "inspect", "extra"],
      ["host", "work"],
      ["host", "work", "inspect", "extra"],
      ["host", "remove"],
      ["host", "foreman"],
      ["host", "foreman", "arbitrary"],
      ["host", "foreman", "serve", "extra"],
    ]) {
      const { context, out } = harness(new MemoryInstanceStore());
      expect(await run(args, context)).toBe(1);
      expect(out).toEqual([]);
    }
    const { context, err } = harness(new MemoryInstanceStore());
    await run(["host", "inspect"], context);
    expect(err).toEqual(["fffactory host inspect: the host protocol is JSON; pass --json"]);
  });

  test("--help prints the usage", async () => {
    const { context, out } = harness(new MemoryInstanceStore());
    expect(await run(["host", "--help"], context)).toBe(0);
    expect(out.slice(0, 4)).toEqual([
      "Usage: fffactory host inspect --json",
      "       fffactory host apply",
      "       fffactory host verify --json",
      "       fffactory host repositories (--json | --apply)",
    ]);
    expect(out).toContain(
      "       fffactory host control-plane (activity | install | reload | restart)",
    );
    expect(out).toContain("       fffactory host dispatch (adoption | reconcile | inspect)");
    expect(out).toContain("       fffactory host dispatch run [--adoption-only]");
    expect(out).toContain("       fffactory host work inspect");
    expect(out).toContain("       fffactory host agents --json");
    expect(out).toContain("       fffactory host collect --once");
    expect(out).toContain("       fffactory host foreman serve");
    const dispatchRun = out.findIndex((line) => line.startsWith("  dispatch run "));
    expect(out[dispatchRun + 1]).toContain("each ready FFFlow epic and standalone issue");
    expect(out[dispatchRun + 2]).toContain("on a worker placing its repository with a free slot");
    expect(out[dispatchRun + 4]).toContain("FFFlow adoption of the foreman's configuration's");
  });
});

describe("fffactory host work (host protocol §work inspect)", () => {
  const document: WorkInspection = {
    protocol_version: 1,
    hostname: HOST,
    complete: true,
    repositories: [],
  };

  test("prints the work inspection as root, exit 0 whatever work it found", async () => {
    const worker = fakeWorker(inspection(HOST), {
      isRoot: () => true,
      inspectWork: async () => document,
    });
    const cli = harness(new MemoryInstanceStore(), {}, { worker });
    expect(await run(["host", "work", "inspect"], cli.context)).toBe(0);
    expect(cli.out).toEqual([workInspectionJson(document)]);
  });

  test("runs only through the root activator, and only its inspect action", async () => {
    for (const [args, root] of [
      [["host", "work", "inspect"], false],
      [["host", "work", "clean"], true],
    ] as const) {
      const worker = fakeWorker(inspection(HOST), {
        isRoot: () => root,
        inspectWork: async () => document,
      });
      const cli = harness(new MemoryInstanceStore(), {}, { worker });
      expect(await run([...args], cli.context)).toBe(1);
      expect(cli.out).toEqual([]);
    }
  });
});

describe("fffactory host dispatch", () => {
  test("exposes only the versioned fixed adoption, reconcile and inspection operations", async () => {
    const pending = {
      protocol_version: 1 as const,
      state: "pending" as const,
      blockers: ["github_credential" as const],
      changed: true,
    };
    const worker = fakeWorker(inspection(HOST), {
      isRoot: () => true,
      adoption: async () => ({
        protocol_version: 1,
        state: "failed",
        failed_repositories: ["product"],
      }),
      reconcileDispatch: async () => pending,
      inspectDispatch: async () => ({
        protocol_version: 1,
        state: "active",
        blockers: [],
        changed: false,
      }),
    });
    const adoption = harness(new MemoryInstanceStore(), {}, { worker });
    expect(await run(["host", "dispatch", "adoption"], adoption.context)).toBe(2);
    expect(adoption.out).toEqual([
      dispatchAdoptionJson({
        protocol_version: 1,
        state: "failed",
        failed_repositories: ["product"],
      }),
    ]);
    const reconcile = harness(new MemoryInstanceStore(), {}, { worker });
    expect(await run(["host", "dispatch", "reconcile"], reconcile.context)).toBe(2);
    expect(reconcile.out).toEqual([dispatchInspectionJson(pending)]);
    const inspect = harness(new MemoryInstanceStore(), {}, { worker });
    expect(await run(["host", "dispatch", "inspect"], inspect.context)).toBe(0);
  });

  test("requires the fixed root activator", async () => {
    const { context, out } = harness(new MemoryInstanceStore());
    expect(await run(["host", "dispatch", "inspect"], context)).toBe(1);
    expect(out).toEqual([]);
  });

  test("an adoption without the foreman's configuration fails, exit 1, printing no answer (dispatch §Adoption across targets)", async () => {
    const worker = fakeWorker(inspection(HOST), {
      isRoot: () => true,
      adoption: async () => {
        throw new Error("/etc/fffactory/foreman.json is missing");
      },
    });
    const { context, out, err } = harness(new MemoryInstanceStore(), {}, { worker });
    expect(await run(["host", "dispatch", "adoption"], context)).toBe(1);
    expect(out).toEqual([]);
    expect(err).toEqual(["fffactory: /etc/fffactory/foreman.json is missing"]);
  });
});

describe("fffactory host dispatch run (dispatch §The dispatcher)", () => {
  const SUMMARY: TargetsDispatchSummary = {
    host: "test-host",
    cap: { host: { epic: 1, issue: 1 }, other: { epic: 2, issue: 0 } },
    running: { host: { epic: 0, issue: 1 }, other: { epic: 0, issue: 0 } },
    unknown: [{ key: "third" as HostKey, reason: "Paseo could not be reached" }],
    considered: [{ repository: "product", epic: 101 }],
    skipped: [],
    started: [
      { repository: "product", epic: 101, target: "other" as HostKey, agent_id: "agent-1" },
    ],
    running_after: { host: { epic: 0, issue: 1 }, other: { epic: 1, issue: 0 } },
  };

  function dispatching(tick: DispatchTick, isRoot = false) {
    const calls: boolean[] = [];
    const worker = fakeWorker(inspection(HOST), {
      isRoot: () => isRoot,
      runDispatch: async (adoptionOnly) => {
        calls.push(adoptionOnly);
        return tick;
      },
    });
    return { ...harness(new MemoryInstanceStore(), {}, { worker }), calls };
  }

  test("prints the tick's summary as the Python dispatcher did, exit 0", async () => {
    const cli = dispatching({ kind: "dispatched", summary: SUMMARY });
    expect(await run(["host", "dispatch", "run"], cli.context)).toBe(0);
    expect(cli.out).toEqual([dispatchSummaryJson(SUMMARY)]);
    expect(cli.err).toEqual([]);
    expect(cli.calls).toEqual([false]);
  });

  test("prints each target's slots per lane, its cap and how many ran before and after, the targets it could not read apart, and where each run started", async () => {
    const cli = dispatching({ kind: "dispatched", summary: SUMMARY });
    expect(await run(["host", "dispatch", "run"], cli.context)).toBe(0);
    const printed = JSON.parse(cli.out.join("\n"));
    expect(printed).toEqual({
      host: "test-host",
      cap: { host: { epic: 1, issue: 1 }, other: { epic: 2, issue: 0 } },
      running: { host: { epic: 0, issue: 1 }, other: { epic: 0, issue: 0 } },
      unknown: [{ key: "third", reason: "Paseo could not be reached" }],
      considered: [{ repository: "product", epic: 101 }],
      skipped: [],
      started: [{ repository: "product", epic: 101, target: "other", agent_id: "agent-1" }],
      running_after: { host: { epic: 0, issue: 1 }, other: { epic: 1, issue: 0 } },
    });
    expect(Object.keys(printed)).toEqual([
      "host",
      "cap",
      "running",
      "unknown",
      "considered",
      "skipped",
      "started",
      "running_after",
    ]);
  });

  test("prints a standalone issue's entries with `issue: N` where an epic's carry `epic: N`", async () => {
    const summary: TargetsDispatchSummary = {
      ...SUMMARY,
      considered: [
        { repository: "product", epic: 101 },
        { repository: "product", issue: 7 },
      ],
      skipped: [{ repository: "product", epic: 101, reason: "host cap reached" }],
      started: [
        { repository: "product", issue: 7, target: "host" as HostKey, agent_id: "agent-1" },
      ],
    };
    const cli = dispatching({ kind: "dispatched", summary });
    expect(await run(["host", "dispatch", "run"], cli.context)).toBe(0);
    expect(cli.out).toEqual([dispatchSummaryJson(summary)]);
    expect(JSON.parse(cli.out.join("\n"))).toMatchObject({
      considered: [
        { repository: "product", epic: 101 },
        { repository: "product", issue: 7 },
      ],
      started: [{ repository: "product", issue: 7, target: "host", agent_id: "agent-1" }],
    });
  });

  test.each([
    ["passed", 0],
    ["failed", 2],
  ] as const)(
    "--adoption-only prints the adoption report, %s exiting %i",
    async (adoption, code) => {
      const report = { adoption, failed_repositories: adoption === "failed" ? ["product"] : [] };
      const cli = dispatching({ kind: "adoption", report });
      expect(await run(["host", "dispatch", "run", "--adoption-only"], cli.context)).toBe(code);
      expect(cli.out).toEqual([adoptionReportJson(report)]);
      expect(cli.calls).toEqual([true]);
    },
  );

  test("a failed tick prints nothing on standard output and its reason on one line, exit 1", async () => {
    const cli = dispatching({ kind: "failed", reason: "another dispatch tick holds its lock" });
    expect(await run(["host", "dispatch", "run"], cli.context)).toBe(1);
    expect(cli.out).toEqual([]);
    expect(cli.err).toEqual(["factory dispatch: another dispatch tick holds its lock"]);
  });

  test("refuses root, before anything is read", async () => {
    const cli = dispatching({ kind: "dispatched", summary: SUMMARY }, true);
    expect(await run(["host", "dispatch", "run"], cli.context)).toBe(1);
    expect(cli.out).toEqual([]);
    expect(cli.calls).toEqual([]);
    expect(cli.err).toEqual([
      "fffactory host dispatch run: run it as factory, never root; the dispatch skill runs it",
    ]);
  });

  test("takes no other argument", async () => {
    for (const args of [
      ["host", "dispatch", "run", "extra"],
      ["host", "dispatch", "run", "--manifest", "x"],
    ]) {
      const cli = dispatching({ kind: "dispatched", summary: SUMMARY });
      expect(await run(args, cli.context)).toBe(1);
      expect({ out: cli.out, calls: cli.calls }).toEqual({ out: [], calls: [] });
    }
  });
});

describe("fffactory host dispatch prepare (host protocol §dispatch prepare)", () => {
  const PREPARED: Preparation = {
    kind: "prepared",
    repository: "product",
    checkout: "/workspace/repos/product",
    base: "origin/main",
  };

  function preparing(preparation: DispatchPreparation, isRoot = false) {
    const calls: string[] = [];
    /** Each hold asked, with how many lines standard output held when it began. */
    const holds: { readonly ms: number; readonly printed: number }[] = [];
    const worker = fakeWorker(inspection(HOST), {
      isRoot: () => isRoot,
      prepareDispatch: async (alias) => {
        calls.push(alias);
        return preparation;
      },
    });
    const cli = harness(
      new MemoryInstanceStore(),
      {},
      {
        worker,
        sleep: async (ms) => {
          holds.push({ ms, printed: cli.out.length });
        },
      },
    );
    return { ...cli, calls, holds };
  }

  test("prints the prepared document on one line, exit 0", async () => {
    const cli = preparing(PREPARED);
    expect(await run(["host", "dispatch", "prepare", "product", "--json"], cli.context)).toBe(0);
    expect(cli.out).toEqual([preparationJson(PREPARED)]);
    expect(cli.err).toEqual([]);
    expect(cli.calls).toEqual(["product"]);
    expect(parsePreparation(cli.out.join("\n"))).toEqual({ ok: true, preparation: PREPARED });
  });

  test.each(["DIVERGED product local main diverged from origin/main; left untouched", NOT_PLACED])(
    "prints a refusal as its document, exit 0: %s",
    async (reason) => {
      const refused: Preparation = { kind: "refused", repository: "product", reason };
      const cli = preparing(refused);
      expect(await run(["host", "dispatch", "prepare", "product", "--json"], cli.context)).toBe(0);
      expect(cli.out).toEqual([preparationJson(refused)]);
      expect(cli.err).toEqual([]);
    },
  );

  test("a failure prints nothing on standard output and its reason on one line, exit 1", async () => {
    const cli = preparing({ kind: "failed", reason: "the repository manifest is not JSON" });
    expect(await run(["host", "dispatch", "prepare", "product", "--json"], cli.context)).toBe(1);
    expect(cli.out).toEqual([]);
    expect(cli.err).toEqual([
      "fffactory host dispatch prepare: the repository manifest is not JSON",
    ]);
  });

  test("refuses root, before anything is read", async () => {
    const cli = preparing(PREPARED, true);
    expect(await run(["host", "dispatch", "prepare", "product", "--json"], cli.context)).toBe(1);
    expect(cli.out).toEqual([]);
    expect(cli.calls).toEqual([]);
    expect(cli.err).toEqual([
      "fffactory host dispatch prepare: run it as factory, never root; the foreman runs it",
    ]);
  });

  test("needs --json and one repository alias, never echoing what it was given", async () => {
    for (const args of [
      ["host", "dispatch", "prepare", "product"],
      ["host", "dispatch", "prepare", "--json"],
      ["host", "dispatch", "prepare", "product", "other", "--json"],
      ["host", "dispatch", "prepare", "product", "--json", "--force"],
      ["host", "dispatch", "prepare", "../secret-value", "--json"],
      ["host", "dispatch", "prepare", "-secret-value", "--json"],
    ]) {
      const cli = preparing(PREPARED);
      expect(await run(args, cli.context)).toBe(1);
      expect({ out: cli.out, calls: cli.calls }).toEqual({ out: [], calls: [] });
      expect(cli.err.join("\n")).not.toContain("secret-value");
    }
  });

  test("--help names it", async () => {
    const { context, out } = harness(new MemoryInstanceStore());
    expect(await run(["host", "--help"], context)).toBe(0);
    expect(out).toContain("       fffactory host dispatch prepare ALIAS --json [--hold]");
  });

  test("never holds without --hold", async () => {
    const cli = preparing(PREPARED);
    expect(await run(["host", "dispatch", "prepare", "product", "--json"], cli.context)).toBe(0);
    expect(cli.holds).toEqual([]);
  });

  test.each([
    PREPARED,
    { kind: "refused", repository: "product", reason: NOT_PLACED } satisfies Preparation,
  ])(
    "with --hold, prints its one document, then holds, printing nothing more: $kind",
    async (preparation) => {
      const cli = preparing(preparation);
      const args = ["host", "dispatch", "prepare", "product", "--json", "--hold"];
      expect(await run(args, cli.context)).toBe(0);
      expect(cli.out).toEqual([preparationJson(preparation)]);
      expect(cli.err).toEqual([]);
      expect(cli.holds).toEqual([{ ms: PREPARATION_HOLD_MS, printed: 1 }]);
    },
  );

  test("with --hold, a failure never holds: its one line, exit 1", async () => {
    const cli = preparing({ kind: "failed", reason: "the repository manifest is not JSON" });
    const args = ["host", "dispatch", "prepare", "product", "--json", "--hold"];
    expect(await run(args, cli.context)).toBe(1);
    expect(cli.out).toEqual([]);
    expect(cli.err).toEqual([
      "fffactory host dispatch prepare: the repository manifest is not JSON",
    ]);
    expect(cli.holds).toEqual([]);
  });

  test.each([
    [["host", "dispatch", "prepare", "product", "--hold"]],
    [["host", "dispatch", "prepare", "--json", "--hold"]],
    [["host", "dispatch", "prepare", "product", "--json", "--hold", "--hold=1"]],
  ])("with --hold, a refused invocation never holds: %p", async (args) => {
    const cli = preparing(PREPARED);
    expect(await run(args, cli.context)).toBe(1);
    expect({ out: cli.out, calls: cli.calls, holds: cli.holds }).toEqual({
      out: [],
      calls: [],
      holds: [],
    });
  });

  test("with --hold, root is refused and never holds", async () => {
    const cli = preparing(PREPARED, true);
    const args = ["host", "dispatch", "prepare", "product", "--json", "--hold"];
    expect(await run(args, cli.context)).toBe(1);
    expect({ out: cli.out, calls: cli.calls, holds: cli.holds }).toEqual({
      out: [],
      calls: [],
      holds: [],
    });
  });
});

describe("fffactory host dispatch prepare --hold, killed (host protocol §dispatch prepare)", () => {
  const HOLD_MAIN = resolve(import.meta.dir, "../support/prepare-hold-main.ts");
  const DOCUMENT = preparationJson({
    kind: "prepared",
    repository: "product",
    checkout: "/workspace/repos/product",
    base: "origin/main",
  });
  const survivors: number[] = [];
  afterEach(() => killSurvivors(survivors));

  test.each([
    ["SIGTERM", 143],
    ["SIGHUP", 129],
  ] as const)(
    "holds after its document until %s, then exits %d at once",
    async (signal, code) => {
      const held = Bun.spawn([process.execPath, HOLD_MAIN], {
        env: { PATH: process.env.PATH ?? "" },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      survivors.push(held.pid);
      const decoder = new TextDecoder();
      let printed = "";
      void (async () => {
        for await (const chunk of held.stdout) printed += decoder.decode(chunk, { stream: true });
      })();
      expect(await eventually(15_000, () => (printed.includes("\n") ? printed : undefined))).toBe(
        `${DOCUMENT}\n`,
      );
      // Still holding, printing nothing more, well after its document.
      expect(await goneWithin(held.pid, 300)).toBe(false);
      held.kill(signal);
      const ended = await Promise.race([held.exited, Bun.sleep(5_000).then(() => "still held")]);
      expect(ended).toBe(code);
      expect(printed).toBe(`${DOCUMENT}\n`);
      expect(await new Response(held.stderr).text()).toBe("Interrupted: stopping running tools.\n");
    },
    30_000,
  );
});

describe("fffactory host control-plane", () => {
  test("prints only versioned endpoint documents and propagates failures", async () => {
    const worker = fakeWorker(inspection(HOST), {
      isRoot: () => true,
      activity: async () => ({ kind: "listed", agents: AGENTS }),
      install: async () => ({ kind: "done" }),
      reload: async () => ({ kind: "failed", reason: "Paseo reload exited 1" }),
    });
    const active = harness(new MemoryInstanceStore(), {}, { worker });
    expect(await run(["host", "control-plane", "activity"], active.context)).toBe(0);
    expect(active.out).toEqual([activityJson({ kind: "listed", agents: AGENTS })]);
    const install = harness(new MemoryInstanceStore(), {}, { worker });
    expect(await run(["host", "control-plane", "install"], install.context)).toBe(0);
    expect(install.out).toEqual([controlPlaneActionJson({ kind: "done" })]);
    const reload = harness(new MemoryInstanceStore(), {}, { worker });
    expect(await run(["host", "control-plane", "reload"], reload.context)).toBe(1);
    expect(reload.out).toEqual([
      controlPlaneActionJson({ kind: "failed", reason: "Paseo reload exited 1" }),
    ]);
  });

  test("requires root and one fixed action", async () => {
    for (const args of [
      ["host", "control-plane", "activity"],
      ["host", "control-plane", "arbitrary"],
      ["host", "control-plane", "restart", "extra"],
    ]) {
      const { context, out } = harness(new MemoryInstanceStore());
      expect(await run(args, context)).toBe(1);
      expect(out).toEqual([]);
    }
  });
});

describe("fffactory host agents (host protocol §agents)", () => {
  test("prints the worker's agents as the activity document, as factory, exit 0", async () => {
    const worker = fakeWorker(inspection(HOST), {
      agents: async () => ({ kind: "listed", agents: AGENTS }),
    });
    const cli = harness(new MemoryInstanceStore(), {}, { worker });
    expect(await run(["host", "agents", "--json"], cli.context)).toBe(0);
    expect(cli.err).toEqual([]);
    expect(cli.out).toEqual([activityJson({ kind: "listed", agents: AGENTS })]);
  });

  test("exits 1 with the document and its reason on one line when the agents could not be read, so dispatch fails safe", async () => {
    const unknown = { kind: "unknown" as const, reason: "Paseo activity could not be read" };
    const worker = fakeWorker(inspection(HOST), { agents: async () => unknown });
    const cli = harness(new MemoryInstanceStore(), {}, { worker });
    expect(await run(["host", "agents", "--json"], cli.context)).toBe(1);
    expect(cli.out).toEqual([activityJson(unknown)]);
    expect(cli.err).toEqual(["fffactory host agents: Paseo activity could not be read"]);
  });

  test("refuses root, needs --json and takes nothing else", async () => {
    for (const [args, root] of [
      [["host", "agents", "--json"], true],
      [["host", "agents"], false],
      [["host", "agents", "--json", "extra"], false],
    ] as const) {
      let read = false;
      const worker = fakeWorker(inspection(HOST), {
        isRoot: () => root,
        agents: async () => {
          read = true;
          return { kind: "listed", agents: [] };
        },
      });
      const cli = harness(new MemoryInstanceStore(), {}, { worker });
      expect(await run([...args], cli.context)).toBe(1);
      expect({ out: cli.out, read }).toEqual({ out: [], read: false });
    }
    const worker = fakeWorker(inspection(HOST), { isRoot: () => true });
    const cli = harness(new MemoryInstanceStore(), {}, { worker });
    await run(["host", "agents", "--json"], cli.context);
    expect(cli.err).toEqual([
      "fffactory host agents: run it as factory, never root; the dispatcher runs it",
    ]);
  });
});

describe("fffactory host collect (host protocol §collect)", () => {
  const REPORT: CollectionReport = {
    epoch: "20261030T101500Z-0123456789abcdef",
    run_started_at: "2026-10-30T10:15:00.000Z",
    ended_at: "2026-10-30T10:15:02.000Z",
    outcome: "succeeded",
    failure: null,
    budget_hit: null,
    uploaded_bytes: 2048,
    journal_seq: 3,
    last_success_at: "2026-10-30T10:15:02.000Z",
    backlog: { files: 0, bytes: 0 },
  };

  function collecting(result: HostCollection, root = false) {
    let ran = false;
    const worker = fakeWorker(inspection(HOST), {
      isRoot: () => root,
      collect: async () => {
        ran = true;
        return result;
      },
    });
    const cli = harness(new MemoryInstanceStore(), {}, { worker });
    return { cli, ran: () => ran };
  }

  test("a successful run exits 0 with one line for the journal", async () => {
    const { cli } = collecting({ kind: "ran", report: REPORT, heartbeat: { kind: "created" } });
    expect(await run(["host", "collect", "--once"], cli.context)).toBe(0);
    expect(cli.out).toEqual([
      "fffactory host collect: succeeded; uploaded 2048 bytes, journal 3, backlog 0 files (0 bytes)",
    ]);
    expect(cli.err).toEqual([]);
  });

  test("a failed run exits 1 naming its failure class, never anything else", async () => {
    const report = {
      ...REPORT,
      outcome: "failed" as const,
      failure: "AccessDenied",
      budget_hit: "time" as const,
      uploaded_bytes: 0,
      journal_seq: null,
      backlog: { files: 2, bytes: 31 },
    };
    const { cli } = collecting({ kind: "ran", report, heartbeat: { kind: "created" } });
    expect(await run(["host", "collect", "--once"], cli.context)).toBe(1);
    expect(cli.err).toEqual([
      "fffactory host collect: failed (AccessDenied); uploaded 0 bytes, journal none, backlog 2 files (31 bytes), time budget hit",
    ]);
    expect(cli.out).toEqual([]);
  });

  test("a heartbeat that was not written exits 1 and says so", async () => {
    const { cli } = collecting({
      kind: "ran",
      report: REPORT,
      heartbeat: { kind: "failed", failure: "ECONNREFUSED" },
    });
    expect(await run(["host", "collect", "--once"], cli.context)).toBe(1);
    expect(cli.err).toEqual([
      "fffactory host collect: the heartbeat was not written (ECONNREFUSED)",
    ]);
  });

  test("a run that could not start exits 1 with its reason", async () => {
    const { cli } = collecting({
      kind: "failed",
      reason: "the archive could not be opened (InstanceMetadataV1FallbackError)",
    });
    expect(await run(["host", "collect", "--once"], cli.context)).toBe(1);
    expect(cli.err).toEqual([
      "fffactory host collect: the archive could not be opened (InstanceMetadataV1FallbackError)",
    ]);
  });

  test("without configuration, or while another run holds its lock, exits 0 having done nothing", async () => {
    for (const result of [{ kind: "not_configured" }, { kind: "busy" }] as const) {
      const { cli } = collecting(result);
      expect(await run(["host", "collect", "--once"], cli.context)).toBe(0);
      expect({ out: cli.out, err: cli.err }).toEqual({ out: [], err: [] });
    }
  });

  test("refuses root, needs --once and takes nothing else", async () => {
    for (const [args, root] of [
      [["host", "collect", "--once"], true],
      [["host", "collect"], false],
      [["host", "collect", "--once", "extra"], false],
    ] as const) {
      const { cli, ran } = collecting({ kind: "not_configured" }, root);
      expect(await run([...args], cli.context)).toBe(1);
      expect({ out: cli.out, ran: ran() }).toEqual({ out: [], ran: false });
    }
    const { cli } = collecting({ kind: "not_configured" }, true);
    await run(["host", "collect", "--once"], cli.context);
    expect(cli.err).toEqual([
      "fffactory host collect: run it as factory, never root; its timer runs it",
    ]);
  });
});

describe("fffactory host repositories", () => {
  test("reads the persisted result without root", async () => {
    const result = { protocol_version: 1 as const, state: "synchronized" as const, unmanaged: [] };
    const { context, out } = harness(
      new MemoryInstanceStore(),
      {},
      { worker: fakeWorker(inspection(HOST), { inspectRepositories: async () => result }) },
    );
    expect(await run(["host", "repositories", "--json"], context)).toBe(0);
    expect(out).toEqual([repositoryInspectionJson(result)]);
  });

  test("applies only through the worker endpoint and reports an unresolved result", async () => {
    const result = {
      protocol_version: 1 as const,
      state: "unresolved" as const,
      unmanaged: ["github.com/yaunder/old"],
    };
    const { context, out } = harness(
      new MemoryInstanceStore(),
      {},
      { worker: fakeWorker(inspection(HOST), { reconcileRepositories: async () => result }) },
    );
    expect(await run(["host", "repositories", "--apply"], context)).toBe(1);
    expect(out).toEqual([repositoryInspectionJson(result)]);
  });
});

const HOST = "fff-aaaa1111-builder-1";
const AGENTS: readonly Agent[] = [
  { id: "one", state: "needs_input", dispatched: true },
  { id: "two", state: "finished", dispatched: false },
];

function applied(state: "succeeded" | "failed"): HostApplyResult {
  const steps = pendingSteps().map((step) => ({ ...step, status: "succeeded" as const }));
  return {
    protocol_version: 1,
    hostname: HOST,
    state,
    release: "0.3.0",
    configuration_sha256: "d".repeat(64),
    started_at: "2026-09-30T12:00:00.000Z",
    finished_at: "2026-09-30T12:09:00.000Z",
    steps:
      state === "succeeded" ? steps : withStep(steps, "plugins", "failed", "exited with status 1"),
    verification: state === "succeeded" ? verification(HOST, "pending") : null,
    failure: null,
  };
}

describe("fffactory host apply (host protocol §apply)", () => {
  test("prints host apply's document and exits 0 once the install succeeded", async () => {
    const result = applied("succeeded");
    const { context, out, err } = harness(
      new MemoryInstanceStore(),
      {},
      { worker: fakeWorker(inspection(HOST), { apply: async () => result }) },
    );
    expect(await run(["host", "apply"], context)).toBe(0);
    expect(err).toEqual([]);
    expect(out).toEqual([hostApplyJson(result)]);
  });

  test("exits 1 with the document when the install failed or was refused", async () => {
    const refusal: HostApplyResult = {
      protocol_version: 1,
      hostname: HOST,
      state: "refused",
      reason: "not_root",
      message: "host apply must run as root, through the activator",
    };
    for (const result of [applied("failed"), refusal]) {
      const { context, out } = harness(
        new MemoryInstanceStore(),
        {},
        { worker: fakeWorker(inspection(HOST), { apply: async () => result }) },
      );
      expect(await run(["host", "apply"], context)).toBe(1);
      expect(out).toEqual([hostApplyJson(result)]);
    }
  });
});

describe("fffactory host verify (readiness §Verification)", () => {
  test("prints the verify document as root", async () => {
    const document = verification(HOST, "pending");
    const { context, out } = harness(
      new MemoryInstanceStore(),
      {},
      {
        worker: fakeWorker(inspection(HOST), {
          verify: async () => document,
          isRoot: () => true,
        }),
      },
    );
    expect(await run(["host", "verify", "--json"], context)).toBe(0);
    expect(out).toEqual([verificationJson(document)]);
  });

  test("refuses to run unprivileged: the credentials it checks are factory's", async () => {
    const { context, out, err } = harness(new MemoryInstanceStore());
    expect(await run(["host", "verify", "--json"], context)).toBe(1);
    expect(out).toEqual([]);
    expect(err).toEqual([
      "fffactory host verify: run it as root; `fffactory apply` runs it on every install, within host apply",
    ]);
  });
});

describe("fffactory host foreman serve (foreman §The MCP surface)", () => {
  function serving(result: ForemanServing, root = false) {
    let ran = false;
    const worker = fakeWorker(inspection(HOST), {
      isRoot: () => root,
      serveForeman: async () => {
        ran = true;
        return result;
      },
    });
    return { cli: harness(new MemoryInstanceStore(), {}, { worker }), ran: () => ran };
  }

  test("says where it serves, then serves until the server closes", async () => {
    let close = (): void => undefined;
    const closed = new Promise<void>((resolve) => {
      close = resolve;
    });
    const { cli } = serving({
      kind: "serving",
      url: "http://100.64.0.7:6768/mcp",
      closed,
      stop: async () => undefined,
    });
    let exited: number | undefined;
    const running = run(["host", "foreman", "serve"], cli.context).then((code) => {
      exited = code;
    });
    await Bun.sleep(0);
    expect(cli.out).toEqual([
      "fffactory host foreman serve: serving the foreman's MCP at http://100.64.0.7:6768/mcp",
    ]);
    expect(exited).toBeUndefined();
    close();
    await running;
    expect(exited).toBe(0);
    expect(cli.err).toEqual([]);
  });

  test("a failure to start is one line on standard error, exit 1", async () => {
    const { cli } = serving({ kind: "failed", reason: "/etc/fffactory/foreman.json is missing" });
    expect(await run(["host", "foreman", "serve"], cli.context)).toBe(1);
    expect(cli.out).toEqual([]);
    expect(cli.err).toEqual([
      "fffactory host foreman serve: /etc/fffactory/foreman.json is missing",
    ]);
  });

  test("refuses root: its service runs it as factory", async () => {
    const { cli, ran } = serving({ kind: "failed", reason: "unused" }, true);
    expect(await run(["host", "foreman", "serve"], cli.context)).toBe(1);
    expect(cli.err).toEqual([
      "fffactory host foreman serve: run it as factory, never root; its service runs it",
    ]);
    expect(ran()).toBe(false);
  });
});

describe("fffactory host foreman tick (host protocol §foreman tick)", () => {
  const STARTED = "2026-12-13T10:00:00.000Z";
  const FINISHED = "2026-12-13T10:00:42.000Z";
  const SUMMARY: TargetsDispatchSummary = {
    host: "test-host",
    cap: { host: { epic: 1, issue: 1 } },
    running: { host: { epic: 0, issue: 0 } },
    unknown: [],
    considered: [{ repository: "product", epic: 101 }],
    skipped: [],
    started: [{ repository: "product", epic: 101, target: "host" as HostKey, agent_id: "agent-1" }],
    running_after: { host: { epic: 1, issue: 0 } },
  };

  function ticking(result: ForemanTickRun, root = false) {
    let ran = 0;
    const worker = fakeWorker(inspection(HOST), {
      isRoot: () => root,
      runForemanTick: async () => {
        ran += 1;
        return result;
      },
    });
    return { cli: harness(new MemoryInstanceStore(), {}, { worker }), ran: () => ran };
  }

  test("prints a dispatched tick's summary as `dispatch run` does, exit 0", async () => {
    const { cli, ran } = ticking({
      tick: { started: STARTED, finished: FINISHED, outcome: "dispatched", summary: SUMMARY },
    });
    expect(await run(["host", "foreman", "tick"], cli.context)).toBe(0);
    expect(cli.out).toEqual([dispatchSummaryJson(SUMMARY)]);
    expect(cli.err).toEqual([]);
    expect(ran()).toBe(1);
  });

  test("a skipped tick, the lock held, says why on standard output, exit 0", async () => {
    const { cli } = ticking({
      tick: {
        started: STARTED,
        finished: STARTED,
        outcome: "skipped",
        reason: "another dispatch tick holds its lock",
      },
    });
    expect(await run(["host", "foreman", "tick"], cli.context)).toBe(0);
    expect(cli.out).toEqual([
      "fffactory host foreman tick: skipped: another dispatch tick holds its lock",
    ]);
    expect(cli.err).toEqual([]);
  });

  test("a failed tick prints its reason on one line on standard error, nothing on standard output, exit 1", async () => {
    const { cli } = ticking({
      tick: {
        started: STARTED,
        finished: FINISHED,
        outcome: "failed",
        reason: "invalid JSON from gh: unexpected token",
      },
    });
    expect(await run(["host", "foreman", "tick"], cli.context)).toBe(1);
    expect(cli.out).toEqual([]);
    expect(cli.err).toEqual([
      "fffactory host foreman tick: invalid JSON from gh: unexpected token",
    ]);
  });

  test("a tick it could not record still prints its outcome, then why on standard error, exit 1", async () => {
    const { cli } = ticking({
      tick: { started: STARTED, finished: FINISHED, outcome: "dispatched", summary: SUMMARY },
      unrecorded: "last-tick.json could not be written (EACCES)",
    });
    expect(await run(["host", "foreman", "tick"], cli.context)).toBe(1);
    expect(cli.out).toEqual([dispatchSummaryJson(SUMMARY)]);
    expect(cli.err).toEqual([
      "fffactory host foreman tick: the tick was not recorded: last-tick.json could not be written (EACCES)",
    ]);
  });

  test("refuses root before anything runs: its service runs it as factory", async () => {
    const { cli, ran } = ticking(
      { tick: { started: STARTED, finished: STARTED, outcome: "failed", reason: "unused" } },
      true,
    );
    expect(await run(["host", "foreman", "tick"], cli.context)).toBe(1);
    expect(cli.out).toEqual([]);
    expect(cli.err).toEqual([
      "fffactory host foreman tick: run it as factory, never root; its timer runs it",
    ]);
    expect(ran()).toBe(0);
  });

  test("takes no arguments", async () => {
    const { cli, ran } = ticking({
      tick: { started: STARTED, finished: STARTED, outcome: "skipped", reason: "unused" },
    });
    expect(await run(["host", "foreman", "tick", "--json"], cli.context)).toBe(1);
    expect(cli.out).toEqual([]);
    expect(ran()).toBe(0);
  });
});

describe("fffactory host foreman inspect (host protocol §foreman inspect)", () => {
  const INSPECTED: ForemanInspection = {
    protocol_version: 1,
    hostname: HOST,
    service: "active",
    configuration: { state: "read" },
    targets: [
      { key: "builder-1" as HostKey, state: "readable" },
      { key: "spare-1" as HostKey, state: "unknown", reason: "Paseo could not be reached" },
    ],
  };

  function inspecting(root = false) {
    let ran = false;
    const worker = fakeWorker(inspection(HOST), {
      isRoot: () => root,
      inspectForeman: async () => {
        ran = true;
        return INSPECTED;
      },
    });
    return { cli: harness(new MemoryInstanceStore(), {}, { worker }), ran: () => ran };
  }

  test("prints the inspection, whatever it found, and exits 0", async () => {
    const { cli } = inspecting();
    expect(await run(["host", "foreman", "inspect", "--json"], cli.context)).toBe(0);
    expect(cli.out).toEqual([foremanInspectionJson(INSPECTED)]);
    expect(cli.err).toEqual([]);
  });

  test("refuses without --json: the host protocol is JSON", async () => {
    const { cli, ran } = inspecting();
    expect(await run(["host", "foreman", "inspect"], cli.context)).toBe(1);
    expect(cli.out).toEqual([]);
    expect(cli.err).toEqual([
      "fffactory host foreman inspect: the host protocol is JSON; pass --json",
    ]);
    expect(ran()).toBe(false);
  });

  test("refuses root: apply runs it unprivileged, as fffactory-admin", async () => {
    const { cli, ran } = inspecting(true);
    expect(await run(["host", "foreman", "inspect", "--json"], cli.context)).toBe(1);
    expect(cli.out).toEqual([]);
    expect(cli.err).toEqual([
      "fffactory host foreman inspect: run it unprivileged, never as root; `fffactory apply` runs it as fffactory-admin",
    ]);
    expect(ran()).toBe(false);
  });
});
