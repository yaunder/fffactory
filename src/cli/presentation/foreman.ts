/**
 * The foreman as status's human report shows it (`docs/specs/status.md` §Foreman), laid out from
 * the `ForemanStatus` the domain reports: its host, its service and how many workers it reads,
 * its tick (how the last one ended and when, and its timer's next run), then each target it
 * cannot read; unknown, with why, when it was not inspected.
 */
import type { InspectedTick, TickTimer } from "../../domain/foreman-tick";
import type { ForemanStatus } from "../../domain/status";

const unknown = (reason: string | null) => (reason === null ? "unknown" : `unknown (${reason})`);

function timerWords({ enabled, active, next }: TickTimer): string {
  if (enabled === null) return "timer unknown";
  const state = `timer ${enabled ? "enabled" : "not enabled"}, ${active}`;
  return `${state}, ${next === null ? "no next run" : `next ${next}`}`;
}

/** `Tick: …`: the last tick's outcome and when it finished, never why, then its timer. */
function tickLine(tick: InspectedTick | null): string {
  if (tick === null) return "  Tick: unknown (its inspection does not report the tick)";
  const { last } = tick;
  const said =
    last.state === "none"
      ? "none yet"
      : last.state === "unreadable"
        ? `last ${unknown(last.reason)}`
        : `last ${last.outcome}, finished ${last.finished}`;
  return `  Tick: ${said} · ${timerWords(tick.timer)}`;
}

/** `Foreman: KEY · service STATE · reads N/M workers`, its tick and each unread target under it. */
export function foremanLines(foreman: ForemanStatus | null): string[] {
  if (foreman === null) return ["Foreman: none placed"];
  const head = `Foreman: ${foreman.key}`;
  if (foreman.state === "unknown") return [`${head} · ${unknown(foreman.reason)}`];
  const service = `service ${foreman.service}`;
  const { targets } = foreman;
  const tick = tickLine(foreman.tick);
  if (targets === null) return [`${head} · ${service} · reads ${unknown(foreman.reason)}`, tick];
  const read = targets.filter(({ state }) => state === "readable").length;
  return [
    `${head} · ${service} · reads ${read}/${targets.length} workers`,
    tick,
    ...targets.flatMap((target) =>
      target.state === "readable" ? [] : [`  ${target.key}: unknown (${target.reason})`],
    ),
  ];
}
