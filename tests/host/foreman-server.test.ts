/**
 * The foreman's MCP server (`docs/specs/foreman.md` §The MCP surface, §Authorization), bound to
 * loopback on a free port, never a tailnet or port 6768: an MCP client lists its four read-only
 * tools and calls each against fake reads; every request is authorized through a fake identity
 * source (a user accepted, a tagged node and an unresolved peer refused, a browser page refused);
 * the health endpoint and `/ping` answer without identity, `/ready` is not served; it listens on the
 * address it is given alone.
 * `host foreman serve`'s composition runs over fake seams, and the production seams over a
 * scripted runner. The server is also compiled, as `scripts/build.ts` compiles, and answers there.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { UNBUNDLED } from "../../scripts/unbundled";
import {
  ACT_TEXT_LIMIT,
  type ActCall,
  type BlockedWork,
  type ConfiguredTarget,
  type DispatchStatus,
  FOREMAN_CONFIGURATION,
  type ForemanConfiguration,
  foremanConfigurationText,
  type TargetRuns,
  type TargetStuck,
} from "../../src/domain/foreman";
import {
  type CallerIdentity,
  type ForemanAction,
  parseForemanAction,
} from "../../src/domain/foreman-action";
import { LAST_TICK, lastTickJson } from "../../src/domain/foreman-tick";
import type { FactoryId, HostKey, SecretReference } from "../../src/domain/instance";
import type { Release } from "../../src/domain/instance";
import type { WorkerRuns } from "../../src/domain/run";
import type { DispatchTarget } from "../../src/host/dispatch-target";
import { systemClock } from "../../src/host/clock";
import type { ForemanActs } from "../../src/host/foreman-acts";
import { actionTextDigest, FOREMAN_ACTIONS } from "../../src/host/foreman-actions";
import { type ForemanReads, GH_ENVIRONMENT } from "../../src/host/foreman-read";
import {
  FOREMAN_ACTING_TOOLS,
  FOREMAN_TOOLS,
  type ForemanSeams,
  type ForemanServing,
  foremanSeams,
  startForemanServer,
  workerForeman,
} from "../../src/host/foreman-server";
import {
  type PeerIdentities,
  type PeerIdentity,
  tailnetAuthorization,
} from "../../src/host/peer-identity";
import { INSTANCE_ROLE_AWS_ENV } from "../../src/host/secret-value";
import type { ProcessOptions, ProcessOutcome } from "../../src/infrastructure/local-tool-probe";
import { actingTarget, readTarget } from "../support/fake-dispatch-target";
import { systemctl } from "./worker-scenarios";

const RELEASE = "0.0.12" as Release;
const FACTORY = "fff-aaaa1111" as FactoryId;
const BUILDER = "builder-1" as HostKey;
const SPARE = "spare-1" as HostKey;

const PR_273 = {
  kind: "open",
  number: 273,
  title: "Runs show their open PR",
  url: "https://github.com/example/product/pull/273",
  author: "octocat",
  draft: false,
  branch: "feat/x",
} as const;

const RUNS: TargetRuns[] = [
  {
    key: BUILDER,
    kind: "listed",
    runs: [
      {
        id: "a1",
        state: "needs_input",
        work: { kind: "epic", repository: "product", workItem: 101 },
        lane: "epic",
        workspace: { branch: "feat/x", base: "main" },
        pr: PR_273,
      },
      { id: "a2", state: "finished", pr: { kind: "none" } },
    ],
  },
  { key: SPARE, kind: "unknown", reason: "Paseo could not be reached" },
];

const STUCK: TargetStuck[] = [
  {
    key: BUILDER,
    kind: "listed",
    agents: [
      {
        id: "a1",
        work: { kind: "epic", repository: "product", workItem: 101 },
        workspace: { branch: "feat/x", base: "main" },
        pr: { kind: "unknown", reason: "listing product's open pull requests timed out" },
        waiting: [{ id: "permission-1", kind: "tool", name: "Bash", detail: "bun test" }],
      },
    ],
  },
  { key: SPARE, kind: "unknown", reason: "Paseo could not be reached" },
];

const STATUS: DispatchStatus = {
  host: BUILDER,
  dispatch: { enabled: true, interval: "15min", provider: "claude" },
  tick: {
    last: {
      state: "recorded",
      started: "2026-12-13T10:00:00.000Z",
      finished: "2026-12-13T10:00:42.000Z",
      outcome: "dispatched",
      summary: {
        host: "fff-aaaa1111-builder-1",
        cap: { [BUILDER]: { epic: 1, issue: 1 } },
        running: { [BUILDER]: { epic: 0, issue: 0 } },
        unknown: [{ key: SPARE, reason: "Paseo could not be reached" }],
        considered: [{ repository: "product", epic: 101 }],
        skipped: [],
        started: [{ repository: "product", epic: 101, target: BUILDER, agent_id: "a1" }],
        running_after: { [BUILDER]: { epic: 1, issue: 0 } },
      },
    },
    timer: { enabled: true, active: "active", next: "2026-12-13T10:15:42.000Z" },
  },
  targets: [
    { key: BUILDER, kind: "listed", slots: { epic: 1, issue: 1 }, busy: { epic: 1, issue: 0 } },
    {
      key: SPARE,
      kind: "unknown",
      reason: "Paseo could not be reached",
      slots: { epic: 1, issue: 0 },
    },
  ],
};

/** Epic #270 skipped for task #272's open PR #273, held by builder-1's run on its branch. */
const SKIP_270 = {
  repository: "product",
  epic: 270,
  reason: "task #272 has open PR #273",
  blocker: {
    kind: "pull_request",
    number: 273,
    branch: "feat/x",
    url: PR_273.url,
    author: "octocat",
    draft: false,
  },
} as const;

const BLOCKED: BlockedWork = {
  tick: {
    state: "recorded",
    started: "2026-12-21T10:00:00.000Z",
    finished: "2026-12-21T10:00:42.000Z",
    outcome: "dispatched",
  },
  skipped: [
    {
      ...SKIP_270,
      held_by: [
        {
          target: BUILDER,
          kind: "run",
          run: {
            id: "b1",
            state: "finished",
            work: { kind: "issue", repository: "product", workItem: 272 },
            lane: "issue",
            workspace: { branch: "feat/x", base: "main" },
            pr: PR_273,
          },
        },
        { target: SPARE, kind: "unknown", reason: "Paseo could not be reached" },
      ],
    },
  ],
};

/** Fake reads, counting how often each was asked. */
function fakeReads() {
  const asked: string[] = [];
  const reads: ForemanReads = {
    runsAcrossWorkers: async () => {
      asked.push("runs");
      return RUNS;
    },
    stuckAgents: async () => {
      asked.push("stuck");
      return STUCK;
    },
    dispatchStatus: async () => {
      asked.push("status");
      return STATUS;
    },
    blockedWork: async () => {
      asked.push("blocked");
      return BLOCKED;
    },
  };
  return { asked, reads };
}

/** Fake acts, recording each call with the identity it was made by, and answering it done. */
function fakeActs() {
  const calls: { identity: CallerIdentity; call: ActCall }[] = [];
  const acts: ForemanActs = {
    act: async (identity, call) => {
      calls.push({ identity, call });
      return { outcome: "done", log: { written: true } };
    },
  };
  return { calls, acts };
}

/** An identity source answering as a test sets it, recording each address asked. */
function fakeIdentities(initial: PeerIdentity) {
  const asked: string[] = [];
  let answer = initial;
  const source: PeerIdentities = {
    whois: async (address) => {
      asked.push(address);
      return answer;
    },
  };
  return {
    asked,
    source,
    answer: (next: PeerIdentity) => {
      answer = next;
    },
  };
}

const USER: PeerIdentity = { kind: "user", login: "operator@example.com" };

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (address === null || typeof address === "string") throw new Error("no port");
  return address.port;
}

const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
});

async function serving(identity: PeerIdentity = USER) {
  const { asked, reads } = fakeReads();
  const { calls, acts } = fakeActs();
  const identities = fakeIdentities(identity);
  const port = await freePort();
  const started = await startForemanServer({
    reads,
    acts,
    authorize: tailnetAuthorization(identities.source),
    host: "127.0.0.1",
    port,
    release: RELEASE,
  });
  if (!started.ok) throw new Error(started.reason);
  stops.push(() => started.server.stop());
  return { url: started.server.url, port, asked, identities, calls };
}

async function connected(url: string): Promise<Client> {
  const client = new Client({ name: "fffactory-test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(url)));
  stops.push(() => client.close());
  return client;
}

const INITIALIZE = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "fffactory-test", version: "1.0.0" },
  },
});

function initialize(url: string, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
    },
    body: INITIALIZE,
  });
}

const textOf = (result: unknown): unknown => {
  const content = (result as { content: { type: string; text: string }[] }).content;
  expect(content).toHaveLength(1);
  expect(content[0]?.type).toBe("text");
  return JSON.parse(content[0]?.text ?? "");
};

describe("the MCP tools (foreman §The MCP surface)", () => {
  test("an MCP client lists the four read-only tools, unchanged, and the three that act", async () => {
    const { url } = await serving();
    const client = await connected(url);
    const { tools } = await client.listTools();
    expect(tools.map(({ name }) => name).sort()).toEqual(
      [
        "answer_permission",
        "blocked_work",
        "dispatch_status",
        "runs_across_workers",
        "send_prompt",
        "stop_agent",
        "stuck_agents",
      ].sort(),
    );
    for (const tool of tools.filter(({ name }) => Object.hasOwn(FOREMAN_TOOLS, name))) {
      expect(tool.annotations?.readOnlyHint).toBe(true);
      expect(tool.annotations?.openWorldHint).toBe(false);
      expect(tool.description).toBe(FOREMAN_TOOLS[tool.name as keyof typeof FOREMAN_TOOLS]);
      expect(tool.inputSchema).toEqual({
        type: "object",
        properties: {},
        additionalProperties: false,
      });
    }
    const acting = tools.filter(({ name }) => Object.hasOwn(FOREMAN_ACTING_TOOLS, name));
    expect(acting).toHaveLength(3);
    for (const tool of acting) {
      expect(tool.annotations?.readOnlyHint).toBe(false);
      expect(tool.annotations?.openWorldHint).toBe(false);
      expect(tool.description).toBe(
        FOREMAN_ACTING_TOOLS[tool.name as keyof typeof FOREMAN_ACTING_TOOLS],
      );
    }
  });

  test.each([
    ["send_prompt", ["target", "agent", "text"], ["target", "agent", "text"]],
    ["stop_agent", ["target", "agent"], ["target", "agent"]],
    [
      "answer_permission",
      ["target", "agent", "request", "decision", "message"],
      ["target", "agent", "request", "decision"],
    ],
  ])(
    "%s takes its parameters as strings, advertised as fffactory's own JSON Schema",
    async (name, properties, required) => {
      const { url } = await serving();
      const client = await connected(url);
      const tool = (await client.listTools()).tools.find((listed) => listed.name === name);
      const schema = tool?.inputSchema as {
        type: string;
        properties: Record<string, { type: string; enum?: string[] }>;
        required: string[];
        additionalProperties: boolean;
      };
      expect(schema.type).toBe("object");
      expect(Object.keys(schema.properties)).toEqual(properties);
      expect(Object.values(schema.properties).every(({ type }) => type === "string")).toBe(true);
      expect(schema.required).toEqual(required);
      expect(schema.additionalProperties).toBe(false);
      if (name === "answer_permission")
        expect(schema.properties.decision?.enum).toEqual(["allow", "deny"]);
    },
  );

  test.each([
    ["runs_across_workers", "runs", RUNS],
    ["stuck_agents", "stuck", STUCK],
    ["dispatch_status", "status", STATUS],
    ["blocked_work", "blocked", BLOCKED],
  ] as const)("%s answers its read's shape as JSON, reading afresh", async (name, read, shape) => {
    const { url, asked } = await serving();
    const client = await connected(url);
    expect(textOf(await client.callTool({ name }))).toEqual(shape);
    expect(textOf(await client.callTool({ name }))).toEqual(shape);
    expect(asked).toEqual([read, read]);
  });
});

describe("authorization (foreman §Authorization)", () => {
  test("a user's device is accepted, asked by the peer's address", async () => {
    const { url, identities } = await serving(USER);
    const client = await connected(url);
    await client.listTools();
    expect(identities.asked.length).toBeGreaterThan(0);
    expect(new Set(identities.asked)).toEqual(new Set(["127.0.0.1"]));
  });

  test.each([
    [
      "a tagged node",
      { kind: "tagged" } as const,
      "a tagged node is refused; the foreman answers a user's device only",
    ],
    [
      "an unresolved peer",
      { kind: "unresolved", reason: "tailscaled did not identify it (exit status 1)" } as const,
      "the peer could not be identified (tailscaled did not identify it (exit status 1))",
    ],
  ])("%s is refused before anything is read", async (_, identity, reason) => {
    const { url, asked } = await serving(identity);
    const response = await initialize(url);
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32001, message: reason },
    });
    await expect(connected(url)).rejects.toThrow();
    expect(asked).toEqual([]);
  });

  test("every request is authorized afresh: a peer refused mid-session reads nothing more", async () => {
    const { url, asked, identities } = await serving(USER);
    const client = await connected(url);
    await client.callTool({ name: "stuck_agents" });
    identities.answer({ kind: "tagged" });
    await expect(client.callTool({ name: "stuck_agents" })).rejects.toThrow();
    expect(asked).toEqual(["stuck"]);
  });

  test("a browser page is refused whoever the peer is, asking nothing", async () => {
    const { url, identities } = await serving(USER);
    const response = await initialize(url, { origin: "http://evil.example" });
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32001, message: "the foreman's MCP answers no browser page" },
    });
    expect(identities.asked).toEqual([]);
  });
});

describe("health (foreman §The MCP surface)", () => {
  test("answers ok without identity, even to a peer the tools refuse", async () => {
    const { url, port, identities } = await serving({ kind: "tagged" });
    const response = await fetch(`http://127.0.0.1:${port}/health`);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("ok");
    expect(identities.asked).toEqual([]);
    expect(url).toBe(`http://127.0.0.1:${port}/mcp`);
  });

  test("mcp-proxy's /ping answers pong without identity", async () => {
    const { port, identities } = await serving({ kind: "tagged" });
    const response = await fetch(`http://127.0.0.1:${port}/ping`);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("pong");
    expect(identities.asked).toEqual([]);
  });

  test("/ready is not served: no peer learns how many sessions are open", async () => {
    const { port, identities } = await serving({ kind: "tagged" });
    for (const method of ["GET", "HEAD"]) {
      const response = await fetch(`http://127.0.0.1:${port}/ready`, { method });
      expect(response.status).toBe(404);
      expect(await response.text()).toBe("");
    }
    expect(identities.asked).toEqual([]);
  });
});

describe("where it listens (foreman §The MCP surface)", () => {
  test("on the address it is given alone, never every address", async () => {
    const { port } = await serving();
    expect((await fetch(`http://127.0.0.1:${port}/health`)).status).toBe(200);
    await expect(fetch(`http://127.0.0.2:${port}/health`)).rejects.toThrow();
  });

  test("a port already taken is a failure in fffactory's words", async () => {
    const { port } = await serving();
    const again = await startForemanServer({
      reads: fakeReads().reads,
      acts: fakeActs().acts,
      authorize: async () => ({
        ok: true,
        identity: { kind: "tailnet", login: "operator@example.com" },
      }),
      host: "127.0.0.1",
      port,
      release: RELEASE,
    });
    expect(again).toEqual({
      ok: false,
      reason: `the foreman could not listen on 127.0.0.1:${port} (EADDRINUSE)`,
    });
  });
});

function configuredTarget(key: HostKey): ConfiguredTarget {
  return {
    key,
    hostname: `${FACTORY}-${key}`,
    paseo_password_secret:
      `arn:aws:secretsmanager:eu-west-2:123456789012:secret:fff-aaaa1111/paseo-${key}-AbCdEf` as SecretReference,
    lanes: { epic: 1, issue: 1 },
  };
}

const CONFIGURATION: ForemanConfiguration = {
  protocol_version: 2,
  factory_id: FACTORY,
  host_key: BUILDER,
  dispatch: { enabled: false },
  repositories: [],
  targets: [configuredTarget(BUILDER)],
};

describe("host foreman serve (foreman §The MCP surface)", () => {
  const roots: string[] = [];
  afterEach(async () => {
    for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
  });

  async function worker(configuration: string | undefined) {
    const root = await mkdtemp(join(tmpdir(), "fffactory-foreman-"));
    roots.push(root);
    if (configuration !== undefined) {
      const path = join(root, FOREMAN_CONFIGURATION);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, configuration);
    }
    return root;
  }

  async function seams(overrides: Partial<ForemanSeams> = {}): Promise<ForemanSeams> {
    const listed: WorkerRuns = { kind: "listed", runs: [] };
    const target: DispatchTarget = readTarget(async () => listed);
    return {
      port: await freePort(),
      address: { ipv4: async () => ({ ok: true, address: "127.0.0.1" }) },
      identities: fakeIdentities(USER).source,
      targetOf: () => target,
      pullRequests: async () => ({ kind: "listed", pulls: [] }),
      clock: systemClock,
      budgetMs: 1_000,
      now: () => new Date("2026-12-22T10:00:00.000Z"),
      ...overrides,
    };
  }

  function served(result: ForemanServing) {
    if (result.kind !== "serving") throw new Error(result.reason);
    stops.push(() => result.stop());
    return result;
  }

  test("reads its configuration, listens on the tailnet address and answers every target", async () => {
    const root = await worker(foremanConfigurationText(CONFIGURATION));
    const given = await seams();
    const result = served(
      await workerForeman({ root, run: unused, release: RELEASE }, given).serveForeman(),
    );
    expect(result.url).toBe(`http://127.0.0.1:${given.port}/mcp`);
    const client = await connected(result.url);
    expect(textOf(await client.callTool({ name: "runs_across_workers" }))).toEqual([
      { key: BUILDER, kind: "listed", runs: [] },
    ]);
  });

  test("runs show the open pull request their repository's list gives, listed through the seams", async () => {
    const product = {
      key: "product",
      remote: "https://github.com/example/product",
      path: "product",
      branch: "main",
    };
    const root = await worker(
      foremanConfigurationText({ ...CONFIGURATION, repositories: [product] }),
    );
    const onBranch: WorkerRuns = {
      kind: "listed",
      runs: [
        {
          id: "a1",
          state: "working",
          dispatched: true,
          work: { kind: "epic", repository: "product", workItem: 101 },
          lane: "epic",
          workspace: { branch: "feat/x" },
        },
      ],
    };
    const listed: string[] = [];
    const given = await seams({
      targetOf: () => readTarget(async () => onBranch),
      pullRequests: async (repository) => {
        listed.push(repository.key);
        const { kind: _, ...pull } = PR_273;
        return { kind: "listed", pulls: [{ ...pull, crossRepository: false }] };
      },
    });
    const result = served(
      await workerForeman({ root, run: unused, release: RELEASE }, given).serveForeman(),
    );
    const client = await connected(result.url);
    expect(textOf(await client.callTool({ name: "runs_across_workers" }))).toEqual([
      {
        key: BUILDER,
        kind: "listed",
        runs: [
          {
            id: "a1",
            state: "working",
            work: { kind: "epic", repository: "product", workItem: 101 },
            lane: "epic",
            workspace: { branch: "feat/x" },
            pr: PR_273,
          },
        ],
      },
    ]);
    expect(listed).toEqual(["product"]);
  });

  test("dispatch status reads the last tick under its root and the timer from systemd", async () => {
    const root = await worker(foremanConfigurationText(CONFIGURATION));
    const skipped = {
      started: "2026-12-13T10:00:00.000Z",
      finished: "2026-12-13T10:00:01.000Z",
      outcome: "skipped",
      reason: "dispatch is not active for this host",
    } as const;
    await mkdir(dirname(join(root, LAST_TICK)), { recursive: true });
    await writeFile(join(root, LAST_TICK), lastTickJson(skipped));
    const run = systemctl("active", {
      unitFile: "enabled",
      active: "active",
      next: 1797185421127128,
    });
    const result = served(
      await workerForeman({ root, run, release: RELEASE }, await seams()).serveForeman(),
    );
    const client = await connected(result.url);
    expect(textOf(await client.callTool({ name: "dispatch_status" }))).toEqual({
      host: BUILDER,
      dispatch: { enabled: false },
      tick: {
        last: { state: "recorded", ...skipped },
        timer: { enabled: true, active: "active", next: "2026-12-13T18:10:21.127Z" },
      },
      targets: [
        { key: BUILDER, kind: "listed", slots: { epic: 1, issue: 1 }, busy: { epic: 0, issue: 0 } },
      ],
    });
  });

  test("blocked work joins the last tick under its root to the runs read through the seams", async () => {
    const product = {
      key: "product",
      remote: "https://github.com/example/product",
      path: "product",
      branch: "main",
    };
    const root = await worker(
      foremanConfigurationText({ ...CONFIGURATION, repositories: [product] }),
    );
    const times = {
      started: "2026-12-21T10:00:00.000Z",
      finished: "2026-12-21T10:00:42.000Z",
    } as const;
    await mkdir(dirname(join(root, LAST_TICK)), { recursive: true });
    await writeFile(
      join(root, LAST_TICK),
      lastTickJson({
        ...times,
        outcome: "dispatched",
        summary: {
          host: "fff-aaaa1111-builder-1",
          cap: {},
          running: {},
          unknown: [],
          considered: [{ repository: "product", epic: 270 }],
          skipped: [SKIP_270],
          started: [],
          running_after: {},
        },
      }),
    );
    const onBranch: WorkerRuns = {
      kind: "listed",
      runs: [
        {
          id: "b1",
          state: "finished",
          dispatched: true,
          work: { kind: "issue", repository: "product", workItem: 272 },
          lane: "issue",
          workspace: { branch: "feat/x" },
        },
      ],
    };
    const given = await seams({
      targetOf: () => readTarget(async () => onBranch),
      pullRequests: async () => {
        const { kind: _, ...pull } = PR_273;
        return { kind: "listed", pulls: [{ ...pull, crossRepository: false }] };
      },
    });
    const result = served(
      await workerForeman(
        { root, run: systemctl("inactive"), release: RELEASE },
        given,
      ).serveForeman(),
    );
    const client = await connected(result.url);
    expect(textOf(await client.callTool({ name: "blocked_work" }))).toEqual({
      tick: { state: "recorded", ...times, outcome: "dispatched" },
      skipped: [
        {
          ...SKIP_270,
          held_by: [
            {
              target: BUILDER,
              kind: "run",
              run: {
                id: "b1",
                state: "finished",
                work: { kind: "issue", repository: "product", workItem: 272 },
                lane: "issue",
                workspace: { branch: "feat/x" },
                pr: PR_273,
              },
            },
          ],
        },
      ],
    });
  });

  test("closed settles once it stops", async () => {
    const root = await worker(foremanConfigurationText(CONFIGURATION));
    const result = served(
      await workerForeman({ root, run: unused, release: RELEASE }, await seams()).serveForeman(),
    );
    await result.stop();
    await result.closed;
  });

  test.each([
    ["missing", undefined, "/etc/fffactory/foreman.json is missing"],
    [
      "invalid",
      "{}",
      "/etc/fffactory/foreman.json is invalid: protocol_version must be an integer",
    ],
  ])(
    "a configuration %s is a failure, never a default, listening nowhere",
    async (_, text, reason) => {
      const root = await worker(text);
      const given = await seams();
      expect(
        await workerForeman({ root, run: unused, release: RELEASE }, given).serveForeman(),
      ).toEqual({ kind: "failed", reason });
      await expect(fetch(`http://127.0.0.1:${given.port}/health`)).rejects.toThrow();
    },
  );

  test("no tailnet address to listen on is a failure, listening nowhere", async () => {
    const root = await worker(foremanConfigurationText(CONFIGURATION));
    const given = await seams({
      address: {
        ipv4: async () => ({
          ok: false,
          reason: "tailscaled reported no tailnet IPv4 address to listen on",
        }),
      },
    });
    expect(
      await workerForeman({ root, run: unused, release: RELEASE }, given).serveForeman(),
    ).toEqual({
      kind: "failed",
      reason: "tailscaled reported no tailnet IPv4 address to listen on",
    });
    await expect(fetch(`http://127.0.0.1:${given.port}/health`)).rejects.toThrow();
  });
});

const unused = async (): Promise<ProcessOutcome> => {
  throw new Error("no command was expected");
};

describe("the tools that act (foreman §The tools that act)", () => {
  const roots: string[] = [];
  afterEach(async () => {
    for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
  });

  const AT = new Date("2026-12-22T10:00:00.000Z");
  const PROMPT = "please clean up";
  const WAITING_RUN = {
    id: "a1",
    state: "needs_input",
    dispatched: false,
    waiting: [{ id: "permission-1", kind: "tool", name: "Bash", detail: "bun test" }],
  } as const;
  const IDLE_RUN = { id: "a2", state: "finished", dispatched: true } as const;

  /** The foreman served over a temporary root, its one target answering `runs` and acting. */
  async function acting(
    options: {
      runs?: WorkerRuns;
      identity?: PeerIdentity;
      outcome?: Parameters<typeof actingTarget>[1];
    } = {},
  ) {
    const root = await mkdtemp(join(tmpdir(), "fffactory-foreman-acts-"));
    roots.push(root);
    const path = join(root, FOREMAN_CONFIGURATION);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, foremanConfigurationText(CONFIGURATION));
    const runs = options.runs ?? { kind: "listed", runs: [WAITING_RUN, IDLE_RUN] };
    const { target, acts } = actingTarget(async () => runs, options.outcome);
    const identities = fakeIdentities(options.identity ?? USER);
    const seams: ForemanSeams = {
      port: await freePort(),
      address: { ipv4: async () => ({ ok: true, address: "127.0.0.1" }) },
      identities: identities.source,
      targetOf: () => target,
      pullRequests: async () => ({ kind: "listed", pulls: [] }),
      clock: systemClock,
      budgetMs: 1_000,
      now: () => AT,
    };
    const result = await workerForeman(
      { root, run: unused, release: RELEASE },
      seams,
    ).serveForeman();
    if (result.kind !== "serving") throw new Error(result.reason);
    stops.push(() => result.stop());
    const client = await connected(result.url);
    const logged = async () => {
      const text = await readFile(join(root, FOREMAN_ACTIONS), "utf8").catch(() => "");
      return text
        .split("\n")
        .slice(0, -1)
        .map((line) => {
          const parsed = parseForemanAction(line);
          if (!parsed.ok) throw new Error(`unreadable line: ${line}`);
          return parsed.document;
        });
    };
    return { client, acts, identities, logged, root };
  }

  const answered = (result: unknown) => ({
    isError: (result as { isError?: boolean }).isError ?? false,
    answer: textOf(result),
  });

  test("send_prompt to an agent waiting on a permission is refused with the next action, sending nothing", async () => {
    const { client, acts, logged } = await acting();
    const reason =
      "a1 is waiting on a permission: answer it with answer_permission, or stop_agent then send_prompt";
    expect(
      answered(
        await client.callTool({
          name: "send_prompt",
          arguments: { target: "builder-1", agent: "a1", text: PROMPT },
        }),
      ),
    ).toEqual({ isError: true, answer: { outcome: "refused", reason, log: { written: true } } });
    expect(acts).toEqual([]);
    expect(await logged()).toEqual([
      {
        at: AT,
        identity: { kind: "tailnet", login: "operator@example.com" },
        tool: "send_prompt",
        target: "builder-1",
        agent: "a1",
        outcome: "refused",
        reason,
        text: actionTextDigest(PROMPT),
      },
    ]);
  });

  const operator = { kind: "tailnet", login: "operator@example.com" } as const;
  const line = (fields: Record<string, unknown>) =>
    ({ at: AT, identity: operator, ...fields }) as unknown as ForemanAction;

  test("send_prompt sends the text to a listed agent and logs its digest, never the text", async () => {
    const { client, acts, logged, root } = await acting();
    expect(
      answered(
        await client.callTool({
          name: "send_prompt",
          arguments: { target: "builder-1", agent: "a2", text: PROMPT },
        }),
      ),
    ).toEqual({ isError: false, answer: { outcome: "done", log: { written: true } } });
    expect(acts).toEqual([{ method: "sendPrompt", agent: "a2", text: PROMPT }]);
    expect(await logged()).toEqual([
      line({
        tool: "send_prompt",
        target: "builder-1",
        agent: "a2",
        outcome: "done",
        text: actionTextDigest(PROMPT),
      }),
    ]);
    expect(await readFile(join(root, FOREMAN_ACTIONS), "utf8")).not.toContain(PROMPT);
  });

  test("stop_agent stops any listed agent, one waiting on a permission among them", async () => {
    const { client, acts, logged } = await acting();
    const result = await client.callTool({
      name: "stop_agent",
      arguments: { target: "builder-1", agent: "a1" },
    });
    expect(answered(result)).toEqual({
      isError: false,
      answer: { outcome: "done", log: { written: true } },
    });
    expect(acts).toEqual([{ method: "stop", agent: "a1" }]);
    expect(await logged()).toEqual([
      line({ tool: "stop_agent", target: "builder-1", agent: "a1", outcome: "done" }),
    ]);
  });

  test("answer_permission allows a request the agent waits on, once", async () => {
    const { client, acts, logged } = await acting();
    const result = await client.callTool({
      name: "answer_permission",
      arguments: { target: "builder-1", agent: "a1", request: "permission-1", decision: "allow" },
    });
    expect(answered(result).answer).toEqual({ outcome: "done", log: { written: true } });
    expect(acts).toEqual([
      {
        method: "answerPermission",
        agent: "a1",
        request: "permission-1",
        answer: { decision: "allow" },
      },
    ]);
    expect(await logged()).toEqual([
      line({
        tool: "answer_permission",
        target: "builder-1",
        agent: "a1",
        outcome: "done",
        request: "permission-1",
        decision: "allow",
      }),
    ]);
  });

  test("answer_permission denies with a message, logging its digest, never the message", async () => {
    const { client, acts, logged, root } = await acting();
    const message = "use the staging bucket";
    await client.callTool({
      name: "answer_permission",
      arguments: {
        target: "builder-1",
        agent: "a1",
        request: "permission-1",
        decision: "deny",
        message,
      },
    });
    expect(acts).toEqual([
      {
        method: "answerPermission",
        agent: "a1",
        request: "permission-1",
        answer: { decision: "deny", message },
      },
    ]);
    expect(await logged()).toEqual([
      line({
        tool: "answer_permission",
        target: "builder-1",
        agent: "a1",
        outcome: "done",
        request: "permission-1",
        decision: "deny",
        message: actionTextDigest(message),
      }),
    ]);
    expect(await readFile(join(root, FOREMAN_ACTIONS), "utf8")).not.toContain(message);
  });

  test.each(["allow", "deny"] as const)(
    "answer_permission with %s and an empty message sends and logs none",
    async (decision) => {
      const { client, acts, logged } = await acting();
      const result = await client.callTool({
        name: "answer_permission",
        arguments: {
          target: "builder-1",
          agent: "a1",
          request: "permission-1",
          decision,
          message: "",
        },
      });
      expect(answered(result)).toEqual({
        isError: false,
        answer: { outcome: "done", log: { written: true } },
      });
      expect(acts).toEqual([
        { method: "answerPermission", agent: "a1", request: "permission-1", answer: { decision } },
      ]);
      expect(await logged()).toEqual([
        line({
          tool: "answer_permission",
          target: "builder-1",
          agent: "a1",
          outcome: "done",
          request: "permission-1",
          decision,
        }),
      ]);
    },
  );

  test("each line carries the identity the authorization seam accepted for that call", async () => {
    const { client, identities, logged } = await acting({
      identity: { kind: "user", login: "someone.else@example.com" },
    });
    await client.callTool({ name: "stop_agent", arguments: { target: "builder-1", agent: "a2" } });
    identities.answer({ kind: "user", login: "operator@example.com" });
    await client.callTool({ name: "stop_agent", arguments: { target: "builder-1", agent: "a2" } });
    expect((await logged()).map(({ identity }) => identity)).toEqual([
      { kind: "tailnet", login: "someone.else@example.com" },
      { kind: "tailnet", login: "operator@example.com" },
    ]);
  });

  test.each([
    [
      "an undeclared target",
      "stop_agent",
      { target: "builder-9", agent: "a2" },
      "builder-9 is not a target the foreman reads: name a target runs_across_workers lists",
      { target: "builder-9", agent: "a2" },
    ],
    [
      "a target that is not a host key",
      "stop_agent",
      { target: "not a key", agent: "a2" },
      "the target is not a host key: name a target runs_across_workers lists",
      { target: null, agent: "a2" },
    ],
    [
      "an agent not listed there",
      "stop_agent",
      { target: "builder-1", agent: "a2b" },
      "a2b is not listed on builder-1: name an agent runs_across_workers lists there",
      { target: "builder-1", agent: "a2b" },
    ],
    [
      "a request the agent is not waiting on",
      "answer_permission",
      { target: "builder-1", agent: "a1", request: "permission-2", decision: "allow" },
      "a1 is not waiting on that request: answer one stuck_agents lists for it",
      { target: "builder-1", agent: "a1", request: "permission-2", decision: "allow" },
    ],
  ] as const)("%s is refused before acting, and logged", async (_, name, args, reason, fields) => {
    const { client, acts, logged } = await acting();
    expect(answered(await client.callTool({ name, arguments: args }))).toEqual({
      isError: true,
      answer: { outcome: "refused", reason, log: { written: true } },
    });
    expect(acts).toEqual([]);
    expect(await logged()).toEqual([line({ tool: name, ...fields, outcome: "refused", reason })]);
  });

  test("a prompt over the limit is refused before acting, logged by its digest", async () => {
    const { client, acts, logged } = await acting();
    const text = "x".repeat(ACT_TEXT_LIMIT + 1);
    const result = await client.callTool({
      name: "send_prompt",
      arguments: { target: "builder-1", agent: "a2", text },
    });
    const reason = "the prompt is larger than 65536 bytes: send a shorter one";
    expect(answered(result).answer).toEqual({ outcome: "refused", reason, log: { written: true } });
    expect(acts).toEqual([]);
    expect(await logged()).toEqual([
      line({
        tool: "send_prompt",
        target: "builder-1",
        agent: "a2",
        outcome: "refused",
        reason,
        text: actionTextDigest(text),
      }),
    ]);
  });

  test("an unreadable target is refused with its reason, and logged", async () => {
    const { client, acts, logged } = await acting({
      runs: { kind: "unknown", reason: "Paseo could not be reached" },
    });
    const reason =
      "builder-1 could not be read: Paseo could not be reached; act once runs_across_workers lists it";
    const result = await client.callTool({
      name: "stop_agent",
      arguments: { target: "builder-1", agent: "a2" },
    });
    expect(answered(result).answer).toEqual({ outcome: "refused", reason, log: { written: true } });
    expect(acts).toEqual([]);
    expect(await logged()).toEqual([
      line({ tool: "stop_agent", target: "builder-1", agent: "a2", outcome: "refused", reason }),
    ]);
  });

  test.each([
    ["failed", "Paseo refused the stop"],
    ["unknown", "the connection to Paseo was lost once the act was asked"],
  ] as const)("an act the target answers %s is answered and logged so", async (kind, reason) => {
    const { client, acts, logged } = await acting({ outcome: async () => ({ kind, reason }) });
    const result = await client.callTool({
      name: "stop_agent",
      arguments: { target: "builder-1", agent: "a2" },
    });
    expect(answered(result)).toEqual({
      isError: true,
      answer: { outcome: kind, reason, log: { written: true } },
    });
    expect(acts).toHaveLength(1);
    expect(await logged()).toEqual([
      line({ tool: "stop_agent", target: "builder-1", agent: "a2", outcome: kind, reason }),
    ]);
  });

  test("a log it cannot write is said in the answer and never undoes the act", async () => {
    const { client, acts, root } = await acting();
    await mkdir(join(root, FOREMAN_ACTIONS), { recursive: true });
    const result = await client.callTool({
      name: "stop_agent",
      arguments: { target: "builder-1", agent: "a2" },
    });
    expect(answered(result)).toEqual({
      isError: false,
      answer: {
        outcome: "done",
        log: { written: false, reason: "the action log could not be written (EISDIR)" },
      },
    });
    expect(acts).toEqual([{ method: "stop", agent: "a2" }]);
  });
});

describe("the tools that act, as served (foreman §The tools that act, §Authorization)", () => {
  test("each tool hands its call to the acts with the identity the seam accepted", async () => {
    const { url, calls } = await serving({ kind: "user", login: "someone@example.com" });
    const client = await connected(url);
    const identity: CallerIdentity = { kind: "tailnet", login: "someone@example.com" };
    await client.callTool({
      name: "send_prompt",
      arguments: { target: "builder-1", agent: "a1", text: "hi" },
    });
    await client.callTool({ name: "stop_agent", arguments: { target: "builder-1", agent: "a1" } });
    await client.callTool({
      name: "answer_permission",
      arguments: {
        target: "builder-1",
        agent: "a1",
        request: "p-1",
        decision: "deny",
        message: "",
      },
    });
    expect(calls).toEqual([
      { identity, call: { tool: "send_prompt", target: "builder-1", agent: "a1", text: "hi" } },
      { identity, call: { tool: "stop_agent", target: "builder-1", agent: "a1" } },
      {
        identity,
        call: {
          tool: "answer_permission",
          target: "builder-1",
          agent: "a1",
          request: "p-1",
          decision: "deny",
          message: "",
        },
      },
    ]);
  });

  test.each([
    ["a missing parameter", { target: "builder-1", agent: "a1" }, "text: is required"],
    [
      "a parameter not a string",
      { target: "builder-1", agent: "a1", text: 7 },
      "text: must be a string",
    ],
    [
      "a parameter the tool does not take",
      { target: "builder-1", agent: "a1", text: "hi", "sk-live-SECRET": "x" },
      "root: a field this tool does not take was given",
    ],
  ])("%s is refused before the tool runs, naming no value", async (_, args, problem) => {
    const { url, calls } = await serving();
    const client = await connected(url);
    const result = await client.callTool({ name: "send_prompt", arguments: args });
    expect(result.isError).toBe(true);
    const text = (result.content as { text: string }[])[0]?.text ?? "";
    expect(text).toContain(problem);
    expect(text).not.toContain("SECRET");
    expect(calls).toEqual([]);
  });

  test("a decision neither allow nor deny is refused before the tool runs", async () => {
    const { url, calls } = await serving();
    const client = await connected(url);
    const result = await client.callTool({
      name: "answer_permission",
      arguments: { target: "builder-1", agent: "a1", request: "p-1", decision: "always" },
    });
    expect(result.isError).toBe(true);
    expect((result.content as { text: string }[])[0]?.text).toContain(
      "decision: must be allow or deny",
    );
    expect(calls).toEqual([]);
  });

  test("a peer refused mid-session acts on nothing", async () => {
    const { url, calls, identities } = await serving(USER);
    const client = await connected(url);
    identities.answer({ kind: "tagged" });
    await expect(
      client.callTool({ name: "stop_agent", arguments: { target: "builder-1", agent: "a1" } }),
    ).rejects.toThrow();
    expect(calls).toEqual([]);
  });
});

describe("the production seams (foreman §The MCP surface, §Reading the factory)", () => {
  function scripted(answer: (argv: readonly string[]) => ProcessOutcome) {
    const calls: { argv: readonly string[]; timeoutMs: number; options?: ProcessOptions }[] = [];
    const run = async (argv: readonly string[], timeoutMs: number, options?: ProcessOptions) => {
      calls.push({ argv, timeoutMs, ...(options === undefined ? {} : { options }) });
      return answer(argv);
    };
    return { calls, run };
  }

  test("listen on port 6768 at the address tailscaled reports, each act timed by the system clock", async () => {
    const { calls, run } = scripted(() => ({
      kind: "exited",
      exitCode: 0,
      stdout: "100.64.0.7\n",
      stderr: "",
    }));
    const given = foremanSeams({ run });
    expect(given.port).toBe(6768);
    const before = Date.now();
    const now = given.now().getTime();
    expect(now).toBeGreaterThanOrEqual(before);
    expect(now).toBeLessThanOrEqual(Date.now());
    expect(await given.address.ipv4()).toEqual({ ok: true, address: "100.64.0.7" });
    expect(calls.map(({ argv }) => argv)).toEqual([["/usr/bin/tailscale", "ip", "-4"]]);
  });

  test("read a target's password as the unprivileged service account, with the instance role alone", async () => {
    const { calls, run } = scripted(() => ({
      kind: "exited",
      exitCode: 254,
      stdout: "",
      stderr:
        "An error occurred (AccessDeniedException) when calling the GetSecretValue operation: no",
    }));
    const given = foremanSeams({ run });
    expect(await given.targetOf(configuredTarget(BUILDER)).runs()).toEqual({
      kind: "unknown",
      reason: "Paseo password: reading its secret failed (AccessDeniedException)",
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.argv[0]).toBe("/usr/bin/aws");
    expect(calls[0]?.options).toEqual({ env: INSTANCE_ROLE_AWS_ENV });
    expect(INSTANCE_ROLE_AWS_ENV).toEqual({
      PATH: "/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
      HOME: "/home/factory",
      LANG: "C.UTF-8",
      AWS_PAGER: "",
      AWS_CONFIG_FILE: "/dev/null",
      AWS_SHARED_CREDENTIALS_FILE: "/dev/null",
    });
  });
});

describe("the production seams' pull requests (foreman §The reads)", () => {
  test("list a repository's open pull requests with gh as the service's account, in the tick's environment", async () => {
    const calls: { argv: readonly string[]; timeoutMs: number; options?: ProcessOptions }[] = [];
    const run = async (argv: readonly string[], timeoutMs: number, options?: ProcessOptions) => {
      calls.push({ argv, timeoutMs, ...(options === undefined ? {} : { options }) });
      return { kind: "exited", exitCode: 0, stdout: "[]", stderr: "" } as const;
    };
    const given = foremanSeams({ run });
    const product = {
      key: "product",
      remote: "https://github.com/example/product",
      path: "product",
      branch: "main",
    };
    expect(await given.pullRequests(product)).toEqual({ kind: "listed", pulls: [] });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.argv.slice(0, 5)).toEqual(["gh", "pr", "list", "--repo", "example/product"]);
    expect(calls[0]?.timeoutMs).toBe(10_000);
    expect(calls[0]?.options).toEqual({ env: GH_ENVIRONMENT });
  });
});

describe("the compiled server (foreman §The MCP surface)", () => {
  test("bundles into a compiled executable, as scripts/build.ts compiles one, and answers there", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fffactory-foreman-server-"));
    let child: ReturnType<typeof Bun.spawn> | undefined;
    try {
      const outfile = join(dir, "foreman-server");
      const built = await Bun.build({
        entrypoints: [join(import.meta.dir, "../support/foreman-server-main.ts")],
        compile: { target: `bun-${process.platform}-${process.arch}` as never, outfile },
        external: [...UNBUNDLED],
      });
      expect(built.success).toBe(true);
      const port = await freePort();
      child = Bun.spawn([outfile, String(port)], {
        stdout: "pipe",
        stderr: "pipe",
        env: { PATH: "/usr/bin:/bin" },
      });
      const deadline = Date.now() + 20_000;
      let healthy = false;
      while (!healthy && Date.now() < deadline) {
        healthy = await fetch(`http://127.0.0.1:${port}/health`).then(
          (response) => response.ok,
          () => false,
        );
        if (!healthy) await Bun.sleep(50);
      }
      expect(healthy).toBe(true);
      const client = await connected(`http://127.0.0.1:${port}/mcp`);
      const { tools } = await client.listTools();
      expect(tools.map(({ name }) => name).sort()).toEqual(
        [...Object.keys(FOREMAN_TOOLS), ...Object.keys(FOREMAN_ACTING_TOOLS)].sort(),
      );
      expect(textOf(await client.callTool({ name: "runs_across_workers" }))).toEqual([
        { key: "builder-1", kind: "listed", runs: [] },
      ]);
      // The acting tools' parameters are fffactory's own JSON Schema: no converter is loaded.
      const prompt = tools.find(({ name }) => name === "send_prompt");
      expect(Object.keys(prompt?.inputSchema.properties ?? {})).toEqual([
        "target",
        "agent",
        "text",
      ]);
      expect(
        textOf(
          await client.callTool({
            name: "stop_agent",
            arguments: { target: "builder-1", agent: "a1" },
          }),
        ),
      ).toEqual({ outcome: "done", log: { written: true } });
    } finally {
      child?.kill();
      await child?.exited;
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
