/**
 * What the `foreman` install step installs on the foreman's host (`docs/specs/host-protocol.md`
 * §The foreman step): the foreman's configuration from the host projection, its systemd service,
 * which runs `host foreman serve` as `factory` from the active release, restarted on every
 * activation so a new release serves at once, and its tick's service and timer, which run `host
 * foreman tick` on the foreman's interval, never enabled by the step. Pure:
 * `host/foreman-step.ts` writes them.
 */
import {
  type ConfiguredPublic,
  type ConfiguredTarget,
  FOREMAN_SERVICE,
  type ForemanConfiguration,
  foremanConfigurationText,
  parseForemanConfiguration,
} from "./foreman";
import type { HostProjection } from "./host-projection";
import { WORKER_EXECUTABLE } from "./host-protocol";
import { FOREMAN_TICK_STATE_DIRECTORY } from "./foreman-tick";
import { HOST_PROTOCOL_VERSION } from "./protocol-fields";
import { RUNTIME_ACCOUNT, RUNTIME_PATH } from "./readiness";

export { FOREMAN_SERVICE };

/** Each `systemctl` command's deadline, within the step's own timeout. */
export const FOREMAN_COMMAND_TIMEOUT_MS = 60_000;

/**
 * How long the step waits, once the service is restarted, for its health endpoint to answer `ok`
 * on the host's tailnet address, within what is left of the step's own timeout.
 */
export const FOREMAN_HEALTH_DEADLINE_MS = 60_000;

/**
 * How long systemd waits for a stopped server before killing it, and again for survivors of that
 * kill: twice it stays under the 60 s command deadline, so a restart or a removal never overruns it.
 */
export const FOREMAN_STOP_TIMEOUT = "20s";

/**
 * fastmcp's settings from the environment, which the service manager could pass the server
 * (`UnsetEnvironment=`): the server gives fastmcp its transport, address, port and endpoint
 * itself, and none of these may change them or anything else of how it serves.
 */
export const FOREMAN_INHERITED_SETTINGS = [
  "FASTMCP_TRANSPORT",
  "FASTMCP_PORT",
  "FASTMCP_ENDPOINT",
  "FASTMCP_BASE_PATH",
  "FASTMCP_STATELESS",
  "FASTMCP_HOST",
] as const;

/**
 * The foreman's service: the active release's `host foreman serve` as `factory`, ordered after
 * tailscaled, whose address it listens on, and restarted after any failure without giving up, so a
 * boot before the tailnet is up still ends serving. The CLI exits 143 on systemd's SIGTERM, a stop
 * it asked for, so that is a success. Nothing ties it to the execution backend's units.
 */
export const FOREMAN_SERVICE_UNIT = `[Unit]
Description=fffactory foreman: the factory's MCP on the tailnet
Wants=network-online.target
After=network-online.target tailscaled.service
StartLimitIntervalSec=0

[Service]
Type=simple
User=${RUNTIME_ACCOUNT}
Group=${RUNTIME_ACCOUNT}
ExecStart=${WORKER_EXECUTABLE} host foreman serve
UnsetEnvironment=${FOREMAN_INHERITED_SETTINGS.join(" ")}
SuccessExitStatus=143
Restart=on-failure
RestartSec=5s
TimeoutStopSec=${FOREMAN_STOP_TIMEOUT}
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
`;

/** The unit file the step writes: where, in systemd's directory for the administrator's units. */
export const FOREMAN_UNIT = {
  path: `/etc/systemd/system/${FOREMAN_SERVICE}`,
  text: FOREMAN_SERVICE_UNIT,
} as const;

export const FOREMAN_TICK_SERVICE = "fffactory-foreman-tick.service";
export const FOREMAN_TICK_TIMER = "fffactory-foreman-tick.timer";

/** Where the step writes the tick's units, the service first. */
export const FOREMAN_TICK_PATHS = [
  `/etc/systemd/system/${FOREMAN_TICK_SERVICE}`,
  `/etc/systemd/system/${FOREMAN_TICK_TIMER}`,
] as const;

/**
 * How long one tick may run before systemd stops it. A oneshot has no start timeout by default,
 * and the timer counts the interval from the last tick's end, so a hung tick would block every
 * later one. Each of the tick's commands has its own deadline, at most 15 minutes (a preparation,
 * a launch, a GitHub or Git command); a healthy tick takes minutes, and 2 h leaves room for
 * several of those deadlines back to back while a hung tick costs at most a twelfth of the
 * longest interval (24h). Stopped, it releases its locks with its process and is not recorded.
 */
export const FOREMAN_TICK_TIMEOUT = "2h";

/**
 * One dispatch tick (`docs/specs/foreman.md` §The tick): the active release's `host foreman tick`
 * as `factory`, from its home, with `factory`'s own tools first on its PATH as the execution
 * backend's agents have them (`RUNTIME_PATH`), stopped once it overruns `FOREMAN_TICK_TIMEOUT`,
 * keeping its last tick in its own state directory, which an unprivileged inspection may read. A
 * oneshot never runs twice at once. No `[Install]`: the timer starts it, and nothing ties it to
 * the execution backend's units or the foreman's server.
 */
export const FOREMAN_TICK_SERVICE_UNIT = `[Unit]
Description=fffactory foreman: one dispatch tick across the factory's targets
Wants=network-online.target
After=network-online.target tailscaled.service

[Service]
Type=oneshot
User=${RUNTIME_ACCOUNT}
Group=${RUNTIME_ACCOUNT}
WorkingDirectory=~
Environment=PATH=${RUNTIME_PATH}
ExecStart=${WORKER_EXECUTABLE} host foreman tick
TimeoutStartSec=${FOREMAN_TICK_TIMEOUT}
StateDirectory=${FOREMAN_TICK_STATE_DIRECTORY}
StateDirectoryMode=0755
NoNewPrivileges=true
PrivateTmp=true
`;

/**
 * The tick's timer: the first tick 60 s after it is enabled (or the host boots with it enabled),
 * then each `interval` after the last one ended, a systemd time span written verbatim
 * (`foreman.dispatch.interval`, validated by factory.json's rule).
 */
export function foremanTickTimerUnit(interval: string): string {
  return `[Unit]
Description=Run the fffactory foreman's dispatch tick

[Timer]
OnActiveSec=60s
OnUnitInactiveSec=${interval}
Unit=${FOREMAN_TICK_SERVICE}

[Install]
WantedBy=timers.target
`;
}

/** One unit file the step writes: where, and its text. */
export interface ForemanUnitFile {
  readonly path: string;
  readonly text: string;
}

/** The tick's units, as the step writes them, the service first. */
export type ForemanTickUnits = readonly [service: ForemanUnitFile, timer: ForemanUnitFile];

/** The tick's units for `interval`. */
export function foremanTickUnits(interval: string): ForemanTickUnits {
  return [
    { path: FOREMAN_TICK_PATHS[0], text: FOREMAN_TICK_SERVICE_UNIT },
    { path: FOREMAN_TICK_PATHS[1], text: foremanTickTimerUnit(interval) },
  ];
}

/** The tick's units from the foreman's configuration: none without its interval. */
export function foremanTickUnitsOf(
  configuration: Pick<ForemanConfiguration, "dispatch">,
): ForemanTickUnits | undefined {
  const { interval } = configuration.dispatch;
  return interval === undefined ? undefined : foremanTickUnits(interval);
}

/** The foreman's configuration from a host projection: none, one, or why there cannot be one. */
export type ForemanInstallation =
  | { readonly kind: "absent" }
  | { readonly kind: "configured"; readonly configuration: ForemanConfiguration }
  | { readonly kind: "unconfigurable"; readonly reason: string };

/**
 * The foreman's configuration for the projection's host: its placement, its public settings and
 * its operators while it has them, its dispatch settings, the repositories placed and its targets,
 * exactly as the projection tells it; absent without the projection's `foreman`. Only one the
 * foreman itself would read back (`parseForemanConfiguration`) is made: a target without lanes,
 * whose slots the foreman could not show, makes none, and nor does a public identity without its
 * client secret's reference, with which the foreman could sign no one in.
 */
export function foremanConfigurationOf(
  projection: Pick<HostProjection, "factory_id" | "host_key" | "foreman">,
): ForemanInstallation {
  const foreman = projection.foreman;
  if (foreman === undefined) return { kind: "absent" };
  const targets: ConfiguredTarget[] = [];
  for (const target of foreman.targets) {
    const { lanes } = target;
    if (lanes === undefined)
      return { kind: "unconfigurable", reason: `the foreman's target ${target.key} has no lanes` };
    targets.push({ ...target, lanes });
  }
  const settings = configuredPublic(foreman.public);
  if (settings === null)
    return { kind: "unconfigurable", reason: "the foreman's public identity has no client secret" };
  const configuration: ForemanConfiguration = {
    protocol_version: HOST_PROTOCOL_VERSION,
    factory_id: projection.factory_id,
    host_key: projection.host_key,
    ...(settings === undefined ? {} : { public: settings }),
    ...(foreman.operators === undefined ? {} : { operators: foreman.operators }),
    dispatch: foreman.dispatch,
    repositories: foreman.repositories,
    targets,
  };
  const read = parseForemanConfiguration(foremanConfigurationText(configuration));
  if (!read.ok)
    return {
      kind: "unconfigurable",
      reason: `the foreman's configuration would be invalid: ${read.kind === "invalid" ? read.problem : "its protocol version is not supported"}`,
    };
  return { kind: "configured", configuration: read.document };
}

/**
 * A public foreman's settings as the foreman is configured with them: undefined without any, null
 * when its identity has no client secret's reference.
 */
function configuredPublic(
  settings: NonNullable<HostProjection["foreman"]>["public"],
): ConfiguredPublic | undefined | null {
  if (settings === undefined) return undefined;
  const { identity } = settings;
  const { client_secret_secret } = identity;
  if (client_secret_secret === undefined) return null;
  return { ...settings, identity: { ...identity, client_secret_secret } };
}
