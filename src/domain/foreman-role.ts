/**
 * The foreman's roles ([decision 0005](../../docs/decisions/0005-foreman-roles.md)): every caller
 * the authorization seam admits is a reader, served the reads, unless it is a tailnet caller whose
 * login the factory names among its operators, served the reads and the tools that act. Pure.
 */
import { ACTING_TOOLS, type ActingTool, type CallerIdentity } from "./foreman-action";

/** The tools that only read, served to every role. */
export const READ_TOOLS = [
  "runs_across_workers",
  "stuck_agents",
  "dispatch_status",
  "blocked_work",
] as const;
export type ReadTool = (typeof READ_TOOLS)[number];

export type ForemanTool = ReadTool | ActingTool;

export const ROLES = ["reader", "operator"] as const;
export type Role = (typeof ROLES)[number];

/** The tools each role is served: a reader the reads, an operator those and the acting tools. */
export const ROLE_TOOLS: Readonly<Record<Role, readonly ForemanTool[]>> = {
  reader: READ_TOOLS,
  operator: [...READ_TOOLS, ...ACTING_TOOLS],
};

/**
 * A caller's role: `operator` only when it was identified on the tailnet and its login is among
 * `operators`, compared without case; every other caller, every Google Workspace identity
 * included, is a `reader`.
 */
// TODO(re-evaluate when a role should nudge but not approve): split allow out of operator
// TODO(re-evaluate when an operator must act without the tailnet): let a public caller be an operator
export function roleOf(identity: CallerIdentity, operators: readonly string[]): Role {
  if (identity.kind !== "tailnet") return "reader";
  const login = identity.login.toLowerCase();
  return operators.some((operator) => operator.toLowerCase() === login) ? "operator" : "reader";
}
