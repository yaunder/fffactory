/**
 * The foreman's reads of the factory (`docs/specs/foreman.md` §Reading the factory): its
 * configuration, and the four answers its tools give from every target's runs, blocked work's
 * from the last tick's skips too, each target listed or unknown with its reason, never an empty
 * answer in an unknown one's place.
 */
import { describe, expect, test } from "bun:test";
import type { Skipped } from "../../src/domain/dispatch-policy";
import {
  ACT_TEXT_LIMIT,
  actRefusal,
  admitAct,
  type AnswerCall,
  answerMessage,
  blockedWork,
  type ConfiguredPublic,
  type ConfiguredTarget,
  dispatchStatus,
  FOREMAN_CONFIGURATION,
  FOREMAN_PORT,
  FOREMAN_PUBLIC_PORT,
  type ForemanConfiguration,
  foremanConfigurationText,
  type ListedPullRequest,
  type OpenPullRequest,
  parseForemanConfiguration,
  type RepositoryPulls,
  runPullRequest,
  runsAcrossWorkers,
  stuckAgents,
  type TargetRead,
  FOREMAN_INSPECT_COMMAND,
  type ForemanInspection,
  type ForemanObservation,
  foremanInspectionJson,
  foremanVerdict,
  inspectedTargets,
  parseForemanInspection,
  type TargetPresence,
  targetPresence,
  targetReach,
  privateListenAddress,
  tailnetListenAddress,
} from "../../src/domain/foreman";
import {
  type ForemanTick,
  inspectedTick,
  inspectedTickFields,
  type LastTickRead,
} from "../../src/domain/foreman-tick";
import type { MachineInventory, MachineState } from "../../src/domain/status";
import type { PeerView, TailnetPeer } from "../../src/domain/tailnet";
import type { FactoryId, HostKey, SecretReference } from "../../src/domain/instance";
import { placedCheckout } from "../../src/domain/repository-registration";
import type { Run, WorkerRuns } from "../../src/domain/run";

const FACTORY = "fff-aaaa1111" as FactoryId;
const ARN = (key: string) =>
  `arn:aws:secretsmanager:eu-west-2:123456789012:secret:fff-aaaa1111/paseo-password-${key}-AbCdEf` as SecretReference;

function target(
  key: string,
  epic = 1,
  issue = 1,
  repositories?: readonly string[],
): ConfiguredTarget {
  return {
    key: key as HostKey,
    hostname: `${FACTORY}-${key}`,
    paseo_password_secret: ARN(key),
    lanes: { epic, issue },
    ...(repositories === undefined ? {} : { repositories }),
  };
}

const repository = (key: string) => ({
  key,
  remote: `https://github.com/example/${key}`,
  path: `checkouts/${key}`,
  branch: "main",
});

const BUILDER = target("builder-1", 2, 1, ["tools", "product"]);
// A host that places nothing: factory.json declares no placement for it.
const SPARE = target("spare-1", 1, 0);

const CONFIGURATION: ForemanConfiguration = {
  protocol_version: 2,
  factory_id: FACTORY,
  host_key: "builder-1" as HostKey,
  dispatch: {
    enabled: true,
    interval: "15min",
    provider: "claude",
    model: "claude-sonnet-5",
    mode: "default",
  },
  repositories: [repository("product"), repository("tools")],
  targets: [BUILDER, SPARE],
};

const listed = (...runs: Run[]): WorkerRuns => ({ kind: "listed", runs });
const unknown = (reason: string): WorkerRuns => ({ kind: "unknown", reason });

const EPIC_101 = { kind: "epic", repository: "product", workItem: 101 } as const;
const ISSUE_7 = { kind: "issue", repository: "product", workItem: 7 } as const;
const ASKING = [
  {
    id: "permission-ask",
    kind: "question",
    name: "AskUserQuestion",
    detail: "Which colour? (Red / Blue)",
  },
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
  { id: "permission-bash", kind: "tool", name: "Bash", title: "Run tests", detail: "bun test" },
] as const;
const OPERATOR_WAITING: Run = {
  id: "a4",
  state: "needs_input",
  dispatched: false,
  waiting: RUNNING_TESTS,
};
const BEFORE_LANES: Run = { id: "a5", state: "working", dispatched: true, work: EPIC_101 };

/** The last tick skipped, its timer enabled and waiting for the next. */
const TICK: ForemanTick = {
  last: {
    state: "recorded",
    started: "2026-12-13T10:00:00.000Z",
    finished: "2026-12-13T10:00:01.000Z",
    outcome: "skipped",
    reason: "dispatch is not active for this host",
  },
  timer: { enabled: true, active: "active", next: "2026-12-13T10:15:01.000Z" },
};

describe("the foreman's configuration (foreman §Reading the factory)", () => {
  test("it lives at /etc/fffactory/foreman.json", () => {
    expect(FOREMAN_CONFIGURATION).toBe("/etc/fffactory/foreman.json");
  });

  test("its text is read back exactly as written", () => {
    const text = foremanConfigurationText(CONFIGURATION);
    expect(text.endsWith("}\n")).toBe(true);
    expect(parseForemanConfiguration(text)).toEqual({ ok: true, document: CONFIGURATION });
  });

  test("it carries the tick's interval, as factory.json declares it, right after enabled", () => {
    const document = JSON.parse(foremanConfigurationText(CONFIGURATION));
    expect(document.dispatch.interval).toBe("15min");
    expect(Object.keys(document.dispatch).slice(0, 2)).toEqual(["enabled", "interval"]);
    const invalid = { ...CONFIGURATION, dispatch: { ...CONFIGURATION.dispatch, interval: "15m" } };
    expect(parseForemanConfiguration(foremanConfigurationText(invalid)).ok).toBe(false);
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

  test("it carries every placed repository and each target's keys, in order, never defaulted", () => {
    const document = JSON.parse(foremanConfigurationText(CONFIGURATION));
    expect(Object.keys(document)).toEqual([
      "protocol_version",
      "factory_id",
      "host_key",
      "dispatch",
      "repositories",
      "targets",
    ]);
    expect(document.repositories).toEqual([repository("product"), repository("tools")]);
    expect(Object.keys(document.repositories[0])).toEqual(["key", "remote", "path", "branch"]);
    expect(document.targets[0].repositories).toEqual(["tools", "product"]);
    expect("repositories" in document.targets[1]).toBe(false);
    const none = { ...CONFIGURATION, repositories: [], targets: [target("builder-1"), SPARE] };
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

  const targets = (d: Record<string, unknown>) => d.targets as Record<string, unknown>[];
  const repositories = (d: Record<string, unknown>) => d.repositories as Record<string, unknown>[];

  test.each([
    [
      "no repositories",
      (d: Record<string, unknown>) => delete d.repositories,
      "repositories must be an array",
    ],
    [
      "a repository not an entry",
      (d: Record<string, unknown>) => (d.repositories = ["secret-product"]),
      "repositories[0] is missing or malformed",
    ],
    [
      "a repository without its branch",
      (d: Record<string, unknown>) => delete repositories(d)[1]?.branch,
      "repositories[1] is missing or malformed",
    ],
    [
      "a repository with another remote than GitHub's",
      (d: Record<string, unknown>) => {
        (repositories(d)[0] as Record<string, unknown>).remote = "https://secret.example/product";
      },
      "repositories[0] is missing or malformed",
    ],
    [
      "a repository's path escaping the repository root",
      (d: Record<string, unknown>) => {
        (repositories(d)[0] as Record<string, unknown>).path = "../secret";
      },
      "repositories[0] is missing or malformed",
    ],
    [
      "a repository with an unknown field",
      (d: Record<string, unknown>) => {
        (repositories(d)[0] as Record<string, unknown>).token = "secret";
      },
      "repositories[0] is missing or malformed",
    ],
    [
      "a repository twice",
      (d: Record<string, unknown>) => {
        d.repositories = [...repositories(d), { ...repository("product"), path: "secret" }];
      },
      "repositories name a repository twice",
    ],
    [
      "a target's placement not a list of keys",
      (d: Record<string, unknown>) => {
        (targets(d)[0] as Record<string, unknown>).repositories = "secret-product";
      },
      "targets[0].repositories is missing or malformed",
    ],
    [
      "a target's placement holding a malformed key",
      (d: Record<string, unknown>) => {
        (targets(d)[0] as Record<string, unknown>).repositories = ["-secret"];
      },
      "targets[0].repositories is missing or malformed",
    ],
    [
      "a target naming a repository the configuration does not carry",
      (d: Record<string, unknown>) => {
        (targets(d)[1] as Record<string, unknown>).repositories = ["secret-product"];
      },
      "targets[1].repositories name a repository the configuration does not carry",
    ],
    [
      "a target naming a repository twice",
      (d: Record<string, unknown>) => {
        (targets(d)[0] as Record<string, unknown>).repositories = ["product", "product"];
      },
      "targets[0].repositories name a repository twice",
    ],
  ])("%s is invalid, its problem quoting no value", (_, change, problem) => {
    expect(invalid(change)).toEqual({ ok: false, kind: "invalid", problem });
    expect(problem).not.toContain("secret");
  });

  const PUBLIC: ConfiguredPublic = {
    domain_name: "foreman.clientco.com",
    allowed_cidrs: ["203.0.113.0/24"],
    identity: {
      kind: "google_workspace",
      hosted_domain: "clientco.com",
      client_id: "1234-abc.apps.googleusercontent.com",
      client_secret_secret:
        "arn:aws:secretsmanager:eu-west-2:123456789012:secret:fff-aaaa1111/foreman-google-client-AbCdEf" as SecretReference,
    },
  };
  const PUBLIC_CONFIGURATION: ForemanConfiguration = { ...CONFIGURATION, public: PUBLIC };

  test("a public foreman's settings follow its placement, as the projection tells them, and are read back exactly", () => {
    const text = foremanConfigurationText(PUBLIC_CONFIGURATION);
    const document = JSON.parse(text);
    expect(Object.keys(document)).toEqual([
      "protocol_version",
      "factory_id",
      "host_key",
      "public",
      "dispatch",
      "repositories",
      "targets",
    ]);
    expect(document.public).toEqual(PUBLIC);
    expect(Object.keys(document.public)).toEqual(["domain_name", "allowed_cidrs", "identity"]);
    expect(parseForemanConfiguration(text)).toEqual({ ok: true, document: PUBLIC_CONFIGURATION });
    const { allowed_cidrs: _, ...everySource } = PUBLIC;
    const open = { ...CONFIGURATION, public: everySource };
    expect(parseForemanConfiguration(foremanConfigurationText(open))).toEqual({
      ok: true,
      document: open,
    });
    // Without one, the text is what it was: no `public` at all.
    expect("public" in JSON.parse(foremanConfigurationText(CONFIGURATION))).toBe(false);
    expect(invalid((d) => (d.public = "foreman.secret.example"))).toEqual({
      ok: false,
      kind: "invalid",
      problem: "public is missing or malformed",
    });
  });

  const invalidPublic = (change: (document: Record<string, unknown>) => void) => {
    const changed = JSON.parse(foremanConfigurationText(PUBLIC_CONFIGURATION));
    change(changed.public);
    return parseForemanConfiguration(JSON.stringify(changed));
  };
  const identity = (d: Record<string, unknown>) => d.identity as Record<string, unknown>;

  test.each([
    [
      "with its certificate, which the host has no use for",
      (d: Record<string, unknown>) => {
        d.certificate_arn =
          "arn:aws:acm:eu-west-2:123456789012:certificate/0e5f1c2a-3b4d-4e6f-8a9b-1c2d3e4f5a6b";
      },
      "public is missing or malformed",
    ],
    [
      "a malformed domain name",
      (d: Record<string, unknown>) => (d.domain_name = "secret..example"),
      "public is missing or malformed",
    ],
    [
      "no source admitted",
      (d: Record<string, unknown>) => (d.allowed_cidrs = []),
      "public is missing or malformed",
    ],
    [
      "an identity of another kind",
      (d: Record<string, unknown>) => (identity(d).kind = "secret_provider"),
      "public is missing or malformed",
    ],
    [
      "a client secret's value in its reference's place",
      (d: Record<string, unknown>) => (identity(d).client_secret_secret = "raw-secret-value"),
      "public is missing or malformed",
    ],
    [
      "no client secret's reference: the foreman could sign no one in",
      (d: Record<string, unknown>) => delete identity(d).client_secret_secret,
      "public.identity.client_secret_secret is missing or malformed",
    ],
  ])("a public foreman's settings %s are invalid, quoting no value", (_, change, problem) => {
    expect(invalidPublic(change)).toEqual({ ok: false, kind: "invalid", problem });
    expect(problem).not.toContain("secret-value");
  });

  const OPERATORS = ["alice@example.com", "Bob@github"];

  test("the foreman's operators follow its public settings, as the projection tells them, and are read back exactly", () => {
    const operating: ForemanConfiguration = { ...PUBLIC_CONFIGURATION, operators: OPERATORS };
    const text = foremanConfigurationText(operating);
    const document = JSON.parse(text);
    expect(Object.keys(document)).toEqual([
      "protocol_version",
      "factory_id",
      "host_key",
      "public",
      "operators",
      "dispatch",
      "repositories",
      "targets",
    ]);
    expect(document.operators).toEqual(OPERATORS);
    expect(parseForemanConfiguration(text)).toEqual({ ok: true, document: operating });
    const tailnetOnly = { ...CONFIGURATION, operators: OPERATORS };
    expect(parseForemanConfiguration(foremanConfigurationText(tailnetOnly))).toEqual({
      ok: true,
      document: tailnetOnly,
    });
    // Without them, the text is what it was: no `operators` at all.
    expect("operators" in JSON.parse(foremanConfigurationText(CONFIGURATION))).toBe(false);
  });

  test.each([
    ["none", []],
    ["not a list", "secret@example.com"],
    ["a login with a blank", ["secret example"]],
    ["a login named twice without case", ["secret@example.com", "SECRET@example.com"]],
    ["an entry that is no login", [1]],
  ])("operators %s are invalid, quoting no login", (_, operators) => {
    const parsed = invalid((d) => (d.operators = operators));
    expect(parsed).toEqual({
      ok: false,
      kind: "invalid",
      problem: "operators is missing or malformed",
    });
  });

  test("another protocol version is refused", () => {
    expect(invalid((d) => (d.protocol_version = 3))).toEqual({
      ok: false,
      kind: "unsupported_version",
      version: 3,
    });
  });

  test("an invalid one is described without quoting its values", () => {
    const parsed = invalid((d) => (d.dispatch = { provider: "secret-looking-value", enabled: 3 }));
    expect(parsed.ok).toBe(false);
    if (!parsed.ok && parsed.kind === "invalid") expect(parsed.problem).not.toContain("secret");
  });
});

/** No repository listed: every run's pull request is none. */
const NO_PULLS: readonly RepositoryPulls[] = [];
const NONE = { kind: "none" } as const;

const reads = (...answers: WorkerRuns[]): TargetRead[] =>
  CONFIGURATION.targets.map((target, index) => ({
    target,
    runs: answers[index] ?? unknown("not read"),
  }));

describe("runs across workers (foreman §Reading the factory)", () => {
  test("every target is reported, in order: its runs with their state, work, lane and pull request", () => {
    expect(
      runsAcrossWorkers(
        reads(listed(WORKING_EPIC, OPERATOR_WAITING, BEFORE_LANES), listed()),
        NO_PULLS,
      ),
    ).toEqual([
      {
        key: BUILDER.key,
        kind: "listed",
        runs: [
          { id: "a1", state: "working", work: EPIC_101, lane: "epic", pr: NONE },
          { id: "a4", state: "needs_input", pr: NONE },
          { id: "a5", state: "working", work: EPIC_101, pr: NONE },
        ],
      },
      { key: SPARE.key, kind: "listed", runs: [] },
    ]);
  });

  test("a target that could not be read is unknown with its reason, never an empty list", () => {
    expect(
      runsAcrossWorkers(reads(unknown("reading Paseo timed out"), listed(WORKING_EPIC)), NO_PULLS),
    ).toEqual([
      { key: BUILDER.key, kind: "unknown", reason: "reading Paseo timed out" },
      {
        key: SPARE.key,
        kind: "listed",
        runs: [{ id: "a1", state: "working", work: EPIC_101, lane: "epic", pr: NONE }],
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
        NO_PULLS,
      ),
    ).toEqual([
      {
        key: BUILDER.key,
        kind: "listed",
        agents: [
          { id: "a2", work: ISSUE_7, pr: NONE, waiting: ASKING },
          { id: "a4", pr: NONE, waiting: RUNNING_TESTS },
        ],
      },
      { key: SPARE.key, kind: "listed", agents: [] },
    ]);
  });

  test("a waiting agent whose requests were not reported waits on none known, never dropped", () => {
    const unreported: Run = { id: "a6", state: "needs_input", dispatched: false };
    expect(stuckAgents(reads(listed(unreported), listed()), NO_PULLS)[0]).toEqual({
      key: BUILDER.key,
      kind: "listed",
      agents: [{ id: "a6", pr: NONE, waiting: [] }],
    });
  });

  test("an unreadable target is unknown with its reason, never no stuck agents", () => {
    expect(
      stuckAgents(reads(listed(), unknown("Paseo refused its password")), NO_PULLS)[1],
    ).toEqual({
      key: SPARE.key,
      kind: "unknown",
      reason: "Paseo refused its password",
    });
  });
});

describe("a run's open pull request (foreman §The reads)", () => {
  const PR_273: OpenPullRequest = {
    number: 273,
    title: "T3 — Runs show their open PR",
    branch: "feat/x",
    url: "https://github.com/example/product/pull/273",
    author: "octocat",
    draft: false,
  };
  const TOOLS_9: OpenPullRequest = {
    number: 9,
    title: "Tools on the same branch name",
    branch: "feat/x",
    url: "https://github.com/example/tools/pull/9",
    author: "hubot",
    draft: true,
  };
  const OTHER_BRANCH: OpenPullRequest = { ...PR_273, number: 274, branch: "feat/y" };
  /** `pull` as gh lists it from its own repository's head. */
  const sameRepository = (pull: OpenPullRequest): ListedPullRequest => ({
    ...pull,
    crossRepository: false,
  });
  /** A fork's pull request whose head branch is also named `feat/x`. */
  const FORK_900: ListedPullRequest = {
    ...PR_273,
    number: 900,
    title: "A fork's feat/x",
    url: "https://github.com/example/product/pull/900",
    author: "stranger",
    crossRepository: true,
  };
  const PRODUCT = repository("product");
  const TOOLS = repository("tools");
  const PULLS: readonly RepositoryPulls[] = [
    {
      repository: PRODUCT,
      pulls: { kind: "listed", pulls: [OTHER_BRANCH, PR_273].map(sameRepository) },
    },
    { repository: TOOLS, pulls: { kind: "listed", pulls: [sameRepository(TOOLS_9)] } },
  ];
  /** `product` listing `pulls`, `tools` as in `PULLS`. */
  const productListing = (...pulls: ListedPullRequest[]): readonly RepositoryPulls[] => [
    { repository: PRODUCT, pulls: { kind: "listed", pulls } },
    PULLS[1] as RepositoryPulls,
  ];
  const ON_FEAT_X = { branch: "feat/x", base: "main" } as const;
  /** A dispatched run for `product`'s epic 101 working on `feat/x`. */
  const DISPATCHED: Run = { ...WORKING_EPIC, workspace: ON_FEAT_X };
  /** An agent a person started in `checkout`, on `feat/x`. */
  const handStarted = (checkout: string): Run => ({
    id: "h1",
    state: "working",
    dispatched: false,
    workspace: { ...ON_FEAT_X, project: placedCheckout(checkout) },
  });

  test("a run on feat/x in product shows product's open PR headed feat/x", () => {
    expect(runPullRequest(DISPATCHED, BUILDER, PULLS)).toEqual({ kind: "open", ...PR_273 });
  });

  test("a fork's PR headed by a branch of the same name is never the run's", () => {
    expect(runPullRequest(DISPATCHED, BUILDER, productListing(FORK_900))).toEqual(NONE);
    expect(
      runPullRequest(DISPATCHED, BUILDER, productListing(FORK_900, sameRepository(PR_273))),
    ).toEqual({ kind: "open", ...PR_273 });
  });

  test("a PR gh did not say is from the same repository is skipped, never guessed", () => {
    expect(runPullRequest(DISPATCHED, BUILDER, productListing(PR_273))).toEqual(NONE);
  });

  test("the same branch in two repositories: each run shows its own repository's PR", () => {
    const toolsRun: Run = {
      ...DISPATCHED,
      id: "a9",
      work: { kind: "issue", repository: "tools", workItem: 3 },
      lane: "issue",
    };
    expect(runPullRequest(DISPATCHED, BUILDER, PULLS)).toMatchObject({ number: 273 });
    expect(runPullRequest(toolsRun, BUILDER, PULLS)).toMatchObject({ number: 9 });
  });

  test("a hand-started agent is matched by its project path to a repository placed on its target", () => {
    expect(runPullRequest(handStarted(TOOLS.path), BUILDER, PULLS)).toEqual({
      kind: "open",
      ...TOOLS_9,
    });
    // The same path on a target placing nothing names no repository.
    expect(runPullRequest(handStarted(TOOLS.path), SPARE, PULLS)).toEqual(NONE);
    // A project that is no placed checkout names none either.
    expect(runPullRequest(handStarted("elsewhere/tools"), BUILDER, PULLS)).toEqual(NONE);
  });

  test("a run without a workspace, or on a branch without an open PR, shows none", () => {
    expect(runPullRequest(WORKING_EPIC, BUILDER, PULLS)).toEqual(NONE);
    const onZ: Run = { ...DISPATCHED, workspace: { branch: "feat/z" } };
    expect(runPullRequest(onZ, BUILDER, PULLS)).toEqual(NONE);
  });

  test("a run in a repository whose list failed is unknown with its reason, never none", () => {
    const failing: readonly RepositoryPulls[] = [
      {
        repository: PRODUCT,
        pulls: { kind: "unknown", reason: "listing its open pull requests timed out" },
      },
      PULLS[1] as RepositoryPulls,
    ];
    expect(runPullRequest(DISPATCHED, BUILDER, failing)).toEqual({
      kind: "unknown",
      reason: "listing its open pull requests timed out",
    });
    // Another repository's runs still show theirs.
    expect(runPullRequest(handStarted(TOOLS.path), BUILDER, failing)).toMatchObject({ number: 9 });
    // A run with no workspace needs no list: none, even beside a failed one.
    expect(runPullRequest(WORKING_EPIC, BUILDER, failing)).toEqual(NONE);
  });

  test("a dispatched run whose repository the configuration does not carry shows none", () => {
    const elsewhere: Run = {
      ...DISPATCHED,
      work: { kind: "epic", repository: "retired", workItem: 1 },
    };
    expect(runPullRequest(elsewhere, BUILDER, PULLS)).toEqual(NONE);
  });

  test("both reads show each run's workspace and pull request", () => {
    const waiting: Run = { ...WAITING_ISSUE, workspace: ON_FEAT_X };
    const [runs] = runsAcrossWorkers(reads(listed(DISPATCHED, waiting), listed()), PULLS);
    expect(runs).toEqual({
      key: BUILDER.key,
      kind: "listed",
      runs: [
        {
          id: "a1",
          state: "working",
          work: EPIC_101,
          lane: "epic",
          workspace: ON_FEAT_X,
          pr: { kind: "open", ...PR_273 },
        },
        {
          id: "a2",
          state: "needs_input",
          work: ISSUE_7,
          lane: "issue",
          workspace: ON_FEAT_X,
          pr: { kind: "open", ...PR_273 },
        },
      ],
    });
    const [stuck] = stuckAgents(reads(listed(DISPATCHED, waiting), listed()), PULLS);
    expect(stuck).toEqual({
      key: BUILDER.key,
      kind: "listed",
      agents: [
        {
          id: "a2",
          work: ISSUE_7,
          workspace: ON_FEAT_X,
          pr: { kind: "open", ...PR_273 },
          waiting: ASKING,
        },
      ],
    });
  });
});

describe("dispatch status (foreman §Reading the factory)", () => {
  test("the placement, dispatch settings and tick, and per target per lane its slots against its busy dispatched runs", () => {
    const status = dispatchStatus(
      CONFIGURATION,
      reads(
        listed(WORKING_EPIC, WAITING_ISSUE, FINISHED_EPIC, OPERATOR_WAITING, BEFORE_LANES),
        listed(),
      ),
      TICK,
    );
    expect(Object.keys(status)).toEqual(["host", "dispatch", "tick", "targets"]);
    expect(status).toEqual({
      host: BUILDER.key,
      dispatch: {
        enabled: true,
        interval: "15min",
        provider: "claude",
        model: "claude-sonnet-5",
      },
      tick: TICK,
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
      TICK,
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
      dispatchStatus({ ...CONFIGURATION, dispatch: { enabled: false } }, reads(), TICK).dispatch,
    ).toEqual({
      enabled: false,
    });
    expect(dispatchStatus({ ...CONFIGURATION, dispatch: {} }, reads(), TICK).dispatch).toEqual({
      enabled: false,
    });
  });

  test.each([
    ["no tick yet", { state: "none" }],
    [
      "an unreadable record",
      { state: "unreadable", reason: "last-tick.json is invalid: outcome is not a known state" },
    ],
    [
      "a failed tick",
      {
        state: "recorded",
        started: "2026-12-13T10:00:00.000Z",
        finished: "2026-12-13T10:00:03.000Z",
        outcome: "failed",
        reason: "invalid JSON from gh",
      },
    ],
  ] as const)("its tick is reported as read: %s, never an empty summary", (_, last) => {
    const tick: ForemanTick = { last, timer: { enabled: false, active: "inactive", next: null } };
    expect(dispatchStatus(CONFIGURATION, reads(), tick).tick).toEqual(tick);
  });
});

describe("blocked work (foreman §Blocked work)", () => {
  const TIMES = {
    started: "2026-12-21T10:00:00.000Z",
    finished: "2026-12-21T10:00:42.000Z",
  } as const;
  /** The last tick, dispatched, its summary skipping `skipped`. */
  const dispatched = (...skipped: Skipped[]): LastTickRead => ({
    state: "recorded",
    ...TIMES,
    outcome: "dispatched",
    summary: {
      host: "fff-aaaa1111-builder-1",
      cap: {},
      running: {},
      unknown: [],
      considered: [],
      skipped,
      started: [],
      running_after: {},
    },
  });
  const DISPATCHED_TICK = { state: "recorded", ...TIMES, outcome: "dispatched" } as const;

  const PR_273: OpenPullRequest = {
    number: 273,
    title: "T2 — Skips name what blocks them",
    branch: "feat/x",
    url: "https://github.com/example/product/pull/273",
    author: "octocat",
    draft: false,
  };
  /** Every repository listed, `product` with PR #273 headed `feat/x` from itself. */
  const PULLS: readonly RepositoryPulls[] = [
    {
      repository: repository("product"),
      pulls: { kind: "listed", pulls: [{ ...PR_273, crossRepository: false }] },
    },
    { repository: repository("tools"), pulls: { kind: "listed", pulls: [] } },
  ];
  const OPEN_273 = { kind: "open", ...PR_273 } as const;

  /** Epic #270 skipped: task #272 has open PR #273, headed `feat/x`. */
  const PR_SKIP: Skipped = {
    repository: "product",
    epic: 270,
    reason: "task #272 has open PR #273",
    blocker: {
      kind: "pull_request",
      number: 273,
      branch: "feat/x",
      url: PR_273.url,
      author: "octocat",
      draft: false,
    },
  };
  const TASK_272 = { kind: "issue", repository: "product", workItem: 272 } as const;
  /** Task #272's run on `feat/x`, the branch PR #273 is headed by. */
  const ON_FEAT_X: Run = {
    id: "b1",
    state: "finished",
    dispatched: true,
    work: TASK_272,
    lane: "issue",
    workspace: { branch: "feat/x", base: "main" },
  };
  const ON_FEAT_X_SEEN = {
    id: "b1",
    state: "finished",
    work: TASK_272,
    lane: "issue",
    workspace: { branch: "feat/x", base: "main" },
    pr: OPEN_273,
  } as const;

  test("a skip for an open PR names the run on its branch: task #272's PR #273 on feat/x, held on builder-1", () => {
    expect(blockedWork(dispatched(PR_SKIP), reads(listed(ON_FEAT_X), listed()), PULLS)).toEqual({
      tick: DISPATCHED_TICK,
      skipped: [
        { ...PR_SKIP, held_by: [{ target: BUILDER.key, kind: "run", run: ON_FEAT_X_SEEN }] },
      ],
    });
  });

  test("only a run on that branch in that repository holds it, on any target", () => {
    const elsewhere: Run = { ...ON_FEAT_X, id: "b2", workspace: { branch: "feat/y" } };
    // tools' run on a branch of the same name is not product's.
    const inTools: Run = {
      ...ON_FEAT_X,
      id: "b3",
      work: { kind: "issue", repository: "tools", workItem: 3 },
    };
    const noWorkspace: Run = { ...WORKING_EPIC, id: "b4" };
    // A run on another target holds it too, dispatched or found by its placed checkout.
    const onSpare: Run = { ...ON_FEAT_X, id: "b5", state: "working" };
    const handStarted: Run = {
      id: "h1",
      state: "needs_input",
      dispatched: false,
      workspace: { branch: "feat/x", project: placedCheckout(repository("product").path) },
    };
    const [skip] =
      blockedWork(
        dispatched(PR_SKIP),
        reads(listed(elsewhere, inTools, noWorkspace, handStarted), listed(onSpare)),
        PULLS,
      ).skipped ?? [];
    expect(skip?.held_by.map(({ target, ...holder }) => [target, holder])).toEqual([
      [
        BUILDER.key,
        {
          kind: "run",
          run: {
            id: "h1",
            state: "needs_input",
            workspace: handStarted.workspace,
            pr: OPEN_273,
          },
        },
      ],
      [SPARE.key, { kind: "run", run: { ...ON_FEAT_X_SEEN, id: "b5", state: "working" } }],
    ]);
  });

  test("a skip for an existing epic branch names the runs on that branch", () => {
    const branchSkip: Skipped = {
      repository: "product",
      epic: 101,
      reason: "remote branch epic/101 already exists",
      blocker: { kind: "branch", branch: "epic/101" },
    };
    const onEpic: Run = { ...WORKING_EPIC, workspace: { branch: "epic/101", base: "main" } };
    expect(blockedWork(dispatched(branchSkip), reads(listed(), listed(onEpic)), PULLS)).toEqual({
      tick: DISPATCHED_TICK,
      skipped: [
        {
          ...branchSkip,
          held_by: [
            {
              target: SPARE.key,
              kind: "run",
              run: {
                id: "a1",
                state: "working",
                work: EPIC_101,
                lane: "epic",
                workspace: { branch: "epic/101", base: "main" },
                pr: NONE,
              },
            },
          ],
        },
      ],
    });
  });

  test("an unreadable target is unknown with its reason, never taken for holding nothing", () => {
    const [skip] =
      blockedWork(
        dispatched(PR_SKIP),
        reads(unknown("reading the target timed out"), listed(ON_FEAT_X)),
        PULLS,
      ).skipped ?? [];
    expect(skip?.held_by).toEqual([
      { target: BUILDER.key, kind: "unknown", reason: "reading the target timed out" },
      { target: SPARE.key, kind: "run", run: ON_FEAT_X_SEEN },
    ]);
  });

  describe("a skip for an existing dispatched run", () => {
    const runSkip: Skipped = {
      repository: "product",
      epic: 101,
      reason: "existing dispatched agent",
      blocker: { kind: "run", target: SPARE.key, agent_id: "a1" },
    };
    const heldBy = (...answers: WorkerRuns[]) =>
      blockedWork(dispatched(runSkip), reads(...answers), PULLS).skipped?.[0]?.held_by;

    test("names that run as read now on its target", () => {
      const finished: Run = { ...WORKING_EPIC, state: "finished" };
      expect(heldBy(listed(), listed(WORKING_EPIC, finished))).toEqual([
        {
          target: SPARE.key,
          kind: "run",
          run: { id: "a1", state: "working", work: EPIC_101, lane: "epic", pr: NONE },
        },
      ]);
    });

    test("not listed once its target no longer lists it, or no target is its", () => {
      const notListed = [{ target: SPARE.key, kind: "not_listed", agent_id: "a1" }] as const;
      expect(heldBy(listed(WORKING_EPIC), listed())).toEqual(notListed);
      const gone: Skipped = {
        ...runSkip,
        blocker: { kind: "run", target: "retired-1" as HostKey, agent_id: "a1" },
      };
      expect(
        blockedWork(dispatched(gone), reads(listed(), listed()), PULLS).skipped?.[0]?.held_by,
      ).toEqual([{ target: "retired-1" as HostKey, kind: "not_listed", agent_id: "a1" }]);
    });

    test("unknown with its reason when its target could not be read", () => {
      expect(heldBy(listed(WORKING_EPIC), unknown("Paseo refused its password"))).toEqual([
        { target: SPARE.key, kind: "unknown", reason: "Paseo refused its password" },
      ]);
    });
  });

  test("a skip without a blocker, or a repository's, is held by no run", () => {
    const laneFull: Skipped = { repository: "product", issue: 7, reason: "issue lane full" };
    const adoption: Skipped = { repository: "tools", reason: "FFFlow adoption check failed" };
    expect(
      blockedWork(
        dispatched(laneFull, adoption),
        reads(listed(ON_FEAT_X), unknown("not read")),
        PULLS,
      ),
    ).toEqual({
      tick: DISPATCHED_TICK,
      skipped: [
        { ...laneFull, held_by: [] },
        { ...adoption, held_by: [] },
      ],
    });
  });

  describe("a malformed blocker is held by none", () => {
    // Runs with no workspace, so no branch, or no repository: a malformed blocker's missing
    // field must never match theirs.
    const noWorkspace: Run = { ...WORKING_EPIC, id: "n1" };
    const { work: _work, ...unreported } = ON_FEAT_X;
    const noRepository: Run = { ...unreported, id: "n3" };
    const READS = reads(listed(noWorkspace, noRepository, ON_FEAT_X), listed(WORKING_EPIC));
    const { repository: _, ...withoutRepository } = PR_SKIP;
    const blocked = (blocker: unknown, skip: object = PR_SKIP) =>
      ({ ...skip, blocker }) as unknown as Skipped;

    test.each([
      ["a pull request blocker without a branch", blocked({ kind: "pull_request", number: 273 })],
      ["a branch blocker without a branch", blocked({ kind: "branch" })],
      ["a branch blocker whose branch is not text", blocked({ kind: "branch", branch: 7 })],
      ["a pull request blocker on a skip without a repository", withoutRepository as Skipped],
      [
        "a branch blocker on a skip whose repository is not text",
        blocked({ kind: "branch", branch: "feat/x" }, { ...PR_SKIP, repository: 7 }),
      ],
      ["a run blocker without a target", blocked({ kind: "run", agent_id: "a1" })],
      ["a run blocker without an agent ID", blocked({ kind: "run", target: SPARE.key })],
      [
        "a run blocker whose agent ID is not text",
        blocked({ kind: "run", target: SPARE.key, agent_id: 1 }),
      ],
      ["a blocker of an unknown kind", blocked({ kind: "label", branch: "feat/x" })],
      ["a blocker that is not an object", blocked("feat/x")],
    ])("%s", (_, skip) => {
      expect(blockedWork(dispatched(skip), READS, PULLS).skipped).toEqual([
        { ...skip, held_by: [] },
      ]);
    });

    test("an entry that is not an object has no fields to copy: held by none, its value left out", () => {
      const entries = ["epic #270 skipped", null, 7] as unknown as Skipped[];
      const { skipped } = blockedWork(dispatched(...entries), READS, PULLS);
      expect(skipped as unknown).toEqual([{ held_by: [] }, { held_by: [] }, { held_by: [] }]);
    });
  });

  test("a dispatched tick that skipped nothing has no blocked work", () => {
    expect(blockedWork(dispatched(), reads(listed(ON_FEAT_X), listed()), PULLS)).toEqual({
      tick: DISPATCHED_TICK,
      skipped: [],
    });
  });

  test.each([
    ["no tick yet", { state: "none" }],
    [
      "an unreadable record",
      { state: "unreadable", reason: "last-tick.json is invalid: outcome is not a known state" },
    ],
    [
      "a tick skipped whole",
      { state: "recorded", ...TIMES, outcome: "skipped", reason: "dispatch is paused" },
    ],
    [
      "a failed tick",
      { state: "recorded", ...TIMES, outcome: "failed", reason: "invalid JSON from gh" },
    ],
  ] as const)("%s is the tick as dispatch status reports it, never an empty list", (_, last) => {
    expect(blockedWork(last, reads(listed(ON_FEAT_X), listed()), PULLS)).toEqual({ tick: last });
  });
});

describe("acting on an agent (foreman §The tools that act)", () => {
  const send = (overrides: Partial<{ target: string; agent: string; text: string }> = {}) =>
    ({
      tool: "send_prompt",
      target: "builder-1",
      agent: "a1",
      text: "go on",
      ...overrides,
    }) as const;
  const stop = (overrides: Partial<{ target: string; agent: string }> = {}) =>
    ({ tool: "stop_agent", target: "builder-1", agent: "a1", ...overrides }) as const;
  const answer = (
    overrides: Partial<{
      target: string;
      agent: string;
      request: string;
      decision: "allow" | "deny";
      message: string;
    }> = {},
  ): AnswerCall => ({
    tool: "answer_permission",
    target: "builder-1",
    agent: "a2",
    request: "permission-ask",
    decision: "allow",
    ...overrides,
  });
  const BUILDER_READ = (runs: WorkerRuns): TargetRead => ({ target: BUILDER, runs });

  test("a call naming a declared target with well-formed fields goes on to read it", () => {
    expect(admitAct(CONFIGURATION, send())).toEqual({ ok: true, target: BUILDER });
    expect(admitAct(CONFIGURATION, stop({ target: "spare-1" }))).toEqual({
      ok: true,
      target: SPARE,
    });
    expect(admitAct(CONFIGURATION, answer({ decision: "deny", message: "no" }))).toEqual({
      ok: true,
      target: BUILDER,
    });
  });

  test.each([
    [
      "a target that is not a host key",
      send({ target: "Builder 1; rm -rf" }),
      "the target is not a host key: name a target runs_across_workers lists",
    ],
    [
      "an undeclared target",
      stop({ target: "builder-9" }),
      "builder-9 is not a target the foreman reads: name a target runs_across_workers lists",
    ],
    [
      "an agent that is not an agent ID",
      stop({ agent: "my agent title" }),
      "the agent is not an agent ID: name an agent runs_across_workers lists",
    ],
    [
      "a request that is not a request ID",
      answer({ request: "two words" }),
      "the request is not a request ID: name a request stuck_agents lists",
    ],
    ["an empty prompt", send({ text: "" }), "the prompt is empty: give it text"],
    [
      "a prompt over the limit",
      send({ text: "x".repeat(ACT_TEXT_LIMIT + 1) }),
      "the prompt is larger than 65536 bytes: send a shorter one",
    ],
    [
      "a prompt over the limit in UTF-8 bytes, not characters",
      send({ text: "é".repeat(ACT_TEXT_LIMIT / 2 + 1) }),
      "the prompt is larger than 65536 bytes: send a shorter one",
    ],
    [
      "a message over the limit",
      answer({ decision: "deny", message: "x".repeat(ACT_TEXT_LIMIT + 1) }),
      "the message is larger than 65536 bytes: deny with a shorter one",
    ],
    [
      "a message with allow",
      answer({ decision: "allow", message: "fine" }),
      "a message goes only with deny: allow without one, or deny",
    ],
  ] as const)("%s is refused before anything is read", (_, call, reason) => {
    expect(admitAct(CONFIGURATION, call)).toEqual({ ok: false, reason });
  });

  test("an empty message is no message, with allow or deny", () => {
    const allow = answer({ decision: "allow", message: "" });
    const deny = answer({ decision: "deny", message: "" });
    expect(admitAct(CONFIGURATION, allow)).toEqual({ ok: true, target: BUILDER });
    expect(admitAct(CONFIGURATION, deny)).toEqual({ ok: true, target: BUILDER });
    expect(answerMessage(allow)).toBeUndefined();
    expect(answerMessage(deny)).toBeUndefined();
    expect(answerMessage(answer({ decision: "deny" }))).toBeUndefined();
    expect(answerMessage(answer({ decision: "deny", message: "no" }))).toBe("no");
  });

  test("a prompt and a message of exactly the limit are sent", () => {
    expect(ACT_TEXT_LIMIT).toBe(65_536);
    expect(admitAct(CONFIGURATION, send({ text: "x".repeat(ACT_TEXT_LIMIT) })).ok).toBe(true);
    const message = "x".repeat(ACT_TEXT_LIMIT);
    expect(admitAct(CONFIGURATION, answer({ decision: "deny", message })).ok).toBe(true);
  });

  test("an agent listed on its target may be acted on, dispatched or not", () => {
    const runs = listed(WORKING_EPIC, WAITING_ISSUE, FINISHED_EPIC, OPERATOR_WAITING);
    expect(actRefusal(BUILDER_READ(runs), send())).toBeUndefined();
    expect(actRefusal(BUILDER_READ(runs), send({ agent: "a3" }))).toBeUndefined();
    expect(actRefusal(BUILDER_READ(runs), stop({ agent: "a4" }))).toBeUndefined();
    expect(actRefusal(BUILDER_READ(runs), answer())).toBeUndefined();
    expect(
      actRefusal(BUILDER_READ(runs), answer({ agent: "a4", request: "permission-bash" })),
    ).toBeUndefined();
  });

  test("an unreadable target is refused with its reason", () => {
    expect(actRefusal(BUILDER_READ(unknown("reading the target timed out")), stop())).toBe(
      "builder-1 could not be read: reading the target timed out; act once runs_across_workers lists it",
    );
  });

  test("an agent not listed there is refused, matched exactly, never by a prefix or a title", () => {
    const runs = listed({ id: "a1b2c3", state: "working", dispatched: false });
    for (const agent of ["a1", "A1B2C3", "a1b2c"])
      expect(actRefusal(BUILDER_READ(runs), stop({ agent }))).toBe(
        `${agent} is not listed on builder-1: name an agent runs_across_workers lists there`,
      );
    expect(actRefusal(BUILDER_READ(runs), stop({ agent: "a1b2c3" }))).toBeUndefined();
  });

  test("send_prompt refuses an agent waiting on a permission", () => {
    expect(actRefusal(BUILDER_READ(listed(WAITING_ISSUE)), send({ agent: "a2" }))).toBe(
      "a2 is waiting on a permission: answer it with answer_permission, or stop_agent then send_prompt",
    );
  });

  test("stop_agent stops an agent waiting on a permission", () => {
    expect(actRefusal(BUILDER_READ(listed(WAITING_ISSUE)), stop({ agent: "a2" }))).toBeUndefined();
  });

  test.each([
    ["another agent's request", answer({ request: "permission-bash" })],
    ["a request not listed", answer({ request: "permission-gone" })],
    ["an agent waiting on nothing", answer({ agent: "a1" })],
  ])("answer_permission refuses %s", (_, call) => {
    const runs = listed(WORKING_EPIC, WAITING_ISSUE, OPERATOR_WAITING);
    expect(actRefusal(BUILDER_READ(runs), call)).toBe(
      `${call.agent} is not waiting on that request: answer one stuck_agents lists for it`,
    );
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

describe("where a public foreman also listens (foreman §The MCP surface)", () => {
  test("on port 6769, beside the tailnet's", () => {
    expect(FOREMAN_PUBLIC_PORT).toBe(6769);
  });

  test("on the one private IPv4 address instance metadata reports", () => {
    expect(privateListenAddress("10.78.1.20")).toBe("10.78.1.20");
    expect(privateListenAddress("172.31.255.254\n")).toBe("172.31.255.254");
    expect(privateListenAddress("192.168.0.9")).toBe("192.168.0.9");
  });

  test.each([
    ["every address", "0.0.0.0"],
    ["another of 0.0.0.0/8", "0.1.2.3"],
    ["loopback", "127.0.0.1"],
    ["link-local, instance metadata's own", "169.254.169.254"],
    ["multicast", "224.0.0.1"],
    ["broadcast", "255.255.255.255"],
    ["an IPv6 wildcard", "::"],
    ["an IPv6 address", "fd00::1"],
    ["a malformed octet", "10.78.1.256"],
    ["a leading zero", "10.078.1.20"],
    ["two addresses", "10.78.1.20\n10.78.1.21\n"],
    ["nothing", ""],
    ["a hostname", "ip-10-78-1-20.ec2.internal"],
  ])("never %s", (_, text) => {
    expect(privateListenAddress(text)).toBeUndefined();
  });
});

const INSPECTION: ForemanInspection = {
  protocol_version: 2,
  hostname: `${FACTORY}-builder-1`,
  service: "active",
  configuration: { state: "read" },
  targets: [
    { key: BUILDER.key, state: "readable" },
    { key: SPARE.key, state: "unknown", reason: "Paseo could not be reached" },
  ],
  tick: inspectedTick(TICK),
};

describe("the foreman's inspection (host protocol §foreman inspect)", () => {
  test("is run as the active release's host foreman inspect --json", () => {
    expect([...FOREMAN_INSPECT_COMMAND]).toEqual([
      "/opt/fffactory/current/bin/fffactory",
      "host",
      "foreman",
      "inspect",
      "--json",
    ]);
  });

  test("reports every target read, readable or unknown with its reason, in order", () => {
    expect(inspectedTargets(reads(listed(), unknown("Paseo could not be reached")))).toEqual([
      { key: BUILDER.key, state: "readable" },
      { key: SPARE.key, state: "unknown", reason: "Paseo could not be reached" },
    ]);
  });

  test("is read back exactly as written", () => {
    const text = foremanInspectionJson(INSPECTION);
    expect(parseForemanInspection(text)).toEqual({ ok: true, document: INSPECTION });
    expect(text.endsWith("}")).toBe(true);
    expect(Object.keys(JSON.parse(text))).toEqual([
      "protocol_version",
      "hostname",
      "service",
      "configuration",
      "targets",
      "tick",
    ]);
  });

  test("its tick follows the targets, without the last tick's summary or reason", () => {
    expect(JSON.parse(foremanInspectionJson(INSPECTION)).tick).toEqual({
      last: {
        state: "recorded",
        started: "2026-12-13T10:00:00.000Z",
        finished: "2026-12-13T10:00:01.000Z",
        outcome: "skipped",
      },
      timer: { enabled: true, active: "active", next: "2026-12-13T10:15:01.000Z" },
    });
    expect(inspectedTickFields(inspectedTick(TICK))).toEqual(
      JSON.parse(foremanInspectionJson(INSPECTION)).tick,
    );
  });

  test("a tick absent, as from a release before it, or malformed is not reported, and the rest is still read", () => {
    const { tick: _, ...withoutTick } = INSPECTION;
    const text = foremanInspectionJson(withoutTick);
    expect(Object.keys(JSON.parse(text))).not.toContain("tick");
    expect(parseForemanInspection(text)).toEqual({ ok: true, document: withoutTick });
    const malformed = { ...JSON.parse(foremanInspectionJson(INSPECTION)), tick: { last: {} } };
    expect(parseForemanInspection(JSON.stringify(malformed))).toEqual({
      ok: true,
      document: withoutTick,
    });
  });

  test("without its configuration it reports why, and no targets, never an empty list", () => {
    const unconfigured: ForemanInspection = {
      ...INSPECTION,
      service: "failed",
      configuration: { state: "unreadable", reason: `${FOREMAN_CONFIGURATION} is missing` },
      targets: null,
    };
    expect(parseForemanInspection(foremanInspectionJson(unconfigured))).toEqual({
      ok: true,
      document: unconfigured,
    });
    const listedAnyway = { ...JSON.parse(foremanInspectionJson(unconfigured)), targets: [] };
    expect(parseForemanInspection(JSON.stringify(listedAnyway))).toEqual({
      ok: false,
      kind: "invalid",
      problem: "targets must be null exactly when the configuration was not read",
    });
  });

  test("an addition is ignored; another major version is refused", () => {
    const added = { ...JSON.parse(foremanInspectionJson(INSPECTION)), extra: true };
    expect(parseForemanInspection(JSON.stringify(added))).toEqual({
      ok: true,
      document: INSPECTION,
    });
    const other = { ...JSON.parse(foremanInspectionJson(INSPECTION)), protocol_version: 3 };
    expect(parseForemanInspection(JSON.stringify(other))).toEqual({
      ok: false,
      kind: "unsupported_version",
      version: 3,
    });
  });

  test.each([
    ["a service state it does not know", { service: "sleeping" }, "service is not a known state"],
    ["a malformed hostname", { hostname: "a b" }, "hostname is missing or malformed"],
    [
      "a target state it does not know",
      { targets: [{ key: "builder-1", state: "slow" }] },
      "targets[0].state is not a known state",
    ],
    [
      "an unknown target without its reason",
      { targets: [{ key: "builder-1", state: "unknown" }] },
      "targets[0].reason is missing or malformed",
    ],
    [
      "a malformed key",
      { targets: [{ key: "Builder 1", state: "readable" }] },
      "targets[0].key is missing or malformed",
    ],
    [
      "a reason over two lines",
      { targets: [{ key: "builder-1", state: "unknown", reason: "a\nb" }] },
      "targets[0].reason is missing or malformed",
    ],
  ])("%s is refused without quoting it", (_case, change, problem) => {
    const document = { ...JSON.parse(foremanInspectionJson(INSPECTION)), ...change };
    expect(parseForemanInspection(JSON.stringify(document))).toEqual({
      ok: false,
      kind: "invalid",
      problem,
    });
  });
});

const RUNNING_ONLINE: TargetPresence = { running: true, online: true };

describe("what apply verifies of the foreman's reach (plan and apply §Verifying the foreman)", () => {
  test("a readable target passes whatever EC2 and the tailnet say", () => {
    expect(targetReach({ key: BUILDER.key, state: "readable" }, RUNNING_ONLINE)).toEqual({
      key: BUILDER.key,
      reach: "readable",
    });
  });

  test.each([
    ["running and online", RUNNING_ONLINE, "unreadable"],
    ["running and offline", { running: true, online: false }, "unknown"],
    ["not running, though online", { running: false, online: true }, "unknown"],
    ["neither running nor online", { running: false, online: false }, "unknown"],
    ["online, EC2's inventory not read", { running: null, online: true }, "unreadable"],
    ["offline, EC2's inventory not read", { running: null, online: false }, "unknown"],
  ] as const)("a target not read, %s, is %s", (_case, presence, reach) => {
    expect(
      targetReach(
        { key: SPARE.key, state: "unknown", reason: "Paseo could not be reached" },
        presence,
      ),
    ).toEqual({ key: SPARE.key, reach, reason: "Paseo could not be reached", presence });
  });

  test("EC2 says running only of the target's one running machine, and nothing when not read", () => {
    const inventory = (...states: MachineState[]): MachineInventory => ({
      kind: "machines",
      machines: states.map((state, index) => ({
        instanceId: `i-${index}`,
        state,
        hostKey: "spare-1",
      })),
    });
    const view = { kind: "peers", peers: [] } as const;
    const running = (inventoryRead: MachineInventory | undefined) =>
      targetPresence(inventoryRead, view, { key: SPARE.key, hostname: SPARE.hostname }, "tag:f")
        .running;
    expect(running(inventory("running"))).toBe(true);
    expect(running(inventory("stopped"))).toBe(false);
    expect(running(inventory("pending"))).toBe(false);
    expect(running(inventory("running", "running"))).toBe(false);
    expect(running(inventory())).toBe(false);
    expect(running({ kind: "unavailable", reason: "AccessDenied" })).toBeNull();
    expect(running(undefined)).toBeNull();
  });

  test("the tailnet says online only of the one tagged device carrying the target's name, online", () => {
    const device = (overrides: Partial<TailnetPeer> = {}): TailnetPeer => ({
      hostName: SPARE.hostname,
      dnsName: `${SPARE.hostname}.example.ts.net.`,
      addresses: ["100.64.0.9"],
      online: true,
      sshHostKeys: [],
      tags: ["tag:f"],
      ...overrides,
    });
    const online = (view: PeerView) =>
      targetPresence(undefined, view, { key: SPARE.key, hostname: SPARE.hostname }, "tag:f").online;
    expect(online({ kind: "peers", peers: [device()] })).toBe(true);
    expect(online({ kind: "peers", peers: [device({ online: false })] })).toBe(false);
    expect(online({ kind: "peers", peers: [device({ tags: [] })] })).toBe(false);
    expect(online({ kind: "peers", peers: [device(), device()] })).toBe(false);
    expect(online({ kind: "peers", peers: [] })).toBe(false);
    expect(online({ kind: "daemon_unreachable" })).toBe(false);
  });
});

const FOREMAN_HOST = { key: BUILDER.key, hostname: BUILDER.hostname };
const DECLARED = [FOREMAN_HOST, { key: SPARE.key, hostname: SPARE.hostname }];
const GRANT =
  "Grant the factory's tag (tailscale.tag in factory.json) access to its own hosts on tcp:6767 in the tailnet policy, so the foreman on fff-aaaa1111-builder-1 can read their agents, then rerun `fffactory apply`.";
const CHECK_SERVICE =
  "Check `systemctl status fffactory-foreman.service` on fff-aaaa1111-builder-1, then rerun `fffactory apply`.";

describe("the foreman's verdict (plan and apply §Verifying the foreman)", () => {
  const judge = (
    observation: ForemanObservation,
    presence: (key: HostKey) => TargetPresence = () => RUNNING_ONLINE,
  ) =>
    foremanVerdict(
      { foreman: FOREMAN_HOST, declared: DECLARED, port: "6767" },
      observation,
      presence,
    );
  const inspected = (change: Partial<ForemanInspection>): ForemanObservation => ({
    kind: "inspected",
    inspection: { ...INSPECTION, ...change },
  });
  const readable: ForemanInspection["targets"] = [
    { key: BUILDER.key, state: "readable" },
    { key: SPARE.key, state: "readable" },
  ];
  const allReadable = inspected({ targets: readable });

  test("every target readable and the service active: ready", () => {
    expect(judge(allReadable)).toEqual({
      ...FOREMAN_HOST,
      state: "inspected",
      service: "active",
      targets: [
        { key: BUILDER.key, reach: "readable" },
        { key: SPARE.key, reach: "readable" },
      ],
      ready: true,
      summary: "The foreman on builder-1 reads every worker",
      details: [],
      nextActions: [],
    });
  });

  test("a running, online target it cannot read fails it, its Next naming the tailnet grant", () => {
    const verdict = judge(inspected({}));
    expect(verdict.ready).toBe(false);
    expect(verdict.summary).toBe("The foreman on builder-1 cannot read 1 of 2 workers");
    expect(verdict.details).toEqual(["spare-1 cannot be read: Paseo could not be reached"]);
    expect(verdict.nextActions).toEqual([{ keys: [SPARE.key], action: GRANT }]);
  });

  test("a stopped or offline target it cannot read is reported unknown and fails nothing", () => {
    const stopped = judge(inspected({}), () => ({ running: false, online: false }));
    expect(stopped.ready).toBe(true);
    expect(stopped.summary).toBe(
      "The foreman on builder-1 reads 1 of 2 workers; the others are not running and online",
    );
    expect(stopped.details).toEqual([
      "spare-1 is unknown, EC2 not reporting it running: Paseo could not be reached",
    ]);
    expect(stopped.nextActions).toEqual([]);
    const offline = judge(inspected({}), () => ({ running: true, online: false }));
    expect(offline.ready).toBe(true);
    expect(offline.details).toEqual([
      "spare-1 is unknown, the tailnet not reporting it online: Paseo could not be reached",
    ]);
  });

  test("EC2's inventory not read: an online target it cannot read fails it, naming the grant; an offline one is unknown", () => {
    const online = judge(inspected({}), () => ({ running: null, online: true }));
    expect(online.ready).toBe(false);
    expect(online.summary).toBe("The foreman on builder-1 cannot read 1 of 2 workers");
    expect(online.details).toEqual(["spare-1 cannot be read: Paseo could not be reached"]);
    expect(online.nextActions).toEqual([{ keys: [SPARE.key], action: GRANT }]);
    const offline = judge(inspected({}), () => ({ running: null, online: false }));
    expect(offline.ready).toBe(true);
    expect(offline.summary).toBe(
      "The foreman on builder-1 reads 1 of 2 workers; the others are not running and online",
    );
    expect(offline.details).toEqual([
      "spare-1 is unknown, the tailnet not reporting it online and EC2's inventory not read: Paseo could not be reached",
    ]);
    expect(offline.nextActions).toEqual([]);
  });

  test("a service that is not active fails it, whatever it reads", () => {
    const verdict = judge(inspected({ service: "failed", targets: readable }));
    expect(verdict.ready).toBe(false);
    expect(verdict.summary).toBe("The foreman on builder-1 is not ready");
    expect(verdict.details).toEqual(["fffactory-foreman.service is failed"]);
    expect(verdict.nextActions).toEqual([{ keys: [BUILDER.key], action: CHECK_SERVICE }]);
  });

  test("a configuration it cannot read fails it, with no targets judged", () => {
    const verdict = judge(
      inspected({
        configuration: { state: "unreadable", reason: `${FOREMAN_CONFIGURATION} is missing` },
        targets: null,
      }),
    );
    expect(verdict.ready).toBe(false);
    expect(verdict.targets).toBeNull();
    expect(verdict.details).toEqual(["/etc/fffactory/foreman.json is missing"]);
    expect(verdict.nextActions).toEqual([{ keys: [BUILDER.key], action: CHECK_SERVICE }]);
  });

  test("a declared host its configuration does not name fails it", () => {
    const verdict = judge(inspected({ targets: [{ key: BUILDER.key, state: "readable" }] }));
    expect(verdict.ready).toBe(false);
    expect(verdict.details).toEqual(["Its configuration does not name spare-1"]);
    expect(verdict.nextActions).toEqual([{ keys: [BUILDER.key], action: CHECK_SERVICE }]);
  });

  test("its host stopped: nothing is checked, and nothing fails", () => {
    expect(judge({ kind: "stopped" })).toEqual({
      ...FOREMAN_HOST,
      state: "stopped",
      service: null,
      targets: null,
      ready: true,
      summary: "The foreman's host builder-1 is stopped: nothing was checked",
      details: [],
      nextActions: [],
    });
  });

  test("its host skipped: not inspected, the skip's own next action covering it", () => {
    const verdict = judge({ kind: "skipped" });
    expect(verdict).toMatchObject({ state: "not_inspected", ready: false, nextActions: [] });
    expect(verdict.summary).toBe("The foreman was not inspected: builder-1 was skipped");
  });

  test("an inspection that could not be had: not inspected, with its reason, then a rerun", () => {
    const verdict = judge({
      kind: "not_read",
      reason: "the connection timed out",
      nextAction: "Rerun `fffactory apply`",
    });
    expect(verdict).toMatchObject({ state: "not_inspected", ready: false });
    expect(verdict.summary).toBe("The foreman could not be inspected: the connection timed out");
    expect(verdict.nextActions).toEqual([
      { keys: [BUILDER.key], action: "Rerun `fffactory apply`" },
    ]);
  });
});
