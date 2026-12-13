/**
 * The foreman's dispatcher (`docs/specs/dispatch.md` §The dispatcher): one tick, which two entry
 * points run as `factory` on the foreman's host, `fffactory host dispatch run`, which the dispatch
 * skill runs on the trigger's cadence, and `fffactory host foreman tick`, which the foreman's tick
 * timer runs and which records each tick in `last-tick.json` (`docs/specs/foreman.md` §The tick),
 * and a worker's preparation of a placed checkout, which `fffactory host dispatch prepare` runs on
 * request (`docs/specs/host-protocol.md` §dispatch prepare). The tick pulls ready FFFlow epics and
 * standalone issues of every repository the foreman's configuration carries into runs on any
 * dispatch target, up to each target's lanes, judged by `domain/dispatch-policy.ts` over what it
 * reads here: GitHub and the remotes through `gh` and `git`, and every target's runs through the
 * `DispatchTarget` port, its own host's included. It has the chosen target prepare the checkout and
 * start the run, only through that port, naming no backend's command, flag or label. Its one GitHub
 * write is the pickup comment it posts on a launched work's issue; it never merges, force-pushes,
 * deletes branches, closes, labels or edits issues, deploys infrastructure or converges hosts.
 *
 * It is the Python `factory-dispatch` it replaces, ported faithfully (#107) and since extended by
 * #164 to #166 with lanes, standalone issues and the pickup comment, by #190 with the configured
 * slots, and by #210 across targets: the same GitHub and Git commands in the environment and
 * directory it was started with and the same exit codes, its rules and summary as the spec now
 * gives them.
 */
import { lstat, mkdir, readFile, realpath, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
  type AdoptionReport,
  type DispatchRepository,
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
  type PreparationFailure,
  type PullRequest,
  pickupComment,
  pickupCommentFailed,
  pullRequestFor,
  SKIPS,
  type Skipped,
  type SummaryWork,
  standaloneIssue,
  summaryWork,
  type TargetStarted,
  type TargetsDispatchSummary,
  type TaskIssue,
  type TickTargets,
  takeSlot,
  targetChoice,
  targetsDispatchSummary,
  tickTargets,
  toolText,
} from "../domain/dispatch-policy";
import {
  NOT_PLACED,
  type Preparation,
  type TargetPreparation,
} from "../domain/dispatch-preparation";
import { DISPATCH_PROJECTION_PATH, parseDispatchProjection } from "../domain/dispatch-projection";
import type { ConfiguredTarget, ForemanConfiguration } from "../domain/foreman";
import { LAST_TICK, type LastTick, lastTickJson, type TickEnd } from "../domain/foreman-tick";
import type { HostKey, Repository } from "../domain/instance";
import { RUNTIME_PATH } from "../domain/readiness";
import {
  ADOPTION_CHECK,
  REPOSITORY_MANIFEST_PATH,
  SYNC_SCRIPT,
} from "../domain/repository-placement";
import { type LaunchedWork, laneOf, type RunStart, type WorkKind } from "../domain/run";
import { WORK_ROOTS } from "../domain/work-inspection";
import type { ProcessOutcome } from "../infrastructure/local-tool-probe";
import type { ApplySystem } from "./apply";
import { type Clock, systemClock } from "./clock";
import { type DispatchTarget, hostTargets } from "./dispatch-target";
import { ended, errorCode } from "./failures";
import { readForemanConfiguration, readTargets } from "./foreman-read";
import type { HeldLock } from "./install-lock";
import { RETIRED_DISPATCH_LOCK } from "./paseo-backend";
import { writeReadableFile } from "./readable-files";
import { FACTORY_HOME } from "./runtime-account";

/**
 * Each command's timeout, and a target's for a launch. The Python dispatcher waited on its
 * commands without one.
 */
const COMMAND_TIMEOUT_MS = 15 * 60_000;
/**
 * A target's read of its runs, as `host agents` bounded the worker's own, and a preparation's
 * connection; the whole preparation is the adapter's own 15 minutes.
 */
const TARGET_BUDGET_MS = 90_000;
/** The tick's read of each target ends just after its port's own. */
const READ_BUDGET_MS = TARGET_BUDGET_MS + 2_000;
/** The whole adoption from root, as the activator's adoption ran the Python program. */
const ADOPTION_TIMEOUT_MS = 15 * 60_000;
/**
 * The lock a tick holds from before it reads the targets to its end, so overlapping ticks never
 * both run: in the `factory` account's own state directory, whatever the backend.
 */
export const DISPATCH_LOCK = `${FACTORY_HOME}/.local/state/fffactory/dispatch.lock`;
/** Root's environment for `runuser`, and `factory`'s clean one for the adoption checks. */
const ROOT_ENV = { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", LANG: "C" };
const FACTORY_ENV = [`HOME=${FACTORY_HOME}`, `PATH=${RUNTIME_PATH}`, "LANG=C.UTF-8"] as const;

/** The process the dispatcher runs in: the environment and directory it was started with. */
export interface DispatchCaller {
  readonly environment: Readonly<Record<string, string>>;
  readonly cwd: () => string;
}

/** How one run of the dispatcher ended. */
export type DispatchTick =
  | { readonly kind: "dispatched"; readonly summary: TargetsDispatchSummary }
  | { readonly kind: "adoption"; readonly report: AdoptionReport }
  | { readonly kind: "failed"; readonly reason: string };

/** How one foreman tick ended, as `last-tick.json` records it, and why it was not recorded. */
export interface ForemanTickRun {
  readonly tick: LastTick;
  /** Why `last-tick.json` was not written; absent once it was. */
  readonly unrecorded?: string;
}

/** How preparing a checkout on request ended: its document, or a failure. */
export type DispatchPreparation =
  | Preparation
  | { readonly kind: "failed"; readonly reason: string };

/** How the tick reaches every target: the port to one, each call within a budget, and its clock. */
export interface DispatchTargets {
  /** The port to `target`, each call within `budgetMs`; a preparation within the adapter's own. */
  readonly targetOf: (target: ConfiguredTarget, budgetMs: number) => DispatchTarget;
  /** The deadlines the tick's reads keep. */
  readonly clock: Clock;
}

export interface HostDispatcher {
  /** One tick as `factory`, or with `adoptionOnly` the foreman's repositories' adoption alone. */
  runDispatch(adoptionOnly: boolean): Promise<DispatchTick>;
  /** One foreman tick as `factory`, recorded in `last-tick.json`. */
  runForemanTick(): Promise<ForemanTickRun>;
  /** The checkout of the repository the host's manifest places by `alias`, prepared as `factory`. */
  prepareDispatch(alias: string): Promise<DispatchPreparation>;
}

/**
 * A failure the Python dispatcher caught where it could skip (its `DispatchError`): a command
 * that exited non-zero, a remote it could not read, a checkout it would not use. Anything else
 * fails the tick.
 */
class DispatchError extends Error {}

/**
 * Why the foreman's tick does nothing this time, a gate legitimately unmet: it is skipped, never
 * failed. A document there that cannot be read or is invalid is a defect, never this.
 */
class NotToTick extends Error {}

/** Why a tick finds the dispatch lock held. */
const LOCK_HELD = "another dispatch tick holds its lock";
/** Why a tick finds no active projection for its host. */
const NOT_ACTIVE = "dispatch is not active for this host";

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
 * The FFFlow adoption of every repository the foreman's configuration carries, placed on any
 * target, for the activator's `dispatch adoption` on the foreman's host, as root: each check run
 * as `factory` in its clean environment, in the configuration's order, all within the adoption's
 * timeout. A repository whose check fails in any way, refused, unstarted or out of time, is not
 * passed, named. The configuration missing, invalid or another host's throws: never a default.
 */
export async function rootAdoption(system: ApplySystem): Promise<AdoptionReport> {
  const configuration = await foremanConfiguration(system, hostOf(system));
  const run = asFactoryFromRoot(system, system.now().getTime() + ADOPTION_TIMEOUT_MS);
  const failed: string[] = [];
  for (const repository of configuration.repositories.map(asDispatched)) {
    const passed = await adoptionRefusal(system, run, repository).then(
      (refused) => refused === undefined,
      () => false,
    );
    if (!passed) failed.push(repository.alias);
  }
  return { adoption: failed.length === 0 ? "passed" : "failed", failed_repositories: failed };
}

/** What one tick reads and records as it goes. */
interface Tick {
  readonly system: ApplySystem;
  readonly run: Run;
  /** The factory's ID, from the foreman's configuration, which a pickup comment names. */
  readonly factory: string;
  /** What each run is launched with. */
  readonly launch: LaunchSettings;
  /** Each configured target by its key. */
  readonly configured: ReadonlyMap<HostKey, ConfiguredTarget>;
  readonly ports: DispatchTargets;
  readonly considered: SummaryWork[];
  readonly skipped: Skipped[];
  readonly started: TargetStarted[];
  /** Every target as read, each launch taking its slot. */
  targets: TickTargets;
  /** Dispatch's own GitHub login, read at most once a tick, when a work item first needs it. */
  login?: Promise<string>;
}

/** The port to the configured target `key`, each call within `budgetMs`. */
function portOf(tick: Tick, key: HostKey, budgetMs: number): DispatchTarget {
  const target = tick.configured.get(key);
  if (target === undefined) throw new Error(`no configured target ${key}`);
  return tick.ports.targetOf(target, budgetMs);
}

/** A port's preparation; one that throws or rejects is unknown in fffactory's words. */
async function preparedOn(
  tick: Tick,
  key: HostKey,
  repository: Repository,
): Promise<TargetPreparation> {
  try {
    return await portOf(tick, key, TARGET_BUDGET_MS).prepare(repository);
  } catch {
    return { kind: "unknown", reason: "preparing the checkout failed" };
  }
}

/** A port's launch; one that throws or rejects failed, in fffactory's words. */
async function startedOn(
  tick: Tick,
  key: HostKey,
  request: Parameters<DispatchTarget["startRun"]>[0],
): Promise<RunStart> {
  try {
    return await portOf(tick, key, COMMAND_TIMEOUT_MS).startRun(request);
  } catch {
    return { kind: "failed", reason: "starting the run failed" };
  }
}

/** A placed repository's checkout, under the repository root. */
const checkoutOf = (system: ApplySystem, repository: DispatchRepository) =>
  join(system.root, WORK_ROOTS.repositories, repository.path);

/** The foreman's configuration's repository as the dispatcher reads it: its key, its alias. */
const asDispatched = ({ key, remote, path, branch }: Repository): DispatchRepository => ({
  alias: key,
  remote,
  path,
  branch,
});

/**
 * Prepares the placed repository's checkout for a launch, as `host dispatch prepare` does on a
 * target the foreman's tick asks: the release's repository program plans then applies `host`'s
 * placed checkouts, refusing dirty, diverged, wrong-branch and wrong-remote ones; the checkout
 * must then be the clean primary clone, fetched, at `origin/BRANCH`. Prepared with that base, or
 * refused with why.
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
  started: { readonly worker: HostKey; readonly agentId: string; readonly launchedAt: Date },
): Promise<string | undefined> {
  const body = pickupComment({ work, factory: tick.factory, ...started });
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

/**
 * Starts the work's run on `key`, in its lane, in a fresh workspace from the checkout the target
 * prepared, its branch off the base, then posts its pickup comment naming that target: why not,
 * or undefined once started. Its slot is taken either way, and a run not started is never tried
 * on another target: a launch that failed, timed out above all, may still start there, and the
 * next tick's runs would show it.
 */
async function launchedOn(
  tick: Tick,
  reads: RepositoryReads,
  work: LaunchedWork,
  key: HostKey,
  prepared: { readonly checkout: string; readonly base: string },
) {
  const launchedAt = tick.system.now();
  const attempt = dispatchStamp(launchedAt);
  const { provider, model, mode } = tick.launch;
  const { checkout, base } = prepared;
  const start = await startedOn(tick, key, {
    launch: { ...work, attempt },
    checkout,
    base,
    branch: dispatchBranch(work.kind, work.workItem, attempt),
    invocation: invocationFor(work, base),
    agent: { provider, model, mode },
  });
  tick.targets = takeSlot(tick.targets, key, laneOf(work));
  if (start.kind !== "started") return SKIPS.notStarted(work.kind, key, start.reason);
  const agentId = start.handle.id;
  const warning = await postPickup(tick, reads.repo, work, { worker: key, agentId, launchedAt });
  tick.started.push({
    ...summaryWork(work),
    target: key,
    agent_id: agentId,
    ...(warning === undefined ? {} : { warning }),
  });
  return undefined;
}

/**
 * Why the ready work was not launched, or undefined once it is: its target chosen by the rules
 * (`targetChoice`), each candidate in turn asked to prepare the checkout until one has, and the
 * run started there; every candidate failing named with its reason.
 */
async function launched(tick: Tick, reads: RepositoryReads, work: LaunchedWork) {
  const choice = targetChoice(tick.targets, work);
  if (choice.kind === "skipped") return choice.reason;
  // Never here: a repository no target places is passed over before its work is read.
  if (choice.kind === "unplaced") return undefined;
  const { alias: key, remote, path, branch } = reads.repository;
  const failures: PreparationFailure[] = [];
  for (const target of choice.targets) {
    const preparation = await preparedOn(tick, target, { key, remote, path, branch });
    if (preparation.kind === "prepared") return launchedOn(tick, reads, work, target, preparation);
    failures.push({ key: target, kind: preparation.kind, reason: preparation.reason });
  }
  return SKIPS.unprepared(failures);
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

const ascending = (numbers: readonly number[]) => [...numbers].sort((a, b) => a - b);

/** Whether any target places `repository`: one no target places is not dispatched. */
const placedAnywhere = (tick: Tick, repository: DispatchRepository) =>
  tick.targets.some(({ repositories }) => repositories.includes(repository.alias));

async function repositoryTick(tick: Tick, repository: DispatchRepository) {
  if (!placedAnywhere(tick, repository)) return;
  const { system, run } = tick;
  const alias = repository.alias;
  const failedAdoption = await adoptionRefusal(system, run, repository);
  if (failedAdoption !== undefined) {
    tick.skipped.push({ repository: alias, reason: SKIPS.adoption(failedAdoption) });
    return;
  }
  const repo = slug(repository.remote);
  const work = await readyWork(run, repo);
  if (work.epics.length === 0 && work.issues.length === 0) return;
  const prList = ["gh", "pr", "list", "--repo", repo, "--state", "open", "--limit", "1000"];
  const prs = pullRequests(await json(run, [...prList, "--json", "number,title,body,headRefName"]));
  const reads = { repository, repo, prs, dependencies: new Map<number, string>() };
  for (const epic of ascending(work.epics)) await epicTick(tick, reads, epic);
  for (const issue of ascending(work.issues)) await issueTick(tick, reads, issue);
}

/** The active projection's schedule for `host`, from the declared directory; or a failure. */
async function activeDispatch(system: ApplySystem, caller: DispatchCaller, host: string) {
  const parsed = parseDispatchProjection(
    await readFile(join(system.root, DISPATCH_PROJECTION_PATH), "utf8"),
  );
  if (!parsed.ok) throw new Error("invalid dispatch projection");
  // Its lanes are left unread: each target's are the foreman's configuration's.
  // TODO(re-evaluate when phase 6 removes the dispatch projection's trigger): drop lanes from the dispatch projection
  const { hostname, requested, active, schedule } = parsed.projection;
  if (hostname !== host || !requested || !active) throw new Error(NOT_ACTIVE);
  // The parser refuses a requested projection without it; this only narrows the type.
  if (schedule === null) throw new Error("dispatch schedule settings are missing");
  if ((await resolved(caller.cwd())) !== (await resolved(join(system.root, schedule.cwd))))
    throw new Error(`run from the declared dispatch directory: ${schedule.cwd}`);
  return { schedule };
}

/**
 * The foreman's configuration on `host`: missing or invalid a failure, never a default, and one
 * placing the foreman on another host refused.
 */
async function foremanConfiguration(
  system: ApplySystem,
  host: string,
): Promise<ForemanConfiguration> {
  const read = await readForemanConfiguration(system);
  if (!read.ok) throw new Error(read.reason);
  const { configuration } = read;
  if (ownHostname(configuration) !== host) throw new Error(ANOTHER_HOST);
  return configuration;
}

/** Why a configuration placing the foreman on another host is refused. */
const ANOTHER_HOST = "the foreman's configuration is for another host";

/** The hostname of the target the configuration places the foreman on. */
const ownHostname = (configuration: ForemanConfiguration) =>
  configuration.targets.find(({ key }) => key === configuration.host_key)?.hostname;

/**
 * Takes the dispatch lock, created if missing, and the Python dispatcher's while Paseo's home is
 * there, never waiting; undefined, with neither held, when another tick holds either.
 */
async function dispatchLocks(system: ApplySystem): Promise<readonly HeldLock[] | undefined> {
  const path = join(system.root, DISPATCH_LOCK);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const held = await system.lock(path);
  if (held === undefined) return undefined;
  try {
    // TODO(re-evaluate when no worker runs a release from before #142): take only DISPATCH_LOCK
    const retired = join(system.root, RETIRED_DISPATCH_LOCK);
    if (!(await isDirectory(dirname(retired)))) return [held];
    const retiredHeld = await system.lock(retired);
    if (retiredHeld === undefined) {
      held.release();
      return undefined;
    }
    return [held, retiredHeld];
  } catch (error) {
    held.release();
    throw error;
  }
}

/** The worker's host, as its manifest and projection name it: its hostname up to the first dot. */
const hostOf = (system: ApplySystem) => system.hostname().split(".")[0] ?? "";

/** What a tick launches each run with: its provider, model and mode. */
interface LaunchSettings {
  readonly provider: string;
  readonly model: string;
  readonly mode: string;
}

/** What one tick runs with once its gates passed: its host, configuration and launch settings. */
interface TickInput {
  readonly host: string;
  readonly configuration: ForemanConfiguration;
  readonly launch: LaunchSettings;
}

/**
 * The tick both entry points share, holding the dispatch locks it is given to its end: every
 * target read once, then each repository's work, and the summary across targets.
 */
async function tickAcross(
  system: ApplySystem,
  caller: DispatchCaller,
  ports: DispatchTargets,
  input: TickInput,
  held: readonly HeldLock[],
): Promise<TargetsDispatchSummary> {
  const { host, configuration, launch } = input;
  try {
    const reads = await readTargets(configuration.targets, {
      budgetMs: READ_BUDGET_MS,
      clock: ports.clock,
      targetOf: (target) => ports.targetOf(target, TARGET_BUDGET_MS),
    });
    const tick: Tick = {
      ...{ system, run: asCaller(system, caller), factory: configuration.factory_id, launch },
      configured: new Map(configuration.targets.map((target) => [target.key, target])),
      ...{ ports, considered: [], skipped: [], started: [], targets: tickTargets(reads) },
    };
    for (const repository of configuration.repositories)
      await repositoryTick(tick, asDispatched(repository));
    return targetsDispatchSummary(host, tick.targets, tick);
  } finally {
    for (const lock of held) lock.release();
  }
}

/**
 * `host dispatch run`'s tick: the foreman's configuration, the active projection's schedule for
 * its launch settings, run from its declared directory; a held lock fails it.
 */
async function dispatchTick(
  system: ApplySystem,
  caller: DispatchCaller,
  ports: DispatchTargets,
): Promise<TargetsDispatchSummary> {
  const host = hostOf(system);
  const configuration = await foremanConfiguration(system, host);
  const { schedule } = await activeDispatch(system, caller, host);
  const held = await dispatchLocks(system);
  if (held === undefined) throw new Error(LOCK_HELD);
  return tickAcross(system, caller, ports, { host, configuration, launch: schedule }, held);
}

/**
 * Whether the persisted projection is this host's, requested and active: none, or one not, skips
 * the tick; one there that cannot be read or is invalid fails it.
 */
async function foremanProjection(system: ApplySystem, host: string): Promise<void> {
  let text: string;
  try {
    text = await readFile(join(system.root, DISPATCH_PROJECTION_PATH), "utf8");
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT") throw new NotToTick(NOT_ACTIVE);
    throw new Error(`${DISPATCH_PROJECTION_PATH} could not be read (${code})`);
  }
  const parsed = parseDispatchProjection(text);
  if (!parsed.ok) throw new Error("invalid dispatch projection");
  const { hostname, requested, active } = parsed.projection;
  if (hostname !== host || !requested || !active) throw new NotToTick(NOT_ACTIVE);
}

/** The words joining `names`: `a`, `a and b`, `a, b and c`. */
const listed = (names: readonly string[]) =>
  names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

/** The launch settings the foreman's configuration declares, each needed, none defaulted. */
function launchSettings(configuration: ForemanConfiguration): LaunchSettings {
  const { provider, model, mode } = configuration.dispatch;
  if (provider !== undefined && model !== undefined && mode !== undefined)
    return { provider, model, mode };
  const lacking = Object.entries({ provider, model, mode }).flatMap(([name, value]) =>
    value === undefined ? [name] : [],
  );
  throw new Error(`the foreman's dispatch settings lack ${listed(lacking)}`);
}

/**
 * `host foreman tick`'s tick: the foreman's configuration naming this host and the active
 * persisted projection, else skipped with why, though either document there but unreadable or
 * invalid fails it; its launch settings from the configuration, from any directory; the dispatch
 * locks taken without waiting, a held one skipping it.
 */
async function foremanTick(
  system: ApplySystem,
  caller: DispatchCaller,
  ports: DispatchTargets,
): Promise<TargetsDispatchSummary> {
  const host = hostOf(system);
  const read = await readForemanConfiguration(system);
  if (!read.ok) throw read.missing ? new NotToTick(read.reason) : new Error(read.reason);
  const { configuration } = read;
  if (ownHostname(configuration) !== host) throw new NotToTick(ANOTHER_HOST);
  await foremanProjection(system, host);
  const launch = launchSettings(configuration);
  const held = await dispatchLocks(system);
  if (held === undefined) throw new NotToTick(LOCK_HELD);
  return tickAcross(system, caller, ports, { host, configuration, launch }, held);
}

/** How the foreman's tick ended: dispatched with its summary, skipped or failed with why. */
async function foremanOutcome(
  system: ApplySystem,
  caller: DispatchCaller,
  ports: DispatchTargets,
): Promise<TickEnd> {
  try {
    return { outcome: "dispatched", summary: await foremanTick(system, caller, ports) };
  } catch (error) {
    const { reason } = failed(error);
    return error instanceof NotToTick
      ? { outcome: "skipped", reason }
      : { outcome: "failed", reason };
  }
}

/**
 * Writes the last tick into the tick service's state directory whole or not at all, readable by
 * all (`writeReadableFile`). Why not, or undefined once written.
 */
async function recordTick(system: ApplySystem, tick: LastTick): Promise<string | undefined> {
  try {
    await writeReadableFile(join(system.root, LAST_TICK), lastTickJson(tick));
    return undefined;
  } catch (error) {
    return `last-tick.json could not be written (${errorCode(error)})`;
  }
}

async function adoptionOnly(system: ApplySystem, caller: DispatchCaller) {
  const configuration = await foremanConfiguration(system, hostOf(system));
  const repositories = configuration.repositories.map(asDispatched);
  return adoptionReport(system, asCaller(system, caller), repositories);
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
 * The dispatcher on `system`, run by `caller` as `factory`. `ports` reach every target: the host's
 * through the one selection point (`hostTargets`) on the system's clock; tests give fakes.
 */
export function workerDispatcher(
  system: ApplySystem,
  caller: DispatchCaller,
  ports: DispatchTargets = { targetOf: hostTargets(system.run), clock: systemClock },
): HostDispatcher {
  return {
    async runDispatch(adoption) {
      // As `host agents`: the CLI refuses root for its words, this for the files a tick creates
      // in factory's state and checkouts, which as root would become root's.
      if (system.isRoot()) return { kind: "failed", reason: "run as root" };
      try {
        if (adoption) return { kind: "adoption", report: await adoptionOnly(system, caller) };
        return { kind: "dispatched", summary: await dispatchTick(system, caller, ports) };
      } catch (error) {
        return failed(error);
      }
    },
    async runForemanTick() {
      const started = system.now().toISOString();
      // As a tick run as root would make factory's files root's, so would its record.
      if (system.isRoot())
        return {
          tick: { started, finished: started, outcome: "failed", reason: "run as root" },
          unrecorded: "a tick run as root is not recorded",
        };
      const ended = await foremanOutcome(system, caller, ports);
      const tick: LastTick = { started, finished: system.now().toISOString(), ...ended };
      const unrecorded = await recordTick(system, tick);
      return unrecorded === undefined ? { tick } : { tick, unrecorded };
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
