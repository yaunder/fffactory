/**
 * `host foreman inspect` on the foreman's host (`docs/specs/host-protocol.md` §foreman inspect):
 * the foreman's service state and every target its configuration names, read through the
 * foreman's own reads over fake `DispatchTarget`s, each readable or unknown with its reason; its
 * configuration and last tick under a temporary worker root; `systemctl` answered by a scripted
 * runner, the tick's timer among its answers. The
 * production seams read each target's password as `fffactory-admin`, with the instance role alone.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  type ConfiguredTarget,
  FOREMAN_CONFIGURATION,
  type ForemanConfiguration,
  foremanConfigurationText,
  foremanInspectionJson,
} from "../../src/domain/foreman";
import { LAST_TICK, lastTickJson } from "../../src/domain/foreman-tick";
import type { FactoryId, HostKey, SecretReference } from "../../src/domain/instance";
import type { WorkerRuns } from "../../src/domain/run";
import type { DispatchTarget } from "../../src/host/dispatch-target";
import { workerForemanInspector } from "../../src/host/foreman-inspect";
import { systemClock } from "../../src/host/clock";
import { foremanSeams } from "../../src/host/foreman-server";
import { ADMIN_INSTANCE_ROLE_AWS_ENV } from "../../src/host/secret-value";
import type { ProcessOptions, ProcessOutcome } from "../../src/infrastructure/local-tool-probe";
import { readTarget } from "../support/fake-dispatch-target";
import {
  DORMANT_TIMER,
  type ScriptedTimer,
  systemctl as scriptedSystemctl,
} from "./worker-scenarios";

const FACTORY = "fff-aaaa1111" as FactoryId;
const BUILDER = "builder-1" as HostKey;
const SPARE = "spare-1" as HostKey;
const REVIEWER = "reviewer-1" as HostKey;

function configuredTarget(key: HostKey): ConfiguredTarget {
  return {
    key,
    hostname: `${FACTORY}-${key}`,
    paseo_password_secret:
      `arn:aws:secretsmanager:eu-west-2:123456789012:secret:fff-aaaa1111/paseo-password-${key}-AbCdEf` as SecretReference,
    lanes: { epic: 1, issue: 1 },
  };
}

const CONFIGURATION: ForemanConfiguration = {
  protocol_version: 1,
  factory_id: FACTORY,
  host_key: BUILDER,
  dispatch: { enabled: true },
  repositories: [],
  targets: [configuredTarget(BUILDER), configuredTarget(SPARE), configuredTarget(REVIEWER)],
};

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function worker(configuration: string | undefined): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "fffactory-foreman-inspect-"));
  roots.push(root);
  if (configuration !== undefined) {
    const path = join(root, FOREMAN_CONFIGURATION);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, configuration);
  }
  return root;
}

/**
 * `systemctl is-active` printing `state`, as it does whatever the state, and the tick's timer as
 * `timer` says; recording each call.
 */
function systemctl(state: string, timer: ScriptedTimer = DORMANT_TIMER) {
  const calls: { argv: readonly string[]; options?: ProcessOptions }[] = [];
  const answer = scriptedSystemctl(state, timer);
  const run = async (argv: readonly string[], timeoutMs: number, options?: ProcessOptions) => {
    calls.push({ argv, ...(options === undefined ? {} : { options }) });
    return answer(argv, timeoutMs, options);
  };
  return { calls, run };
}

const SYSTEM_ENV = { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", LANG: "C" };

/** The tick's timer asked of systemd, read-only, as every inspection asks it. */
const TIMER_CALLS = [
  {
    argv: [
      "systemctl",
      "show",
      "fffactory-foreman-tick.timer",
      "--property=UnitFileState,ActiveState",
    ],
    options: { env: SYSTEM_ENV },
  },
  {
    argv: ["systemctl", "list-timers", "--all", "--output=json", "fffactory-foreman-tick.timer"],
    options: { env: SYSTEM_ENV },
  },
];

/** No tick has run; the timer is written and never enabled, as the foreman step leaves it. */
const DORMANT_TICK = {
  last: { state: "none" },
  timer: { enabled: false, active: "inactive", next: null },
} as const;

/** builder-1 answers, spare-1 is unknown, reviewer-1's adapter throws, quoting what it must not. */
function targets(key: HostKey): DispatchTarget {
  const answers: Record<string, () => Promise<WorkerRuns>> = {
    [BUILDER]: async () => ({ kind: "listed", runs: [] }),
    [SPARE]: async () => ({ kind: "unknown", reason: "Paseo could not be reached" }),
    [REVIEWER]: async () => {
      throw new Error("ws://100.64.0.9:6767 refused password hunter2");
    },
  };
  const runs = answers[key];
  if (runs === undefined) throw new Error(`no target ${key}`);
  return readTarget(runs);
}

const SEAMS = {
  targetOf: (target: ConfiguredTarget) => targets(target.key),
  clock: systemClock,
  budgetMs: 1_000,
};

describe("host foreman inspect (host protocol §foreman inspect)", () => {
  test("reports the service's state and every target, readable or unknown with its reason", async () => {
    const root = await worker(foremanConfigurationText(CONFIGURATION));
    const { calls, run } = systemctl("active");
    const inspection = await workerForemanInspector(
      { root, run, hostname: () => `${FACTORY}-builder-1` },
      SEAMS,
    ).inspectForeman();
    expect(inspection).toEqual({
      protocol_version: 1,
      hostname: "fff-aaaa1111-builder-1",
      service: "active",
      configuration: { state: "read" },
      targets: [
        { key: BUILDER, state: "readable" },
        { key: SPARE, state: "unknown", reason: "Paseo could not be reached" },
        { key: REVIEWER, state: "unknown", reason: "reading the target failed" },
      ],
      tick: DORMANT_TICK,
    });
    expect(calls).toEqual([
      {
        argv: ["systemctl", "is-active", "fffactory-foreman.service"],
        options: { env: SYSTEM_ENV },
      },
      ...TIMER_CALLS,
    ]);
  });

  test("a service that is not active is reported as systemctl prints it; anything else is unknown", async () => {
    const root = await worker(foremanConfigurationText(CONFIGURATION));
    const inspect = (state: string) =>
      workerForemanInspector(
        { root, run: systemctl(state).run, hostname: () => "host" },
        SEAMS,
      ).inspectForeman();
    expect((await inspect("failed")).service).toBe("failed");
    expect((await inspect("inactive")).service).toBe("inactive");
    expect((await inspect("garbled output")).service).toBe("unknown");
  });

  test.each([
    ["missing", undefined, "/etc/fffactory/foreman.json is missing"],
    [
      "invalid",
      "{}",
      "/etc/fffactory/foreman.json is invalid: protocol_version must be an integer",
    ],
  ])("a configuration %s is reported with its reason and no targets", async (_, text, reason) => {
    const root = await worker(text);
    const targetOf = () => {
      throw new Error("no target was expected");
    };
    expect(
      await workerForemanInspector(
        { root, run: systemctl("failed").run, hostname: () => "fff-aaaa1111-builder-1" },
        { ...SEAMS, targetOf },
      ).inspectForeman(),
    ).toEqual({
      protocol_version: 1,
      hostname: "fff-aaaa1111-builder-1",
      service: "failed",
      configuration: { state: "unreadable", reason },
      targets: null,
      tick: DORMANT_TICK,
    });
  });

  test("reports the last tick's times and outcome, never its summary or reason, and its timer", async () => {
    const root = await worker(foremanConfigurationText(CONFIGURATION));
    const failed = {
      started: "2026-12-13T10:00:00.000Z",
      finished: "2026-12-13T10:00:03.000Z",
      outcome: "failed",
      reason: "gh issue list: HTTP 502 from api.github.com",
    } as const;
    await mkdir(dirname(join(root, LAST_TICK)), { recursive: true });
    await writeFile(join(root, LAST_TICK), lastTickJson(failed));
    const { run } = systemctl("active", {
      unitFile: "enabled",
      active: "active",
      next: 1797185421127128,
    });
    const inspection = await workerForemanInspector(
      { root, run, hostname: () => "host" },
      SEAMS,
    ).inspectForeman();
    expect(inspection.tick).toEqual({
      last: {
        state: "recorded",
        started: failed.started,
        finished: failed.finished,
        outcome: "failed",
      },
      timer: { enabled: true, active: "active", next: "2026-12-13T18:10:21.127Z" },
    });
    expect(foremanInspectionJson(inspection)).not.toContain("api.github.com");
  });

  test("a last tick it cannot read is reported unreadable with why", async () => {
    const root = await worker(foremanConfigurationText(CONFIGURATION));
    await mkdir(dirname(join(root, LAST_TICK)), { recursive: true });
    await writeFile(join(root, LAST_TICK), "{");
    const inspection = await workerForemanInspector(
      { root, run: systemctl("active").run, hostname: () => "host" },
      SEAMS,
    ).inspectForeman();
    expect(inspection.tick?.last).toEqual({
      state: "unreadable",
      reason: "last-tick.json is invalid: the output is not JSON",
    });
  });

  test("a hostname that is not a short token is reported as unknown", async () => {
    const root = await worker(foremanConfigurationText(CONFIGURATION));
    const inspection = await workerForemanInspector(
      { root, run: systemctl("active").run, hostname: () => "a host" },
      SEAMS,
    ).inspectForeman();
    expect(inspection.hostname).toBe("unknown");
  });

  test("its production seams read a target's password as fffactory-admin, with the instance role alone", async () => {
    const calls: { argv: readonly string[]; options?: ProcessOptions }[] = [];
    const run = async (argv: readonly string[], _timeoutMs: number, options?: ProcessOptions) => {
      calls.push({ argv, ...(options === undefined ? {} : { options }) });
      const outcome: ProcessOutcome = {
        kind: "exited",
        exitCode: 254,
        stdout: "",
        stderr: "An error occurred (AccessDeniedException) when calling GetSecretValue: no",
      };
      return outcome;
    };
    const seams = foremanSeams({ run }, ADMIN_INSTANCE_ROLE_AWS_ENV);
    expect(await seams.targetOf(configuredTarget(BUILDER)).runs()).toEqual({
      kind: "unknown",
      reason: "Paseo password: reading its secret failed (AccessDeniedException)",
    });
    expect(calls[0]?.argv[0]).toBe("/usr/bin/aws");
    expect(calls[0]?.options).toEqual({ env: ADMIN_INSTANCE_ROLE_AWS_ENV });
    expect(ADMIN_INSTANCE_ROLE_AWS_ENV).toEqual({
      PATH: "/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
      HOME: "/home/fffactory-admin",
      LANG: "C.UTF-8",
      AWS_PAGER: "",
      AWS_CONFIG_FILE: "/dev/null",
      AWS_SHARED_CREDENTIALS_FILE: "/dev/null",
    });
  });
});
