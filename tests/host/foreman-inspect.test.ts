/**
 * `host foreman inspect` on the foreman's host (`docs/specs/host-protocol.md` §foreman inspect):
 * the foreman's service state and every target its configuration names, read through the
 * foreman's own reads over fake `DispatchTarget`s, each readable or unknown with its reason; its
 * configuration under a temporary worker root; `systemctl` answered by a scripted runner. The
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
} from "../../src/domain/foreman";
import type { FactoryId, HostKey, SecretReference } from "../../src/domain/instance";
import type { WorkerRuns } from "../../src/domain/run";
import type { DispatchTarget } from "../../src/host/dispatch-target";
import { workerForemanInspector } from "../../src/host/foreman-inspect";
import { systemClock } from "../../src/host/foreman-read";
import { foremanSeams } from "../../src/host/foreman-server";
import { ADMIN_INSTANCE_ROLE_AWS_ENV } from "../../src/host/secret-value";
import type { ProcessOptions, ProcessOutcome } from "../../src/infrastructure/local-tool-probe";
import { readTarget } from "../support/fake-dispatch-target";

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

/** `systemctl is-active` printing `state`, as it does whatever the state; recording each call. */
function systemctl(state: string) {
  const calls: { argv: readonly string[]; options?: ProcessOptions }[] = [];
  const run = async (argv: readonly string[], _timeoutMs: number, options?: ProcessOptions) => {
    calls.push({ argv, ...(options === undefined ? {} : { options }) });
    const outcome: ProcessOutcome = {
      kind: "exited",
      exitCode: state === "active" ? 0 : 3,
      stdout: `${state}\n`,
      stderr: "",
    };
    return outcome;
  };
  return { calls, run };
}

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
    });
    expect(calls).toEqual([
      {
        argv: ["systemctl", "is-active", "fffactory-foreman.service"],
        options: { env: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", LANG: "C" } },
      },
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
