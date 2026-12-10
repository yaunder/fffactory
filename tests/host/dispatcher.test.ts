/**
 * The worker's dispatcher (`docs/specs/dispatch.md` §The dispatcher, §Capacity), the port of the
 * Python `factory-dispatch`, run in process as `factory` against a worker laid out in a
 * temporary root: a real local Git remote standing in for GitHub's (`insteadOf`), the release's
 * real FFFlow adoption check and repository program, a stand-in `gh` on the caller's PATH, and a
 * fake execution backend holding the test's runs (or, where a case goes through the Paseo
 * adapter end to end, the real one over a stand-in for its auth wrapper). Each case is one of
 * the Python tests', named in the epic's mapping. The exact Paseo commands are the adapter's,
 * proved in `paseo-backend.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type AgentState, parseActivityDocument } from "../../src/domain/control-plane";
import {
  DISPATCH_PROJECTION_PATH,
  dispatchProjection,
  dispatchProjectionJson,
} from "../../src/domain/dispatch-projection";
import { type Pickup, pickupComment } from "../../src/domain/dispatch-policy";
import { NOT_PLACED } from "../../src/domain/dispatch-preparation";
import { hostProjection, hostProjectionJson } from "../../src/domain/host-projection";
import { WORKER_PATHS } from "../../src/domain/host-protocol";
import type { FactoryId, HostKey, Lanes, Release } from "../../src/domain/instance";
import {
  ADOPTION_CHECK,
  REPOSITORY_MANIFEST_PATH,
  SYNC_SCRIPT,
} from "../../src/domain/repository-placement";
import {
  type Lane,
  type LaunchedWork,
  laneOf,
  type Run,
  type RunRequest,
  type WorkerRuns,
} from "../../src/domain/run";
import type { ApplySystem } from "../../src/host/apply";
import {
  DISPATCH_LOCK,
  type DispatchCaller,
  type DispatchTick,
  workerDispatcher,
} from "../../src/host/dispatcher";
import { executionBackend } from "../../src/host/execution-backend";
import { flockExclusive } from "../../src/host/install-lock";
import { RETIRED_DISPATCH_LOCK } from "../../src/host/paseo-backend";
import { bunProcessRunner } from "../../src/infrastructure/local-tool-probe";
import { fakeExecutionBackend } from "../support/fake-execution-backend";

const REPOSITORY_STEPS = join(import.meta.dir, "../../assets/steps/repositories");
const HOST = "test-host";
const REMOTE = "https://github.com/acme/product.git";
/** Dispatch's own GitHub login, as the stand-in `gh` answers `gh api user`. */
const LOGIN = "factory-bot";
/** Each case clones, commits and runs the release's real repository programs. */
const SLOW = 60_000;

let root: string;
let files: ReturnType<typeof paths>;
let environment: Record<string, string>;
let schedule: {
  cron: string;
  timezone: string;
  provider: string;
  model: string;
  mode: string;
  cwd: string;
};

function paths(base: string) {
  return {
    bin: join(base, "bin"),
    remote: join(base, "remote.git"),
    checkout: join(base, "workspace/repos/product"),
    cwd: join(base, "home/factory"),
    agents: join(base, "agents.json"),
    rows: join(base, "paseo-rows.json"),
    rowsFail: join(base, "paseo-rows-fail"),
    run: join(base, "run.json"),
    ls: join(base, "ls.jsonl"),
    gh: join(base, "gh.jsonl"),
    comments: join(base, "comments.json"),
    issues: join(base, "issues.json"),
    prs: join(base, "prs.json"),
    commentFails: join(base, "comment-fails"),
    sync: join(base, "sync-calls"),
    gitconfig: join(base, "gitconfig"),
  };
}

/**
 * A stand-in program: a shell wrapper running a script by Bun itself, with the stand-in's paths
 * written into it (Bun would read a `.sh` script as its own shell's).
 */
async function standIn(path: string, body: string) {
  await mkdir(dirname(path), { recursive: true });
  const header = [
    'const { appendFileSync, existsSync, readFileSync, writeFileSync } = require("node:fs");',
    `const files = ${JSON.stringify(files)};`,
    "const a = process.argv.slice(2);",
  ].join("\n");
  await writeFile(`${path}.js`, `${header}\n${body}\n`);
  await writeFile(path, `#!/bin/sh\nexec '${process.execPath}' '${path}.js' "$@"\n`, {
    mode: 0o755,
  });
}

/**
 * GitHub as the Python test's mock answered it, by MOCK_READINESS, and its issues' comments: read
 * from the test's world by issue, a posted one, its body from standard input, added to it as
 * dispatch's login's (`factory-bot`), and refused while `commentFails` is there. The test's other
 * issues (`issues`) are listed as GitHub filters by label and state, and viewed by number; its
 * open pull requests (`prs`), when given, replace the mode's.
 */
const GH = String.raw`
const entry = { args: a, marker: process.env.MOCK_MARKER ?? null };
const posting = a[0] === "issue" && a[1] === "comment";
if (posting) Object.assign(entry, { stdin: readFileSync(0, "utf8"), launched: existsSync(files.run) });
appendFileSync(files.gh, JSON.stringify(entry) + "\n");
const mode = process.env.MOCK_READINESS ?? "ready";
if (mode === "undecodable") { process.stdout.write(new Uint8Array([0x5b, 0xff, 0x5d])); process.exit(0); }
if (mode === "invalid") { console.log("not JSON"); process.exit(0); }
const comments = existsSync(files.comments) ? JSON.parse(readFileSync(files.comments, "utf8")) : {};
const issues = existsSync(files.issues) ? JSON.parse(readFileSync(files.issues, "utf8")) : [];
let value;
if (a[0] === "api" && a[1] === "user") {
  if (mode === "login-fails") { console.error("HTTP 401: Bad credentials"); process.exit(1); }
  console.log(mode === "no-login" ? "" : "factory-bot");
  process.exit(0);
} else if (posting) {
  if (existsSync(files.commentFails)) { console.error("HTTP 403: Resource not accessible"); process.exit(1); }
  (comments[a[2]] ??= []).push({ author: { login: "factory-bot" }, body: entry.stdin });
  writeFileSync(files.comments, JSON.stringify(comments));
  console.log("https://github.com/acme/product/issues/" + a[2] + "#issuecomment-1");
  process.exit(0);
} else if (a[0] === "issue" && a[1] === "view" && a.at(-1) === "comments") {
  if (mode === "comments-fail") { console.error("HTTP 502: Bad Gateway"); process.exit(1); }
  value = { comments: comments[a[2]] ?? [] };
} else if (a[0] === "issue" && a[1] === "list" && a.includes("ffflow-epic"))
  value = mode === "no-epics" ? [] : [101, ...({ "two-epics": [103], "three-epics": [103, 105] }[mode] ?? [])]
    .map((number) => ({ number, title: number === 101 ? "Epic: Test" : "Epic: Other", state: "OPEN" }));
else if (a[0] === "issue" && a[1] === "list" && a.includes("ready")) {
  const wanted = a.filter((_, i) => a[i - 1] === "--label");
  value = issues.filter((issue) => issue.state === "OPEN" && wanted.every((label) => issue.labels.includes(label)))
    .map(({ number, title, state, labels }) => ({ number, title, state, labels: labels.map((name) => ({ id: "L" + name, name, description: "", color: "ededed" })) }));
} else if (a[0] === "issue" && a[1] === "list")
  value = [{ number: 102, title: "T1: Test", state: "OPEN", body: "Acceptance criteria" }];
else if (a[0] === "issue" && a[1] === "view" && issues.some((issue) => String(issue.number) === a[2])) {
  const { number, state, body, comments } = issues.find((issue) => String(issue.number) === a[2]);
  value = a.at(-1) === "number,state" ? { number, state } : { number, state, body, comments: comments.map((body) => ({ body })) };
} else if (a[0] === "issue" && a[1] === "view")
  value = a[2] === "300"
    ? { number: 300, state: mode.endsWith("dependency") ? "OPEN" : "CLOSED" }
    : { number: 102, state: "OPEN",
        comments: mode === "commented-dependency" ? [{ body: "Depends on: #300" }] : [],
        body: mode === "dependency" ? "- Depends on: #300" : "Acceptance criteria" };
else if (a[0] === "pr" && a[1] === "list" && existsSync(files.prs))
  value = JSON.parse(readFileSync(files.prs, "utf8"));
else if (a[0] === "pr" && a[1] === "list")
  value = mode === "pr" ? [{ number: 8, title: "Fix #102", body: "", headRefName: "task/test" }] : [];
else { console.error("unexpected gh command: " + a); process.exit(1); }
console.log(JSON.stringify(value));
`;

/**
 * Paseo behind the auth wrapper, for the cases through the real adapter. A work's labelled list
 * answers the test's dispatched runs for that repository and epic, or issue, by the label its
 * number carries (`idle` for any state but `working`); the launch records how it was run and adds
 * a working dispatched run for its labels. The adapter's own lists answer the rows a test writes,
 * a lane's list those dispatched in it (`lane`).
 */
const PASEO = String.raw`
const read = (path, empty) => existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : empty;
const label = (name) => a.find((arg) => arg.startsWith(name + "="))?.slice(name.length + 1);
if (a[0] === "ls") {
  appendFileSync(files.ls, JSON.stringify({ args: a, agent: process.env.PASEO_AGENT_ID ?? null }) + "\n");
  const kind = label("factory-epic") !== undefined ? "epic" : label("factory-issue") !== undefined ? "issue" : undefined;
  if (kind !== undefined) {
    const repository = label("factory-repository");
    const item = label("factory-" + kind);
    const runs = read(files.agents, { agents: [] }).agents.filter((run) => run.dispatched &&
      run.work?.kind === kind && run.work?.repository === repository && String(run.work?.workItem) === item);
    console.log(JSON.stringify(runs.map(({ id, state }) => ({ id, status: state === "working" ? "initializing" : "idle" }))));
  } else if (existsSync(files.rowsFail)) {
    console.error("connect ECONNREFUSED 127.0.0.1\nat the daemon");
    process.exit(1);
  } else {
    const rows = read(files.rows, []);
    const lane = label("factory-lane");
    console.log(JSON.stringify(lane !== undefined ? rows.filter((row) => row.dispatched && row.lane === lane)
      : a.includes("--label") ? rows.filter((row) => row.dispatched) : rows));
  }
} else if (a[0] === "agent" && a[1] === "inspect") {
  console.log(JSON.stringify({ Id: a[2], PendingPermissions: [], Extra: true }));
} else if (a[0] === "run") {
  writeFileSync(files.run, JSON.stringify({
    args: a, cwd: process.cwd(), parent: process.env.PASEO_AGENT_ID ?? null,
    workspace: process.env.PASEO_WORKSPACE_ID ?? null, marker: process.env.MOCK_MARKER ?? null,
  }));
  const document = read(files.agents, { agents: [] });
  const kind = label("factory-issue") !== undefined ? "issue" : "epic";
  const work = { kind, repository: label("factory-repository"), workItem: Number(label("factory-" + kind)) };
  document.agents.push({ id: "agent-1", state: "working", dispatched: true, work, lane: label("factory-lane") });
  writeFileSync(files.agents, JSON.stringify(document));
  console.log(JSON.stringify({ agentId: "agent-1", status: "running" }));
} else { console.error("unexpected paseo command: " + a); process.exit(1); }
`;

function git(args: string[], cwd?: string): string {
  const result = Bun.spawnSync(["git", ...args], { cwd, env: environment });
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
}

/**
 * The worker's runs in fffactory's states: (id, state, dispatched, and for a dispatched one the
 * work item it was launched for, 101 unless given, its repository, `product` unless given, and
 * its lane, `epic` unless given, or `null` for one launched before lanes, an epic's) each. A run
 * in the issue lane is launched for an issue.
 */
async function agents(...list: [string, AgentState, boolean, number?, string?, (Lane | null)?][]) {
  const runs: Run[] = list.map(([id, state, dispatched, item, repository, lane = "epic"]) =>
    dispatched
      ? {
          id,
          state,
          dispatched,
          work: {
            kind: lane ?? "epic",
            repository: repository ?? "product",
            workItem: item ?? 101,
          },
          ...(lane === null ? {} : { lane }),
        }
      : { id, state, dispatched },
  );
  await writeFile(files.agents, JSON.stringify({ agents: runs }));
}

/** The persisted projection, active unless not, with the foreman's host's slots, one each unless given. */
async function writeProjection(active = true, lanes: Lanes = { epic: 1, issue: 1 }) {
  const projection = dispatchProjection(
    HOST,
    { enabled: true, ...schedule },
    lanes,
    active,
    active ? [] : ["ffflow_adoption"],
  );
  await writeFile(join(root, DISPATCH_PROJECTION_PATH), dispatchProjectionJson(projection));
}

/** The host configuration `host apply` keeps, of factory `test`'s worker `host` (`test-host`). */
async function writeConfiguration(factory = "test") {
  const projection = hostProjection(factory as FactoryId, "host" as HostKey, "0.3.0" as Release);
  await writeFile(join(root, WORKER_PATHS.configuration), hostProjectionJson(projection));
}

async function writeManifest(branch = "main") {
  await writeFile(
    join(root, REPOSITORY_MANIFEST_PATH),
    JSON.stringify({
      version: 2,
      repositories: {
        product: { remote: REMOTE, path: "product", branch, update_policy: "fast-forward-only" },
      },
      repository_sets: { core: ["product"] },
      hosts: { [HOST]: { repository_sets: ["core"] } },
    }),
  );
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "fffactory-dispatcher-"));
  files = paths(root);
  await mkdir(files.bin, { recursive: true });
  await mkdir(files.cwd, { recursive: true });
  await mkdir(join(root, WORKER_PATHS.state), { recursive: true });
  await writeFile(files.gitconfig, `[url "file://${files.remote}"]\n\tinsteadOf = ${REMOTE}\n`);
  environment = {
    ...Object.fromEntries(
      Object.entries(process.env).filter((entry): entry is [string, string] => !!entry[1]),
    ),
    GIT_CONFIG_GLOBAL: files.gitconfig,
    PATH: `${files.bin}:${process.env.PATH}`,
    PASEO_AGENT_ID: "scheduled-agent",
    PASEO_WORKSPACE_ID: "scheduled-workspace",
    MOCK_MARKER: "the caller's",
  };
  await standIn(join(files.bin, "gh"), GH);
  const steps = join(root, WORKER_PATHS.activeRelease, "steps");
  await standIn(join(steps, "control-plane/paseo-auth.sh"), PASEO);
  await mkdir(join(root, dirname(ADOPTION_CHECK)), { recursive: true });
  await symlink(join(REPOSITORY_STEPS, "check-ffflow-adoption.sh"), join(root, ADOPTION_CHECK));
  await writeFile(
    join(root, SYNC_SCRIPT),
    `#!/bin/sh\nprintf '%s\\n' "$1" >> '${files.sync}'\nexec '${join(REPOSITORY_STEPS, "sync-repositories.sh")}' "$@"\n`,
    { mode: 0o755 },
  );
  await agents();
  git(["init", "--quiet", "--bare", "--initial-branch=main", files.remote]);
  git(["clone", "--quiet", files.remote, files.checkout]);
  git(["config", "user.name", "Test"], files.checkout);
  git(["config", "user.email", "test@example.invalid"], files.checkout);
  await mkdir(join(files.checkout, ".ffflow"));
  await writeFile(
    join(files.checkout, ".ffflow/config.yaml"),
    "version: 1\nlevel: L1\nffflow_version: 0.4.1\n",
  );
  git(["add", ".ffflow/config.yaml"], files.checkout);
  git(["commit", "--quiet", "-m", "Adopt FFFlow"], files.checkout);
  git(["push", "--quiet", "origin", "main"], files.checkout);
  git(["remote", "set-url", "origin", REMOTE], files.checkout);
  await writeManifest();
  await writeConfiguration();
  schedule = {
    cron: "*/17 * * * *",
    timezone: "America/Chicago",
    provider: "codex",
    model: "configured-model",
    mode: "default",
    cwd: "/home/factory",
  };
  await writeProjection();
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function worker(isRoot = false): ApplySystem {
  return {
    root,
    run: bunProcessRunner,
    hostname: () => HOST,
    machine: () => "x86_64",
    availableBytes: async () => 0,
    now: () => new Date("2026-11-09T07:05:03Z"),
    isRoot: () => isRoot,
    readInput: async () => "",
    release: "0.3.0" as Release,
    lock: flockExclusive,
  };
}

/**
 * The backend's runs as the test's world holds them; a start records its request and takes a slot,
 * its run `agent-1`, then `agent-2` and on.
 */
function backend() {
  const world = async () => JSON.parse(await readFile(files.agents, "utf8")) as { agents: Run[] };
  let starts = 0;
  return fakeExecutionBackend({
    runs: async () => ({ kind: "listed", runs: (await world()).agents }),
    startRun: async (request) => {
      await writeFile(files.run, JSON.stringify(request));
      const document = await world();
      const { kind, repository, workItem } = request.launch;
      starts += 1;
      const id = `agent-${starts}`;
      document.agents.push({
        id,
        state: "working",
        dispatched: true,
        work: { kind, repository, workItem },
        lane: laneOf(request.launch),
      });
      await writeFile(files.agents, JSON.stringify(document));
      return { kind: "started", handle: { id } };
    },
  });
}

interface Options {
  readonly mode?: string;
  readonly adoptionOnly?: boolean;
  readonly cwd?: string;
  readonly select?: ReturnType<typeof backend>["select"];
}

/** One run of the dispatcher, as the dispatch skill runs it from the declared directory. */
async function dispatcher(options: Options = {}): Promise<DispatchTick> {
  const caller: DispatchCaller = {
    environment: { ...environment, MOCK_READINESS: options.mode ?? "ready" },
    cwd: () => options.cwd ?? files.cwd,
  };
  return workerDispatcher(worker(), caller, options.select ?? backend().select).runDispatch(
    options.adoptionOnly ?? false,
  );
}

async function invoke(mode = "ready") {
  const tick = await dispatcher({ mode });
  if (tick.kind !== "dispatched") throw new Error(`the tick failed: ${JSON.stringify(tick)}`);
  return tick.summary;
}

async function lines(path: string): Promise<unknown[]> {
  try {
    return (await readFile(path, "utf8"))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

/** The duplicate check's Paseo lists, through the real adapter. */
async function duplicateChecks() {
  return ((await lines(files.ls)) as { args: string[]; agent: string | null }[]).filter(
    ({ args }) => args.some((arg) => /^factory-(epic|issue)=/.test(arg)),
  );
}

/** The request the backend was asked to start. */
async function launchRequest() {
  return JSON.parse(await readFile(files.run, "utf8")) as RunRequest;
}

/** How Paseo's launch was run, through the real adapter. */
async function launchCall() {
  return JSON.parse(await readFile(files.run, "utf8")) as {
    args: string[];
    cwd: string;
    parent: string | null;
    workspace: string | null;
    marker: string | null;
  };
}

const launched = () =>
  readFile(files.run).then(
    () => true,
    () => false,
  );

/** No epic was read, no sync run, no duplicate checked and nothing launched. */
async function nothingDispatched() {
  expect(await lines(files.gh)).toEqual([]);
  expect(await readFile(files.sync).catch(() => "")).toBe("");
  expect(await duplicateChecks()).toEqual([]);
  expect(await launched()).toBe(false);
}

/** Nothing was read or launched, and no Paseo list at all. */
async function nothingRan() {
  await nothingDispatched();
  expect(await lines(files.ls)).toEqual([]);
}

/** The one list of a repository's standalone issues, beside its epics'. */
const STANDALONE_ISSUES = [
  "issue",
  "list",
  "--repo",
  "acme/product",
  "--state",
  "open",
  "--label",
  "ready",
  "--label",
  "ffflow-task",
  "--limit",
  "1000",
  "--json",
  "number,title,state,labels",
];

/** The prompt the dispatcher asks the backend to start epic 101 with, off `base`. */
const invocation = (base = "origin/main") =>
  "/fff:work-epic 101\n\nThis fresh worktree starts on a dispatch branch; create " +
  `epic/101 from ${base} here as work-epic requires.`;

interface GhCall {
  readonly args: string[];
  readonly marker: string | null;
  readonly stdin?: string;
  readonly launched?: boolean;
}

/** Every command the stand-in `gh` was run with, in order. */
const ghCalls = async () => (await lines(files.gh)) as GhCall[];

/** The comments dispatch asked `gh` to post. */
const posted = async () =>
  (await ghCalls()).filter(({ args }) => args[0] === "issue" && args[1] === "comment");

/** The pickup this worker's launch of epic 101 makes, at the worker's clock. */
const pickup = (overrides: Partial<Pickup> = {}): Pickup => ({
  work: { kind: "epic", repository: "product", workItem: 101 },
  factory: "test",
  worker: "host",
  agentId: "agent-1",
  launchedAt: new Date("2026-11-09T07:05:03Z"),
  ...overrides,
});

/** Comments on `issue` in GitHub's world, each by its author. */
async function commented(issue: number, ...comments: [author: string, body: string][]) {
  const list = comments.map(([login, body]) => ({ author: { login }, body }));
  await writeFile(files.comments, JSON.stringify({ [issue]: list }));
}

describe("launching (dispatch §The dispatcher)", () => {
  test(
    "starts one run, then respects the cap",
    async () => {
      const first = await invoke();
      expect(first.started).toEqual([{ repository: "product", epic: 101, agent_id: "agent-1" }]);
      const request = await launchRequest();
      expect(request.agent).toEqual({
        provider: "codex",
        model: "configured-model",
        mode: "default",
      });
      expect(request.launch).toMatchObject({ kind: "epic", repository: "product", workItem: 101 });
      expect(request.invocation.startsWith("/fff:work-epic 101\n")).toBe(true);
      expect(request.invocation).not.toContain("epic:<id>");
      expect(request.invocation).toContain("create epic/101 from origin/main");
      // Its pickup comment deleted, the epic is held by the lane's slot alone.
      await rm(files.comments);
      const second = await invoke();
      expect(second.started).toEqual([]);
      expect(second.skipped[0]?.reason).toBe("host cap reached");
    },
    SLOW,
  );

  test(
    "asks the backend for each lane's runs and the epic's, then to start it, acting for the caller",
    async () => {
      const chosen = backend();
      const tick = await dispatcher({ select: chosen.select });
      if (tick.kind !== "dispatched") throw new Error(`the tick failed: ${JSON.stringify(tick)}`);
      const request: RunRequest = {
        launch: { kind: "epic", repository: "product", workItem: 101, attempt: "20261109T070503Z" },
        checkout: files.checkout,
        base: "origin/main",
        branch: "dispatch/epic-101-20261109T070503Z",
        invocation: invocation(),
        agent: { provider: "codex", model: "configured-model", mode: "default" },
      };
      expect(chosen.calls).toEqual([
        { method: "runs", lane: "epic" },
        { method: "runs", lane: "issue" },
        { method: "runs", work: { kind: "epic", repository: "product", workItem: 101 } },
        { method: "startRun", request },
      ]);
      // Capacity, both lanes, within the agents' budget; the duplicate check and the launch each
      // within a command's, in the caller's own environment.
      expect(chosen.budgets).toEqual([90_000, 900_000, 900_000]);
      const callerEnvironment = { ...environment, MOCK_READINESS: "ready" };
      expect(chosen.environments).toEqual([undefined, callerEnvironment, callerEnvironment]);
      // gh gets the caller's whole environment.
      const gh = (await lines(files.gh)) as { marker: string }[];
      expect(new Set(gh.map(({ marker }) => marker))).toEqual(new Set(["the caller's"]));
      expect(tick.summary).toEqual({
        host: HOST,
        cap: { epic: 1, issue: 1 },
        running: { epic: 0, issue: 0 },
        considered: [{ repository: "product", epic: 101 }],
        skipped: [],
        started: [{ repository: "product", epic: 101, agent_id: "agent-1" }],
        running_after: { epic: 1, issue: 0 },
      });
    },
    SLOW,
  );

  test(
    "through the Paseo backend, launches exactly as the Python dispatcher did, top-level, from the checkout, in the caller's environment",
    async () => {
      await agents(["agent-other", "finished", true, 102]);
      const summary = await (async () => {
        const tick = await dispatcher({ select: executionBackend });
        if (tick.kind !== "dispatched") throw new Error(`the tick failed: ${JSON.stringify(tick)}`);
        return tick.summary;
      })();
      expect(summary.started).toEqual([{ repository: "product", epic: 101, agent_id: "agent-1" }]);
      const call = await launchCall();
      expect(call.args).toEqual([
        "run",
        "--no-wait",
        "--json",
        "--provider",
        "codex/configured-model",
        "--mode",
        "default",
        "--new-workspace",
        "worktree",
        "--worktree-mode",
        "branch-off",
        "--new-branch",
        "dispatch/epic-101-20261109T070503Z",
        "--base",
        "origin/main",
        "--cwd",
        files.checkout,
        "--label",
        "factory-dispatch=true",
        "--label",
        "factory-repository=product",
        "--label",
        "factory-epic=101",
        "--label",
        "factory-lane=epic",
        "--label",
        "factory-dispatched-at=20261109T070503Z",
        invocation(),
      ]);
      expect(call.cwd).toBe(await realpath(files.checkout));
      expect(call.marker).toBe("the caller's");
      expect(call.parent).toBeNull();
      expect(call.workspace).toBeNull();
      // The duplicate check lists background workspaces' runs too, in the caller's whole
      // environment, its Paseo identity among it.
      const checks = await duplicateChecks();
      expect(checks.map(({ args }) => args)).toEqual([
        [
          "ls",
          "--global",
          "--background",
          "--label",
          "factory-dispatch=true",
          "--label",
          "factory-repository=product",
          "--label",
          "factory-epic=101",
          "--json",
        ],
      ]);
      expect(checks.map(({ agent }) => agent)).toEqual(["scheduled-agent"]);
    },
    SLOW,
  );

  test(
    "through the Paseo backend, a run labelled for the epic prevents a duplicate",
    async () => {
      await agents(["agent-old", "finished", true]);
      const tick = await dispatcher({ select: executionBackend });
      if (tick.kind !== "dispatched") throw new Error(`the tick failed: ${JSON.stringify(tick)}`);
      expect(tick.summary.skipped[0]?.reason).toBe("existing dispatched agent");
      expect(await launched()).toBe(false);
    },
    SLOW,
  );

  test(
    "through the Paseo backend, another repository's run for the same epic is no duplicate",
    async () => {
      await agents(["agent-other", "finished", true, 101, "elsewhere"]);
      const tick = await dispatcher({ select: executionBackend });
      if (tick.kind !== "dispatched") throw new Error(`the tick failed: ${JSON.stringify(tick)}`);
      expect(tick.summary.skipped).toEqual([]);
      expect(await launched()).toBe(true);
    },
    SLOW,
  );

  test(
    "a finished agent prevents a duplicate without using the host cap",
    async () => {
      await agents(["agent-old", "finished", true]);
      const summary = await invoke();
      expect(summary.running).toEqual({ epic: 0, issue: 0 });
      expect(summary.started).toEqual([]);
      expect(summary.skipped[0]?.reason).toBe("existing dispatched agent");
    },
    SLOW,
  );

  test(
    "a run dispatch launched for another epic is no duplicate",
    async () => {
      await agents(["agent-old", "finished", true, 102]);
      const summary = await invoke();
      expect(summary.skipped).toEqual([]);
      expect(summary.started).toEqual([{ repository: "product", epic: 101, agent_id: "agent-1" }]);
    },
    SLOW,
  );

  test(
    "runs it cannot read for the epic fail the tick before anything is launched",
    async () => {
      const chosen = backend();
      const unknown: WorkerRuns = { kind: "unknown", reason: "Paseo activity was invalid" };
      const select: typeof chosen.select = (system, budgetMs, env) => {
        const real = chosen.select(system, budgetMs, env);
        return {
          ...real,
          runs: (asked) =>
            typeof asked === "object" ? Promise.resolve(unknown) : real.runs(asked),
        };
      };
      expect(await dispatcher({ select })).toEqual({
        kind: "failed",
        reason: "the epic's runs could not be read: Paseo activity was invalid",
      });
      expect(await readFile(files.sync).catch(() => "")).toBe("");
      expect(await launched()).toBe(false);
    },
    SLOW,
  );

  test(
    "a run the backend could not start fails the tick in its words",
    async () => {
      const chosen = fakeExecutionBackend({
        startRun: { kind: "failed", reason: "starting a Paseo run exited with status 1" },
      });
      expect(await dispatcher({ select: chosen.select })).toEqual({
        kind: "failed",
        reason: "the epic's run could not be started: starting a Paseo run exited with status 1",
      });
    },
    SLOW,
  );

  test(
    "a non-main branch and the configured executor are honored",
    async () => {
      git(["branch", "-m", "develop"], files.checkout);
      git(["push", "--quiet", "origin", "develop"], files.checkout);
      await writeManifest("develop");
      const summary = await invoke();
      expect(summary.started[0]?.agent_id).toBe("agent-1");
      const request = await launchRequest();
      expect(request.base).toBe("origin/develop");
      expect(request.invocation).toBe(invocation("origin/develop"));
    },
    SLOW,
  );
});

describe("the pickup comment (dispatch §The pickup comment)", () => {
  test(
    "a launched epic gets exactly one, posted after the launch, its body on standard input",
    async () => {
      const summary = await invoke();
      expect(summary.started).toEqual([{ repository: "product", epic: 101, agent_id: "agent-1" }]);
      const comments = await posted();
      expect(comments).toEqual([
        {
          args: ["issue", "comment", "101", "--repo", "acme/product", "--body-file", "-"],
          marker: "the caller's",
          stdin: pickupComment(pickup()),
          launched: true,
        },
      ]);
      // Its body only ever on standard input: no argument of any gh command carries it.
      const marker = "fffactory:dispatched";
      for (const { args } of await ghCalls())
        expect(args.some((arg) => arg.includes(marker))).toBe(false);
    },
    SLOW,
  );

  test(
    "dispatch's own marker holds the epic, read before its tasks, and nothing else runs",
    async () => {
      await commented(101, ["someone", "Looks good"], [LOGIN, pickupComment(pickup())]);
      const summary = await invoke();
      expect(summary.considered).toEqual([{ repository: "product", epic: 101 }]);
      expect(summary.skipped).toEqual([
        { repository: "product", epic: 101, reason: "picked up by dispatch" },
      ]);
      expect(summary.started).toEqual([]);
      expect((await ghCalls()).map(({ args }) => args.slice(0, 3))).toEqual([
        ["issue", "list", "--repo"],
        ["issue", "list", "--repo"],
        ["pr", "list", "--repo"],
        ["api", "user", "--jq"],
        ["issue", "view", "101"],
      ]);
      expect(await readFile(files.sync).catch(() => "")).toBe("");
      expect(await launched()).toBe(false);
    },
    SLOW,
  );

  test(
    "another worker's tick, holding none of the runs, finds the epic picked up",
    async () => {
      expect((await invoke()).started).toHaveLength(1);
      await agents();
      await rm(files.run);
      const summary = await invoke();
      expect(summary.skipped).toEqual([
        { repository: "product", epic: 101, reason: "picked up by dispatch" },
      ]);
      expect(await launched()).toBe(false);
      expect(await posted()).toHaveLength(1);
    },
    SLOW,
  );

  test(
    "another author's marker holds nothing",
    async () => {
      await commented(101, ["someone", pickupComment(pickup({ agentId: "agent-0" }))]);
      const summary = await invoke();
      expect(summary.skipped).toEqual([]);
      expect(summary.started).toEqual([{ repository: "product", epic: 101, agent_id: "agent-1" }]);
      expect(await posted()).toHaveLength(1);
    },
    SLOW,
  );

  test(
    "reads dispatch's login once a tick, and each epic's comments",
    async () => {
      const summary = await invoke("two-epics");
      expect(summary.skipped).toEqual([
        { repository: "product", epic: 103, reason: "host cap reached" },
      ]);
      const calls = (await ghCalls()).map(({ args }) => args);
      expect(calls.filter((args) => args[0] === "api")).toEqual([
        ["api", "user", "--jq", ".login"],
      ]);
      expect(calls.filter((args) => args.at(-1) === "comments")).toEqual([
        ["issue", "view", "101", "--repo", "acme/product", "--json", "comments"],
        ["issue", "view", "103", "--repo", "acme/product", "--json", "comments"],
      ]);
    },
    SLOW,
  );

  test(
    "a post that fails leaves the run launched and says so in the summary, and the tick ends",
    async () => {
      await writeFile(files.commentFails, "");
      const tick = await dispatcher();
      expect(tick).toMatchObject({ kind: "dispatched" });
      if (tick.kind !== "dispatched") return;
      expect(tick.summary.started).toEqual([
        {
          repository: "product",
          epic: 101,
          agent_id: "agent-1",
          warning: "pickup comment failed: gh issue comment: HTTP 403: Resource not accessible",
        },
      ]);
      expect(tick.summary.running_after).toEqual({ epic: 1, issue: 0 });
      expect(await launched()).toBe(true);
    },
    SLOW,
  );

  test(
    "no comment when the launch fails",
    async () => {
      const chosen = fakeExecutionBackend({
        startRun: { kind: "failed", reason: "starting a Paseo run exited with status 1" },
      });
      expect(await dispatcher({ select: chosen.select })).toMatchObject({ kind: "failed" });
      expect(await posted()).toEqual([]);
    },
    SLOW,
  );

  test.each([
    ["a login it cannot read", "login-fails", "gh api user: HTTP 401: Bad credentials"],
    ["an empty login", "no-login", "dispatch's GitHub login could not be read"],
    ["comments it cannot read", "comments-fail", "gh issue view: HTTP 502: Bad Gateway"],
  ])(
    "%s fails the tick before anything is launched",
    async (_name, mode, reason) => {
      expect(await dispatcher({ mode })).toEqual({ kind: "failed", reason });
      expect(await readFile(files.sync).catch(() => "")).toBe("");
      expect(await launched()).toBe(false);
      expect(await posted()).toEqual([]);
    },
    SLOW,
  );
});

/**
 * A standalone issue in GitHub's world: open, labelled `ready` and `ffflow-task` unless given
 * other labels, its body and comments as given.
 */
interface WorldIssue {
  readonly number: number;
  readonly state?: string;
  readonly labels?: readonly string[];
  readonly body?: string;
  readonly comments?: readonly string[];
}

async function issues(...list: WorldIssue[]) {
  const world = list.map(({ number, state, labels, body, comments }) => ({
    number,
    title: `Standalone ${number}`,
    state: state ?? "OPEN",
    labels: labels ?? ["ready", "ffflow-task"],
    body: body ?? "Acceptance criteria",
    comments: comments ?? [],
  }));
  await writeFile(files.issues, JSON.stringify(world));
}

/** The issue entries of a summary list: an issue's carry `issue: N`, never `epic`. */
const issueEntries = <T extends object>(entries: readonly T[]) =>
  entries.filter((entry) => "issue" in entry);

/** The prompt the dispatcher asks the backend to start issue `n` with, off `base`. */
const issueInvocation = (n: number, base = "origin/main") =>
  `/fff:work-issue ${n}\n\nThis fresh worktree starts on a dispatch branch; create the issue's ` +
  `work branch from ${base} here, named by its Branch: line, or issue/${n} when it has none.`;

const ISSUE_7 = { kind: "issue", repository: "product", workItem: 7 } as const;

describe("standalone issues (dispatch §The dispatcher)", () => {
  test(
    "an eligible issue is launched in the issue lane while an epic runs, then commented on",
    async () => {
      await agents(["agent-epic", "working", true, 99]);
      await issues({ number: 7 });
      const chosen = backend();
      const tick = await dispatcher({ select: chosen.select });
      if (tick.kind !== "dispatched") throw new Error(`the tick failed: ${JSON.stringify(tick)}`);
      expect(tick.summary).toEqual({
        host: HOST,
        cap: { epic: 1, issue: 1 },
        running: { epic: 1, issue: 0 },
        considered: [
          { repository: "product", epic: 101 },
          { repository: "product", issue: 7 },
        ],
        skipped: [{ repository: "product", epic: 101, reason: "host cap reached" }],
        started: [{ repository: "product", issue: 7, agent_id: "agent-1" }],
        running_after: { epic: 1, issue: 1 },
      });
      const request: RunRequest = {
        launch: { ...ISSUE_7, attempt: "20261109T070503Z" },
        checkout: files.checkout,
        base: "origin/main",
        branch: "dispatch/issue-7-20261109T070503Z",
        invocation: issueInvocation(7),
        agent: { provider: "codex", model: "configured-model", mode: "default" },
      };
      expect(chosen.calls).toEqual([
        { method: "runs", lane: "epic" },
        { method: "runs", lane: "issue" },
        { method: "runs", work: ISSUE_7 },
        { method: "startRun", request },
      ]);
      expect(await posted()).toEqual([
        {
          args: ["issue", "comment", "7", "--repo", "acme/product", "--body-file", "-"],
          marker: "the caller's",
          stdin: pickupComment(pickup({ work: ISSUE_7 })),
          launched: true,
        },
      ]);
    },
    SLOW,
  );

  test(
    "reads GitHub with one issue list beside the epics', then the issue's comments, body and dependencies",
    async () => {
      await issues(
        { number: 7, body: "- Depends on: #302", comments: ["Depends on #303"] },
        { number: 302, state: "CLOSED", labels: [] },
        { number: 303, state: "CLOSED", labels: [] },
      );
      expect((await invoke("no-epics")).started).toEqual([
        { repository: "product", issue: 7, agent_id: "agent-1" },
      ]);
      expect((await ghCalls()).map(({ args }) => args)).toEqual([
        [
          "issue",
          "list",
          "--repo",
          "acme/product",
          "--state",
          "open",
          "--label",
          "ready",
          "--label",
          "ffflow-epic",
          "--limit",
          "1000",
          "--json",
          "number,title,state",
        ],
        STANDALONE_ISSUES,
        [
          "pr",
          "list",
          "--repo",
          "acme/product",
          "--state",
          "open",
          "--limit",
          "1000",
          "--json",
          "number,title,body,headRefName",
        ],
        ["api", "user", "--jq", ".login"],
        ["issue", "view", "7", "--repo", "acme/product", "--json", "comments"],
        ["issue", "view", "7", "--repo", "acme/product", "--json", "number,state,body,comments"],
        ["issue", "view", "302", "--repo", "acme/product", "--json", "number,state"],
        ["issue", "view", "303", "--repo", "acme/product", "--json", "number,state"],
        ["issue", "comment", "7", "--repo", "acme/product", "--body-file", "-"],
      ]);
    },
    SLOW,
  );

  test(
    "an epic's task, an epic, or an issue not ready or no FFFlow task is never launched alone",
    async () => {
      await issues(
        { number: 102, labels: ["ready", "ffflow-task", "epic-101"] },
        { number: 104, labels: ["ready", "ffflow-task", "ffflow-epic"] },
        { number: 105, labels: ["ffflow-task"] },
        { number: 106, labels: ["ready"] },
        { number: 107, state: "CLOSED" },
      );
      const chosen = backend();
      const tick = await dispatcher({ mode: "no-epics", select: chosen.select });
      if (tick.kind !== "dispatched") throw new Error(`the tick failed: ${JSON.stringify(tick)}`);
      expect(tick.summary.considered).toEqual([]);
      expect(tick.summary.skipped).toEqual([]);
      expect(tick.summary.started).toEqual([]);
      expect(chosen.calls).toEqual([
        { method: "runs", lane: "epic" },
        { method: "runs", lane: "issue" },
      ]);
      expect((await ghCalls()).map(({ args }) => args.slice(0, 2))).toEqual([
        ["issue", "list"],
        ["issue", "list"],
      ]);
      expect(await readFile(files.sync).catch(() => "")).toBe("");
    },
    SLOW,
  );

  test(
    "issues are considered by number, oldest first, after the repository's epics",
    async () => {
      await issues({ number: 9 }, { number: 7 });
      const chosen = backend();
      const tick = await dispatcher({ select: chosen.select });
      if (tick.kind !== "dispatched") throw new Error(`the tick failed: ${JSON.stringify(tick)}`);
      const summary = tick.summary;
      expect(summary.considered).toEqual([
        { repository: "product", epic: 101 },
        { repository: "product", issue: 7 },
        { repository: "product", issue: 9 },
      ]);
      expect(summary.started).toEqual([
        { repository: "product", epic: 101, agent_id: "agent-1" },
        { repository: "product", issue: 7, agent_id: "agent-2" },
      ]);
      expect(summary.skipped).toEqual([
        { repository: "product", issue: 9, reason: "issue lane full" },
      ]);
      expect(summary.running_after).toEqual({ epic: 1, issue: 1 });
      // Each of its own kind, so in its own lane, on that kind's branch, with its invocation.
      const run = { checkout: files.checkout, base: "origin/main" };
      const agent = { provider: "codex", model: "configured-model", mode: "default" };
      const epic: RunRequest = {
        ...run,
        launch: { kind: "epic", repository: "product", workItem: 101, attempt: "20261109T070503Z" },
        branch: "dispatch/epic-101-20261109T070503Z",
        invocation: invocation(),
        agent,
      };
      const issue: RunRequest = {
        ...run,
        launch: { ...ISSUE_7, attempt: "20261109T070503Z" },
        branch: "dispatch/issue-7-20261109T070503Z",
        invocation: issueInvocation(7),
        agent,
      };
      expect(chosen.calls).toEqual([
        { method: "runs", lane: "epic" },
        { method: "runs", lane: "issue" },
        { method: "runs", work: { kind: "epic", repository: "product", workItem: 101 } },
        { method: "startRun", request: epic },
        { method: "runs", work: ISSUE_7 },
        { method: "startRun", request: issue },
      ]);
      // Each gets its own pickup comment, on its own number.
      const comment = (n: number, work: LaunchedWork, agentId: string) => ({
        args: ["issue", "comment", `${n}`, "--repo", "acme/product", "--body-file", "-"],
        marker: "the caller's",
        stdin: pickupComment(pickup({ work, agentId })),
        launched: true,
      });
      expect(await posted()).toEqual([
        comment(101, { kind: "epic", repository: "product", workItem: 101 }, "agent-1"),
        comment(7, ISSUE_7, "agent-2"),
      ]);
    },
    SLOW,
  );

  test.each([
    [
      "an open dependency, in its body",
      { number: 7, body: "Depends on: #301" },
      "task #7 has open external dependency #301",
    ],
    [
      "an open dependency, in a comment",
      { number: 7, comments: ["- Depends on #301"] },
      "task #7 has open external dependency #301",
    ],
  ])(
    "%s holds it",
    async (_name, issue, reason) => {
      await issues(issue, { number: 301, labels: [] });
      const summary = await invoke("no-epics");
      expect(summary.skipped).toEqual([{ repository: "product", issue: 7, reason }]);
      expect(summary.started).toEqual([]);
      expect(await launched()).toBe(false);
      expect(await posted()).toEqual([]);
    },
    SLOW,
  );

  test(
    "an open pull request naming it holds it",
    async () => {
      await issues({ number: 7 });
      await writeFile(
        files.prs,
        JSON.stringify([{ number: 9, title: "Fix", body: "Closes #7", headRefName: "issue/7" }]),
      );
      const summary = await invoke("no-epics");
      expect(summary.skipped).toEqual([
        { repository: "product", issue: 7, reason: "task #7 has open PR #9" },
      ]);
      expect(await launched()).toBe(false);
    },
    SLOW,
  );

  test(
    "a run dispatch launched for it, finished, holds it",
    async () => {
      await issues({ number: 7 });
      await agents(["agent-old", "finished", true, 7, "product", "issue"]);
      const summary = await invoke("no-epics");
      expect(summary.skipped).toEqual([
        { repository: "product", issue: 7, reason: "existing dispatched agent" },
      ]);
      expect(await launched()).toBe(false);
    },
    SLOW,
  );

  test(
    "dispatch's own marker holds it before its body is read; another author's holds nothing",
    async () => {
      await issues({ number: 7 }, { number: 8 });
      const marker = pickupComment(pickup({ work: ISSUE_7 }));
      const other = pickupComment(pickup({ work: { ...ISSUE_7, workItem: 8 } }));
      await writeFile(
        files.comments,
        JSON.stringify({
          7: [{ author: { login: LOGIN }, body: marker }],
          8: [{ author: { login: "someone" }, body: other }],
        }),
      );
      const summary = await invoke("no-epics");
      expect(summary.skipped).toEqual([
        { repository: "product", issue: 7, reason: "picked up by dispatch" },
      ]);
      expect(summary.started).toEqual([{ repository: "product", issue: 8, agent_id: "agent-1" }]);
      const views = (await ghCalls()).map(({ args }) => args).filter((args) => args[1] === "view");
      expect(views.filter((args) => args[2] === "7")).toEqual([
        ["issue", "view", "7", "--repo", "acme/product", "--json", "comments"],
      ]);
    },
    SLOW,
  );

  test(
    "a full issue lane skips it, and a full epic lane does not stop it",
    async () => {
      await issues({ number: 7 });
      await agents(["agent-issue", "needs_input", true, 8, "product", "issue"]);
      const full = await invoke();
      expect(full.running).toEqual({ epic: 0, issue: 1 });
      expect(issueEntries(full.skipped)).toEqual([
        { repository: "product", issue: 7, reason: "issue lane full" },
      ]);
      expect(full.started).toEqual([{ repository: "product", epic: 101, agent_id: "agent-1" }]);
      expect(full.running_after).toEqual({ epic: 1, issue: 1 });
    },
    SLOW,
  );

  test(
    "an issue's run the backend could not start fails the tick in its words",
    async () => {
      await issues({ number: 7 });
      const chosen = fakeExecutionBackend({
        startRun: { kind: "failed", reason: "starting a Paseo run exited with status 1" },
      });
      expect(await dispatcher({ mode: "no-epics", select: chosen.select })).toEqual({
        kind: "failed",
        reason: "the issue's run could not be started: starting a Paseo run exited with status 1",
      });
      expect(await posted()).toEqual([]);
    },
    SLOW,
  );

  test(
    "a dirty checkout skips its issues as its epics, with why",
    async () => {
      await issues({ number: 7 });
      await writeFile(join(files.checkout, "dirty.txt"), "local change");
      const summary = await invoke();
      expect(summary.considered).toEqual([
        { repository: "product", epic: 101 },
        { repository: "product", issue: 7 },
      ]);
      expect(summary.skipped.map((entry) => "issue" in entry && entry.reason)).toEqual([
        false,
        `${files.checkout}: checkout is dirty`,
      ]);
      expect(await launched()).toBe(false);
    },
    SLOW,
  );

  test(
    "through the Paseo backend, an issue is labelled and listed as one, and an epic's run of its number is no duplicate",
    async () => {
      await issues({ number: 7 });
      // The epic lane is full, so only the issue launches; an epic's finished run carries 7.
      await writeFile(
        files.rows,
        JSON.stringify([{ id: "busy", status: "running", dispatched: true, lane: "epic" }]),
      );
      await agents(["agent-epic-7", "finished", true, 7]);
      const tick = await dispatcher({ select: executionBackend });
      if (tick.kind !== "dispatched") throw new Error(`the tick failed: ${JSON.stringify(tick)}`);
      expect(tick.summary.started).toEqual([
        { repository: "product", issue: 7, agent_id: "agent-1" },
      ]);
      const call = await launchCall();
      const labels = call.args.filter((_, i) => call.args[i - 1] === "--label");
      expect(labels).toEqual([
        "factory-dispatch=true",
        "factory-repository=product",
        "factory-issue=7",
        "factory-lane=issue",
        "factory-dispatched-at=20261109T070503Z",
      ]);
      expect(call.args.at(-1)).toBe(issueInvocation(7));
      expect(call.args).toContain("dispatch/issue-7-20261109T070503Z");
      const checks = (await duplicateChecks()).map(({ args }) =>
        args.filter((arg) => arg.startsWith("factory-")),
      );
      expect(checks).toEqual([
        ["factory-dispatch=true", "factory-repository=product", "factory-issue=7"],
      ]);
    },
    SLOW,
  );

  test(
    "runs it cannot read for the issue fail the tick in the issue's words",
    async () => {
      await issues({ number: 7 });
      const chosen = backend();
      const unknown: WorkerRuns = { kind: "unknown", reason: "Paseo activity was invalid" };
      const select: typeof chosen.select = (system, budgetMs, env) => {
        const real = chosen.select(system, budgetMs, env);
        return {
          ...real,
          runs: (asked) =>
            typeof asked === "object" ? Promise.resolve(unknown) : real.runs(asked),
        };
      };
      expect(await dispatcher({ mode: "no-epics", select })).toEqual({
        kind: "failed",
        reason: "the issue's runs could not be read: Paseo activity was invalid",
      });
      expect(await launched()).toBe(false);
    },
    SLOW,
  );
});

describe("capacity (dispatch §Capacity)", () => {
  test(
    "asks the execution backend's runs, never a Paseo list",
    async () => {
      // The backend translates its runs into fffactory's states (D7): the capacity check lists
      // nothing itself, so no Paseo status reaches the dispatcher.
      await agents(["agent-busy", "working", true]);
      const chosen = backend();
      const summary = await (async () => {
        const tick = await dispatcher({ select: chosen.select });
        if (tick.kind !== "dispatched") throw new Error("the tick failed");
        return tick.summary;
      })();
      expect(chosen.calls).toEqual([
        { method: "runs", lane: "epic" },
        { method: "runs", lane: "issue" },
      ]);
      expect(chosen.budgets).toEqual([90_000]);
      expect(await lines(files.ls)).toEqual([]);
      expect(summary.skipped[0]?.reason).toBe("host cap reached");
    },
    SLOW,
  );

  test.each([
    ["a dispatched working agent", [["a", "working", true]], 1, [], ["host cap reached"]],
    ["a dispatched agent needing input", [["a", "needs_input", true]], 1, [], ["host cap reached"]],
    [
      "busy agents dispatch did not launch",
      [
        ["a", "working", false],
        ["b", "needs_input", false],
      ],
      0,
      ["agent-1"],
      [],
    ],
    [
      "dispatched agents finished, failed or stopped",
      [
        ["a", "finished", true],
        ["b", "failed", true],
        ["c", "stopped", true],
      ],
      0,
      [],
      ["existing dispatched agent"],
    ],
  ] as [string, [string, AgentState, boolean][], number, string[], string[]][])(
    "counts only dispatched agents working or needing input: %s",
    async (_name, list, running, started, skipped) => {
      await agents(...list);
      const summary = await invoke();
      expect(summary.running).toEqual({ epic: running, issue: 0 });
      expect({
        started: summary.started.map(({ agent_id }) => agent_id),
        skipped: summary.skipped.map(({ reason }) => reason),
      }).toEqual({ started, skipped });
    },
    SLOW,
  );

  test(
    "counts by the projection's slots: with epic 2, two ready epics launch in one tick and a third is skipped",
    async () => {
      await writeProjection(true, { epic: 2, issue: 1 });
      const summary = await invoke("three-epics");
      expect(summary).toEqual({
        host: HOST,
        cap: { epic: 2, issue: 1 },
        running: { epic: 0, issue: 0 },
        considered: [
          { repository: "product", epic: 101 },
          { repository: "product", epic: 103 },
          { repository: "product", epic: 105 },
        ],
        skipped: [{ repository: "product", epic: 105, reason: "host cap reached" }],
        started: [
          { repository: "product", epic: 101, agent_id: "agent-1" },
          { repository: "product", epic: 103, agent_id: "agent-2" },
        ],
        running_after: { epic: 2, issue: 0 },
      });
      // The next tick finds both slots taken.
      await rm(files.comments);
      const next = await invoke("three-epics");
      expect(next.running).toEqual({ epic: 2, issue: 0 });
      expect(next.started).toEqual([]);
      expect(next.skipped.map(({ reason }) => reason)).toEqual(Array(3).fill("host cap reached"));
    },
    SLOW,
  );

  test.each([
    [
      "epic",
      { epic: 0, issue: 1 },
      "ready",
      { repository: "product", epic: 101 },
      "host cap reached",
    ],
    [
      "issue",
      { epic: 1, issue: 0 },
      "no-epics",
      { repository: "product", issue: 7 },
      "issue lane full",
    ],
  ] as const)(
    "a lane with 0 slots launches nothing: %s",
    async (lane, lanes, mode, work, reason) => {
      await writeProjection(true, lanes);
      await issues({ number: 7 });
      const summary = await invoke(mode);
      expect(summary.cap).toEqual(lanes);
      expect(summary.skipped).toContainEqual({ ...work, reason });
      expect(summary.started).not.toContainEqual(expect.objectContaining(work));
      expect(summary.running_after[lane]).toBe(0);
    },
    SLOW,
  );

  test(
    "a busy run launched before lanes fills no lane",
    async () => {
      await agents(["agent-old", "working", true, 102, "product", null]);
      const summary = await invoke();
      expect(summary.running).toEqual({ epic: 0, issue: 0 });
      expect(summary.started).toEqual([{ repository: "product", epic: 101, agent_id: "agent-1" }]);
      expect(summary.running_after).toEqual({ epic: 1, issue: 0 });
    },
    SLOW,
  );

  test(
    "a busy run in the issue lane leaves the epic lane free",
    async () => {
      await agents(["agent-issue", "needs_input", true, 7, "product", "issue"]);
      const summary = await invoke();
      expect(summary.cap).toEqual({ epic: 1, issue: 1 });
      expect(summary.running).toEqual({ epic: 0, issue: 1 });
      expect(summary.started).toEqual([{ repository: "product", epic: 101, agent_id: "agent-1" }]);
      expect(summary.running_after).toEqual({ epic: 1, issue: 1 });
    },
    SLOW,
  );

  test(
    "a run launched before lanes still prevents the epic's duplicate",
    async () => {
      await agents(["agent-old", "finished", true, 101, "product", null]);
      const summary = await invoke();
      expect(summary.started).toEqual([]);
      expect(summary.skipped[0]?.reason).toBe("existing dispatched agent");
    },
    SLOW,
  );

  test(
    "counts the agents of the activity document host agents prints, launched in the epic lane",
    async () => {
      // One dispatched agent needs input; the other busy one was not dispatched, and the other
      // dispatched one finished.
      const text = await readFile(join(import.meta.dir, "fixtures/activity-agents.json"), "utf8");
      const parsed = parseActivityDocument(text);
      if (!parsed.ok || parsed.document.kind !== "listed") throw new Error("fixture unreadable");
      const inEpic = parsed.document.agents.map((agent) => ({ ...agent, lane: "epic" as const }));
      const runs: WorkerRuns = { kind: "listed", runs: inEpic };
      const summary = await (async () => {
        const tick = await dispatcher({ select: fakeExecutionBackend({ runs }).select });
        if (tick.kind !== "dispatched") throw new Error("the tick failed");
        return tick.summary;
      })();
      expect(summary.running).toEqual({ epic: 1, issue: 0 });
      expect(summary.skipped[0]?.reason).toBe("host cap reached");
    },
    SLOW,
  );

  test.each([
    "Paseo activity could not be read",
    "Paseo activity was invalid",
    "Paseo reported an agent status fffactory does not know",
    "a Paseo agent's inspection was invalid",
  ])(
    "agents the backend cannot read (%s) fail the tick before anything is read or launched",
    async (reason) => {
      const tick = await dispatcher({
        select: fakeExecutionBackend({ runs: { kind: "unknown", reason } }).select,
      });
      expect(tick).toEqual({
        kind: "failed",
        reason: `the worker's agents could not be read: ${reason}`,
      });
      await nothingRan();
    },
    SLOW,
  );

  /**
   * The Paseo adapter's own list, as Paseo 0.20.3 prints it, read by the real backend: a row's
   * `dispatched` and `lane` stand for its labels.
   */
  async function paseoRows(rows: unknown) {
    await writeFile(files.rows, JSON.stringify(rows));
  }
  const viaPaseo = () => dispatcher({ select: executionBackend });

  test.each([
    ["a row with no field of Paseo's", [{ dispatched: true, lane: "epic" }]],
    ["an unknown status", [{ id: "busy", status: "unexpected", dispatched: true, lane: "epic" }]],
    ["no status", [{ id: "busy", dispatched: true, lane: "epic" }]],
    ["no ID", [{ status: "running", dispatched: true, lane: "epic" }]],
    [
      "an ID read as an option",
      [{ id: "-busy", status: "running", dispatched: true, lane: "epic" }],
    ],
    ["an ID with a newline", [{ id: "busy\n", status: "running", dispatched: true, lane: "epic" }]],
    ["an ID that is not a string", [{ id: 7, status: "running", dispatched: true, lane: "epic" }]],
    ["not a list", { agents: [] }],
  ])(
    "an agent the backend cannot read, %s, fails the tick and never frees a slot",
    async (_name, rows) => {
      await paseoRows(rows);
      const tick = await viaPaseo();
      expect(tick.kind).toBe("failed");
      expect(tick.kind === "failed" && tick.reason).toStartWith(
        "the worker's agents could not be read: ",
      );
      await nothingDispatched();
    },
    SLOW,
  );

  test(
    "ignores fields the backend's agents carry that it does not know",
    async () => {
      // The adapter's rows gain fields within a Paseo version, as 0.20 added these to 0.15.0's
      // row; readers ignore them.
      await paseoRows([
        {
          id: "busy",
          status: "running",
          dispatched: true,
          lane: "epic",
          createdAt: "2026-12-09T05:00:00.000Z",
          archivedAt: null,
          background: false,
          labels: { "factory-dispatch": "true", "factory-lane": "epic" },
          workspaceId: "wks_0f1e2d3c4b5a6978",
        },
      ]);
      const summary = await (async () => {
        const tick = await viaPaseo();
        if (tick.kind !== "dispatched") throw new Error(`the tick failed: ${JSON.stringify(tick)}`);
        return tick.summary;
      })();
      expect(summary.running).toEqual({ epic: 1, issue: 0 });
      expect(summary.skipped[0]?.reason).toBe("host cap reached");
    },
    SLOW,
  );

  test(
    "through the Paseo backend, reads each lane by its label, a busy run without one in none",
    async () => {
      await paseoRows([
        { id: "old", status: "running", dispatched: true },
        { id: "issue-run", status: "running", dispatched: true, lane: "issue" },
      ]);
      const summary = await (async () => {
        const tick = await viaPaseo();
        if (tick.kind !== "dispatched") throw new Error(`the tick failed: ${JSON.stringify(tick)}`);
        return tick.summary;
      })();
      expect(summary.running).toEqual({ epic: 0, issue: 1 });
      expect(summary.started).toEqual([{ repository: "product", epic: 101, agent_id: "agent-1" }]);
      const listed = ((await lines(files.ls)) as { args: string[] }[]).map(({ args }) =>
        args.filter((arg) => arg.startsWith("factory-")),
      );
      expect(listed).toEqual([
        ["factory-dispatch=true", "factory-lane=epic"],
        ["factory-dispatch=true", "factory-lane=issue"],
        ["factory-dispatch=true", "factory-repository=product", "factory-epic=101"],
      ]);
    },
    SLOW,
  );

  test(
    "a backend that cannot read its agents names its reason on one line, never Paseo's output",
    async () => {
      await writeFile(files.rowsFail, "");
      const tick = await viaPaseo();
      expect(tick).toEqual({
        kind: "failed",
        reason: "the worker's agents could not be read: Paseo activity could not be read",
      });
      await nothingDispatched();
    },
    SLOW,
  );
});

describe("the lock (dispatch trigger §The trigger's contract)", () => {
  test(
    "a tick overlapping a running one fails before anything runs",
    async () => {
      // The running tick holds the dispatch lock in factory's own state directory for its whole
      // run: an overlapping tick reads no agent or epic, runs no sync and launches nothing. Once
      // the lock is free, the next tick runs.
      expect(DISPATCH_LOCK).toBe("/home/factory/.local/state/fffactory/dispatch.lock");
      const path = join(root, DISPATCH_LOCK);
      await mkdir(dirname(path), { recursive: true });
      const held = await flockExclusive(path);
      if (held === undefined) throw new Error("the lock was not taken");
      const chosen = backend();
      try {
        expect(await dispatcher({ select: chosen.select })).toEqual({
          kind: "failed",
          reason: "another dispatch tick holds its lock",
        });
      } finally {
        held.release();
      }
      expect(chosen.calls).toEqual([]);
      await nothingRan();
      expect((await invoke()).started[0]?.agent_id).toBe("agent-1");
    },
    SLOW,
  );

  test(
    "a Python tick of a release before #142 still holding its lock fails it before anything runs",
    async () => {
      // An upgrade's dispatch reconcile may swap the skill while the Python dispatcher's tick
      // runs under its own lock in Paseo's home: the next tick takes that lock too.
      expect(RETIRED_DISPATCH_LOCK).toBe("/home/factory/.paseo/factory-dispatch.lock");
      const path = join(root, RETIRED_DISPATCH_LOCK);
      await mkdir(dirname(path), { recursive: true });
      const held = await flockExclusive(path);
      if (held === undefined) throw new Error("the lock was not taken");
      const chosen = backend();
      try {
        expect(await dispatcher({ select: chosen.select })).toEqual({
          kind: "failed",
          reason: "another dispatch tick holds its lock",
        });
      } finally {
        held.release();
      }
      expect(chosen.calls).toEqual([]);
      await nothingRan();
      expect((await invoke()).started).toHaveLength(1);
      for (const lock of [DISPATCH_LOCK, RETIRED_DISPATCH_LOCK]) {
        const free = await flockExclusive(join(root, lock));
        expect(free).toBeDefined();
        free?.release();
      }
    },
    SLOW,
  );

  test(
    "without Paseo's home, takes only its own lock and creates none there",
    async () => {
      expect((await invoke()).started).toHaveLength(1);
      expect(await readdir(join(root, "home/factory"))).not.toContain(".paseo");
    },
    SLOW,
  );

  test(
    "is created where none is, and released when the tick ends",
    async () => {
      await rm(join(root, "home/factory/.local"), { recursive: true, force: true });
      expect((await invoke()).started).toHaveLength(1);
      const held = await flockExclusive(join(root, DISPATCH_LOCK));
      expect(held).toBeDefined();
      held?.release();
    },
    SLOW,
  );
});

describe("readiness (dispatch §The dispatcher)", () => {
  test.each([
    ["pr", "task #102 has open PR #8"],
    ["dependency", "task #102 has open external dependency #300"],
    ["commented-dependency", "task #102 has open external dependency #300"],
  ])(
    "a task held by %s is not ready",
    async (mode, reason) => {
      const summary = await invoke(mode);
      expect(summary.started).toEqual([]);
      expect(summary.skipped[0]?.reason).toBe(reason);
    },
    SLOW,
  );

  test(
    "an existing remote epic branch is not ready",
    async () => {
      git(["update-ref", "refs/heads/epic/101", "HEAD"], files.checkout);
      git(["push", "--quiet", "origin", "epic/101"], files.checkout);
      const summary = await invoke();
      expect(summary.skipped[0]?.reason).toBe("remote branch epic/101 already exists");
    },
    SLOW,
  );

  test(
    "reads GitHub with the Python dispatcher's exact commands",
    async () => {
      await invoke("dependency");
      expect(((await lines(files.gh)) as { args: string[] }[]).map(({ args }) => args)).toEqual([
        [
          "issue",
          "list",
          "--repo",
          "acme/product",
          "--state",
          "open",
          "--label",
          "ready",
          "--label",
          "ffflow-epic",
          "--limit",
          "1000",
          "--json",
          "number,title,state",
        ],
        STANDALONE_ISSUES,
        [
          "pr",
          "list",
          "--repo",
          "acme/product",
          "--state",
          "open",
          "--limit",
          "1000",
          "--json",
          "number,title,body,headRefName",
        ],
        ["api", "user", "--jq", ".login"],
        ["issue", "view", "101", "--repo", "acme/product", "--json", "comments"],
        [
          "issue",
          "list",
          "--repo",
          "acme/product",
          "--state",
          "all",
          "--label",
          "ffflow-task",
          "--label",
          "epic-101",
          "--limit",
          "1000",
          "--json",
          "number,title,state,body",
        ],
        ["issue", "view", "102", "--repo", "acme/product", "--json", "number,state,body,comments"],
        ["issue", "view", "300", "--repo", "acme/product", "--json", "number,state"],
      ]);
    },
    SLOW,
  );
});

describe("the checkout (dispatch §The dispatcher)", () => {
  test(
    "a dirty checkout is skipped",
    async () => {
      await writeFile(join(files.checkout, "dirty.txt"), "local change");
      const summary = await invoke();
      expect(summary.started).toEqual([]);
      expect(summary.skipped[0]?.reason).toContain("dirty");
    },
    SLOW,
  );

  test(
    "a wrong remote is skipped",
    async () => {
      git(["remote", "set-url", "origin", "https://github.com/acme/other.git"], files.checkout);
      const summary = await invoke();
      expect(summary.started).toEqual([]);
      expect(summary.skipped[0]?.reason).toContain("wrong origin remote");
    },
    SLOW,
  );

  test(
    "a diverged checkout is skipped",
    async () => {
      const other = join(root, "other");
      git(["clone", "--quiet", files.remote, other]);
      git(["config", "user.name", "Test"], other);
      git(["config", "user.email", "test@example.invalid"], other);
      await writeFile(join(other, "remote.txt"), "remote");
      git(["add", "remote.txt"], other);
      git(["commit", "--quiet", "-m", "Remote work"], other);
      git(["push", "--quiet", "origin", "main"], other);
      await writeFile(join(files.checkout, "local.txt"), "local");
      git(["add", "local.txt"], files.checkout);
      git(["commit", "--quiet", "-m", "Local work"], files.checkout);
      const summary = await invoke();
      expect(summary.started).toEqual([]);
      expect(summary.skipped[0]?.reason).toContain("DIVERGED");
      expect((await readFile(files.sync, "utf8")).split("\n").filter(Boolean)).toEqual(["--plan"]);
    },
    SLOW,
  );

  test(
    "a repository that fails the FFFlow adoption check is skipped, its epics never read",
    async () => {
      git(["rm", "--quiet", ".ffflow/config.yaml"], files.checkout);
      git(["commit", "--quiet", "-m", "Unadopt"], files.checkout);
      git(["push", "--quiet", "origin", "main"], files.checkout);
      const summary = await invoke();
      expect(summary.considered).toEqual([]);
      expect(summary.skipped).toHaveLength(1);
      expect(summary.skipped[0]).toMatchObject({ repository: "product" });
      expect(summary.skipped[0]?.reason).toStartWith(
        `FFFlow adoption check failed: ${join(root, ADOPTION_CHECK)} ${REMOTE} main: `,
      );
      expect(await lines(files.gh)).toEqual([]);
    },
    SLOW,
  );
});

/**
 * `host dispatch prepare ALIAS` as `factory`, from wherever its caller runs it (`root`, not the
 * dispatch directory), with the backend `chosen` if given, which it never asks.
 */
function prepare(
  alias = "product",
  options: { isRoot?: boolean; chosen?: ReturnType<typeof backend> } = {},
) {
  const caller: DispatchCaller = { environment, cwd: () => root };
  const select = (options.chosen ?? backend()).select;
  return workerDispatcher(worker(options.isRoot), caller, select).prepareDispatch(alias);
}

/** A commit on the remote's `main` the checkout does not have, pushed from another clone. */
async function pushedElsewhere(file = "remote.txt") {
  const other = join(root, "other");
  git(["clone", "--quiet", files.remote, other]);
  git(["config", "user.name", "Test"], other);
  git(["config", "user.email", "test@example.invalid"], other);
  await writeFile(join(other, file), "remote");
  git(["add", file], other);
  git(["commit", "--quiet", "-m", "Remote work"], other);
  git(["push", "--quiet", "origin", "main"], other);
  return other;
}

/** A commit on the checkout's `main` the remote does not have. */
async function committedLocally() {
  await writeFile(join(files.checkout, "local.txt"), "local");
  git(["add", "local.txt"], files.checkout);
  git(["commit", "--quiet", "-m", "Local work"], files.checkout);
}

/** The modes the release's repository program was run in, in order. */
const syncModes = async () =>
  (await readFile(files.sync, "utf8").catch(() => "")).split("\n").filter(Boolean);

describe("preparing a checkout on request (host protocol §dispatch prepare)", () => {
  test(
    "plans then applies the placed checkouts and answers the checkout prepared at origin/BRANCH",
    async () => {
      const other = await pushedElsewhere();
      const chosen = backend();
      expect(await prepare("product", { chosen })).toEqual({
        kind: "prepared",
        repository: "product",
        checkout: files.checkout,
        base: "origin/main",
      });
      expect(await syncModes()).toEqual(["--plan", "--apply"]);
      expect(git(["rev-parse", "HEAD"], files.checkout)).toBe(git(["rev-parse", "HEAD"], other));
      // It asks neither GitHub nor the execution backend anything.
      expect(await lines(files.gh)).toEqual([]);
      expect(chosen.calls).toEqual([]);
    },
    SLOW,
  );

  test(
    "needs no dispatch projection, host configuration or dispatch directory, and takes no lock",
    async () => {
      // The foreman's tick holds the dispatch lock on its own host while it prepares there.
      await rm(join(root, DISPATCH_PROJECTION_PATH));
      await rm(join(root, WORKER_PATHS.configuration));
      const path = join(root, DISPATCH_LOCK);
      await mkdir(dirname(path), { recursive: true });
      const held = await flockExclusive(path);
      if (held === undefined) throw new Error("the lock was not taken");
      try {
        expect(await prepare()).toMatchObject({ kind: "prepared" });
      } finally {
        held.release();
      }
    },
    SLOW,
  );

  test.each([
    [
      "a dirty checkout",
      () => writeFile(join(files.checkout, "dirty.txt"), "local change"),
      "DIRTY",
      ["--plan"],
    ],
    [
      "a wrong remote",
      async () => {
        git(["remote", "set-url", "origin", "https://github.com/acme/other.git"], files.checkout);
      },
      "origin is https://github.com/acme/other.git",
      ["--plan"],
    ],
    [
      "a wrong branch",
      async () => {
        git(["checkout", "--quiet", "-b", "elsewhere"], files.checkout);
      },
      "BRANCH",
      ["--plan"],
    ],
    [
      "a diverged checkout",
      async () => {
        await pushedElsewhere();
        await committedLocally();
      },
      "DIVERGED",
      ["--plan"],
    ],
    ["a checkout ahead of its remote", committedLocally, "AHEAD", ["--plan"]],
    [
      "a link in place of the checkout",
      async () => {
        const elsewhere = join(root, "elsewhere");
        git(["clone", "--quiet", files.remote, elsewhere]);
        git(["remote", "set-url", "origin", REMOTE], elsewhere);
        await rm(files.checkout, { recursive: true, force: true });
        await symlink(elsewhere, files.checkout);
      },
      "destination contains a symbolic link",
      ["--plan"],
    ],
    [
      "a remote that moved on after the sync",
      async () => {
        // The sync leaves the checkout at the remote's main; a push lands before the fetch.
        const other = join(root, "other");
        git(["clone", "--quiet", files.remote, other]);
        git(["config", "user.name", "Test"], other);
        git(["config", "user.email", "test@example.invalid"], other);
        const real = join(REPOSITORY_STEPS, "sync-repositories.sh");
        const late = [
          `printf 'late\\n' > '${other}/late.txt'`,
          `git -C '${other}' add late.txt`,
          `git -C '${other}' commit --quiet -m Late`,
          `git -C '${other}' push --quiet origin main`,
        ].join(" && ");
        await writeFile(
          join(root, SYNC_SCRIPT),
          `#!/bin/sh\nprintf '%s\\n' "$1" >> '${files.sync}'\n'${real}' "$@" || exit\nif [ "$1" = --apply ]; then ${late} >/dev/null; fi\n`,
          { mode: 0o755 },
        );
      },
      "checkout is not at origin/main",
      ["--plan", "--apply"],
    ],
  ])(
    "refuses %s with today's reason, exit 0's document",
    async (_name, arrange, reason, modes) => {
      await arrange();
      const preparation = await prepare();
      expect(preparation).toMatchObject({ kind: "refused", repository: "product" });
      expect(preparation.kind === "refused" && preparation.reason).toContain(reason);
      expect(await syncModes()).toEqual(modes);
    },
    SLOW,
  );

  test(
    "refuses an alias the manifest does not place on its host, running nothing",
    async () => {
      expect(await prepare("other")).toEqual({
        kind: "refused",
        repository: "other",
        reason: NOT_PLACED,
      });
      expect(await syncModes()).toEqual([]);
    },
    SLOW,
  );

  test(
    "is the tick's own preparation: the same checkout refused for the same reason",
    async () => {
      await pushedElsewhere();
      await committedLocally();
      const preparation = await prepare();
      if (preparation.kind !== "refused") throw new Error("the checkout was prepared");
      const summary = await invoke();
      expect(summary.started).toEqual([]);
      expect(summary.skipped).toEqual([
        { repository: "product", epic: 101, reason: preparation.reason },
      ]);
    },
    SLOW,
  );

  test.each([
    ["no manifest", () => rm(join(root, REPOSITORY_MANIFEST_PATH)), undefined],
    [
      "a manifest that does not name the host",
      () =>
        writeFile(
          join(root, REPOSITORY_MANIFEST_PATH),
          JSON.stringify({ version: 2, repositories: {}, repository_sets: {}, hosts: {} }),
        ),
      "host test-host is absent from the deployed manifest",
    ],
    [
      "a manifest that is not JSON",
      () => writeFile(join(root, REPOSITORY_MANIFEST_PATH), "{"),
      "the repository manifest is not JSON",
    ],
  ])(
    "fails for %s, running nothing",
    async (_name, arrange, reason) => {
      await arrange();
      const preparation = await prepare();
      expect(preparation.kind).toBe("failed");
      if (reason !== undefined) expect(preparation).toEqual({ kind: "failed", reason });
      expect(await syncModes()).toEqual([]);
    },
    SLOW,
  );

  test("fails as root, before anything is read", async () => {
    const chosen = backend();
    expect(await prepare("product", { isRoot: true, chosen })).toEqual({
      kind: "failed",
      reason: "run as root",
    });
    expect(chosen.calls).toEqual([]);
    expect(await syncModes()).toEqual([]);
  });
});

describe("adoption only (dispatch §The `WorkflowQueue` connector)", () => {
  test(
    "never launches work",
    async () => {
      const tick = await dispatcher({ adoptionOnly: true });
      expect(tick).toEqual({
        kind: "adoption",
        report: { adoption: "passed", failed_repositories: [] },
      });
      expect(await launched()).toBe(false);
      expect(await lines(files.gh)).toEqual([]);
    },
    SLOW,
  );

  test(
    "names the repositories that fail it",
    async () => {
      await writeFile(
        join(root, REPOSITORY_MANIFEST_PATH),
        JSON.stringify({
          version: 2,
          repositories: {
            product: { remote: REMOTE, path: "product", branch: "missing" },
          },
          repository_sets: { core: ["product"] },
          hosts: { [HOST]: { repository_sets: ["core"] } },
        }),
      );
      expect(await dispatcher({ adoptionOnly: true })).toEqual({
        kind: "adoption",
        report: { adoption: "failed", failed_repositories: ["product"] },
      });
    },
    SLOW,
  );
});

describe("what fails the tick (exit 1, nothing on standard output)", () => {
  test.each([
    [
      "a manifest that does not name the host",
      async () => {
        await writeFile(
          join(root, REPOSITORY_MANIFEST_PATH),
          JSON.stringify({ version: 2, repositories: {}, repository_sets: {}, hosts: {} }),
        );
      },
      "host test-host is absent from the deployed manifest",
    ],
    ["no manifest", () => rm(join(root, REPOSITORY_MANIFEST_PATH)), undefined],
    [
      "no host configuration",
      () => rm(join(root, WORKER_PATHS.configuration)),
      "the host configuration could not be read",
    ],
    [
      "a host configuration for another worker",
      () => writeConfiguration("other"),
      "the host configuration is for another worker",
    ],
    ["a pending projection", () => writeProjection(false), "dispatch is not active for this host"],
    [
      // An earlier release's, until the dispatch stage persists the new one: never a default.
      "a projection without lanes, as an earlier release persisted it",
      async () => {
        const path = join(root, DISPATCH_PROJECTION_PATH);
        const { lanes: _lanes, ...earlier } = JSON.parse(await readFile(path, "utf8"));
        await writeFile(path, `${JSON.stringify(earlier, null, 2)}\n`);
      },
      "invalid dispatch projection",
    ],
    [
      "a projection for another worker",
      async () => {
        const other = dispatchProjection(
          "other-host",
          { enabled: true, ...schedule },
          { epic: 1, issue: 1 },
          true,
          [],
        );
        await writeFile(join(root, DISPATCH_PROJECTION_PATH), dispatchProjectionJson(other));
      },
      "dispatch is not active for this host",
    ],
  ])(
    "%s",
    async (_name, arrange, reason) => {
      await arrange();
      const tick = await dispatcher();
      expect(tick.kind).toBe("failed");
      if (reason !== undefined) expect(tick).toEqual({ kind: "failed", reason });
      await nothingRan();
    },
    SLOW,
  );

  test(
    "a run from anywhere but the declared dispatch directory",
    async () => {
      for (const cwd of [root, join(root, "gone")])
        expect(await dispatcher({ cwd })).toEqual({
          kind: "failed",
          reason: "run from the declared dispatch directory: /home/factory",
        });
      await nothingRan();
    },
    SLOW,
  );

  test(
    "output that is not UTF-8, read leniently, is no JSON",
    async () => {
      const tick = await dispatcher({ mode: "undecodable" });
      expect(tick.kind === "failed" && tick.reason).toStartWith("invalid JSON from gh: ");
      expect(await launched()).toBe(false);
    },
    SLOW,
  );

  test(
    "an answer from gh that is not JSON",
    async () => {
      const tick = await dispatcher({ mode: "invalid" });
      expect(tick.kind === "failed" && tick.reason).toStartWith("invalid JSON from gh: ");
      expect(await launched()).toBe(false);
    },
    SLOW,
  );

  test(
    "a checkout it cannot look at, as Python's Path.exists raises",
    async () => {
      const repositories = join(root, "workspace/repos");
      await chmod(repositories, 0o000);
      try {
        const tick = await dispatcher();
        expect(tick.kind === "failed" && tick.reason).toContain("EACCES");
      } finally {
        await chmod(repositories, 0o755);
      }
      expect(await launched()).toBe(false);
    },
    SLOW,
  );

  test("as root, before anything is read", async () => {
    const chosen = backend();
    const caller = { environment, cwd: () => files.cwd };
    expect(await workerDispatcher(worker(true), caller, chosen.select).runDispatch(false)).toEqual({
      kind: "failed",
      reason: "run as root",
    });
    expect(chosen.calls).toEqual([]);
    await nothingRan();
  });
});
