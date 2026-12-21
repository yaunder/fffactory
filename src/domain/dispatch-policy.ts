/**
 * Dispatch policy (`docs/specs/dispatch.md` §The dispatcher, §Capacity, §Choosing a target, §The
 * pickup comment): the pure rules the worker's dispatcher (`host/dispatcher.ts`) applies to what it
 * observed: which repositories it considers, which issues are standalone work, when an epic or an
 * issue is ready, its lanes and the slots taken in each, the target work launches on among every
 * target read, what a launch is named and asked to do, the comment that says a launch picked up its
 * work and holds it, and the summary it prints. Its expressions are the Python dispatcher's it
 * replaces, but for every `#N` a `Depends on` line names, not only its first, so readiness is
 * otherwise unchanged by the port for the ASCII, LF or CRLF text GitHub's markers are written in.
 */
import { workerActivity } from "./control-plane";
import type { HostKey } from "./instance";
import { array, type Fields, Invalid, record } from "./protocol-fields";
import {
  inLane,
  type Lane,
  type LaunchedWork,
  laneOf,
  launchedFor,
  type Run,
  WORK_KINDS,
  type WorkerRuns,
  type WorkKind,
} from "./run";

/**
 * A count for each lane, as the summary prints it for each target: its slots (`cap`, the target's
 * `hosts[].lanes` the foreman's configuration carries), or the dispatched runs taking them.
 */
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

/**
 * An open pull request: its number, title and body, which name the tasks it holds, and its head
 * branch, URL, author's login (none for a deleted account) and whether it is a draft, which a skip
 * it holds names. Whether its head is in another repository, a fork's (`crossRepository`), only
 * when gh was asked and said a boolean: a branch's name alone does not say whose it is.
 */
export interface PullRequest {
  readonly number: number;
  readonly title: string;
  readonly body: string;
  readonly branch: string;
  readonly url: string;
  readonly author: string;
  readonly draft: boolean;
  readonly crossRepository?: boolean;
}

/**
 * `gh pr list` of `repo`'s (`owner/name`) open pull requests with `fields`, as the tick and the
 * foreman both ask it: up to 1000, gh's own order.
 */
export const openPullRequestList = (repo: string, fields: string): readonly string[] => [
  ...["gh", "pr", "list", "--repo", repo, "--state", "open", "--limit", "1000"],
  ...["--json", fields],
];

/** A text field as the Python dispatcher's `value or ""` read it. */
const textOf = (value: unknown) => (typeof value === "string" ? value : "");

/** An author's login as gh reports it; none for a deleted account's, which it reports as null. */
export const authorLogin = (author: unknown): string =>
  typeof author === "object" && author !== null
    ? textOf((author as { login?: unknown }).login)
    : "";

/** `isCrossRepository` as gh said it, a boolean, or left out: never guessed either way. */
const crossRepositoryOf = (value: unknown) =>
  typeof value === "boolean" ? { crossRepository: value } : {};

/**
 * gh's open pull request list, parsed JSON: each one's number, required, its texts as given or
 * none (a body not asked for among them), its head branch, its author's login, draft only when
 * `true`, and whether its head is in another repository only when gh said a boolean (left out when
 * not asked for). Anything else malformed throws `Invalid`, naming what, never quoting it.
 */
export function readPullRequests(value: unknown): readonly PullRequest[] {
  if (!Array.isArray(value)) throw new Invalid("the pull request list is not a list");
  return value.map((pr) => {
    if (typeof pr !== "object" || pr === null || Array.isArray(pr))
      throw new Invalid("a pull request is not an object");
    const fields = pr as Fields;
    if (!Number.isSafeInteger(fields.number)) throw new Invalid("a pull request has no number");
    return {
      number: fields.number as number,
      title: textOf(fields.title),
      body: textOf(fields.body),
      branch: textOf(fields.headRefName),
      url: textOf(fields.url),
      author: authorLogin(fields.author),
      draft: fields.isDraft === true,
      ...crossRepositoryOf(fields.isCrossRepository),
    };
  });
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

/**
 * What holds skipped work, when its skip names one (`docs/specs/dispatch.md` §The dispatcher): the
 * open pull request naming its task, the run dispatch launched for it, or its epic's remote branch.
 */
export type Blocker =
  | {
      readonly kind: "pull_request";
      readonly number: number;
      readonly branch: string;
      readonly url: string;
      readonly author: string;
      readonly draft: boolean;
    }
  | { readonly kind: "run"; readonly target: HostKey; readonly agent_id: string }
  | { readonly kind: "branch"; readonly branch: string };

/** Why work was skipped, its words, and what holds it when the skip names one. */
export interface Skip {
  readonly reason: string;
  readonly blocker?: Blocker;
}

/**
 * The skip of an open pull request naming `task` (`pullRequestFor`), that pull request its
 * blocker; undefined when none names it.
 */
export function openPullRequestSkip(task: number, prs: readonly PullRequest[]): Skip | undefined {
  const pr = pullRequestFor(task, prs);
  if (pr === undefined) return undefined;
  const { number, branch, url, author, draft } = pr;
  return {
    reason: SKIPS.openPullRequest(task, number),
    blocker: { kind: "pull_request", number, branch, url, author, draft },
  };
}

/** The skip of an epic whose remote `epic/N` branch exists, that branch its blocker. */
export const branchExistsSkip = (epic: number): Skip => ({
  reason: SKIPS.branchExists(epic),
  blocker: { kind: "branch", branch: epicBranch(epic) },
});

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

/**
 * Whether `running` dispatched runs leave `lane` no slot of its configured `slots`: a lane with 0
 * slots is always full.
 */
export const capacityReached = (lane: Lane, running: number, slots: PerLane) =>
  running >= slots[lane];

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
  /**
   * A target placing the work's repository could not be read: a run there cannot be ruled out.
   * One not placing it skips nothing (`targetChoice`).
   */
  targetUnknown: (key: HostKey) => `a target placing the repository could not be read: ${key}`,
  /** Every candidate tried, in order, refused or unknown, each with its reason. */
  unprepared: (failures: readonly PreparationFailure[]) =>
    `no target prepared the checkout: ${failures
      .map(({ key, kind, reason }) => `${key} ${kind}: ${reason}`)
      .join("; ")}`,
  /** A run the prepared target did not start: no other target is tried (it may still start). */
  notStarted: (kind: WorkKind, key: HostKey, reason: string) =>
    `the ${kind}'s run could not be started on ${key}: ${reason}`,
  adoption: (error: string) => `FFFlow adoption check failed: ${error}`,
  pickedUp: "picked up by dispatch",
} as const;

/** A candidate whose preparation refused, or whose answer could not be had, with why. */
export interface PreparationFailure {
  readonly key: HostKey;
  readonly kind: "refused" | "unknown";
  readonly reason: string;
}

/**
 * A dispatch target as the tick chooses among them: its key, each lane's slots, and the keys of
 * the repositories it places, none when absent. The foreman's configured target is one.
 */
export interface SlotTarget {
  readonly key: HostKey;
  readonly lanes: PerLane;
  readonly repositories?: readonly string[];
}

/** A target and its runs as the tick read them, listed or unknown: the foreman's `TargetRead`. */
export interface TargetRunsRead {
  readonly target: SlotTarget;
  readonly runs: WorkerRuns;
}

/**
 * A target in the tick, in `hosts[]` order: listed, with its slots (`cap`), those its runs took
 * when read (`running`), those taken once the tick's launches took theirs (`running_after`) and
 * its runs for the duplicate check; or unknown with its reason, offering no slot.
 */
export type TickTarget =
  | {
      readonly kind: "listed";
      readonly key: HostKey;
      readonly repositories: readonly string[];
      readonly cap: PerLane;
      readonly running: PerLane;
      readonly running_after: PerLane;
      readonly runs: readonly Run[];
    }
  | {
      readonly kind: "unknown";
      readonly key: HostKey;
      readonly repositories: readonly string[];
      readonly reason: string;
    };

export type TickTargets = readonly TickTarget[];

/** A count for each lane, `count` asked for each. */
export const perLane = (count: (lane: Lane) => number): PerLane =>
  Object.fromEntries(WORK_KINDS.map((lane) => [lane, count(lane)])) as Record<Lane, number>;

/** Every target as the tick starts: each listed one's lanes counted from its own runs. */
export function tickTargets(reads: readonly TargetRunsRead[]): TickTargets {
  return reads.map(({ target, runs }): TickTarget => {
    const { key } = target;
    const repositories = target.repositories ?? [];
    if (runs.kind === "unknown") return { kind: "unknown", key, repositories, reason: runs.reason };
    const running = perLane((lane) => busyDispatched(runs.runs, lane));
    return {
      kind: "listed",
      key,
      repositories,
      cap: perLane((lane) => target.lanes[lane]),
      running,
      running_after: running,
      runs: runs.runs,
    };
  });
}

/**
 * `targets` once a run launched on `key` took a slot in `lane`, so the next choice sees it. Only
 * a listed target takes one; any other key is a caller's error.
 */
export function takeSlot(targets: TickTargets, key: HostKey, lane: Lane): TickTargets {
  if (!targets.some((target) => target.kind === "listed" && target.key === key))
    throw new Error(`no listed target ${key} to take a slot on`);
  return targets.map((target) =>
    target.kind === "listed" && target.key === key
      ? {
          ...target,
          running_after: { ...target.running_after, [lane]: target.running_after[lane] + 1 },
        }
      : target,
  );
}

/**
 * Where work may launch: its candidates, in the order to try them; skipped with why; or
 * `unplaced`, its repository placed on no target, which is no skip: it is not dispatched.
 */
export type TargetChoice =
  | { readonly kind: "candidates"; readonly targets: readonly HostKey[] }
  | ({ readonly kind: "skipped" } & Skip)
  | { readonly kind: "unplaced" };

/**
 * The run dispatch launched for `work` that holds it, as a blocker: the first on the first listed
 * target with one, in `hosts[]` order, or undefined when none does.
 */
function heldBy(targets: TickTargets, work: LaunchedWork): Blocker | undefined {
  for (const target of targets) {
    if (target.kind !== "listed") continue;
    const [run] = launchedFor(target.runs, work);
    if (run !== undefined) return { kind: "run", target: target.key, agent_id: run.id };
  }
  return undefined;
}

/**
 * The targets `work` may launch on (`docs/specs/dispatch.md` §Choosing a target). A target
 * placing its repository that could not be read skips it, first; an unknown target not placing
 * it rules out nothing, so a run there (its placement changed since launch) is held only by the
 * pickup marker and, for an epic, the remote `epic/N` branch. Then, with no listed target
 * placing it with a free slot in its lane, its lane's full words; then a run launched for it on
 * any listed target, placing it or not, finished or not, holds it, the first such run its
 * blocker (`heldBy`). Otherwise the candidates, by most free slots in the lane, ties in `hosts[]`
 * order.
 */
export function targetChoice(targets: TickTargets, work: LaunchedWork): TargetChoice {
  const placing = targets.filter(({ repositories }) => repositories.includes(work.repository));
  if (placing.length === 0) return { kind: "unplaced" };
  const unread = placing.find((target) => target.kind === "unknown");
  if (unread !== undefined) return { kind: "skipped", reason: SKIPS.targetUnknown(unread.key) };
  const lane = laneOf(work);
  const free = placing
    .flatMap((target) => (target.kind === "listed" ? [target] : []))
    .filter(({ running_after, cap }) => !capacityReached(lane, running_after[lane], cap))
    .map(({ key, running_after, cap }) => ({ key, free: cap[lane] - running_after[lane] }));
  if (free.length === 0) return { kind: "skipped", reason: SKIPS.laneFull[lane] };
  const held = heldBy(targets, work);
  if (held !== undefined) return { kind: "skipped", reason: SKIPS.dispatched, blocker: held };
  return {
    kind: "candidates",
    targets: free.sort((a, b) => b.free - a.free).map(({ key }) => key),
  };
}

/** A launch's pickup, as its comment names it. */
export interface Pickup {
  readonly work: LaunchedWork;
  /** The factory's ID. */
  readonly factory: string;
  /** The host key of the target the run was launched on. */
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

/**
 * Skipped work as the summary lists it: a repository's, its reason alone, or a work item's, its
 * reason and, when its skip names one, its blocker.
 */
export type Skipped =
  | { readonly repository: string; readonly reason: string }
  | (SummaryWork & Skip);

export type Started = SummaryWork & {
  readonly agent_id: string;
  /** Present only when its pickup comment was not posted (`pickupCommentFailed`). */
  readonly warning?: string;
};

/** A count for each lane of each listed target, by its key, in `hosts[]` order. */
export type PerTarget = Readonly<Record<string, PerLane>>;

/** A run started on a target, which it names. */
export type TargetStarted = Started & { readonly target: HostKey };

/**
 * What one tick across targets considered, skipped and started, as it prints it: each listed
 * target's slots by lane, and every target it could not read with its reason.
 */
export interface TargetsDispatchSummary {
  readonly host: string;
  readonly cap: PerTarget;
  readonly running: PerTarget;
  readonly unknown: readonly { readonly key: HostKey; readonly reason: string }[];
  readonly considered: readonly SummaryWork[];
  readonly skipped: readonly Skipped[];
  readonly started: readonly TargetStarted[];
  readonly running_after: PerTarget;
}

/** The tick's work, as its summary lists it. */
export type TickWork = Pick<TargetsDispatchSummary, "considered" | "skipped" | "started">;

/** The summary of a tick on `host` across `targets`, as they stand once its launches took theirs. */
export function targetsDispatchSummary(
  host: string,
  targets: TickTargets,
  work: TickWork,
): TargetsDispatchSummary {
  const listed = targets.flatMap((target) => (target.kind === "listed" ? [target] : []));
  const per = (count: (target: (typeof listed)[number]) => PerLane): PerTarget =>
    Object.fromEntries(listed.map((target) => [target.key, count(target)]));
  return {
    host,
    cap: per(({ cap }) => cap),
    running: per(({ running }) => running),
    unknown: targets.flatMap((target) =>
      target.kind === "unknown" ? [{ key: target.key, reason: target.reason }] : [],
    ),
    considered: work.considered,
    skipped: work.skipped,
    started: work.started,
    running_after: per(({ running_after }) => running_after),
  };
}

/** The FFFlow adoption check's report over the foreman's repositories (`rootAdoption`). */
export interface AdoptionReport {
  readonly adoption: "passed" | "failed";
  readonly failed_repositories: readonly string[];
}

const json = (value: unknown) => JSON.stringify(value, null, 2);

export const dispatchSummaryJson = (summary: TargetsDispatchSummary) => json(summary);
