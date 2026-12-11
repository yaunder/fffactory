/**
 * What the `foreman` install step installs on the foreman's host (`docs/specs/host-protocol.md`
 * §The foreman step): the foreman's configuration from the host projection, and its systemd
 * service, which runs `host foreman serve` as `factory` from the active release, restarted on every
 * activation so a new release serves at once. Pure: `host/foreman-step.ts` writes them.
 */
import {
  type ConfiguredTarget,
  FOREMAN_SERVICE,
  type ForemanConfiguration,
  foremanConfigurationText,
  parseForemanConfiguration,
} from "./foreman";
import type { HostProjection } from "./host-projection";
import { WORKER_EXECUTABLE } from "./host-protocol";
import { HOST_PROTOCOL_VERSION } from "./protocol-fields";
import { RUNTIME_ACCOUNT } from "./readiness";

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
Description=fffactory foreman: the factory's read-only MCP on the tailnet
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

/** The foreman's configuration from a host projection: none, one, or why there cannot be one. */
export type ForemanInstallation =
  | { readonly kind: "absent" }
  | { readonly kind: "configured"; readonly configuration: ForemanConfiguration }
  | { readonly kind: "unconfigurable"; readonly reason: string };

/**
 * The foreman's configuration for the projection's host: its placement, its dispatch settings, the
 * repositories placed and its targets, exactly as the projection tells it; absent without the
 * projection's `foreman`. Only one the foreman itself would read back (`parseForemanConfiguration`)
 * is made, and a target without lanes, whose slots the foreman could not show, makes none.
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
  const configuration: ForemanConfiguration = {
    protocol_version: HOST_PROTOCOL_VERSION,
    factory_id: projection.factory_id,
    host_key: projection.host_key,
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
