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
  FOREMAN_TICK_PATHS,
  FOREMAN_TICK_SERVICE,
  FOREMAN_TICK_SERVICE_UNIT,
  FOREMAN_TICK_TIMEOUT,
  FOREMAN_TICK_TIMER,
  FOREMAN_UNIT,
  foremanConfigurationOf,
  foremanTickTimerUnit,
  foremanTickUnits,
  foremanTickUnitsOf,
} from "../../src/domain/foreman-installation";
import { FOREMAN_TICK_STATE, FOREMAN_TICK_STATE_DIRECTORY } from "../../src/domain/foreman-tick";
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
  ForemanIdentity,
  HostKey,
  Release,
  SecretReference,
} from "../../src/domain/instance";
import { INSTALL_STEPS } from "../../src/domain/installation";
import { RUNTIME_PATH } from "../../src/domain/readiness";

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
      mode: "default",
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

describe("the foreman's tick units (host protocol §The foreman step, foreman §The tick)", () => {
  const service = (key: string) => values(FOREMAN_TICK_SERVICE_UNIT, "Service", key);
  const timer = (interval: string, key: string) =>
    values(foremanTickTimerUnit(interval), "Timer", key);

  test("are system units installed by name, the service first, never worker services", () => {
    expect(FOREMAN_TICK_SERVICE).toBe("fffactory-foreman-tick.service");
    expect(FOREMAN_TICK_TIMER).toBe("fffactory-foreman-tick.timer");
    expect(FOREMAN_TICK_PATHS).toEqual([
      "/etc/systemd/system/fffactory-foreman-tick.service",
      "/etc/systemd/system/fffactory-foreman-tick.timer",
    ]);
    expect(foremanTickUnits("15min")).toEqual([
      { path: FOREMAN_TICK_PATHS[0], text: FOREMAN_TICK_SERVICE_UNIT },
      { path: FOREMAN_TICK_PATHS[1], text: foremanTickTimerUnit("15min") },
    ]);
    for (const name of [FOREMAN_TICK_SERVICE, FOREMAN_TICK_TIMER, "fffactory-foreman-tick"])
      expect(WORKER_SERVICES as readonly string[]).not.toContain(name);
  });

  test("the service runs one tick of the active release's `host foreman tick` as factory, from its home", () => {
    expect(service("Type")).toEqual(["oneshot"]);
    expect(service("User")).toEqual(["factory"]);
    expect(service("Group")).toEqual(["factory"]);
    expect(service("WorkingDirectory")).toEqual(["~"]);
    expect(service("ExecStart")).toEqual([
      "/opt/fffactory/current/bin/fffactory host foreman tick",
    ]);
    expect(service("NoNewPrivileges")).toEqual(["true"]);
    expect(service("PrivateTmp")).toEqual(["true"]);
  });

  test("the service searches factory's own tools first, as Paseo's daemon and its agents do", () => {
    expect(service("Environment")).toEqual([
      "PATH=/home/factory/.local/bin:/usr/local/bin:/usr/bin:/bin",
    ]);
    expect(service("Environment")).toEqual([`PATH=${RUNTIME_PATH}`]);
  });

  test("a tick that hangs is stopped within 2 h, well inside the longest interval, so the timer ticks again", () => {
    expect(service("TimeoutStartSec")).toEqual(["2h"]);
    expect(FOREMAN_TICK_TIMEOUT).toBe("2h");
  });

  test("the service keeps the last tick in its own state directory, readable by an unprivileged inspection", () => {
    expect(service("StateDirectory")).toEqual([FOREMAN_TICK_STATE_DIRECTORY]);
    expect(`/var/lib/${service("StateDirectory")[0]}`).toBe(FOREMAN_TICK_STATE);
    expect(service("StateDirectoryMode")).toEqual(["0755"]);
  });

  test("the service follows tailscaled, has no tie to the execution backend and no install section", () => {
    expect(values(FOREMAN_TICK_SERVICE_UNIT, "Unit", "After")).toEqual([
      "network-online.target tailscaled.service",
    ]);
    expect(values(FOREMAN_TICK_SERVICE_UNIT, "Unit", "Wants")).toEqual(["network-online.target"]);
    expect(FOREMAN_TICK_SERVICE_UNIT).not.toContain("paseo");
    for (const key of ["Requires", "Requisite", "BindsTo", "PartOf"])
      expect(values(FOREMAN_TICK_SERVICE_UNIT, "Unit", key)).toEqual([]);
    // The timer starts it; nothing enables the service itself.
    expect(FOREMAN_TICK_SERVICE_UNIT).not.toContain("[Install]");
  });

  test.each(["15min", "1h", "1h 30min", "90s"])(
    "the timer starts the first tick 60 s after it is enabled, then each %s after the last ended",
    (interval) => {
      expect(timer(interval, "OnActiveSec")).toEqual(["60s"]);
      expect(timer(interval, "OnUnitInactiveSec")).toEqual([interval]);
      expect(timer(interval, "Unit")).toEqual([FOREMAN_TICK_SERVICE]);
      expect(values(foremanTickTimerUnit(interval), "Install", "WantedBy")).toEqual([
        "timers.target",
      ]);
      // Nothing else schedules it: no calendar, no boot or startup offset of its own.
      for (const key of ["OnCalendar", "OnBootSec", "OnStartupSec", "Persistent"])
        expect(timer(interval, key)).toEqual([]);
    },
  );

  test("are made from the foreman's interval alone, and none without one", () => {
    const [, projection] = projectHosts(PLACED, FACTORY_ID, RELEASE);
    if (projection === undefined) throw new Error("expected the foreman's host's projection");
    const configured = foremanConfigurationOf(projection);
    if (configured.kind !== "configured") throw new Error("expected a configuration");
    expect(foremanTickUnitsOf(configured.configuration)).toEqual(foremanTickUnits("15min"));
    const { interval: _, ...dispatch } = configured.configuration.dispatch;
    expect(foremanTickUnitsOf({ ...configured.configuration, dispatch })).toBeUndefined();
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
        protocol_version: 2,
        factory_id: FACTORY_ID,
        host_key: "builder-2" as HostKey,
        dispatch: {
          enabled: true,
          interval: "15min",
          model: "claude-sonnet-5",
          mode: "default",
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
      "model",
      "mode",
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

  const CERTIFICATE =
    "arn:aws:acm:eu-west-2:123456789012:certificate/0e5f1c2a-3b4d-4e6f-8a9b-1c2d3e4f5a6b";
  const CLIENT_SECRET =
    "arn:aws:secretsmanager:eu-west-2:123456789012:secret:fff-aaaa1111/foreman-google-client-AbCdEf" as SecretReference;
  const PUBLIC = {
    domain_name: "foreman.clientco.com",
    certificate_arn: CERTIFICATE,
    allowed_cidrs: ["203.0.113.0/24"],
    identity: {
      kind: "google_workspace",
      hosted_domain: "clientco.com",
      client_id: "1234-abc.apps.googleusercontent.com",
      client_secret_secret: CLIENT_SECRET,
    },
  } as const;
  const publicly = (identity: ForemanIdentity): FactoryInstance => {
    const foreman = PLACED.foreman;
    if (foreman === undefined) throw new Error("expected the foreman");
    return { ...PLACED, foreman: { ...foreman, public: { ...PUBLIC, identity } } };
  };

  test("carries a public foreman's settings as the projection tells them: ARNs, never the certificate", () => {
    const [other, projection] = projectHosts(publicly(PUBLIC.identity), FACTORY_ID, RELEASE);
    if (other === undefined || projection === undefined) throw new Error("expected projections");
    expect(foremanConfigurationOf(other)).toEqual({ kind: "absent" });
    const configured = foremanConfigurationOf(projection);
    if (configured.kind !== "configured") throw new Error("expected a configuration");
    expect(configured.configuration.public).toEqual({
      domain_name: "foreman.clientco.com",
      allowed_cidrs: ["203.0.113.0/24"],
      identity: {
        kind: "google_workspace",
        hosted_domain: "clientco.com",
        client_id: "1234-abc.apps.googleusercontent.com",
        client_secret_secret: CLIENT_SECRET,
      },
    });
    const text = foremanConfigurationText(configured.configuration);
    expect(text).not.toContain(CERTIFICATE);
    expect(text).not.toContain("certificate");
    expect(parseForemanConfiguration(text)).toEqual({
      ok: true,
      document: configured.configuration,
    });
    // Without one, the configuration is what it was.
    const [, unpublic] = projectHosts(PLACED, FACTORY_ID, RELEASE);
    const before = unpublic && foremanConfigurationOf(unpublic);
    if (before?.kind !== "configured") throw new Error("expected a configuration");
    const { public: _, ...rest } = configured.configuration;
    expect(rest).toEqual(before.configuration);
  });

  test("carries the foreman's operators as the projection tells them, and without them is what it was", () => {
    const foreman = PLACED.foreman;
    if (foreman === undefined) throw new Error("expected the foreman");
    const operators = ["alice@example.com", "Bob@github"];
    const [other, projection] = projectHosts(
      { ...PLACED, foreman: { ...foreman, operators } },
      FACTORY_ID,
      RELEASE,
    );
    if (other === undefined || projection === undefined) throw new Error("expected projections");
    expect(foremanConfigurationOf(other)).toEqual({ kind: "absent" });
    const configured = foremanConfigurationOf(projection);
    if (configured.kind !== "configured") throw new Error("expected a configuration");
    expect(configured.configuration.operators).toEqual(operators);
    expect(parseForemanConfiguration(foremanConfigurationText(configured.configuration))).toEqual({
      ok: true,
      document: configured.configuration,
    });
    const [, unnamed] = projectHosts(PLACED, FACTORY_ID, RELEASE);
    const before = unnamed && foremanConfigurationOf(unnamed);
    if (before?.kind !== "configured") throw new Error("expected a configuration");
    const { operators: _, ...rest } = configured.configuration;
    expect(rest).toEqual(before.configuration);
  });

  test("cannot be made from a public identity without its client secret: the foreman could sign no one in", () => {
    const { client_secret_secret: _, ...identity } = PUBLIC.identity;
    const [, projection] = projectHosts(publicly(identity), FACTORY_ID, RELEASE);
    if (projection === undefined) throw new Error("expected the foreman's host's projection");
    expect(foremanConfigurationOf(projection)).toEqual({
      kind: "unconfigurable",
      reason: "the foreman's public identity has no client secret",
    });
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
