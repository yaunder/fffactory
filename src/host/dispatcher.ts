/**
 * The worker's dispatcher (`docs/specs/dispatch.md` §The dispatcher): `fffactory host dispatch
 * run`, which the dispatch skill runs as `factory` on the trigger's cadence, and its preparation of
 * a placed checkout, which `fffactory host dispatch prepare` runs on request
 * (`docs/specs/host-protocol.md` §dispatch prepare). It pulls ready FFFlow
 * epics and standalone issues into runs the execution backend hosts, up to each lane's slots (the
 * dispatch projection's `lanes`), judged by `domain/dispatch-policy.ts` over what it reads here:
 * GitHub through `gh`, the checkouts through `git` and the release's repository programs, and the
 * runs through `ExecutionBackend.runs`. It starts a run only through `ExecutionBackend.startRun`,
 * naming no backend's command, flag or label. Its one GitHub write is the pickup comment it posts
 * on a launched work's issue; it never merges, force-pushes, deletes branches, closes, labels or
 * edits issues, deploys infrastructure or converges hosts.
 *
 * It is the Python `factory-dispatch` it replaces, ported faithfully (#107) and since extended by
 * #164 to #166 with lanes, standalone issues, the pickup comment and the host configuration's
 * read, and by #190 with the configured slots: the same commands in the environment and directory
 * it was started with and the same exit codes, its rules and summary as the spec now gives them;
 * the backend acts for it in that environment.
 */
import { lstat, mkdir, readFile, realpath, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
  type AdoptionReport,
  busyDispatched,
  capacityReached,
  type DispatchRepository,
  type DispatchSummary,
  dispatchBranch,
  dispatchRepositories,
  dispatchStamp,
  epicBranch,
  externalDependencies,
  githubSlug,
  invocationFor,
  isClosed,
  isOpen,
  isPickupMarker,
  type PerLane,
  type PullRequest,
  pickupComment,
  pickupCommentFailed,
  pullRequestFor,
  SKIPS,
  type Skipped,
  type Started,
  type SummaryWork,
  standaloneIssue,
  summaryWork,
  type TaskIssue,
  toolText,
} from "../domain/dispatch-policy";
import { NOT_PLACED, type Preparation } from "../domain/dispatch-preparation";
import { DISPATCH_PROJECTION_PATH, parseDispatchProjection } from "../domain/dispatch-projection";
import { parseHostProjection } from "../domain/host-projection";
import { WORKER_PATHS } from "../domain/host-protocol";
import {
  ADOPTION_CHECK,
  REPOSITORY_MANIFEST_PATH,
  SYNC_SCRIPT,
} from "../domain/repository-placement";
import { type Lane, type LaunchedWork, laneOf, launchedFor, type WorkKind } from "../domain/run";
import { WORK_ROOTS } from "../domain/work-inspection";
import type { ProcessOutcome } from "../infrastructure/local-tool-probe";
import type { ApplySystem } from "./apply";
import {
  type BackendSelection,
  type ExecutionBackend,
  executionBackend,
} from "./execution-backend";
import { ended } from "./failures";
import type { HeldLock } from "./install-lock";
import { RETIRED_DISPATCH_LOCK } from "./paseo-backend";
import { FACTORY_HOME } from "./runtime-account";

/**
 * Each command's timeout, and the backend's for the work's runs and for its launch, each. The
 * Python dispatcher waited on its commands without one.
 */
const COMMAND_TIMEOUT_MS = 15 * 60_000;
/** The backend's runs for capacity, every lane's together, as `host agents` bounded them. */
const AGENTS_BUDGET_MS = 90_000;
/** The whole adoption from root, as the activator's adoption ran the Python program. */
const ADOPTION_TIMEOUT_MS = 15 * 60_000;
/**
 * The lock a tick holds from before it reads the agents to its end, so overlapping ticks never
 * both run: in the `factory` account's own state directory, whatever the backend.
 */
export const DISPATCH_LOCK = `${FACTORY_HOME}/.local/state/fffactory/dispatch.lock`;
/** Root's environment for `runuser`, and `factory`'s clean one for the adoption checks. */
const ROOT_ENV = { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", LANG: "C" };
const FACTORY_ENV = [
  `HOME=${FACTORY_HOME}`,
  "PATH=/home/factory/.local/bin:/usr/local/bin:/usr/bin:/bin",
  "LANG=C.UTF-8",
] as const;

/** The process the dispatcher runs in: the environment and directory it was started with. */
export interface DispatchCaller {
  readonly environment: Readonly<Record<string, string>>;
  readonly cwd: () => string;
}

/** How one run of the dispatcher ended. */
export type DispatchTick =
  | { readonly kind: "dispatched"; readonly summary: DispatchSummary }
  | { readonly kind: "adoption"; readonly report: AdoptionReport }
  | { readonly kind: "failed"; readonly reason: string };

/** How preparing a checkout on request ended: its document, or a failure. */
export type DispatchPreparation =
  | Preparation
  | { readonly kind: "failed"; readonly reason: string };

export interface HostDispatcher {
  /** One tick as `factory`, or with `adoptionOnly` the placed repositories' adoption alone. */
  runDispatch(adoptionOnly: boolean): Promise<DispatchTick>;
  /** The checkout of the repository the host's manifest places by `alias`, prepared as `factory`. */
  prepareDispatch(alias: string): Promise<DispatchPreparation>;
}

/**
 * A failure the Python dispatcher caught where it could skip (its `DispatchError`): a command
 * that exited non-zero, a remote it could not read, a checkout it would not use. Anything else
 * fails the tick.
 */
class DispatchError extends Error {}

interface RunOptions {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  /** Text the command reads on standard input. */
  readonly stdin?: string;
}

/** Runs a command to its stripped standard output; a non-zero exit is a `DispatchError`. */
type Run = (argv: readonly string[], options?: RunOptions) => Promise<string>;

/** A finished command's stripped standard output, as the Python dispatcher's `run` read it. */
function output(label: readonly string[], outcome: ProcessOutcome): string {
  if (outcome.kind !== "exited")
    throw new Error(ended(label[0] ?? "a command", outcome) ?? "a command failed");
  if (outcome.exitCode === 0) return toolText(outcome.stdout);
  const said = toolText(outcome.stderr) || toolText(outcome.stdout);
  throw new DispatchError(`${label.slice(0, 3).join(" ")}: ${said}`);
}

/** Commands run as the caller: its environment unless given another, its directory by default. */
function asCaller(system: ApplySystem, caller: DispatchCaller): Run {
  return async (argv, options = {}) =>
    output(
      argv,
      await system.run(argv, COMMAND_TIMEOUT_MS, {
        ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
        env: options.env ?? caller.environment,
        ...(options.stdin === undefined ? {} : { stdin: new TextEncoder().encode(options.stdin) }),
      }),
    );
}

/** Commands run from root as `factory`, in its clean environment, all before `deadline`. */
function asFactoryFromRoot(system: ApplySystem, deadline: number): Run {
  return async (argv) => {
    const left = deadline - system.now().getTime();
    if (left <= 0) return output(argv, { kind: "timed_out" });
    const command = ["/usr/sbin/runuser", "-u", "factory", "--", "/usr/bin/env", "-i"];
    const outcome = await system.run([...command, ...FACTORY_ENV, ...argv], left, {
      cwd: "/",
      env: ROOT_ENV,
    });
    return output(argv, outcome);
  };
}

async function json(run: Run, argv: readonly string[], options?: RunOptions): Promise<unknown> {
  const text = await run(argv, options);
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new DispatchError(`invalid JSON from ${argv[0]}: ${(error as Error).message}`);
  }
}

function fieldsOf(value: unknown, what: string): Readonly<Record<string, unknown>> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error(`${what} is not an object`);
  return value as Readonly<Record<string, unknown>>;
}

function listOf(value: unknown, what: string): readonly unknown[] {
  if (!Array.isArray(value)) throw new Error(`${what} is not a list`);
  return value;
}

function numberOf(value: unknown, what: string): number {
  if (!Number.isSafeInteger(value)) throw new Error(`${what} has no number`);
  return value as number;
}

function stateOf(value: unknown, what: string): string {
  const { state } = fieldsOf(value, what);
  if (typeof state !== "string") throw new Error(`${what} has no state`);
  return state;
}

/** A text field as Python's `value or ""` read it. */
const textOf = (value: unknown) => (typeof value === "string" ? value : "");

function slug(remote: string): string {
  const named = githubSlug(remote);
  if (named === undefined) throw new DispatchError(`unsupported GitHub remote: ${remote}`);
  return named;
}

/** A path as Python's `Path.resolve` resolves it: its real path, or as written when missing. */
async function resolved(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    return resolve(path);
  }
}

/** Whether `path` exists, following links, as Python's `Path.exists` answers. */
async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? "";
    if (["ENOENT", "ENOTDIR", "ELOOP", "EBADF"].includes(code)) return false;
    throw error;
  }
}

/** Whether `path` is a symbolic link; false when it cannot be read. */
async function isLink(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isSymbolicLink();
  } catch {
    return false;
  }
}

/** Whether `path` is a directory, following links; false when it cannot be read. */
async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

/** Refuses a checkout that is not the clean primary clone the manifest declares. */
async function primaryCheckout(run: Run, path: string, repository: DispatchRepository) {
  if ((await isLink(path)) || !(await isDirectory(join(path, ".git"))))
    throw new DispatchError(`${path}: not a primary checkout`);
  const git = (...args: string[]) => run(["git", ...args], { cwd: path });
  const top = await git("rev-parse", "--show-toplevel");
  if ((await resolved(top)) !== (await resolved(path)))
    throw new DispatchError(`${path}: checkout root differs from declared path`);
  if (slug(await git("config", "--get", "remote.origin.url")) !== slug(repository.remote))
    throw new DispatchError(`${path}: wrong origin remote`);
  if ((await git("symbolic-ref", "--quiet", "--short", "HEAD")) !== repository.branch)
    throw new DispatchError(`${path}: wrong branch; expected ${repository.branch}`);
  if (await git("status", "--porcelain=v1", "--untracked-files=all"))
    throw new DispatchError(`${path}: checkout is dirty`);
}

/** The DispatchError's message, or undefined when `check` passed; anything else is thrown. */
async function refusal(check: () => Promise<unknown>): Promise<string | undefined> {
  try {
    await check();
    return undefined;
  } catch (error) {
    if (error instanceof DispatchError) return error.message;
    throw error;
  }
}

/** Why `repository` failed the release's FFFlow adoption check, or undefined when it passed. */
function adoptionRefusal(system: ApplySystem, run: Run, repository: DispatchRepository) {
  return refusal(() =>
    run([join(system.root, ADOPTION_CHECK), repository.remote, repository.branch]),
  );
}

async function adoptionReport(
  system: ApplySystem,
  run: Run,
  repositories: readonly DispatchRepository[],
): Promise<AdoptionReport> {
  const failed: string[] = [];
  for (const repository of repositories)
    if ((await adoptionRefusal(system, run, repository)) !== undefined)
      failed.push(repository.alias);
  return { adoption: failed.length === 0 ? "passed" : "failed", failed_repositories: failed };
}

/** The repositories the worker's manifest places on `host`, or a failure. */
async function placedOn(system: ApplySystem, host: string): Promise<readonly DispatchRepository[]> {
  const placed = dispatchRepositories(
    await readFile(join(system.root, REPOSITORY_MANIFEST_PATH), "utf8"),
    host,
  );
  if (!placed.ok) throw new Error(placed.reason);
  return placed.repositories;
}

/**
 * Every placed repository's FFFlow adoption, for the activator's `dispatch adoption`, as root:
 * each check run as `factory` in its clean environment, all within the adoption's timeout.
 * Whether all passed; anything that fails the check itself is not passed.
 */
export async function rootAdoption(system: ApplySystem): Promise<boolean> {
  try {
    const run = asFactoryFromRoot(system, system.now().getTime() + ADOPTION_TIMEOUT_MS);
    const repositories = await placedOn(system, system.hostname());
    return (await adoptionReport(system, run, repositories)).adoption === "passed";
  } catch {
    return false;
  }
}

/** What one tick reads and records as it goes. */
interface Tick {
  readonly system: ApplySystem;
  readonly caller: DispatchCaller;
  readonly run: Run;
  /** The backend for one call, acting for the caller, within a command's timeout. */
  readonly backend: () => ExecutionBackend;
  readonly host: string;
  /** The factory's ID and the worker's host key, from its host configuration. */
  readonly worker: WorkerIdentity;
  readonly schedule: { readonly provider: string; readonly model: string; readonly mode: string };
  /** Each lane's slots, the dispatch projection's `lanes`: the summary's `cap`. */
  readonly lanes: PerLane;
  readonly considered: SummaryWork[];
  readonly skipped: Skipped[];
  readonly started: Started[];
  /** The slots taken in each lane, a launch taking its own. */
  running: Record<Lane, number>;
  /** Dispatch's own GitHub login, read at most once a tick, when a work item first needs it. */
  login?: Promise<string>;
}

/** Who dispatches here, as a pickup comment names it. */
interface WorkerIdentity {
  readonly factory: string;
  readonly worker: string;
}

/** Whether the backend holds any run dispatch launched for `work`, finished or not. */
async function previouslyDispatched(tick: Tick, work: LaunchedWork): Promise<boolean> {
  const runs = await tick.backend().runs(work);
  if (runs.kind !== "listed")
    throw new Error(`the ${work.kind}'s runs could not be read: ${runs.reason}`);
  return launchedFor(runs.runs, work).length > 0;
}

/**
 * Starts the work's run in its lane, in a fresh workspace from the checkout, its branch off
 * `base`: its ID and when it was launched.
 */
async function launch(tick: Tick, reads: RepositoryReads, work: LaunchedWork, base: string) {
  const launchedAt = tick.system.now();
  const attempt = dispatchStamp(launchedAt);
  const { provider, model, mode } = tick.schedule;
  const start = await tick.backend().startRun({
    launch: { ...work, attempt },
    checkout: reads.checkout,
    base,
    branch: dispatchBranch(work.kind, work.workItem, attempt),
    invocation: invocationFor(work, base),
    agent: { provider, model, mode },
  });
  if (start.kind !== "started")
    throw new Error(`the ${work.kind}'s run could not be started: ${start.reason}`);
  return { agentId: start.handle.id, launchedAt };
}

/** A placed repository's checkout, under the repository root. */
const checkoutOf = (system: ApplySystem, repository: DispatchRepository) =>
  join(system.root, WORK_ROOTS.repositories, repository.path);

/**
 * Prepares the placed repository's checkout for a launch, the tick's and `host dispatch prepare`'s
 * alike: the release's repository program plans then applies `host`'s placed checkouts, refusing
 * dirty, diverged, wrong-branch and wrong-remote ones; the checkout must then be the clean primary
 * clone, fetched, at `origin/BRANCH`. Prepared with that base, or refused with why.
 */
async function prepareCheckout(
  system: ApplySystem,
  caller: DispatchCaller,
  run: Run,
  host: string,
  repository: DispatchRepository,
): Promise<Preparation> {
  const checkout = checkoutOf(system, repository);
  const base = `origin/${repository.branch}`;
  const sync = join(system.root, SYNC_SCRIPT);
  const manifest = join(system.root, REPOSITORY_MANIFEST_PATH);
  const env = {
    ...caller.environment,
    FACTORY_REPOSITORY_ROOT: join(system.root, WORK_ROOTS.repositories),
  };
  const reason = await refusal(async () => {
    await run([sync, "--plan", "--host", host, "--manifest", manifest], { env });
    // The program reports every placed checkout: an unrelated error must not change this one.
    await run([sync, "--apply", "--host", host, "--manifest", manifest], { env });
    await primaryCheckout(run, checkout, repository);
    await run(["git", "fetch", "--no-tags", "origin", repository.branch], { cwd: checkout });
    const head = await run(["git", "rev-parse", "HEAD"], { cwd: checkout });
    if (head !== (await run(["git", "rev-parse", base], { cwd: checkout })))
      throw new DispatchError(`checkout is not at ${base}`);
  });
  const { alias } = repository;
  return reason === undefined
    ? { kind: "prepared", repository: alias, checkout, base }
    : { kind: "refused", repository: alias, reason };
}

/** Dispatch's own GitHub login, read once a tick. */
function dispatchLogin(tick: Tick): Promise<string> {
  tick.login ??= tick.run(["gh", "api", "user", "--jq", ".login"]).then((login) => {
    if (login === "") throw new Error("dispatch's GitHub login could not be read");
    return login;
  });
  return tick.login;
}

/**
 * Whether a pickup comment dispatch's own login wrote holds the work's issue, every comment read.
 * Comments it cannot read fail the tick, so work is never launched twice for want of them.
 */
async function pickedUp(tick: Tick, repo: string, work: LaunchedWork): Promise<boolean> {
  const login = await dispatchLogin(tick);
  const view = ["gh", "issue", "view", String(work.workItem), "--repo", repo];
  const { comments } = fieldsOf(await json(tick.run, [...view, "--json", "comments"]), "an issue");
  return listOf(comments, "the issue's comments").some((comment) => {
    const { author, body } = fieldsOf(comment, "a comment");
    return isPickupMarker(textOf(body), authorLogin(author), login);
  });
}

/** A comment's author's login; none for a deleted account's, which GitHub reports as null. */
const authorLogin = (author: unknown) =>
  typeof author === "object" && author !== null
    ? textOf((author as { login?: unknown }).login)
    : "";

/**
 * Posts the pickup comment on the launched work's issue, its body on standard input; why not,
 * or undefined once posted. A failed post never undoes the launch.
 */
async function postPickup(
  tick: Tick,
  repo: string,
  work: LaunchedWork,
  started: { readonly agentId: string; readonly launchedAt: Date },
): Promise<string | undefined> {
  const body = pickupComment({ work, ...tick.worker, ...started });
  const post = [
    "gh",
    "issue",
    "comment",
    String(work.workItem),
    "--repo",
    repo,
    "--body-file",
    "-",
  ];
  try {
    await tick.run(post, { stdin: body });
    return undefined;
  } catch (error) {
    return pickupCommentFailed(error instanceof Error ? error.message : String(error));
  }
}

/** The repository's GitHub reads for one tick. */
interface RepositoryReads {
  readonly repository: DispatchRepository;
  readonly repo: string;
  readonly checkout: string;
  readonly prs: readonly PullRequest[];
  /** Each external dependency's state, read once a tick per repository. */
  readonly dependencies: Map<number, string>;
}

function issueOf(value: unknown): TaskIssue {
  const fields = fieldsOf(value, "a task's issue");
  const comments = Array.isArray(fields.comments) ? fields.comments : [];
  return {
    body: textOf(fields.body),
    comments: comments.map((comment) => textOf(fieldsOf(comment, "a comment").body)),
  };
}

/** Whether `dependency` is closed, read once per repository. */
async function dependencyClosed(tick: Tick, reads: RepositoryReads, dependency: number) {
  let state = reads.dependencies.get(dependency);
  if (state === undefined) {
    const view = ["gh", "issue", "view", String(dependency), "--repo", reads.repo];
    state = stateOf(await json(tick.run, [...view, "--json", "number,state"]), "an issue");
    reads.dependencies.set(dependency, state);
  }
  return isClosed(state);
}

/**
 * Why the open task holds its epic, or a standalone issue (a task with no siblings) itself, or
 * undefined.
 */
async function taskBlocker(tick: Tick, reads: RepositoryReads, task: number, tasks: Set<number>) {
  const view = ["gh", "issue", "view", String(task), "--repo", reads.repo];
  const issue = issueOf(await json(tick.run, [...view, "--json", "number,state,body,comments"]));
  for (const dependency of externalDependencies(issue, tasks))
    if (!(await dependencyClosed(tick, reads, dependency)))
      return SKIPS.openDependency(task, dependency);
  const pr = pullRequestFor(task, reads.prs);
  return pr === undefined ? undefined : SKIPS.openPullRequest(task, pr.number);
}

/** Why the epic is not ready, or undefined when it is. */
async function epicReadiness(tick: Tick, reads: RepositoryReads, work: LaunchedWork) {
  const epic = work.workItem;
  if (await pickedUp(tick, reads.repo, work)) return SKIPS.pickedUp;
  const list = ["gh", "issue", "list", "--repo", reads.repo, "--state", "all"];
  const labels = ["--label", "ffflow-task", "--label", `epic-${epic}`, "--limit", "1000"];
  const tasks = listOf(
    await json(tick.run, [...list, ...labels, "--json", "number,title,state,body"]),
    "the task list",
  ).map((task) => ({ number: numberOf(fieldsOf(task, "a task").number, "a task"), task }));
  if (tasks.length === 0) return SKIPS.noTasks;
  const numbers = new Set(tasks.map(({ number }) => number));
  for (const { number, task } of tasks) {
    if (!isOpen(stateOf(task, "a task"))) return SKIPS.taskNotOpen(number);
    const blocker = await taskBlocker(tick, reads, number, numbers);
    if (blocker !== undefined) return blocker;
  }
  const branch = `refs/heads/${epicBranch(epic)}`;
  const remote = reads.repository.remote;
  if (await tick.run(["git", "ls-remote", "--heads", remote, branch]))
    return SKIPS.branchExists(epic);
  return undefined;
}

/**
 * Why the standalone issue is not ready, or undefined when it is: dispatch's own marker, then an
 * open issue it depends on or an open pull request naming it, as for an epic's task.
 */
async function issueReadiness(tick: Tick, reads: RepositoryReads, work: LaunchedWork) {
  if (await pickedUp(tick, reads.repo, work)) return SKIPS.pickedUp;
  return taskBlocker(tick, reads, work.workItem, new Set());
}

/** Why the ready work was not launched, or undefined once it is, in its own lane. */
async function launched(tick: Tick, reads: RepositoryReads, work: LaunchedWork) {
  const lane = laneOf(work);
  if (capacityReached(lane, tick.running[lane], tick.lanes)) return SKIPS.laneFull[lane];
  if (await previouslyDispatched(tick, work)) return SKIPS.dispatched;
  const { system, caller, run, host } = tick;
  const preparation = await prepareCheckout(system, caller, run, host, reads.repository);
  if (preparation.kind === "refused") return preparation.reason;
  const started = await launch(tick, reads, work, preparation.base);
  tick.running[lane] += 1;
  const warning = await postPickup(tick, reads.repo, work, started);
  tick.started.push({
    ...summaryWork(work),
    agent_id: started.agentId,
    ...(warning === undefined ? {} : { warning }),
  });
  return undefined;
}

/** Why a work item is not ready, or undefined when it is. */
type Readiness = (
  tick: Tick,
  reads: RepositoryReads,
  work: LaunchedWork,
) => Promise<string | undefined>;

/** Each kind of work's readiness. */
const READINESS: Readonly<Record<WorkKind, Readiness>> = {
  epic: epicReadiness,
  issue: issueReadiness,
};

/** Considers one work item: launched once ready and its lane has a slot, or skipped with why. */
async function workTick(tick: Tick, reads: RepositoryReads, work: LaunchedWork) {
  const entry = summaryWork(work);
  tick.considered.push(entry);
  const reason =
    (await READINESS[work.kind](tick, reads, work)) ?? (await launched(tick, reads, work));
  if (reason !== undefined) tick.skipped.push({ ...entry, reason });
}

const epicTick = (tick: Tick, reads: RepositoryReads, epic: number) =>
  workTick(tick, reads, { kind: "epic", repository: reads.repository.alias, workItem: epic });

const issueTick = (tick: Tick, reads: RepositoryReads, issue: number) =>
  workTick(tick, reads, { kind: "issue", repository: reads.repository.alias, workItem: issue });

function epicNumbers(value: unknown): readonly number[] {
  return listOf(value, "the epic list").map((epic) =>
    numberOf(fieldsOf(epic, "an epic").number, "an epic"),
  );
}

/** A listed issue's label names. */
function labelNames(issue: Readonly<Record<string, unknown>>): readonly string[] {
  return listOf(issue.labels ?? [], "an issue's labels").map((label) =>
    textOf(fieldsOf(label, "a label").name),
  );
}

/** The listed issues that are standalone work (`standaloneIssue`), by their labels. */
function standaloneNumbers(value: unknown): readonly number[] {
  return listOf(value, "the issue list")
    .map((issue) => fieldsOf(issue, "an issue"))
    .filter((issue) => standaloneIssue(labelNames(issue)))
    .map((issue) => numberOf(issue.number, "an issue"));
}

/** A repository's open `ready` issues carrying `label`, with `fields`. */
const readyList = (run: Run, repo: string, label: string, fields: string) =>
  json(run, [
    ...["gh", "issue", "list", "--repo", repo, "--state", "open"],
    ...["--label", "ready", "--label", label, "--limit", "1000", "--json", fields],
  ]);

/** A repository's ready work as listed: its epics, then its standalone issues, one list each. */
async function readyWork(run: Run, repo: string) {
  const epics = epicNumbers(await readyList(run, repo, "ffflow-epic", "number,title,state"));
  const issues = standaloneNumbers(
    await readyList(run, repo, "ffflow-task", "number,title,state,labels"),
  );
  return { epics, issues };
}

type ReadyWork = Awaited<ReturnType<typeof readyWork>>;

function pullRequests(value: unknown): readonly PullRequest[] {
  return listOf(value, "the pull request list").map((pr) => {
    const fields = fieldsOf(pr, "a pull request");
    return {
      number: numberOf(fields.number, "a pull request"),
      title: textOf(fields.title),
      body: textOf(fields.body),
    };
  });
}

/** Why an existing checkout cannot be used, or undefined when it can or is not there yet. */
async function checkoutRefusal(run: Run, checkout: string, repository: DispatchRepository) {
  if (!(await exists(checkout))) return undefined;
  return refusal(() => primaryCheckout(run, checkout, repository));
}

/** Every listed work item considered and skipped for a checkout it cannot use, as listed. */
function refuseAll(tick: Tick, alias: string, work: ReadyWork, reason: string) {
  const entries = [
    ...work.epics.map((epic) => ({ repository: alias, epic })),
    ...work.issues.map((issue) => ({ repository: alias, issue })),
  ];
  for (const entry of entries) tick.considered.push(entry);
  for (const entry of entries) tick.skipped.push({ ...entry, reason });
}

const ascending = (numbers: readonly number[]) => [...numbers].sort((a, b) => a - b);

async function repositoryTick(tick: Tick, repository: DispatchRepository) {
  const { system, run } = tick;
  const alias = repository.alias;
  const failedAdoption = await adoptionRefusal(system, run, repository);
  if (failedAdoption !== undefined) {
    tick.skipped.push({ repository: alias, reason: SKIPS.adoption(failedAdoption) });
    return;
  }
  const checkout = checkoutOf(system, repository);
  const repo = slug(repository.remote);
  const work = await readyWork(run, repo);
  if (work.epics.length === 0 && work.issues.length === 0) return;
  const refused = await checkoutRefusal(run, checkout, repository);
  if (refused !== undefined) return refuseAll(tick, alias, work, refused);
  const prList = ["gh", "pr", "list", "--repo", repo, "--state", "open", "--limit", "1000"];
  const prs = pullRequests(await json(run, [...prList, "--json", "number,title,body,headRefName"]));
  const reads = { repository, repo, checkout, prs, dependencies: new Map<number, string>() };
  for (const epic of ascending(work.epics)) await epicTick(tick, reads, epic);
  for (const issue of ascending(work.issues)) await issueTick(tick, reads, issue);
}

/** The slots taken in each of `lanes`, from the backend's runs asked for that lane. */
async function lanesTaken(
  system: ApplySystem,
  select: BackendSelection,
  lanes: PerLane,
): Promise<PerLane> {
  const backend = select(system, AGENTS_BUDGET_MS);
  const taken: [Lane, number][] = [];
  for (const lane of Object.keys(lanes) as Lane[]) {
    const runs = await backend.runs(lane);
    if (runs.kind !== "listed")
      throw new Error(`the worker's agents could not be read: ${runs.reason}`);
    taken.push([lane, busyDispatched(runs.runs, lane)]);
  }
  return Object.fromEntries(taken) as PerLane;
}

/**
 * The tick under its lock: each lane's runs first, then every placed repository's ready epics and
 * standalone issues.
 */
async function locked(tick: Tick, select: BackendSelection, placed: readonly DispatchRepository[]) {
  const running = await lanesTaken(tick.system, select, tick.lanes);
  tick.running = { ...running };
  for (const repository of placed) await repositoryTick(tick, repository);
  return {
    host: tick.host,
    cap: { ...tick.lanes },
    running,
    considered: tick.considered,
    skipped: tick.skipped,
    started: tick.started,
    running_after: { ...tick.running },
  };
}

/**
 * The active projection's schedule and lanes for `host`, from the declared directory; or a
 * failure.
 */
async function activeDispatch(system: ApplySystem, caller: DispatchCaller, host: string) {
  const parsed = parseDispatchProjection(
    await readFile(join(system.root, DISPATCH_PROJECTION_PATH), "utf8"),
  );
  if (!parsed.ok) throw new Error("invalid dispatch projection");
  const { hostname, requested, active, schedule, lanes } = parsed.projection;
  if (hostname !== host || !requested || !active)
    throw new Error("dispatch is not active for this host");
  // The parser refuses a requested projection without either; these only narrow the types.
  if (schedule === null) throw new Error("dispatch schedule settings are missing");
  if (lanes === null) throw new Error("dispatch lanes are missing");
  if ((await resolved(caller.cwd())) !== (await resolved(join(system.root, schedule.cwd))))
    throw new Error(`run from the declared dispatch directory: ${schedule.cwd}`);
  return { schedule, lanes };
}

/** The factory's ID and this worker's host key, from the host configuration `host apply` keeps. */
async function workerIdentity(system: ApplySystem, host: string): Promise<WorkerIdentity> {
  let text: string;
  try {
    text = await readFile(join(system.root, WORKER_PATHS.configuration), "utf8");
  } catch {
    throw new Error("the host configuration could not be read");
  }
  const parsed = parseHostProjection(text);
  if (!parsed.ok) throw new Error("the host configuration could not be read");
  const { hostname, factory_id, host_key } = parsed.document;
  if (hostname !== host) throw new Error("the host configuration is for another worker");
  return { factory: factory_id, worker: host_key };
}

/**
 * Takes the dispatch lock, created if missing, and the Python dispatcher's while Paseo's home is
 * there; another tick holding either fails this one, with neither held.
 */
async function dispatchLocks(system: ApplySystem): Promise<readonly HeldLock[]> {
  const path = join(system.root, DISPATCH_LOCK);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const held = await system.lock(path);
  if (held === undefined) throw new Error("another dispatch tick holds its lock");
  try {
    // TODO(re-evaluate when no worker runs a release from before #142): take only DISPATCH_LOCK
    const retired = join(system.root, RETIRED_DISPATCH_LOCK);
    if (!(await isDirectory(dirname(retired)))) return [held];
    const retiredHeld = await system.lock(retired);
    if (retiredHeld === undefined) throw new Error("another dispatch tick holds its lock");
    return [held, retiredHeld];
  } catch (error) {
    held.release();
    throw error;
  }
}

/** The worker's host, as its manifest and projection name it: its hostname up to the first dot. */
const hostOf = (system: ApplySystem) => system.hostname().split(".")[0] ?? "";

async function dispatchTick(
  system: ApplySystem,
  caller: DispatchCaller,
  select: BackendSelection,
): Promise<DispatchSummary> {
  const host = hostOf(system);
  const placed = await placedOn(system, host);
  const { schedule, lanes } = await activeDispatch(system, caller, host);
  const worker = await workerIdentity(system, host);
  const held = await dispatchLocks(system);
  try {
    const run = asCaller(system, caller);
    const backend = () => select(system, COMMAND_TIMEOUT_MS, caller.environment);
    const tick: Tick = {
      ...{ system, caller, run, backend, host, worker, schedule, lanes },
      ...{ considered: [], skipped: [], started: [], running: { epic: 0, issue: 0 } },
    };
    return await locked(tick, select, placed);
  } finally {
    for (const lock of held) lock.release();
  }
}

async function adoptionOnly(system: ApplySystem, caller: DispatchCaller) {
  const host = hostOf(system);
  return adoptionReport(system, asCaller(system, caller), await placedOn(system, host));
}

/**
 * The checkout of the repository the host's own manifest places by `alias`, prepared in the
 * caller's environment; an alias it does not place is refused, running nothing. It needs no
 * dispatch projection and takes no lock: the foreman's tick holds its own while it asks.
 */
async function preparedOnRequest(
  system: ApplySystem,
  caller: DispatchCaller,
  alias: string,
): Promise<Preparation> {
  const host = hostOf(system);
  const repository = (await placedOn(system, host)).find((placed) => placed.alias === alias);
  if (repository === undefined) return { kind: "refused", repository: alias, reason: NOT_PLACED };
  return prepareCheckout(system, caller, asCaller(system, caller), host, repository);
}

/** A failure in its own words, or the thrown value's text. */
const failed = (error: unknown) => ({
  kind: "failed" as const,
  reason: error instanceof Error ? error.message : String(error),
});

/**
 * The dispatcher on `system`, run by `caller` as `factory`. `select` is the worker's backend
 * selection point; tests give a fake's.
 */
export function workerDispatcher(
  system: ApplySystem,
  caller: DispatchCaller,
  select: BackendSelection = executionBackend,
): HostDispatcher {
  return {
    async runDispatch(adoption) {
      // As `host agents`: the CLI refuses root for its words, this for the files a tick creates
      // in factory's state and checkouts, which as root would become root's.
      if (system.isRoot()) return { kind: "failed", reason: "run as root" };
      try {
        if (adoption) return { kind: "adoption", report: await adoptionOnly(system, caller) };
        return { kind: "dispatched", summary: await dispatchTick(system, caller, select) };
      } catch (error) {
        return failed(error);
      }
    },
    async prepareDispatch(alias) {
      // As a tick: the checkouts and Git's files are factory's, and would become root's.
      if (system.isRoot()) return { kind: "failed", reason: "run as root" };
      try {
        return await preparedOnRequest(system, caller, alias);
      } catch (error) {
        return failed(error);
      }
    },
  };
}
