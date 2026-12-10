/**
 * The CLI side of `host foreman inspect` (`docs/specs/host-protocol.md` §foreman inspect): runs
 * the fixed command on the foreman's host over SSH, unprivileged as `fffactory-admin`, and reads
 * the document, trusting it only for the host it asked. Anything else is not read, in fffactory's
 * words: the worker's output is never quoted.
 */
import {
  FOREMAN_INSPECT_COMMAND,
  type ForemanInspection,
  parseForemanInspection,
} from "../domain/foreman";
import type { WorkerAddress } from "../domain/tailnet";
import type { HostTransport } from "./host-transport";
import { transportFailure } from "./inspect-work";

/** Connecting, and the foreman reading every target, each within its own 12 s budget. */
export const FOREMAN_INSPECT_TIMEOUT_MS = 60_000;

export type ForemanRead =
  | { readonly kind: "inspected"; readonly inspection: ForemanInspection }
  | { readonly kind: "not_read"; readonly reason: string };

const notRead = (reason: string): ForemanRead => ({ kind: "not_read", reason });

export async function inspectForeman(
  transport: HostTransport,
  host: WorkerAddress,
): Promise<ForemanRead> {
  const outcome = await transport.run(host, FOREMAN_INSPECT_COMMAND, {
    timeoutMs: FOREMAN_INSPECT_TIMEOUT_MS,
  });
  if (outcome.kind !== "completed")
    return notRead(transportFailure(outcome, FOREMAN_INSPECT_TIMEOUT_MS));
  if (outcome.exitCode !== 0)
    return notRead(`the foreman's inspection exited with status ${outcome.exitCode}`);
  const parsed = parseForemanInspection(outcome.stdout);
  if (!parsed.ok)
    return notRead(
      parsed.kind === "unsupported_version"
        ? `the foreman's inspection speaks protocol version ${parsed.version}`
        : `its answer is not a foreman inspection: ${parsed.problem}`,
    );
  if (parsed.document.hostname.toLowerCase() !== host.hostname.toLowerCase())
    return notRead("its answer is for another host");
  return { kind: "inspected", inspection: parsed.document };
}
