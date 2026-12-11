/**
 * The remote Paseo adapter (`docs/specs/execution-backend.md` §A remote target): one dispatch
 * target's runs, read by the foreman over the tailnet from that host's Paseo daemon with
 * `@getpaseo/client`, pinned to the Paseo the worker installs, a run started there as `paseo run`
 * starts one, and a repository's checkout prepared there by the target's own `host dispatch
 * prepare`, run in a Paseo terminal and read from its screen. The only code that names Paseo's
 * client package; its daemon's port is the operator-side adapter's (`PASEO_PORT`). It reads the
 * target's password by its reference at each call and holds it only in memory, for the one
 * connection it makes; no password, address, client output or terminal text but the document
 * reaches a result, and the client logs nothing. Paseo's statuses are translated by the local
 * adapter's one mapping (`paseoAgentState`), and a launch's labels named by it.
 */
import type {
  PaseoAgent,
  PaseoTerminalHandle,
  PaseoWorkspaceAgentCreateOptions,
  PaseoWorkspaceCreateOptions,
} from "@getpaseo/client";
import { AGENT_ID } from "../domain/control-plane";
import {
  parsePreparation,
  preparationCommand,
  type TargetPreparation,
} from "../domain/dispatch-preparation";
import type { ForemanTarget } from "../domain/host-projection";
import {
  isCheckoutPath,
  isRepositoryKey,
  type Repository,
  type SecretReference,
} from "../domain/instance";
import { placedCheckout } from "../domain/repository-registration";
import {
  type Lane,
  type LaunchedWork,
  type PendingRequest,
  type Run,
  type RunRequest,
  type RunStart,
  WORK_KINDS,
  type WorkerRuns,
} from "../domain/run";
import { PASEO_PORT } from "../infrastructure/paseo-control-plane";
import { type Clock, systemClock } from "./clock";
import type { DispatchTarget } from "./dispatch-target";
import {
  LAUNCH_LABEL,
  launchLabels,
  paseoAgentState,
  UNKNOWN_STATUS,
  WORK_ITEM_LABEL,
} from "./paseo-backend";
import type { SecretValue } from "./secret-value";

/**
 * A target's daemon: its tailnet hostname on Paseo's port, the operator-side adapter's
 * `PASEO_PORT`, the one apply's tailnet grant names (`ControlPlane.tailnetPort`).
 */
export const paseoDaemonUrl = (hostname: string): string => `ws://${hostname}:${PASEO_PORT}/ws`;

/** Reads a secret by its reference: the target's password, as `secret-value.ts` reads one. */
export type SecretReader = (reference: SecretReference) => Promise<SecretValue>;

export interface RemoteOptions {
  /** Every read and launch, the password's included, ends within this from when it starts. */
  readonly budgetMs: number;
  readonly secret: SecretReader;
  /** Where a target's daemon is, by its hostname: `paseoDaemonUrl` unless a test points elsewhere. */
  readonly daemonUrl?: (hostname: string) => string;
  /** The deadlines every call keeps: the system's unless a test gives one it expires itself. */
  readonly clock?: Clock;
  /** The wait between a preparation's polls: the system's unless a test gives its own. */
  readonly sleep?: (ms: number) => Promise<void>;
}

/**
 * A whole preparation, the password's read included, ends within this: the dispatcher's own
 * budget for preparing a checkout (`COMMAND_TIMEOUT_MS`).
 */
export const PREPARATION_BUDGET_MS = 15 * 60_000;
/** How often a preparation's terminal is read until its document shows. */
export const PREPARATION_POLL_MS = 1_000;
/**
 * The preparation's terminal's width. A terminal cuts its rows at its width and nothing marks a
 * cut (research §A command in a terminal), so the document must fit one row to be read. A
 * `prepared` one is its alias, a checkout path and `origin/BRANCH`, each bounded in practice by
 * Linux's 4096-byte `PATH_MAX`, so twice that fits it with room to spare; a refusal's reason is
 * a command's own error, which only an unusually long one outgrows. A wider document is never
 * read: it ends as no result document once the target's hold ends.
 */
export const PREPARATION_COLUMNS = 8_192;
/** Its height: the screen's usual; the document is its one line. */
const PREPARATION_ROWS = 24;
/** A kill ends within this, past the preparation's budget if need be, whatever it answers. */
const KILL_BUDGET_MS = 10_000;

/** Agents asked for in pages of Paseo's largest, as `paseo ls` asks. */
const PAGE_LIMIT = 200;
/** Every agent, background workspaces' too, newest first: `paseo ls --global --background`. */
const EVERY_AGENT = {
  filter: { includeBackground: true },
  sort: [{ key: "created_at" as const, direction: "desc" as const }],
};
/** The client may not log: what it would say can carry the daemon's address. */
const quiet = (): void => undefined;
const SILENT = { debug: quiet, info: quiet, warn: quiet, error: quiet };

const REASONS = {
  timedOut: "reading Paseo timed out",
  unreachable: "Paseo could not be reached",
  passwordRefused: "Paseo refused its password",
  connectionRefused: "Paseo refused the connection",
  invalid: "Paseo's agent list was invalid",
  unreadable: "Paseo's agent list could not be read",
  notReferenced: "Paseo password: it is not referenced",
  empty: "Paseo password: its secret is empty",
} as const;

/** A launch's own words; the connection's are a read's. */
const LAUNCH = {
  timedOut: "starting a Paseo run timed out",
  workspace: "Paseo could not create the run's workspace",
  agent: "Paseo created the run's workspace but could not start its agent",
  invalid: "Paseo's answer to the run was invalid",
} as const;

/** A preparation's own words; the connection's are a read's. */
const PREPARE = {
  malformed: "the repository to prepare is malformed",
  timedOut: "preparing the checkout timed out",
  projects: "Paseo's projects could not be read",
  unregistered: "no workspace: the checkout is not registered with Paseo",
  workspace: "no workspace: Paseo could not open the checkout's workspace",
  terminal: "Paseo could not start the preparation",
  unreadable: "Paseo could not read the preparation's terminal",
  noDocument: "no result document: the preparation ended without one",
} as const;

const unread = (reason: string): WorkerRuns => ({ kind: "unknown", reason });

/** Why a read or a launch ended before its answer, in fffactory's words. */
interface Failed {
  readonly failed: string;
}

const TIMED_OUT = Symbol("timed out");

/** A budget from now on `clock`: anything raced `within` it that outlasts it answers `TIMED_OUT`. */
function budget(ms: number, clock: Clock) {
  const deadline = clock(ms);
  const expired = deadline.expired.then((): typeof TIMED_OUT => TIMED_OUT);
  return {
    within: <T>(work: Promise<T>): Promise<T | typeof TIMED_OUT> => Promise.race([work, expired]),
    end: () => deadline.cancel(),
  };
}

type Within = ReturnType<typeof budget>["within"];
type Client = import("@getpaseo/client").PaseoClient;

const named = (error: unknown, name: string) => error instanceof Error && error.name === name;

/** Why connecting failed, in fffactory's words: never the client's message, which names the address. */
function connectFailure(error: unknown): string {
  if (named(error, "DaemonAuthenticationError")) return REASONS.passwordRefused;
  if (named(error, "DaemonHelloRejectedError")) return REASONS.connectionRefused;
  return REASONS.unreachable;
}

/** Why listing failed: an answer the client could not validate is invalid; anything else unread. */
function listFailure(error: unknown): string {
  const code = typeof error === "object" && error !== null ? Reflect.get(error, "code") : undefined;
  return code === "invalid_response" ? REASONS.invalid : REASONS.unreadable;
}

const WORK_ITEM = /^[1-9][0-9]{0,8}$/;

/** The work a dispatched run's labels name: its repository and exactly one numbered work item. */
function labelledWork(labels: Readonly<Record<string, string>>): LaunchedWork | undefined {
  const repository = labels[LAUNCH_LABEL.repository];
  const items = WORK_KINDS.filter((kind) => Object.hasOwn(labels, WORK_ITEM_LABEL[kind]));
  const [kind] = items;
  if (repository === undefined || repository === "" || kind === undefined || items.length !== 1)
    return undefined;
  const item = labels[WORK_ITEM_LABEL[kind]] ?? "";
  return WORK_ITEM.test(item) ? { kind, repository, workItem: Number(item) } : undefined;
}

function labelledLane(labels: Readonly<Record<string, string>>): Lane | undefined {
  const lane = labels[LAUNCH_LABEL.lane];
  return WORK_KINDS.find((kind) => kind === lane);
}

type Permission = PaseoAgent["pendingPermissions"][number];

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() !== "" ? value : undefined;

const fields = (value: unknown): Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : {};

/** A question's text and its options' labels: `Which colour? (Red / Blue)`, one line each. */
function questions(input: unknown): string | undefined {
  const asked = fields(input).questions;
  if (!Array.isArray(asked)) return undefined;
  const lines = asked.flatMap((value: unknown) => {
    const { question, options } = fields(value);
    const said = text(question);
    if (said === undefined) return [];
    const labels = (Array.isArray(options) ? options : []).flatMap((option: unknown) => {
      const label = text(fields(option).label);
      return label === undefined ? [] : [label];
    });
    return [labels.length === 0 ? said : `${said} (${labels.join(" / ")})`];
  });
  return lines.length === 0 ? undefined : lines.join("\n");
}

/** What a tool acts on: a shell's command, a file's path, a search's query or a fetch's address. */
function toolDetail(detail: Permission["detail"]): string | undefined {
  switch (detail?.type) {
    case "shell":
      return text(detail.command);
    case "read":
    case "edit":
    case "write":
      return text(detail.filePath);
    case "search":
      return text(detail.query);
    case "fetch":
      return text(detail.url);
    default:
      return undefined;
  }
}

/** A pending permission as what a run waits on: a question, or else a tool it asks to use. */
function pendingRequest(permission: Permission): PendingRequest {
  const kind = permission.kind === "question" ? "question" : "tool";
  const title = text(permission.title);
  const detail =
    kind === "question"
      ? (questions(permission.input) ?? text(permission.description))
      : toolDetail(permission.detail);
  return {
    kind,
    name: permission.name,
    ...(title === undefined ? {} : { title }),
    ...(detail === undefined ? {} : { detail }),
  };
}

/** An agent as a run, or why the list cannot be read. */
function runOf(agent: PaseoAgent): Run | string {
  if (!AGENT_ID.test(agent.id)) return REASONS.invalid;
  const pending = agent.pendingPermissions;
  const state = paseoAgentState(agent.status, pending.length);
  if (state === undefined) return UNKNOWN_STATUS;
  const labels = agent.labels ?? {};
  const dispatched = labels[LAUNCH_LABEL.dispatched] === "true";
  const work = dispatched ? labelledWork(labels) : undefined;
  const lane = dispatched ? labelledLane(labels) : undefined;
  return {
    id: agent.id,
    state,
    dispatched,
    ...(work === undefined ? {} : { work }),
    ...(lane === undefined ? {} : { lane }),
    ...(state === "needs_input" ? { waiting: pending.map(pendingRequest) } : {}),
  };
}

/** The target's password as `paseo-auth.sh` sends it, its final line endings dropped; or why not. */
async function password(
  target: ForemanTarget,
  secret: SecretReader,
  within: Within,
  timedOut: string,
): Promise<{ readonly value: string } | Failed> {
  const reference = target.paseo_password_secret;
  if (reference === undefined) return { failed: REASONS.notReferenced };
  const read = await within(secret(reference));
  if (read === TIMED_OUT) return { failed: timedOut };
  if (!read.ok) return { failed: `Paseo password: ${read.reason}` };
  const value = read.value.reveal().replace(/\n+$/, "");
  return value.trim() === "" ? { failed: REASONS.empty } : { value };
}

/** One page of the daemon's agents as runs, with the cursor of the next; or why not. */
async function page(
  client: Client,
  within: Within,
  timeout: number,
  cursor: string | undefined,
): Promise<{ readonly runs: readonly Run[]; readonly next: string | undefined } | string> {
  const asked = { limit: PAGE_LIMIT, ...(cursor === undefined ? {} : { cursor }) };
  const answer = await within(
    client.agents.list({ ...EVERY_AGENT, page: asked, timeout }).catch((error: unknown) => ({
      failed: listFailure(error),
    })),
  );
  if (answer === TIMED_OUT) return REASONS.timedOut;
  if ("failed" in answer) return answer.failed;
  const runs = answer.entries.map(({ agent }) => runOf(agent));
  const unreadable = runs.find((run) => typeof run === "string");
  if (unreadable !== undefined) return unreadable;
  return { runs: runs as Run[], next: answer.pageInfo.nextCursor ?? undefined };
}

/** Every page of the daemon's agents as runs, each after the last's cursor; or why not. */
async function listed(client: Client, within: Within, timeout: number): Promise<WorkerRuns> {
  const runs: Run[] = [];
  let cursor: string | undefined;
  do {
    const answer = await page(client, within, timeout, cursor);
    if (typeof answer === "string") return unread(answer);
    runs.push(...answer.runs);
    cursor = answer.next;
  } while (cursor !== undefined);
  return { kind: "listed", runs };
}

/**
 * One connection to the target's daemon, within `ms` from now: its password read, the client
 * loaded and connected, `use` given it, then closed; or why not, `timedOut` once the budget ends.
 * Connecting, the password's read included, also ends within the adapter's own budget when `ms`
 * is longer, so a daemon that never answers its hello never holds a preparation for its whole
 * budget.
 */
async function connected<T>(
  target: ForemanTarget,
  options: RemoteOptions,
  ms: number,
  timedOut: string,
  use: (client: Client, within: Within, timeout: number) => Promise<T>,
): Promise<T | Failed> {
  const clock = options.clock ?? systemClock;
  const { within, end } = budget(ms, clock);
  const connecting = ms > options.budgetMs ? budget(options.budgetMs, clock) : undefined;
  const reaching: Within = (work) => within(connecting?.within(work) ?? work);
  try {
    const secret = await password(target, options.secret, reaching, timedOut);
    if (!("value" in secret)) return secret;
    const loaded = await reaching(import("@getpaseo/client"));
    if (loaded === TIMED_OUT) return { failed: timedOut };
    // The client's own timers outlast the budget, so it is the budget that ends a call.
    const timeout = ms + 1_000;
    const client = loaded.createPaseoClient({
      url: (options.daemonUrl ?? paseoDaemonUrl)(target.hostname),
      password: secret.value,
      logger: SILENT,
      reconnect: { enabled: false },
      connectTimeoutMs: timeout,
    });
    try {
      const refused = await reaching(
        client.connect().then(
          () => undefined,
          (error: unknown) => connectFailure(error),
        ),
      );
      if (refused === TIMED_OUT) return { failed: timedOut };
      if (refused !== undefined) return { failed: refused };
      connecting?.end();
      return await use(client, within, timeout);
    } finally {
      void client.close().catch(() => undefined);
    }
  } finally {
    connecting?.end();
    end();
  }
}

async function read(target: ForemanTarget, options: RemoteOptions): Promise<WorkerRuns> {
  const answer = await connected(
    target,
    options,
    options.budgetMs,
    REASONS.timedOut,
    (client, within, timeout) => listed(client, within, timeout),
  );
  return "failed" in answer ? unread(answer.failed) : answer;
}

/**
 * The workspace `paseo run --new-workspace worktree --worktree-mode branch-off --new-branch BRANCH
 * --base BASE --cwd CHECKOUT` creates first: a worktree from the checkout on the run's branch,
 * named, so Paseo never slugifies or renames it, off the base.
 */
const worktreeOf = (request: RunRequest): PaseoWorkspaceCreateOptions => ({
  source: {
    kind: "worktree",
    cwd: request.checkout,
    action: "branch-off",
    branchName: request.branch,
    baseBranch: request.base,
  },
});

/**
 * The agent `paseo run` then creates in that workspace, as `--provider PROVIDER/MODEL --mode MODE`
 * labelled with the launch, the invocation its prompt; the workspace gives its directory and ID.
 */
const agentOf = (request: RunRequest): PaseoWorkspaceAgentCreateOptions => ({
  config: {
    provider: `${request.agent.provider}/${request.agent.model}`,
    modeId: request.agent.mode,
  },
  labels: { ...launchLabels(request.launch) },
  prompt: request.invocation,
});

/** `paseo run`'s two steps over the connection: the worktree workspace, then its agent. */
async function launched(client: Client, within: Within, request: RunRequest): Promise<RunStart> {
  const failed = (reason: string): RunStart => ({ kind: "failed", reason });
  const workspace = await within(
    client.workspaces.create(worktreeOf(request)).catch(() => undefined),
  );
  if (workspace === TIMED_OUT) return failed(LAUNCH.timedOut);
  if (workspace === undefined) return failed(LAUNCH.workspace);
  // A failure from here on leaves the workspace without its agent, as `paseo run`'s would.
  const agent = await within(workspace.agents.create(agentOf(request)).catch(() => undefined));
  if (agent === TIMED_OUT) return failed(LAUNCH.timedOut);
  if (agent === undefined) return failed(LAUNCH.agent);
  return AGENT_ID.test(agent.id)
    ? { kind: "started", handle: { id: agent.id } }
    : failed(LAUNCH.invalid);
}

async function launch(
  target: ForemanTarget,
  options: RemoteOptions,
  request: RunRequest,
): Promise<RunStart> {
  const answer = await connected(
    target,
    options,
    options.budgetMs,
    LAUNCH.timedOut,
    (client, within) => launched(client, within, request),
  );
  return "failed" in answer ? { kind: "failed", reason: answer.failed } : answer;
}

const unknown = (reason: string): TargetPreparation => ({ kind: "unknown", reason });

/** `work`'s answer within the budget; or why not: timed out, or `refused` when it failed. */
async function asked<T extends object>(
  within: Within,
  work: Promise<T>,
  refused: string,
): Promise<T | Failed> {
  const answer = await within(work.catch(() => undefined));
  if (answer === TIMED_OUT) return { failed: PREPARE.timedOut };
  return answer ?? { failed: refused };
}

/** The checkout's own workspace's ID, only once the target registered the checkout; or why not. */
async function checkoutWorkspace(
  client: Client,
  within: Within,
  checkout: string,
): Promise<{ readonly id: string } | Failed> {
  const listed = await asked(within, client.projects.list(), PREPARE.projects);
  if ("failed" in listed) return listed;
  // Opening a directory the daemon was never told of would register it: never ask for one.
  if (!listed.projects.some(({ projectRootPath }) => projectRootPath === checkout))
    return { failed: PREPARE.unregistered };
  const opened = await asked(within, client.workspaces.open(checkout), PREPARE.workspace);
  return "failed" in opened ? opened : { id: opened.id };
}

/**
 * One look at the terminal: its document, once its last non-empty line is the document for the
 * repository asked; unknown once the terminal ended without it, or why not; or nothing yet.
 */
async function looked(
  client: Client,
  within: Within,
  terminal: PaseoTerminalHandle,
  workspaceId: string,
  key: string,
): Promise<TargetPreparation | undefined> {
  const captured = await asked(within, terminal.capture({ start: 0 }), PREPARE.unreadable);
  if ("failed" in captured) return unknown(captured.failed);
  const read = parsePreparation(captured.lines.join("\n"));
  if (read.ok && read.preparation.repository === key) return read.preparation;
  // An ended command's terminal leaves the list, its screen with it: its document is lost.
  const listed = await asked(within, client.terminals.list({ workspaceId }), PREPARE.unreadable);
  if ("failed" in listed) return unknown(listed.failed);
  return listed.entries.some(({ id }) => id === terminal.id)
    ? undefined
    : unknown(PREPARE.noDocument);
}

/** The terminal looked at every poll until it answers, within the budget. */
async function documentOf(
  client: Client,
  within: Within,
  sleep: (ms: number) => Promise<void>,
  terminal: PaseoTerminalHandle,
  workspaceId: string,
  key: string,
): Promise<TargetPreparation> {
  for (;;) {
    const answer = await looked(client, within, terminal, workspaceId, key);
    if (answer !== undefined) return answer;
    if ((await within(sleep(PREPARATION_POLL_MS))) === TIMED_OUT) return unknown(PREPARE.timedOut);
  }
}

/** Kills the terminal within its own bound, whatever the daemon answers or the budget left. */
async function killed(terminal: PaseoTerminalHandle, clock: Clock): Promise<void> {
  const { within, end } = budget(KILL_BUDGET_MS, clock);
  try {
    await within(terminal.kill().catch(() => undefined));
  } finally {
    end();
  }
}

/**
 * Over the connection: the checkout's workspace, then a terminal there running only the
 * release's executable with the preparation's fixed arguments, read until its document shows,
 * and killed whatever the answer.
 */
async function prepared(
  client: Client,
  within: Within,
  options: RemoteOptions,
  key: string,
  checkout: string,
): Promise<TargetPreparation> {
  const workspace = await checkoutWorkspace(client, within, checkout);
  if ("failed" in workspace) return unknown(workspace.failed);
  const [command, ...args] = preparationCommand(key);
  const size = { rows: PREPARATION_ROWS, cols: PREPARATION_COLUMNS };
  const terminal = await asked(
    within,
    client.terminals.create({ workspaceId: workspace.id, cwd: checkout, command, args, size }),
    PREPARE.terminal,
  );
  // A creation never answered leaves no ID to kill: the target's hold ends its terminal.
  if ("failed" in terminal) return unknown(terminal.failed);
  try {
    const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    return await documentOf(client, within, sleep, terminal, workspace.id, key);
  } finally {
    await killed(terminal, options.clock ?? systemClock);
  }
}

async function prepare(
  target: ForemanTarget,
  options: RemoteOptions,
  { key, path }: Pick<Repository, "key" | "path">,
): Promise<TargetPreparation> {
  // Checked before anything is read or asked: only an alias and a placed path reach the target.
  if (!isRepositoryKey(key) || !isCheckoutPath(path)) return unknown(PREPARE.malformed);
  const answer = await connected(
    target,
    options,
    PREPARATION_BUDGET_MS,
    PREPARE.timedOut,
    (client, within) => prepared(client, within, options, key, placedCheckout(path)),
  );
  return "failed" in answer ? unknown(answer.failed) : answer;
}

/**
 * The remote Paseo adapter for `target`, each read and launch within `options.budgetMs`, each
 * preparation within `PREPARATION_BUDGET_MS`.
 */
export function paseoRemote(target: ForemanTarget, options: RemoteOptions): DispatchTarget {
  return {
    runs: () => read(target, options),
    startRun: (request) => launch(target, options, request),
    prepare: (repository) => prepare(target, options, repository),
  };
}
