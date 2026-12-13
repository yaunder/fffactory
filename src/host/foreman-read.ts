/**
 * The foreman's reads of the factory (`docs/specs/foreman.md` §Reading the factory), on the
 * foreman's host: its configuration, read through the worker's root, and every target read
 * through the `DispatchTarget` port concurrently, each within its own budget on an injected
 * clock. A target that fails or overruns is unknown with fffactory's reason and never delays or
 * empties another's answer. Each of the three reads reads every target afresh; the answers'
 * shapes and rules are `domain/foreman.ts`'s. It names no backend. Then the foreman's tick as
 * read on its host (§The last tick): `last-tick.json` through the worker's root, and its timer
 * asked of systemd, read-only; neither ever fails the read.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type ConfiguredTarget,
  type DispatchStatus,
  dispatchStatus,
  FOREMAN_CONFIGURATION,
  type ForemanConfiguration,
  parseForemanConfiguration,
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
import type { WorkerRuns } from "../domain/run";
import type { ProcessRunner } from "../infrastructure/local-tool-probe";
import type { Clock } from "./clock";
import type { DispatchTarget } from "./dispatch-target";
import { errorCode } from "./failures";
import { SERVICE_TIMEOUT_MS, SYSTEM_ENVIRONMENT, type WorkerSystem } from "./inspect";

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
 * One target's runs within its own deadline. A port that throws, or rejects at any time, is
 * failed in fffactory's words, never its own; one answering after its deadline is not waited for.
 */
async function readTarget(target: ConfiguredTarget, options: ReadOptions): Promise<TargetRead> {
  const deadline = options.clock(options.budgetMs);
  try {
    const answer = Promise.resolve()
      .then(() => options.targetOf(target).runs())
      .catch(() => unread(REASONS.failed));
    const runs = await Promise.race([
      answer,
      deadline.expired.then((): typeof TIMED_OUT => TIMED_OUT),
    ]);
    return { target, runs: runs === TIMED_OUT ? unread(REASONS.timedOut) : runs };
  } finally {
    deadline.cancel();
  }
}

/** Every target, concurrently, each within its own budget, in the order given. */
export function readTargets(
  targets: readonly ConfiguredTarget[],
  options: ReadOptions,
): Promise<TargetRead[]> {
  return Promise.all(targets.map((target) => readTarget(target, options)));
}

/** The three reads the foreman's tools answer from, each reading every target afresh. */
export interface ForemanReads {
  runsAcrossWorkers(): Promise<TargetRuns[]>;
  stuckAgents(): Promise<TargetStuck[]>;
  dispatchStatus(): Promise<DispatchStatus>;
}

/** The reads over `configuration`'s targets; dispatch status also reads the tick (`tick`). */
export function foremanReads(
  configuration: ForemanConfiguration,
  options: ReadOptions,
  tick: () => Promise<ForemanTick>,
): ForemanReads {
  const read = () => readTargets(configuration.targets, options);
  return {
    runsAcrossWorkers: async () => runsAcrossWorkers(await read()),
    stuckAgents: async () => stuckAgents(await read()),
    dispatchStatus: async () => {
      const [reads, last] = await Promise.all([read(), tick()]);
      return dispatchStatus(configuration, reads, last);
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
