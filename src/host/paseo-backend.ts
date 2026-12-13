/**
 * The Paseo execution backend (`docs/specs/execution-backend.md` §The `ExecutionBackend`
 * contract): the only worker code that names Paseo's CLI, its auth wrapper, its setup program,
 * its unit, its password's bcrypt cost, the labels that carry a run's launch identity, the
 * environment a launch must not inherit, and its layout: where it keeps its worktrees and its
 * configuration. It runs the Paseo CLI only as `factory`, authenticated by the active release's
 * `paseo-auth.sh`: from root through `runuser` in `factory`'s clean environment, otherwise the
 * wrapper itself in the environment of the process it acts for, or that clean one. Every command
 * it runs is within the one budget it was made with. No Paseo output reaches its results: a
 * failure is said in fffactory's words.
 */
import { join } from "node:path";
import { hashSync } from "bcryptjs";
import { AGENT_ID, type AgentState, type ControlPlaneAction } from "../domain/control-plane";
import { WORKER_PATHS } from "../domain/host-protocol";
import {
  type CheckoutRegistration,
  repositoryRegistration,
} from "../domain/repository-registration";
import {
  type Lane,
  type LaunchedWork,
  type LaunchIdentity,
  laneOf,
  type Run,
  type RunRequest,
  type RunStart,
  type WorkerRuns,
  type WorkKind,
} from "../domain/run";
import { RUNTIME_PATH } from "../domain/readiness";
import type { SecretMaterial } from "../domain/secrets";
import type { ProcessOutcome } from "../infrastructure/local-tool-probe";
import type { ApplySystem } from "./apply";
import type { BackendLayout, ExecutionBackend } from "./execution-backend";
import { ended } from "./failures";
import type { LegacySchedule } from "./systemd-trigger";

/** Paseo's own cost: `DAEMON_PASSWORD_BCRYPT_COST` in `@getpaseo/server`'s auth.js. */
const PASEO_BCRYPT_COST = 12;
/** Root's environment for the commands it runs. */
const ENV = {
  PATH: "/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
  HOME: "/root",
  LANG: "C.UTF-8",
};
/** The Paseo CLI's entire environment as `factory`. */
const FACTORY_ENV = {
  HOME: "/home/factory",
  PATH: RUNTIME_PATH,
};

type Environment = Readonly<Record<string, string>>;
/** Runs the Paseo CLI with `args`, as `factory` and authenticated. */
type PaseoCommand = (args: readonly string[]) => Promise<ProcessOutcome>;
/** Runs `argv` as the caller, with root's environment and `stdin` when given. */
type Command = (argv: readonly string[], stdin?: string) => Promise<ProcessOutcome>;

interface Within {
  readonly env: Environment;
  readonly stdin?: string;
  readonly cwd?: string;
}

/** A command run, every run of it within one budget from now. */
function budgeted(
  system: ApplySystem,
  budgetMs: number,
): (argv: readonly string[], options: Within) => Promise<ProcessOutcome> {
  const deadline = system.now().getTime() + budgetMs;
  return async (argv, { env, stdin, cwd }) => {
    const left = deadline - system.now().getTime();
    if (left <= 0) return { kind: "timed_out" };
    return system.run(argv, left, {
      env,
      ...(stdin === undefined ? {} : { stdin: new TextEncoder().encode(stdin) }),
      ...(cwd === undefined ? {} : { cwd }),
    });
  };
}

/** The active release's Paseo auth wrapper, the only way fffactory runs the Paseo CLI. */
function authWrapper(system: ApplySystem): string {
  return join(system.root, WORKER_PATHS.activeRelease, "steps/control-plane/paseo-auth.sh");
}

/**
 * The Paseo CLI as `factory`: from root, dropped to it with `runuser` into its clean
 * environment; run as anyone else (as `factory`: `host agents`, the dispatcher), the wrapper
 * itself, since Paseo's state is `factory`'s, in the environment of the process it acts for
 * (`caller`, the dispatcher's), or else that clean one.
 */
function paseoCli(
  system: ApplySystem,
  caller: Environment | undefined,
): { argv: readonly string[]; env: Environment } {
  if (!system.isRoot()) return { argv: [authWrapper(system)], env: caller ?? FACTORY_ENV };
  const clean = Object.entries(FACTORY_ENV).map(([name, value]) => `${name}=${value}`);
  return {
    argv: [
      "/usr/sbin/runuser",
      "-u",
      "factory",
      "--",
      "/usr/bin/env",
      "-i",
      ...clean,
      authWrapper(system),
    ],
    env: ENV,
  };
}

function failure(outcome: ProcessOutcome, what: string): ControlPlaneAction {
  if (outcome.kind === "exited")
    return outcome.exitCode === 0
      ? { kind: "done" }
      : { kind: "failed", reason: `${what} exited ${outcome.exitCode}` };
  return { kind: "failed", reason: `${what} ${outcome.kind}` };
}

/** Paseo's home, `factory`'s `~/.paseo`. */
const PASEO_HOME = `${FACTORY_ENV.HOME}/.paseo`;

/**
 * Paseo's layout (`docs/specs/execution-backend.md` §Layout): its worktrees, searched three
 * levels down (`SDLC.md` §Worktree ownership), and its configuration, which holds the daemon
 * password's hash.
 */
const PASEO_LAYOUT: BackendLayout = {
  workspaceRoots: [{ path: `${PASEO_HOME}/worktrees`, depth: 3 }],
  privateFiles: [`${PASEO_HOME}/config.json`],
};

// TODO(re-evaluate when no worker runs a release from before #142): stop taking RETIRED_DISPATCH_LOCK
/**
 * The lock the Python dispatcher of releases before #142 holds for its tick, in Paseo's home. A
 * tick still running under it when an upgrade's dispatch reconcile removes the skill must exclude
 * the next one, so the dispatcher takes it too while its directory is there.
 */
export const RETIRED_DISPATCH_LOCK = `${PASEO_HOME}/factory-dispatch.lock`;

/**
 * fffactory's state for each Paseo status but `running`, which is `working` or `needs_input`
 * by its pending permissions. Any status not here is unreadable.
 */
const STATE_OF: Readonly<Record<string, AgentState | "running">> = {
  initializing: "working",
  running: "running",
  idle: "finished",
  error: "failed",
  closed: "stopped",
};

/** Whether an agent Paseo reports `status` is `working` or `needs_input` by its pending permissions. */
export const pendingDecides = (status: string): boolean =>
  Object.hasOwn(STATE_OF, status) && STATE_OF[status] === "running";

/**
 * fffactory's state for an agent Paseo reports `status`, `pending` permissions waiting on it:
 * the one translation of Paseo's statuses, which this adapter and the remote one
 * (`paseo-remote.ts`) share; none for a status fffactory does not know. Pending permissions
 * decide only a running agent's state.
 */
export function paseoAgentState(status: string, pending: number): AgentState | undefined {
  if (!Object.hasOwn(STATE_OF, status)) return undefined;
  const state = STATE_OF[status] as AgentState | "running";
  if (state !== "running") return state;
  return pending > 0 ? "needs_input" : "working";
}
/** Every agent, background workspaces' too; `--label` keeps the ones dispatch launched. */
const LIST = ["ls", "--global", "--background"] as const;
/**
 * The labels' names, the one source for both adapters: this one launches and lists runs with them,
 * and the remote adapter (`paseo-remote.ts`) launches with them (`launchLabels`) and reads them
 * from an agent's labels. `factory-dispatch` is `true` on every run dispatch launched.
 */
export const LAUNCH_LABEL = {
  dispatched: "factory-dispatch",
  repository: "factory-repository",
  lane: "factory-lane",
  dispatchedAt: "factory-dispatched-at",
} as const;
export const WORK_ITEM_LABEL: Readonly<Record<WorkKind, string>> = {
  epic: "factory-epic",
  issue: "factory-issue",
};
/** `--label` for `name` with `value`. */
const label = (name: string, value: string | number) => ["--label", `${name}=${value}`] as const;
/**
 * A launch identity as Paseo's labels: every run dispatch launches carries them, and `ls
 * --label` keeps only the agents carrying every label given. Runs are asked for by label, never
 * read from a row's labels, which Paseo's list printed only from 0.20. A work's labels leave out
 * its lane, which runs launched before lanes lack, so they still count as launched for it. Its
 * number is labelled by its kind, so an issue's run is never an epic's.
 */
const DISPATCHED = label(LAUNCH_LABEL.dispatched, "true");
const workLabelRecord = (work: LaunchedWork): Readonly<Record<string, string>> => ({
  [LAUNCH_LABEL.dispatched]: "true",
  [LAUNCH_LABEL.repository]: work.repository,
  [WORK_ITEM_LABEL[work.kind]]: String(work.workItem),
});
const workLabels = (work: LaunchedWork) =>
  Object.entries(workLabelRecord(work)).flatMap(([name, value]) => label(name, value));
const laneLabels = (lane: Lane) => [...DISPATCHED, ...label(LAUNCH_LABEL.lane, lane)];
/**
 * A launch's labels, the one definition both adapters launch with: its work's, its lane's and its
 * attempt's, in the order `paseo run` is given them.
 */
export function launchLabels(launch: LaunchIdentity): Readonly<Record<string, string>> {
  return {
    ...workLabelRecord(launch),
    [LAUNCH_LABEL.lane]: laneOf(launch),
    [LAUNCH_LABEL.dispatchedAt]: launch.attempt,
  };
}
/** The scheduled agent's own identity, which would make a launch its child, in its workspace. */
const AGENT_IDENTITY = new Set(["PASEO_AGENT_ID", "PASEO_WORKSPACE_ID"]);

/** Why runs are unknown when Paseo reports a status `paseoAgentState` does not translate. */
export const UNKNOWN_STATUS = "Paseo reported an agent status fffactory does not know";

type Unread = Extract<WorkerRuns, { kind: "unknown" }>;
const unread = (reason: string): Unread => ({ kind: "unknown", reason });

interface Row {
  readonly id: string;
  readonly status: string;
}

function json(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function fields(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;
}

function row(value: unknown): Row | undefined {
  const { id, status } = fields(value) ?? {};
  return typeof id === "string" && AGENT_ID.test(id) && typeof status === "string"
    ? { id, status }
    : undefined;
}

/** A Paseo agent list's rows, or why it could not be read. */
function listed(outcome: ProcessOutcome): readonly Row[] | Unread {
  if (outcome.kind !== "exited" || outcome.exitCode !== 0)
    return unread("Paseo activity could not be read");
  const parsed = json(outcome.stdout);
  if (!Array.isArray(parsed)) return unread("Paseo activity was invalid");
  const rows = parsed.map(row);
  return rows.includes(undefined) ? unread("Paseo activity was invalid") : (rows as Row[]);
}

/** A listed agent's state; a running one's from its pending permissions (`agent inspect`). */
async function stateOf(paseo: PaseoCommand, agent: Row): Promise<AgentState | Unread> {
  if (!pendingDecides(agent.status)) return paseoAgentState(agent.status, 0) as AgentState;
  const outcome = await paseo(["agent", "inspect", agent.id, "--json"]);
  if (outcome.kind !== "exited" || outcome.exitCode !== 0)
    return unread("a Paseo agent could not be inspected");
  const inspection = fields(json(outcome.stdout));
  const pending = inspection?.Id === agent.id ? inspection.PendingPermissions : undefined;
  if (!Array.isArray(pending)) return unread("a Paseo agent's inspection was invalid");
  return paseoAgentState(agent.status, pending.length) as AgentState;
}

/** The listed agents as runs, each marked by `mark`; inspected only once every status is known. */
async function translated(
  paseo: PaseoCommand,
  rows: readonly Row[],
  mark: (row: Row) => Pick<Run, "dispatched" | "work" | "lane">,
): Promise<WorkerRuns> {
  if (rows.some((agent) => paseoAgentState(agent.status, 0) === undefined))
    return unread(UNKNOWN_STATUS);
  const runs: Run[] = [];
  for (const agent of rows) {
    const state = await stateOf(paseo, agent);
    if (typeof state !== "string") return state;
    runs.push({ id: agent.id, state, ...mark(agent) });
  }
  return { kind: "listed", runs };
}

/**
 * The worker's runs in fffactory's states (`docs/specs/control-plane.md` §Agent states). The
 * only code that knows Paseo's statuses: it lists every agent, marks the ones dispatch
 * labelled, and inspects only the running ones for a pending permission; given a work or a lane,
 * it lists only the agents labelled for it. Anything it cannot read makes the whole answer
 * unknown, never a guess.
 */
async function paseoRuns(paseo: PaseoCommand, asked?: LaunchedWork | Lane): Promise<WorkerRuns> {
  if (typeof asked === "string") {
    const labelled = listed(await paseo([...LIST, ...laneLabels(asked), "--json"]));
    if ("kind" in labelled) return labelled;
    return translated(paseo, labelled, () => ({ dispatched: true, lane: asked }));
  }
  if (asked !== undefined) {
    const launched = listed(await paseo([...LIST, ...workLabels(asked), "--json"]));
    if ("kind" in launched) return launched;
    const { kind, repository, workItem } = asked;
    return translated(paseo, launched, () => ({
      dispatched: true,
      work: { kind, repository, workItem },
    }));
  }
  const all = listed(await paseo([...LIST, "--json"]));
  if ("kind" in all) return all;
  const dispatched = listed(await paseo([...LIST, ...DISPATCHED, "--json"]));
  if ("kind" in dispatched) return dispatched;
  const launched = new Set(dispatched.map((agent) => agent.id));
  return translated(paseo, all, (agent) => ({ dispatched: launched.has(agent.id) }));
}

/**
 * `paseo run`'s arguments for `request`: top-level, without waiting (never `--background`, its
 * deprecated alias), in a new branch-off worktree workspace made from the checkout, labelled
 * with its launch identity and its lane, the prompt last.
 */
function launchArguments(request: RunRequest): readonly string[] {
  const { launch, agent } = request;
  return [
    ...["run", "--no-wait", "--json", "--provider", `${agent.provider}/${agent.model}`],
    ...["--mode", agent.mode, "--new-workspace", "worktree", "--worktree-mode", "branch-off"],
    ...["--new-branch", request.branch, "--base", request.base, "--cwd", request.checkout],
    ...Object.entries(launchLabels(launch)).flatMap(([name, value]) => label(name, value)),
    request.invocation,
  ];
}

/** The launch's environment: `env` without the scheduled agent's identity. */
const withoutAgentIdentity = (env: Environment): Environment =>
  Object.fromEntries(Object.entries(env).filter(([name]) => !AGENT_IDENTITY.has(name)));

/** A launch's handle, from the `agentId` it printed; or why not. */
function started(outcome: ProcessOutcome): RunStart {
  const failed = ended("starting a Paseo run", outcome);
  if (failed !== undefined || outcome.kind !== "exited")
    return { kind: "failed", reason: failed ?? "starting a Paseo run failed" };
  const id = fields(json(outcome.stdout))?.agentId;
  return typeof id === "string" && AGENT_ID.test(id)
    ? { kind: "started", handle: { id } }
    : { kind: "failed", reason: "Paseo's answer to the run was invalid" };
}

/** The paths of the projects `project ls --json` printed, or why they could not be read. */
function projectPaths(outcome: ProcessOutcome): ReadonlySet<string> | string {
  const invalid = "Paseo's project list was invalid";
  const failed = ended("listing Paseo's projects", outcome);
  if (failed !== undefined || outcome.kind !== "exited") return failed ?? invalid;
  const rows = json(outcome.stdout);
  if (!Array.isArray(rows)) return invalid;
  const paths = rows.map((value: unknown) => fields(value)?.path);
  return paths.every((path) => typeof path === "string") ? new Set(paths as string[]) : invalid;
}

async function registered(paseo: PaseoCommand, path: string): Promise<CheckoutRegistration> {
  const failed = ended(
    "registering it as a Paseo project",
    await paseo(["project", "create", path, "--json"]),
  );
  return failed === undefined
    ? { path, state: "registered" }
    : { path, state: "failed", reason: failed };
}

/**
 * The setup program's standard input: the password's reference, then the bcrypt hash of the
 * password as Paseo's `daemon set-password` makes it (bcryptjs's `hashSync`, its cost), each line
 * empty without a reference; or why the password cannot be used. It is hashed as `paseo-auth.sh`
 * sends it, its final line endings dropped (`$(...)`), so fffactory's own CLI calls keep
 * authenticating. The password reaches only the hash function.
 */
function setupInput(
  reference: string | undefined,
  password: SecretMaterial | undefined,
): { ok: true; input: string } | { ok: false; reason: string } {
  if (reference === undefined) return { ok: true, input: "\n\n" };
  if (password === undefined) return { ok: false, reason: "Paseo password: it was not read" };
  const value = password.reveal().replace(/\n+$/, "");
  if (value.trim() === "") return { ok: false, reason: "Paseo password: its secret is empty" };
  return { ok: true, input: `${reference}\n${hashSync(value, PASEO_BCRYPT_COST)}\n` };
}

/**
 * The Paseo backend on `system`, every command it runs within `budgetMs` from now; as `factory`,
 * in `caller`'s environment when given.
 */
export function paseoBackend(
  system: ApplySystem,
  budgetMs: number,
  caller?: Environment,
): ExecutionBackend {
  const runWithin = budgeted(system, budgetMs);
  const cli = paseoCli(system, caller);
  const paseo: PaseoCommand = (args) => runWithin([...cli.argv, ...args], { env: cli.env });
  const run: Command = (argv, stdin) =>
    runWithin(argv, stdin === undefined ? { env: ENV } : { env: ENV, stdin });
  const setup = join(system.root, WORKER_PATHS.activeRelease, "steps/control-plane/setup-host.sh");
  return {
    layout: () => PASEO_LAYOUT,
    async registerRepositories(checkouts) {
      if (checkouts.length === 0) return repositoryRegistration("paseo", []);
      const known = projectPaths(await paseo(["project", "ls", "--json"]));
      if (typeof known === "string")
        return repositoryRegistration(
          "paseo",
          checkouts.map((path) => ({ path, state: "failed", reason: known })),
        );
      const results: CheckoutRegistration[] = [];
      for (const path of checkouts)
        results.push(known.has(path) ? { path, state: "present" } : await registered(paseo, path));
      return repositoryRegistration("paseo", results);
    },
    async startRun(request) {
      const argv = [...cli.argv, ...launchArguments(request)];
      const env = withoutAgentIdentity(cli.env);
      return started(await runWithin(argv, { env, cwd: request.checkout }));
    },
    runs: (asked) => paseoRuns(paseo, asked),
    async install(projection, password) {
      const input = setupInput(projection.paseo_password_secret, password);
      if (!input.ok) return { kind: "failed", reason: input.reason };
      return failure(await run(["/bin/bash", setup], input.input), "Paseo setup");
    },
    reload: async () => failure(await paseo(["daemon", "reload"]), "Paseo reload"),
    restart: async () =>
      failure(await run(["/usr/bin/systemctl", "restart", "paseo.service"]), "Paseo restart"),
  };
}

// TODO(re-evaluate when the release after 0.1.0 ships): drop the legacy schedule and skill cleanup
/**
 * The schedule the Paseo trigger kept, by the name its reconciler gave it, and every one whose
 * name begins with it, as that reconciler found them.
 */
const LEGACY_SCHEDULE_NAME = "factory-dispatch";
/** A schedule ID as Paseo 0.20 accepts one, so a listed ID is only ever passed as one. */
const SCHEDULE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const INVALID_SCHEDULES = "Paseo's schedule list was invalid";

/** A listed schedule's ID when it is a legacy one, null when not, undefined when invalid. */
function legacyScheduleId(value: unknown): string | null | undefined {
  const { id, name } = fields(value) ?? {};
  if (typeof id !== "string" || !SCHEDULE_ID.test(id)) return undefined;
  return typeof name === "string" && name.startsWith(LEGACY_SCHEDULE_NAME) ? id : null;
}

/** The legacy schedules' IDs `schedule ls --json` lists, or why they could not be read. */
function legacyScheduleIds(outcome: ProcessOutcome): readonly string[] | string {
  const failure = ended("listing Paseo's schedules", outcome);
  if (failure !== undefined) return failure;
  const rows = json(outcome.kind === "exited" ? outcome.stdout : "");
  if (!Array.isArray(rows)) return INVALID_SCHEDULES;
  const ids = rows.map(legacyScheduleId);
  if (ids.includes(undefined)) return INVALID_SCHEDULES;
  return ids.filter((id): id is string => typeof id === "string");
}

/**
 * The legacy dispatch schedule (`docs/specs/dispatch-trigger.md` §The cutover) on `system`, as
 * `factory` through the auth wrapper, every command within `budgetMs` from now: found by `schedule
 * ls --json`, removed by `schedule delete ID --json`, each one there. Its answers are fffactory's
 * words, never Paseo's output.
 */
export function paseoLegacySchedule(system: ApplySystem, budgetMs: number): LegacySchedule {
  const runWithin = budgeted(system, budgetMs);
  const cli = paseoCli(system, undefined);
  const paseo: PaseoCommand = (args) => runWithin([...cli.argv, ...args], { env: cli.env });
  const list = async () => legacyScheduleIds(await paseo(["schedule", "ls", "--json"]));
  return {
    async find() {
      const ids = await list();
      if (typeof ids === "string") return { state: "unknown", reason: ids };
      return { state: ids.length > 0 ? "present" : "absent" };
    },
    async remove() {
      const ids = await list();
      if (typeof ids === "string") return { state: "unknown", reason: ids };
      for (const id of ids) {
        const failure = ended(
          "removing the legacy dispatch schedule",
          await paseo(["schedule", "delete", id, "--json"]),
        );
        if (failure !== undefined) return { state: "unknown", reason: failure };
      }
      return { state: "absent" };
    },
  };
}
