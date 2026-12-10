/**
 * The foreman's reads of the factory (`docs/specs/foreman.md` §Reading the factory): its
 * configuration, and the three answers its tools give from every target's runs, each target
 * listed or unknown with its reason, never an empty answer in an unknown one's place.
 */
import { describe, expect, test } from "bun:test";
import {
  type ConfiguredTarget,
  dispatchStatus,
  FOREMAN_CONFIGURATION,
  FOREMAN_PORT,
  type ForemanConfiguration,
  foremanConfigurationText,
  parseForemanConfiguration,
  runsAcrossWorkers,
  stuckAgents,
  type TargetRead,
  tailnetListenAddress,
} from "../../src/domain/foreman";
import type { FactoryId, HostKey, SecretReference } from "../../src/domain/instance";
import type { Run, WorkerRuns } from "../../src/domain/run";

const FACTORY = "fff-aaaa1111" as FactoryId;
const ARN = (key: string) =>
  `arn:aws:secretsmanager:eu-west-2:123456789012:secret:fff-aaaa1111/paseo-password-${key}-AbCdEf` as SecretReference;

function target(key: string, epic = 1, issue = 1): ConfiguredTarget {
  return {
    key: key as HostKey,
    hostname: `${FACTORY}-${key}`,
    paseo_password_secret: ARN(key),
    lanes: { epic, issue },
  };
}

const BUILDER = target("builder-1", 2, 1);
const SPARE = target("spare-1", 1, 0);

const CONFIGURATION: ForemanConfiguration = {
  protocol_version: 1,
  factory_id: FACTORY,
  host_key: "builder-1" as HostKey,
  dispatch: {
    enabled: true,
    cron: "*/15 * * * *",
    timezone: "UTC",
    provider: "claude",
    model: "claude-sonnet-5",
    mode: "default",
    cwd: "/home/factory",
  },
  targets: [BUILDER, SPARE],
};

const listed = (...runs: Run[]): WorkerRuns => ({ kind: "listed", runs });
const unknown = (reason: string): WorkerRuns => ({ kind: "unknown", reason });

const EPIC_101 = { kind: "epic", repository: "product", workItem: 101 } as const;
const ISSUE_7 = { kind: "issue", repository: "product", workItem: 7 } as const;
const ASKING = [
  { kind: "question", name: "AskUserQuestion", detail: "Which colour? (Red / Blue)" },
] as const;

const WORKING_EPIC: Run = {
  id: "a1",
  state: "working",
  dispatched: true,
  work: EPIC_101,
  lane: "epic",
};
const WAITING_ISSUE: Run = {
  id: "a2",
  state: "needs_input",
  dispatched: true,
  work: ISSUE_7,
  lane: "issue",
  waiting: ASKING,
};
const FINISHED_EPIC: Run = {
  id: "a3",
  state: "finished",
  dispatched: true,
  work: EPIC_101,
  lane: "epic",
};
const RUNNING_TESTS = [
  { kind: "tool", name: "Bash", title: "Run tests", detail: "bun test" },
] as const;
const OPERATOR_WAITING: Run = {
  id: "a4",
  state: "needs_input",
  dispatched: false,
  waiting: RUNNING_TESTS,
};
const BEFORE_LANES: Run = { id: "a5", state: "working", dispatched: true, work: EPIC_101 };

describe("the foreman's configuration (foreman §Reading the factory)", () => {
  test("it lives at /etc/fffactory/foreman.json", () => {
    expect(FOREMAN_CONFIGURATION).toBe("/etc/fffactory/foreman.json");
  });

  test("its text is read back exactly as written", () => {
    const text = foremanConfigurationText(CONFIGURATION);
    expect(text.endsWith("}\n")).toBe(true);
    expect(parseForemanConfiguration(text)).toEqual({ ok: true, document: CONFIGURATION });
  });

  test("dispatch settings are kept as declared, never defaulted", () => {
    const paused = { ...CONFIGURATION, dispatch: { enabled: false } };
    const parsed = parseForemanConfiguration(foremanConfigurationText(paused));
    expect(parsed).toEqual({ ok: true, document: paused });
    const none = { ...CONFIGURATION, dispatch: {} };
    expect(parseForemanConfiguration(foremanConfigurationText(none))).toEqual({
      ok: true,
      document: none,
    });
  });

  test("its text is canonical whatever order the dispatch settings came in", () => {
    const reordered = Object.fromEntries(Object.entries(CONFIGURATION.dispatch).reverse());
    expect(foremanConfigurationText({ ...CONFIGURATION, dispatch: reordered })).toBe(
      foremanConfigurationText(CONFIGURATION),
    );
  });

  const document = () => JSON.parse(foremanConfigurationText(CONFIGURATION));
  const invalid = (change: (document: Record<string, unknown>) => void) => {
    const changed = document();
    change(changed);
    return parseForemanConfiguration(JSON.stringify(changed));
  };

  test.each([
    ["not JSON", () => parseForemanConfiguration("{")],
    ["no factory ID", () => invalid((d) => delete d.factory_id)],
    ["no placement", () => invalid((d) => delete d.host_key)],
    ["a placement naming no target", () => invalid((d) => (d.host_key = "other-1"))],
    ["no dispatch settings", () => invalid((d) => delete d.dispatch)],
    ["malformed dispatch settings", () => invalid((d) => (d.dispatch = { enabled: "yes" }))],
    ["no targets", () => invalid((d) => delete d.targets)],
    [
      "a target without lanes",
      () => invalid((d) => delete (d.targets as Record<string, unknown>[])[1]?.lanes),
    ],
    [
      "a target named for another factory",
      () =>
        invalid((d) => {
          (d.targets as Record<string, unknown>[])[0] = {
            ...(d.targets as Record<string, unknown>[])[0],
            hostname: "fff-bbbb2222-builder-1",
          };
        }),
    ],
    [
      "a target twice",
      () =>
        invalid((d) => {
          const targets = d.targets as Record<string, unknown>[];
          d.targets = [...targets, targets[0]];
        }),
    ],
  ])("%s is invalid, never a default", (_, parse) => {
    const parsed = parse();
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.kind).toBe("invalid");
  });

  test("another protocol version is refused", () => {
    expect(invalid((d) => (d.protocol_version = 2))).toEqual({
      ok: false,
      kind: "unsupported_version",
      version: 2,
    });
  });

  test("an invalid one is described without quoting its values", () => {
    const parsed = invalid((d) => (d.dispatch = { cron: "secret-looking-value", enabled: 3 }));
    expect(parsed.ok).toBe(false);
    if (!parsed.ok && parsed.kind === "invalid") expect(parsed.problem).not.toContain("secret");
  });
});

const reads = (...answers: WorkerRuns[]): TargetRead[] =>
  CONFIGURATION.targets.map((target, index) => ({
    target,
    runs: answers[index] ?? unknown("not read"),
  }));

describe("runs across workers (foreman §Reading the factory)", () => {
  test("every target is reported, in order: its runs with their state, work and lane", () => {
    expect(
      runsAcrossWorkers(reads(listed(WORKING_EPIC, OPERATOR_WAITING, BEFORE_LANES), listed())),
    ).toEqual([
      {
        key: BUILDER.key,
        kind: "listed",
        runs: [
          { id: "a1", state: "working", work: EPIC_101, lane: "epic" },
          { id: "a4", state: "needs_input" },
          { id: "a5", state: "working", work: EPIC_101 },
        ],
      },
      { key: SPARE.key, kind: "listed", runs: [] },
    ]);
  });

  test("a target that could not be read is unknown with its reason, never an empty list", () => {
    expect(
      runsAcrossWorkers(reads(unknown("reading Paseo timed out"), listed(WORKING_EPIC))),
    ).toEqual([
      { key: BUILDER.key, kind: "unknown", reason: "reading Paseo timed out" },
      {
        key: SPARE.key,
        kind: "listed",
        runs: [{ id: "a1", state: "working", work: EPIC_101, lane: "epic" }],
      },
    ]);
  });
});

describe("stuck agents (foreman §Reading the factory)", () => {
  test("each target's agents in needs_input, with what each waits on", () => {
    expect(
      stuckAgents(
        reads(
          listed(WORKING_EPIC, WAITING_ISSUE, FINISHED_EPIC, OPERATOR_WAITING),
          listed(WORKING_EPIC),
        ),
      ),
    ).toEqual([
      {
        key: BUILDER.key,
        kind: "listed",
        agents: [
          { id: "a2", work: ISSUE_7, waiting: ASKING },
          { id: "a4", waiting: RUNNING_TESTS },
        ],
      },
      { key: SPARE.key, kind: "listed", agents: [] },
    ]);
  });

  test("a waiting agent whose requests were not reported waits on none known, never dropped", () => {
    const unreported: Run = { id: "a6", state: "needs_input", dispatched: false };
    expect(stuckAgents(reads(listed(unreported), listed()))[0]).toEqual({
      key: BUILDER.key,
      kind: "listed",
      agents: [{ id: "a6", waiting: [] }],
    });
  });

  test("an unreadable target is unknown with its reason, never no stuck agents", () => {
    expect(stuckAgents(reads(listed(), unknown("Paseo refused its password")))[1]).toEqual({
      key: SPARE.key,
      kind: "unknown",
      reason: "Paseo refused its password",
    });
  });
});

describe("dispatch status (foreman §Reading the factory)", () => {
  test("the placement and dispatch settings, and per target per lane its slots against its busy dispatched runs", () => {
    const status = dispatchStatus(
      CONFIGURATION,
      reads(
        listed(WORKING_EPIC, WAITING_ISSUE, FINISHED_EPIC, OPERATOR_WAITING, BEFORE_LANES),
        listed(),
      ),
    );
    expect(status).toEqual({
      host: BUILDER.key,
      dispatch: {
        enabled: true,
        cron: "*/15 * * * *",
        timezone: "UTC",
        provider: "claude",
        model: "claude-sonnet-5",
      },
      targets: [
        {
          key: BUILDER.key,
          kind: "listed",
          slots: { epic: 2, issue: 1 },
          busy: { epic: 1, issue: 1 },
        },
        {
          key: SPARE.key,
          kind: "listed",
          slots: { epic: 1, issue: 0 },
          busy: { epic: 0, issue: 0 },
        },
      ],
    });
  });

  test("an unreadable target's lanes are unknown, its slots still shown", () => {
    const status = dispatchStatus(
      CONFIGURATION,
      reads(unknown("Paseo could not be reached"), listed()),
    );
    expect(status.targets[0]).toEqual({
      key: BUILDER.key,
      kind: "unknown",
      reason: "Paseo could not be reached",
      slots: { epic: 2, issue: 1 },
    });
    expect(status.targets[1]?.kind).toBe("listed");
  });

  test("dispatch is enabled only while its settings say so; what is not declared is left out", () => {
    expect(
      dispatchStatus({ ...CONFIGURATION, dispatch: { enabled: false } }, reads()).dispatch,
    ).toEqual({
      enabled: false,
    });
    expect(dispatchStatus({ ...CONFIGURATION, dispatch: {} }, reads()).dispatch).toEqual({
      enabled: false,
    });
  });
});

describe("where the foreman listens (foreman §The MCP surface)", () => {
  test("on port 6768", () => {
    expect(FOREMAN_PORT).toBe(6768);
  });

  test("on the one tailnet IPv4 address tailscaled reports", () => {
    expect(tailnetListenAddress("100.64.0.7\n")).toBe("100.64.0.7");
    expect(tailnetListenAddress("100.127.255.254")).toBe("100.127.255.254");
  });

  test.each([
    ["every address", "0.0.0.0\n"],
    ["loopback", "127.0.0.1\n"],
    ["another loopback", "127.1.2.3\n"],
    ["an IPv6 wildcard", "::\n"],
    ["IPv6 loopback", "::1\n"],
    ["a tailnet IPv6", "fd7a:115c:a1e0::1\n"],
    ["a private LAN", "10.0.0.5\n"],
    ["below the tailnet's range", "100.63.255.255\n"],
    ["above the tailnet's range", "100.128.0.1\n"],
    ["a malformed octet", "100.64.0.256\n"],
    ["a leading zero", "100.064.0.7\n"],
    ["two addresses", "100.64.0.7\n100.64.0.8\n"],
    ["nothing", ""],
    ["a hostname", "fff-aaaa1111-builder-1\n"],
  ])("never %s", (_, text) => {
    expect(tailnetListenAddress(text)).toBeUndefined();
  });
});
