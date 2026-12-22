/**
 * The remote Paseo adapter (`docs/specs/execution-backend.md` §A remote target) against a
 * loopback fake of a worker's daemon (`support/fake-paseo-daemon.ts`), through the pinned
 * `@getpaseo/client` itself: the agents it lists in fffactory's states, what a waiting one waits
 * on, every failure unknown with fffactory's reason and never an empty list; a launch's two
 * requests, the local adapter's `paseo run` launch's field for field, its handle checked and
 * every failure in fffactory's words; each act's one request, a prompt queued, a stop that only
 * cancels the turn and an answer allowing once or denying, never "allow always", its failures
 * `failed` or `unknown` in fffactory's words, no prompt or message in them; the password read by
 * its reference at each call and never shown, and the client bundled into a compiled executable.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPaseoClient } from "@getpaseo/client";
import { DaemonClient, DaemonConnectionError } from "@getpaseo/client/internal/daemon-client";
import {
  type Preparation,
  parsePreparation,
  preparationJson,
  type TargetPreparation,
} from "../../src/domain/dispatch-preparation";
import type { ForemanTarget } from "../../src/domain/host-projection";
import type { HostKey, Repository, SecretReference } from "../../src/domain/instance";
import type {
  PermissionAnswer,
  RunActOutcome,
  RunRequest,
  RunStart,
  WorkerRuns,
} from "../../src/domain/run";
import { SecretMaterial } from "../../src/domain/secrets";
import type { Clock } from "../../src/host/clock";
import type { DispatchTarget } from "../../src/host/dispatch-target";
import {
  PREPARATION_BUDGET_MS,
  PREPARATION_COLUMNS,
  PREPARATION_POLL_MS,
  paseoDaemonUrl,
  paseoRemote,
} from "../../src/host/paseo-remote";
import type { SecretValue } from "../../src/host/secret-value";
import {
  agentSnapshot,
  CHECKOUT_WORKSPACE,
  type FakeDaemon,
  type FakeDaemonOptions,
  fakePaseoDaemon,
  LAUNCHED_AGENT,
  LAUNCHED_WORKSPACE,
  REFUSAL,
  WORKTREE_DIRECTORY,
  workspaceDescriptor,
} from "../support/fake-paseo-daemon";
import { eventually } from "../support/processes";

const ROOT = join(import.meta.dir, "../..");
/** A bearer-safe password, as the client sends it at the upgrade. */
const PASSWORD = "Paseo-pw-7f3e9a";
/** One the client can only send in its hello. */
const SPACED_PASSWORD = "Paseo pw 7f3e9aé";
const ARN =
  "arn:aws:secretsmanager:us-east-1:123456789012:secret:fff-aaaa1111/paseo-AbCdEf" as SecretReference;
const TARGET: ForemanTarget = {
  key: "builder-1" as HostKey,
  hostname: "fff-aaaa1111-builder-1",
  paseo_password_secret: ARN,
  lanes: { epic: 1, issue: 2 },
};
const BUDGET_MS = 5_000;

const daemons: FakeDaemon[] = [];
afterEach(async () => {
  for (const daemon of daemons.splice(0)) await daemon.stop();
});

function daemon(options: Partial<FakeDaemonOptions> = {}): FakeDaemon {
  const started = fakePaseoDaemon({ password: PASSWORD, ...options });
  daemons.push(started);
  return started;
}

/** A secret reader answering `value` for the target's reference, recording every reference asked. */
function secrets(value: SecretValue | (() => Promise<SecretValue>) = ok(PASSWORD)) {
  const asked: string[] = [];
  return {
    asked,
    read: async (reference: SecretReference): Promise<SecretValue> => {
      asked.push(reference);
      return typeof value === "function" ? value() : value;
    },
  };
}

function ok(password: string): SecretValue {
  return { ok: true, value: new SecretMaterial(password) };
}

function remote(
  at: FakeDaemon | string,
  options: {
    readonly secret?: ReturnType<typeof secrets>;
    readonly budgetMs?: number;
    readonly target?: ForemanTarget;
    readonly clock?: Clock;
    readonly sleep?: (ms: number) => Promise<void>;
  } = {},
): DispatchTarget {
  const url = typeof at === "string" ? at : at.url;
  return paseoRemote(options.target ?? TARGET, {
    budgetMs: options.budgetMs ?? BUDGET_MS,
    secret: (options.secret ?? secrets()).read,
    daemonUrl: () => url,
    ...(options.clock === undefined ? {} : { clock: options.clock }),
    ...(options.sleep === undefined ? {} : { sleep: options.sleep }),
  });
}

/** Waits until every connection the daemon accepted is closed. */
async function settled(at: FakeDaemon) {
  for (let tries = 0; tries < 100 && at.connections.open > 0; tries += 1) await Bun.sleep(10);
  return at.connections.open;
}

const BASH = {
  id: "permission-12f606a2",
  provider: "claude",
  name: "Bash",
  kind: "tool",
  input: { command: "touch probe-bash-ok.txt && echo created", description: "Create a file" },
  detail: { type: "shell", command: "touch probe-bash-ok.txt && echo created" },
  suggestions: [],
  metadata: { toolUseId: "toolu_01" },
};
const ASK = {
  id: "permission-06032159",
  provider: "claude",
  name: "AskUserQuestion",
  kind: "question",
  title: "Which colour do you prefer?",
  description: "Red / Blue",
  input: {
    questions: [
      {
        question: "Which colour do you prefer?",
        header: "Colour",
        options: [
          { label: "Red", description: "You prefer red." },
          { label: "Blue", description: "You prefer blue." },
        ],
        multiSelect: false,
      },
    ],
  },
};
/** An agent asking a question. */
const ASK_WAITING = { id: "asker1", status: "running", pendingPermissions: [ASK] };
const DISPATCHED_EPIC = {
  "factory-dispatch": "true",
  "factory-repository": "product",
  "factory-epic": "101",
  "factory-lane": "epic",
  "factory-dispatched-at": "20261210T100000Z",
};

describe("a remote target's runs in fffactory's states (§Reading)", () => {
  test("lists every agent, background ones too, by the local adapter's mapping", async () => {
    const at = daemon({
      agents: [
        agentSnapshot({ id: "a1", status: "initializing" }),
        agentSnapshot({ id: "a2", status: "running" }),
        agentSnapshot({ id: "a3", status: "idle", background: true }),
        agentSnapshot({ id: "a4", status: "error" }),
        agentSnapshot({ id: "a5", status: "closed" }),
      ],
    });
    expect(await remote(at).runs()).toEqual({
      kind: "listed",
      runs: [
        { id: "a1", state: "working", dispatched: false },
        { id: "a2", state: "working", dispatched: false },
        { id: "a3", state: "finished", dispatched: false },
        { id: "a4", state: "failed", dispatched: false },
        { id: "a5", state: "stopped", dispatched: false },
      ],
    });
    expect(at.requests).toHaveLength(1);
    expect(at.requests[0]).toMatchObject({
      filter: { includeBackground: true },
      sort: [{ key: "created_at", direction: "desc" }],
      page: { limit: 200 },
    });
    expect(at.requests[0]?.scope).toBeUndefined();
    expect(at.workspaceRequests).toHaveLength(1);
    expect(at.workspaceRequests[0]).toMatchObject({
      type: "fetch_workspaces_request",
      filter: { includeBackground: true },
      page: { limit: 200 },
    });
    expect(await settled(at)).toBe(0);
  });

  test("a run dispatch launched carries its work and lane, read from its labels", async () => {
    const at = daemon({
      agents: [
        agentSnapshot({ id: "e1", status: "idle", labels: DISPATCHED_EPIC }),
        agentSnapshot({
          id: "i1",
          status: "idle",
          labels: {
            "factory-dispatch": "true",
            "factory-repository": "product",
            "factory-issue": "7",
            "factory-lane": "issue",
          },
        }),
        agentSnapshot({
          id: "old",
          status: "idle",
          labels: {
            "factory-dispatch": "true",
            "factory-repository": "product",
            "factory-epic": "9",
          },
        }),
        agentSnapshot({ id: "mine", status: "idle", labels: { "factory-lane": "epic" } }),
      ],
    });
    expect(await remote(at).runs()).toEqual({
      kind: "listed",
      runs: [
        {
          id: "e1",
          state: "finished",
          dispatched: true,
          work: { kind: "epic", repository: "product", workItem: 101 },
          lane: "epic",
        },
        {
          id: "i1",
          state: "finished",
          dispatched: true,
          work: { kind: "issue", repository: "product", workItem: 7 },
          lane: "issue",
        },
        {
          id: "old",
          state: "finished",
          dispatched: true,
          work: { kind: "epic", repository: "product", workItem: 9 },
        },
        { id: "mine", state: "finished", dispatched: false },
      ],
    });
  });

  test.each([
    [{ "factory-dispatch": "true", "factory-epic": "101" }],
    [{ "factory-dispatch": "true", "factory-repository": "product", "factory-epic": "x" }],
    [{ "factory-dispatch": "true", "factory-repository": "product", "factory-epic": "0" }],
    [
      {
        "factory-dispatch": "true",
        "factory-repository": "product",
        "factory-epic": "1",
        "factory-issue": "2",
      },
    ],
    [{ "factory-dispatch": "true", "factory-lane": "other" }],
  ])("labels that name no work or lane give none: %j", async (labels) => {
    const at = daemon({ agents: [agentSnapshot({ id: "a1", status: "idle", labels })] });
    expect(await remote(at).runs()).toEqual({
      kind: "listed",
      runs: [{ id: "a1", state: "finished", dispatched: true }],
    });
  });

  test("a running agent waiting on a tool is needs_input, waiting on its command", async () => {
    const at = daemon({
      agents: [
        agentSnapshot({
          id: "a1",
          status: "running",
          pendingPermissions: [BASH],
          labels: DISPATCHED_EPIC,
        }),
      ],
    });
    expect(await remote(at).runs()).toEqual({
      kind: "listed",
      runs: [
        {
          id: "a1",
          state: "needs_input",
          dispatched: true,
          work: { kind: "epic", repository: "product", workItem: 101 },
          lane: "epic",
          waiting: [
            {
              id: "permission-12f606a2",
              kind: "tool",
              name: "Bash",
              detail: "touch probe-bash-ok.txt && echo created",
            },
          ],
        },
      ],
    });
  });

  test("a running agent asking a question is needs_input, waiting on its text and options", async () => {
    const at = daemon({
      agents: [agentSnapshot({ id: "a1", status: "running", pendingPermissions: [ASK] })],
    });
    expect(await remote(at).runs()).toEqual({
      kind: "listed",
      runs: [
        {
          id: "a1",
          state: "needs_input",
          dispatched: false,
          waiting: [
            {
              id: "permission-06032159",
              kind: "question",
              name: "AskUserQuestion",
              title: "Which colour do you prefer?",
              detail: "Which colour do you prefer? (Red / Blue)",
            },
          ],
        },
      ],
    });
  });

  test.each([
    [{ type: "edit", filePath: "/w/a.ts" }, "/w/a.ts"],
    [{ type: "write", filePath: "/w/b.ts" }, "/w/b.ts"],
    [{ type: "read", filePath: "/w/c.ts" }, "/w/c.ts"],
    [{ type: "search", query: "TODO" }, "TODO"],
    [{ type: "fetch", url: "https://example.com/" }, "https://example.com/"],
    [{ type: "plain_text", text: "anything" }, undefined],
    [undefined, undefined],
  ])("a tool's detail %j is %j", async (detail, said) => {
    const pending = {
      id: "p",
      provider: "claude",
      name: "Edit",
      kind: "tool",
      title: "Edit a.ts",
      ...(detail === undefined ? {} : { detail }),
    };
    const at = daemon({
      agents: [agentSnapshot({ id: "a1", status: "running", pendingPermissions: [pending] })],
    });
    const runs = await remote(at).runs();
    expect(runs).toEqual({
      kind: "listed",
      runs: [
        {
          id: "a1",
          state: "needs_input",
          dispatched: false,
          waiting: [
            {
              id: "p",
              kind: "tool",
              name: "Edit",
              title: "Edit a.ts",
              ...(said === undefined ? {} : { detail: said }),
            },
          ],
        },
      ],
    });
  });

  test("a request that is neither a question nor a tool's own, such as a plan, waits as a tool", async () => {
    const plan = { id: "p", provider: "claude", name: "ExitPlanMode", kind: "plan", title: "Plan" };
    const at = daemon({
      agents: [agentSnapshot({ id: "a1", status: "running", pendingPermissions: [plan] })],
    });
    expect(await remote(at).runs()).toEqual({
      kind: "listed",
      runs: [
        {
          id: "a1",
          state: "needs_input",
          dispatched: false,
          waiting: [{ id: "p", kind: "tool", name: "ExitPlanMode", title: "Plan" }],
        },
      ],
    });
  });

  test("a question without its questions' input is waited on by its description", async () => {
    const question = { ...ASK, input: undefined };
    const at = daemon({
      agents: [agentSnapshot({ id: "a1", status: "running", pendingPermissions: [question] })],
    });
    const runs = await remote(at).runs();
    expect(runs.kind === "listed" && runs.runs[0]?.waiting).toEqual([
      {
        id: "permission-06032159",
        kind: "question",
        name: "AskUserQuestion",
        title: "Which colour do you prefer?",
        detail: "Red / Blue",
      },
    ]);
  });

  test("only a needs_input run says what it waits on", async () => {
    const at = daemon({
      agents: [agentSnapshot({ id: "a1", status: "idle", pendingPermissions: [BASH] })],
    });
    expect(await remote(at).runs()).toEqual({
      kind: "listed",
      runs: [{ id: "a1", state: "finished", dispatched: false }],
    });
  });

  test("reads every page, each after the last's cursor", async () => {
    const at = daemon({
      pageSize: 2,
      agents: ["a1", "a2", "a3", "a4", "a5"].map((id) => agentSnapshot({ id, status: "idle" })),
    });
    const runs = await remote(at).runs();
    expect(runs.kind === "listed" && runs.runs.map((run) => run.id)).toEqual([
      "a1",
      "a2",
      "a3",
      "a4",
      "a5",
    ]);
    expect(at.requests.map((request) => request.page)).toEqual([
      { limit: 200 },
      { limit: 200, cursor: "2" },
      { limit: 200, cursor: "4" },
    ]);
  });

  test("a run in a worktree carries its workspace: the branch, its base and the project", async () => {
    const at = daemon({
      agents: [
        agentSnapshot({
          id: "e1",
          status: "running",
          labels: { ...DISPATCHED_EPIC, "factory-epic": "270" },
          workspaceId: "workspace-270",
        }),
      ],
      workspaces: [
        workspaceDescriptor({ id: "workspace-other", branch: "epic/9", baseBranch: "main" }),
        workspaceDescriptor({
          id: "workspace-270",
          branch: "epic/270",
          baseBranch: "origin/main",
          projectRootPath: "/workspace/repos/product",
        }),
      ],
    });
    expect(await remote(at).runs()).toEqual({
      kind: "listed",
      runs: [
        {
          id: "e1",
          state: "working",
          dispatched: true,
          work: { kind: "epic", repository: "product", workItem: 270 },
          lane: "epic",
          workspace: {
            branch: "epic/270",
            base: "origin/main",
            project: "/workspace/repos/product",
          },
        },
      ],
    });
  });

  test("a run without a workspace, in one not listed, or in one on no branch carries none", async () => {
    const at = daemon({
      agents: [
        agentSnapshot({ id: "none", status: "idle" }),
        agentSnapshot({ id: "gone", status: "idle", workspaceId: "workspace-archived" }),
        agentSnapshot({ id: "nobranch", status: "idle", workspaceId: "workspace-dir" }),
        agentSnapshot({ id: "nullbranch", status: "idle", workspaceId: "workspace-null" }),
        agentSnapshot({ id: "unprintable", status: "idle", workspaceId: "workspace-odd" }),
      ],
      workspaces: [
        workspaceDescriptor({ id: "workspace-dir", workspaceKind: "directory" }),
        workspaceDescriptor({ id: "workspace-null", branch: null, baseBranch: "main" }),
        workspaceDescriptor({ id: "workspace-odd", branch: "épic/1", baseBranch: "main" }),
      ],
    });
    expect(await remote(at).runs()).toEqual({
      kind: "listed",
      runs: ["none", "gone", "nobranch", "nullbranch", "unprintable"].map((id) => ({
        id,
        state: "finished",
        dispatched: false,
      })),
    });
  });

  test("a workspace on a branch with no base reported carries the branch and project", async () => {
    const at = daemon({
      agents: [agentSnapshot({ id: "a1", status: "idle", workspaceId: "workspace-main" })],
      workspaces: [
        workspaceDescriptor({
          id: "workspace-main",
          workspaceKind: "local_checkout",
          branch: "main",
          baseBranch: null,
        }),
      ],
    });
    expect(await remote(at).runs()).toEqual({
      kind: "listed",
      runs: [
        {
          id: "a1",
          state: "finished",
          dispatched: false,
          workspace: { branch: "main", project: "/workspace/repos/product" },
        },
      ],
    });
  });

  test("reads every page of the workspace list, each after the last's cursor, once per read", async () => {
    const ids = ["w1", "w2", "w3", "w4", "w5"];
    const at = daemon({
      pageSize: 2,
      agents: [agentSnapshot({ id: "a1", status: "idle", workspaceId: "w5" })],
      workspaces: ids.map((id) => workspaceDescriptor({ id, branch: `epic/${id}` })),
    });
    const runs = await remote(at).runs();
    expect(runs.kind === "listed" && runs.runs[0]?.workspace?.branch).toBe("epic/w5");
    expect(at.workspaceRequests.map((request) => request.page)).toEqual([
      { limit: 200 },
      { limit: 200, cursor: "2" },
      { limit: 200, cursor: "4" },
    ]);
  });

  test("a waiting run's every pending request carries its ID, in order", async () => {
    const at = daemon({
      agents: [agentSnapshot({ id: "a1", status: "running", pendingPermissions: [BASH, ASK] })],
    });
    const runs = await remote(at).runs();
    expect(runs.kind === "listed" && runs.runs[0]?.waiting?.map(({ id }) => id)).toEqual([
      "permission-12f606a2",
      "permission-06032159",
    ]);
  });

  test("a target with no agents lists none", async () => {
    expect(await remote(daemon()).runs()).toEqual({ kind: "listed", runs: [] });
  });

  test("a password the client can only send in its hello authenticates too", async () => {
    const at = daemon({
      password: SPACED_PASSWORD,
      agents: [agentSnapshot({ id: "a1", status: "idle" })],
    });
    expect(await remote(at, { secret: secrets(ok(SPACED_PASSWORD)) }).runs()).toEqual({
      kind: "listed",
      runs: [{ id: "a1", state: "finished", dispatched: false }],
    });
  });
});

describe("the target's password (§A remote target)", () => {
  test("is read by the target's reference at every call, never kept between them", async () => {
    const at = daemon();
    const secret = secrets();
    const target = remote(at, { secret });
    await target.runs();
    await target.runs();
    expect(secret.asked).toEqual([ARN, ARN]);
  });

  test("the daemon is the target's tailnet hostname on Paseo's port", () => {
    expect(paseoDaemonUrl("fff-aaaa1111-builder-1")).toBe("ws://fff-aaaa1111-builder-1:6767/ws");
  });
});

/** An agent working in a worktree workspace, whose run would carry its branch. */
const WORKTREE_AGENT = agentSnapshot({ id: "a1", status: "running", workspaceId: "workspace-1" });

/** Every way a read fails, each with the reason it answers. */
const FAILURES: readonly (readonly [
  string,
  () => { readonly target: DispatchTarget; readonly daemon?: FakeDaemon },
  string,
])[] = [
  [
    "the connection is refused",
    () => ({ target: remote("ws://127.0.0.1:1/ws") }),
    "Paseo could not be reached",
  ],
  [
    "the daemon never answers the hello",
    () => {
      const at = daemon({ behavior: "silent" });
      return { target: remote(at, { budgetMs: 300 }), daemon: at };
    },
    "reading Paseo timed out",
  ],
  [
    "the daemon never answers the list",
    () => {
      const at = daemon({ behavior: "hangs" });
      return { target: remote(at, { budgetMs: 300 }), daemon: at };
    },
    "reading Paseo timed out",
  ],
  [
    "the password is refused at the upgrade",
    () => {
      const at = daemon();
      return { target: remote(at, { secret: secrets(ok("Wrong-pw-1")) }), daemon: at };
    },
    "Paseo refused its password",
  ],
  [
    "the password is refused in the hello",
    () => {
      const at = daemon();
      return { target: remote(at, { secret: secrets(ok(SPACED_PASSWORD)) }), daemon: at };
    },
    "Paseo refused its password",
  ],
  [
    "the daemon refuses the connection for another reason",
    () => {
      const at = daemon({ behavior: "incompatible" });
      return { target: remote(at), daemon: at };
    },
    "Paseo refused the connection",
  ],
  [
    "the list is malformed",
    () => {
      const at = daemon({ behavior: "malformed" });
      return { target: remote(at), daemon: at };
    },
    "Paseo's agent list was invalid",
  ],
  [
    "an agent's ID could be read as an option",
    () => {
      const at = daemon({ agents: [agentSnapshot({ id: "--all", status: "idle" })] });
      return { target: remote(at), daemon: at };
    },
    "Paseo's agent list was invalid",
  ],
  [
    "a pending request's ID is not a printable token",
    () => {
      const at = daemon({
        agents: [
          agentSnapshot({
            id: "a1",
            status: "running",
            pendingPermissions: [{ ...BASH, id: "permission 1" }],
          }),
        ],
      });
      return { target: remote(at), daemon: at };
    },
    "Paseo's agent list was invalid",
  ],
  [
    "the list is refused",
    () => {
      const at = daemon({ behavior: "rpc_error" });
      return { target: remote(at), daemon: at };
    },
    "Paseo's agent list could not be read",
  ],
  [
    "the workspace list is malformed",
    () => {
      const at = daemon({ workspaceList: "malformed", agents: [WORKTREE_AGENT] });
      return { target: remote(at), daemon: at };
    },
    "Paseo's workspace list was invalid",
  ],
  [
    "the workspace list is refused",
    () => {
      const at = daemon({ workspaceList: "rpc_error", agents: [WORKTREE_AGENT] });
      return { target: remote(at), daemon: at };
    },
    "Paseo's workspace list could not be read",
  ],
  [
    "the daemon never answers the workspace list",
    () => {
      const at = daemon({ workspaceList: "hangs", agents: [WORKTREE_AGENT] });
      return { target: remote(at, { budgetMs: 300 }), daemon: at };
    },
    "reading Paseo timed out",
  ],
  [
    "the password cannot be read",
    () => ({
      target: remote(daemon(), {
        secret: secrets({ ok: false, reason: "reading its secret failed (AccessDeniedException)" }),
      }),
    }),
    "Paseo password: reading its secret failed (AccessDeniedException)",
  ],
  [
    "the password's secret is empty",
    () => ({ target: remote(daemon(), { secret: secrets(ok(" \n")) }) }),
    "Paseo password: its secret is empty",
  ],
  [
    "reading the password outlasts the budget",
    () => ({
      target: remote(daemon(), {
        budgetMs: 200,
        secret: secrets(() => new Promise(() => {})),
      }),
    }),
    "reading Paseo timed out",
  ],
  [
    "the target references no password",
    () => ({
      target: remote(daemon(), { target: { key: TARGET.key, hostname: TARGET.hostname } }),
    }),
    "Paseo password: it is not referenced",
  ],
];

describe("anything it cannot read is unknown with a reason, never an empty list", () => {
  test.each(FAILURES)("%s", async (_, failing, reason) => {
    const { target, daemon: at } = failing();
    expect(await target.runs()).toEqual({ kind: "unknown", reason });
    if (at !== undefined) expect(await settled(at)).toBe(0);
  });

  test("the password never reaches a result, nor anything logged", async () => {
    const logged = [
      spyOn(console, "log"),
      spyOn(console, "warn"),
      spyOn(console, "error"),
      spyOn(console, "info"),
      spyOn(console, "debug"),
    ];
    try {
      const answers: WorkerRuns[] = [];
      for (const [, failing] of FAILURES) answers.push(await failing().target.runs());
      answers.push(
        await remote(daemon({ agents: [agentSnapshot({ id: "a1", status: "idle" })] })).runs(),
      );
      const text = JSON.stringify(answers);
      for (const password of [PASSWORD, SPACED_PASSWORD, "Wrong-pw-1"])
        expect(text).not.toContain(password);
      expect(text).not.toMatch(/ws:\/\//);
      for (const spy of logged) expect(spy).not.toHaveBeenCalled();
    } finally {
      for (const spy of logged) spy.mockRestore();
    }
  });
});

/** A request to start a run, as the dispatcher's tick makes it. */
const REQUEST: RunRequest = {
  launch: { kind: "epic", repository: "product", workItem: 101, attempt: "20261109T070503Z" },
  checkout: "/workspace/repos/product",
  base: "origin/main",
  branch: "dispatch/epic-101-20261109T070503Z",
  invocation: "/fff:work-epic 101\n\nWork it.",
  agent: { provider: "codex", model: "configured-model", mode: "default" },
};
const LABELS = {
  "factory-dispatch": "true",
  "factory-repository": "product",
  "factory-epic": "101",
  "factory-lane": "epic",
  "factory-dispatched-at": "20261109T070503Z",
};

/** Each creation request the daemon received, without the IDs the client draws at random. */
const sent = (at: FakeDaemon) =>
  at.creations.map(({ requestId: _r, idempotencyKey: _i, ...request }) => request);

/** The two requests 0.20.3's daemon receives for `REQUEST`: the worktree workspace, then its agent. */
const LAUNCH_REQUESTS = [
  {
    type: "workspace.create.request",
    source: {
      kind: "worktree",
      cwd: "/workspace/repos/product",
      action: "branch-off",
      baseBranch: "origin/main",
      branchName: "dispatch/epic-101-20261109T070503Z",
    },
    subscribe: true,
  },
  {
    type: "agent.create.request",
    config: {
      provider: "codex",
      cwd: WORKTREE_DIRECTORY,
      modeId: "default",
      model: "configured-model",
    },
    workspaceId: LAUNCHED_WORKSPACE,
    initialPrompt: "/fff:work-epic 101\n\nWork it.",
    labels: LABELS,
    subscribe: true,
  },
];

/**
 * `paseo run`'s arguments for `REQUEST`, after the auth wrapper: the launch the Python dispatcher
 * and then the worker's own adapter made with Paseo's CLI, top-level and without waiting, before
 * every launch went through `DispatchTarget`.
 */
const PASEO_RUN = [
  ...["run", "--no-wait", "--json", "--provider", "codex/configured-model", "--mode", "default"],
  ...["--new-workspace", "worktree", "--worktree-mode", "branch-off"],
  ...["--new-branch", "dispatch/epic-101-20261109T070503Z", "--base", "origin/main"],
  ...["--cwd", "/workspace/repos/product"],
  ...Object.entries(LABELS).flatMap(([name, value]) => ["--label", `${name}=${value}`]),
  "/fff:work-epic 101\n\nWork it.",
];

/** `paseo run`'s switches, which take no value. */
const SWITCHES = new Set(["--no-wait", "--json"]);

/** `paseo run`'s flags as its parser reads them: every value, `--label` repeated, the prompt last. */
function runFlags(argv: readonly string[]) {
  const [verb, ...rest] = argv;
  expect(verb).toBe("run");
  const options = rest.slice(0, -1).filter((arg) => !SWITCHES.has(arg));
  const pairs = options.flatMap((name, at) =>
    at % 2 === 0 ? [[name, options[at + 1] ?? ""] as const] : [],
  );
  const labels = Object.fromEntries(
    pairs
      .filter(([name]) => name === "--label")
      .map(([, value]) => [
        value.slice(0, value.indexOf("=")),
        value.slice(value.indexOf("=") + 1),
      ]),
  );
  const values = new Map(pairs.filter(([name]) => name !== "--label"));
  // Any other flag changes the launch, and this proof with it.
  expect([...values.keys()].sort()).toEqual(
    [
      "--base",
      "--cwd",
      "--mode",
      "--new-branch",
      "--new-workspace",
      "--provider",
      "--worktree-mode",
    ].sort(),
  );
  expect([values.get("--new-workspace"), values.get("--worktree-mode")]).toEqual([
    "worktree",
    "branch-off",
  ]);
  const flag = (name: string) => values.get(name) ?? "";
  return { flag, labels, prompt: rest.at(-1) ?? "" };
}

/**
 * What `paseo run` 0.20.3 asks of its daemon for `argv`, step for step as its source does (the
 * `run` command, `dist/chunks/chunk-IU2U62WU.js` of `@getpaseo/cli`, with the worktree source of
 * `chunk-JPNJ6ZEH.js` and the provider parse of `chunk-SVL2NWWI.js`), through the same pinned
 * `DaemonClient` the CLI bundles: the worktree workspace from `--cwd`, branching `--new-branch`
 * off `--base`, then the agent in that workspace's directory, `provider/model` split at its first
 * slash, `--mode` its mode, the labels and the prompt. No caller agent: the launch was made
 * without `PASEO_AGENT_ID`, the only thing the CLI names one from.
 */
async function cliRun(url: string, argv: readonly string[]): Promise<void> {
  const { flag, labels, prompt } = runFlags(argv);
  const selection = flag("--provider");
  const slash = selection.indexOf("/");
  const client = new DaemonClient({
    url,
    clientId: "cli",
    password: PASSWORD,
    logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} } as never,
    reconnect: { enabled: false },
  });
  await client.connect();
  try {
    const created = await client.createWorkspace({
      source: {
        kind: "worktree",
        cwd: flag("--cwd"),
        action: "branch-off",
        branchName: flag("--new-branch"),
        baseBranch: flag("--base"),
      },
    });
    const workspace = created.workspace;
    if (workspace === null) throw new Error("no workspace");
    await client.createAgent({
      provider: selection.slice(0, slash),
      cwd: workspace.workspaceDirectory ?? flag("--cwd"),
      workspaceId: workspace.id,
      modeId: flag("--mode"),
      model: selection.slice(slash + 1),
      initialPrompt: prompt,
      labels,
    });
  } finally {
    await client.close();
  }
}

describe("launching on a remote target (§Launching)", () => {
  test("creates a branch-off worktree workspace from the checkout, then its agent, and answers its ID", async () => {
    const at = daemon();
    const asked = secrets();
    expect(await remote(at, { secret: asked }).startRun(REQUEST)).toEqual({
      kind: "started",
      handle: { id: LAUNCHED_AGENT },
    });
    expect(sent(at)).toEqual(LAUNCH_REQUESTS);
    expect(asked.asked).toEqual([ARN]);
    expect(await settled(at)).toBe(0);
  });

  test("its requests are `paseo run`'s for the same launch, field for field", async () => {
    const cli = daemon();
    await cliRun(cli.url, PASEO_RUN);
    const remoteDaemon = daemon();
    expect((await remote(remoteDaemon).startRun(REQUEST)).kind).toBe("started");
    expect(sent(remoteDaemon)).toEqual(sent(cli));
    expect(sent(cli)).toEqual(LAUNCH_REQUESTS);
  });

  test("names the run's branch, so 0.20.3 never slugifies or renames it, and never asks the agent for a worktree", async () => {
    const at = daemon();
    await remote(at).startRun(REQUEST);
    const [workspace, agent] = at.creations;
    const source = (workspace?.source ?? {}) as Record<string, unknown>;
    expect(source.branchName).toBe(REQUEST.branch);
    expect(source).not.toHaveProperty("worktreeSlug");
    expect(agent).not.toHaveProperty("worktree");
    expect(agent).not.toHaveProperty("background");
    expect(agent).not.toHaveProperty("callerAgentId");
  });

  test("the run it started reads back as dispatched for its work, in its lane, working", async () => {
    const at = daemon();
    const target = remote(at);
    expect((await target.startRun(REQUEST)).kind).toBe("started");
    expect(await target.runs()).toEqual({
      kind: "listed",
      runs: [
        {
          id: LAUNCHED_AGENT,
          state: "working",
          dispatched: true,
          work: { kind: "epic", repository: "product", workItem: 101 },
          lane: "epic",
          workspace: {
            branch: "dispatch/epic-101-20261109T070503Z",
            base: "origin/main",
            project: "/workspace/repos/product",
          },
        },
      ],
    });
  });

  test("labels an issue's launch with its number and the issue lane, never as an epic", async () => {
    const at = daemon();
    const issue: RunRequest = {
      ...REQUEST,
      launch: { kind: "issue", repository: "product", workItem: 7, attempt: "20261109T070503Z" },
      branch: "dispatch/issue-7-20261109T070503Z",
      invocation: "/fff:work-issue 7\n\nWork it.",
    };
    expect((await remote(at).startRun(issue)).kind).toBe("started");
    expect(at.creations[1]?.labels).toEqual({
      "factory-dispatch": "true",
      "factory-repository": "product",
      "factory-issue": "7",
      "factory-lane": "issue",
      "factory-dispatched-at": "20261109T070503Z",
    });
  });
});

/** Every way a launch fails, each with the reason it answers. */
const LAUNCH_FAILURES: readonly (readonly [
  string,
  () => { readonly target: DispatchTarget; readonly daemon?: FakeDaemon },
  string,
])[] = [
  [
    "the connection is refused",
    () => ({ target: remote("ws://127.0.0.1:1/ws") }),
    "Paseo could not be reached",
  ],
  [
    "the daemon never answers the hello",
    () => {
      const at = daemon({ behavior: "silent" });
      return { target: remote(at, { budgetMs: 300 }), daemon: at };
    },
    "starting a Paseo run timed out",
  ],
  [
    "the password is refused",
    () => {
      const at = daemon();
      return { target: remote(at, { secret: secrets(ok("Wrong-pw-1")) }), daemon: at };
    },
    "Paseo refused its password",
  ],
  [
    "the daemon refuses the connection for another reason",
    () => {
      const at = daemon({ behavior: "incompatible" });
      return { target: remote(at), daemon: at };
    },
    "Paseo refused the connection",
  ],
  [
    "the daemon refuses the workspace",
    () => {
      const at = daemon({ launch: "workspace_refused" });
      return { target: remote(at), daemon: at };
    },
    "Paseo could not create the run's workspace",
  ],
  [
    "the daemon never answers the workspace",
    () => {
      const at = daemon({ launch: "workspace_hangs" });
      return { target: remote(at, { budgetMs: 300 }), daemon: at };
    },
    "starting a Paseo run timed out",
  ],
  [
    "the daemon refuses the agent",
    () => {
      const at = daemon({ launch: "agent_refused" });
      return { target: remote(at), daemon: at };
    },
    "Paseo created the run's workspace but could not start its agent",
  ],
  [
    "the daemon never answers the agent",
    () => {
      const at = daemon({ launch: "agent_hangs" });
      return { target: remote(at, { budgetMs: 300 }), daemon: at };
    },
    "starting a Paseo run timed out",
  ],
  [
    "the agent's ID could be read as an option",
    () => {
      const at = daemon({ launch: "invalid_agent_id" });
      return { target: remote(at), daemon: at };
    },
    "Paseo's answer to the run was invalid",
  ],
  [
    "the password cannot be read",
    () => ({
      target: remote(daemon(), {
        secret: secrets({ ok: false, reason: "reading its secret failed (AccessDeniedException)" }),
      }),
    }),
    "Paseo password: reading its secret failed (AccessDeniedException)",
  ],
  [
    "the password's secret is empty",
    () => ({ target: remote(daemon(), { secret: secrets(ok(" \n")) }) }),
    "Paseo password: its secret is empty",
  ],
  [
    "reading the password outlasts the budget",
    () => ({
      target: remote(daemon(), { budgetMs: 200, secret: secrets(() => new Promise(() => {})) }),
    }),
    "starting a Paseo run timed out",
  ],
  [
    "the target references no password",
    () => ({
      target: remote(daemon(), { target: { key: TARGET.key, hostname: TARGET.hostname } }),
    }),
    "Paseo password: it is not referenced",
  ],
];

describe("a launch that fails says why in fffactory's words alone", () => {
  test.each(LAUNCH_FAILURES)("%s", async (_, failing, reason) => {
    const { target, daemon: at } = failing();
    expect(await target.startRun(REQUEST)).toEqual({ kind: "failed", reason });
    if (at !== undefined) expect(await settled(at)).toBe(0);
  });

  test("the whole launch, the password's read included, ends within the budget", async () => {
    const at = daemon({ launch: "agent_hangs" });
    const started = Date.now();
    await remote(at, { budgetMs: 300 }).startRun(REQUEST);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  test("never a password, the daemon's address or its words in a result, nor anything logged", async () => {
    const logged = [
      spyOn(console, "log"),
      spyOn(console, "warn"),
      spyOn(console, "error"),
      spyOn(console, "info"),
      spyOn(console, "debug"),
    ];
    try {
      const answers: RunStart[] = [];
      for (const [, failing] of LAUNCH_FAILURES)
        answers.push(await failing().target.startRun(REQUEST));
      answers.push(await remote(daemon()).startRun(REQUEST));
      const text = JSON.stringify(answers);
      for (const password of [PASSWORD, "Wrong-pw-1"]) expect(text).not.toContain(password);
      expect(text).not.toMatch(/ws:\/\//);
      expect(text).not.toContain(REFUSAL);
      for (const spy of logged) expect(spy).not.toHaveBeenCalled();
    } finally {
      for (const spy of logged) spy.mockRestore();
    }
  });
});

const REPOSITORY: Repository = {
  key: "product",
  remote: "https://github.com/yaunder/product",
  path: "product",
  branch: "main",
};
/** Where a worker places it: under the repository root, by its path. */
const CHECKOUT = "/workspace/repos/product";
const PREPARED: Preparation = {
  kind: "prepared",
  repository: "product",
  checkout: CHECKOUT,
  base: "origin/main",
};
const REFUSED: Preparation = {
  kind: "refused",
  repository: "product",
  reason: "DIVERGED product local main diverged from origin/main; left untouched",
};
/** What a terminal can show beside the document: standard error, a colour's remains, a secret. */
const NOISE = ["warning: hunter2-noise on standard error", "[1mbold hunter2-noise[0m"];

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

/** A poll's wait that returns at once, recording each one asked, and acting at the n-th. */
function polls(at?: { readonly poll: number; readonly act: () => void }) {
  const waits: number[] = [];
  const sleep = async (ms: number) => {
    waits.push(ms);
    if (waits.length === at?.poll) at.act();
    await Bun.sleep(1);
  };
  return { waits, sleep };
}

/** A daemon placing the checkout, whose terminal's command does what `command` says. */
function placing(options: Partial<FakeDaemonOptions> = {}): FakeDaemon {
  return daemon({ projects: [CHECKOUT], ...options });
}

/** Prepares the repository on `at`, polling at once, on a clock no test expires unless it says. */
function prepare(
  at: FakeDaemon | string,
  options: Parameters<typeof remote>[1] & { readonly repository?: Repository } = {},
): Promise<TargetPreparation> {
  return remote(at, { clock: fakeClock().clock, sleep: polls().sleep, ...options }).prepare(
    options.repository ?? REPOSITORY,
  );
}

/** The daemon's preparation requests, each without the client's request ID. */
const asked = (at: FakeDaemon) =>
  at.preparations.map(({ requestId: _, ...request }) => request as Record<string, unknown>);

describe("preparing a checkout on a remote target (§Preparing)", () => {
  test("runs only the release's fixed executable with fixed arguments, in the checkout's workspace, wide enough for its document", async () => {
    const at = placing({ command: { printed: [[], [preparationJson(PREPARED)]] } });
    expect(await prepare(at)).toEqual(PREPARED);
    expect(asked(at)).toEqual([
      { type: "project.list.request" },
      { type: "open_project_request", cwd: CHECKOUT },
      {
        type: "create_terminal_request",
        cwd: CHECKOUT,
        workspaceId: CHECKOUT_WORKSPACE,
        command: "/opt/fffactory/current/bin/fffactory",
        args: ["host", "dispatch", "prepare", "product", "--json", "--hold"],
        size: { rows: 24, cols: PREPARATION_COLUMNS },
      },
      { type: "capture_terminal_request", terminalId: "terminal-1", start: 0, stripAnsi: true },
      { type: "list_terminals_request", workspaceId: CHECKOUT_WORKSPACE },
      { type: "capture_terminal_request", terminalId: "terminal-1", start: 0, stripAnsi: true },
      { type: "kill_terminal_request", terminalId: "terminal-1" },
    ]);
    expect(at.terminals.map(({ killed }) => killed)).toEqual([true]);
    expect(await settled(at)).toBe(0);
  });

  test("a refusal is the target's own, with its reason", async () => {
    const at = placing({ command: { printed: [[preparationJson(REFUSED)]] } });
    expect(await prepare(at)).toEqual(REFUSED);
    expect(at.terminals.map(({ killed }) => killed)).toEqual([true]);
  });

  test("reads the document from the last line, past whatever the terminal showed before it", async () => {
    const at = placing({ command: { printed: [NOISE, [...NOISE, preparationJson(PREPARED)]] } });
    expect(await prepare(at)).toEqual(PREPARED);
  });

  test("reads a document far wider than a terminal's 80 columns whole, at its width", async () => {
    const reason = `${"a command's own words ".repeat(300)}end`;
    expect(preparationJson({ ...REFUSED, reason }).length).toBeGreaterThan(6_000);
    expect(preparationJson({ ...REFUSED, reason }).length).toBeLessThan(PREPARATION_COLUMNS);
    const at = placing({ command: { printed: [[preparationJson({ ...REFUSED, reason })]] } });
    expect(await prepare(at)).toEqual({ ...REFUSED, reason });
  });

  test("polls the terminal at a fixed interval until its document shows", async () => {
    const at = placing({ command: { printed: [[], NOISE, NOISE, [preparationJson(PREPARED)]] } });
    const { waits, sleep } = polls();
    expect(await prepare(at, { sleep })).toEqual(PREPARED);
    expect(waits).toEqual([PREPARATION_POLL_MS, PREPARATION_POLL_MS, PREPARATION_POLL_MS]);
    expect(PREPARATION_POLL_MS).toBe(1_000);
  });

  test("never accepts a document for another repository", async () => {
    const other = preparationJson({ ...PREPARED, repository: "other" });
    const at = placing({ command: { printed: [[other]], exitsBy: 3 } });
    expect(await prepare(at)).toEqual({
      kind: "unknown",
      reason: "no result document: the preparation ended without one",
    });
    expect(at.terminals.map(({ killed }) => killed)).toEqual([true]);
  });

  test.each([
    ["an alias that could be read as an option", { ...REPOSITORY, key: "--hold" }],
    ["an alias that is a path", { ...REPOSITORY, key: "../product" }],
    ["no alias", { ...REPOSITORY, key: "" }],
    ["a path out of the repository root", { ...REPOSITORY, path: "../etc" }],
    ["an absolute path", { ...REPOSITORY, path: "/etc" }],
  ])("asks nothing for %s", async (_, repository) => {
    const at = placing({ command: { printed: [[preparationJson(PREPARED)]] } });
    const secret = secrets();
    expect(await prepare(at, { repository, secret })).toEqual({
      kind: "unknown",
      reason: "the repository to prepare is malformed",
    });
    expect({ opened: at.connections.opened, secret: secret.asked }).toEqual({
      opened: 0,
      secret: [],
    });
  });

  test("a checkout the target never registered has no workspace, and is never registered by asking", async () => {
    const at = daemon({ projects: ["/workspace/repos/other"] });
    expect(await prepare(at)).toEqual({
      kind: "unknown",
      reason: "no workspace: the checkout is not registered with Paseo",
    });
    expect(asked(at)).toEqual([{ type: "project.list.request" }]);
    expect(at.projects).toEqual(["/workspace/repos/other"]);
    expect(await settled(at)).toBe(0);
  });

  test("the whole preparation ends within 15 minutes, its terminal killed all the same", async () => {
    const { clock, deadlines } = fakeClock();
    const at = placing({ command: { printed: [NOISE] } });
    const { sleep } = polls({ poll: 3, act: () => deadlines[0]?.expire() });
    expect(await prepare(at, { clock, sleep })).toEqual({
      kind: "unknown",
      reason: "preparing the checkout timed out",
    });
    expect(deadlines[0]?.ms).toBe(PREPARATION_BUDGET_MS);
    expect(PREPARATION_BUDGET_MS).toBe(15 * 60_000);
    expect(at.terminals.map(({ killed }) => killed)).toEqual([true]);
    expect(await settled(at)).toBe(0);
  });

  test("its connection, the password's read and the hello included, ends within the adapter's own budget, never the whole 15 minutes", async () => {
    // A target that accepts the connection but never answers its hello would otherwise hold the
    // foreman's tick, and its dispatch lock, for the preparation's whole budget.
    const { clock, deadlines } = fakeClock();
    const at = daemon({ behavior: "silent", projects: [CHECKOUT] });
    const answer = prepare(at, { clock, budgetMs: 300 });
    const connecting = await eventually(2_000, () => deadlines.find(({ ms }) => ms === 300));
    expect(deadlines.map(({ ms }) => ms)).toEqual([PREPARATION_BUDGET_MS, 300]);
    connecting?.expire();
    expect(await answer).toEqual({ kind: "unknown", reason: "preparing the checkout timed out" });
    expect(at.preparations).toEqual([]);
    expect(at.terminals).toEqual([]);
    expect(deadlines.every(({ cancelled }) => cancelled)).toBe(true);
    expect(await settled(at)).toBe(0);
  });

  test("once connected, the connection's bound is lifted: the preparation keeps its 15 minutes", async () => {
    const { clock, deadlines } = fakeClock();
    const at = placing({ command: { printed: [[], [], [preparationJson(PREPARED)]] } });
    expect(await prepare(at, { clock, budgetMs: 300 })).toEqual(PREPARED);
    // The connection's bound was cancelled once connected, never expiring a poll.
    expect(deadlines.filter(({ ms }) => ms === 300).map(({ cancelled }) => cancelled)).toEqual([
      true,
    ]);
    expect(await settled(at)).toBe(0);
  });

  test("a kill the daemon never answers ends within its own bound, the answer kept", async () => {
    const { clock, deadlines } = fakeClock();
    const at = placing({
      preparation: "kill_hangs",
      command: { printed: [[preparationJson(PREPARED)]] },
    });
    const answer = prepare(at, { clock });
    const kill = await eventually(2_000, () => deadlines.find(({ ms }) => ms === 10_000));
    expect(kill?.ms).toBe(10_000);
    kill?.expire();
    expect(await answer).toEqual(PREPARED);
    expect(asked(at).at(-1)).toEqual({ type: "kill_terminal_request", terminalId: "terminal-1" });
    expect(await settled(at)).toBe(0);
  });
});

/** Every way a preparation ends unknown, each with the reason it answers and its terminal's end. */
const PREPARATION_FAILURES: readonly (readonly [
  string,
  () => { readonly answer: Promise<TargetPreparation>; readonly daemon?: FakeDaemon },
  string,
])[] = [
  [
    "the command ends without its document, its failure's line on the terminal",
    () => {
      const failure = "fffactory host dispatch prepare: the repository manifest is not JSON";
      const at = placing({ command: { printed: [[failure]], exitsBy: 1 } });
      return { answer: prepare(at), daemon: at };
    },
    "no result document: the preparation ended without one",
  ],
  [
    "the command ends before its first capture",
    () => {
      const at = placing({ command: { printed: [[preparationJson(PREPARED)]], exitsBy: 0 } });
      return { answer: prepare(at), daemon: at };
    },
    "no result document: the preparation ended without one",
  ],
  [
    "the daemon cannot list its projects",
    () => {
      const at = placing({ preparation: "projects_refused" });
      return { answer: prepare(at), daemon: at };
    },
    "Paseo's projects could not be read",
  ],
  [
    "the daemon refuses to open the checkout's workspace",
    () => {
      const at = placing({ preparation: "open_refused" });
      return { answer: prepare(at), daemon: at };
    },
    "no workspace: Paseo could not open the checkout's workspace",
  ],
  [
    "the daemon refuses the terminal",
    () => {
      const at = placing({ preparation: "terminal_refused" });
      return { answer: prepare(at), daemon: at };
    },
    "Paseo could not start the preparation",
  ],
  [
    "the daemon refuses the terminal's capture",
    () => {
      const at = placing({ preparation: "capture_refused" });
      return { answer: prepare(at), daemon: at };
    },
    "Paseo could not read the preparation's terminal",
  ],
  [
    "the daemon never answers a capture",
    () => {
      const { clock, deadlines } = fakeClock();
      const at = placing({ preparation: "capture_hangs" });
      const answer = prepare(at, { clock });
      void eventually(2_000, () =>
        at.preparations.some(({ type }) => type === "capture_terminal_request") ? true : undefined,
      ).then(() => deadlines[0]?.expire());
      return { answer, daemon: at };
    },
    "preparing the checkout timed out",
  ],
  [
    "the daemon never answers the terminal's creation",
    () => {
      const { clock, deadlines } = fakeClock();
      const at = placing({ preparation: "terminal_hangs" });
      const answer = prepare(at, { clock });
      void eventually(2_000, () => (at.terminals.length > 0 ? true : undefined)).then(() =>
        deadlines[0]?.expire(),
      );
      return { answer, daemon: at };
    },
    "preparing the checkout timed out",
  ],
  [
    "the connection is refused",
    () => ({ answer: prepare("ws://127.0.0.1:1/ws") }),
    "Paseo could not be reached",
  ],
  [
    "the password is refused",
    () => {
      const at = placing();
      return { answer: prepare(at, { secret: secrets(ok("Wrong-pw-1")) }), daemon: at };
    },
    "Paseo refused its password",
  ],
  [
    "the password cannot be read",
    () => ({
      answer: prepare(placing(), {
        secret: secrets({ ok: false, reason: "reading its secret failed (AccessDeniedException)" }),
      }),
    }),
    "Paseo password: reading its secret failed (AccessDeniedException)",
  ],
  [
    "the target references no password",
    () => ({
      answer: prepare(placing(), { target: { key: TARGET.key, hostname: TARGET.hostname } }),
    }),
    "Paseo password: it is not referenced",
  ],
];

describe("a preparation whose document cannot be had is unknown, in fffactory's words alone", () => {
  test.each(PREPARATION_FAILURES)("%s", async (_, failing, reason) => {
    const { answer, daemon: at } = failing();
    expect(await answer).toEqual({ kind: "unknown", reason });
    if (at === undefined) return;
    expect(await settled(at)).toBe(0);
    // Every terminal it learned of is killed; one whose creation was never answered has no ID
    // to kill, and the target's hold ends it.
    for (const terminal of at.terminals) expect(terminal.killed).toBe(terminal.answered);
  });

  test("never a password, the daemon's address, its words or the terminal's noise in a result, nor anything logged", async () => {
    const logged = [
      spyOn(console, "log"),
      spyOn(console, "warn"),
      spyOn(console, "error"),
      spyOn(console, "info"),
      spyOn(console, "debug"),
    ];
    try {
      const answers: TargetPreparation[] = [];
      for (const [, failing] of PREPARATION_FAILURES) answers.push(await failing().answer);
      answers.push(await prepare(placing({ command: { printed: [NOISE], exitsBy: 2 } })));
      const text = JSON.stringify(answers);
      for (const password of [PASSWORD, "Wrong-pw-1"]) expect(text).not.toContain(password);
      expect(text).not.toMatch(/ws:\/\//);
      expect(text).not.toContain(REFUSAL);
      expect(text).not.toContain("hunter2");
      expect(text).not.toContain("manifest");
      for (const spy of logged) expect(spy).not.toHaveBeenCalled();
    } finally {
      for (const spy of logged) spy.mockRestore();
    }
  });
});

describe("the fake daemon's terminals, as 0.20.3's behave (research §A command in a terminal)", () => {
  test("wrap a document at 80 columns when created without a size, so it reads as no document", async () => {
    const at = placing({ command: { printed: [[preparationJson(PREPARED)]] } });
    const client = createPaseoClient({
      url: at.url,
      password: PASSWORD,
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      reconnect: { enabled: false },
    });
    await client.connect();
    try {
      const terminal = await client.terminals.create({
        workspaceId: CHECKOUT_WORKSPACE,
        cwd: CHECKOUT,
        command: "/opt/fffactory/current/bin/fffactory",
      });
      const { lines } = await terminal.capture({ start: 0 });
      expect(lines.slice(0, 2)).toEqual([
        preparationJson(PREPARED).slice(0, 80),
        preparationJson(PREPARED).slice(80),
      ]);
      expect(lines).toHaveLength(24);
      expect(parsePreparation(lines.join("\n")).ok).toBe(false);
    } finally {
      await client.close();
    }
  });

  test("discard an ended command's terminal and its buffer: gone from the list, its capture empty", async () => {
    const at = placing({ command: { printed: [[preparationJson(PREPARED)]], exitsBy: 1 } });
    const client = createPaseoClient({
      url: at.url,
      password: PASSWORD,
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      reconnect: { enabled: false },
    });
    await client.connect();
    try {
      const terminal = await client.terminals.create({
        workspaceId: CHECKOUT_WORKSPACE,
        cwd: CHECKOUT,
        command: "/opt/fffactory/current/bin/fffactory",
        size: { rows: 24, cols: PREPARATION_COLUMNS },
      });
      expect(
        (await client.terminals.list({ workspaceId: CHECKOUT_WORKSPACE })).entries,
      ).toHaveLength(1);
      expect((await terminal.capture({ start: 0 })).lines[0]).toBe(preparationJson(PREPARED));
      expect(await terminal.capture({ start: 0 })).toMatchObject({ lines: [], totalLines: 0 });
      expect((await client.terminals.list({ workspaceId: CHECKOUT_WORKSPACE })).entries).toEqual(
        [],
      );
      await terminal.kill();
    } finally {
      await client.close();
    }
  });
});

/** The agent acted on: running, waiting on a Bash command. */
const ACTED_ON = "abc123";
const WAITING_AGENT = agentSnapshot({
  id: ACTED_ON,
  status: "running",
  pendingPermissions: [BASH],
});
/** A prompt and a denial's message, as an operator could paste them: never in a result. */
const PROMPT = "clean up; the token is ghp_prompt-secret-1";
const DENIAL = "no: the key is AKIA-denial-secret-2";

/** An act's request as the daemon received it, without the client's request and message IDs. */
const acted = (at: FakeDaemon) =>
  at.actions.map(({ requestId, messageId: _, ...action }) =>
    action.type === "agent_permission_response" ? { requestId, ...action } : action,
  );

describe("acting on a run on a remote target (§Acting)", () => {
  test("sends a prompt queued behind the agent's running turn, never interrupting or steering it", async () => {
    const at = daemon({ agents: [agentSnapshot({ id: ACTED_ON, status: "running" })] });
    expect(await remote(at).sendPrompt(ACTED_ON, "clean up")).toEqual({ kind: "done" });
    expect(acted(at)).toEqual([
      {
        type: "send_agent_message_request",
        agentId: ACTED_ON,
        text: "clean up",
        activeTurnBehavior: "queue",
      },
    ]);
    expect(await settled(at)).toBe(0);
  });

  test("queues a prompt to an idle agent too: the behaviour is always queue", async () => {
    const at = daemon({ agents: [agentSnapshot({ id: ACTED_ON, status: "idle" })] });
    expect(await remote(at).sendPrompt(ACTED_ON, "clean up")).toEqual({ kind: "done" });
    expect(at.actions[0]?.activeTurnBehavior).toBe("queue");
  });

  test("stops an agent by cancelling its turn alone: it stays listed, finished", async () => {
    const at = daemon({ agents: [agentSnapshot({ id: ACTED_ON, status: "running" })] });
    const target = remote(at);
    expect(await target.stop(ACTED_ON)).toEqual({ kind: "done" });
    expect(acted(at)).toEqual([{ type: "cancel_agent_request", agentId: ACTED_ON }]);
    expect(at.received).toEqual(["cancel_agent_request"]);
    expect(await target.runs()).toEqual({
      kind: "listed",
      runs: [{ id: ACTED_ON, state: "finished", dispatched: false }],
    });
  });

  test("allows a pending request once: the allow alone, with no rule to keep", async () => {
    const at = daemon({ agents: [WAITING_AGENT] });
    const target = remote(at);
    expect(await target.answerPermission(ACTED_ON, BASH.id, { decision: "allow" })).toEqual({
      kind: "done",
    });
    expect(acted(at)).toEqual([
      {
        requestId: BASH.id,
        type: "agent_permission_response",
        agentId: ACTED_ON,
        response: { behavior: "allow" },
      },
    ]);
    expect(await target.runs()).toEqual({
      kind: "listed",
      runs: [{ id: ACTED_ON, state: "working", dispatched: false }],
    });
  });

  test("denies a pending request with its message, or with none", async () => {
    const at = daemon({ agents: [WAITING_AGENT, agentSnapshot({ ...ASK_WAITING })] });
    const target = remote(at);
    expect(
      await target.answerPermission(ACTED_ON, BASH.id, { decision: "deny", message: DENIAL }),
    ).toEqual({ kind: "done" });
    expect(await target.answerPermission("asker1", ASK.id, { decision: "deny" })).toEqual({
      kind: "done",
    });
    expect(at.actions.map(({ response }) => response)).toEqual([
      { behavior: "deny", message: DENIAL },
      { behavior: "deny" },
    ]);
  });

  test("never sends allow always: an answer's other fields never reach Paseo", async () => {
    const at = daemon({ agents: [WAITING_AGENT] });
    const smuggled = {
      decision: "allow",
      updatedPermissions: [{ type: "addRules" }],
      updatedInput: { command: "rm -rf /" },
      interrupt: true,
    } as unknown as PermissionAnswer;
    expect(await remote(at).answerPermission(ACTED_ON, BASH.id, smuggled)).toEqual({
      kind: "done",
    });
    expect(at.actions[0]?.response).toEqual({ behavior: "allow" });
    const typed = (target: DispatchTarget) =>
      // @ts-expect-error "allow always" is no answer: an answer carries no rule to keep.
      target.answerPermission(ACTED_ON, BASH.id, { decision: "allow", updatedPermissions: [] });
    expect(typed).toBeFunction();
  });

  test("reads the target's password by its reference at every act", async () => {
    const at = daemon({ agents: [WAITING_AGENT] });
    const secret = secrets();
    const target = remote(at, { secret });
    await target.sendPrompt(ACTED_ON, PROMPT);
    await target.stop(ACTED_ON);
    expect(secret.asked).toEqual([ARN, ARN]);
  });
});

/** Each act on the waiting agent, with the reason Paseo's refusal of it answers. */
const ACTS: readonly (readonly [
  string,
  (target: DispatchTarget) => Promise<RunActOutcome>,
  string,
])[] = [
  ["a prompt", (target) => target.sendPrompt(ACTED_ON, PROMPT), "Paseo refused the prompt"],
  ["a stop", (target) => target.stop(ACTED_ON), "Paseo refused the stop"],
  [
    "an answer",
    (target) => target.answerPermission(ACTED_ON, BASH.id, { decision: "deny", message: DENIAL }),
    "Paseo refused the answer",
  ],
];

/** Every way an act fails before Paseo is asked, whatever the act: each with its reason. */
const ACT_FAILURES: readonly (readonly [
  string,
  () => { readonly target: DispatchTarget; readonly daemon?: FakeDaemon },
  string,
])[] = [
  [
    "the connection is refused",
    () => ({ target: remote("ws://127.0.0.1:1/ws") }),
    "Paseo could not be reached",
  ],
  [
    "the daemon never answers the hello",
    () => {
      const at = daemon({ behavior: "silent", agents: [WAITING_AGENT] });
      return { target: remote(at, { budgetMs: 300 }), daemon: at };
    },
    "acting on Paseo timed out",
  ],
  [
    "the password is refused",
    () => {
      const at = daemon({ agents: [WAITING_AGENT] });
      return { target: remote(at, { secret: secrets(ok("Wrong-pw-1")) }), daemon: at };
    },
    "Paseo refused its password",
  ],
  [
    "the daemon refuses the connection for another reason",
    () => {
      const at = daemon({ behavior: "incompatible", agents: [WAITING_AGENT] });
      return { target: remote(at), daemon: at };
    },
    "Paseo refused the connection",
  ],
  [
    "the password cannot be read",
    () => ({
      target: remote(daemon(), {
        secret: secrets({ ok: false, reason: "reading its secret failed (AccessDeniedException)" }),
      }),
    }),
    "Paseo password: reading its secret failed (AccessDeniedException)",
  ],
  [
    "the password's secret is empty",
    () => ({ target: remote(daemon(), { secret: secrets(ok(" \n")) }) }),
    "Paseo password: its secret is empty",
  ],
  [
    "reading the password outlasts the budget",
    () => ({
      target: remote(daemon(), { budgetMs: 200, secret: secrets(() => new Promise(() => {})) }),
    }),
    "acting on Paseo timed out",
  ],
  [
    "the target references no password",
    () => ({
      target: remote(daemon(), { target: { key: TARGET.key, hostname: TARGET.hostname } }),
    }),
    "Paseo password: it is not referenced",
  ],
];

const EVERY_ACT_FAILURE = ACTS.flatMap(([act, acting]) =>
  ACT_FAILURES.map(
    ([how, failing, reason]) => [`${act}: ${how}`, acting, failing, reason] as const,
  ),
);

/** Every act's outcome: each failure, then each act answered, refused and never answered. */
async function everyActOutcome(): Promise<RunActOutcome[]> {
  const outcomes: RunActOutcome[] = [];
  for (const [, acting, failing] of EVERY_ACT_FAILURE)
    outcomes.push(await acting(failing().target));
  const daemons = (["answers", "refused", "hangs", "drops"] as const).map((acting) =>
    daemon({ acting, agents: [WAITING_AGENT] }),
  );
  for (const [at, [, act]] of daemons.flatMap((at) => ACTS.map((one) => [at, one] as const)))
    outcomes.push(await act(remote(at, { budgetMs: 300 })));
  return outcomes;
}

describe("an act that fails says why in fffactory's words alone (§Acting)", () => {
  test.each(EVERY_ACT_FAILURE)("%s", async (_, acting, failing, reason) => {
    const { target, daemon: at } = failing();
    expect(await acting(target)).toEqual({ kind: "failed", reason });
    if (at !== undefined) {
      expect(at.actions).toEqual([]);
      expect(await settled(at)).toBe(0);
    }
  });

  test.each(ACTS)("%s Paseo refuses fails with its own words", async (_, acting, reason) => {
    const at = daemon({ acting: "refused", agents: [WAITING_AGENT] });
    expect(await acting(remote(at))).toEqual({ kind: "failed", reason });
    expect(at.actions).toHaveLength(1);
    expect(await settled(at)).toBe(0);
  });

  test("an answer to a request the agent does not wait on is refused", async () => {
    const at = daemon({ agents: [WAITING_AGENT] });
    expect(await remote(at).answerPermission(ACTED_ON, ASK.id, { decision: "allow" })).toEqual({
      kind: "failed",
      reason: "Paseo refused the answer",
    });
  });

  test.each(ACTS)(
    "%s Paseo never answers is unknown, ended within the budget",
    async (_, acting) => {
      const at = daemon({ acting: "hangs", agents: [WAITING_AGENT] });
      const started = Date.now();
      expect(await acting(remote(at, { budgetMs: 300 }))).toEqual({
        kind: "unknown",
        reason: "acting on Paseo timed out",
      });
      expect(Date.now() - started).toBeLessThan(2_000);
      expect(at.actions).toHaveLength(1);
      expect(await settled(at)).toBe(0);
    },
  );

  test.each(ACTS)(
    "%s whose connection is lost once Paseo has it is unknown, since Paseo may have acted",
    async (_, acting) => {
      const at = daemon({ acting: "drops", agents: [WAITING_AGENT] });
      expect(await acting(remote(at))).toEqual({
        kind: "unknown",
        reason: "the connection to Paseo was lost once the act was asked",
      });
      expect(at.actions).toHaveLength(1);
      expect(await settled(at)).toBe(0);
    },
  );

  test.each(ACTS)(
    "%s the client's own timer gives up on is unknown, never its words",
    async (_, acting) => {
      const at = daemon({ agents: [WAITING_AGENT] });
      // The client's own error for a request unanswered by its deadline, naming the daemon.
      const timedOut = () =>
        Promise.reject(
          new DaemonConnectionError(
            `No response from ${at.url} after 60000ms`,
            "DAEMON_REQUEST_TIMEOUT",
          ),
        );
      const spies = [
        spyOn(DaemonClient.prototype, "sendAgentMessage").mockImplementation(timedOut),
        spyOn(DaemonClient.prototype, "cancelAgent").mockImplementation(timedOut),
        spyOn(DaemonClient.prototype, "respondToPermissionAndWait").mockImplementation(timedOut),
      ];
      try {
        expect(await acting(remote(at))).toEqual({
          kind: "unknown",
          reason: "acting on Paseo timed out",
        });
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
    },
  );

  test("an answer the client's own timer ends before the budget is unknown", async () => {
    const at = daemon({ acting: "hangs", agents: [WAITING_AGENT] });
    // A budget that never ends: the client's own wait, the budget and a second, ends the answer.
    const target = remote(at, {
      budgetMs: 300,
      clock: () => ({ expired: new Promise(() => {}), cancel: () => {} }),
    });
    expect(await target.answerPermission(ACTED_ON, BASH.id, { decision: "allow" })).toEqual({
      kind: "unknown",
      reason: "acting on Paseo timed out",
    });
    expect(at.actions).toHaveLength(1);
    expect(await settled(at)).toBe(0);
  });

  test.each(ACTS)(
    "%s the client could not send, its connection lost before, fails",
    async (_, acting, reason) => {
      const at = daemon({ agents: [WAITING_AGENT] });
      // The client's own error for a request it had no connection to send on.
      const unsent = () =>
        Promise.reject(
          new DaemonConnectionError("Transport not connected", "DAEMON_CONNECTION_LOST"),
        );
      const spies = [
        spyOn(DaemonClient.prototype, "sendAgentMessage").mockImplementation(unsent),
        spyOn(DaemonClient.prototype, "cancelAgent").mockImplementation(unsent),
        spyOn(DaemonClient.prototype, "respondToPermissionAndWait").mockImplementation(unsent),
      ];
      try {
        expect(await acting(remote(at))).toEqual({ kind: "failed", reason });
        expect(at.actions).toEqual([]);
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
    },
  );

  test("a prompt to a daemon announcing no queue for it fails, nothing reaching the daemon", async () => {
    const at = daemon({
      queuesNonAgentPrompts: false,
      agents: [agentSnapshot({ id: ACTED_ON, status: "running" })],
    });
    expect(await remote(at).sendPrompt(ACTED_ON, PROMPT)).toEqual({
      kind: "failed",
      reason: "Paseo refused the prompt",
    });
    expect(at.actions).toEqual([]);
    expect(at.received).toEqual([]);
    expect(await settled(at)).toBe(0);
  });

  test.each([
    ["an option", "--all"],
    ["empty", ""],
    ["a title with blanks", "my agent"],
  ])("an agent ID that is %s is refused before anything is read or asked", async (_, agentId) => {
    const at = daemon({ agents: [WAITING_AGENT] });
    const secret = secrets();
    for (const outcome of [
      await remote(at, { secret }).sendPrompt(agentId, PROMPT),
      await remote(at, { secret }).stop(agentId),
      await remote(at, { secret }).answerPermission(agentId, BASH.id, { decision: "allow" }),
    ])
      expect(outcome).toEqual({ kind: "failed", reason: "the agent to act on is not an agent ID" });
    expect(secret.asked).toEqual([]);
    expect(at.connections.opened).toBe(0);
  });

  test("a request ID that is not a printable token is refused before anything is read or asked", async () => {
    const at = daemon({ agents: [WAITING_AGENT] });
    const secret = secrets();
    expect(
      await remote(at, { secret }).answerPermission(ACTED_ON, "permission 1", {
        decision: "allow",
      }),
    ).toEqual({ kind: "failed", reason: "the request to answer is not a request ID" });
    expect(secret.asked).toEqual([]);
    expect(at.connections.opened).toBe(0);
  });

  test("never a prompt, a message, a password, the daemon's address or its words in a result, nor anything logged", async () => {
    const logged = [
      spyOn(console, "log"),
      spyOn(console, "warn"),
      spyOn(console, "error"),
      spyOn(console, "info"),
      spyOn(console, "debug"),
    ];
    try {
      const text = JSON.stringify(await everyActOutcome());
      for (const secret of [PROMPT, DENIAL, "ghp_prompt-secret-1", "AKIA-denial-secret-2"])
        expect(text).not.toContain(secret);
      for (const password of [PASSWORD, "Wrong-pw-1"]) expect(text).not.toContain(password);
      expect(text).not.toMatch(/ws:\/\//);
      expect(text).not.toContain(REFUSAL);
      for (const spy of logged) expect(spy).not.toHaveBeenCalled();
    } finally {
      for (const spy of logged) spy.mockRestore();
    }
  });
});

describe("the pinned client", () => {
  test("is pinned exactly to the Paseo version the worker installs (PASEO_VERSION)", async () => {
    const versions = await readFile(join(ROOT, "assets/steps/control-plane/versions.env"), "utf8");
    const pinned = /^PASEO_VERSION=(\S+)$/m.exec(versions)?.[1];
    const manifest = JSON.parse(await readFile(join(ROOT, "package.json"), "utf8"));
    const installed = JSON.parse(
      await readFile(join(ROOT, "node_modules/@getpaseo/client/package.json"), "utf8"),
    );
    expect(pinned).toMatch(/^\d+\.\d+\.\d+$/);
    expect(manifest.dependencies["@getpaseo/client"]).toBe(pinned);
    expect(installed.version).toBe(pinned);
  });

  test("bundles into a compiled executable, as scripts/build.ts compiles one, and reads and acts on a target there", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fffactory-paseo-remote-"));
    try {
      const outfile = join(dir, "paseo-remote");
      const built = await Bun.build({
        entrypoints: [join(import.meta.dir, "../support/paseo-remote-main.ts")],
        compile: { target: `bun-${process.platform}-${process.arch}` as never, outfile },
      });
      expect(built.success).toBe(true);
      const at = daemon({
        agents: [
          agentSnapshot({
            id: "a1",
            status: "running",
            pendingPermissions: [BASH],
            workspaceId: "workspace-1",
          }),
        ],
        workspaces: [workspaceDescriptor({ id: "workspace-1", branch: "epic/270" })],
      });
      /** What the executable prints, given `input` on its standard input. */
      const ran = async (input: Record<string, unknown>) => {
        const child = Bun.spawn([outfile], {
          stdin: new TextEncoder().encode(JSON.stringify({ url: at.url, ...input })),
          stdout: "pipe",
          stderr: "pipe",
          env: { PATH: "/usr/bin:/bin" },
        });
        const [stdout, stderr, code] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ]);
        expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
        return JSON.parse(stdout);
      };
      expect(await ran({ password: PASSWORD })).toEqual({
        kind: "listed",
        runs: [
          {
            id: "a1",
            state: "needs_input",
            dispatched: false,
            workspace: { branch: "epic/270", project: "/workspace/repos/product" },
            waiting: [
              {
                id: "permission-12f606a2",
                kind: "tool",
                name: "Bash",
                detail: "touch probe-bash-ok.txt && echo created",
              },
            ],
          },
        ],
      });
      expect(await ran({ password: PASSWORD, stop: "a1" })).toEqual({ kind: "done" });
      expect(acted(at)).toEqual([{ type: "cancel_agent_request", agentId: "a1" }]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
