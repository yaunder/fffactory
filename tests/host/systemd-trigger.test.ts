/**
 * The systemd dispatch trigger (`docs/specs/dispatch-trigger.md` §The foreman's tick timer) over
 * a scripted `systemctl` whose timer `enable --now`, `disable --now` and `stop` change, a fake legacy
 * Paseo schedule, and the legacy skill laid out under a temporary worker root: the cutover's
 * order, the exact commands, and what each answer and inspection says.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DISPATCH_PROJECTION_PATH,
  type DispatchProjection,
  dispatchProjection,
  dispatchProjectionJson,
  notRequestedDispatchProjection,
} from "../../src/domain/dispatch-projection";
import { FOREMAN_TICK_PATHS, FOREMAN_TICK_TIMER } from "../../src/domain/foreman-installation";
import type { Release } from "../../src/domain/instance";
import type { ApplySystem } from "../../src/host/apply";
import { dispatchTrigger } from "../../src/host/dispatch-trigger";
import {
  LEGACY_SKILL_PATHS,
  type LegacySchedule,
  type LegacyScheduleRead,
  systemdTrigger,
} from "../../src/host/systemd-trigger";
import type { ProcessOutcome, ProcessRunner } from "../../src/infrastructure/local-tool-probe";
import { system, WORKER_HOSTNAME } from "./worker-scenarios";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "fffactory-systemd-trigger-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const TIMEOUT_MS = 15 * 60_000;
const SYSTEMCTL_ENV = { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", LANG: "C.UTF-8" };
const SETTINGS = {
  enabled: true,
  cron: "*/15 * * * *",
  timezone: "UTC",
  interval: "15min",
  provider: "claude",
  model: "opus",
  mode: "bypassPermissions",
  cwd: "/home/factory",
} as const;
const ACTIVE = dispatchProjection(WORKER_HOSTNAME, SETTINGS, { epic: 1, issue: 1 }, true, []);
const PENDING = dispatchProjection(WORKER_HOSTNAME, SETTINGS, { epic: 1, issue: 1 }, false, [
  "ffflow_adoption",
]);
const STOPPED = notRequestedDispatchProjection(WORKER_HOSTNAME);

const exited = (exitCode: number, stdout = ""): ProcessOutcome => ({
  kind: "exited",
  exitCode,
  stdout,
  stderr: "",
});

/** What happened, in order: each systemctl command and each legacy schedule call. */
type Event = string;

interface World {
  /** The timer's unit file state and whether it runs, as systemd keeps them. */
  enabled: boolean;
  active: boolean;
  events: Event[];
  calls: { argv: readonly string[]; timeout: number; env: Readonly<Record<string, string>> }[];
  /** A command's own answer, by its arguments after systemctl, in place of the world's. */
  answers: Record<string, ProcessOutcome>;
  /** Whether the timer's unit file is there, checked by a reconcile before it is disabled. */
  installed: boolean;
}

function newWorld(overrides: Partial<World> = {}): World {
  return {
    enabled: false,
    active: false,
    events: [],
    calls: [],
    answers: {},
    installed: true,
    ...overrides,
  };
}

/** What `systemctl show` prints of the timer as `world` keeps it. */
function shown(world: World): string {
  const unitFile = world.installed ? (world.enabled ? "enabled" : "disabled") : "";
  return `UnitFileState=${unitFile}\nActiveState=${world.active ? "active" : "inactive"}\n`;
}

/** Each systemctl command the trigger may run, by its arguments, answered from `world`. */
function commands(world: World): Readonly<Record<string, () => ProcessOutcome>> {
  const set = (running: boolean) => () => {
    world.enabled = running;
    world.active = running;
    return exited(0);
  };
  return {
    [`enable --now ${FOREMAN_TICK_TIMER}`]: set(true),
    [`disable --now ${FOREMAN_TICK_TIMER}`]: set(false),
    [`stop ${FOREMAN_TICK_TIMER}`]: () => {
      world.active = false;
      return exited(0);
    },
    [`show ${FOREMAN_TICK_TIMER} --property=UnitFileState,ActiveState`]: () =>
      exited(0, shown(world)),
  };
}

/** `/usr/bin/systemctl` keeping the tick's timer as `world` says; it runs nothing else. */
function runner(world: World): ProcessRunner {
  const known = commands(world);
  return async (argv, timeout, options) => {
    world.calls.push({ argv: [...argv], timeout, env: { ...(options?.env ?? {}) } });
    if (argv[0] !== "/usr/bin/systemctl") throw new Error(`unexpected command: ${argv}`);
    const args = argv.slice(1).join(" ");
    world.events.push(`systemctl ${args}`);
    const answer = world.answers[args] ?? known[args]?.();
    if (answer === undefined) throw new Error(`unexpected systemctl ${args}`);
    return answer;
  };
}

/** A legacy schedule present or not; `remove` takes it away unless a test answers otherwise. */
function legacySchedule(
  world: World,
  present: boolean,
  answers: { find?: LegacyScheduleRead; remove?: LegacyScheduleRead } = {},
) {
  const state = { present };
  const schedule: LegacySchedule = {
    async find() {
      world.events.push("legacy find");
      return answers.find ?? { state: state.present ? "present" : "absent" };
    },
    async remove() {
      world.events.push("legacy remove");
      if (answers.remove !== undefined) return answers.remove;
      state.present = false;
      return { state: "absent" };
    },
  };
  return { schedule, state };
}

function worker(world: World): ApplySystem {
  return {
    ...system(root),
    run: runner(world),
    now: () => new Date(0),
    isRoot: () => true,
    readInput: async () => "",
    release: "0.3.0" as Release,
    lock: async () => ({ release: () => {} }),
  };
}

/** The skill an earlier release installed: its file and Claude's link to its directory. */
async function installLegacySkill(): Promise<void> {
  const [directory, link] = LEGACY_SKILL_PATHS;
  await mkdir(join(root, directory), { recursive: true });
  await writeFile(join(root, directory, "SKILL.md"), "---\nname: dispatch\n---\n");
  await mkdir(join(root, link, ".."), { recursive: true });
  await symlink("../../.agents/skills/dispatch", join(root, link), "dir");
}

async function installTimer(): Promise<void> {
  for (const path of FOREMAN_TICK_PATHS) {
    await mkdir(join(root, path, ".."), { recursive: true });
    await writeFile(join(root, path), "[Unit]\n");
  }
}

async function there(path: string): Promise<boolean> {
  return lstat(join(root, path)).then(
    () => true,
    () => false,
  );
}

async function persist(projection: DispatchProjection | string): Promise<void> {
  await mkdir(join(root, DISPATCH_PROJECTION_PATH, ".."), { recursive: true });
  await writeFile(
    join(root, DISPATCH_PROJECTION_PATH),
    typeof projection === "string" ? projection : dispatchProjectionJson(projection),
  );
}

function trigger(world: World, schedule: LegacySchedule) {
  return systemdTrigger(worker(world), TIMEOUT_MS, schedule);
}

describe("reconcile: the cutover, then the timer (dispatch-trigger §The foreman's tick timer)", () => {
  test("an active projection removes the legacy schedule and skill before it enables the timer", async () => {
    const world = newWorld();
    await installTimer();
    await installLegacySkill();
    const legacy = legacySchedule(world, true);
    const skillGoneAtEnable: boolean[] = [];
    const run = runner(world);
    const watched: ApplySystem = {
      ...worker(world),
      run: async (argv, timeout, options) => {
        if (argv.includes("enable"))
          skillGoneAtEnable.push(
            !(await there(LEGACY_SKILL_PATHS[0])) && !(await there(LEGACY_SKILL_PATHS[1])),
          );
        return run(argv, timeout, options);
      },
    };

    const answer = await systemdTrigger(watched, TIMEOUT_MS, legacy.schedule).reconcile(ACTIVE);

    expect(answer).toEqual({ state: "active", identity: FOREMAN_TICK_TIMER });
    expect(world.events).toEqual([
      "legacy remove",
      `systemctl enable --now ${FOREMAN_TICK_TIMER}`,
      `systemctl show ${FOREMAN_TICK_TIMER} --property=UnitFileState,ActiveState`,
    ]);
    expect(skillGoneAtEnable).toEqual([true]);
    expect(legacy.state.present).toBe(false);
    expect(await there(LEGACY_SKILL_PATHS[0])).toBe(false);
    expect(await there(LEGACY_SKILL_PATHS[1])).toBe(false);
    expect(world.enabled && world.active).toBe(true);
  });

  test("each systemctl command runs by its path, with a fixed environment, within the trigger's timeout", async () => {
    const world = newWorld();
    await installTimer();
    await trigger(world, legacySchedule(world, false).schedule).reconcile(ACTIVE);
    expect(world.calls.length).toBeGreaterThan(0);
    for (const call of world.calls) {
      expect(call.argv[0]).toBe("/usr/bin/systemctl");
      expect(call.timeout).toBeLessThanOrEqual(TIMEOUT_MS);
      expect(call.timeout).toBeGreaterThan(0);
      expect(call.env).toEqual(SYSTEMCTL_ENV);
    }
  });

  test("an active projection whose legacy schedule could not be removed never enables the timer", async () => {
    const world = newWorld();
    await installTimer();
    await installLegacySkill();
    const legacy = legacySchedule(world, true, {
      remove: { state: "unknown", reason: "listing the legacy dispatch schedule timed out" },
    });

    const answer = await trigger(world, legacy.schedule).reconcile(ACTIVE);

    expect(answer).toEqual({
      state: "unknown",
      reason: "listing the legacy dispatch schedule timed out",
    });
    expect(world.events).toEqual(["legacy remove"]);
    expect(world.enabled).toBe(false);
    // The skill goes whatever the schedule did.
    expect(await there(LEGACY_SKILL_PATHS[0])).toBe(false);
  });

  test.each([
    ["pending", PENDING],
    ["not requested", STOPPED],
  ])(
    "a %s projection removes the legacy schedule and skill, then disables and stops the timer",
    async (_, projection) => {
      const world = newWorld({ enabled: true, active: true });
      await installTimer();
      await installLegacySkill();
      const legacy = legacySchedule(world, true);

      const answer = await trigger(world, legacy.schedule).reconcile(projection);

      expect(answer).toEqual({ state: "absent", identity: null });
      expect(world.events).toEqual([
        "legacy remove",
        `systemctl disable --now ${FOREMAN_TICK_TIMER}`,
        `systemctl show ${FOREMAN_TICK_TIMER} --property=UnitFileState,ActiveState`,
      ]);
      expect(legacy.state.present).toBe(false);
      expect(await there(LEGACY_SKILL_PATHS[0])).toBe(false);
      expect(await there(LEGACY_SKILL_PATHS[1])).toBe(false);
      expect(world.enabled || world.active).toBe(false);
    },
  );

  test("a host without the timer's unit file has nothing to disable: systemctl is only asked", async () => {
    const world = newWorld({ installed: false });
    const answer = await trigger(world, legacySchedule(world, false).schedule).reconcile(STOPPED);
    expect(answer).toEqual({ state: "absent", identity: null });
    expect(world.events).toEqual([
      "legacy remove",
      `systemctl show ${FOREMAN_TICK_TIMER} --property=UnitFileState,ActiveState`,
      `systemctl show ${FOREMAN_TICK_TIMER} --property=UnitFileState,ActiveState`,
    ]);
  });

  test("a timer systemd still runs without its unit file is stopped, never disabled, which needs the file", async () => {
    // The file removed by hand, systemd never reloaded: the timer is loaded and running still.
    const world = newWorld({ installed: false, active: true });
    const answer = await trigger(world, legacySchedule(world, false).schedule).reconcile(STOPPED);
    expect(answer).toEqual({ state: "absent", identity: null });
    expect(world.events).toEqual([
      "legacy remove",
      `systemctl show ${FOREMAN_TICK_TIMER} --property=UnitFileState,ActiveState`,
      `systemctl stop ${FOREMAN_TICK_TIMER}`,
      `systemctl show ${FOREMAN_TICK_TIMER} --property=UnitFileState,ActiveState`,
    ]);
    expect(world.active).toBe(false);
  });

  test("a timer without its unit file that would not stop is unknown, with how systemctl ended", async () => {
    const world = newWorld({
      installed: false,
      active: true,
      answers: { [`stop ${FOREMAN_TICK_TIMER}`]: exited(1) },
    });
    const answer = await trigger(world, legacySchedule(world, false).schedule).reconcile(STOPPED);
    expect(answer).toEqual({
      state: "unknown",
      reason: `systemctl stop ${FOREMAN_TICK_TIMER} exited with status 1`,
    });
  });

  test("a stop disables the timer even when the legacy schedule could not be removed, and says why", async () => {
    const world = newWorld({ enabled: true, active: true });
    await installTimer();
    const legacy = legacySchedule(world, true, {
      remove: {
        state: "unknown",
        reason: "removing the legacy dispatch schedule exited with status 1",
      },
    });

    const answer = await trigger(world, legacy.schedule).reconcile(STOPPED);

    expect(answer).toEqual({
      state: "unknown",
      reason: "removing the legacy dispatch schedule exited with status 1",
    });
    expect(world.enabled || world.active).toBe(false);
  });

  test("a timer that would not enable is unknown, with how systemctl ended", async () => {
    const world = newWorld({
      answers: { [`enable --now ${FOREMAN_TICK_TIMER}`]: exited(1) },
    });
    await installTimer();
    const answer = await trigger(world, legacySchedule(world, false).schedule).reconcile(ACTIVE);
    expect(answer).toEqual({
      state: "unknown",
      reason: `systemctl enable --now ${FOREMAN_TICK_TIMER} exited with status 1`,
    });
  });

  test("a timer that would not disable is unknown, with how systemctl ended", async () => {
    const world = newWorld({
      enabled: true,
      active: true,
      answers: { [`disable --now ${FOREMAN_TICK_TIMER}`]: { kind: "timed_out" } },
    });
    await installTimer();
    const answer = await trigger(world, legacySchedule(world, false).schedule).reconcile(STOPPED);
    expect(answer).toEqual({
      state: "unknown",
      reason: `systemctl disable --now ${FOREMAN_TICK_TIMER} timed out`,
    });
  });

  test("a timer left otherwise than the projection declares is drift, with what differs", async () => {
    const world = newWorld({
      answers: {
        [`show ${FOREMAN_TICK_TIMER} --property=UnitFileState,ActiveState`]: exited(
          0,
          "UnitFileState=enabled\nActiveState=failed\n",
        ),
      },
    });
    await installTimer();
    const answer = await trigger(world, legacySchedule(world, false).schedule).reconcile(ACTIVE);
    expect(answer).toEqual({
      state: "drift",
      identity: FOREMAN_TICK_TIMER,
      reason: `${FOREMAN_TICK_TIMER} is not enabled and active`,
    });
  });

  test("removing the legacy skill never follows a link: the directories each one names survive", async () => {
    const world = newWorld();
    await installTimer();
    // Each skill path a link to a directory elsewhere that still holds files.
    const [directory, link] = LEGACY_SKILL_PATHS;
    const elsewhere = ["/opt/kept/agents-dispatch", "/opt/kept/claude-dispatch"] as const;
    for (const target of elsewhere) {
      await mkdir(join(root, target, "nested"), { recursive: true });
      await writeFile(join(root, target, "SKILL.md"), "kept\n");
      await writeFile(join(root, target, "nested", "file"), "kept\n");
    }
    for (const [path, target] of [
      [directory, elsewhere[0]],
      [link, elsewhere[1]],
    ] as const) {
      await mkdir(join(root, path, ".."), { recursive: true });
      await symlink(join(root, target), join(root, path), "dir");
    }

    const answer = await trigger(world, legacySchedule(world, false).schedule).reconcile(ACTIVE);

    expect(answer).toEqual({ state: "active", identity: FOREMAN_TICK_TIMER });
    expect(await there(directory)).toBe(false);
    expect(await there(link)).toBe(false);
    for (const target of elsewhere) {
      expect(await readFile(join(root, target, "SKILL.md"), "utf8")).toBe("kept\n");
      expect(await readFile(join(root, target, "nested", "file"), "utf8")).toBe("kept\n");
    }
  });

  test("a skill it cannot look at is unknown, by its error code, and the timer is never enabled", async () => {
    const world = newWorld();
    await installTimer();
    // A file where Claude's skills directory should be: looking at the link fails with ENOTDIR.
    const [, link] = LEGACY_SKILL_PATHS;
    await mkdir(join(root, link, "../.."), { recursive: true });
    await writeFile(join(root, link, ".."), "");
    const answer = await trigger(world, legacySchedule(world, false).schedule).reconcile(ACTIVE);
    expect(answer).toEqual({
      state: "unknown",
      reason: "the legacy dispatch skill could not be removed (ENOTDIR)",
    });
    expect(world.enabled).toBe(false);
  });
});

describe("inspect: the timer and any legacy leftover against the persisted projection", () => {
  test("an active projection with the timer enabled and running, and nothing legacy, is active", async () => {
    const world = newWorld({ enabled: true, active: true });
    await installTimer();
    await persist(ACTIVE);
    const answer = await trigger(world, legacySchedule(world, false).schedule).inspect();
    expect(answer).toEqual({ state: "active", identity: FOREMAN_TICK_TIMER });
  });

  test("any other projection with the timer off, and nothing legacy, is absent", async () => {
    const world = newWorld();
    await persist(STOPPED);
    const answer = await trigger(world, legacySchedule(world, false).schedule).inspect();
    expect(answer).toEqual({ state: "absent", identity: null });
  });

  test("inspection changes nothing: it only asks", async () => {
    const world = newWorld({ enabled: true, active: true });
    await installTimer();
    await installLegacySkill();
    await persist(ACTIVE);
    const legacy = legacySchedule(world, true);
    await trigger(world, legacy.schedule).inspect();
    expect(world.events).toEqual([
      "legacy find",
      `systemctl show ${FOREMAN_TICK_TIMER} --property=UnitFileState,ActiveState`,
    ]);
    expect(legacy.state.present).toBe(true);
    expect(await there(LEGACY_SKILL_PATHS[0])).toBe(true);
    expect(await there(LEGACY_SKILL_PATHS[1])).toBe(true);
  });

  test("a legacy schedule left over is drift, named", async () => {
    const world = newWorld({ enabled: true, active: true });
    await installTimer();
    await persist(ACTIVE);
    const answer = await trigger(world, legacySchedule(world, true).schedule).inspect();
    expect(answer).toEqual({
      state: "drift",
      identity: FOREMAN_TICK_TIMER,
      reason: "the legacy dispatch schedule remains",
    });
  });

  test.each([
    ["its file", 0],
    ["Claude's link", 1],
  ] as const)("a legacy skill left over is drift, named, even by %s alone", async (_, kept) => {
    const world = newWorld();
    await installLegacySkill();
    if (kept === 1) await rm(join(root, LEGACY_SKILL_PATHS[0]), { recursive: true });
    else await rm(join(root, LEGACY_SKILL_PATHS[1]));
    await persist(STOPPED);
    const answer = await trigger(world, legacySchedule(world, false).schedule).inspect();
    expect(answer).toEqual({
      state: "drift",
      identity: null,
      reason: "the legacy dispatch skill remains",
    });
  });

  test("an active projection with the timer not enabled is drift", async () => {
    const world = newWorld();
    await installTimer();
    await persist(ACTIVE);
    const answer = await trigger(world, legacySchedule(world, false).schedule).inspect();
    expect(answer).toEqual({
      state: "drift",
      identity: null,
      reason: `${FOREMAN_TICK_TIMER} is not enabled and active`,
    });
  });

  test("any other projection with the timer enabled or running is drift", async () => {
    const world = newWorld({ enabled: true, active: true });
    await installTimer();
    await persist(PENDING);
    const answer = await trigger(world, legacySchedule(world, false).schedule).inspect();
    expect(answer).toEqual({
      state: "drift",
      identity: FOREMAN_TICK_TIMER,
      reason: `${FOREMAN_TICK_TIMER} is enabled or active`,
    });
  });

  test("every difference is named, in order", async () => {
    const world = newWorld();
    await installTimer();
    await installLegacySkill();
    await persist(ACTIVE);
    const answer = await trigger(world, legacySchedule(world, true).schedule).inspect();
    expect(answer).toEqual({
      state: "drift",
      identity: null,
      reason: `the legacy dispatch schedule remains; the legacy dispatch skill remains; ${FOREMAN_TICK_TIMER} is not enabled and active`,
    });
  });

  test("a legacy skill it cannot look at is unknown, by its error code, never taken for none", async () => {
    const world = newWorld();
    const [, link] = LEGACY_SKILL_PATHS;
    await mkdir(join(root, link, "../.."), { recursive: true });
    await writeFile(join(root, link, ".."), "");
    await persist(STOPPED);
    expect(await trigger(world, legacySchedule(world, false).schedule).inspect()).toEqual({
      state: "unknown",
      reason: "the legacy dispatch skill could not be read (ENOTDIR)",
    });
  });

  test("a legacy schedule it cannot read is unknown, never taken for none", async () => {
    const world = newWorld({ enabled: true, active: true });
    await installTimer();
    await persist(ACTIVE);
    const legacy = legacySchedule(world, false, {
      find: { state: "unknown", reason: "listing the legacy dispatch schedule timed out" },
    });
    expect(await trigger(world, legacy.schedule).inspect()).toEqual({
      state: "unknown",
      reason: "listing the legacy dispatch schedule timed out",
    });
  });

  test.each([
    ["exits non-zero", exited(1)],
    ["answers nothing it knows", exited(0, "Unrelated=1\n")],
    ["times out", { kind: "timed_out" } as ProcessOutcome],
  ])("a timer systemctl %s about is unknown", async (_, outcome) => {
    const world = newWorld({
      answers: { [`show ${FOREMAN_TICK_TIMER} --property=UnitFileState,ActiveState`]: outcome },
    });
    await persist(ACTIVE);
    expect(await trigger(world, legacySchedule(world, false).schedule).inspect()).toEqual({
      state: "unknown",
      reason: `${FOREMAN_TICK_TIMER} could not be read`,
    });
  });

  test.each([
    ["missing", null, "the persisted dispatch projection could not be read (ENOENT)"],
    ["invalid", "{}\n", "the persisted dispatch projection is invalid"],
  ])("a persisted projection %s is unknown, asking nothing", async (_, text, reason) => {
    const world = newWorld();
    if (text !== null) await persist(text);
    expect(await trigger(world, legacySchedule(world, false).schedule).inspect()).toEqual({
      state: "unknown",
      reason,
    });
    expect(world.events).toEqual([]);
  });
});

describe("the one selection point", () => {
  test("chooses the foreman's tick timer, finding the legacy schedule as factory through Paseo's wrapper", async () => {
    const calls: string[][] = [];
    const world = newWorld({ enabled: true, active: true });
    const run = runner(world);
    const selected = dispatchTrigger(
      {
        ...worker(world),
        run: async (argv, timeout, options) => {
          calls.push([...argv]);
          if (argv.join(" ").endsWith("schedule ls --json")) return exited(0, "[]\n");
          return run(argv, timeout, options);
        },
      },
      TIMEOUT_MS,
    );
    await installTimer();
    await persist(ACTIVE);
    expect(await selected.inspect()).toEqual({ state: "active", identity: FOREMAN_TICK_TIMER });
    expect(calls.map((argv) => argv.slice(argv.indexOf("--") === -1 ? 0 : 4))).toEqual([
      [
        "/usr/bin/env",
        "-i",
        "HOME=/home/factory",
        "PATH=/home/factory/.local/bin:/usr/local/bin:/usr/bin:/bin",
        join(root, "/opt/fffactory/current/steps/control-plane/paseo-auth.sh"),
        "schedule",
        "ls",
        "--json",
      ],
      ["/usr/bin/systemctl", "show", FOREMAN_TICK_TIMER, "--property=UnitFileState,ActiveState"],
    ]);
  });
});
