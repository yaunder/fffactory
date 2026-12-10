/**
 * The remote Paseo adapter (`docs/specs/execution-backend.md` §Reading a remote target) against
 * a loopback fake of a worker's daemon (`support/fake-paseo-daemon.ts`), through the pinned
 * `@getpaseo/client` itself: the agents it lists in fffactory's states, what a waiting one waits
 * on, every failure unknown with fffactory's reason and never an empty list, the password read
 * by its reference at each call and never shown, and the client bundled into a compiled
 * executable.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ForemanTarget } from "../../src/domain/host-projection";
import type { HostKey, SecretReference } from "../../src/domain/instance";
import type { WorkerRuns } from "../../src/domain/run";
import { SecretMaterial } from "../../src/domain/secrets";
import type { DispatchTarget } from "../../src/host/dispatch-target";
import { paseoDaemonUrl, paseoRemote } from "../../src/host/paseo-remote";
import type { SecretValue } from "../../src/host/secret-value";
import {
  agentSnapshot,
  type FakeDaemon,
  type FakeDaemonOptions,
  fakePaseoDaemon,
} from "../support/fake-paseo-daemon";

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
  } = {},
): DispatchTarget {
  const url = typeof at === "string" ? at : at.url;
  return paseoRemote(options.target ?? TARGET, {
    budgetMs: options.budgetMs ?? BUDGET_MS,
    secret: (options.secret ?? secrets()).read,
    daemonUrl: () => url,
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
const DISPATCHED_EPIC = {
  "factory-dispatch": "true",
  "factory-repository": "product",
  "factory-epic": "101",
  "factory-lane": "epic",
  "factory-dispatched-at": "20261210T100000Z",
};

describe("a remote target's runs in fffactory's states (§Reading a remote target)", () => {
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
            { kind: "tool", name: "Bash", detail: "touch probe-bash-ok.txt && echo created" },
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
          waiting: [{ kind: "tool", name: "ExitPlanMode", title: "Plan" }],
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

describe("the target's password (§Reading a remote target)", () => {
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
    "the list is refused",
    () => {
      const at = daemon({ behavior: "rpc_error" });
      return { target: remote(at), daemon: at };
    },
    "Paseo's agent list could not be read",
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

  test("bundles into a compiled executable, as scripts/build.ts compiles one, and reads a target there", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fffactory-paseo-remote-"));
    try {
      const outfile = join(dir, "paseo-remote");
      const built = await Bun.build({
        entrypoints: [join(import.meta.dir, "../support/paseo-remote-main.ts")],
        compile: { target: `bun-${process.platform}-${process.arch}` as never, outfile },
      });
      expect(built.success).toBe(true);
      const at = daemon({
        agents: [agentSnapshot({ id: "a1", status: "running", pendingPermissions: [BASH] })],
      });
      const child = Bun.spawn([outfile], {
        stdin: new TextEncoder().encode(JSON.stringify({ url: at.url, password: PASSWORD })),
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
      expect(JSON.parse(stdout)).toEqual({
        kind: "listed",
        runs: [
          {
            id: "a1",
            state: "needs_input",
            dispatched: false,
            waiting: [
              { kind: "tool", name: "Bash", detail: "touch probe-bash-ok.txt && echo created" },
            ],
          },
        ],
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
