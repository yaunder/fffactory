/**
 * The foreman's tools and roles ([decision 0005](../../docs/decisions/0005-foreman-roles.md)):
 * every caller the authorization seam admits is a reader, served the reads, unless it is a tailnet
 * caller whose login the factory names among its operators, served the reads and the tools that
 * act. The action log (`foreman-action.ts`) records each call with its tool and its caller's role.
 * Pure.
 */
import type { CallerIdentity } from "./foreman-action";

/** The tools that only read, served to every role. */
export const READ_TOOLS = [
  "runs_across_workers",
  "stuck_agents",
  "dispatch_status",
  "blocked_work",
] as const;
export type ReadTool = (typeof READ_TOOLS)[number];

/** The tools that act. */
export const ACTING_TOOLS = ["send_prompt", "stop_agent", "answer_permission"] as const;
export type ActingTool = (typeof ACTING_TOOLS)[number];

/** Every tool the foreman serves, each logged. */
export const FOREMAN_TOOL_NAMES = [...READ_TOOLS, ...ACTING_TOOLS] as const;
export type ForemanTool = (typeof FOREMAN_TOOL_NAMES)[number];

/** Whether `tool` only reads. */
export const isReadTool = (tool: ForemanTool): tool is ReadTool =>
  (READ_TOOLS as readonly string[]).includes(tool);

export const ROLES = ["reader", "operator"] as const;
export type Role = (typeof ROLES)[number];

/**
 * A caller the seam admitted: who it accepted, and the role that gives it. A type, not an
 * interface, so it is a record fastmcp keeps as a session.
 */
export type Caller = { readonly identity: CallerIdentity; readonly role: Role };

/** The tools each role is served: a reader the reads, an operator every tool. */
export const ROLE_TOOLS: Readonly<Record<Role, readonly ForemanTool[]>> = {
  reader: READ_TOOLS,
  operator: FOREMAN_TOOL_NAMES,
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
