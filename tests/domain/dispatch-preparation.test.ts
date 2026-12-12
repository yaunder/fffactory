/**
 * The preparation document (`docs/specs/host-protocol.md` §dispatch prepare): what `host dispatch
 * prepare ALIAS --json` prints, and the parser that reads it back from a target's output, the
 * last non-empty line, strictly, never quoting a value.
 */
import { describe, expect, test } from "bun:test";
import {
  NOT_PLACED,
  PREPARATION_HOLD_MS,
  type Preparation,
  parsePreparation,
  preparationCommand,
  preparationJson,
} from "../../src/domain/dispatch-preparation";

const PREPARED: Preparation = {
  kind: "prepared",
  repository: "product",
  checkout: "/workspace/repos/product",
  base: "origin/main",
};
const REFUSED: Preparation = {
  kind: "refused",
  repository: "product",
  reason: "DIVERGED product local main diverged from origin/main; left untouched",
};

describe("the preparation document", () => {
  test("is one line of JSON: prepared with its checkout and base, or refused with why", () => {
    expect(preparationJson(PREPARED)).toBe(
      '{"prepared":{"repository":"product","checkout":"/workspace/repos/product","base":"origin/main"}}',
    );
    expect(preparationJson(REFUSED)).toBe(
      '{"refused":{"repository":"product","reason":"DIVERGED product local main diverged from origin/main; left untouched"}}',
    );
  });

  test("stays one line whatever its reason holds", () => {
    const multiline: Preparation = { ...REFUSED, reason: "sync: ERROR\nsecond line\r\n" };
    expect(preparationJson(multiline).split("\n")).toHaveLength(1);
    expect(parsePreparation(preparationJson(multiline))).toEqual({
      ok: true,
      preparation: multiline,
    });
  });

  test("an alias the host does not place is refused in fffactory's words, naming no path", () => {
    expect(NOT_PLACED).toBe("the repository is not placed on this host");
  });
});

describe("the command a target prepares with (§dispatch prepare)", () => {
  test("is the release's fixed executable with fixed arguments, held until killed", () => {
    expect(preparationCommand("product")).toEqual([
      "/opt/fffactory/current/bin/fffactory",
      "host",
      "dispatch",
      "prepare",
      "product",
      "--json",
      "--hold",
    ]);
  });

  test.each(["", "-secret", "../secret", "a b", "$(touch pwned)", "--hold"])(
    "refuses anything but an alias, never quoting it: %p",
    (alias) => {
      expect(() => preparationCommand(alias)).toThrow("not a repository alias");
    },
  );

  test("holds for five minutes at most", () => {
    expect(PREPARATION_HOLD_MS).toBe(5 * 60_000);
  });
});

describe("reading the preparation document", () => {
  test.each([PREPARED, REFUSED])("round-trips each document", (preparation) => {
    expect(parsePreparation(preparationJson(preparation))).toEqual({ ok: true, preparation });
  });

  test("reads the last non-empty line, past whatever a terminal printed before it", () => {
    const output = [
      "factory@worker:~$ fffactory host dispatch prepare product --json",
      '{"refused":{"repository":"product","reason":"not this one"}}',
      `${preparationJson(PREPARED)}\r`,
      "",
      "  ",
    ].join("\n");
    expect(parsePreparation(output)).toEqual({ ok: true, preparation: PREPARED });
  });

  test("ignores fields it does not know, as the protocol's readers do", () => {
    const added = JSON.stringify({
      prepared: { repository: "product", checkout: "/w/product", base: "origin/main", extra: 1 },
      also: true,
    });
    expect(parsePreparation(added)).toEqual({
      ok: true,
      preparation: {
        kind: "prepared",
        repository: "product",
        checkout: "/w/product",
        base: "origin/main",
      },
    });
  });

  const SECRET = "hunter2-not-a-path";
  test.each([
    ["no output", "", "the preparation is missing"],
    ["output that is not JSON", `prepared ${SECRET}`, "the preparation is not JSON"],
    [
      "a last line that is not the document",
      `${preparationJson(PREPARED)}\ndone`,
      "the preparation is not JSON",
    ],
    ["a list", "[]", "the preparation must be an object"],
    ["neither answer", '{"other":{}}', "the preparation must be prepared or refused"],
    [
      "both answers",
      JSON.stringify({ prepared: { repository: "a" }, refused: { repository: "a" } }),
      "the preparation must be prepared or refused",
    ],
    ["an answer that is not an object", '{"prepared":"yes"}', "prepared must be an object"],
    [
      "a repository that is no alias",
      JSON.stringify({ refused: { repository: `../${SECRET}`, reason: "r" } }),
      "refused.repository is missing or malformed",
    ],
    [
      "a checkout that is not absolute",
      JSON.stringify({ prepared: { repository: "p", checkout: SECRET, base: "origin/main" } }),
      "prepared.checkout is missing or malformed",
    ],
    [
      "a checkout with a control character",
      JSON.stringify({
        prepared: { repository: "p", checkout: `/w/${SECRET}\u001b`, base: "origin/main" },
      }),
      "prepared.checkout is missing or malformed",
    ],
    [
      "a base that is not origin's",
      JSON.stringify({ prepared: { repository: "p", checkout: "/w/p", base: SECRET } }),
      "prepared.base is missing or malformed",
    ],
    [
      "a base with whitespace",
      JSON.stringify({
        prepared: { repository: "p", checkout: "/w/p", base: `origin/${SECRET} x` },
      }),
      "prepared.base is missing or malformed",
    ],
    [
      "a refusal without its reason",
      JSON.stringify({ refused: { repository: "p", reason: "" } }),
      "refused.reason is missing or malformed",
    ],
  ])("refuses %s, naming the field, never its value", (_name, output, problem) => {
    const parsed = parsePreparation(output);
    expect(parsed).toEqual({ ok: false, problem });
    expect(JSON.stringify(parsed)).not.toContain(SECRET);
  });
});
