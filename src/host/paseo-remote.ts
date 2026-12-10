/**
 * The remote Paseo adapter (`docs/specs/execution-backend.md` §Reading a remote target): one
 * dispatch target's runs, read by the foreman over the tailnet from that host's Paseo daemon with
 * `@getpaseo/client`, pinned to the Paseo the worker installs. The only code that names Paseo's
 * client package; its daemon's port is the operator-side adapter's (`PASEO_PORT`). It reads the target's password by its reference at each
 * call and holds it only in memory, for the one connection it makes; no password, address or
 * client output reaches a result, and the client logs nothing. Paseo's statuses are translated by
 * the local adapter's one mapping (`paseoAgentState`), and a launch's labels named by it.
 */
import type { PaseoAgent } from "@getpaseo/client";
import { AGENT_ID } from "../domain/control-plane";
import type { ForemanTarget } from "../domain/host-projection";
import type { SecretReference } from "../domain/instance";
import {
  type Lane,
  type LaunchedWork,
  type PendingRequest,
  type Run,
  WORK_KINDS,
  type WorkerRuns,
} from "../domain/run";
import { PASEO_PORT } from "../infrastructure/paseo-control-plane";
import type { DispatchTarget } from "./dispatch-target";
import { LAUNCH_LABEL, paseoAgentState, UNKNOWN_STATUS, WORK_ITEM_LABEL } from "./paseo-backend";
import type { SecretValue } from "./secret-value";

/**
 * A target's daemon: its tailnet hostname on Paseo's port, the operator-side adapter's
 * `PASEO_PORT`, the one apply's tailnet grant names (`ControlPlane.tailnetPort`).
 */
export const paseoDaemonUrl = (hostname: string): string => `ws://${hostname}:${PASEO_PORT}/ws`;

/** Reads a secret by its reference: the target's password, as `secret-value.ts` reads one. */
export type SecretReader = (reference: SecretReference) => Promise<SecretValue>;

export interface RemoteOptions {
  /** Every read, the password's included, ends within this from when it starts. */
  readonly budgetMs: number;
  readonly secret: SecretReader;
  /** Where a target's daemon is, by its hostname: `paseoDaemonUrl` unless a test points elsewhere. */
  readonly daemonUrl?: (hostname: string) => string;
}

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

const unread = (reason: string): WorkerRuns => ({ kind: "unknown", reason });

const TIMED_OUT = Symbol("timed out");

/** A budget from now: anything raced `within` it that outlasts it answers `TIMED_OUT`. */
function budget(ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), ms);
  });
  return {
    within: <T>(work: Promise<T>): Promise<T | typeof TIMED_OUT> => Promise.race([work, expired]),
    end: () => clearTimeout(timer),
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
): Promise<{ readonly value: string } | WorkerRuns> {
  const reference = target.paseo_password_secret;
  if (reference === undefined) return unread(REASONS.notReferenced);
  const read = await within(secret(reference));
  if (read === TIMED_OUT) return unread(REASONS.timedOut);
  if (!read.ok) return unread(`Paseo password: ${read.reason}`);
  const value = read.value.reveal().replace(/\n+$/, "");
  return value.trim() === "" ? unread(REASONS.empty) : { value };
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

async function read(target: ForemanTarget, options: RemoteOptions): Promise<WorkerRuns> {
  const { within, end } = budget(options.budgetMs);
  try {
    const secret = await password(target, options.secret, within);
    if (!("value" in secret)) return secret;
    const loaded = await within(import("@getpaseo/client"));
    if (loaded === TIMED_OUT) return unread(REASONS.timedOut);
    // The client's own timers outlast the budget, so it is the budget that ends a read.
    const timeout = options.budgetMs + 1_000;
    const client = loaded.createPaseoClient({
      url: (options.daemonUrl ?? paseoDaemonUrl)(target.hostname),
      password: secret.value,
      logger: SILENT,
      reconnect: { enabled: false },
      connectTimeoutMs: timeout,
    });
    try {
      const connected = await within(
        client.connect().then(
          () => undefined,
          (error: unknown) => connectFailure(error),
        ),
      );
      if (connected === TIMED_OUT) return unread(REASONS.timedOut);
      if (connected !== undefined) return unread(connected);
      return await listed(client, within, timeout);
    } finally {
      void client.close().catch(() => undefined);
    }
  } finally {
    end();
  }
}

/** The remote Paseo adapter for `target`, each read within `options.budgetMs`. */
export function paseoRemote(target: ForemanTarget, options: RemoteOptions): DispatchTarget {
  return { runs: () => read(target, options) };
}
