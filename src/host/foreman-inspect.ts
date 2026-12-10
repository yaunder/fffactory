/**
 * `host foreman inspect` on the foreman's host (`docs/specs/host-protocol.md` §foreman inspect):
 * run unprivileged over SSH as `fffactory-admin` by apply's verification, never through the
 * activator. It reports the foreman's service state and reads every target its configuration
 * names through the foreman's own reads (`readTargets`), each readable or unknown with fffactory's
 * reason. It changes nothing; the CLI judges what it reports (`domain/foreman.ts`).
 */
import { FOREMAN_SERVICE, type ForemanInspection, inspectedTargets } from "../domain/foreman";
import { HOST_PROTOCOL_VERSION } from "../domain/protocol-fields";
import type { ForemanSeams } from "./foreman-server";
import { readForemanConfiguration, readTargets } from "./foreman-read";
import { service, tokenOr, type WorkerSystem } from "./inspect";

export interface ForemanInspector {
  inspectForeman(): Promise<ForemanInspection>;
}

/** The seams the inspection reads its targets through: the server's, as another account. */
export type InspectionSeams = Pick<ForemanSeams, "targetOf" | "clock" | "budgetMs">;

const UNIT = FOREMAN_SERVICE.replace(/\.service$/, "");

export function workerForemanInspector(
  system: Pick<WorkerSystem, "root" | "run" | "hostname">,
  seams: InspectionSeams,
): ForemanInspector {
  return {
    async inspectForeman() {
      const [configuration, observed] = await Promise.all([
        readForemanConfiguration(system),
        service(system.run, UNIT),
      ]);
      const targets = configuration.ok
        ? inspectedTargets(await readTargets(configuration.configuration.targets, seams))
        : null;
      return {
        protocol_version: HOST_PROTOCOL_VERSION,
        hostname: tokenOr(system.hostname(), "unknown"),
        service: observed.state,
        configuration: configuration.ok
          ? { state: "read" }
          : { state: "unreadable", reason: configuration.reason },
        targets,
      };
    },
  };
}
