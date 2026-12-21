/**
 * The `foreman` install step (host protocol §The foreman step) over a worker laid out in a
 * temporary directory, `systemctl`, `tailscale` and `curl` (the health endpoint and, for a public
 * foreman, instance metadata) answered by a scripted runner that may write to the step's log as the
 * real `systemctl` does. Nothing reaches systemd, tailscaled, instance metadata or a tailnet; the
 * health check's own `curl` command runs for real only against a loopback stand-in.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { writeSync } from "node:fs";
import {
  type FileHandle,
  mkdir,
  mkdtemp,
  open,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FOREMAN_CONFIGURATION,
  foremanConfigurationText,
  parseForemanConfiguration,
} from "../../src/domain/foreman";
import {
  FOREMAN_COMMAND_TIMEOUT_MS,
  FOREMAN_HEALTH_DEADLINE_MS,
  FOREMAN_SERVICE_UNIT,
  FOREMAN_TICK_SERVICE_UNIT,
  foremanConfigurationOf,
  foremanTickTimerUnit,
} from "../../src/domain/foreman-installation";
import { type HostProjection, projectHosts } from "../../src/domain/host-projection";
import type {
  FactoryId,
  FactoryInstance,
  HostKey,
  Release,
  SecretReference,
} from "../../src/domain/instance";
import {
  type ForemanInput,
  foremanHealthCommand,
  workerForemanStep,
} from "../../src/host/foreman-step";
import {
  bunProcessRunner,
  type ProcessOptions,
  type ProcessOutcome,
  type ProcessRunner,
} from "../../src/infrastructure/local-tool-probe";
import { system } from "./worker-scenarios";

const UNIT = "/etc/systemd/system/fffactory-foreman.service";
const SERVICE = "fffactory-foreman.service";
const TICK_SERVICE = "fffactory-foreman-tick.service";
const TICK_TIMER = "fffactory-foreman-tick.timer";
const TICK_SERVICE_UNIT = `/etc/systemd/system/${TICK_SERVICE}`;
const TICK_TIMER_UNIT = `/etc/systemd/system/${TICK_TIMER}`;
const ADDRESS = "100.101.102.103";
const HEALTH_URL = `http://${ADDRESS}:6768/health`;
const PRIVATE_ADDRESS = "10.78.1.20";
const PRIVATE_HEALTH_URL = `http://${PRIVATE_ADDRESS}:6769/health`;
const IMDS_TOKEN = "http://169.254.169.254/latest/api/token";
const IMDS_ADDRESS = "http://169.254.169.254/latest/meta-data/local-ipv4";
const BUDGET_MS = 3 * 60_000;
const SYSTEMCTL_ENV = { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", LANG: "C.UTF-8" };

const password = (key: string) =>
  `arn:aws:secretsmanager:eu-west-2:123456789012:secret:fff-aaaa1111/paseo-password-${key}-AbCdEf` as SecretReference;
const PLACED: FactoryInstance = {
  schema_version: 2,
  hosts: [
    {
      key: "builder-1" as HostKey,
      lanes: { epic: 1, issue: 1 },
      paseo_password_secret: password("builder-1"),
    },
    {
      key: "builder-2" as HostKey,
      lanes: { epic: 2, issue: 0 },
      paseo_password_secret: password("builder-2"),
    },
  ],
  foreman: {
    host: "builder-1" as HostKey,
    dispatch: {
      enabled: false,
      interval: "15min",
      provider: "claude",
    },
  },
};
/** The foreman placed on the same host, its dispatch settings declaring no interval. */
const NO_INTERVAL: ForemanInput = (() => {
  const foreman = PLACED.foreman;
  if (foreman === undefined) throw new Error("expected the foreman");
  const { interval: _, ...dispatch } = foreman.dispatch ?? {};
  const [projection] = projectHosts(
    { ...PLACED, foreman: { ...foreman, dispatch } },
    "fff-aaaa1111" as FactoryId,
    "0.3.0" as Release,
  );
  if (projection === undefined) throw new Error("expected the foreman's host's projection");
  return projection;
})();
const [FOREMAN_HOST, OTHER_HOST] = projectHosts(
  PLACED,
  "fff-aaaa1111" as FactoryId,
  "0.3.0" as Release,
) as [HostProjection, HostProjection];
const PLACED_INPUT: ForemanInput = FOREMAN_HOST;
const CLIENT_SECRET = password("foreman-google-client");
/** The same foreman, public. */
const PUBLIC_INPUT: ForemanInput = (() => {
  const foreman = PLACED.foreman;
  if (foreman === undefined) throw new Error("expected the foreman");
  const [projection] = projectHosts(
    {
      ...PLACED,
      foreman: {
        ...foreman,
        public: {
          domain_name: "foreman.clientco.com",
          certificate_arn:
            "arn:aws:acm:eu-west-2:123456789012:certificate/0e5f1c2a-3b4d-4e6f-8a9b-1c2d3e4f5a6b",
          allowed_cidrs: ["203.0.113.0/24"],
          identity: {
            kind: "google_workspace",
            hosted_domain: "clientco.com",
            client_id: "1234-abc.apps.googleusercontent.com",
            client_secret_secret: CLIENT_SECRET,
          },
        },
      },
    },
    "fff-aaaa1111" as FactoryId,
    "0.3.0" as Release,
  );
  if (projection === undefined) throw new Error("expected the foreman's host's projection");
  return projection;
})();
const NOT_PLACED: ForemanInput = OTHER_HOST;

let root: string;
let log: FileHandle;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "fffactory-foreman-step-"));
  log = await open(join(root, "foreman.log"), "w");
});
afterEach(async () => {
  await log.close();
  await rm(root, { recursive: true, force: true });
});

const at = (path: string) => join(root, path);
const exited = (exitCode: number, stdout = ""): ProcessOutcome => ({
  kind: "exited",
  exitCode,
  stdout,
  stderr: "",
});

interface Call {
  readonly argv: readonly string[];
  readonly timeoutMs: number;
  readonly options: ProcessOptions | undefined;
}

/** What the host's tools answer unless a test says otherwise. */
function answered(argv: readonly string[]): ProcessOutcome {
  const [tool] = argv;
  if (tool === "/usr/bin/tailscale") return exited(0, `${ADDRESS}\n`);
  if (tool !== "/usr/bin/curl") return exited(0);
  if (argv.at(-1) === IMDS_TOKEN) return exited(0, "AQAEAKz0token==");
  return exited(0, argv.at(-1) === IMDS_ADDRESS ? PRIVATE_ADDRESS : "ok");
}

/**
 * The host's tools: systemctl, answering exit 0 unless `answers` names the command (its arguments
 * joined) and writing a line of its own to the output it is given, as the real one does; tailscale
 * reporting the host's tailnet address; and curl, answering instance metadata with a token and the
 * host's private address, and every health endpoint `ok`.
 */
function host(answers: Record<string, ProcessOutcome> = {}) {
  const calls: Call[] = [];
  const run: ProcessRunner = async (argv, timeoutMs, options) => {
    calls.push({ argv, timeoutMs, options });
    const [tool, ...args] = argv;
    const command = args.join(" ");
    if (tool === "/usr/bin/systemctl" && options?.output !== undefined)
      writeSync(options.output, `systemctl said: ${command}\n`);
    return answers[`${tool?.split("/").at(-1)} ${command}`] ?? answered(argv);
  };
  const commands = () =>
    calls.map(({ argv }) =>
      argv[0] === "/usr/bin/curl" ? `/usr/bin/curl ${argv.at(-1)}` : argv.join(" "),
    );
  return { run, calls, commands };
}

const HEALTH_COMMAND = (seconds: number, url = HEALTH_URL) =>
  `curl ${foremanHealthCommand(url, seconds * 1000)
    .slice(1)
    .join(" ")}`;

async function step(
  run: ProcessRunner,
  input: ForemanInput = PLACED_INPUT,
  budgetMs = BUDGET_MS,
): Promise<string | undefined> {
  return workerForemanStep(system(root, { run }), input, budgetMs, {
    output: log.fd,
    note: async (line) => {
      await log.write(`${line}\n`);
    },
  });
}

const logged = () => readFile(at("foreman.log"), "utf8");
const present = (path: string) =>
  stat(at(path)).then(
    () => true,
    () => false,
  );
const mode = async (path: string) => (await stat(at(path))).mode & 0o777;

/** The configuration the foreman's host is told, as the step writes it. */
function expectedConfiguration(): string {
  const configured = foremanConfigurationOf(FOREMAN_HOST);
  if (configured.kind !== "configured") throw new Error("expected a configuration");
  return foremanConfigurationText(configured.configuration);
}

const INSTALLED = [
  "/usr/bin/systemctl daemon-reload",
  `/usr/bin/systemctl enable ${SERVICE}`,
  `/usr/bin/systemctl restart ${SERVICE}`,
  "/usr/bin/tailscale ip -4",
  `/usr/bin/curl ${HEALTH_URL}`,
  `/usr/bin/systemctl is-active --quiet ${SERVICE}`,
];

/** A public foreman's: its health asked on the private address too, before the unit's state. */
const INSTALLED_PUBLIC = [
  ...INSTALLED.slice(0, -1),
  `/usr/bin/curl ${IMDS_TOKEN}`,
  `/usr/bin/curl ${IMDS_ADDRESS}`,
  `/usr/bin/curl ${PRIVATE_HEALTH_URL}`,
  `/usr/bin/systemctl is-active --quiet ${SERVICE}`,
];

describe("the foreman step on the foreman's host (host protocol §The foreman step)", () => {
  test("writes the configuration and the unit, enables and restarts the service, and waits for it healthy", async () => {
    const { run, calls, commands } = host();
    expect(await step(run)).toBeUndefined();
    const configuration = await readFile(at(FOREMAN_CONFIGURATION), "utf8");
    expect(configuration).toBe(expectedConfiguration());
    // What the step writes, the foreman reads: its placement, dispatch settings and targets.
    const read = parseForemanConfiguration(configuration);
    expect(read.ok && read.document.dispatch).toEqual({
      enabled: false,
      interval: "15min",
      provider: "claude",
    });
    expect(read.ok && read.document.targets.map(({ key }) => key)).toEqual([
      "builder-1" as HostKey,
      "builder-2" as HostKey,
    ]);
    expect(await mode(FOREMAN_CONFIGURATION)).toBe(0o644);
    expect(await mode("/etc/fffactory")).toBe(0o755);
    expect(await readFile(at(UNIT), "utf8")).toBe(FOREMAN_SERVICE_UNIT);
    expect(await mode(UNIT)).toBe(0o644);
    expect(commands()).toEqual(INSTALLED);
    for (const { argv, timeoutMs, options } of calls) {
      if (argv[0] === "/usr/bin/systemctl") {
        expect(options?.env).toEqual(SYSTEMCTL_ENV);
        expect(options?.output).toBe(log.fd);
        expect(timeoutMs).toBeLessThanOrEqual(FOREMAN_COMMAND_TIMEOUT_MS);
        expect(timeoutMs).toBeGreaterThan(FOREMAN_COMMAND_TIMEOUT_MS - 5_000);
      }
    }
    const health = calls.find(({ argv }) => argv[0] === "/usr/bin/curl");
    expect(health?.argv.join(" ")).toBe(
      `/usr/bin/${HEALTH_COMMAND(FOREMAN_HEALTH_DEADLINE_MS / 1000)}`,
    );
    // Its body is read, never written to the log, and nothing of root's environment reaches it.
    expect(health?.options).toEqual({ env: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", LANG: "C" } });
    expect(health?.timeoutMs).toBeLessThanOrEqual(FOREMAN_HEALTH_DEADLINE_MS);
    expect(await logged()).toBe(
      [
        "foreman: foreman.json written",
        `foreman: ${SERVICE} written`,
        `foreman: ${TICK_SERVICE} and ${TICK_TIMER} written; the timer is not enabled`,
        "systemctl said: daemon-reload",
        `systemctl said: enable ${SERVICE}`,
        `systemctl said: restart ${SERVICE}`,
        `foreman: ${SERVICE} enabled and restarted`,
        `systemctl said: is-active --quiet ${SERVICE}`,
        `foreman: ${SERVICE} active, its health endpoint answering on the tailnet address`,
        "",
      ].join("\n"),
    );
  });

  test("writes the tick's units from the interval, and never enables or starts the timer", async () => {
    const { run, commands } = host();
    expect(await step(run)).toBeUndefined();
    expect(await readFile(at(TICK_SERVICE_UNIT), "utf8")).toBe(FOREMAN_TICK_SERVICE_UNIT);
    expect(await readFile(at(TICK_TIMER_UNIT), "utf8")).toBe(foremanTickTimerUnit("15min"));
    expect(await mode(TICK_SERVICE_UNIT)).toBe(0o644);
    expect(await mode(TICK_TIMER_UNIT)).toBe(0o644);
    // systemd reloads them with the foreman's unit; nothing names the tick's units.
    expect(commands()).toEqual(INSTALLED);
    for (const command of commands()) expect(command).not.toContain("fffactory-foreman-tick");
  });

  test("a changed interval rewrites the timer and reloads systemd, still never enabling it", async () => {
    expect(await step(host().run)).toBeUndefined();
    const foreman = FOREMAN_HOST.foreman;
    if (foreman === undefined) throw new Error("expected the foreman");
    const hourly: ForemanInput = {
      ...FOREMAN_HOST,
      foreman: { ...foreman, dispatch: { ...foreman.dispatch, interval: "1h" } },
    };
    const { run, commands } = host();
    expect(await step(run, hourly)).toBeUndefined();
    expect(await readFile(at(TICK_TIMER_UNIT), "utf8")).toBe(foremanTickTimerUnit("1h"));
    expect(commands()).toEqual(INSTALLED);
    // The reload alone moves an enabled timer to the new interval: systemd re-reads the unit and
    // a waiting timer recomputes its next run (host-protocol §The foreman step); no restart.
    expect(commands()).toContain("/usr/bin/systemctl daemon-reload");
  });

  test("without an interval, writes no tick units, removing those there, the timer disabled first", async () => {
    expect(await step(host().run)).toBeUndefined();
    await log.truncate(0);
    const { run, commands } = host();
    expect(await step(run, NO_INTERVAL)).toBeUndefined();
    expect(await present(TICK_SERVICE_UNIT)).toBe(false);
    expect(await present(TICK_TIMER_UNIT)).toBe(false);
    expect(await present(UNIT)).toBe(true);
    expect(commands()).toEqual([`/usr/bin/systemctl disable --now ${TICK_TIMER}`, ...INSTALLED]);
    expect(await logged()).toContain("foreman: no dispatch interval; the tick's units removed\n");
    // A host that never had them writes none and asks systemd nothing more.
    await rm(root, { recursive: true, force: true });
    await mkdir(root, { recursive: true });
    await log.close();
    log = await open(join(root, "foreman.log"), "w");
    const fresh = host();
    expect(await step(fresh.run, NO_INTERVAL)).toBeUndefined();
    expect(fresh.commands()).toEqual(INSTALLED);
    expect(await present(TICK_TIMER_UNIT)).toBe(false);
  });

  test("its log holds no configuration value and no address", async () => {
    expect(await step(host().run)).toBeUndefined();
    const text = await logged();
    for (const value of [password("builder-1"), "fff-aaaa1111", "*/15", "15min", ADDRESS])
      expect(text).not.toContain(value);
  });

  test("tells a public foreman its settings in its configuration, ARNs only, and logs none of them", async () => {
    const { run, commands } = host();
    expect(await step(run, PUBLIC_INPUT)).toBeUndefined();
    const configuration = await readFile(at(FOREMAN_CONFIGURATION), "utf8");
    const read = parseForemanConfiguration(configuration);
    expect(read.ok && read.document.public).toEqual({
      domain_name: "foreman.clientco.com",
      allowed_cidrs: ["203.0.113.0/24"],
      identity: {
        kind: "google_workspace",
        hosted_domain: "clientco.com",
        client_id: "1234-abc.apps.googleusercontent.com",
        client_secret_secret: CLIENT_SECRET,
      },
    });
    expect(configuration).not.toContain("certificate");
    expect(commands()).toEqual(INSTALLED_PUBLIC);
    const text = await logged();
    for (const value of [
      "clientco.com",
      "203.0.113.0",
      "googleusercontent",
      CLIENT_SECRET,
      ADDRESS,
      PRIVATE_ADDRESS,
      "AQAEAKz0token",
    ])
      expect(text).not.toContain(value);
    expect(text).toContain(
      `foreman: ${SERVICE} active, its health endpoint answering on the tailnet and private addresses\n`,
    );
  });

  test("asks a public foreman's health on the private address as it asks the tailnet's", async () => {
    const { run, calls } = host();
    expect(await step(run, PUBLIC_INPUT)).toBeUndefined();
    const health = calls.filter(
      ({ argv }) => argv[0] === "/usr/bin/curl" && argv.at(-1)?.endsWith("/health"),
    );
    expect(health.map(({ argv }) => argv.join(" "))).toEqual([
      `/usr/bin/${HEALTH_COMMAND(60)}`,
      `/usr/bin/${HEALTH_COMMAND(60, PRIVATE_HEALTH_URL)}`,
    ]);
    for (const { options, timeoutMs } of health) {
      expect(options).toEqual({ env: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", LANG: "C" } });
      expect(timeoutMs).toBeLessThanOrEqual(FOREMAN_HEALTH_DEADLINE_MS);
    }
  });

  test("a rerun writes the same files and restarts the service again, so a new release serves", async () => {
    expect(await step(host().run)).toBeUndefined();
    const { run, commands } = host();
    expect(await step(run)).toBeUndefined();
    expect(commands()).toEqual(INSTALLED);
    expect(await readFile(at(FOREMAN_CONFIGURATION), "utf8")).toBe(expectedConfiguration());
    expect(await readFile(at(UNIT), "utf8")).toBe(FOREMAN_SERVICE_UNIT);
  });

  test("waits for health only within what is left of the step's budget", async () => {
    const { run, calls } = host();
    expect(await step(run, PLACED_INPUT, 30_000)).toBeUndefined();
    const health = calls.find(({ argv }) => argv[0] === "/usr/bin/curl");
    expect(health?.timeoutMs).toBeLessThanOrEqual(30_000);
    expect(health?.timeoutMs).toBeGreaterThan(25_000);
    const [, ...seconds] = health?.argv.join(" ").match(/--retry-max-time (\d+)/) ?? [];
    expect(Number(seconds[0])).toBeLessThan(30);
  });
});

describe("the foreman step failing", () => {
  test("a health endpoint that never answers ok fails the step, after the service was restarted", async () => {
    for (const answer of [
      exited(7),
      exited(28),
      exited(0, "not ok"),
      { kind: "timed_out" } as const,
    ]) {
      const { run, commands } = host({ [HEALTH_COMMAND(60)]: answer });
      expect(await step(run)).toBe(
        "the foreman's health endpoint did not answer ok on the tailnet address within 60 s",
      );
      expect(commands()).toEqual(INSTALLED.slice(0, -1));
    }
  });

  test("a service that is not active once healthy fails the step", async () => {
    const { run } = host({ [`systemctl is-active --quiet ${SERVICE}`]: exited(3) });
    expect(await step(run)).toBe(`${SERVICE} is not active`);
  });

  test("a host without a tailnet address fails the step, its health never asked", async () => {
    const { run, commands } = host({ "tailscale ip -4": exited(1) });
    expect(await step(run)).toBe(
      "the foreman's health could not be checked: tailscaled did not report the host's tailnet address (exit status 1)",
    );
    expect(commands()).toEqual(INSTALLED.slice(0, 4));
  });

  test("a public foreman's health that never answers ok on the private address fails the step", async () => {
    const { run, commands } = host({
      [HEALTH_COMMAND(60, PRIVATE_HEALTH_URL)]: exited(7),
    });
    expect(await step(run, PUBLIC_INPUT)).toBe(
      "the foreman's health endpoint did not answer ok on the private address within 60 s",
    );
    expect(commands()).toEqual(INSTALLED_PUBLIC.slice(0, -1));
  });

  test("a public foreman's host without a private address fails the step, that health never asked", async () => {
    const { run: answering, commands } = host();
    // Recorded as asked, then refused, as an unreachable metadata service is.
    const run: ProcessRunner = async (argv, timeoutMs, options) => {
      const answer = await answering(argv, timeoutMs, options);
      return argv.at(-1) === IMDS_TOKEN ? exited(7) : answer;
    };
    expect(await step(run, PUBLIC_INPUT)).toBe(
      "the foreman's health could not be checked: instance metadata granted no session token (curl exited with status 7)",
    );
    expect(commands()).toEqual(INSTALLED_PUBLIC.slice(0, 6));
  });

  test("a curl that cannot start fails the step by how it ended", async () => {
    const { run } = host({ [HEALTH_COMMAND(60)]: { kind: "not_found" } });
    expect(await step(run)).toBe("curl could not be started (ENOENT)");
  });

  test("a systemctl that fails fails the step there, its own output in the log", async () => {
    const { run, commands } = host({ [`systemctl restart ${SERVICE}`]: exited(1) });
    expect(await step(run)).toBe(`systemctl restart ${SERVICE} exited with status 1`);
    expect(commands()).toEqual(INSTALLED.slice(0, 3));
    expect(await logged()).toContain(`systemctl said: restart ${SERVICE}\n`);
  });

  test("a file it cannot write fails the step by its error code, before systemd is asked", async () => {
    await mkdir(at("/etc"), { recursive: true });
    await writeFile(at("/etc/systemd"), "not a directory");
    const { run, commands } = host();
    expect(await step(run)).toBe(`writing ${UNIT} failed (ENOTDIR)`);
    expect(commands()).toEqual([]);
  });

  test("a projection the foreman could not read installs nothing and removes nothing", async () => {
    expect(await step(host().run)).toBeUndefined();
    const before = await readFile(at(FOREMAN_CONFIGURATION), "utf8");
    const foreman = FOREMAN_HOST.foreman;
    if (foreman === undefined) throw new Error("expected the foreman");
    const unlaned: ForemanInput = {
      ...FOREMAN_HOST,
      foreman: { ...foreman, targets: foreman.targets.map(({ lanes: _, ...target }) => target) },
    };
    const { run, commands } = host();
    expect(await step(run, unlaned)).toBe("the foreman's target builder-1 has no lanes");
    expect(commands()).toEqual([]);
    expect(await readFile(at(FOREMAN_CONFIGURATION), "utf8")).toBe(before);
  });

  test("a public identity without its client secret installs nothing and removes nothing", async () => {
    expect(await step(host().run)).toBeUndefined();
    const before = await readFile(at(FOREMAN_CONFIGURATION), "utf8");
    const foreman = PUBLIC_INPUT.foreman;
    if (foreman?.public === undefined) throw new Error("expected a public foreman");
    const { client_secret_secret: _, ...identity } = foreman.public.identity;
    const unsigned: ForemanInput = {
      ...PUBLIC_INPUT,
      foreman: { ...foreman, public: { ...foreman.public, identity } },
    };
    const { run, commands } = host();
    expect(await step(run, unsigned)).toBe("the foreman's public identity has no client secret");
    expect(commands()).toEqual([]);
    expect(await readFile(at(FOREMAN_CONFIGURATION), "utf8")).toBe(before);
  });

  test("an error that is not the step's own is not swallowed", async () => {
    const run: ProcessRunner = async () => {
      throw new Error("the runner broke");
    };
    await expect(step(run)).rejects.toThrow("the runner broke");
  });

  test("a step whose budget is spent before its health is asked fails without asking", async () => {
    const { run: answer, commands } = host();
    const slow: ProcessRunner = async (argv, timeoutMs, options) => {
      // The restart outlasts what is left of the step's budget.
      if (argv.includes("restart")) await Bun.sleep(1_100);
      return answer(argv, timeoutMs, options);
    };
    expect(await step(slow, PLACED_INPUT, 1_000)).toBe(
      "the foreman's health endpoint did not answer ok on the tailnet address within 0 s",
    );
    expect(commands()).toEqual(INSTALLED.slice(0, 4));
  });

  test("a step out of budget runs no command", async () => {
    const { run, commands } = host();
    expect(await step(run, PLACED_INPUT, 0)).toBe("systemctl daemon-reload timed out");
    expect(commands()).toEqual([]);
  });
});

describe("the foreman step on every other host", () => {
  test("disables the tick's timer and the service, then removes every unit and the configuration", async () => {
    expect(await step(host().run)).toBeUndefined();
    await log.truncate(0);
    const { run, commands } = host();
    expect(await step(run, NOT_PLACED)).toBeUndefined();
    expect(commands()).toEqual([
      `/usr/bin/systemctl disable --now ${TICK_TIMER}`,
      `/usr/bin/systemctl disable --now ${SERVICE}`,
      "/usr/bin/systemctl daemon-reload",
    ]);
    expect(await present(FOREMAN_CONFIGURATION)).toBe(false);
    expect(await present(UNIT)).toBe(false);
    expect(await present(TICK_SERVICE_UNIT)).toBe(false);
    expect(await present(TICK_TIMER_UNIT)).toBe(false);
    expect(await logged()).toContain("foreman: not placed on this host; its service removed\n");
  });

  test("on a host that never had it, does nothing at all", async () => {
    const { run, commands } = host();
    expect(await step(run, NOT_PLACED)).toBeUndefined();
    expect(commands()).toEqual([]);
    expect(await logged()).toBe("foreman: not placed on this host; no service to remove\n");
  });

  test("tick units left without the foreman's are removed, the timer disabled first", async () => {
    for (const path of [TICK_SERVICE_UNIT, TICK_TIMER_UNIT]) {
      await mkdir(at("/etc/systemd/system"), { recursive: true });
      await writeFile(at(path), "[Unit]\n");
    }
    const { run, commands } = host();
    expect(await step(run, NOT_PLACED)).toBeUndefined();
    expect(commands()).toEqual([
      `/usr/bin/systemctl disable --now ${TICK_TIMER}`,
      "/usr/bin/systemctl daemon-reload",
    ]);
    expect(await present(TICK_SERVICE_UNIT)).toBe(false);
    expect(await present(TICK_TIMER_UNIT)).toBe(false);
  });

  test("a configuration left without its unit is removed without asking systemd", async () => {
    await mkdir(at("/etc/fffactory"), { recursive: true });
    await writeFile(at(FOREMAN_CONFIGURATION), "{}\n");
    const { run, commands } = host();
    expect(await step(run, NOT_PLACED)).toBeUndefined();
    expect(commands()).toEqual([]);
    expect(await present(FOREMAN_CONFIGURATION)).toBe(false);
  });

  test("a service systemd cannot disable fails the step and removes nothing", async () => {
    expect(await step(host().run)).toBeUndefined();
    const { run } = host({ [`systemctl disable --now ${SERVICE}`]: exited(1) });
    expect(await step(run, NOT_PLACED)).toBe(
      `systemctl disable --now ${SERVICE} exited with status 1`,
    );
    expect(await present(FOREMAN_CONFIGURATION)).toBe(true);
    expect(await present(UNIT)).toBe(true);
  });

  test("a tick timer systemd cannot disable fails the step and removes nothing", async () => {
    expect(await step(host().run)).toBeUndefined();
    const { run, commands } = host({ [`systemctl disable --now ${TICK_TIMER}`]: exited(1) });
    expect(await step(run, NOT_PLACED)).toBe(
      `systemctl disable --now ${TICK_TIMER} exited with status 1`,
    );
    expect(commands()).toEqual([`/usr/bin/systemctl disable --now ${TICK_TIMER}`]);
    for (const path of [FOREMAN_CONFIGURATION, UNIT, TICK_SERVICE_UNIT, TICK_TIMER_UNIT])
      expect(await present(path)).toBe(true);
  });
});

describe("the health check's curl, against a loopback stand-in for the foreman's server", () => {
  // The real curl, never through a shell, exactly as the step runs it; only the address differs.
  let server: ReturnType<typeof Bun.serve> | undefined;
  afterEach(() => {
    server?.stop(true);
    server = undefined;
  });

  test("waits for a server that answers ok only after failing, and reads its body", async () => {
    let asked = 0;
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) => {
        asked += 1;
        if (new URL(request.url).pathname !== "/health") return new Response("no", { status: 404 });
        return asked < 3 ? new Response("starting", { status: 503 }) : new Response("ok");
      },
    });
    const url = `http://127.0.0.1:${server.port}/health`;
    const outcome = await bunProcessRunner(foremanHealthCommand(url, 20_000), 20_000, {
      env: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", LANG: "C" },
    });
    expect(outcome).toMatchObject({ kind: "exited", exitCode: 0, stdout: "ok" });
    expect(asked).toBe(3);
  });

  test("gives up within its wait when nothing listens", async () => {
    const closed = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") });
    const url = `http://127.0.0.1:${closed.port}/health`;
    closed.stop(true);
    const started = performance.now();
    const outcome = await bunProcessRunner(foremanHealthCommand(url, 8_000), 20_000, {
      env: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", LANG: "C" },
    });
    expect(outcome.kind === "exited" && outcome.exitCode).not.toBe(0);
    expect(performance.now() - started).toBeLessThan(8_000);
  });
});
