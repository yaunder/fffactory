/**
 * The foreman as status's human report shows it (`docs/specs/status.md` §Foreman), laid out from
 * the `ForemanStatus` the domain reports: its host, its service and how many workers it reads,
 * then each target it cannot read; unknown, with why, when it was not inspected.
 */
import type { ForemanStatus } from "../../domain/status";

const unknown = (reason: string | null) => (reason === null ? "unknown" : `unknown (${reason})`);

/** `Foreman: KEY · service STATE · reads N/M workers`, each unread target under it. */
export function foremanLines(foreman: ForemanStatus | null): string[] {
  if (foreman === null) return ["Foreman: none placed"];
  const head = `Foreman: ${foreman.key}`;
  if (foreman.state === "unknown") return [`${head} · ${unknown(foreman.reason)}`];
  const service = `service ${foreman.service}`;
  const { targets } = foreman;
  if (targets === null) return [`${head} · ${service} · reads ${unknown(foreman.reason)}`];
  const read = targets.filter(({ state }) => state === "readable").length;
  return [
    `${head} · ${service} · reads ${read}/${targets.length} workers`,
    ...targets.flatMap((target) =>
      target.state === "readable" ? [] : [`  ${target.key}: unknown (${target.reason})`],
    ),
  ];
}
