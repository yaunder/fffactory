/**
 * What the native install steps that install a systemd unit share (`collector-step.ts`,
 * `foreman-step.ts`): `systemctl` within the step's budget, and root's files written, removed and
 * looked at, each failure a `Refused` in fffactory's words, naming the file and its error code or
 * the command and how it ended, never a tool's output or a configuration value.
 */
import { lstat, rm } from "node:fs/promises";
import { join } from "node:path";
import type { ProcessOutcome } from "../infrastructure/local-tool-probe";
import { ended, errorCode } from "./failures";
import type { WorkerSystem } from "./inspect";
import { writeReadableFile } from "./readable-files";

export const SYSTEMCTL = "/usr/bin/systemctl";
/** systemctl's whole environment: no pager, no colors, nothing of root's. */
export const SYSTEMCTL_ENV = { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", LANG: "C.UTF-8" } as const;

/** A step's log: systemctl writes its own output there, and the step its own lines. */
export interface StepLog {
  readonly output: number;
  readonly note: (line: string) => Promise<void>;
}

/** Why the step failed, in fffactory's own words. */
export class Refused extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

/** The step's budget: when it ends, and what is left of it, at most `capMs`. */
export function budget(budgetMs: number) {
  const end = performance.now() + budgetMs;
  return (capMs: number): number => Math.min(capMs, Math.floor(end - performance.now()));
}

export type Remaining = ReturnType<typeof budget>;

/**
 * Runs `systemctl` within what is left of the step's budget, each command also within
 * `commandTimeoutMs`, its output into the step's log; one that does not succeed is `Refused`.
 */
export function systemctl(
  system: WorkerSystem,
  remaining: Remaining,
  commandTimeoutMs: number,
  output: number,
) {
  return async (...args: readonly string[]): Promise<void> => {
    const what = `systemctl ${args.join(" ")}`;
    const timeoutMs = remaining(commandTimeoutMs);
    const outcome: ProcessOutcome =
      timeoutMs <= 0
        ? { kind: "timed_out" }
        : await system.run([SYSTEMCTL, ...args], timeoutMs, { env: SYSTEMCTL_ENV, output });
    const failure = ended(what, outcome);
    if (failure !== undefined) throw new Refused(failure);
  };
}

export type Systemctl = ReturnType<typeof systemctl>;

/** Writes root's `path` under the worker's `root`, whole or not at all, 0644. */
export async function write(root: string, path: string, text: string): Promise<void> {
  try {
    await writeReadableFile(join(root, path), text);
  } catch (error) {
    throw new Refused(`writing ${path} failed (${errorCode(error)})`);
  }
}

export async function remove(root: string, path: string): Promise<void> {
  try {
    await rm(join(root, path), { force: true });
  } catch (error) {
    throw new Refused(`removing ${path} failed (${errorCode(error)})`);
  }
}

/** Whether anything is at `path`, never following a link; one it cannot look at is `Refused`. */
export async function present(root: string, path: string): Promise<boolean> {
  try {
    await lstat(join(root, path));
    return true;
  } catch (error) {
    if (errorCode(error) === "ENOENT") return false;
    throw new Refused(`reading ${path} failed (${errorCode(error)})`);
  }
}

/** Runs the step's own work, its `Refused` reason returned; anything else is thrown. */
export async function refusals(work: () => Promise<void>): Promise<string | undefined> {
  try {
    await work();
    return undefined;
  } catch (error) {
    if (error instanceof Refused) return error.reason;
    throw error;
  }
}
