/**
 * Runs on the worker's execution backend (`docs/specs/execution-backend.md` §The run contract):
 * what starting one asks, what it answers, a run as the backend reports it in fffactory's states,
 * the launch identity's equality the duplicate check uses, its lane, where a run works and what a
 * waiting one waits on. No backend's flags, labels or statuses: the adapter translates them.
 */
import type { Agent, WorkerAgents } from "./control-plane";
import { printableBranch, printablePath } from "./work-inspection";

/** The kinds of work dispatch launches: an epic (`work-epic`), a standalone issue (`work-issue`). */
export const WORK_KINDS = ["epic", "issue"] as const;
export type WorkKind = (typeof WORK_KINDS)[number];

/** A dispatch lane (`docs/specs/dispatch.md` §Capacity): each kind of work has its own. */
export type Lane = WorkKind;

/**
 * The work a run is launched for: its kind, a placed repository, by its alias, and the work item
 * (the epic's or the issue's number).
 */
export interface LaunchedWork {
  readonly kind: WorkKind;
  readonly repository: string;
  readonly workItem: number;
}

/** A launch's identity: its work, and its attempt, the UTC stamp it was launched at. */
export interface LaunchIdentity extends LaunchedWork {
  readonly attempt: string;
}

/** The lane a launch runs in: its work's kind's own. */
export const laneOf = (work: LaunchedWork): Lane => work.kind;

/** Whether two launches are for the same work, whatever their attempts: the duplicate rule. */
export const sameWork = (a: LaunchedWork, b: LaunchedWork): boolean =>
  a.kind === b.kind && a.repository === b.repository && a.workItem === b.workItem;

/** The coding agent a run starts. */
export interface AgentSettings {
  readonly provider: string;
  readonly model: string;
  readonly mode: string;
}

/** What starting a run asks of the backend. */
export interface RunRequest {
  readonly launch: LaunchIdentity;
  /** The placed checkout's absolute path, which the run's fresh workspace is made from. */
  readonly checkout: string;
  /** The ref the run's new branch starts from (`origin/BRANCH`). */
  readonly base: string;
  /** The branch the fresh workspace starts on. */
  readonly branch: string;
  /** The workflow invocation: the agent's prompt. */
  readonly invocation: string;
  readonly agent: AgentSettings;
}

// TODO(re-evaluate when a caller reads a started run's workspace): add its path to RunHandle
/** A started run, by the backend's own ID for it. */
export interface RunHandle {
  readonly id: string;
}

/** How starting a run ended: its handle, or why not in fffactory's words. */
export type RunStart =
  | { readonly kind: "started"; readonly handle: RunHandle }
  | { readonly kind: "failed"; readonly reason: string };

/**
 * How acting on a run ended (`docs/specs/execution-backend.md` §Acting): `done`; `failed`, with
 * fffactory's reason, when the backend did not act, never having been asked or having refused;
 * or `unknown`, with fffactory's reason, when it was asked and its answer was not had in time.
 */
export type RunActOutcome =
  | { readonly kind: "done" }
  | { readonly kind: "failed"; readonly reason: string }
  | { readonly kind: "unknown"; readonly reason: string };

/**
 * An answer to a request a run waits on: allow it once, or deny it, with a message for the agent
 * if any. Never "allow always": no answer carries a rule for the backend to keep.
 */
export type PermissionAnswer =
  | { readonly decision: "allow" }
  | { readonly decision: "deny"; readonly message?: string };

/** What a waiting run waits on: a tool it asks to use, or a question it asks. */
export const PENDING_KINDS = ["tool", "question"] as const;
export type PendingKind = (typeof PENDING_KINDS)[number];

/**
 * A pending request's ID as its backend names it, so a later answer can name it back: printable
 * ASCII without blanks, at most 256 characters.
 */
const REQUEST_ID = /^[\x21-\x7e]{1,256}$/;

/** Whether `id` can be a pending request's ID; a run read with any other is unreadable. */
export const isRequestId = (id: string): boolean => REQUEST_ID.test(id);

/**
 * One request a run waits on a person for (`docs/specs/execution-backend.md` §Reading): its ID
 * (`isRequestId`), its kind, the tool's name (a question's too: the tool that asks it), its title
 * when it has one, and its detail when it has one: a tool's command (or the file, query or
 * address it acts on), a question's text and options.
 */
export interface PendingRequest {
  readonly id: string;
  readonly kind: PendingKind;
  readonly name: string;
  readonly title?: string;
  readonly detail?: string;
}

/**
 * Where a run works (`docs/specs/execution-backend.md` §Reading): the branch its workspace is on,
 * and, when reported, the branch that one was made from (`base`) and its project's root path.
 */
export interface RunWorkspace {
  readonly branch: string;
  readonly base?: string;
  readonly project?: string;
}

/** What a target reports of a run's workspace, any of it missing. */
export interface ReportedWorkspace {
  readonly branch?: string | null;
  readonly base?: string | null;
  readonly project?: string | null;
}

/**
 * A run's workspace from what its target reports: none without a branch safe to print
 * (`printableBranch`), never a guess; its base (`printableBranch`) and project (`printablePath`)
 * only when each is.
 */
export function runWorkspace(reported: ReportedWorkspace): RunWorkspace | undefined {
  const safe = (value: string | null | undefined, rule: (value: string) => string | null) =>
    value === undefined || value === null ? undefined : (rule(value) ?? undefined);
  const branch = safe(reported.branch, printableBranch);
  if (branch === undefined) return undefined;
  const base = safe(reported.base, printableBranch);
  const project = safe(reported.project, printablePath);
  return {
    branch,
    ...(base === undefined ? {} : { base }),
    ...(project === undefined ? {} : { project }),
  };
}

/**
 * A run the backend holds: its agent's ID and fffactory state, whether dispatch launched it, and
 * the work dispatch launched it for and the lane it launched it in when the backend reports them
 * (it always does for the runs asked for by their work, or by their lane). A run launched before
 * lanes has none. A run read from a remote target also says where it works (`workspace`) when
 * its target reports a branch, and in `needs_input` what it waits on (`waiting`); the worker's
 * own backend leaves both out.
 */
export interface Run extends Agent {
  readonly work?: LaunchedWork;
  readonly lane?: Lane;
  readonly workspace?: RunWorkspace;
  readonly waiting?: readonly PendingRequest[];
}

/** A worker's runs as its backend read them, or why they could not be read. */
export type WorkerRuns =
  | { readonly kind: "listed"; readonly runs: readonly Run[] }
  | { readonly kind: "unknown"; readonly reason: string };

/** The runs dispatch launched for `work`, in any state: an epic is never launched twice. */
export const launchedFor = (runs: readonly Run[], work: LaunchedWork): readonly Run[] =>
  runs.filter((run) => run.dispatched && run.work !== undefined && sameWork(run.work, work));

/** The runs dispatch launched in `lane`, in any state; one launched before lanes is in none. */
export const inLane = (runs: readonly Run[], lane: Lane): readonly Run[] =>
  runs.filter((run) => run.dispatched && run.lane === lane);

/** A worker's runs as its agents (`docs/specs/control-plane.md` §Agent states). */
export function workerAgents(runs: WorkerRuns): WorkerAgents {
  if (runs.kind === "unknown") return runs;
  return {
    kind: "listed",
    agents: runs.runs.map(({ id, state, dispatched }) => ({ id, state, dispatched })),
  };
}
