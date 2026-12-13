/**
 * docs/specs/host-protocol.md §The foreman step: the foreman's systemd unit and its configuration
 * from the host projection, as the `foreman` install step writes them. Pure.
 */
import { describe, expect, test } from "bun:test";
import {
  FOREMAN_COMMAND_TIMEOUT_MS,
  FOREMAN_HEALTH_DEADLINE_MS,
  FOREMAN_INHERITED_SETTINGS,
  FOREMAN_SERVICE,
  FOREMAN_SERVICE_UNIT,
  FOREMAN_STOP_TIMEOUT,
  FOREMAN_UNIT,
  foremanConfigurationOf,
} from "../../src/domain/foreman-installation";
import {
  FOREMAN_CONFIGURATION,
  foremanConfigurationText,
  parseForemanConfiguration,
} from "../../src/domain/foreman";
import { hostProjection, projectHosts } from "../../src/domain/host-projection";
import { WORKER_SERVICES } from "../../src/domain/host-protocol";
import type {
  FactoryId,
  FactoryInstance,
  HostKey,
  Release,
  SecretReference,
} from "../../src/domain/instance";
import { INSTALL_STEPS } from "../../src/domain/installation";

/** The unit's lines in `section`, as `[key, value]`, in order; comments and blanks left out. */
function directives(unit: string, section: string): [string, string][] {
  const lines = unit.split("\n");
  const start = lines.indexOf(`[${section}]`);
  if (start === -1) return [];
  const end = lines.findIndex((line, index) => index > start && line.startsWith("["));
  return lines
    .slice(start + 1, end === -1 ? undefined : end)
    .filter((line) => line !== "" && !line.startsWith("#"))
    .map((line) => {
      const at = line.indexOf("=");
      return [line.slice(0, at), line.slice(at + 1)];
    });
}

function values(unit: string, section: string, key: string): string[] {
  return directives(unit, section)
    .filter(([name]) => name === key)
    .map(([, value]) => value);
}

const FACTORY_ID = "fff-aaaa1111" as FactoryId;
const RELEASE = "0.3.0" as Release;
const password = (key: string) =>
  `arn:aws:secretsmanager:eu-west-2:123456789012:secret:fff-aaaa1111/paseo-password-${key}-AbCdEf` as SecretReference;
const PRODUCT = {
  key: "product",
  remote: "https://github.com/example/product",
  path: "product",
  branch: "main",
};
const PLACED: FactoryInstance = {
  schema_version: 2,
  repositories: [PRODUCT],
  hosts: [
    {
      key: "builder-1" as HostKey,
      lanes: { epic: 1, issue: 1 },
      paseo_password_secret: password("builder-1"),
      repositories: ["product"],
    },
    {
      key: "builder-2" as HostKey,
      lanes: { epic: 2, issue: 0 },
      paseo_password_secret: password("builder-2"),
    },
  ],
  foreman: {
    host: "builder-2" as HostKey,
    dispatch: {
      model: "claude-sonnet-5",
      interval: "15min",
      enabled: true,
      cron: "*/15 * * * *",
    },
  },
};

describe("the foreman's service (host protocol §The foreman step)", () => {
  test("is a system unit installed by name, never a worker service apply's verification checks", () => {
    expect(FOREMAN_SERVICE).toBe("fffactory-foreman.service");
    expect(FOREMAN_UNIT).toEqual({
      path: "/etc/systemd/system/fffactory-foreman.service",
      text: FOREMAN_SERVICE_UNIT,
    });
    expect(WORKER_SERVICES as readonly string[]).not.toContain("fffactory-foreman");
    expect(WORKER_SERVICES as readonly string[]).not.toContain(FOREMAN_SERVICE);
  });

  test("runs the active release's `host foreman serve` as factory, a stop by SIGTERM a success", () => {
    const service = (key: string) => values(FOREMAN_SERVICE_UNIT, "Service", key);
    expect(service("Type")).toEqual(["simple"]);
    expect(service("User")).toEqual(["factory"]);
    expect(service("Group")).toEqual(["factory"]);
    expect(service("ExecStart")).toEqual([
      "/opt/fffactory/current/bin/fffactory host foreman serve",
    ]);
    // The CLI's interrupt handling exits 128 + 15 on SIGTERM, systemd's stop signal.
    expect(service("SuccessExitStatus")).toEqual(["143"]);
    expect(service("KillSignal")).toEqual([]);
    expect(service("TimeoutStopSec")).toEqual([FOREMAN_STOP_TIMEOUT]);
    expect(service("NoNewPrivileges")).toEqual(["true"]);
    expect(service("PrivateTmp")).toEqual(["true"]);
  });

  test("restarts after a failure, never giving up, once tailscaled is ordered before it", () => {
    expect(values(FOREMAN_SERVICE_UNIT, "Service", "Restart")).toEqual(["on-failure"]);
    expect(values(FOREMAN_SERVICE_UNIT, "Service", "RestartSec")).toEqual(["5s"]);
    expect(values(FOREMAN_SERVICE_UNIT, "Unit", "StartLimitIntervalSec")).toEqual(["0"]);
    expect(values(FOREMAN_SERVICE_UNIT, "Unit", "After")).toEqual([
      "network-online.target tailscaled.service",
    ]);
    expect(values(FOREMAN_SERVICE_UNIT, "Unit", "Wants")).toEqual(["network-online.target"]);
    expect(values(FOREMAN_SERVICE_UNIT, "Install", "WantedBy")).toEqual(["multi-user.target"]);
  });

  test("sets no fastmcp setting, and drops any the service manager could pass", () => {
    expect(FOREMAN_SERVICE_UNIT).not.toMatch(/^Environment=/m);
    expect(FOREMAN_INHERITED_SETTINGS).toEqual([
      "FASTMCP_TRANSPORT",
      "FASTMCP_PORT",
      "FASTMCP_ENDPOINT",
      "FASTMCP_BASE_PATH",
      "FASTMCP_STATELESS",
      "FASTMCP_HOST",
    ]);
    expect(values(FOREMAN_SERVICE_UNIT, "Service", "UnsetEnvironment")).toEqual([
      FOREMAN_INHERITED_SETTINGS.join(" "),
    ]);
  });

  test("has no tie to the execution backend's units", () => {
    expect(FOREMAN_SERVICE_UNIT).not.toContain("paseo");
    for (const key of ["Requires", "Requisite", "BindsTo", "PartOf"])
      expect(values(FOREMAN_SERVICE_UNIT, "Unit", key)).toEqual([]);
  });

  test("stops within each command's deadline, and its health is waited for within the step's", () => {
    // Twice the stop timeout, a kill's survivors waited for too, stays within a command's deadline.
    expect(2 * Number.parseInt(FOREMAN_STOP_TIMEOUT, 10) * 1000).toBeLessThan(
      FOREMAN_COMMAND_TIMEOUT_MS,
    );
    const step = INSTALL_STEPS.find(({ name }) => name === "foreman");
    expect(step?.timeoutMs ?? 0).toBeGreaterThan(
      FOREMAN_HEALTH_DEADLINE_MS + (3 * FOREMAN_COMMAND_TIMEOUT_MS) / 2,
    );
  });
});

describe("the foreman's configuration from the host projection (host protocol §The foreman step)", () => {
  test("is what the foreman's host is told: its placement, dispatch settings, repositories and targets", () => {
    const [, projection] = projectHosts(PLACED, FACTORY_ID, RELEASE);
    if (projection === undefined) throw new Error("expected the foreman's host's projection");
    const configured = foremanConfigurationOf(projection);
    expect(configured).toEqual({
      kind: "configured",
      configuration: {
        protocol_version: 1,
        factory_id: FACTORY_ID,
        host_key: "builder-2" as HostKey,
        dispatch: {
          enabled: true,
          interval: "15min",
          cron: "*/15 * * * *",
          model: "claude-sonnet-5",
        },
        repositories: [PRODUCT],
        targets: [
          {
            key: "builder-1" as HostKey,
            hostname: "fff-aaaa1111-builder-1",
            paseo_password_secret: password("builder-1"),
            lanes: { epic: 1, issue: 1 },
            repositories: ["product"],
          },
          {
            key: "builder-2" as HostKey,
            hostname: "fff-aaaa1111-builder-2",
            paseo_password_secret: password("builder-2"),
            lanes: { epic: 2, issue: 0 },
          },
        ],
      },
    });
    if (configured.kind !== "configured") throw new Error("expected a configuration");
    // Declared out of factory.json's order, carried in it: the interval right after enabled.
    expect(Object.keys(configured.configuration.dispatch)).toEqual([
      "enabled",
      "interval",
      "cron",
      "model",
    ]);
    // What the step writes, the foreman reads back exactly.
    const text = foremanConfigurationText(configured.configuration);
    expect(parseForemanConfiguration(text)).toEqual({
      ok: true,
      document: configured.configuration,
    });
    expect(FOREMAN_CONFIGURATION).toBe("/etc/fffactory/foreman.json");
  });

  test("is none on every other host, and on any while no foreman is placed", () => {
    const [other] = projectHosts(PLACED, FACTORY_ID, RELEASE);
    if (other === undefined) throw new Error("expected another host's projection");
    expect(foremanConfigurationOf(other)).toEqual({ kind: "absent" });
    const { foreman: _, ...unplaced } = PLACED;
    for (const projection of projectHosts(unplaced, FACTORY_ID, RELEASE))
      expect(foremanConfigurationOf(projection)).toEqual({ kind: "absent" });
  });

  test("cannot be made from targets without lanes: the foreman would not know their slots", () => {
    const projection = hostProjection(
      FACTORY_ID,
      "builder-1" as HostKey,
      RELEASE,
      undefined,
      undefined,
      undefined,
      {
        dispatch: {},
        repositories: [],
        targets: [
          {
            key: "builder-1" as HostKey,
            hostname: "fff-aaaa1111-builder-1",
            lanes: { epic: 1, issue: 1 },
          },
          { key: "builder-2" as HostKey, hostname: "fff-aaaa1111-builder-2" },
        ],
      },
    );
    expect(foremanConfigurationOf(projection)).toEqual({
      kind: "unconfigurable",
      reason: "the foreman's target builder-2 has no lanes",
    });
  });

  test("cannot be made unless the foreman would read it: its own host among its targets, none twice", () => {
    const projection = hostProjection(
      FACTORY_ID,
      "builder-1" as HostKey,
      RELEASE,
      undefined,
      undefined,
      undefined,
      {
        dispatch: {},
        repositories: [],
        targets: [
          {
            key: "builder-2" as HostKey,
            hostname: "fff-aaaa1111-builder-2",
            lanes: { epic: 1, issue: 1 },
          },
        ],
      },
    );
    expect(foremanConfigurationOf(projection)).toEqual({
      kind: "unconfigurable",
      reason: "the foreman's configuration would be invalid: host_key names no target",
    });
    const target = {
      key: "builder-1" as HostKey,
      hostname: "fff-aaaa1111-builder-1",
      lanes: { epic: 1, issue: 1 },
    };
    const twice = hostProjection(
      FACTORY_ID,
      "builder-1" as HostKey,
      RELEASE,
      undefined,
      undefined,
      undefined,
      { dispatch: {}, repositories: [], targets: [target, target] },
    );
    expect(foremanConfigurationOf(twice)).toEqual({
      kind: "unconfigurable",
      reason: "the foreman's configuration would be invalid: targets name a host twice",
    });
  });

  test("cannot be made unless every repository a target places is carried, once", () => {
    const told = (repositories: (typeof PRODUCT)[], placed: string[]) =>
      foremanConfigurationOf(
        hostProjection(
          FACTORY_ID,
          "builder-1" as HostKey,
          RELEASE,
          undefined,
          undefined,
          undefined,
          {
            dispatch: {},
            repositories,
            targets: [
              {
                key: "builder-1" as HostKey,
                hostname: "fff-aaaa1111-builder-1",
                lanes: { epic: 1, issue: 1 },
                repositories: placed,
              },
            ],
          },
        ),
      );
    expect(told([PRODUCT], ["product"]).kind).toBe("configured");
    expect(told([], ["product"])).toEqual({
      kind: "unconfigurable",
      reason:
        "the foreman's configuration would be invalid: targets[0].repositories name a repository the configuration does not carry",
    });
    expect(told([PRODUCT, PRODUCT], ["product"])).toEqual({
      kind: "unconfigurable",
      reason: "the foreman's configuration would be invalid: repositories name a repository twice",
    });
  });
});
