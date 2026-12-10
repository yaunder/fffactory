/**
 * The `foreman` install step (`docs/specs/host-protocol.md` §The foreman step): with the host
 * projection's `foreman`, on the foreman's host alone, the foreman's configuration and its systemd
 * service, written as root, then systemd reloaded and the service enabled and restarted, so every
 * activation serves from the release it made active; it succeeds only once the service is active
 * and its health endpoint answers `ok` on the host's tailnet address within the step's budget.
 * Without it, it disables and stops the service and removes the unit and the configuration; on a
 * host that never had the foreman it does nothing. Runs only inside locked `host apply`.
 */
import { FOREMAN_CONFIGURATION, FOREMAN_PORT, foremanConfigurationText } from "../domain/foreman";
import {
  FOREMAN_COMMAND_TIMEOUT_MS,
  FOREMAN_HEALTH_DEADLINE_MS,
  FOREMAN_SERVICE,
  FOREMAN_UNIT,
  foremanConfigurationOf,
} from "../domain/foreman-installation";
import type { HostProjection } from "../domain/host-projection";
import type { ProcessOutcome } from "../infrastructure/local-tool-probe";
import { ended } from "./failures";
import { FOREMAN_HEALTH_PATH } from "./foreman-server";
import type { WorkerSystem } from "./inspect";
import { tailscaled } from "./tailscaled";
import {
  budget,
  present,
  Refused,
  type Remaining,
  refusals,
  remove,
  type StepLog,
  type Systemctl,
  systemctl,
  write,
} from "./unit-step";

/** What of the host projection the step reads: the host's identity and what the foreman is told. */
export type ForemanInput = Pick<HostProjection, "factory_id" | "host_key" | "foreman">;

const CURL = "/usr/bin/curl";
/** curl's whole environment: no proxy, nothing of root's. */
const CURL_ENV = { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", LANG: "C" } as const;
/** Each health request's own deadline, in seconds. */
const ATTEMPT_SECONDS = 5;

/**
 * `curl` asking `url` for the foreman's health until it answers, within `waitMs`: each request
 * within 5 s, failures (a refused connection, an HTTP error) retried every second while the wait
 * allows, the last request's own deadline included. Never through a proxy; the body on its
 * standard output, read and never logged.
 */
export function foremanHealthCommand(url: string, waitMs: number): readonly string[] {
  const retrySeconds = Math.max(1, Math.floor(waitMs / 1000) - ATTEMPT_SECONDS);
  return [
    CURL,
    "--silent",
    "--fail",
    "--noproxy",
    "*",
    "--max-time",
    String(ATTEMPT_SECONDS),
    "--retry",
    String(retrySeconds),
    "--retry-all-errors",
    "--retry-delay",
    "1",
    "--retry-max-time",
    String(retrySeconds),
    url,
  ];
}

/** Why the health check failed within `waitMs`, or undefined when it answered `ok`. */
function unhealthy(outcome: ProcessOutcome, waitMs: number): string | undefined {
  if (outcome.kind === "not_found" || outcome.kind === "not_started") return ended("curl", outcome);
  if (outcome.kind === "exited" && outcome.exitCode === 0 && outcome.stdout === "ok")
    return undefined;
  return `the foreman's health endpoint did not answer ok on the tailnet address within ${Math.ceil(waitMs / 1000)} s`;
}

/**
 * The service healthy: its health endpoint answering `ok` on the host's tailnet address, where it
 * listens, within the health deadline and what is left of the step's budget, then the unit active.
 */
async function healthy(system: WorkerSystem, remaining: Remaining, run: Systemctl): Promise<void> {
  const address = await tailscaled(system.run).ipv4();
  if (!address.ok)
    throw new Refused(`the foreman's health could not be checked: ${address.reason}`);
  const waitMs = remaining(FOREMAN_HEALTH_DEADLINE_MS);
  const url = `http://${address.address}:${FOREMAN_PORT}${FOREMAN_HEALTH_PATH}`;
  const outcome: ProcessOutcome =
    waitMs <= 0
      ? { kind: "timed_out" }
      : await system.run(foremanHealthCommand(url, waitMs), waitMs, { env: CURL_ENV });
  const failure = unhealthy(outcome, Math.max(0, waitMs));
  if (failure !== undefined) throw new Refused(failure);
  await run("is-active", "--quiet", FOREMAN_SERVICE).catch((error: unknown) => {
    throw error instanceof Refused ? new Refused(`${FOREMAN_SERVICE} is not active`) : error;
  });
}

/** Configuration first, so the server finds it, then the unit, then the service restarted. */
async function install(
  system: WorkerSystem,
  remaining: Remaining,
  run: Systemctl,
  text: string,
  note: StepLog["note"],
): Promise<void> {
  await write(system.root, FOREMAN_CONFIGURATION, text);
  await note("foreman: foreman.json written");
  await write(system.root, FOREMAN_UNIT.path, FOREMAN_UNIT.text);
  await note(`foreman: ${FOREMAN_SERVICE} written`);
  await run("daemon-reload");
  await run("enable", FOREMAN_SERVICE);
  await run("restart", FOREMAN_SERVICE);
  await note(`foreman: ${FOREMAN_SERVICE} enabled and restarted`);
  await healthy(system, remaining, run);
  await note(
    `foreman: ${FOREMAN_SERVICE} active, its health endpoint answering on the tailnet address`,
  );
}

/**
 * The service disabled and stopped while its unit file is there, then the configuration and the
 * unit removed and systemd reloaded. Nothing there, nothing is done.
 */
async function uninstall(system: WorkerSystem, run: Systemctl, note: StepLog["note"]) {
  const { root } = system;
  const unit = await present(root, FOREMAN_UNIT.path);
  if (!unit && !(await present(root, FOREMAN_CONFIGURATION))) {
    await note("foreman: not placed on this host; no service to remove");
    return;
  }
  if (unit) await run("disable", "--now", FOREMAN_SERVICE);
  await remove(root, FOREMAN_CONFIGURATION);
  await remove(root, FOREMAN_UNIT.path);
  if (unit) await run("daemon-reload");
  await note("foreman: not placed on this host; its service removed");
}

/**
 * Installs the foreman while `input.foreman` is present and removes it otherwise, within
 * `budgetMs`. Returns why the step failed, in fffactory's words, or undefined. A projection the
 * foreman could not read installs nothing and removes nothing.
 */
export async function workerForemanStep(
  system: WorkerSystem,
  input: ForemanInput,
  budgetMs: number,
  log: StepLog,
): Promise<string | undefined> {
  const configured = foremanConfigurationOf(input);
  if (configured.kind === "unconfigurable") return configured.reason;
  const remaining = budget(budgetMs);
  const run = systemctl(system, remaining, FOREMAN_COMMAND_TIMEOUT_MS, log.output);
  return refusals(() =>
    configured.kind === "absent"
      ? uninstall(system, run, log.note)
      : install(
          system,
          remaining,
          run,
          foremanConfigurationText(configured.configuration),
          log.note,
        ),
  );
}
