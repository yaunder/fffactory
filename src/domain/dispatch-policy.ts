/**
 * Dispatch policy (`docs/specs/dispatch.md` §The dispatcher, §Capacity, §The pickup comment): the
 * pure rules the worker's dispatcher (`host/dispatcher.ts`) applies to what it observed: which
 * repositories it considers, which issues are standalone work, when an epic or an issue is ready,
 * its lanes and the slots taken in each, what a launch is named and asked to do, the comment that
 * says a launch picked up its work and holds it, and the summary it prints. Its expressions are
 * the Python dispatcher's it replaces, but for every `#N` a `Depends on` line names, not only its
 * first, so readiness is otherwise unchanged by the port for the ASCII, LF or CRLF text GitHub's
 * markers are written in.
 */
import { workerActivity } from "./control-plane";
import { array, type Fields, Invalid, record } from "./protocol-fields";
import { inLane, type Lane, type LaunchedWork, type Run, type WorkKind } from "./run";

// TODO(re-evaluate when an operator needs another lane or more than one slot in one): declare lanes in factory.json
/**
 * A worker's dispatch lanes, each with how many dispatched runs it holds at a time: one epic and
 * one issue, so neither kind of work waits on the other.
 */
export const LANES: Readonly<Record<Lane, number>> = { epic: 1, issue: 1 };

/** A count for each lane, as the summary prints it. */
export type PerLane = Readonly<Record<Lane, number>>;

/** A tool's output, its surrounding whitespace stripped. */
export const toolText = (raw: string) => raw.trim();

const SLUG =
  /^(?:https?:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/|git:\/\/github\.com\/)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i;

/** The `owner/name` a GitHub remote names, lowercased; undefined for any other remote. */
export function githubSlug(remote: string): string | undefined {
  return SLUG.exec(remote)?.[1]?.toLowerCase();
}

/** A repository the worker's manifest places on it, by its alias. */
export interface DispatchRepository {
  readonly alias: string;
  readonly remote: string;
  /** Its checkout's path under the repository root. */
  readonly path: string;
  readonly branch: string;
}

export type DispatchRepositories =
  | { readonly ok: true; readonly repositories: readonly DispatchRepository[] }
  | { readonly ok: false; readonly reason: string };

function text(value: unknown, path: string): string {
  if (typeof value !== "string") throw new Invalid(`${path} is missing`);
  return value;
}

function repositoryOf(repositories: Fields, alias: string): DispatchRepository {
  if (!Object.hasOwn(repositories, alias)) throw new Invalid(`${alias} is missing`);
  const fields = record(repositories[alias], alias);
  const path = text(fields.path, `${alias}.path`);
  if (path === "" || path.startsWith("/")) throw new Invalid(`${alias}.path is not relative`);
  return {
    alias,
    remote: text(fields.remote, `${alias}.remote`),
    path,
    branch: text(fields.branch, `${alias}.branch`),
  };
}

/** The repositories every set `hosts[host]` names, sorted by alias. Throws `Invalid`. */
function placedOn(manifest: Fields, hosts: Fields, host: string) {
  const sets = record(manifest.repository_sets, "repository_sets");
  const aliases = new Set<string>();
  for (const set of array(record(hosts[host], host).repository_sets, host)) {
    if (typeof set !== "string" || !Object.hasOwn(sets, set)) throw new Invalid("a set is missing");
    for (const alias of array(sets[set], set)) aliases.add(text(alias, set));
  }
  const repositories = record(manifest.repositories, "repositories");
  return [...aliases].sort().map((alias) => repositoryOf(repositories, alias));
}

/**
 * The repositories the worker's repository manifest (its text) places on `host`, sorted by
 * alias, each with its remote, checkout path and branch; or why not.
 */
export function dispatchRepositories(manifestText: string, host: string): DispatchRepositories {
  let value: unknown;
  try {
    value = JSON.parse(manifestText);
  } catch {
    return { ok: false, reason: "the repository manifest is not JSON" };
  }
  try {
    const manifest = record(value, "the repository manifest");
    const hosts = record(manifest.hosts, "hosts");
    if (!Object.hasOwn(hosts, host))
      return { ok: false, reason: `host ${host} is absent from the deployed manifest` };
    return { ok: true, repositories: placedOn(manifest, hosts, host) };
  } catch (error) {
    if (error instanceof Invalid)
      return { ok: false, reason: "the repository manifest is invalid" };
    throw error;
  }
}

/** One of an epic's captured tasks, as the task list names it. */
export interface EpicTask {
  readonly number: number;
  readonly state: string;
}

/** A task's issue as read: its body, and each comment's body. */
export interface TaskIssue {
  readonly body: string;
  readonly comments: readonly string[];
}

/** An open pull request: its number, title and body. */
export interface PullRequest {
  readonly number: number;
  readonly title: string;
  readonly body: string;
}

/** A state GitHub reports, regardless of case. */
export const isOpen = (state: string) => state.toUpperCase() === "OPEN";
export const isClosed = (state: string) => state.toUpperCase() === "CLOSED";

/** An epic's task label, `epic-N`, or any label read as one. */
const EPIC_LABEL = /^epic-/i;

/**
 * Whether an issue, by its labels, is standalone work dispatch may launch with `work-issue`:
 * `ready` and `ffflow-task`, but no epic's (`epic-*`) and no epic itself (`ffflow-epic`). Labels
 * are compared regardless of case, as GitHub names them.
 */
export function standaloneIssue(labels: readonly string[]): boolean {
  const named = new Set(labels.map((label) => label.toLowerCase()));
  return (
    named.has("ready") &&
    named.has("ffflow-task") &&
    !named.has("ffflow-epic") &&
    !labels.some((label) => EPIC_LABEL.test(label))
  );
}

/** `Depends on: #N` at a line's start, with the rest of its line. */
const DEPENDS = /^\s*(?:[-*]\s*)?Depends on:?\s*(#\d+\b.*)/gim;

/** Each `#N` on a `Depends on` line, not running into a word character either side. */
const DEPENDENCY = /(?<!\w)#(\d+)\b/g;

/**
 * The issues a task's body and comments say it depends on, every `#N` on a `Depends on` line,
 * that are not tasks of its own epic, in ascending order: each must be closed for the epic to be
 * ready. A standalone issue has no siblings: every issue it depends on must be closed.
 */
export function externalDependencies(
  issue: TaskIssue,
  epicTasks: ReadonlySet<number>,
): readonly number[] {
  const text = [issue.body, ...issue.comments].join("\n");
  const numbers = new Set(
    [...text.matchAll(DEPENDS)].flatMap((line) =>
      [...(line[1] ?? "").matchAll(DEPENDENCY)].map((match) => Number(match[1])),
    ),
  );
  return [...numbers].filter((number) => !epicTasks.has(number)).sort((a, b) => a - b);
}

/** The first open pull request whose title or body names `#task`, its exact number. */
export function pullRequestFor(task: number, prs: readonly PullRequest[]): PullRequest | undefined {
  const marker = new RegExp(`(?<!\\d)#${task}(?!\\d)`);
  return prs.find((pr) => marker.test(`${pr.title}\n${pr.body}`));
}

/** The branch FFFlow's `work-epic` works an epic on; its existence on the remote holds the epic. */
export const epicBranch = (epic: number) => `epic/${epic}`;

const pad = (value: number) => String(value).padStart(2, "0");

/** A launch's attempt stamp: `now` in UTC, `YYYYMMDDTHHMMSSZ`. */
export function dispatchStamp(now: Date): string {
  const date = `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}`;
  return `${date}T${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}Z`;
}

/** The branch a launch's fresh workspace starts on: its work's kind and number, and its stamp. */
export const dispatchBranch = (kind: WorkKind, item: number, stamp: string) =>
  `dispatch/${kind}-${item}-${stamp}`;

/** The work branch dispatch names for an issue without a `Branch:` line of its own. */
export const issueBranch = (issue: number) => `issue/${issue}`;

/**
 * The launch's workflow invocation: FFFlow's `work-epic` on the epic, its branch made from the
 * repository's declared remote branch `base`, where work-epic would otherwise make it from
 * `origin/<branches.trunk>` (default `main`), FFFlow 0.5.0's branch model.
 */
// TODO(re-evaluate when a dispatched repository's declared branch differs from its
// branches.pr_base): epic/N then starts from origin/BRANCH but its PR targets pr_base.
// Skip such an epic with a reason at the adoption check, or pass the branch as work-epic's
// start once FFFlow offers a start-only option (--base marks the epic stacked).
export const workEpicInvocation = (epic: number, base: string) =>
  `/fff:work-epic ${epic}\n\n` +
  "This fresh worktree starts on a dispatch branch; create " +
  `${epicBranch(epic)} from ${base} here as work-epic requires.`;

/**
 * The launch's workflow invocation for a standalone issue: FFFlow's `work-issue` on it, its work
 * branch (the issue's `Branch:` line, or `issue/N` without one) made from the repository's
 * declared remote branch `base`, where work-issue would otherwise make it from the current HEAD
 * or, with `branches` configured, from `origin/<branches.trunk>`, FFFlow 0.5.0's branch model.
 * The pull request targets `branches.pr_base`, as an epic's does (`workEpicInvocation`'s TODO).
 */
// TODO(re-evaluate when FFFlow's integration surface covers work-issue): 0.5.0 promises only
// /fff:work-epic for unattended use; follow the surface's work-issue contract once it ships, and
// drop this prompt's branch instructions if the surface names the work branch itself.
export const workIssueInvocation = (issue: number, base: string) =>
  `/fff:work-issue ${issue}\n\n` +
  "This fresh worktree starts on a dispatch branch; create the issue's work branch from " +
  `${base} here, named by its Branch: line, or ${issueBranch(issue)} when it has none.`;

const INVOCATIONS: Readonly<Record<WorkKind, (item: number, base: string) => string>> = {
  epic: workEpicInvocation,
  issue: workIssueInvocation,
};

/** The invocation that launches `work`, by its kind, its branch made from `base`. */
export const invocationFor = (work: LaunchedWork, base: string) =>
  INVOCATIONS[work.kind](work.workItem, base);

/**
 * The slots taken in `lane`: its dispatched runs the busy rule counts. A run launched before
 * lanes counts in none.
 */
export function busyDispatched(runs: readonly Run[], lane: Lane): number {
  const activity = workerActivity({ kind: "listed", agents: inLane(runs, lane) });
  return activity.kind === "busy" ? activity.working + activity.needsInput : 0;
}

/** Whether `running` dispatched runs leave `lane` no slot. */
export const capacityReached = (lane: Lane, running: number) => running >= LANES[lane];

/** Why an epic or an issue, or a repository's work, were not launched. */
export const SKIPS = {
  noTasks: "no captured tasks",
  taskNotOpen: (task: number) => `task #${task} is not open`,
  openDependency: (task: number, dependency: number) =>
    `task #${task} has open external dependency #${dependency}`,
  openPullRequest: (task: number, pr: number) => `task #${task} has open PR #${pr}`,
  branchExists: (epic: number) => `remote branch ${epicBranch(epic)} already exists`,
  /** A full lane skips only its own kind of work; the epic lane's words are the Python's. */
  laneFull: { epic: "host cap reached", issue: "issue lane full" } satisfies Record<Lane, string>,
  dispatched: "existing dispatched agent",
  adoption: (error: string) => `FFFlow adoption check failed: ${error}`,
  pickedUp: "picked up by dispatch",
} as const;

/** A launch's pickup, as its comment names it. */
export interface Pickup {
  readonly work: LaunchedWork;
  /** The factory's ID. */
  readonly factory: string;
  /** The worker's host key. */
  readonly worker: string;
  /** The started run's agent, by the backend's ID for it. */
  readonly agentId: string;
  readonly launchedAt: Date;
}

/** The hidden marker's name: `<!-- fffactory:dispatched key=value ... -->`. */
const PICKUP_MARKER = "fffactory:dispatched";
const MARKED = new RegExp(`<!-- ${PICKUP_MARKER}(?: \\S+)* -->`);

/** A marker value with whitespace, `%`, `<` and `>` percent-encoded: never a separator or `-->`. */
const markerValue = (value: string) => value.replace(/[%\s<>]/gu, encodeURIComponent);

/** `now` in UTC to the second, `YYYY-MM-DDTHH:MM:SSZ`. */
const utcSecond = (now: Date) => now.toISOString().replace(/\.\d+Z$/, "Z");

/**
 * The comment dispatch posts on the work's issue once its run started: what picked it up, where,
 * and when, then its hidden marker, each value percent-encoded so the marker stays one HTML
 * comment and parses as space-separated `key=value` pairs, decoded with `decodeURIComponent`.
 */
export function pickupComment(pickup: Pickup): string {
  const { work, factory, worker, agentId } = pickup;
  const launchedAt = utcSecond(pickup.launchedAt);
  const fields = {
    ...{ kind: work.kind, repository: work.repository, work_item: String(work.workItem) },
    ...{ factory, worker, agent: agentId, launched_at: launchedAt },
  };
  const marker = Object.entries(fields)
    .map(([key, value]) => `${key}=${markerValue(value)}`)
    .join(" ");
  return [
    `Dispatch picked up this ${work.kind}.`,
    "",
    `- Factory: \`${factory}\``,
    `- Worker: \`${worker}\``,
    `- Agent: \`${agentId}\``,
    `- Launched: ${launchedAt}`,
    "",
    "Dispatch will not launch it again while this comment stands. Delete it to let dispatch " +
      `pick the ${work.kind} up again.`,
    "",
    `<!-- ${PICKUP_MARKER} ${marker} -->`,
  ].join("\n");
}

/**
 * Whether a comment holds its work: it carries the pickup marker and dispatch's own GitHub login
 * wrote it, logins compared regardless of case. Another author's marker never holds.
 */
export const isPickupMarker = (body: string, author: string, login: string): boolean =>
  login !== "" && author.toLowerCase() === login.toLowerCase() && MARKED.test(body);

/** Why a started run's pickup comment was not posted, as its summary says. */
export const pickupCommentFailed = (error: string) => `pickup comment failed: ${error}`;

/** A work item as the summary names it: its repository, then `epic: N` or `issue: N`. */
export type SummaryWork =
  | { readonly repository: string; readonly epic: number }
  | { readonly repository: string; readonly issue: number };

/** `work` as the summary names it. */
export const summaryWork = (work: LaunchedWork): SummaryWork =>
  work.kind === "epic"
    ? { repository: work.repository, epic: work.workItem }
    : { repository: work.repository, issue: work.workItem };

export type Skipped =
  | { readonly repository: string; readonly reason: string }
  | (SummaryWork & { readonly reason: string });

export type Started = SummaryWork & {
  readonly agent_id: string;
  /** Present only when its pickup comment was not posted (`pickupCommentFailed`). */
  readonly warning?: string;
};

/** What one tick considered, skipped and started, as it prints it, its slots by lane. */
export interface DispatchSummary {
  readonly host: string;
  readonly cap: PerLane;
  readonly running: PerLane;
  readonly considered: readonly SummaryWork[];
  readonly skipped: readonly Skipped[];
  readonly started: readonly Started[];
  readonly running_after: PerLane;
}

/** The adoption-only run's report. */
export interface AdoptionReport {
  readonly adoption: "passed" | "failed";
  readonly failed_repositories: readonly string[];
}

const json = (value: unknown) => JSON.stringify(value, null, 2);

export const dispatchSummaryJson = (summary: DispatchSummary) => json(summary);
export const adoptionReportJson = (report: AdoptionReport) => json(report);
