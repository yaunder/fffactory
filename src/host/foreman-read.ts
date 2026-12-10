/**
 * The foreman's reads of the factory (`docs/specs/foreman.md` §Reading the factory), on the
 * foreman's host: its configuration, read through the worker's root, and every target read
 * through the `DispatchTarget` port concurrently, each within its own budget on an injected
 * clock. A target that fails or overruns is unknown with fffactory's reason and never delays or
 * empties another's answer. Each of the three reads reads every target afresh; the answers'
 * shapes and rules are `domain/foreman.ts`'s. It names no backend.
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
import type { WorkerRuns } from "../domain/run";
import type { DispatchTarget } from "./dispatch-target";
import { errorCode } from "./failures";
import type { WorkerSystem } from "./inspect";

/** The configuration, or why the foreman has none: missing or invalid is an error, never a default. */
export type ConfigurationRead =
  | { readonly ok: true; readonly configuration: ForemanConfiguration }
  | { readonly ok: false; readonly reason: string };

/** Reads `/etc/fffactory/foreman.json` under the worker's root. */
export async function readForemanConfiguration(
  system: Pick<WorkerSystem, "root">,
): Promise<ConfigurationRead> {
  let text: string;
  try {
    text = await readFile(join(system.root, FOREMAN_CONFIGURATION), "utf8");
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT") return { ok: false, reason: `${FOREMAN_CONFIGURATION} is missing` };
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

/** A deadline: `expired` settles once its time has passed, unless cancelled first. */
export interface Deadline {
  readonly expired: Promise<void>;
  cancel(): void;
}

/** The foreman's clock: a deadline `ms` from now. Tests give one they expire themselves. */
export type Clock = (ms: number) => Deadline;

export const systemClock: Clock = (ms) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  return { expired, cancel: () => clearTimeout(timer) };
};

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

export function foremanReads(
  configuration: ForemanConfiguration,
  options: ReadOptions,
): ForemanReads {
  const read = () => readTargets(configuration.targets, options);
  return {
    runsAcrossWorkers: async () => runsAcrossWorkers(await read()),
    stuckAgents: async () => stuckAgents(await read()),
    dispatchStatus: async () => dispatchStatus(configuration, await read()),
  };
}
