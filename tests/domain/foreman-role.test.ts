/**
 * The foreman's roles ([decision 0005](../../docs/decisions/0005-foreman-roles.md)): who is an
 * operator, every other caller a reader, and the tools each role is served. The foreman does not
 * serve by role until #253 (T3), whose spec section these tests then join.
 */
import { describe, expect, test } from "bun:test";
import { ACTING_TOOLS } from "../../src/domain/foreman-action";
import {
  type ForemanTool,
  READ_TOOLS,
  ROLE_TOOLS,
  ROLES,
  roleOf,
} from "../../src/domain/foreman-role";

const OPERATORS = ["Operator@Example.com", "second@example.com"];

describe("a caller's role", () => {
  test("a tailnet login listed in another case is an operator; the same login from Google Workspace is a reader", () => {
    expect(roleOf({ kind: "tailnet", login: "operator@example.COM" }, OPERATORS)).toBe("operator");
    expect(roleOf({ kind: "google_workspace", login: "operator@example.com" }, OPERATORS)).toBe(
      "reader",
    );
  });

  test("a tailnet login listed exactly is an operator", () => {
    expect(roleOf({ kind: "tailnet", login: "second@example.com" }, OPERATORS)).toBe("operator");
  });

  test("a tailnet login not listed is a reader", () => {
    for (const login of ["other@example.com", "operator@example.co", "xoperator@example.com", ""])
      expect(roleOf({ kind: "tailnet", login }, OPERATORS)).toBe("reader");
  });

  test("with no operators named, every caller is a reader", () => {
    expect(roleOf({ kind: "tailnet", login: "operator@example.com" }, [])).toBe("reader");
  });

  test("a Google Workspace identity is a reader whatever is listed", () => {
    for (const login of OPERATORS)
      expect(roleOf({ kind: "google_workspace", login }, OPERATORS)).toBe("reader");
  });
});

describe("each role's tools", () => {
  test("a reader is served the four reads", () => {
    expect(ROLE_TOOLS.reader).toEqual([
      "runs_across_workers",
      "stuck_agents",
      "dispatch_status",
      "blocked_work",
    ]);
  });

  test("an operator is served the reads and the three acting tools", () => {
    expect(ROLE_TOOLS.operator).toEqual([
      "runs_across_workers",
      "stuck_agents",
      "dispatch_status",
      "blocked_work",
      "send_prompt",
      "stop_agent",
      "answer_permission",
    ]);
  });

  test("every tool is named by exactly the roles that serve it", () => {
    const servedBy = (tool: ForemanTool) => ROLES.filter((role) => ROLE_TOOLS[role].includes(tool));
    for (const tool of READ_TOOLS) expect(servedBy(tool)).toEqual(["reader", "operator"]);
    for (const tool of ACTING_TOOLS) expect(servedBy(tool)).toEqual(["operator"]);
    const named = new Set(ROLES.flatMap((role) => ROLE_TOOLS[role]));
    expect([...named].sort()).toEqual([...READ_TOOLS, ...ACTING_TOOLS].sort());
  });
});
