/**
 * The systemd dispatch trigger (`docs/specs/dispatch-trigger.md` §The foreman's tick timer): the
 * foreman's tick timer, `fffactory-foreman-tick.timer`, which the `foreman` install step writes and
 * never enables, enabled and started for an active projection and disabled and stopped for any
 * other. Every reconcile first removes what a release before the cutover left, the legacy
 * schedule (through the `LegacySchedule` it is given, naming no Paseo command here) and the
 * installed skill, so the timer starts only once no schedule can start a tick beside it. Runs as root, through the
 * activator's `dispatch reconcile` and `inspect`. Its answers are fffactory's words, never
 * systemctl's output.
 */
import { lstat, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  DISPATCH_PROJECTION_PATH,
  type DispatchProjection,
  parseDispatchProjection,
} from "../domain/dispatch-projection";
import { FOREMAN_TICK_PATHS, FOREMAN_TICK_TIMER } from "../domain/foreman-installation";
import { tickTimer } from "../domain/foreman-tick";
import type { ProcessOutcome } from "../infrastructure/local-tool-probe";
import type { ApplySystem } from "./apply";
import type { DispatchTrigger, TriggerInspection } from "./dispatch-trigger";
import { ended, errorCode } from "./failures";
import { FACTORY_HOME } from "./runtime-account";
import { SYSTEMCTL, SYSTEMCTL_ENV } from "./unit-step";

/** Whether a legacy dispatch schedule remains, in fffactory's states; unknown with why. */
export type LegacyScheduleRead =
  | { readonly state: "present" | "absent" }
  | { readonly state: "unknown"; readonly reason: string };

/**
 * The legacy dispatch schedule a release before the cutover left in the execution backend, as
 * the trigger asks the backend's adapter about it (`paseoLegacySchedule`).
 */
export interface LegacySchedule {
  /** Whether one remains, changing nothing. */
  find(): Promise<LegacyScheduleRead>;
  /** Removes every one there is: `absent` once none remains. */
  remove(): Promise<LegacyScheduleRead>;
}

// TODO(re-evaluate when the release after 0.1.0 ships): drop the legacy schedule and skill cleanup
/**
 * The dispatch skill a release before the cutover installed: its directory in `factory`'s
 * canonical skills, then Claude Code's link to it.
 */
export const LEGACY_SKILL_PATHS = [
  `${FACTORY_HOME}/.agents/skills/dispatch`,
  `${FACTORY_HOME}/.claude/skills/dispatch`,
] as const;

const SKILL_REMAINS = "the legacy dispatch skill remains";
const SCHEDULE_REMAINS = "the legacy dispatch schedule remains";
const NOT_RUNNING = `${FOREMAN_TICK_TIMER} is not enabled and active`;
const RUNNING = `${FOREMAN_TICK_TIMER} is enabled or active`;
const UNREADABLE_TIMER = `${FOREMAN_TICK_TIMER} could not be read`;

/** Whether anything is at `path`, never following a link; one it cannot look at throws. */
async function there(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (errorCode(error) === "ENOENT") return false;
    throw error;
  }
}

/** The legacy skill removed under `root`, the link itself never followed; undefined, or why not. */
async function removeSkill(root: string): Promise<string | undefined> {
  try {
    for (const path of LEGACY_SKILL_PATHS)
      await rm(join(root, path), { recursive: true, force: true });
    return undefined;
  } catch (error) {
    return `the legacy dispatch skill could not be removed (${errorCode(error)})`;
  }
}

/** The timer as systemd reports it: whether it is enabled, and whether it runs. */
interface TimerState {
  readonly enabled: boolean;
  readonly active: boolean;
}

/** Why the timer differs from what `active` declares, or undefined when it does not. */
function timerDifference(active: boolean, timer: TimerState): string | undefined {
  if (active) return timer.enabled && timer.active ? undefined : NOT_RUNNING;
  return timer.enabled || timer.active ? RUNNING : undefined;
}

/** The trigger as found: the timer against `active`, beside what else differs. */
function found(active: boolean, timer: TimerState, others: readonly string[]): TriggerInspection {
  const identity = timer.enabled ? FOREMAN_TICK_TIMER : null;
  const differences = [...others, timerDifference(active, timer)].filter(
    (difference): difference is string => difference !== undefined,
  );
  if (differences.length > 0) return { state: "drift", identity, reason: differences.join("; ") };
  return { state: active ? "active" : "absent", identity };
}

/** What stands in the way of the cutover once the legacy trigger's removal ran, if anything. */
function leftover(schedule: LegacyScheduleRead, skill: string | undefined): string | undefined {
  if (schedule.state === "unknown") return schedule.reason;
  return schedule.state === "present" ? SCHEDULE_REMAINS : skill;
}

/** The persisted projection's activation under `root`, or why it could not be had. */
async function persistedActive(root: string): Promise<boolean | string> {
  let text: string;
  try {
    text = await readFile(join(root, DISPATCH_PROJECTION_PATH), "utf8");
  } catch (error) {
    return `the persisted dispatch projection could not be read (${errorCode(error)})`;
  }
  const persisted = parseDispatchProjection(text);
  return persisted.ok
    ? persisted.projection.active
    : "the persisted dispatch projection is invalid";
}

/** The legacy skill named when any of it remains under `root`, or why it could not be read. */
async function skillLeft(root: string): Promise<readonly string[] | { readonly reason: string }> {
  try {
    const found = await Promise.all(LEGACY_SKILL_PATHS.map((path) => there(join(root, path))));
    return found.some(Boolean) ? [SKILL_REMAINS] : [];
  } catch (error) {
    return { reason: `the legacy dispatch skill could not be read (${errorCode(error)})` };
  }
}

/** The systemd trigger on `system`, each systemctl command within `timeoutMs`. */
export function systemdTrigger(
  system: ApplySystem,
  timeoutMs: number,
  legacy: LegacySchedule,
): DispatchTrigger {
  const systemctl = (...args: string[]): Promise<ProcessOutcome> =>
    system.run([SYSTEMCTL, ...args], timeoutMs, { env: SYSTEMCTL_ENV });

  /** The timer as systemd reports it, or undefined when it could not say. */
  async function readTimer(): Promise<TimerState | undefined> {
    const outcome = await systemctl(
      "show",
      FOREMAN_TICK_TIMER,
      "--property=UnitFileState,ActiveState",
    );
    if (outcome.kind !== "exited" || outcome.exitCode !== 0) return undefined;
    const timer = tickTimer(FOREMAN_TICK_TIMER, outcome.stdout, undefined);
    if (timer.enabled === null || timer.active === "unknown") return undefined;
    return { enabled: timer.enabled, active: timer.active === "active" };
  }

  /** The trigger as found against `active`, with what else differs. */
  async function checked(active: boolean, others: readonly string[]): Promise<TriggerInspection> {
    const timer = await readTimer();
    return timer === undefined
      ? { state: "unknown", reason: UNREADABLE_TIMER }
      : found(active, timer, others);
  }

  /** `systemctl ACTION --now` of the timer; how it ended when it did not succeed. */
  async function now(action: "enable" | "disable"): Promise<string | undefined> {
    return ended(
      `systemctl ${action} --now ${FOREMAN_TICK_TIMER}`,
      await systemctl(action, "--now", FOREMAN_TICK_TIMER),
    );
  }

  /**
   * The timer stopped and disabled while its unit file is there, one it cannot look at too.
   * Without the file there is nothing to disable, which needs it, but a timer systemd still runs
   * (its file removed without a reload) is stopped; one it does not report running is left.
   */
  async function stop(): Promise<string | undefined> {
    const [, timerPath] = FOREMAN_TICK_PATHS;
    const installed = await there(join(system.root, timerPath)).catch(() => true);
    if (installed) return now("disable");
    if ((await readTimer())?.active !== true) return undefined;
    return ended(
      `systemctl stop ${FOREMAN_TICK_TIMER}`,
      await systemctl("stop", FOREMAN_TICK_TIMER),
    );
  }

  return {
    async reconcile(projection: DispatchProjection) {
      // The cutover: nothing an earlier release's Paseo trigger left remains before the timer
      // may start.
      const schedule = await legacy.remove();
      const left = leftover(schedule, await removeSkill(system.root));
      // Stopping always goes ahead, whatever was left; a tick in flight finishes.
      const failure = projection.active ? (left ?? (await now("enable"))) : await stop();
      const reason = failure ?? left;
      if (reason !== undefined) return { state: "unknown", reason };
      return checked(projection.active, []);
    },

    async inspect() {
      const active = await persistedActive(system.root);
      if (typeof active === "string") return { state: "unknown", reason: active };
      const schedule = await legacy.find();
      if (schedule.state === "unknown") return schedule;
      const skill = await skillLeft(system.root);
      if ("reason" in skill) return { state: "unknown", reason: skill.reason };
      return checked(active, [
        ...(schedule.state === "present" ? [SCHEDULE_REMAINS] : []),
        ...skill,
      ]);
    },
  };
}
