/**
 * The foreman as status's human report shows it (`docs/specs/status.md` §Foreman), laid out from
 * the `ForemanStatus` the domain reports: its host, its service and how many workers it reads,
 * its tick (how the last one ended and when, and its timer's next run), then each target it
 * cannot read; unknown, with why, when it was not inspected; then its operators, or that none is
 * named; then a public foreman's endpoint, whose words apply's Result and Next block share
 * (`docs/specs/plan-apply.md` §What apply prints).
 */
import type { ForemanEndpoint } from "../../domain/foreman-endpoint";
import type { InspectedTick, TickTimer } from "../../domain/foreman-tick";
import type { ForemanStatus } from "../../domain/status";
import { type Span, verbatim } from "./blocks";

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

/**
 * A public foreman's endpoint: its domain name, then its load balancer's DNS name, the CNAME
 * target; none yet before apply creates it; unknown, with why. Both names are data.
 */
export function endpointSpans(endpoint: ForemanEndpoint): Span[] {
  const domain = verbatim(endpoint.domainName);
  switch (endpoint.state) {
    case "created":
      return [domain, " · CNAME target ", verbatim(endpoint.target)];
    case "not_created":
      return [domain, " · no load balancer yet"];
    case "unknown":
      return [domain, " · CNAME target unknown (", verbatim(endpoint.reason), ")"];
  }
}

/**
 * The CNAME the operator points at a created endpoint's load balancer. fffactory never reads DNS,
 * so it is asked every time, never claimed done.
 */
export const cnameSpans = (
  endpoint: Extract<ForemanEndpoint, { readonly state: "created" }>,
): Span[] => [
  "Point a CNAME record for ",
  verbatim(endpoint.domainName),
  " at ",
  verbatim(endpoint.target),
  ", unless one already does: fffactory never reads or changes DNS.",
];

/** Spans as plain text, for status's unstyled lines. */
const plain = (spans: readonly Span[]): string =>
  spans.map((span) => (typeof span === "string" ? span : span.text)).join("");

/** `Public: …` and what it leaves to do: the CNAME to point, or the apply that creates it. */
function endpointLines(endpoint: ForemanEndpoint | undefined): string[] {
  if (endpoint === undefined) return [];
  const line = `  Public: ${plain(endpointSpans(endpoint))}`;
  switch (endpoint.state) {
    case "created":
      return [line, `  Next: ${plain(cnameSpans(endpoint))}`];
    case "not_created":
      return [line, "  Next: Create it with `fffactory apply`, which shows the CNAME target."];
    case "unknown":
      return [line];
  }
}

/** The foreman's head line, its tick and each unread target under it. */
function inspectionLines(foreman: ForemanStatus): string[] {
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

/** `Operators: …`: the logins factory.json names, or that none is, so nobody can act. */
function operatorsLine(operators: readonly string[]): string {
  return operators.length === 0
    ? "  Operators: none named · nobody can act through the foreman"
    : `  Operators: ${operators.join(", ")}`;
}

/**
 * `Foreman: KEY · service STATE · reads N/M workers`, its tick and each unread target under it,
 * then its operators and a public foreman's endpoint.
 */
export function foremanLines(foreman: ForemanStatus | null): string[] {
  if (foreman === null) return ["Foreman: none placed"];
  return [
    ...inspectionLines(foreman),
    operatorsLine(foreman.operators),
    ...endpointLines(foreman.endpoint),
  ];
}
