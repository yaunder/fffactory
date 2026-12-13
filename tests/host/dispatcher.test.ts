/**
 * The foreman's dispatcher (`docs/specs/dispatch.md` §The dispatcher, §Capacity, §Choosing a
 * target), the port of the Python `factory-dispatch` since extended across targets, run in process
 * as `factory` against the foreman's host laid out in a temporary root: a real local Git remote
 * standing in for GitHub's (`insteadOf`), the release's real FFFlow adoption check and repository
 * program, a stand-in `gh` on the caller's PATH, and fake dispatch targets holding the test's runs,
 * each preparing a checkout with the worker's own `host dispatch prepare` over the same root (a
 * target's own manifest and checkouts, by its hostname). Each case is one of the Python tests', or
 * one the targets add. The remote adapter's Paseo requests are `paseo-remote.test.ts`'s.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type AgentState, parseActivityDocument } from "../../src/domain/control-plane";
import {
  DISPATCH_PROJECTION_PATH,
  dispatchProjection,
  dispatchProjectionJson,
} from "../../src/domain/dispatch-projection";
import { type Pickup, pickupComment } from "../../src/domain/dispatch-policy";
import { NOT_PLACED, type TargetPreparation } from "../../src/domain/dispatch-preparation";
import {
  FOREMAN_CONFIGURATION,
  type ForemanConfiguration,
  foremanConfigurationText,
} from "../../src/domain/foreman";
import { LAST_TICK, type LastTick, parseLastTick } from "../../src/domain/foreman-tick";
import { WORKER_PATHS } from "../../src/domain/host-protocol";
import type { FactoryId, HostKey, Lanes, Release, Repository } from "../../src/domain/instance";
import { HOST_PROTOCOL_VERSION } from "../../src/domain/protocol-fields";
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
  type RunStart,
  type WorkerRuns,
} from "../../src/domain/run";
import type { ApplySystem } from "../../src/host/apply";
import { type Clock, systemClock } from "../../src/host/clock";
import {
  DISPATCH_LOCK,
  type DispatchCaller,
  type DispatchTick,
  type ForemanTickRun,
  workerDispatcher,
} from "../../src/host/dispatcher";
import { flockExclusive } from "../../src/host/install-lock";
import { RETIRED_DISPATCH_LOCK } from "../../src/host/paseo-backend";
import { bunProcessRunner } from "../../src/infrastructure/local-tool-probe";
import { fakeTargets } from "../support/fake-dispatch-target";
import { eventually } from "../support/processes";

const REPOSITORY_STEPS = join(import.meta.dir, "../../assets/steps/repositories");
/** The foreman's host: factory `test`'s host `host`, its hostname the two joined. */
const FACTORY = "test";
const HOST = "test-host";
const OWN = "host" as HostKey;
/** Another target: factory `test`'s host `other`. */
const OTHER = "other" as HostKey;
const REMOTE = "https://github.com/acme/product.git";
/** Another repository's remote, which `insteadOf` puts on the same local remote. */
const TOOLS_REMOTE = "https://github.com/acme/tools.git";
const PRODUCT: Repository = { key: "product", remote: REMOTE, path: "product", branch: "main" };
const TOOLS: Repository = { key: "tools", remote: TOOLS_REMOTE, path: "tools", branch: "main" };
/** Dispatch's own GitHub login, as the stand-in `gh` answers `gh api user`. */
const LOGIN = "factory-bot";
/** Each case clones, commits and runs the release's real repository programs. */
const SLOW = 60_000;
/** Each target's read, and a preparation's connection, within this; a launch within 15 minutes. */
const READ_BUDGET = 90_000;
const LAUNCH_BUDGET = 900_000;
/** How a failed `host dispatch prepare` reaches the foreman: its terminal ends without a document. */
const NO_DOCUMENT = "no result document: the preparation ended without one";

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
    run: join(base, "run.json"),
    gh: join(base, "gh.jsonl"),
    comments: join(base, "comments.json"),
    issues: join(base, "issues.json"),
    prs: join(base, "prs.json"),
    commentFails: join(base, "comment-fails"),
    sync: join(base, "sync-calls"),
    gitconfig: join(base, "gitconfig"),
  };
}

/** Where a target's runs are kept in the test's world. */
const runsOf = (key: string) => join(root, `agents-${key}.json`);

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
 * dispatch's login's (`factory-bot`), and refused while `commentFails` is there. Epics are
 * `acme/product`'s alone. The test's other issues (`issues`) are listed as GitHub filters by
 * repository, label and state, and viewed by number; its open pull requests (`prs`), when given,
 * replace the mode's.
 */
const GH = String.raw`
const entry = { args: a, marker: process.env.MOCK_MARKER ?? null };
const posting = a[0] === "issue" && a[1] === "comment";
if (posting) Object.assign(entry, { stdin: readFileSync(0, "utf8"), launched: existsSync(files.run) });
appendFileSync(files.gh, JSON.stringify(entry) + "\n");
const mode = process.env.MOCK_READINESS ?? "ready";
const repo = a[a.indexOf("--repo") + 1];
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
  console.log("https://github.com/" + repo + "/issues/" + a[2] + "#issuecomment-1");
  process.exit(0);
} else if (a[0] === "issue" && a[1] === "view" && a.at(-1) === "comments") {
  if (mode === "comments-fail") { console.error("HTTP 502: Bad Gateway"); process.exit(1); }
  value = { comments: comments[a[2]] ?? [] };
} else if (a[0] === "issue" && a[1] === "list" && a.includes("ffflow-epic"))
  value = mode === "no-epics" || repo !== "acme/product" ? [] : [101, ...({ "two-epics": [103], "three-epics": [103, 105] }[mode] ?? [])]
    .map((number) => ({ number, title: number === 101 ? "Epic: Test" : "Epic: Other", state: "OPEN" }));
else if (a[0] === "issue" && a[1] === "list" && a.includes("ready")) {
  const wanted = a.filter((_, i) => a[i - 1] === "--label");
  value = issues.filter((issue) => issue.repo === repo && issue.state === "OPEN" && wanted.every((label) => issue.labels.includes(label)))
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

function git(args: string[], cwd?: string): string {
  const result = Bun.spawnSync(["git", ...args], { cwd, env: environment });
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
  return result.stdout.toString().trim();
}

type Agents = [string, AgentState, boolean, number?, string?, (Lane | null)?][];

/**
 * A target's runs in fffactory's states: (id, state, dispatched, and for a dispatched one the work
 * item it was launched for, 101 unless given, its repository, `product` unless given, and its
 * lane, `epic` unless given, or `null` for one launched before lanes, an epic's) each. A run in
 * the issue lane is launched for an issue.
 */
async function agentsOn(key: string, ...list: Agents) {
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
  await writeFile(runsOf(key), JSON.stringify({ agents: runs }));
}

/** The foreman's own host's runs. */
const agents = (...list: Agents) => agentsOn(OWN, ...list);

/** The persisted projection, active unless not, with lanes the tick leaves unread. */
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

/** A target as the foreman is told of it: its key, slots (one each unless given) and placement. */
interface TargetOptions {
  readonly key: string;
  readonly lanes?: Lanes;
  /** The repositories it places; absent, it places nothing. */
  readonly repositories?: readonly string[];
}

/**
 * The foreman's configuration on its host: factory `test`, placed on `host` unless given, its
 * repositories (`product` unless given) and its targets, `host` placing `product` unless given.
 */
async function writeForeman(
  options: {
    readonly hostKey?: string;
    readonly repositories?: readonly Repository[];
    readonly targets?: readonly TargetOptions[];
    /** The dispatch settings in place of the schedule's. */
    readonly dispatch?: ForemanConfiguration["dispatch"];
  } = {},
) {
  const targets = (options.targets ?? [{ key: OWN, repositories: ["product"] }]).map(
    ({ key, lanes, repositories }) => ({
      key: key as HostKey,
      hostname: `${FACTORY}-${key}`,
      lanes: lanes ?? { epic: 1, issue: 1 },
      ...(repositories === undefined ? {} : { repositories }),
    }),
  );
  const configuration: ForemanConfiguration = {
    protocol_version: HOST_PROTOCOL_VERSION,
    factory_id: FACTORY as FactoryId,
    host_key: (options.hostKey ?? OWN) as HostKey,
    dispatch: options.dispatch ?? { enabled: true, ...schedule },
    repositories: options.repositories ?? [PRODUCT],
    targets,
  };
  await mkdir(join(root, dirname(FOREMAN_CONFIGURATION)), { recursive: true });
  await writeFile(join(root, FOREMAN_CONFIGURATION), foremanConfigurationText(configuration));
}

/** Each target's own repository manifest, placing `product` on the hosts given (both unless). */
async function writeManifest(branch = "main", hosts: readonly string[] = [HOST, "test-other"]) {
  await writeFile(
    join(root, REPOSITORY_MANIFEST_PATH),
    JSON.stringify({
      version: 2,
      repositories: {
        product: { remote: REMOTE, path: "product", branch, update_policy: "fast-forward-only" },
      },
      repository_sets: { core: ["product"] },
      hosts: Object.fromEntries(hosts.map((host) => [host, { repository_sets: ["core"] }])),
    }),
  );
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "fffactory-dispatcher-"));
  files = paths(root);
  await mkdir(files.bin, { recursive: true });
  await mkdir(files.cwd, { recursive: true });
  await mkdir(join(root, WORKER_PATHS.state), { recursive: true });
  await writeFile(
    files.gitconfig,
    `[url "file://${files.remote}"]\n\tinsteadOf = ${REMOTE}\n\tinsteadOf = ${TOOLS_REMOTE}\n`,
  );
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
  await mkdir(join(root, dirname(ADOPTION_CHECK)), { recursive: true });
  await symlink(join(REPOSITORY_STEPS, "check-ffflow-adoption.sh"), join(root, ADOPTION_CHECK));
  await writeFile(
    join(root, SYNC_SCRIPT),
    `#!/bin/sh\nprintf '%s\\n' "$1" >> '${files.sync}'\nexec '${join(REPOSITORY_STEPS, "sync-repositories.sh")}' "$@"\n`,
    { mode: 0o755 },
  );
  await agents();
  await agentsOn(OTHER);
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
  schedule = {
    cron: "*/17 * * * *",
    timezone: "America/Chicago",
    provider: "codex",
    model: "configured-model",
    mode: "default",
    cwd: "/home/factory",
  };
  await writeForeman();
  await writeProjection();
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function worker(isRoot = false, hostname = HOST): ApplySystem {
  return {
    root,
    run: bunProcessRunner,
    hostname: () => hostname,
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
 * The target's own `host dispatch prepare ALIAS`, as it runs in the target's terminal: the
 * worker's preparation from the target's manifest and checkouts, its hostname the target's. A
 * failure writes no document, so the foreman reads none.
 */
async function preparedOn(key: string, alias: string): Promise<TargetPreparation> {
  const caller: DispatchCaller = { environment, cwd: () => root };
  const preparation = await workerDispatcher(
    worker(false, `${FACTORY}-${key}`),
    caller,
  ).prepareDispatch(alias);
  return preparation.kind === "failed" ? { kind: "unknown", reason: NO_DOCUMENT } : preparation;
}

/** How a test's targets answer in place of their world. */
interface TargetOverrides {
  readonly runs?: Readonly<Record<string, WorkerRuns | (() => Promise<WorkerRuns>)>>;
  readonly prepare?: Readonly<Record<string, TargetPreparation>>;
  /** A function answers each launch in turn, undefined starting it as the world does. */
  readonly startRun?: Readonly<Record<string, RunStart | (() => RunStart | undefined)>>;
  readonly clock?: Clock;
}

/**
 * Every target as the test's world holds it: its runs read afresh, its checkout prepared by the
 * worker's own preparation, and a start recording its request and adding a working dispatched run
 * in its lane, `agent-1`, then `agent-2` and on, across targets; each as overridden.
 */
function targets(overrides: TargetOverrides = {}) {
  let starts = 0;
  const world = async (key: string) =>
    JSON.parse(await readFile(runsOf(key), "utf8")) as { agents: Run[] };
  const fake = fakeTargets((key) => ({
    runs: async () => {
      const runs = overrides.runs?.[key];
      if (runs !== undefined) return typeof runs === "function" ? runs() : runs;
      return { kind: "listed", runs: (await world(key)).agents };
    },
    prepare: async (repository) => overrides.prepare?.[key] ?? preparedOn(key, repository.key),
    startRun: async (request) => {
      const override = overrides.startRun?.[key];
      const start = typeof override === "function" ? override() : override;
      if (start !== undefined) return start;
      await writeFile(files.run, JSON.stringify(request));
      const document = await world(key);
      const { kind, repository, workItem } = request.launch;
      starts += 1;
      const id = `agent-${starts}`;
      const lane = laneOf(request.launch);
      document.agents.push({
        id,
        state: "working",
        dispatched: true,
        work: { kind, repository, workItem },
        lane,
      });
      await writeFile(runsOf(key), JSON.stringify(document));
      return { kind: "started", handle: { id } };
    },
  }));
  return {
    seams: { targetOf: fake.targetOf, clock: overrides.clock ?? systemClock },
    calls: fake.calls,
  };
}

type World = ReturnType<typeof targets>;

/** The targets the last tick reached. */
let world: World;

interface Options {
  readonly mode?: string;
  readonly adoptionOnly?: boolean;
  readonly cwd?: string;
  readonly targets?: World;
}

/** One run of the dispatcher, as the dispatch skill runs it from the declared directory. */
async function dispatcher(options: Options = {}): Promise<DispatchTick> {
  const caller: DispatchCaller = {
    environment: { ...environment, MOCK_READINESS: options.mode ?? "ready" },
    cwd: () => options.cwd ?? files.cwd,
  };
  world = options.targets ?? targets();
  return workerDispatcher(worker(), caller, world.seams).runDispatch(options.adoptionOnly ?? false);
}

async function invoke(mode = "ready", options: Omit<Options, "mode"> = {}) {
  const tick = await dispatcher({ ...options, mode });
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

/** The request the target was asked to start. */
async function launchRequest() {
  return JSON.parse(await readFile(files.run, "utf8")) as RunRequest;
}

const launched = () =>
  readFile(files.run).then(
    () => true,
    () => false,
  );

/** No issue was read, no sync run, no target asked anything and nothing launched. */
async function nothingRan() {
  expect(await lines(files.gh)).toEqual([]);
  expect(await readFile(files.sync).catch(() => "")).toBe("");
  expect(world.calls).toEqual([]);
  expect(await launched()).toBe(false);
}

/** The calls made on the targets, by target and method, without their arguments. */
const asked = (from: World = world) =>
  from.calls.map(({ target, method, budgetMs }) => ({ target, method, budgetMs }));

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

/** The prompt the dispatcher asks a target to start epic 101 with, off `base`. */
const invocation = (base = "origin/main") =>
  "/fff:work-epic 101\n\nThis fresh worktree starts on a dispatch branch; create " +
  `epic/101 from ${base} here as work-epic requires.`;

/** The request that starts epic 101 off `origin/main`, from its prepared checkout. */
const epicRequest = (): RunRequest => ({
  launch: { kind: "epic", repository: "product", workItem: 101, attempt: "20261109T070503Z" },
  checkout: files.checkout,
  base: "origin/main",
  branch: "dispatch/epic-101-20261109T070503Z",
  invocation: invocation(),
  agent: { provider: "codex", model: "configured-model", mode: "default" },
});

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

/** The pickup a launch of epic 101 on the foreman's own host makes, at the worker's clock. */
const pickup = (overrides: Partial<Pickup> = {}): Pickup => ({
  work: { kind: "epic", repository: "product", workItem: 101 },
  factory: FACTORY,
  worker: OWN,
  agentId: "agent-1",
  launchedAt: new Date("2026-11-09T07:05:03Z"),
  ...overrides,
});

/** Comments on `issue` in GitHub's world, each by its author. */
async function commented(issue: number, ...comments: [author: string, body: string][]) {
  const list = comments.map(([login, body]) => ({ author: { login }, body }));
  await writeFile(files.comments, JSON.stringify({ [issue]: list }));
}

/** The modes the release's repository program was run in, in order. */
const syncModes = async () =>
  (await readFile(files.sync, "utf8").catch(() => "")).split("\n").filter(Boolean);

/** A started entry, on the foreman's own host unless given. */
const startedEpic = (agentId = "agent-1", target: HostKey = OWN) => ({
  repository: "product",
  epic: 101,
  target,
  agent_id: agentId,
});

describe("launching (dispatch §The dispatcher)", () => {
  test(
    "starts one run, then respects the cap",
    async () => {
      const first = await invoke();
      expect(first.started).toEqual([startedEpic()]);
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
    "reads every target once, has the chosen one prepare the checkout, then starts the run there from it",
    async () => {
      const summary = await invoke();
      // The read and the preparation's connection within a read's budget, the launch within 15
      // minutes; the foreman's own host reached through the port like any other.
      expect(world.calls).toEqual([
        { target: OWN, method: "runs", budgetMs: READ_BUDGET },
        { target: OWN, method: "prepare", budgetMs: READ_BUDGET, repository: PRODUCT },
        { target: OWN, method: "startRun", budgetMs: LAUNCH_BUDGET, request: epicRequest() },
      ]);
      expect(await syncModes()).toEqual(["--plan", "--apply"]);
      // gh gets the caller's whole environment.
      const gh = (await lines(files.gh)) as { marker: string }[];
      expect(new Set(gh.map(({ marker }) => marker))).toEqual(new Set(["the caller's"]));
      expect(summary).toEqual({
        host: HOST,
        cap: { host: { epic: 1, issue: 1 } },
        running: { host: { epic: 0, issue: 0 } },
        unknown: [],
        considered: [{ repository: "product", epic: 101 }],
        skipped: [],
        started: [startedEpic()],
        running_after: { host: { epic: 1, issue: 0 } },
      });
    },
    SLOW,
  );

  test(
    "another repository's run for the same epic is no duplicate",
    async () => {
      await agents(["agent-other", "finished", true, 101, "elsewhere"]);
      const summary = await invoke();
      expect(summary.skipped).toEqual([]);
      expect(await launched()).toBe(true);
    },
    SLOW,
  );

  test(
    "a finished agent prevents a duplicate without using the host cap",
    async () => {
      await agents(["agent-old", "finished", true]);
      const summary = await invoke();
      expect(summary.running).toEqual({ host: { epic: 0, issue: 0 } });
      expect(summary.started).toEqual([]);
      expect(summary.skipped[0]?.reason).toBe("existing dispatched agent");
      expect(asked()).toEqual([{ target: OWN, method: "runs", budgetMs: READ_BUDGET }]);
    },
    SLOW,
  );

  test(
    "a run dispatch launched for another epic is no duplicate",
    async () => {
      await agents(["agent-old", "finished", true, 102]);
      const summary = await invoke();
      expect(summary.skipped).toEqual([]);
      expect(summary.started).toEqual([startedEpic()]);
    },
    SLOW,
  );

  test(
    "a run its target could not start skips the epic in its words, tries no other target, and the tick goes on",
    async () => {
      // A launch that timed out may still finish on the daemon: another target would launch it
      // twice. The next tick's duplicate check, over every target's runs, sees it if it started.
      await writeForeman({
        targets: [
          { key: OWN, repositories: ["product"] },
          { key: OTHER, repositories: ["product"] },
        ],
      });
      const failed: RunStart = { kind: "failed", reason: "starting a Paseo run timed out" };
      const tick = await dispatcher({ targets: targets({ startRun: { [OWN]: failed } }) });
      if (tick.kind !== "dispatched") throw new Error(`the tick failed: ${JSON.stringify(tick)}`);
      expect(tick.summary.skipped).toEqual([
        {
          repository: "product",
          epic: 101,
          reason: "the epic's run could not be started on host: starting a Paseo run timed out",
        },
      ]);
      expect(tick.summary.started).toEqual([]);
      expect(tick.summary.running_after).toEqual({
        host: { epic: 1, issue: 0 },
        other: { epic: 0, issue: 0 },
      });
      expect(asked().filter(({ method }) => method !== "runs")).toEqual([
        { target: OWN, method: "prepare", budgetMs: READ_BUDGET },
        { target: OWN, method: "startRun", budgetMs: LAUNCH_BUDGET },
      ]);
      expect(await posted()).toEqual([]);
    },
    SLOW,
  );

  test(
    "a run its target could not start takes its slot there: the next work never fills that lane past its slots",
    async () => {
      // A launch that timed out may still start: its slot stays taken for the rest of the tick.
      await writeForeman({
        targets: [{ key: OWN, lanes: { epic: 2, issue: 1 }, repositories: ["product"] }],
      });
      let launches = 0;
      const failFirst = (): RunStart | undefined => {
        launches += 1;
        return launches === 1
          ? { kind: "failed", reason: "starting a Paseo run timed out" }
          : undefined;
      };
      const summary = await invoke("three-epics", {
        targets: targets({ startRun: { [OWN]: failFirst } }),
      });
      expect(summary.skipped).toEqual([
        {
          repository: "product",
          epic: 101,
          reason: "the epic's run could not be started on host: starting a Paseo run timed out",
        },
        { repository: "product", epic: 105, reason: "host cap reached" },
      ]);
      expect(summary.started).toEqual([
        { repository: "product", epic: 103, target: OWN, agent_id: "agent-1" },
      ]);
      expect(summary.running_after).toEqual({ host: { epic: 2, issue: 0 } });
    },
    SLOW,
  );

  test.each([
    ["prepare", "no target prepared the checkout: host unknown: preparing the checkout failed"],
    ["startRun", "the epic's run could not be started on host: starting the run failed"],
  ] as const)(
    "a port whose %s rejects is answered in fffactory's words, never the error's",
    async (method, reason) => {
      const throwing = targets();
      const { targetOf } = throwing.seams;
      const seams = {
        ...throwing.seams,
        targetOf: (target: Parameters<typeof targetOf>[0], budgetMs: number) => ({
          ...targetOf(target, budgetMs),
          [method]: async () => {
            throw new Error("ws://test-host:6767/ws refused hunter2");
          },
        }),
      };
      const summary = await invoke("ready", { targets: { ...throwing, seams } });
      expect(summary.skipped).toEqual([{ repository: "product", epic: 101, reason }]);
      expect(summary.started).toEqual([]);
      expect(JSON.stringify(summary)).not.toContain("hunter2");
      expect(await posted()).toEqual([]);
    },
    SLOW,
  );

  test(
    "a non-main branch and the configured executor are honored",
    async () => {
      git(["branch", "-m", "develop"], files.checkout);
      git(["push", "--quiet", "origin", "develop"], files.checkout);
      await writeManifest("develop");
      await writeForeman({ repositories: [{ ...PRODUCT, branch: "develop" }] });
      const summary = await invoke();
      expect(summary.started[0]?.agent_id).toBe("agent-1");
      const request = await launchRequest();
      expect(request.base).toBe("origin/develop");
      expect(request.invocation).toBe(invocation("origin/develop"));
    },
    SLOW,
  );
});

describe("across targets (dispatch §Choosing a target, foreman)", () => {
  test(
    "a ready epic placed only on another worker is launched there by a foreman on its own worker, its marker naming that worker",
    async () => {
      await writeForeman({
        repositories: [PRODUCT, TOOLS],
        targets: [
          { key: OWN, repositories: ["tools"] },
          { key: OTHER, repositories: ["product"] },
        ],
      });
      const summary = await invoke();
      expect(summary).toEqual({
        host: HOST,
        cap: { host: { epic: 1, issue: 1 }, other: { epic: 1, issue: 1 } },
        running: { host: { epic: 0, issue: 0 }, other: { epic: 0, issue: 0 } },
        unknown: [],
        considered: [{ repository: "product", epic: 101 }],
        skipped: [],
        started: [startedEpic("agent-1", OTHER)],
        running_after: { host: { epic: 0, issue: 0 }, other: { epic: 1, issue: 0 } },
      });
      expect(world.calls).toEqual([
        { target: OWN, method: "runs", budgetMs: READ_BUDGET },
        { target: OTHER, method: "runs", budgetMs: READ_BUDGET },
        { target: OTHER, method: "prepare", budgetMs: READ_BUDGET, repository: PRODUCT },
        { target: OTHER, method: "startRun", budgetMs: LAUNCH_BUDGET, request: epicRequest() },
      ]);
      expect(JSON.parse(await readFile(runsOf(OTHER), "utf8")).agents).toHaveLength(1);
      expect(await posted()).toEqual([
        {
          args: ["issue", "comment", "101", "--repo", "acme/product", "--body-file", "-"],
          marker: "the caller's",
          stdin: pickupComment(pickup({ worker: OTHER })),
          launched: true,
        },
      ]);
      expect((await posted())[0]?.stdin).toContain(" worker=other ");
    },
    SLOW,
  );

  test(
    "the same by a foreman on a host placing no repositories, which its own manifest does not name",
    async () => {
      await writeManifest("main", ["test-other"]);
      await writeForeman({
        targets: [
          { key: OWN, lanes: { epic: 0, issue: 0 } },
          { key: OTHER, repositories: ["product"] },
        ],
      });
      const summary = await invoke();
      expect(summary.started).toEqual([startedEpic("agent-1", OTHER)]);
      expect(summary.cap).toEqual({ host: { epic: 0, issue: 0 }, other: { epic: 1, issue: 1 } });
      expect(asked().filter(({ method }) => method !== "runs")).toEqual([
        { target: OTHER, method: "prepare", budgetMs: READ_BUDGET },
        { target: OTHER, method: "startRun", budgetMs: LAUNCH_BUDGET },
      ]);
      expect((await posted()).map(({ stdin }) => stdin)).toEqual([
        pickupComment(pickup({ worker: OTHER })),
      ]);
    },
    SLOW,
  );

  test(
    "a run on another target holds the work, even one no longer placing its repository",
    async () => {
      await writeForeman({
        targets: [
          { key: OWN, repositories: ["product"] },
          { key: OTHER, repositories: [] },
        ],
      });
      await agentsOn(OTHER, ["agent-there", "finished", true]);
      const summary = await invoke();
      expect(summary.skipped).toEqual([
        { repository: "product", epic: 101, reason: "existing dispatched agent" },
      ]);
      expect(summary.started).toEqual([]);
      expect(asked().map(({ method }) => method)).toEqual(["runs", "runs"]);
      expect(await syncModes()).toEqual([]);
    },
    SLOW,
  );

  test(
    "an unreadable target skips its repositories' work while other work proceeds, and never offers a slot",
    async () => {
      await writeForeman({
        repositories: [TOOLS, PRODUCT],
        targets: [
          { key: OWN, repositories: ["product"] },
          { key: OTHER, lanes: { epic: 4, issue: 4 }, repositories: ["tools"] },
        ],
      });
      await issues({ number: 7, repo: "acme/tools" });
      const unreadable: WorkerRuns = { kind: "unknown", reason: "Paseo could not be reached" };
      const summary = await invoke("ready", {
        targets: targets({ runs: { [OTHER]: unreadable } }),
      });
      expect(summary).toEqual({
        host: HOST,
        cap: { host: { epic: 1, issue: 1 } },
        running: { host: { epic: 0, issue: 0 } },
        unknown: [{ key: OTHER, reason: "Paseo could not be reached" }],
        considered: [
          { repository: "tools", issue: 7 },
          { repository: "product", epic: 101 },
        ],
        skipped: [
          {
            repository: "tools",
            issue: 7,
            reason: "a target placing the repository could not be read: other",
          },
        ],
        started: [startedEpic()],
        running_after: { host: { epic: 1, issue: 0 } },
      });
      expect(asked().filter(({ target }) => target === OTHER)).toEqual([
        { target: OTHER, method: "runs", budgetMs: READ_BUDGET },
      ]);
    },
    SLOW,
  );

  test(
    "a target that never answers is unknown once its read's budget passes, never waited for past it",
    async () => {
      await writeForeman({
        targets: [{ key: OWN, repositories: ["product"] }, { key: OTHER }],
      });
      const deadlines: { ms: number; expire: () => void }[] = [];
      const clock: Clock = (ms) => {
        let expire: () => void = () => undefined;
        const expired = new Promise<void>((resolve) => {
          expire = resolve;
        });
        deadlines.push({ ms, expire });
        return { expired, cancel: () => undefined };
      };
      const silent = targets({ runs: { [OTHER]: () => new Promise(() => {}) }, clock });
      const tick = invoke("ready", { targets: silent });
      const late = await eventually(5_000, () => deadlines[1]);
      late?.expire();
      const summary = await tick;
      expect(deadlines.map(({ ms }) => ms)).toEqual([92_000, 92_000]);
      expect(summary.unknown).toEqual([{ key: OTHER, reason: "reading the target timed out" }]);
      expect(summary.started).toEqual([startedEpic()]);
    },
    SLOW,
  );

  test(
    "candidates are tried by most free slots in the work's lane, ties in hosts[] order",
    async () => {
      await writeForeman({
        targets: [
          { key: OWN, repositories: ["product"] },
          { key: OTHER, lanes: { epic: 2, issue: 1 }, repositories: ["product"] },
        ],
      });
      const summary = await invoke("two-epics");
      // Other has two free epic slots, so takes 101; then each has one, and the tie goes to host.
      expect(summary.started).toEqual([
        startedEpic("agent-1", OTHER),
        { repository: "product", epic: 103, target: OWN, agent_id: "agent-2" },
      ]);
      expect(summary.running_after).toEqual({
        host: { epic: 1, issue: 0 },
        other: { epic: 1, issue: 0 },
      });
    },
    SLOW,
  );

  test.each([
    [
      "refused",
      {
        kind: "refused",
        repository: "product",
        reason: "/workspace/repos/product: checkout is dirty",
      },
    ],
    ["unknown", { kind: "unknown", reason: "Paseo could not be reached" }],
  ] as [string, TargetPreparation][])(
    "a preparation %s tries the next candidate, and the run starts there",
    async (_name, failure) => {
      await writeForeman({
        targets: [
          { key: OWN, repositories: ["product"] },
          { key: OTHER, repositories: ["product"] },
        ],
      });
      const summary = await invoke("ready", { targets: targets({ prepare: { [OWN]: failure } }) });
      expect(summary.skipped).toEqual([]);
      expect(summary.started).toEqual([startedEpic("agent-1", OTHER)]);
      expect(asked().filter(({ method }) => method !== "runs")).toEqual([
        { target: OWN, method: "prepare", budgetMs: READ_BUDGET },
        { target: OTHER, method: "prepare", budgetMs: READ_BUDGET },
        { target: OTHER, method: "startRun", budgetMs: LAUNCH_BUDGET },
      ]);
      expect((await posted()).map(({ stdin }) => stdin)).toEqual([
        pickupComment(pickup({ worker: OTHER })),
      ]);
    },
    SLOW,
  );

  test(
    "once every candidate failed to prepare, the work is skipped naming each target's reason",
    async () => {
      await writeForeman({
        targets: [
          { key: OWN, repositories: ["product"] },
          { key: OTHER, repositories: ["product"] },
        ],
      });
      await writeFile(join(files.checkout, "dirty.txt"), "local change");
      const unknown: TargetPreparation = { kind: "unknown", reason: "Paseo could not be reached" };
      const summary = await invoke("ready", {
        targets: targets({ prepare: { [OTHER]: unknown } }),
      });
      expect(summary.started).toEqual([]);
      expect(summary.skipped).toHaveLength(1);
      const reason = summary.skipped[0]?.reason ?? "";
      expect(reason).toStartWith("no target prepared the checkout: host refused: ");
      expect(reason).toContain("DIRTY");
      expect(reason).toEndWith("; other unknown: Paseo could not be reached");
      expect(asked().some(({ method }) => method === "startRun")).toBe(false);
      expect(await posted()).toEqual([]);
    },
    SLOW,
  );
});

describe("the pickup comment (dispatch §The pickup comment)", () => {
  test(
    "a launched epic gets exactly one, posted after the launch, its body on standard input",
    async () => {
      const summary = await invoke();
      expect(summary.started).toEqual([startedEpic()]);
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
    "names the factory from the foreman's configuration, the host configuration unread",
    async () => {
      await rm(join(root, WORKER_PATHS.configuration), { force: true });
      expect((await invoke()).started).toEqual([startedEpic()]);
      expect((await posted())[0]?.stdin).toBe(pickupComment(pickup()));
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
    "another tick, holding none of the runs, finds the epic picked up",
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
      expect(summary.started).toEqual([startedEpic()]);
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
          ...startedEpic(),
          warning: "pickup comment failed: gh issue comment: HTTP 403: Resource not accessible",
        },
      ]);
      expect(tick.summary.running_after).toEqual({ host: { epic: 1, issue: 0 } });
      expect(await launched()).toBe(true);
    },
    SLOW,
  );

  test(
    "no comment when the launch fails",
    async () => {
      const failed: RunStart = { kind: "failed", reason: "Paseo could not be reached" };
      const summary = await invoke("ready", { targets: targets({ startRun: { [OWN]: failed } }) });
      expect(summary.started).toEqual([]);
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
 * A standalone issue in GitHub's world: `acme/product`'s unless given, open, labelled `ready` and
 * `ffflow-task` unless given other labels, its body and comments as given.
 */
interface WorldIssue {
  readonly number: number;
  readonly repo?: string;
  readonly state?: string;
  readonly labels?: readonly string[];
  readonly body?: string;
  readonly comments?: readonly string[];
}

async function issues(...list: WorldIssue[]) {
  const world = list.map(({ number, repo, state, labels, body, comments }) => ({
    number,
    repo: repo ?? "acme/product",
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

/** The prompt the dispatcher asks a target to start issue `n` with, off `base`. */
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
      const summary = await invoke();
      expect(summary).toEqual({
        host: HOST,
        cap: { host: { epic: 1, issue: 1 } },
        running: { host: { epic: 1, issue: 0 } },
        unknown: [],
        considered: [
          { repository: "product", epic: 101 },
          { repository: "product", issue: 7 },
        ],
        skipped: [{ repository: "product", epic: 101, reason: "host cap reached" }],
        started: [{ repository: "product", issue: 7, target: OWN, agent_id: "agent-1" }],
        running_after: { host: { epic: 1, issue: 1 } },
      });
      const request: RunRequest = {
        launch: { ...ISSUE_7, attempt: "20261109T070503Z" },
        checkout: files.checkout,
        base: "origin/main",
        branch: "dispatch/issue-7-20261109T070503Z",
        invocation: issueInvocation(7),
        agent: { provider: "codex", model: "configured-model", mode: "default" },
      };
      expect(world.calls).toEqual([
        { target: OWN, method: "runs", budgetMs: READ_BUDGET },
        { target: OWN, method: "prepare", budgetMs: READ_BUDGET, repository: PRODUCT },
        { target: OWN, method: "startRun", budgetMs: LAUNCH_BUDGET, request },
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
        { repository: "product", issue: 7, target: OWN, agent_id: "agent-1" },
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
      const summary = await invoke("no-epics");
      expect(summary.considered).toEqual([]);
      expect(summary.skipped).toEqual([]);
      expect(summary.started).toEqual([]);
      expect(asked()).toEqual([{ target: OWN, method: "runs", budgetMs: READ_BUDGET }]);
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
      const summary = await invoke();
      expect(summary.considered).toEqual([
        { repository: "product", epic: 101 },
        { repository: "product", issue: 7 },
        { repository: "product", issue: 9 },
      ]);
      expect(summary.started).toEqual([
        startedEpic(),
        { repository: "product", issue: 7, target: OWN, agent_id: "agent-2" },
      ]);
      expect(summary.skipped).toEqual([
        { repository: "product", issue: 9, reason: "issue lane full" },
      ]);
      expect(summary.running_after).toEqual({ host: { epic: 1, issue: 1 } });
      // Each of its own kind, so in its own lane, on that kind's branch, with its invocation.
      const run = { checkout: files.checkout, base: "origin/main" };
      const agent = { provider: "codex", model: "configured-model", mode: "default" };
      const issue: RunRequest = {
        ...run,
        launch: { ...ISSUE_7, attempt: "20261109T070503Z" },
        branch: "dispatch/issue-7-20261109T070503Z",
        invocation: issueInvocation(7),
        agent,
      };
      expect(world.calls.filter(({ method }) => method === "startRun")).toEqual([
        { target: OWN, method: "startRun", budgetMs: LAUNCH_BUDGET, request: epicRequest() },
        { target: OWN, method: "startRun", budgetMs: LAUNCH_BUDGET, request: issue },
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
    "a run dispatch launched for it, finished, holds it, and an epic's run of its number does not",
    async () => {
      await issues({ number: 7 });
      await agents(["agent-old", "finished", true, 7, "product", "issue"]);
      const held = await invoke("no-epics");
      expect(held.skipped).toEqual([
        { repository: "product", issue: 7, reason: "existing dispatched agent" },
      ]);
      expect(await launched()).toBe(false);
      await agents(["agent-epic-7", "finished", true, 7]);
      const free = await invoke("no-epics");
      expect(free.started).toEqual([
        { repository: "product", issue: 7, target: OWN, agent_id: "agent-1" },
      ]);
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
      expect(summary.started).toEqual([
        { repository: "product", issue: 8, target: OWN, agent_id: "agent-1" },
      ]);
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
      expect(full.running).toEqual({ host: { epic: 0, issue: 1 } });
      expect(issueEntries(full.skipped)).toEqual([
        { repository: "product", issue: 7, reason: "issue lane full" },
      ]);
      expect(full.started).toEqual([startedEpic()]);
      expect(full.running_after).toEqual({ host: { epic: 1, issue: 1 } });
    },
    SLOW,
  );

  test(
    "an issue's run its target could not start skips it in the issue's words",
    async () => {
      await issues({ number: 7 });
      const failed: RunStart = { kind: "failed", reason: "Paseo could not be reached" };
      const summary = await invoke("no-epics", {
        targets: targets({ startRun: { [OWN]: failed } }),
      });
      expect(summary.skipped).toEqual([
        {
          repository: "product",
          issue: 7,
          reason: "the issue's run could not be started on host: Paseo could not be reached",
        },
      ]);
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
      expect(summary.skipped.map(({ reason }) => reason.split(": ").slice(0, 2))).toEqual([
        ["no target prepared the checkout", "host refused"],
        ["no target prepared the checkout", "host refused"],
      ]);
      expect(summary.skipped.every(({ reason }) => reason.includes("DIRTY"))).toBe(true);
      expect(await launched()).toBe(false);
    },
    SLOW,
  );
});

describe("capacity (dispatch §Capacity)", () => {
  test(
    "reads each target's runs once, through the port, for every lane and the duplicate check",
    async () => {
      // The port translates its runs into fffactory's states: no backend status reaches the
      // dispatcher, and nothing is asked per lane or per work.
      await agents(["agent-busy", "working", true]);
      await issues({ number: 7 }, { number: 9 });
      const summary = await invoke();
      expect(asked().filter(({ method }) => method === "runs")).toEqual([
        { target: OWN, method: "runs", budgetMs: READ_BUDGET },
      ]);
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
      expect(summary.running).toEqual({ host: { epic: running, issue: 0 } });
      expect({
        started: summary.started.map(({ agent_id }) => agent_id),
        skipped: summary.skipped.map(({ reason }) => reason),
      }).toEqual({ started, skipped });
    },
    SLOW,
  );

  test(
    "counts by the configuration's slots: with epic 2, two ready epics launch in one tick and a third is skipped",
    async () => {
      await writeForeman({
        targets: [{ key: OWN, lanes: { epic: 2, issue: 1 }, repositories: ["product"] }],
      });
      const summary = await invoke("three-epics");
      expect(summary).toEqual({
        host: HOST,
        cap: { host: { epic: 2, issue: 1 } },
        running: { host: { epic: 0, issue: 0 } },
        unknown: [],
        considered: [
          { repository: "product", epic: 101 },
          { repository: "product", epic: 103 },
          { repository: "product", epic: 105 },
        ],
        skipped: [{ repository: "product", epic: 105, reason: "host cap reached" }],
        started: [
          startedEpic(),
          { repository: "product", epic: 103, target: OWN, agent_id: "agent-2" },
        ],
        running_after: { host: { epic: 2, issue: 0 } },
      });
      // The next tick finds both slots taken.
      await rm(files.comments);
      const next = await invoke("three-epics");
      expect(next.running).toEqual({ host: { epic: 2, issue: 0 } });
      expect(next.started).toEqual([]);
      expect(next.skipped.map(({ reason }) => reason)).toEqual(Array(3).fill("host cap reached"));
    },
    SLOW,
  );

  test(
    "leaves the projection's lanes unread: the configuration's slots alone count",
    async () => {
      await writeProjection(true, { epic: 0, issue: 0 });
      expect((await invoke()).started).toEqual([startedEpic()]);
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
      await writeForeman({ targets: [{ key: OWN, lanes, repositories: ["product"] }] });
      await issues({ number: 7 });
      const summary = await invoke(mode);
      expect(summary.cap).toEqual({ host: lanes });
      expect(summary.skipped).toContainEqual({ ...work, reason });
      expect(summary.started).not.toContainEqual(expect.objectContaining(work));
      expect(summary.running_after.host?.[lane]).toBe(0);
    },
    SLOW,
  );

  test(
    "a busy run launched before lanes fills no lane",
    async () => {
      await agents(["agent-old", "working", true, 102, "product", null]);
      const summary = await invoke();
      expect(summary.running).toEqual({ host: { epic: 0, issue: 0 } });
      expect(summary.started).toEqual([startedEpic()]);
      expect(summary.running_after).toEqual({ host: { epic: 1, issue: 0 } });
    },
    SLOW,
  );

  test(
    "a busy run in the issue lane leaves the epic lane free",
    async () => {
      await agents(["agent-issue", "needs_input", true, 7, "product", "issue"]);
      const summary = await invoke();
      expect(summary.cap).toEqual({ host: { epic: 1, issue: 1 } });
      expect(summary.running).toEqual({ host: { epic: 0, issue: 1 } });
      expect(summary.started).toEqual([startedEpic()]);
      expect(summary.running_after).toEqual({ host: { epic: 1, issue: 1 } });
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
      const summary = await invoke("ready", { targets: targets({ runs: { [OWN]: runs } }) });
      expect(summary.running).toEqual({ host: { epic: 1, issue: 0 } });
      expect(summary.skipped[0]?.reason).toBe("host cap reached");
    },
    SLOW,
  );

  test.each([
    "Paseo could not be reached",
    "Paseo's agent list was invalid",
    "Paseo reported an agent status fffactory does not know",
    "reading the target timed out",
  ])(
    "a target whose runs cannot be read (%s) never frees a slot: its work is skipped, the target reported unknown",
    async (reason) => {
      const unreadable: WorkerRuns = { kind: "unknown", reason };
      const summary = await invoke("ready", { targets: targets({ runs: { [OWN]: unreadable } }) });
      expect(summary).toEqual({
        host: HOST,
        cap: {},
        running: {},
        unknown: [{ key: OWN, reason }],
        considered: [{ repository: "product", epic: 101 }],
        skipped: [
          {
            repository: "product",
            epic: 101,
            reason: "a target placing the repository could not be read: host",
          },
        ],
        started: [],
        running_after: {},
      });
      expect(asked()).toEqual([{ target: OWN, method: "runs", budgetMs: READ_BUDGET }]);
      expect(await syncModes()).toEqual([]);
      expect(await launched()).toBe(false);
    },
    SLOW,
  );
});

describe("the lock (dispatch trigger §The trigger's contract)", () => {
  test(
    "a tick overlapping a running one fails before anything runs",
    async () => {
      // The running tick holds the dispatch lock in factory's own state directory for its whole
      // run: an overlapping tick reads no target or epic, runs no sync and launches nothing. Once
      // the lock is free, the next tick runs.
      expect(DISPATCH_LOCK).toBe("/home/factory/.local/state/fffactory/dispatch.lock");
      const path = join(root, DISPATCH_LOCK);
      await mkdir(dirname(path), { recursive: true });
      const held = await flockExclusive(path);
      if (held === undefined) throw new Error("the lock was not taken");
      try {
        expect(await dispatcher()).toEqual({
          kind: "failed",
          reason: "another dispatch tick holds its lock",
        });
      } finally {
        held.release();
      }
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
      try {
        expect(await dispatcher()).toEqual({
          kind: "failed",
          reason: "another dispatch tick holds its lock",
        });
      } finally {
        held.release();
      }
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
    "an existing remote epic branch is not ready, read from the remote with no checkout",
    async () => {
      git(["update-ref", "refs/heads/epic/101", "HEAD"], files.checkout);
      git(["push", "--quiet", "origin", "epic/101"], files.checkout);
      // The foreman's host places nothing: the remote is asked by its URL alone.
      await writeManifest("main", ["test-other"]);
      await writeForeman({
        targets: [{ key: OWN }, { key: OTHER, repositories: ["product"] }],
      });
      const summary = await invoke();
      expect(summary.skipped[0]?.reason).toBe("remote branch epic/101 already exists");
      expect(asked().map(({ method }) => method)).toEqual(["runs", "runs"]);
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

describe("the checkout, prepared by its target (dispatch §The dispatcher)", () => {
  test(
    "a dirty checkout is skipped",
    async () => {
      await writeFile(join(files.checkout, "dirty.txt"), "local change");
      const summary = await invoke();
      expect(summary.started).toEqual([]);
      expect(summary.skipped[0]?.reason).toContain("DIRTY");
    },
    SLOW,
  );

  test(
    "a wrong remote is skipped",
    async () => {
      git(["remote", "set-url", "origin", "https://github.com/acme/other.git"], files.checkout);
      const summary = await invoke();
      expect(summary.started).toEqual([]);
      expect(summary.skipped[0]?.reason).toContain("origin is https://github.com/acme/other.git");
    },
    SLOW,
  );

  test(
    "a diverged checkout is skipped",
    async () => {
      await pushedElsewhere();
      await committedLocally();
      const summary = await invoke();
      expect(summary.started).toEqual([]);
      expect(summary.skipped[0]?.reason).toContain("DIVERGED");
      expect(await syncModes()).toEqual(["--plan"]);
    },
    SLOW,
  );

  test(
    "a preparation that fails on its target, its document lost, is unknown and skips the work",
    async () => {
      // The target's own manifest gone: its `host dispatch prepare` fails, writing no document.
      // The foreman's tick itself reads no manifest.
      await rm(join(root, REPOSITORY_MANIFEST_PATH));
      const summary = await invoke();
      expect(summary.skipped).toEqual([
        {
          repository: "product",
          epic: 101,
          reason: `no target prepared the checkout: host unknown: ${NO_DOCUMENT}`,
        },
      ]);
      expect(await launched()).toBe(false);
    },
    SLOW,
  );

  test(
    "a repository that fails the FFFlow adoption check, run on the foreman's host, is skipped, its epics never read",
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
      expect(asked().map(({ method }) => method)).toEqual(["runs"]);
    },
    SLOW,
  );

  test(
    "a repository no target places is passed over, nothing of it read",
    async () => {
      await writeForeman({ repositories: [PRODUCT], targets: [{ key: OWN }] });
      const summary = await invoke();
      expect(summary.considered).toEqual([]);
      expect(summary.skipped).toEqual([]);
      expect(await lines(files.gh)).toEqual([]);
    },
    SLOW,
  );
});

/**
 * `host dispatch prepare ALIAS` as `factory`, from wherever its caller runs it (`root`, not the
 * dispatch directory), with targets it never asks.
 */
function prepare(alias = "product", options: { isRoot?: boolean } = {}) {
  const caller: DispatchCaller = { environment, cwd: () => root };
  world = targets();
  return workerDispatcher(worker(options.isRoot), caller, world.seams).prepareDispatch(alias);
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

describe("preparing a checkout on request (host protocol §dispatch prepare)", () => {
  test(
    "plans then applies the placed checkouts and answers the checkout prepared at origin/BRANCH",
    async () => {
      const other = await pushedElsewhere();
      expect(await prepare("product")).toEqual({
        kind: "prepared",
        repository: "product",
        checkout: files.checkout,
        base: "origin/main",
      });
      expect(await syncModes()).toEqual(["--plan", "--apply"]);
      expect(git(["rev-parse", "HEAD"], files.checkout)).toBe(git(["rev-parse", "HEAD"], other));
      // It asks neither GitHub nor any target anything.
      expect(await lines(files.gh)).toEqual([]);
      expect(world.calls).toEqual([]);
    },
    SLOW,
  );

  test(
    "needs no dispatch projection, host or foreman configuration or dispatch directory, and takes no lock",
    async () => {
      // The foreman's tick holds the dispatch lock on its own host while it prepares there.
      await rm(join(root, DISPATCH_PROJECTION_PATH));
      await rm(join(root, WORKER_PATHS.configuration), { force: true });
      await rm(join(root, FOREMAN_CONFIGURATION));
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
    "is what the tick's target answers: the same checkout refused for the same reason",
    async () => {
      await pushedElsewhere();
      await committedLocally();
      const preparation = await prepare();
      if (preparation.kind !== "refused") throw new Error("the checkout was prepared");
      const summary = await invoke();
      expect(summary.started).toEqual([]);
      expect(summary.skipped).toEqual([
        {
          repository: "product",
          epic: 101,
          reason: `no target prepared the checkout: host refused: ${preparation.reason}`,
        },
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
    expect(await prepare("product", { isRoot: true })).toEqual({
      kind: "failed",
      reason: "run as root",
    });
    expect(world.calls).toEqual([]);
    expect(await syncModes()).toEqual([]);
  });
});

describe("adoption only (dispatch §The `WorkflowQueue` connector)", () => {
  test(
    "never launches work, nor asks any target",
    async () => {
      const tick = await dispatcher({ adoptionOnly: true });
      expect(tick).toEqual({
        kind: "adoption",
        report: { adoption: "passed", failed_repositories: [] },
      });
      expect(await launched()).toBe(false);
      expect(await lines(files.gh)).toEqual([]);
      expect(world.calls).toEqual([]);
    },
    SLOW,
  );

  test(
    "names the foreman's repositories that fail it",
    async () => {
      await writeForeman({
        repositories: [{ ...PRODUCT, branch: "missing" }, TOOLS],
        targets: [{ key: OWN, repositories: ["product", "tools"] }],
      });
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
      "no foreman configuration",
      () => rm(join(root, FOREMAN_CONFIGURATION)),
      "/etc/fffactory/foreman.json is missing",
    ],
    [
      "a foreman configuration that is not JSON",
      () => writeFile(join(root, FOREMAN_CONFIGURATION), "{"),
      undefined,
    ],
    [
      "a foreman configuration placed on another host",
      () =>
        writeForeman({
          hostKey: OTHER,
          targets: [{ key: OWN, repositories: ["product"] }, { key: OTHER }],
        }),
      "the foreman's configuration is for another host",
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
      if (tick.kind === "failed")
        expect(tick.reason).toStartWith(reason ?? "/etc/fffactory/foreman.json is invalid: ");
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

  test("as root, before anything is read", async () => {
    const caller = { environment, cwd: () => files.cwd };
    world = targets();
    expect(await workerDispatcher(worker(true), caller, world.seams).runDispatch(false)).toEqual({
      kind: "failed",
      reason: "run as root",
    });
    await nothingRan();
  });
});

describe("the foreman's tick (foreman §The tick, host protocol §foreman tick)", () => {
  /** The time the worker's clock gives, as the record writes it. */
  const NOW = "2026-11-09T07:05:03.000Z";

  /** One `host foreman tick`, as its service runs it: from factory's home, or as given. */
  async function foremanTick(options: Options = {}): Promise<ForemanTickRun> {
    const caller: DispatchCaller = {
      environment: { ...environment, MOCK_READINESS: options.mode ?? "ready" },
      cwd: () => options.cwd ?? files.cwd,
    };
    world = options.targets ?? targets();
    return workerDispatcher(worker(), caller, world.seams).runForemanTick();
  }

  /** `last-tick.json` as the tick left it, read by its own reader. */
  async function recorded(): Promise<LastTick> {
    const read = parseLastTick(await readFile(join(root, LAST_TICK), "utf8"));
    if (!read.ok) throw new Error(`the last tick could not be read: ${JSON.stringify(read)}`);
    return read.document;
  }

  const skipped = (reason: string): LastTick => ({
    started: NOW,
    finished: NOW,
    outcome: "skipped",
    reason,
  });

  test(
    "runs the tick across targets from any directory, launching with foreman.json's settings, and records it",
    async () => {
      // The projection's schedule says otherwise: the tick reads the foreman's configuration.
      await writeForeman({
        dispatch: {
          enabled: true,
          interval: "15min",
          provider: "claude",
          model: "foreman-model",
          mode: "bypassPermissions",
        },
      });
      for (const cwd of [root, join(root, "gone")]) {
        await rm(files.run, { force: true });
        await rm(files.comments, { force: true });
        await agents();
        const run = await foremanTick({ cwd });
        expect(run.unrecorded).toBeUndefined();
        expect(run.tick.outcome).toBe("dispatched");
        if (run.tick.outcome !== "dispatched") throw new Error("expected a dispatched tick");
        expect(run.tick.summary.started).toEqual([startedEpic()]);
        expect((await launchRequest()).agent).toEqual({
          provider: "claude",
          model: "foreman-model",
          mode: "bypassPermissions",
        });
        expect(await recorded()).toEqual({
          started: NOW,
          finished: NOW,
          outcome: "dispatched",
          summary: run.tick.summary,
        });
      }
    },
    SLOW,
  );

  test(
    "writes its record whole, readable by all, replacing the last one, nothing else left beside it",
    async () => {
      await writeProjection(false);
      await foremanTick();
      expect((await recorded()).outcome).toBe("skipped");
      await writeProjection();
      await foremanTick();
      expect((await recorded()).outcome).toBe("dispatched");
      const directory = join(root, dirname(LAST_TICK));
      expect(await readdir(directory)).toEqual(["last-tick.json"]);
      expect((await stat(join(root, LAST_TICK))).mode & 0o777).toBe(0o644);
    },
    SLOW,
  );

  test(
    "with the dispatch lock held, skips the tick with its reason before anything runs",
    async () => {
      const path = join(root, DISPATCH_LOCK);
      await mkdir(dirname(path), { recursive: true });
      const held = await flockExclusive(path);
      if (held === undefined) throw new Error("the lock was not taken");
      try {
        const run = await foremanTick();
        expect(run).toEqual({ tick: skipped("another dispatch tick holds its lock") });
      } finally {
        held.release();
      }
      await nothingRan();
      expect(await recorded()).toEqual(skipped("another dispatch tick holds its lock"));
      expect((await foremanTick()).tick.outcome).toBe("dispatched");
    },
    SLOW,
  );

  test(
    "with the Python dispatcher's lock held, skips the tick, holding neither",
    async () => {
      const path = join(root, RETIRED_DISPATCH_LOCK);
      await mkdir(dirname(path), { recursive: true });
      const held = await flockExclusive(path);
      if (held === undefined) throw new Error("the lock was not taken");
      try {
        expect((await foremanTick()).tick).toEqual(skipped("another dispatch tick holds its lock"));
      } finally {
        held.release();
      }
      await nothingRan();
      const free = await flockExclusive(join(root, DISPATCH_LOCK));
      expect(free).toBeDefined();
      free?.release();
    },
    SLOW,
  );

  test.each([
    ["a pending projection", () => writeProjection(false), "dispatch is not active for this host"],
    [
      "no projection",
      () => rm(join(root, DISPATCH_PROJECTION_PATH)),
      "dispatch is not active for this host",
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
    [
      "no foreman configuration",
      () => rm(join(root, FOREMAN_CONFIGURATION)),
      "/etc/fffactory/foreman.json is missing",
    ],
    [
      "a foreman configuration placed on another host",
      () =>
        writeForeman({
          hostKey: OTHER,
          targets: [{ key: OWN, repositories: ["product"] }, { key: OTHER }],
        }),
      "the foreman's configuration is for another host",
    ],
  ])(
    "without the active projection on the foreman's host, launches nothing and records why: %s",
    async (_name, arrange, reason) => {
      await arrange();
      expect(await foremanTick()).toEqual({ tick: skipped(reason) });
      await nothingRan();
      expect(await recorded()).toEqual(skipped(reason));
    },
    SLOW,
  );

  test.each([
    [
      "an invalid projection",
      () => writeFile(join(root, DISPATCH_PROJECTION_PATH), "{"),
      "invalid dispatch projection",
    ],
    [
      "a projection that cannot be read",
      async () => {
        await rm(join(root, DISPATCH_PROJECTION_PATH));
        await mkdir(join(root, DISPATCH_PROJECTION_PATH));
      },
      "/var/lib/fffactory/dispatch.json could not be read (EISDIR)",
    ],
    [
      "an invalid foreman configuration",
      () => writeFile(join(root, FOREMAN_CONFIGURATION), "{"),
      "/etc/fffactory/foreman.json is invalid: ",
    ],
    [
      "a foreman configuration that cannot be read",
      async () => {
        await rm(join(root, FOREMAN_CONFIGURATION));
        await mkdir(join(root, FOREMAN_CONFIGURATION));
      },
      "/etc/fffactory/foreman.json could not be read (EISDIR)",
    ],
  ])(
    "a gate's document there but unreadable or invalid fails the tick, launching nothing, recorded: %s",
    async (_name, arrange, reason) => {
      await arrange();
      const run = await foremanTick();
      expect(run.unrecorded).toBeUndefined();
      expect(run.tick.outcome).toBe("failed");
      expect(run.tick.outcome === "failed" && run.tick.reason).toStartWith(reason);
      await nothingRan();
      expect(await recorded()).toEqual(run.tick);
    },
    SLOW,
  );

  test(
    "launch settings missing from foreman.json fail the tick before anything runs, recorded",
    async () => {
      await writeForeman({ dispatch: { enabled: true, interval: "15min", provider: "claude" } });
      const failed: LastTick = {
        started: NOW,
        finished: NOW,
        outcome: "failed",
        reason: "the foreman's dispatch settings lack model and mode",
      };
      expect(await foremanTick()).toEqual({ tick: failed });
      await nothingRan();
      expect(await recorded()).toEqual(failed);
    },
    SLOW,
  );

  test(
    "a tick that fails is recorded with its reason",
    async () => {
      const run = await foremanTick({ mode: "invalid" });
      expect(run.tick.outcome).toBe("failed");
      expect(run.tick.outcome === "failed" && run.tick.reason).toStartWith(
        "invalid JSON from gh: ",
      );
      expect(await recorded()).toEqual(run.tick);
      expect(await launched()).toBe(false);
    },
    SLOW,
  );

  test(
    "a record it cannot write is said apart from the tick, which still ran",
    async () => {
      await mkdir(join(root, dirname(dirname(LAST_TICK))), { recursive: true });
      await writeFile(join(root, dirname(LAST_TICK)), "not a directory");
      const run = await foremanTick();
      expect(run.tick.outcome).toBe("dispatched");
      expect(run.unrecorded).toBe("last-tick.json could not be written (EEXIST)");
    },
    SLOW,
  );

  test("as root, fails before anything is read, recording nothing", async () => {
    const caller = { environment, cwd: () => files.cwd };
    world = targets();
    const run = await workerDispatcher(worker(true), caller, world.seams).runForemanTick();
    expect(run).toEqual({
      tick: { started: NOW, finished: NOW, outcome: "failed", reason: "run as root" },
      unrecorded: "a tick run as root is not recorded",
    });
    await nothingRan();
    expect(await readFile(join(root, LAST_TICK)).catch(() => undefined)).toBeUndefined();
  });

  test(
    "leaves `host dispatch run` as it was: the declared directory, the projection's settings",
    async () => {
      expect(await dispatcher({ cwd: root })).toEqual({
        kind: "failed",
        reason: "run from the declared dispatch directory: /home/factory",
      });
      expect((await invoke()).started).toEqual([startedEpic()]);
      expect((await launchRequest()).agent).toEqual({
        provider: "codex",
        model: "configured-model",
        mode: "default",
      });
      // `host dispatch run` records no last tick.
      expect(await readFile(join(root, LAST_TICK)).catch(() => undefined)).toBeUndefined();
    },
    SLOW,
  );
});
