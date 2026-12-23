/**
 * The foreman's reads of the factory (`docs/specs/foreman.md` §Reading the factory), on the
 * foreman's host: its configuration, read through the worker's root, and every target read
 * through the `DispatchTarget` port concurrently, each within its own budget on an injected
 * clock. A target that fails or overruns is unknown with fffactory's reason and never delays or
 * empties another's answer. Each of the four reads reads every target afresh, and the two run
 * reads and blocked work every repository's open pull requests beside them, listed with `gh` as
 * `factory` within the same budget, each repository unknown on its own when its list fails; the
 * answers' shapes and rules are `domain/foreman.ts`'s. It names no backend. Then the foreman's
 * tick as read on its host (§The last tick): `last-tick.json` through the worker's root, and its
 * timer asked of systemd, read-only; neither ever fails the read.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { githubSlug, openPullRequestList, readPullRequests } from "../domain/dispatch-policy";
import {
  type BlockedWork,
  blockedWork,
  type ConfiguredTarget,
  type DispatchStatus,
  dispatchStatus,
  FOREMAN_CONFIGURATION,
  type ForemanConfiguration,
  type PullRequestList,
  parseForemanConfiguration,
  type RepositoryPulls,
  runsAcrossWorkers,
  stuckAgents,
  type TargetRead,
  type TargetRuns,
  type TargetStuck,
} from "../domain/foreman";
import { FOREMAN_TICK_TIMER } from "../domain/foreman-installation";
import {
  type ForemanTick,
  LAST_TICK,
  type LastTickRead,
  lastTickOf,
  NO_TICK,
  tickTimer,
  type TickTimer,
} from "../domain/foreman-tick";
import type { Repository } from "../domain/instance";
import { RUNTIME_PATH } from "../domain/readiness";
import type { WorkerRuns } from "../domain/run";
import type { ProcessRunner } from "../infrastructure/local-tool-probe";
import type { Clock } from "./clock";
import type { DispatchTarget } from "./dispatch-target";
import { errorCode } from "./failures";
import { SERVICE_TIMEOUT_MS, SYSTEM_ENVIRONMENT, type WorkerSystem } from "./inspect";
import { FACTORY_HOME } from "./runtime-account";

/**
 * The configuration, or why the foreman has none: missing or invalid is an error, never a default.
 * `missing` says apart a host without the file from one whose file cannot be read or is invalid.
 */
export type ConfigurationRead =
  | { readonly ok: true; readonly configuration: ForemanConfiguration }
  | { readonly ok: false; readonly missing?: true; readonly reason: string };

/** Reads `/etc/fffactory/foreman.json` under the worker's root. */
export async function readForemanConfiguration(
  system: Pick<WorkerSystem, "root">,
): Promise<ConfigurationRead> {
  let text: string;
  try {
    text = await readFile(join(system.root, FOREMAN_CONFIGURATION), "utf8");
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT")
      return { ok: false, missing: true, reason: `${FOREMAN_CONFIGURATION} is missing` };
    return { ok: false, reason: `${FOREMAN_CONFIGURATION} could not be read (${code})` };
  }
  const parsed = parseForemanConfiguration(text);
  if (parsed.ok) return { ok: true, configuration: parsed.document };
  const problem =
    parsed.kind === "invalid"
      ? parsed.problem
      : `protocol version ${parsed.version} is not supported`;
  return { ok: false, reason: `${FOREMAN_CONFIGURATION} is invalid: ${problem}` };
}

export interface ReadOptions {
  /** Each target's read ends within this from when it starts, answered or not. */
  readonly budgetMs: number;
  readonly clock: Clock;
  /** The port to one target: the remote adapter on a host, a fake in tests. */
  readonly targetOf: (target: ConfiguredTarget) => DispatchTarget;
}

const REASONS = {
  timedOut: "reading the target timed out",
  failed: "reading the target failed",
} as const;

const unread = (reason: string): WorkerRuns => ({ kind: "unknown", reason });

const TIMED_OUT = Symbol("timed out");

/**
 * `ask`'s answer within `budgetMs` on `clock`: `timedOut` once the deadline passes first, never
 * waited for, and `failed` for an ask that throws or rejects at any time, never its own words. The
 * foreman's acts are bounded by it too (`foreman-acts.ts`).
 */
export async function within<T>(
  options: { readonly budgetMs: number; readonly clock: Clock },
  ask: () => Promise<T>,
  failed: T,
  timedOut: T,
): Promise<T> {
  const deadline = options.clock(options.budgetMs);
  try {
    const answer = Promise.resolve()
      .then(ask)
      .catch(() => failed);
    const settled = await Promise.race([
      answer,
      deadline.expired.then((): typeof TIMED_OUT => TIMED_OUT),
    ]);
    return settled === TIMED_OUT ? timedOut : settled;
  } finally {
    deadline.cancel();
  }
}

/**
 * One target's runs within its own deadline. A port that throws, or rejects at any time, is
 * failed in fffactory's words, never its own; one answering after its deadline is not waited for.
 */
async function readTarget(target: ConfiguredTarget, options: ReadOptions): Promise<TargetRead> {
  const runs = await within(
    options,
    () => options.targetOf(target).runs(),
    unread(REASONS.failed),
    unread(REASONS.timedOut),
  );
  return { target, runs };
}

/** Every target, concurrently, each within its own budget, in the order given. */
export function readTargets(
  targets: readonly ConfiguredTarget[],
  options: ReadOptions,
): Promise<TargetRead[]> {
  return Promise.all(targets.map((target) => readTarget(target, options)));
}

/**
 * How the foreman lists one configured repository's open pull requests: gh as `factory` on its
 * host (`ghPullRequests`), a fake in tests. It answers the list or why not in fffactory's words.
 */
export type PullRequestSource = (repository: Repository) => Promise<PullRequestList>;

/**
 * The fields the foreman asks of each open pull request: what a run shows of it, and whether its
 * head is in another repository, a fork's, which the join skips.
 */
const PULL_REQUEST_FIELDS = "number,title,url,author,isDraft,headRefName,isCrossRepository";

/**
 * gh's environment as the foreman runs it: `factory`'s home, whose `.config/gh/hosts.yml` holds
 * its login, and its PATH with its own tools first, as the tick's service gives the tick's gh.
 */
export const GH_ENVIRONMENT: Readonly<Record<string, string>> = {
  HOME: FACTORY_HOME,
  PATH: RUNTIME_PATH,
  LANG: "C.UTF-8",
};

const PULL_REASONS = {
  timedOut: (key: string) => `listing ${key}'s open pull requests timed out`,
  failed: (key: string) => `listing ${key}'s open pull requests failed`,
  invalid: (key: string) => `${key}'s open pull requests could not be read`,
} as const;

const unlisted = (reason: string): PullRequestList => ({ kind: "unknown", reason });

/** gh's answer as a list: its JSON read by the dispatcher's own rule, or why not. */
function pullRequestList(key: string, stdout: string): PullRequestList {
  try {
    const pulls = readPullRequests(JSON.parse(stdout)).map(({ body: _, ...pull }) => pull);
    return { kind: "listed", pulls };
  } catch {
    return unlisted(PULL_REASONS.invalid(key));
  }
}

/**
 * The foreman's pull request source on a host: `gh pr list` of the repository's open pull
 * requests, run by `run` in `GH_ENVIRONMENT` within `timeoutMs`, as the service's account,
 * `factory`. gh's output and errors never reach an answer.
 */
export function ghPullRequests(run: ProcessRunner, timeoutMs: number): PullRequestSource {
  return async (repository) => {
    const { key } = repository;
    const slug = githubSlug(repository.remote);
    if (slug === undefined) return unlisted(PULL_REASONS.failed(key));
    const outcome = await run(openPullRequestList(slug, PULL_REQUEST_FIELDS), timeoutMs, {
      env: GH_ENVIRONMENT,
    }).catch(() => undefined);
    if (outcome?.kind === "timed_out") return unlisted(PULL_REASONS.timedOut(key));
    if (outcome?.kind !== "exited" || outcome.exitCode !== 0)
      return unlisted(PULL_REASONS.failed(key));
    return pullRequestList(key, outcome.stdout);
  };
}

export interface PullRequestOptions {
  /** Each repository's list ends within this from when it starts, answered or not. */
  readonly budgetMs: number;
  readonly clock: Clock;
  readonly pullRequests: PullRequestSource;
}

/**
 * Every repository's open pull requests, concurrently, each within its own budget, in the order
 * given: one that fails or overruns is unknown in fffactory's words and never delays or empties
 * another's.
 */
export function listPullRequests(
  repositories: readonly Repository[],
  options: PullRequestOptions,
): Promise<RepositoryPulls[]> {
  return Promise.all(
    repositories.map(async (repository) => ({
      repository,
      pulls: await within(
        options,
        () => options.pullRequests(repository),
        unlisted(PULL_REASONS.failed(repository.key)),
        unlisted(PULL_REASONS.timedOut(repository.key)),
      ),
    })),
  );
}

/** The four reads the foreman's tools answer from, each reading every target afresh. */
export interface ForemanReads {
  runsAcrossWorkers(): Promise<TargetRuns[]>;
  stuckAgents(): Promise<TargetStuck[]>;
  dispatchStatus(): Promise<DispatchStatus>;
  blockedWork(): Promise<BlockedWork>;
}

/** What the foreman's reads read through: every target, and every repository's pull requests. */
export type ForemanReadOptions = ReadOptions & Pick<PullRequestOptions, "pullRequests">;

/**
 * The reads over `configuration`'s targets; runs across workers, stuck agents and blocked work also
 * list every repository's open pull requests, concurrently with the targets and within the same
 * budget; dispatch status and blocked work also read the tick (`tick`).
 */
export function foremanReads(
  configuration: ForemanConfiguration,
  options: ForemanReadOptions,
  tick: () => Promise<ForemanTick>,
): ForemanReads {
  const read = () => readTargets(configuration.targets, options);
  const withPulls = () =>
    Promise.all([read(), listPullRequests(configuration.repositories, options)]);
  return {
    runsAcrossWorkers: async () => runsAcrossWorkers(...(await withPulls())),
    stuckAgents: async () => stuckAgents(...(await withPulls())),
    dispatchStatus: async () => {
      const [reads, last] = await Promise.all([read(), tick()]);
      return dispatchStatus(configuration, reads, last);
    },
    blockedWork: async () => {
      const [[reads, pulls], { last }] = await Promise.all([withPulls(), tick()]);
      return blockedWork(last, reads, pulls);
    },
  };
}

/** `last-tick.json` under the worker's root: none without it, else its tick or why not. */
async function readLastTickRecord(root: string): Promise<LastTickRead> {
  let text: string;
  try {
    text = await readFile(join(root, LAST_TICK), "utf8");
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT") return NO_TICK;
    return { state: "unreadable", reason: `last-tick.json could not be read (${code})` };
  }
  return lastTickOf(text);
}

/** A read-only `systemctl` question's answer, or undefined when it could not be had. */
async function systemctl(run: ProcessRunner, args: readonly string[]): Promise<string | undefined> {
  try {
    const outcome = await run(["systemctl", ...args], SERVICE_TIMEOUT_MS, {
      env: SYSTEM_ENVIRONMENT,
    });
    return outcome.kind === "exited" && outcome.exitCode === 0 ? outcome.stdout : undefined;
  } catch {
    return undefined;
  }
}

/** The tick's timer: its unit file and active state, then its next run (`list-timers`). */
async function readTickTimer(run: ProcessRunner): Promise<TickTimer> {
  const shown = await systemctl(run, [
    "show",
    FOREMAN_TICK_TIMER,
    "--property=UnitFileState,ActiveState",
  ]);
  const listed = await systemctl(run, [
    "list-timers",
    "--all",
    "--output=json",
    FOREMAN_TICK_TIMER,
  ]);
  return tickTimer(FOREMAN_TICK_TIMER, shown, listed);
}

/**
 * The foreman's tick as read on its host: the last tick's record under the worker's root and the
 * timer as systemd reports it. It never throws: what it cannot read is said, never empty.
 */
export async function readTick(system: Pick<WorkerSystem, "root" | "run">): Promise<ForemanTick> {
  const [last, timer] = await Promise.all([
    readLastTickRecord(system.root),
    readTickTimer(system.run),
  ]);
  return { last, timer };
}
