import { describe, expect, test } from "bun:test";
import Ajv2020 from "ajv/dist/2020";
import schema from "../../schemas/status-report.schema.json";
import { ansiStyle } from "../../src/cli/presentation/style";
import { run } from "../../src/cli/run";
import type { HostKey, SecretReference } from "../../src/domain/instance";
import { harness } from "../support/cli-harness";
import { fakeCallerIdentity } from "../support/doctor-fakes";
import { agentsIn, fakeControlPlane } from "../support/fake-control-plane";
import {
  statusAnswers,
  fakeMachineInventory,
  fakeTailnet,
  fakeTransport,
  foremanInspectionAnswer,
  inspection,
  installed,
  machine,
  peer,
  peers,
  readyWorker,
  verification,
} from "../support/fake-workers";
import type { InspectedTick } from "../../src/domain/foreman-tick";
import type { HostForeman } from "../../src/domain/host-projection";
import { fakeProvisioner } from "../support/fake-provisioner";
import { MemoryInstanceStore } from "../support/memory-instance-store";
import { MemoryLockStore } from "../support/memory-lock-store";
import expected from "./fixtures/status-report.json";

const NEAREST = "/work/repo/.fffactory/factory.json";
const EXAMPLE = JSON.parse(await Bun.file("examples/factory.json").text());
const B1 = "example-builder-1";
const B2 = "example-builder-2";
const B1_PASEO_SECRET = EXAMPLE.hosts[0].paseo_password_secret as SecretReference;
/** The log archive `examples/factory.json` enables, as each host's projection carries it. */
const EXAMPLE_ARCHIVE = { bucket: "example-logs-123456789012-us-east-1-an", region: "us-east-1" };
const B2_PASEO_SECRET =
  "arn:aws:secretsmanager:us-east-1:123456789012:secret:example/builder-2/paseo-password-AbCdEf" as SecretReference;
const BUILDER_2 = {
  key: "builder-2",
  instance_type: "m7i.large",
  root_volume_gib: 100,
  lanes: { epic: 1, issue: 1 },
  paseo_password_secret: B2_PASEO_SECRET,
};
/** What builder-1, the foreman's host in `examples/factory.json`, is told: both hosts. */
const B1_FOREMAN = {
  dispatch: EXAMPLE.foreman.dispatch,
  repositories: EXAMPLE.repositories,
  targets: [
    {
      key: "builder-1" as HostKey,
      hostname: B1,
      paseo_password_secret: B1_PASEO_SECRET,
      lanes: { epic: 1, issue: 1 },
      repositories: EXAMPLE.hosts[0].repositories,
    },
    {
      key: "builder-2" as HostKey,
      hostname: B2,
      paseo_password_secret: B2_PASEO_SECRET,
      lanes: { epic: 1, issue: 1 },
    },
  ],
};
const schemaAccepts = new Ajv2020({ allErrors: true, strict: true }).compile(schema);

function store(overrides: Record<string, unknown> = {}) {
  const document = {
    ...EXAMPLE,
    hosts: [EXAMPLE.hosts[0], BUILDER_2],
    ...overrides,
  };
  return new MemoryInstanceStore({ [NEAREST]: JSON.stringify(document) });
}

const RUNNING = fakeMachineInventory({
  kind: "machines",
  machines: [
    machine("builder-1", "running", "i-0000000000000000a"),
    machine("builder-2", "running", "i-0000000000000000b"),
  ],
}).machines;

/** builder-1's foreman, reading each of `targets`, or unknown with the reason it maps to. */
function foremanReads(
  targets: Readonly<Record<string, string | null>> = { "builder-1": null, "builder-2": null },
) {
  return foremanInspectionAnswer(B1, targets);
}

/** Both workers ready, builder-1's foreman answering `foreman` and told `told`. */
function ready(foreman = foremanReads(), told: HostForeman = B1_FOREMAN) {
  return fakeTransport({
    [B1]: statusAnswers(
      readyWorker(
        "example",
        "builder-1",
        "0.1.0",
        B1_PASEO_SECRET,
        undefined,
        EXAMPLE_ARCHIVE,
        told,
      ),
      undefined,
      undefined,
      undefined,
      undefined,
      foreman,
    ),
    [B2]: statusAnswers(
      readyWorker("example", "builder-2", "0.1.0", B2_PASEO_SECRET, undefined, EXAMPLE_ARCHIVE),
    ),
  });
}

/** A worker's control plane: one agent working, two finished. */
const BUSY = fakeControlPlane("healthy", agentsIn("working", "finished", "finished")).controlPlane;

/** builder-1 offline in the tailnet, builder-2 ready and busy: the fixture's scenario. */
function offlineScenario() {
  return harness(
    store(),
    {},
    {
      machines: RUNNING,
      tailnet: fakeTailnet(peers(peer(B1, { online: false }), peer(B2))).tailnet,
      transport: ready().transport,
      controlPlane: BUSY,
    },
  );
}

describe("fffactory status exit codes", () => {
  test("exits 0 when every worker is ready on the pinned release", async () => {
    const { context, out, err } = harness(
      store(),
      {},
      {
        machines: RUNNING,
        tailnet: fakeTailnet(peers(peer(B1), peer(B2))).tailnet,
        transport: ready().transport,
      },
    );
    expect(await run(["status"], context)).toBe(0);
    expect(err).toEqual([]);
    expect(out.at(-1)).toBe("Ready: all 2 workers are ready.");
  });

  test("an empty factory exits 0, saying no worker is declared and how to add one", async () => {
    const transport = ready();
    const { context, out, err } = harness(
      store({ hosts: [], foreman: undefined }),
      {},
      {
        machines: fakeMachineInventory({ kind: "machines", machines: [] }).machines,
        tailnet: fakeTailnet(peers()).tailnet,
        transport: transport.transport,
      },
    );
    expect(await run(["status"], context)).toBe(0);
    expect(err).toEqual([]);
    expect(out.slice(-7)).toEqual([
      "Workers:",
      "  none declared",
      "  Next: Declare a host in factory.json's hosts, then create it with `fffactory apply`.",
      "",
      "Foreman: none placed",
      "",
      "Ready: no workers are declared.",
    ]);
    expect(transport.calls).toEqual([]);
    const json = harness(
      store({ hosts: [], foreman: undefined }),
      {},
      {
        machines: fakeMachineInventory({ kind: "machines", machines: [] }).machines,
        tailnet: fakeTailnet(peers()).tailnet,
      },
    );
    expect(await run(["status", "--json"], json.context)).toBe(0);
    const document = JSON.parse(json.out.join("\n"));
    expect(document).toMatchObject({ status: "ready", workers: [], foreman: null });
    expect(schemaAccepts(document)).toBe(true);
  });

  test("an offline worker exits 2 with an unknown release", async () => {
    const { context, out } = offlineScenario();
    expect(await run(["status"], context)).toBe(2);
    expect(out).toContain(
      "             Machine: running (i-0000000000000000a); Tailscale: offline; Release: unknown; Repositories: unknown; Dispatch: unknown",
    );
    expect(out.at(-1)).toBe("Not ready: 1 of 4 entries needs attention.");
  });

  test("interrupted, prints no report: what it saw was cut short (plan-apply §Interruption)", async () => {
    const { context, out } = harness(
      store(),
      {},
      {
        machines: RUNNING,
        tailnet: fakeTailnet(peers(peer(B1), peer(B2))).tailnet,
        transport: ready().transport,
        interrupted: () => true,
      },
    );
    expect(await run(["status"], context)).toBe(1);
    expect(await run(["status", "--json"], context)).toBe(1);
    expect(out.filter((line) => !line.startsWith("Instance: "))).toEqual([]);
  });

  test("a duplicate hostname exits 2, names the next action and connects to neither", async () => {
    const transport = ready();
    const { context, out } = harness(
      store(),
      {},
      {
        machines: RUNNING,
        tailnet: fakeTailnet(peers(peer(B1), peer(B1, { dnsName: `${B1}-1.ts.net.` }), peer(B2)))
          .tailnet,
        transport: transport.transport,
      },
    );
    expect(await run(["status"], context)).toBe(2);
    expect(out.join("\n")).toContain(
      `  not ready  builder-1 (${B1}): 2 Tailscale devices are named ${B1}; fffactory never guesses which is the worker`,
    );
    expect(out.join("\n")).toContain(
      `Next: Remove the stale devices named ${B1} at https://login.tailscale.com/admin/machines`,
    );
    expect(transport.calls.map((call) => call.worker.hostname)).toEqual([B2, B2, B2]);
  });

  test("exits 1 when an inventory could not be read", async () => {
    const { context } = harness(
      store(),
      {},
      {
        machines: fakeMachineInventory({
          kind: "unavailable",
          reason: "EC2 DescribeInstances failed: x",
        }).machines,
        tailnet: fakeTailnet(peers(peer(B1), peer(B2))).tailnet,
        transport: ready().transport,
      },
    );
    expect(await run(["status"], context)).toBe(1);
  });

  test("exits 1 and inspects nothing in another account", async () => {
    const inventory = fakeMachineInventory();
    const identity = fakeCallerIdentity({
      kind: "caller",
      caller: { account: "210987654321", arn: "arn:aws:iam::210987654321:user/other" },
    });
    const { context, out, err } = harness(
      store(),
      {},
      {
        identity: identity.identity,
        machines: inventory.machines,
      },
    );
    expect(await run(["status"], context)).toBe(1);
    expect(err[0]).toStartWith("Refusing to inspect the factory: ");
    expect(inventory.requests).toEqual([]);
    expect(out).toEqual([`Instance: ${NEAREST} (nearest .fffactory/factory.json)`]);
  });

  test("exits 1 for an incomplete or missing factory.json, or bad arguments", async () => {
    const incomplete = harness(store({ hosts: undefined, foreman: undefined }));
    expect(await run(["status"], incomplete.context)).toBe(1);
    expect(incomplete.err).toEqual([
      "Refusing to inspect the factory: factory.json is not ready:",
      "  hosts: is required for status",
    ]);
    const missing = harness(new MemoryInstanceStore());
    expect(await run(["status"], missing.context)).toBe(1);
    const bogus = harness(store());
    expect(await run(["status", "--bogus"], bogus.context)).toBe(1);
    expect(await run(["status", "--profile", ""], bogus.context)).toBe(1);
    expect(bogus.err).toContain("fffactory status: --profile needs a profile name");
  });

  test("takes no lock and writes nothing", async () => {
    const lockStore = new MemoryLockStore();
    const { context } = harness(store(), {}, { lockStore, machines: RUNNING });
    await run(["status"], context);
    expect(JSON.stringify(lockStore)).toBe(JSON.stringify(new MemoryLockStore()));
  });
});

describe("fffactory status human output", () => {
  test("shows the factory, the inventories and each worker with its next action", async () => {
    const { context, out } = offlineScenario();
    expect(await run(["status"], context)).toBe(2);
    expect(out.join("\n")).toBe(
      [
        `Instance: ${NEAREST} (nearest .fffactory/factory.json)`,
        "fffactory status, release 0.3.0",
        "Factory example in AWS account 123456789012, us-east-1; factory.json pins release 0.1.0",
        "",
        "Inventories:",
        "  ready      EC2 instances: 2 instances carry the factory ID",
        "  ready      Tailscale client: Logged in and running; 2 devices visible",
        "",
        "Workers:",
        `  not ready  builder-1 (${B1}): Offline in the tailnet`,
        "             Machine: running (i-0000000000000000a); Tailscale: offline; Release: unknown; Repositories: unknown; Dispatch: unknown",
        "             Agents: unknown",
        "             Next: Check that the instance is running and that Tailscale is up on it, then rerun `fffactory status`.",
        `  ready      builder-2 (${B2}): Ready on release 0.1.0`,
        "             Machine: running (i-0000000000000000b); Tailscale: online; Release: 0.1.0; Repositories: synchronized; Dispatch: not_requested",
        "             Agents: 1 working, 2 finished (busy)",
        "",
        "Foreman: builder-1 · unknown (its host was not inspected: Offline in the tailnet)",
        "  Operators: none named · nobody can act through the foreman",
        "",
        "Not ready: 1 of 4 entries needs attention.",
      ].join("\n"),
    );
  });

  test("shows details under a worker, and a machine without an instance", async () => {
    const { context, out } = harness(
      store(),
      {},
      {
        machines: fakeMachineInventory({ kind: "machines", machines: [] }).machines,
      },
    );
    expect(await run(["status"], context)).toBe(2);
    expect(out).toContain(
      "             Machine: absent; Tailscale: not_checked; Release: unknown; Repositories: unknown; Dispatch: unknown",
    );
    const damaged = harness(
      store(),
      {},
      {
        machines: RUNNING,
        tailnet: fakeTailnet(peers(peer(B1), peer(B2))).tailnet,
        transport: fakeTransport({
          [B1]: statusAnswers(inspection(B1, { configuration: { state: "none" } }, "0.0.9")),
          [B2]: statusAnswers(inspection(B2, {}, "0.1.0")),
        }).transport,
      },
    );
    expect(await run(["status"], damaged.context)).toBe(2);
    expect(damaged.out).toContain("               It has no host configuration");
  });
});

describe("fffactory status, a stopped worker (status §Workers)", () => {
  /** builder-1 stopped with `fffactory worker stop`, offline in the tailnet; builder-2 ready. */
  function stoppedScenario() {
    const transport = ready();
    const scenario = harness(
      store(),
      {},
      {
        machines: fakeMachineInventory({
          kind: "machines",
          machines: [
            machine("builder-1", "stopped", "i-0000000000000000a"),
            machine("builder-2", "running", "i-0000000000000000b"),
          ],
        }).machines,
        tailnet: fakeTailnet(peers(peer(B1, { online: false }), peer(B2))).tailnet,
        transport: transport.transport,
        controlPlane: fakeControlPlane("healthy", agentsIn("finished")).controlPlane,
      },
    );
    return { ...scenario, transport };
  }

  test("exits 0, shows it stopped with the start command and never connects to it", async () => {
    const { context, out, transport } = stoppedScenario();
    expect(await run(["status"], context)).toBe(0);
    expect(out.slice(-13)).toEqual([
      "Workers:",
      `  stopped    builder-1 (${B1}): Stopped`,
      "             Machine: stopped (i-0000000000000000a); Tailscale: not_checked; Release: unknown; Repositories: unknown; Dispatch: unknown",
      "             Agents: unknown",
      "             Next: Start it with `fffactory worker start builder-1`, then rerun `fffactory status`.",
      `  ready      builder-2 (${B2}): Ready on release 0.1.0`,
      "             Machine: running (i-0000000000000000b); Tailscale: online; Release: 0.1.0; Repositories: synchronized; Dispatch: not_requested",
      "             Agents: 1 finished (idle)",
      "",
      "Foreman: builder-1 · unknown (its host is stopped)",
      "  Operators: none named · nobody can act through the foreman",
      "",
      "Ready: 1 of 2 workers is ready; 1 is stopped.",
    ]);
    expect(transport.calls.map((call) => call.worker.hostname)).not.toContain(B1);
  });

  test("its JSON verdict is stopped, a worker state the schema lists", async () => {
    const { context, out } = stoppedScenario();
    expect(await run(["status", "--json"], context)).toBe(0);
    const document = JSON.parse(out[0] ?? "");
    expect(schemaAccepts(document)).toBe(true);
    expect(document.schema_version).toBe(2);
    expect(document.status).toBe("ready");
    expect(document.workers[0]).toMatchObject({
      key: "builder-1",
      status: "stopped",
      summary: "Stopped",
      next_action:
        "Start it with `fffactory worker start builder-1`, then rerun `fffactory status`.",
      machine: { state: "stopped", instance_id: "i-0000000000000000a" },
      tailnet: "not_checked",
    });
  });

  test("a stopped worker beside one that needs attention still exits 2", async () => {
    const { context, out } = harness(
      store(),
      {},
      {
        machines: fakeMachineInventory({
          kind: "machines",
          machines: [
            machine("builder-1", "stopped", "i-0000000000000000a"),
            machine("builder-2", "stopping", "i-0000000000000000b"),
          ],
        }).machines,
      },
    );
    expect(await run(["status"], context)).toBe(2);
    expect(out).toContain(
      `  not ready  builder-2 (${B2}): EC2 instance i-0000000000000000b is stopping`,
    );
    expect(out.at(-1)).toBe("Not ready: 1 of 4 entries needs attention.");
  });
});

describe("fffactory status, enrollment pending (readiness §Enrollment)", () => {
  function pendingScenario() {
    const pending = readyWorker(
      "example",
      "builder-1",
      "0.1.0",
      B1_PASEO_SECRET,
      undefined,
      EXAMPLE_ARCHIVE,
      B1_FOREMAN,
    );
    const installation = pending.installation.state === "succeeded" ? pending.installation : null;
    return harness(
      store(),
      {},
      {
        machines: RUNNING,
        tailnet: fakeTailnet(peers(peer(B1), peer(B2))).tailnet,
        transport: fakeTransport({
          [B1]: statusAnswers({
            ...pending,
            installation: {
              ...(installation ?? installed("0.1.0", null)),
              verification: verification(B1, "pending"),
            },
          }),
          [B2]: statusAnswers(
            readyWorker(
              "example",
              "builder-2",
              "0.1.0",
              B2_PASEO_SECRET,
              undefined,
              EXAMPLE_ARCHIVE,
            ),
          ),
        }).transport,
      },
    );
  }

  test("exits 2 and lists each account's exact steps under the worker", async () => {
    const { context, out } = pendingScenario();
    expect(await run(["status"], context)).toBe(2);
    expect(out).toContain(
      "  not ready  builder-1 (example-builder-1): Software ready on release 0.1.0; enrollment " +
        "pending: GitHub, OpenAI Codex, Claude Code",
    );
    expect(out).toContain(
      `               GitHub: Authenticate GitHub as factory on ${B1}: run \`tailscale ssh factory@${B1}\`, then \`gh auth login --hostname github.com --git-protocol https --web\`, then \`gh auth status --hostname github.com --active\``,
    );
    expect(out).toContain(
      `             Next: Enroll each pending account on ${B1} as listed (tailnet SSH policy must let you log in there as \`factory\`), then verify the enrollment with \`fffactory apply\` and rerun \`fffactory status\`.`,
    );
  });

  test("the JSON report carries each account's state and structured next action", async () => {
    const { context, out } = pendingScenario();
    expect(await run(["status", "--json"], context)).toBe(2);
    const document = JSON.parse(out[0] ?? "");
    expect(schemaAccepts(document)).toBe(true);
    expect(document.workers[0].enrollment[0]).toEqual({
      id: "github",
      title: "GitHub",
      state: "pending",
      next_action: {
        summary: `Authenticate GitHub as factory on ${B1}`,
        login: `tailscale ssh factory@${B1}`,
        commands: [
          "gh auth login --hostname github.com --git-protocol https --web",
          "gh auth status --hostname github.com --active",
        ],
      },
    });
  });
});

describe("fffactory status, a delivered credential not accepted (readiness §Enrollment)", () => {
  const GITHUB_TOKEN =
    "arn:aws:secretsmanager:us-east-1:123456789012:secret:example/github-token-AbCdEf" as SecretReference;

  /** builder-1 is delivered the GitHub token, which it did not accept; builder-2 keeps its login. */
  function deliveredScenario() {
    const credentials = { github_token_secret: GITHUB_TOKEN };
    const pending = readyWorker(
      "example",
      "builder-1",
      "0.1.0",
      B1_PASEO_SECRET,
      credentials,
      EXAMPLE_ARCHIVE,
      B1_FOREMAN,
    );
    const installation = pending.installation.state === "succeeded" ? pending.installation : null;
    return harness(
      store({
        credentials,
        hosts: [EXAMPLE.hosts[0], { ...BUILDER_2, interactive_logins: ["github"] }],
      }),
      {},
      {
        machines: RUNNING,
        tailnet: fakeTailnet(peers(peer(B1), peer(B2))).tailnet,
        transport: fakeTransport({
          [B1]: statusAnswers({
            ...pending,
            installation: {
              ...(installation ?? installed("0.1.0", null)),
              verification: verification(B1, "enrolled", {
                enrollment: [
                  { id: "github", state: "pending" },
                  { id: "openai", state: "enrolled" },
                  { id: "anthropic", state: "enrolled" },
                ],
              }),
            },
          }),
          [B2]: statusAnswers(
            readyWorker(
              "example",
              "builder-2",
              "0.1.0",
              B2_PASEO_SECRET,
              undefined,
              EXAMPLE_ARCHIVE,
            ),
          ),
        }).transport,
      },
    );
  }

  test("exits 2 and names storing a valid token, then apply, with no login", async () => {
    const { context, out } = deliveredScenario();
    expect(await run(["status"], context)).toBe(2);
    expect(out).toContain(
      `               GitHub: Replace the GitHub token, which ${B1} did not accept: run \`fffactory secret set github-token\`, then \`fffactory apply\``,
    );
    expect(out).toContain(
      `             Next: Enroll each pending account on ${B1} as listed, then verify the enrollment with \`fffactory apply\` and rerun \`fffactory status\`.`,
    );
    expect(out.join("\n")).not.toContain(`tailscale ssh factory@${B1}`);
  });

  test("its JSON next action has no login", async () => {
    const { context, out } = deliveredScenario();
    expect(await run(["status", "--json"], context)).toBe(2);
    const document = JSON.parse(out[0] ?? "");
    expect(schemaAccepts(document)).toBe(true);
    expect(document.workers[0].enrollment[0]).toEqual({
      id: "github",
      title: "GitHub",
      state: "pending",
      next_action: {
        summary: `Replace the GitHub token, which ${B1} did not accept`,
        login: null,
        commands: ["fffactory secret set github-token", "fffactory apply"],
      },
    });
  });
});

describe("fffactory status --json", () => {
  test("prints the versioned document, and only it, on standard output", async () => {
    const { context, out, err } = offlineScenario();
    expect(await run(["status", "--json"], context)).toBe(2);
    expect(out).toHaveLength(1);
    expect(err).toEqual([`Instance: ${NEAREST} (nearest .fffactory/factory.json)`]);
    const document = JSON.parse(out[0] ?? "");
    expect(document).toEqual(expected);
    expect(`${out[0]}\n`).toBe(
      await Bun.file(`${import.meta.dir}/fixtures/status-report.json`).text(),
    );
    expect(schemaAccepts(document)).toBe(true);
  });

  test("the document is the same unstyled bytes when both streams are colored (cli output §JSON)", async () => {
    const { context, out } = harness(
      store(),
      {},
      {
        machines: RUNNING,
        tailnet: fakeTailnet(peers(peer(B1, { online: false }), peer(B2))).tailnet,
        transport: ready().transport,
        controlPlane: BUSY,
        styles: { out: ansiStyle, err: ansiStyle },
      },
    );
    expect(await run(["status", "--json"], context)).toBe(2);
    expect(out.join("\n")).not.toContain("\x1b");
    expect(`${out[0]}\n`).toBe(
      await Bun.file(`${import.meta.dir}/fixtures/status-report.json`).text(),
    );
  });

  test("every worker state validates against the schema", async () => {
    const { context, out } = harness(
      store(),
      {},
      {
        machines: fakeMachineInventory({
          kind: "unavailable",
          reason: "EC2 DescribeInstances failed: x",
        }).machines,
        tailnet: fakeTailnet(peers(peer(B1), peer(B2))).tailnet,
        transport: fakeTransport({
          [B1]: { kind: "completed", exitCode: 127, stdout: "" },
          [B2]: statusAnswers(
            inspection(B2, {
              release: { state: "broken" },
              configuration: { state: "unreadable" },
            }),
          ),
        }).transport,
      },
    );
    expect(await run(["status", "--json"], context)).toBe(1);
    const document = JSON.parse(out[0] ?? "");
    expect(schemaAccepts(document)).toBe(true);
    expect(document.workers.map((w: { release: string }) => w.release)).toEqual(["none", "broken"]);
  });
});

const PUBLIC = JSON.parse(await Bun.file("examples/factory-public-foreman.json").text());

describe("fffactory status, a public foreman (status §Foreman)", () => {
  const DOMAIN = "foreman.clientco.example";
  const TARGET = "example-foreman-1234567890.us-east-1.elb.amazonaws.com";
  /** What builder-1 is told of its public foreman: factory.json's settings but the certificate. */
  const { certificate_arn: _certificate, ...told } = PUBLIC.foreman.public;
  const PUBLIC_FOREMAN = { ...B1_FOREMAN, public: told };

  /** Both workers ready, the foreman public, the factory root's outputs as `output` gives them. */
  function publicScenario(output: () => Promise<Readonly<Record<string, unknown>>>) {
    const provisioner = fakeProvisioner({ output });
    const transport = fakeTransport({
      [B1]: statusAnswers(
        readyWorker(
          "example",
          "builder-1",
          "0.1.0",
          B1_PASEO_SECRET,
          undefined,
          EXAMPLE_ARCHIVE,
          PUBLIC_FOREMAN,
        ),
        undefined,
        undefined,
        undefined,
        undefined,
        foremanReads(),
      ),
      [B2]: statusAnswers(
        readyWorker("example", "builder-2", "0.1.0", B2_PASEO_SECRET, undefined, EXAMPLE_ARCHIVE),
      ),
    });
    const scenario = harness(
      store({ network: PUBLIC.network, foreman: PUBLIC.foreman }),
      {},
      {
        machines: RUNNING,
        tailnet: fakeTailnet(peers(peer(B1), peer(B2))).tailnet,
        transport: transport.transport,
        provisioner: provisioner.provisioner,
      },
    );
    return { ...scenario, provisioner };
  }
  const created = async () => ({ foreman_endpoint_dns_name: TARGET });

  test("shows its domain name and the CNAME target, and the CNAME to point, never judged", async () => {
    const { context, out, provisioner } = publicScenario(created);
    expect(await run(["status"], context)).toBe(0);
    expect(out.slice(-7)).toEqual([
      "Foreman: builder-1 · service active · reads 2/2 workers",
      "  Tick: none yet · timer not enabled, inactive, no next run",
      "  Operators: none named · nobody can act through the foreman",
      `  Public: ${DOMAIN} · CNAME target ${TARGET}`,
      `  Next: Point a CNAME record for ${DOMAIN} at ${TARGET}, unless one already does: fffactory never reads or changes DNS.`,
      "",
      "Ready: all 2 workers are ready.",
    ]);
    expect(provisioner.calls.map(({ call }) => call)).toEqual(["output"]);
  });

  test("its JSON foreman carries it as public, and validates", async () => {
    const { context, out } = publicScenario(created);
    expect(await run(["status", "--json"], context)).toBe(0);
    const document = JSON.parse(out[0] ?? "");
    expect(schemaAccepts(document)).toBe(true);
    expect(document.foreman.public).toEqual({
      domain_name: DOMAIN,
      state: "created",
      target: TARGET,
      reason: null,
    });
  });

  test("before its load balancer exists: none yet, and apply creates it", async () => {
    const { context, out } = publicScenario(async () => ({}));
    expect(await run(["status"], context)).toBe(0);
    expect(out.slice(-4, -2)).toEqual([
      `  Public: ${DOMAIN} · no load balancer yet`,
      "  Next: Create it with `fffactory apply`, which shows the CNAME target.",
    ]);
    const json = publicScenario(async () => ({}));
    await run(["status", "--json"], json.context);
    const document = JSON.parse(json.out[0] ?? "");
    expect(schemaAccepts(document)).toBe(true);
    expect(document.foreman.public).toEqual({
      domain_name: DOMAIN,
      state: "not_created",
      target: null,
      reason: null,
    });
  });

  test("outputs it cannot read: the target unknown, with why, and the exit code unchanged", async () => {
    const failing = async () => {
      throw new Error("no space left on device");
    };
    const { context, out } = publicScenario(failing);
    expect(await run(["status"], context)).toBe(0);
    expect(out.slice(-3, -2)).toEqual([
      `  Public: ${DOMAIN} · CNAME target unknown (Terraform's outputs could not be read: no space left on device)`,
    ]);
    const json = publicScenario(failing);
    await run(["status", "--json"], json.context);
    const document = JSON.parse(json.out[0] ?? "");
    expect(schemaAccepts(document)).toBe(true);
    expect(document.foreman.public).toEqual({
      domain_name: DOMAIN,
      state: "unknown",
      target: null,
      reason: "Terraform's outputs could not be read: no space left on device",
    });
  });

  test("without one, Terraform is never asked and neither report changes", async () => {
    const provisioner = fakeProvisioner({ output: created });
    const scenario = () =>
      harness(
        store(),
        {},
        {
          machines: RUNNING,
          tailnet: fakeTailnet(peers(peer(B1), peer(B2))).tailnet,
          transport: ready().transport,
          provisioner: provisioner.provisioner,
        },
      );
    const human = scenario();
    expect(await run(["status"], human.context)).toBe(0);
    expect(human.out.slice(-5)).toEqual([
      "Foreman: builder-1 · service active · reads 2/2 workers",
      "  Tick: none yet · timer not enabled, inactive, no next run",
      "  Operators: none named · nobody can act through the foreman",
      "",
      "Ready: all 2 workers are ready.",
    ]);
    const json = scenario();
    expect(await run(["status", "--json"], json.context)).toBe(0);
    expect(Object.keys(JSON.parse(json.out[0] ?? "").foreman)).toEqual([
      "key",
      "hostname",
      "state",
      "service",
      "reason",
      "targets",
      "tick",
      "operators",
    ]);
    expect(provisioner.calls).toEqual([]);
  });

  test("the schema refuses a public endpoint that breaks its rules", () => {
    const foreman = {
      key: "builder-1",
      hostname: B1,
      state: "inspected",
      service: "active",
      reason: null,
      targets: [],
      tick: null,
      operators: [],
    };
    const accepts = (endpoint: unknown) =>
      schemaAccepts({ ...expected, foreman: { ...foreman, public: endpoint } });
    const createdEndpoint = { domain_name: DOMAIN, state: "created", target: TARGET, reason: null };
    expect(accepts(createdEndpoint)).toBe(true);
    expect(accepts({ ...createdEndpoint, target: null })).toBe(false);
    expect(accepts({ ...createdEndpoint, reason: "x" })).toBe(false);
    const notCreated = { domain_name: DOMAIN, state: "not_created", target: null, reason: null };
    expect(accepts(notCreated)).toBe(true);
    expect(accepts({ ...notCreated, target: TARGET })).toBe(false);
    const unknown = { domain_name: DOMAIN, state: "unknown", target: null, reason: "x" };
    expect(accepts(unknown)).toBe(true);
    expect(accepts({ ...unknown, reason: null })).toBe(false);
    expect(accepts({ ...unknown, target: TARGET })).toBe(false);
    expect(accepts({ ...createdEndpoint, state: "resolved" })).toBe(false);
  });
});

describe("fffactory status, the foreman (status §Foreman)", () => {
  /** Both workers ready; builder-1's foreman reads builder-1 and cannot read builder-2. */
  function foremanScenario(foreman = foremanReads()) {
    return harness(
      store(),
      {},
      {
        machines: RUNNING,
        tailnet: fakeTailnet(peers(peer(B1), peer(B2))).tailnet,
        transport: ready(foreman).transport,
      },
    );
  }

  test("shows its host, service and the workers it reads, each one it cannot read unknown with why", async () => {
    const { context, out } = foremanScenario(
      foremanReads({ "builder-1": null, "builder-2": "Paseo could not be reached" }),
    );
    // Reported, never judged: every worker ready, the report is ready.
    expect(await run(["status"], context)).toBe(0);
    expect(out.slice(-7)).toEqual([
      "",
      "Foreman: builder-1 · service active · reads 1/2 workers",
      "  Tick: none yet · timer not enabled, inactive, no next run",
      "  builder-2: unknown (Paseo could not be reached)",
      "  Operators: none named · nobody can act through the foreman",
      "",
      "Ready: all 2 workers are ready.",
    ]);
  });

  test("one line for its last tick and the next run; a failed tick never changes the exit code", async () => {
    const tick: InspectedTick = {
      last: {
        state: "recorded",
        started: "2026-12-13T10:00:00.000Z",
        finished: "2026-12-13T10:00:03.000Z",
        outcome: "failed",
      },
      timer: { enabled: true, active: "active", next: "2026-12-13T10:15:03.000Z" },
    };
    const targets = { "builder-1": null, "builder-2": null };
    const { context, out } = foremanScenario(foremanInspectionAnswer(B1, targets, "active", tick));
    expect(await run(["status"], context)).toBe(0);
    expect(out.slice(-5)).toEqual([
      "Foreman: builder-1 · service active · reads 2/2 workers",
      "  Tick: last failed, finished 2026-12-13T10:00:03.000Z · timer enabled, active, next 2026-12-13T10:15:03.000Z",
      "  Operators: none named · nobody can act through the foreman",
      "",
      "Ready: all 2 workers are ready.",
    ]);
    const json = foremanScenario(foremanInspectionAnswer(B1, targets, "active", tick));
    expect(await run(["status", "--json"], json.context)).toBe(0);
    const document = JSON.parse(json.out[0] ?? "");
    expect(schemaAccepts(document)).toBe(true);
    expect(document.status).toBe("ready");
    expect(document.foreman.tick).toEqual({
      last: {
        state: "recorded",
        outcome: "failed",
        started: "2026-12-13T10:00:00.000Z",
        finished: "2026-12-13T10:00:03.000Z",
        reason: null,
      },
      timer: { enabled: true, active: "active", next: "2026-12-13T10:15:03.000Z" },
    });
  });

  test("an older foreman's inspection without the tick: unknown, its JSON tick null", async () => {
    const targets = { "builder-1": null, "builder-2": null };
    const answer = () => foremanInspectionAnswer(B1, targets, "active", null);
    const { context, out } = foremanScenario(answer());
    expect(await run(["status"], context)).toBe(0);
    expect(out).toContain("  Tick: unknown (its inspection does not report the tick)");
    const json = foremanScenario(answer());
    expect(await run(["status", "--json"], json.context)).toBe(0);
    const document = JSON.parse(json.out[0] ?? "");
    expect(schemaAccepts(document)).toBe(true);
    expect(document.foreman.tick).toBeNull();
  });

  test("a last tick it cannot read, with why, in its line and its JSON", async () => {
    const tick: InspectedTick = {
      last: { state: "unreadable", reason: "last-tick.json could not be read (EACCES)" },
      timer: { enabled: null, active: "unknown", next: null },
    };
    const targets = { "builder-1": null, "builder-2": null };
    const answer = () => foremanInspectionAnswer(B1, targets, "active", tick);
    const { context, out } = foremanScenario(answer());
    expect(await run(["status"], context)).toBe(0);
    expect(out).toContain(
      "  Tick: last unknown (last-tick.json could not be read (EACCES)) · timer unknown",
    );
    const json = foremanScenario(answer());
    expect(await run(["status", "--json"], json.context)).toBe(0);
    const document = JSON.parse(json.out[0] ?? "");
    expect(schemaAccepts(document)).toBe(true);
    expect(document.foreman.tick).toEqual({
      last: {
        state: "unreadable",
        outcome: null,
        started: null,
        finished: null,
        reason: "last-tick.json could not be read (EACCES)",
      },
      timer: { enabled: null, active: "unknown", next: null },
    });
  });

  const OPERATORS = ["alice@example.com", "Bob@github"];

  /** `foremanScenario` with factory.json naming `operators`, builder-1 told them by its last apply. */
  function operatorsScenario(operators: readonly string[]) {
    return harness(
      store({ foreman: { ...EXAMPLE.foreman, operators } }),
      {},
      {
        machines: RUNNING,
        tailnet: fakeTailnet(peers(peer(B1), peer(B2))).tailnet,
        transport: ready(foremanReads(), { operators, ...B1_FOREMAN }).transport,
      },
    );
  }

  test("names its operators, as factory.json does, in its line and its JSON", async () => {
    const { context, out } = operatorsScenario(OPERATORS);
    expect(await run(["status"], context)).toBe(0);
    expect(out.slice(-5)).toEqual([
      "Foreman: builder-1 · service active · reads 2/2 workers",
      "  Tick: none yet · timer not enabled, inactive, no next run",
      "  Operators: alice@example.com, Bob@github",
      "",
      "Ready: all 2 workers are ready.",
    ]);
    const json = operatorsScenario(OPERATORS);
    expect(await run(["status", "--json"], json.context)).toBe(0);
    const document = JSON.parse(json.out[0] ?? "");
    expect(schemaAccepts(document)).toBe(true);
    expect(document.foreman.operators).toEqual(OPERATORS);
  });

  test("none named: it says nobody can act through the foreman, its JSON operators empty, never judged", async () => {
    const { context, out } = foremanScenario();
    expect(await run(["status"], context)).toBe(0);
    expect(out).toContain("  Operators: none named · nobody can act through the foreman");
    const json = foremanScenario();
    expect(await run(["status", "--json"], json.context)).toBe(0);
    const document = JSON.parse(json.out[0] ?? "");
    expect(schemaAccepts(document)).toBe(true);
    expect(document.status).toBe("ready");
    expect(document.foreman.operators).toEqual([]);
  });

  test("the schema refuses operators that break their rules", () => {
    const foreman = {
      key: "builder-1",
      hostname: B1,
      state: "inspected",
      service: "active",
      reason: null,
      targets: [],
      tick: null,
    };
    const accepts = (operators: unknown) =>
      schemaAccepts({ ...expected, foreman: { ...foreman, operators } });
    expect(accepts(OPERATORS)).toBe(true);
    expect(accepts([])).toBe(true);
    expect(schemaAccepts({ ...expected, foreman })).toBe(false);
    expect(accepts(null)).toBe(false);
    expect(accepts("alice@example.com")).toBe(false);
    expect(accepts(["alice example"])).toBe(false);
    expect(accepts([""])).toBe(false);
    expect(accepts(["alice@example.com", "alice@example.com"])).toBe(false);
  });

  test("reading every worker, one line", async () => {
    const { context, out } = foremanScenario();
    expect(await run(["status"], context)).toBe(0);
    expect(out).toContain("Foreman: builder-1 · service active · reads 2/2 workers");
  });

  test("its JSON object carries each target, readable or unknown with why, and validates", async () => {
    const { context, out } = foremanScenario(
      foremanReads({ "builder-1": null, "builder-2": "Paseo could not be reached" }),
    );
    expect(await run(["status", "--json"], context)).toBe(0);
    const document = JSON.parse(out[0] ?? "");
    expect(schemaAccepts(document)).toBe(true);
    expect(document.schema_version).toBe(2);
    expect(document.foreman).toEqual({
      key: "builder-1",
      hostname: B1,
      state: "inspected",
      service: "active",
      reason: null,
      targets: [
        { key: "builder-1", state: "readable", reason: null },
        { key: "builder-2", state: "unknown", reason: "Paseo could not be reached" },
      ],
      tick: {
        last: { state: "none", outcome: null, started: null, finished: null, reason: null },
        timer: { enabled: false, active: "inactive", next: null },
      },
      operators: [],
    });
  });

  test("an inspection that cannot be had is unknown, with why, and validates", async () => {
    const { context, out } = foremanScenario({ kind: "completed", exitCode: 2, stdout: "" });
    expect(await run(["status"], context)).toBe(0);
    expect(out).toContain(
      "Foreman: builder-1 · unknown (the foreman's inspection exited with status 2)",
    );
    const json = foremanScenario({ kind: "completed", exitCode: 2, stdout: "" });
    expect(await run(["status", "--json"], json.context)).toBe(0);
    const document = JSON.parse(json.out[0] ?? "");
    expect(schemaAccepts(document)).toBe(true);
    expect(document.foreman).toMatchObject({
      state: "unknown",
      service: "unknown",
      targets: null,
      tick: null,
    });
  });

  test("none placed: its line says so and JSON's foreman is null", async () => {
    const transport = ready();
    const { context, out } = harness(
      store({ foreman: undefined }),
      {},
      {
        machines: RUNNING,
        tailnet: fakeTailnet(peers(peer(B1), peer(B2))).tailnet,
        transport: transport.transport,
      },
    );
    await run(["status"], context);
    expect(out).toContain("Foreman: none placed");
    await run(["status", "--json"], context);
    const document = JSON.parse(out.at(-1) ?? "");
    expect(document.foreman).toBeNull();
    expect(schemaAccepts(document)).toBe(true);
    expect(transport.calls.some(({ command }) => command.includes("foreman"))).toBe(false);
  });

  test("the schema refuses a foreman object that breaks its rules", () => {
    const base = {
      key: "builder-1",
      hostname: B1,
      state: "inspected",
      service: "active",
      reason: null,
      targets: [],
      tick: null,
      operators: [],
    };
    const document = (foreman: unknown) => ({ ...expected, foreman });
    expect(schemaAccepts(document(base))).toBe(true);
    const timer = { enabled: true, active: "active", next: "2026-12-13T10:15:03.000Z" };
    const last = {
      state: "recorded",
      outcome: "skipped",
      started: "2026-12-13T10:00:00.000Z",
      finished: "2026-12-13T10:00:03.000Z",
      reason: null,
    };
    expect(schemaAccepts(document({ ...base, tick: { last, timer } }))).toBe(true);
    expect(
      schemaAccepts(document({ ...base, tick: { last: { ...last, outcome: null }, timer } })),
    ).toBe(false);
    expect(
      schemaAccepts(document({ ...base, tick: { last: { ...last, reason: "x" }, timer } })),
    ).toBe(false);
    const none = { state: "none", outcome: null, started: null, finished: null, reason: null };
    expect(schemaAccepts(document({ ...base, tick: { last: none, timer } }))).toBe(true);
    expect(
      schemaAccepts(document({ ...base, tick: { last: { ...none, outcome: "failed" }, timer } })),
    ).toBe(false);
    const unreadable = {
      ...none,
      state: "unreadable",
      reason: "last-tick.json could not be read (EACCES)",
    };
    expect(schemaAccepts(document({ ...base, tick: { last: unreadable, timer } }))).toBe(true);
    expect(
      schemaAccepts(document({ ...base, tick: { last: { ...unreadable, reason: null }, timer } })),
    ).toBe(false);
    expect(
      schemaAccepts(document({ ...base, tick: { last, timer: { ...timer, active: "running" } } })),
    ).toBe(false);
    expect(
      schemaAccepts(
        document({
          ...base,
          state: "unknown",
          service: "unknown",
          reason: "x",
          targets: null,
          tick: { last, timer },
        }),
      ),
    ).toBe(false);
    expect(schemaAccepts(document({ ...base, reason: "x" }))).toBe(false);
    expect(schemaAccepts(document({ ...base, targets: null }))).toBe(false);
    expect(schemaAccepts(document({ ...base, state: "unknown", reason: "x", targets: null }))).toBe(
      false,
    );
    expect(
      schemaAccepts(
        document({ ...base, targets: [{ key: "builder-2", state: "unknown", reason: null }] }),
      ),
    ).toBe(false);
    expect(
      schemaAccepts(
        document({ ...base, targets: [{ key: "builder-2", state: "readable", reason: "x" }] }),
      ),
    ).toBe(false);
  });
});
