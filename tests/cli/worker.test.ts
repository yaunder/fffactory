import { describe, expect, test } from "bun:test";
import Ajv2020 from "ajv/dist/2020";
import statusSchema from "../../schemas/status-report.schema.json";
import inspectionSchema from "../../schemas/worker-inspection.schema.json";
import type { AgentsObservation } from "../../src/domain/control-plane";
import type { HostCommandOutcome } from "../../src/application/host-transport";
import type { MachineControl } from "../../src/application/machine-control";
import { ProvisioningFailed } from "../../src/application/provisioner";
import { run, waitsOnInterrupt } from "../../src/cli/run";
import { newLockRecord } from "../../src/domain/factory-lock";
import {
  type FactoryInstance,
  parseFactoryInstance,
  type Release,
  type SecretReference,
} from "../../src/domain/instance";
import type { Machine } from "../../src/domain/status";
import type { PeerView } from "../../src/domain/tailnet";
import type { AwsSession } from "../../src/infrastructure/aws-session";
import {
  type Ec2ControlCalls,
  ec2MachineControl,
} from "../../src/infrastructure/ec2-machine-control";
import { harness, TEST_NOW } from "../support/cli-harness";
import { FAKE_CALLER, fakeCallerIdentity } from "../support/doctor-fakes";
import { agentsIn, fakeControlPlane } from "../support/fake-control-plane";
import { fakePrompt, fakeSecretStore } from "../support/fake-secrets";
import {
  fakeMachineControl,
  fakeMachineInventory,
  fakeTailnet,
  fakeTailnetAdmin,
  fakeTransport,
  machine,
  peer,
  peers,
  readyWorker,
  statusAnswers,
  tailnetDevice,
  workAnswer,
} from "../support/fake-workers";
import {
  BUCKET,
  declaring,
  FACTORY,
  paseoPasswordArn,
  RELEASE,
  requestingDispatch,
  WORKER_TAG,
} from "../support/factory-world";
import { MemoryInstanceStore } from "../support/memory-instance-store";
import { MemoryLockStore } from "../support/memory-lock-store";
import { fakeFactoryWorld } from "../support/fake-provisioner";

const PATH = "/work/repo/.fffactory/factory.json";
const KEY = "builder-1";
const HOSTNAME = `${FACTORY}-${KEY}`;
const ID = "i-0123456789abcdef0";
const ONLINE = peers(peer(HOSTNAME, { tags: [WORKER_TAG] }));

interface Setup {
  readonly instance?: FactoryInstance;
  readonly state?: Machine["state"];
  readonly states?: readonly (
    | "stopping"
    | "stopped"
    | "pending"
    | "running"
    | "shutting-down"
    | "terminated"
  )[];
  readonly agents?: AgentsObservation;
  readonly view?: PeerView;
  readonly control?: MachineControl;
  readonly identity?: ReturnType<typeof fakeCallerIdentity>;
  readonly prompt?: ReturnType<typeof fakePrompt>;
  readonly interruptOnSleep?: boolean;
  readonly worker?: ReturnType<typeof readyWorker>;
  readonly repositories?: "synchronized" | "unresolved";
  /** builder-1's answer to the work inspection: no work anywhere, unless given. */
  readonly work?: HostCommandOutcome;
  readonly admin?: Parameters<typeof fakeTailnetAdmin>[0];
  /** The EC2 inventory: the one machine carrying builder-1's key, unless given. */
  readonly machines?: readonly Machine[];
  /** The host keys the factory's Terraform state has provisioned. */
  readonly provisioned?: readonly string[];
}

const ADMIN_ARN =
  "arn:aws:secretsmanager:eu-west-2:123456789012:secret:fff-abcd1234/tailscale-admin-client-AbCdEf" as SecretReference;
const ADMIN_SECRET = "tskey-client-kExample1CNTRL-0123456789abcdef";

/** factory.json declaring builder-1 and builder-2, with the Tailscale admin client. */
function withAdmin(): FactoryInstance {
  const instance = declaring(KEY, "builder-2");
  return {
    ...instance,
    tailscale: {
      tag: WORKER_TAG,
      auth_key_secret: instance.tailscale?.auth_key_secret as SecretReference,
      admin_client_secret: ADMIN_ARN,
    },
  };
}

/** builder-1 answering its inspection, its repository result and its dispatch state. */
function workerTransport(options: Setup) {
  return fakeTransport({
    [HOSTNAME]: statusAnswers(
      options.worker ?? readyWorker(FACTORY, KEY, RELEASE, paseoPasswordArn(KEY)),
      options.repositories ?? "synchronized",
      [],
      undefined,
      options.work ?? workAnswer(HOSTNAME),
    ),
  });
}

/** The EC2 inventory's machines: builder-1's, in the state given, unless the setup lists them. */
function machinesOf(options: Setup): readonly Machine[] {
  return options.machines ?? [machine(KEY, options.state ?? "running", ID)];
}

function setup(options: Setup = {}) {
  const store = new MemoryInstanceStore({
    [PATH]: JSON.stringify(options.instance ?? declaring(KEY, "builder-2")),
  });
  const lockStore = new MemoryLockStore([BUCKET]);
  const terraform = fakeFactoryWorld({
    store: lockStore,
    bucket: BUCKET,
    hosts: options.provisioned ?? [KEY, "builder-2"],
    instanceIds: { [KEY]: ID },
  });
  const control = fakeMachineControl({ states: options.states ?? ["stopped"] });
  const controlPlane = fakeControlPlane("healthy", options.agents ?? agentsIn());
  const identity = options.identity ?? fakeCallerIdentity();
  const transport = workerTransport(options);
  const admin = fakeTailnetAdmin(
    options.admin ?? { devices: [tailnetDevice("nWorker1CNTRL", HOSTNAME, [WORKER_TAG])] },
  );
  let interrupted = false;
  const cli = harness(
    store,
    {},
    {
      lockStore,
      identity: identity.identity,
      machines: fakeMachineInventory({ kind: "machines", machines: machinesOf(options) }).machines,
      provisioner: terraform.provisioner,
      machineControl: options.control ?? control.control,
      controlPlane: controlPlane.controlPlane,
      tailnet: fakeTailnet(options.view ?? ONLINE).tailnet,
      transport: transport.transport,
      prompt: (options.prompt ?? fakePrompt()).prompt,
      secrets: fakeSecretStore({ values: { [ADMIN_ARN]: ADMIN_SECRET } }).store,
      tailnetAdmin: admin.admin,
      interrupted: () => interrupted,
      sleep: async () => {
        if (options.interruptOnSleep) interrupted = true;
      },
    },
  );
  return { ...cli, store, lockStore, terraform, control, controlPlane, identity, transport, admin };
}

const all = (cli: { out: string[]; err: string[] }) => [...cli.out, ...cli.err].join("\n");

describe("fffactory worker stop (worker-lifecycle §Stop)", () => {
  test("stops an idle worker with --yes, under the lock, and names its record", async () => {
    const cli = setup({ states: ["stopping", "stopped"] });
    expect(await run(["worker", "stop", KEY, "--yes"], cli.context)).toBe(0);
    expect(cli.err).toEqual([]);
    expect(cli.out[0]).toBe(`Instance: ${PATH} (nearest .fffactory/factory.json)`);
    expect(cli.out).toContain(`Worker ${KEY} (${HOSTNAME}): EC2 instance ${ID} is running.`);
    expect(cli.out).toContain(
      `Stopping EC2 instance ${ID}; waiting for it to be stopped (up to 10 min).`,
    );
    expect(cli.out).toContain(
      `Stopped worker ${KEY} (${HOSTNAME}). Its instance, volume, tailnet device and ` +
        `factory.json entry stay; \`fffactory worker start ${KEY}\` brings it back.`,
    );
    expect(cli.out.at(-1)).toMatch(
      new RegExp(`^Operation record: s3://${BUCKET}/fff-abcd1234-operations/.+\\.json$`),
    );
    expect(cli.control.mutations()).toEqual([`stop ${ID}`]);
    expect(cli.lockStore.locks.size).toBe(0);
  });

  test("refuses with busy agents, naming the way on; --force overrides", async () => {
    const refused = setup({ agents: agentsIn("needs_input") });
    expect(await run(["worker", "stop", KEY, "--yes"], refused.context)).toBe(1);
    expect(refused.err).toEqual([
      `Refusing to stop the worker: 1 agent needs input on ${HOSTNAME}: stopping it would end it`,
      `Next: Wait until no agent there is working or needs input, then rerun \`fffactory worker stop ${KEY}\`, or pass --force to stop it anyway.`,
    ]);
    expect(refused.control.mutations()).toEqual([]);
    const forced = setup({ agents: agentsIn("working") });
    expect(await run(["worker", "stop", KEY, "--yes", "--force"], forced.context)).toBe(0);
    expect(forced.out).toContain("--force: the worker is not inspected for busy agents.");
    expect(forced.control.mutations()).toEqual([`stop ${ID}`]);
  });

  test("refuses a running worker it cannot inspect", async () => {
    const cli = setup({ view: peers(peer(HOSTNAME, { tags: [WORKER_TAG], online: false })) });
    expect(await run(["worker", "stop", KEY, "--yes"], cli.context)).toBe(1);
    expect(cli.err[0]).toBe(
      `Refusing to stop the worker: ${HOSTNAME} could not be inspected: Offline in the tailnet`,
    );
  });

  test("refuses a running worker missing from the tailnet, naming status, never terminate", async () => {
    const cli = setup({ view: peers() });
    expect(await run(["worker", "stop", KEY, "--yes"], cli.context)).toBe(1);
    expect(cli.err).toEqual([
      `Refusing to stop the worker: ${HOSTNAME} could not be inspected: No Tailscale device named ${HOSTNAME} is visible from this machine`,
      `Next: Check the worker with \`fffactory status\`, then rerun \`fffactory worker stop ${KEY}\`. --force stops it uninspected.`,
    ]);
    expect(cli.control.mutations()).toEqual([]);
  });

  test("an already stopped worker is a no-op success", async () => {
    const cli = setup({ state: "stopped" });
    expect(await run(["worker", "stop", KEY, "--yes"], cli.context)).toBe(0);
    expect(cli.out).toContain(`Worker ${KEY} (${HOSTNAME}) is already stopped: nothing to do.`);
    expect(cli.control.calls).toEqual([]);
  });

  test("a stopping worker is waited for", async () => {
    const cli = setup({ state: "stopping" });
    expect(await run(["worker", "stop", KEY, "--yes"], cli.context)).toBe(0);
    expect(cli.out).toContain(
      `EC2 instance ${ID} is already on its way; waiting for it to be stopped (up to 10 min).`,
    );
    expect(cli.out).toContain(
      `Worker ${KEY} (${HOSTNAME}) is now stopped: it was already on its way, and fffactory waited for it.`,
    );
    expect(all(cli)).not.toContain("nothing to do");
    expect(cli.control.mutations()).toEqual([]);
  });

  test("asks y/N at a terminal; declining changes nothing", async () => {
    const prompt = fakePrompt({ interactive: true, answers: ["n"] });
    const cli = setup({ prompt });
    expect(await run(["worker", "stop", KEY], cli.context)).toBe(1);
    expect(prompt.asked).toEqual([`Stop worker ${KEY} (${HOSTNAME}), EC2 instance ${ID}? [y/N] `]);
    expect(cli.err[0]).toBe("Not confirmed: the worker was not stopped.");
    expect(cli.control.mutations()).toEqual([]);
  });

  test("without a terminal and without --yes, refuses before anything reaches AWS", async () => {
    const cli = setup();
    expect(await run(["worker", "stop", KEY], cli.context)).toBe(1);
    expect(cli.err).toEqual([
      "Stopping a worker needs your confirmation: rerun at a terminal, or pass --yes.",
    ]);
    expect(cli.identity.requests).toEqual([]);
  });

  test("a failed EC2 call is reported by error name, never AWS's message", async () => {
    const denied = Object.assign(new Error("AWS says wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"), {
      name: "UnauthorizedOperation",
      $fault: "client",
    });
    const open = async (_session: AwsSession): Promise<Ec2ControlCalls> => ({
      stopInstances: async () => {
        throw denied;
      },
      startInstances: async () => {
        throw denied;
      },
      terminateInstances: async () => {
        throw denied;
      },
      describeInstances: async () => {
        throw denied;
      },
      close: () => {},
    });
    const cli = setup({ control: ec2MachineControl(open) });
    expect(await run(["worker", "stop", KEY, "--yes"], cli.context)).toBe(1);
    expect(cli.err[0]).toBe(
      "Stopping the worker failed: EC2 StopInstances failed: UnauthorizedOperation",
    );
    expect(all(cli)).not.toContain("wJalrXUtnFEMI");
    expect(cli.lockStore.locks.size).toBe(0);
  });
});

describe("refusals before any EC2 mutation (worker-lifecycle §Order)", () => {
  test("an undeclared key, never reaching AWS", async () => {
    const cli = setup();
    expect(await run(["worker", "start", "builder-9", "--yes"], cli.context)).toBe(1);
    expect(cli.err).toEqual([
      "Refusing to start the worker: factory.json declares no host builder-9",
      "  Declared hosts: builder-1, builder-2",
      "Next: Name a host factory.json declares (hosts[].key)",
    ]);
    expect(cli.identity.requests).toEqual([]);
  });

  test("an argument that is not a host key is never echoed", async () => {
    const cli = setup();
    const pasted = "tskey-auth-kExample1CNTRL-secretvalue";
    expect(await run(["worker", "stop", pasted, "--yes"], cli.context)).toBe(1);
    expect(cli.err[0]).toBe("Refusing to stop the worker: The KEY argument is not a host key");
    expect(all(cli)).not.toContain(pasted);
  });

  test("another account", async () => {
    const identity = fakeCallerIdentity({
      kind: "caller",
      caller: { ...FAKE_CALLER, account: "999999999999" },
    });
    const cli = setup({ identity });
    expect(await run(["worker", "stop", KEY, "--yes"], cli.context)).toBe(1);
    expect(cli.err[0]).toStartWith("Refusing to stop the worker: ");
    expect(cli.lockStore.calls).toEqual([]);
    expect(cli.control.calls).toEqual([]);
  });

  test("a pin mismatch", async () => {
    const cli = setup({ instance: { ...declaring(KEY), release: "0.2.0" as Release } });
    expect(await run(["worker", "start", KEY, "--yes"], cli.context)).toBe(1);
    expect(cli.err[0]).toStartWith(
      "Refusing to start the worker: factory.json pins another fffactory release than this one",
    );
    expect(cli.lockStore.calls).toEqual([]);
  });

  test("an incomplete factory.json", async () => {
    const cli = setup({ instance: { ...declaring(KEY), state_backend: undefined } });
    expect(await run(["worker", "start", KEY, "--yes"], cli.context)).toBe(1);
    expect(cli.err).toEqual([
      "Refusing to start the worker: factory.json is not ready:",
      "  state_backend.bucket: is required to start a worker",
    ]);
  });

  test("a held lock, showing its holder", async () => {
    const cli = setup();
    cli.lockStore.hold(
      BUCKET,
      newLockRecord({
        factoryId: FACTORY,
        operation: "apply",
        holder: { principal: "arn:aws:iam::123456789012:user/other", host: "desk" },
        now: TEST_NOW,
        release: RELEASE,
        randomBytes: (count) => new Uint8Array(count).fill(5),
      }),
    );
    expect(await run(["worker", "stop", KEY, "--yes"], cli.context)).toBe(1);
    expect(cli.err[0]).toBe("The factory is locked by another operation:");
    expect(cli.control.calls).toEqual([]);
  });

  test("no instance carrying the key, named with its record", async () => {
    const cli = setup();
    const context = {
      ...cli.context,
      machines: fakeMachineInventory({ kind: "machines", machines: [] }).machines,
    };
    expect(await run(["worker", "stop", KEY, "--yes"], context)).toBe(1);
    expect(cli.err).toEqual([
      `Refusing to stop the worker: No EC2 instance carries the host key ${KEY}`,
      "Next: There is no machine to stop: `fffactory apply` provisions the worker.",
    ]);
    expect(cli.out.at(-1)).toStartWith("Operation record: s3://");
  });
});

describe("fffactory worker start (worker-lifecycle §Start)", () => {
  test("starts a stopped worker and reports its status verdict", async () => {
    const cli = setup({ state: "stopped", states: ["running"] });
    expect(await run(["worker", "start", KEY, "--yes"], cli.context)).toBe(0);
    expect(cli.out).toContain(
      `Starting EC2 instance ${ID}; waiting for it to be running (up to 10 min).`,
    );
    expect(cli.out).toContain(`Started worker ${KEY} (${HOSTNAME}).`);
    expect(cli.out).toContain(`  ready  Ready on release ${RELEASE}`);
    expect(cli.control.mutations()).toEqual([`start ${ID}`]);
  });

  test("a stale release names `fffactory apply`, and still exits 0", async () => {
    const cli = setup({
      state: "stopped",
      states: ["running"],
      worker: readyWorker(FACTORY, KEY, "0.2.0"),
    });
    expect(await run(["worker", "start", KEY, "--yes"], cli.context)).toBe(0);
    expect(cli.out).toContain(`  not ready  It runs release 0.2.0; factory.json pins ${RELEASE}`);
    expect(cli.out).toContain(
      `  Next: Install release ${RELEASE} with \`fffactory apply\`, then rerun \`fffactory status\`.`,
    );
  });

  test("a worker that does not come online names status's tailnet next action", async () => {
    const cli = setup({
      state: "stopped",
      states: ["running"],
      view: peers(peer(HOSTNAME, { tags: [WORKER_TAG], online: false })),
    });
    expect(await run(["worker", "start", KEY, "--yes"], cli.context)).toBe(0);
    expect(cli.out).toContain(
      `Waiting for ${HOSTNAME} to come online in the tailnet (up to 5 min).`,
    );
    expect(cli.out).toContain("  not ready  Offline in the tailnet");
  });

  test("an already running worker is a no-op success that reports its verdict", async () => {
    const cli = setup();
    expect(await run(["worker", "start", KEY, "--yes"], cli.context)).toBe(0);
    expect(cli.out).toContain(`Worker ${KEY} (${HOSTNAME}) is already running.`);
    expect(cli.out).toContain(`  ready  Ready on release ${RELEASE}`);
    expect(cli.control.calls).toEqual([]);
  });

  test("a pending worker is waited for, and said to have been", async () => {
    const cli = setup({ state: "pending", states: ["running"] });
    expect(await run(["worker", "start", KEY, "--yes"], cli.context)).toBe(0);
    expect(cli.out).toContain(
      `Worker ${KEY} (${HOSTNAME}) is now running: it was already on its way, and fffactory waited for it.`,
    );
    expect(all(cli)).not.toContain("already running");
    expect(cli.control.mutations()).toEqual([]);
  });
});

describe("interruption (worker-lifecycle §Interruption)", () => {
  test("during the wait: the lock stays, with the record, and the rerun is named", async () => {
    const cli = setup({ states: ["stopping"], interruptOnSleep: true });
    expect(await run(["worker", "stop", KEY, "--yes"], cli.context)).toBe(1);
    expect(cli.err).toEqual([
      "EC2 was asked to change the instance and may still be doing so.",
      "Interrupted: the factory stays locked, with a record of this operation. Once fffactory " +
        `has exited, break the lock with \`fffactory lock break\`, then rerun \`fffactory worker stop ${KEY}\`.`,
    ]);
    expect(cli.out.at(-1)).toStartWith("Operation record: s3://");
    expect(cli.lockStore.locks.size).toBe(1);
  });

  test("with the lock but no record: says it may have none", async () => {
    const cli = setup();
    let interrupted = false;
    const create = cli.lockStore.create.bind(cli.lockStore);
    cli.lockStore.create = async (bucket, record) => {
      const created = await create(bucket, record);
      interrupted = true;
      return created;
    };
    const context = { ...cli.context, interrupted: () => interrupted };
    expect(await run(["worker", "stop", KEY, "--yes"], context)).toBe(1);
    expect(cli.err).toEqual([
      "Interrupted: the factory stays locked by this operation, which may have no operation " +
        "record. Once fffactory has exited, break the lock with `fffactory lock break`, then " +
        `rerun \`fffactory worker stop ${KEY}\`.`,
    ]);
    expect(all(cli)).not.toContain("Operation record:");
  });

  test("before the lock: nothing is locked", async () => {
    const cli = setup();
    const context = { ...cli.context, interrupted: () => true };
    expect(await run(["worker", "stop", KEY, "--yes"], context)).toBe(1);
    expect(cli.err).toEqual([
      "Interrupted before the factory was locked: it is not locked, and nothing was asked of EC2.",
    ]);
  });

  test("waits on an interrupt, since it reports what the interrupt left", () => {
    expect(waitsOnInterrupt(["worker", "stop", KEY])).toBe(true);
  });
});

describe("fffactory worker arguments", () => {
  test("needs a subcommand", async () => {
    const cli = setup();
    expect(await run(["worker"], cli.context)).toBe(1);
    expect(cli.err[0]).toBe(
      "fffactory worker: expected a subcommand: stop, start, terminate, inspect",
    );
  });

  test("needs exactly one KEY", async () => {
    const cli = setup();
    expect(await run(["worker", "stop", "--yes"], cli.context)).toBe(1);
    expect(cli.err[0]).toBe("fffactory worker stop: expected one host KEY");
    expect(await run(["worker", "start", "a", "b"], cli.context)).toBe(1);
    expect(cli.err.at(-1)).toBe("fffactory worker start: expected one host KEY");
  });

  test("--profile needs a name; start takes no --force", async () => {
    const cli = setup();
    expect(await run(["worker", "stop", KEY, "--profile", ""], cli.context)).toBe(1);
    expect(cli.err[0]).toBe("fffactory worker stop: --profile needs a profile name");
    expect(await run(["worker", "start", KEY, "--force"], cli.context)).toBe(1);
    expect(cli.err.at(-1)).toContain("--force");
  });

  test("is listed in help, and --help prints its usage", async () => {
    const cli = setup();
    expect(await run(["--help"], cli.context)).toBe(0);
    expect(cli.out.some((line) => line.startsWith("  worker "))).toBe(true);
    expect(await run(["worker", "--help"], cli.context)).toBe(0);
    expect(cli.out).toContain(
      "Usage: fffactory worker stop KEY [--force] [--yes] [--instance PATH] [--profile NAME]",
    );
  });

  test("an invalid factory.json is refused", async () => {
    const cli = harness(
      new MemoryInstanceStore({ [PATH]: '{"schema_version": 2, "factory_id": "X"}' }),
    );
    expect(await run(["worker", "stop", KEY, "--yes"], cli.context)).toBe(1);
    expect(cli.err[0]).toBe("Invalid factory.json:");
  });
});

/** `worker terminate KEY --keep`, confirmed with `--confirm KEY`, plus `more`. */
const TERMINATE = (...more: string[]) => [
  "worker",
  "terminate",
  KEY,
  "--keep",
  "--confirm",
  KEY,
  ...more,
];
const TERMINATING = { instance: withAdmin(), states: ["shutting-down", "terminated"] } as const;
/** The typed-key question for a `--keep` whose machine is already being terminated. */
const SHUTTING_DOWN_QUESTION =
  `Wait for EC2 instance ${ID}, already being terminated, then delete the Tailscale devices of ` +
  `worker ${KEY} (${HOSTNAME})? Type the host key to confirm: `;

describe("fffactory worker terminate --keep (worker-lifecycle §Terminate (keep))", () => {
  test("terminates the worker, deletes its tailnet device and keeps the host", async () => {
    const cli = setup({
      ...TERMINATING,
      work: workAnswer(HOSTNAME, [], true, {
        state: "collected",
        complete: true,
        unarchived_files: 3,
        unarchived_bytes: 70_000,
        last_success_at: "2026-10-30T10:15:00.000Z",
      }),
    });
    // Its backlog is said before the machine is touched and in the report, and never refuses (S2).
    const backlog =
      `Log archive on ${HOSTNAME}: 3 files (70000 bytes) unarchived; last collection ` +
      "succeeded at 2026-10-30T10:15:00.000Z.";
    expect(await run(TERMINATE(), cli.context)).toBe(0);
    expect(cli.err).toEqual([]);
    expect(cli.out).toEqual([
      `Instance: ${PATH} (nearest .fffactory/factory.json)`,
      `Worker ${KEY} (${HOSTNAME}): EC2 instance ${ID} is running.`,
      backlog,
      `Terminating EC2 instance ${ID}; waiting for it to be terminated (up to 10 min).`,
      `Deleting the Tailscale devices named ${HOSTNAME}.`,
      `Terminated worker ${KEY} (${HOSTNAME}): its EC2 instance and root volume are gone. ` +
        "factory.json keeps the host, so `fffactory apply` creates it afresh.",
      backlog,
      `Deleted Tailscale device nWorker1CNTRL (${HOSTNAME}).`,
      expect.stringMatching(/^Operation record: s3:\/\/fff-abcd1234-state\/.+\.json$/),
    ]);
    expect(cli.control.mutations()).toEqual([`terminate ${ID}`]);
    expect(cli.admin.calls).toEqual(["open", "devices", "remove nWorker1CNTRL"]);
    expect(all(cli)).not.toContain(ADMIN_SECRET);
    expect(cli.lockStore.locks.size).toBe(0);
  });

  test("a running worker that never joined the tailnet is refused, naming --force for a failed bootstrap", async () => {
    const missing = setup({ ...TERMINATING, view: peers(), admin: { devices: [] } });
    expect(await run(TERMINATE(), missing.context)).toBe(1);
    expect(missing.err).toEqual([
      `Refusing to terminate the worker: ${HOSTNAME} could not be inspected: No Tailscale device named ${HOSTNAME} is visible from this machine`,
      `Next: Check the worker with \`fffactory status\`, then rerun \`fffactory worker terminate ${KEY} --keep\`. ` +
        "If the instance's EC2 console output shows its bootstrap failed, it never joined the " +
        "tailnet: rerun with --force, which terminates it uninspected.",
    ]);
    expect(missing.control.mutations()).toEqual([]);
    const forced = setup({ ...TERMINATING, view: peers(), admin: { devices: [] } });
    expect(await run(TERMINATE("--force"), forced.context)).toBe(0);
    expect(forced.control.mutations()).toEqual([`terminate ${ID}`]);
  });

  test("a stopped worker is terminated uninspected, and says what that leaves unreported", async () => {
    const cli = setup({ ...TERMINATING, state: "stopped" });
    expect(await run(TERMINATE(), cli.context)).toBe(0);
    expect(cli.out).toContain(
      "The machine is stopped: the worker is not inspected, and unpushed work on its disk is not reported.",
    );
    expect(cli.transport.calls).toEqual([]);
  });

  test("no device left to delete says so", async () => {
    const cli = setup({ ...TERMINATING, admin: { devices: [] } });
    expect(await run(TERMINATE(), cli.context)).toBe(0);
    expect(cli.out).toContain(`No Tailscale device named ${HOSTNAME} remained to delete.`);
  });

  test("a device-deletion failure exits 2, naming the admin console; the terminate stands", async () => {
    const cli = setup({
      ...TERMINATING,
      admin: {
        devices: [
          tailnetDevice("nWorker1CNTRL", HOSTNAME, [WORKER_TAG]),
          tailnetDevice("nIntruder1CNTRL", HOSTNAME, ["tag:other"]),
        ],
        failing: { nWorker1CNTRL: "Tailscale answered HTTP 500" },
      },
    });
    expect(await run(TERMINATE(), cli.context)).toBe(2);
    expect(cli.out).toContain(
      `Terminated worker ${KEY} (${HOSTNAME}): its EC2 instance and root volume are gone. ` +
        "factory.json keeps the host, so `fffactory apply` creates it afresh.",
    );
    expect(cli.err).toEqual([
      `Deleting the worker's tailnet devices was not complete: Not every Tailscale device named ${HOSTNAME} was deleted`,
      "  Deleting device nWorker1CNTRL failed: Tailscale answered HTTP 500",
      "  Device nIntruder1CNTRL does not carry the factory's tag (tailscale.tag in factory.json): not deleted",
      `Next: Remove the remaining devices named ${HOSTNAME} at https://login.tailscale.com/admin/machines ` +
        "yourself (one without the factory's tag only if it was this worker), then run " +
        "`fffactory apply`, which creates the worker afresh.",
    ]);
    expect(all(cli)).not.toContain("tag:other");
    expect(cli.out.at(-1)).toStartWith("Operation record: s3://");
  });

  test("busy agents or unresolved checkouts refuse it; --force overrides", async () => {
    const busy = setup({ ...TERMINATING, agents: agentsIn("working", "finished") });
    expect(await run(TERMINATE(), busy.context)).toBe(1);
    expect(busy.err).toEqual([
      `Refusing to terminate the worker: 1 agent is working on ${HOSTNAME}: terminating it would end it`,
      `Next: Wait until no agent there is working or needs input, then rerun \`fffactory worker terminate ${KEY} --keep\`, or pass --force to terminate it anyway.`,
    ]);
    const dirty = setup({ ...TERMINATING, repositories: "unresolved" });
    expect(await run(TERMINATE(), dirty.context)).toBe(1);
    expect(dirty.err[0]).toBe(
      `Refusing to terminate the worker: Placed repositories on ${HOSTNAME} are unresolved: terminating it would lose their work`,
    );
    for (const cli of [busy, dirty]) expect(cli.control.mutations()).toEqual([]);
    const forced = setup({ ...TERMINATING, agents: agentsIn("working") });
    expect(await run(TERMINATE("--force"), forced.context)).toBe(0);
    expect(forced.out).toContain(
      "--force: the worker is not inspected for busy agents, current work or checkouts.",
    );
    expect(forced.control.mutations()).toEqual([`terminate ${ID}`]);
  });

  test("work made since the last synchronization refuses it, naming where; --force overrides", async () => {
    const dirty = workAnswer(HOSTNAME, [
      {
        path: "/workspace/repos/acme/widget",
        state: "inspected",
        unpushed_commits: 0,
        unpushed_branches: [],
        stashes: 0,
        worktrees: [
          {
            path: "/workspace/repos/acme/widget",
            branch: "main",
            state: "inspected",
            tracked_changes: 0,
            untracked_files: 1,
            unpushed_commits: 0,
            operation: null,
          },
        ],
      },
    ]);
    const refused = setup({ ...TERMINATING, work: dirty });
    expect(await run(TERMINATE(), refused.context)).toBe(1);
    expect(refused.err).toEqual([
      `Refusing to terminate the worker: ${HOSTNAME} holds work not pushed to any remote: terminating it would lose it`,
      "  /workspace/repos/acme/widget (branch main): 1 untracked file",
      `Next: Push or discard it, then rerun \`fffactory worker terminate ${KEY} --keep\`, or pass --force to terminate it anyway.`,
    ]);
    expect(refused.control.mutations()).toEqual([]);
    const forced = setup({ ...TERMINATING, work: dirty });
    expect(await run(TERMINATE("--force"), forced.context)).toBe(0);
    expect(forced.control.mutations()).toEqual([`terminate ${ID}`]);
  });

  test("a worker whose activator predates the work inspection is refused, with the way to force it", async () => {
    const cli = setup({ ...TERMINATING, work: { kind: "completed", exitCode: 64, stdout: "" } });
    expect(await run(TERMINATE(), cli.context)).toBe(1);
    expect(cli.err).toEqual([
      `Refusing to terminate the worker: ${HOSTNAME} could not be inspected for unpushed work: its activator predates the work inspection`,
      "  A worker's activator is installed at its first boot and never updated: this worker's predates this release.",
      `Next: Log in as \`factory\` (\`tailscale ssh factory@${HOSTNAME}\`; tailnet SSH policy must let you log in as \`factory\`). ` +
        "In every checkout under /workspace/repos and ~/.paseo/worktrees, and every worktree `git worktree list` shows, " +
        "run `git status`, `git log --branches --not --remotes` and `git stash list`, and push or copy off what you need; " +
        `then terminate it with --force: \`fffactory worker terminate ${KEY} --keep --force\`.`,
    ]);
    expect(cli.control.mutations()).toEqual([]);
  });

  test("never prints what a worker put in its answer", async () => {
    const hostile = JSON.stringify({
      protocol_version: 1,
      hostname: HOSTNAME,
      complete: true,
      repositories: [
        {
          path: "/workspace/\u001b]0;pwned\u0007",
          state: "inspected",
          unpushed_commits: 0,
          unpushed_branches: [],
          stashes: 0,
          worktrees: [],
        },
      ],
    });
    const cli = setup({
      ...TERMINATING,
      work: { kind: "completed", exitCode: 0, stdout: hostile },
    });
    expect(await run(TERMINATE(), cli.context)).toBe(1);
    expect(cli.err[0]).toBe(
      `Refusing to terminate the worker: ${HOSTNAME} could not be inspected for unpushed work: its answer is not a work inspection: repositories[0].path is missing or malformed`,
    );
    expect(all(cli)).not.toContain("pwned");
    expect(cli.control.mutations()).toEqual([]);
  });

  test("at a terminal, the host key is typed; anything else declines", async () => {
    const asked = fakePrompt({ interactive: true, answers: ["yes"] });
    const cli = setup({ ...TERMINATING, prompt: asked });
    expect(await run(["worker", "terminate", KEY, "--keep"], cli.context)).toBe(1);
    expect(asked.asked).toEqual([
      `Terminate worker ${KEY} (${HOSTNAME}), EC2 instance ${ID}? Its machine and root volume ` +
        "are destroyed. Type the host key to confirm: ",
    ]);
    expect(cli.err).toEqual(["Not confirmed: the worker was not terminated."]);
    expect(cli.control.mutations()).toEqual([]);
  });

  test("a machine already being terminated: the host key is typed before the wait, and the devices deleted", async () => {
    const asked = fakePrompt({ interactive: true, answers: [KEY] });
    const cli = setup({
      ...TERMINATING,
      state: "shutting-down",
      states: ["terminated"],
      prompt: asked,
    });
    expect(await run(["worker", "terminate", KEY, "--keep"], cli.context)).toBe(0);
    expect(asked.asked).toEqual([SHUTTING_DOWN_QUESTION]);
    expect(cli.out).toContain(
      `Worker ${KEY} (${HOSTNAME}) is now terminated: it was already on its way, and fffactory waited for it.`,
    );
    expect(cli.out).toContain(`Deleted Tailscale device nWorker1CNTRL (${HOSTNAME}).`);
    expect(cli.control.mutations()).toEqual([]);
  });

  test("a machine already being terminated: anything but the host key declines, deleting no device", async () => {
    const asked = fakePrompt({ interactive: true, answers: ["yes"] });
    const cli = setup({ ...TERMINATING, state: "shutting-down", prompt: asked });
    expect(await run(["worker", "terminate", KEY, "--keep"], cli.context)).toBe(1);
    expect(asked.asked).toEqual([SHUTTING_DOWN_QUESTION]);
    expect(cli.err).toEqual([
      `Not confirmed: nothing was changed, though EC2 instance ${ID} was already being terminated.`,
    ]);
    expect(cli.out.at(-1)).toStartWith("Operation record: s3://");
    expect(cli.control.calls).toEqual([]);
    expect(cli.admin.devices().map((device) => device.id)).toEqual(["nWorker1CNTRL"]);
    expect(cli.lockStore.locks.size).toBe(0);
  });

  test("a machine already being terminated: --confirm KEY is never asked; no terminal without it is refused", async () => {
    const asked = fakePrompt({ interactive: true });
    const confirmed = setup({
      ...TERMINATING,
      state: "shutting-down",
      states: ["terminated"],
      prompt: asked,
    });
    expect(await run(TERMINATE(), confirmed.context)).toBe(0);
    expect(asked.asked).toEqual([]);
    expect(confirmed.admin.devices()).toEqual([]);
    const unconfirmed = setup({ ...TERMINATING, state: "shutting-down" });
    expect(await run(["worker", "terminate", KEY, "--keep"], unconfirmed.context)).toBe(1);
    expect(unconfirmed.err).toEqual([
      "Terminating a worker needs your confirmation: rerun at a terminal, or pass --confirm KEY.",
    ]);
    expect(unconfirmed.identity.requests).toEqual([]);
    expect(unconfirmed.admin.calls).toEqual([]);
  });
});

describe("fffactory worker terminate --keep, the machine already gone (worker-lifecycle §Terminate (keep))", () => {
  test("deletes its tailnet devices and keeps the host, exit 0", async () => {
    const cli = setup({ instance: withAdmin(), machines: [] });
    expect(await run(TERMINATE(), cli.context)).toBe(0);
    expect(cli.err).toEqual([]);
    expect(cli.out).toEqual([
      `Instance: ${PATH} (nearest .fffactory/factory.json)`,
      `Worker ${KEY} (${HOSTNAME}): no EC2 instance carries its key; its machine is already gone.`,
      `Deleting the Tailscale devices named ${HOSTNAME}.`,
      `Worker ${KEY} (${HOSTNAME}) has no machine left to terminate. factory.json keeps the ` +
        "host, so `fffactory apply` creates it afresh.",
      `Deleted Tailscale device nWorker1CNTRL (${HOSTNAME}).`,
      expect.stringMatching(/^Operation record: s3:\/\/fff-abcd1234-state\/.+\.json$/),
    ]);
    expect(cli.control.calls).toEqual([]);
    expect(cli.store.writes).toEqual([]);
  });

  test("a device it could not delete exits 2, naming the admin console and the apply", async () => {
    const cli = setup({
      instance: withAdmin(),
      machines: [],
      admin: {
        devices: [tailnetDevice("nWorker1CNTRL", HOSTNAME, [WORKER_TAG])],
        failing: { nWorker1CNTRL: "Tailscale answered HTTP 500" },
      },
    });
    expect(await run(TERMINATE(), cli.context)).toBe(2);
    expect(cli.err.at(-1)).toBe(
      `Next: Remove the remaining devices named ${HOSTNAME} at https://login.tailscale.com/admin/machines ` +
        "yourself (one without the factory's tag only if it was this worker), then run " +
        "`fffactory apply`, which creates the worker afresh.",
    );
  });

  test("the rerun an interrupted terminate --keep names finishes deleting the devices", async () => {
    const cli = setup({ ...TERMINATING, states: ["shutting-down"], interruptOnSleep: true });
    expect(await run(TERMINATE(), cli.context)).toBe(1);
    expect(cli.err.at(-1)).toEndWith(`then rerun \`fffactory worker terminate ${KEY} --keep\`.`);
    expect(cli.admin.devices().map((device) => device.id)).toEqual(["nWorker1CNTRL"]);
    // `fffactory lock break`; EC2 has since terminated the instance, which it no longer lists.
    cli.lockStore.locks.clear();
    const rerun = {
      ...cli.context,
      interrupted: () => false,
      machines: fakeMachineInventory({ kind: "machines", machines: [] }).machines,
    };
    expect(await run(TERMINATE(), rerun)).toBe(0);
    expect(cli.out).toContain(`Deleted Tailscale device nWorker1CNTRL (${HOSTNAME}).`);
    expect(cli.admin.devices()).toEqual([]);
  });
});

describe("fffactory worker terminate's refusals (worker-lifecycle §Terminate (keep))", () => {
  test("without the admin client, naming how to store it", async () => {
    const cli = setup({ states: ["terminated"] });
    expect(await run(TERMINATE(), cli.context)).toBe(1);
    expect(cli.err).toEqual([
      "Refusing to terminate the worker: factory.json has no Tailscale admin client " +
        "(tailscale.admin_client_secret): terminate deletes the worker's tailnet device with it",
      "Next: Store it with `fffactory secret set tailscale-admin-client`, then rerun " +
        `\`fffactory worker terminate ${KEY} --keep\`.`,
    ]);
    expect(cli.identity.requests).toEqual([]);
  });

  test("--confirm naming another key, never echoed; no terminal and no --confirm", async () => {
    const pasted = "tskey-auth-kExample1CNTRL-secretvalue";
    const cli = setup(TERMINATING);
    expect(
      await run(["worker", "terminate", KEY, "--keep", "--confirm", pasted], cli.context),
    ).toBe(1);
    expect(cli.err[0]).toBe(
      `Refusing to terminate the worker: --confirm does not name the host ${KEY}`,
    );
    expect(all(cli)).not.toContain(pasted);
    expect(await run(["worker", "terminate", KEY, "--keep"], cli.context)).toBe(1);
    expect(cli.err.at(-1)).toBe(
      "Terminating a worker needs your confirmation: rerun at a terminal, or pass --confirm KEY.",
    );
    expect(cli.identity.requests).toEqual([]);
  });

  test("takes no --yes", async () => {
    const cli = setup(TERMINATING);
    expect(await run(["worker", "terminate", KEY, "--keep", "--yes"], cli.context)).toBe(1);
    expect(cli.err.at(-1)).toContain("--yes");
    expect(cli.control.calls).toEqual([]);
  });

  test("interrupted once EC2 was asked: the lock stays, and the device may remain", async () => {
    const cli = setup({ ...TERMINATING, states: ["shutting-down"], interruptOnSleep: true });
    expect(await run(TERMINATE(), cli.context)).toBe(1);
    expect(cli.err).toEqual([
      "EC2 was asked to terminate the instance and may still be doing so; its tailnet devices " +
        "may remain: check them at https://login.tailscale.com/admin/machines.",
      "Interrupted: the factory stays locked, with a record of this operation. Once fffactory " +
        "has exited, break the lock with `fffactory lock break`, then rerun " +
        `\`fffactory worker terminate ${KEY} --keep\`.`,
    ]);
  });

  test("its usage is printed with the others", async () => {
    const cli = setup();
    expect(await run(["worker", "--help"], cli.context)).toBe(0);
    expect(cli.out).toContain(
      "       fffactory worker terminate KEY [--keep] [--force] [--confirm KEY] [--instance PATH] [--profile NAME]",
    );
  });
});

const REMOVE = (...more: string[]) => ["worker", "terminate", KEY, "--confirm", KEY, ...more];

describe("fffactory worker terminate (worker-lifecycle §Terminate (remove))", () => {
  test("shows the removal plan, applies it, writes factory.json without the host and deletes its device", async () => {
    const cli = setup({ instance: withAdmin() });
    expect(await run(REMOVE(), cli.context)).toBe(0);
    expect(cli.err).toEqual([]);
    expect(cli.out).toEqual([
      `Instance: ${PATH} (nearest .fffactory/factory.json)`,
      `Worker ${KEY} (${HOSTNAME}): EC2 instance ${ID} is running.`,
      `Planning the removal of host ${KEY}. Terraform's output is not shown.`,
      "Removal plan:",
      `  Configuration: ${PATH}`,
      `  Factory: Test factory (${FACTORY})`,
      "  AWS account: 123456789012, Region: eu-west-2",
      `  Release: ${RELEASE}`,
      "Infrastructure changes:",
      `  - module.hosts.aws_instance.host["${KEY}"]`,
      "  0 to add, 0 to change, 1 to destroy.",
      `factory.json: remove host ${KEY}.`,
      `Tailnet: delete the devices named ${HOSTNAME} that carry the factory's tag.`,
      "Applying the removal plan. Terraform's output is not shown; this can take several minutes.",
      `factory.json no longer declares host ${KEY}: ${PATH}`,
      `Deleting the Tailscale devices named ${HOSTNAME}.`,
      `Removed worker ${KEY} (${HOSTNAME}): its EC2 instance and root volume are gone, and ` +
        "neither Terraform nor factory.json records it.",
      `Deleted Tailscale device nWorker1CNTRL (${HOSTNAME}).`,
      expect.stringMatching(/^Operation record: s3:\/\/fff-abcd1234-state\/.+\.json$/),
    ]);
    const written = JSON.parse(cli.store.files[PATH] as string) as FactoryInstance;
    expect(written.hosts?.map((host): string => host.key)).toEqual(["builder-2"]);
    expect([...cli.terraform.world.hosts]).toEqual(["builder-2"]);
    expect(cli.control.mutations()).toEqual([]);
    expect(all(cli)).not.toContain(ADMIN_SECRET);
    expect(cli.lockStore.locks.size).toBe(0);
  });

  test("on the foreman's host, the review says the foreman goes, and factory.json is written valid without it", async () => {
    const instance: FactoryInstance = { ...withAdmin(), foreman: requestingDispatch(KEY).foreman };
    const cli = setup({ instance });
    expect(await run(REMOVE(), cli.context)).toBe(0);
    expect(cli.err).toEqual([]);
    const review = cli.out.indexOf(`factory.json: remove host ${KEY}.`);
    expect(cli.out.slice(review, review + 3)).toEqual([
      `factory.json: remove host ${KEY}.`,
      `factory.json: remove the foreman with its host ${KEY}; the factory has no foreman until ` +
        "you place one.",
      `Tailnet: delete the devices named ${HOSTNAME} that carry the factory's tag.`,
    ]);
    const parsed = parseFactoryInstance(JSON.parse(cli.store.files[PATH] as string));
    expect(parsed).toMatchObject({ valid: true });
    expect(parsed.valid && Object.keys(parsed.instance)).not.toContain("foreman");
  });

  test("on another host, the review says nothing of the foreman, which stays", async () => {
    const foreman = requestingDispatch("builder-2").foreman;
    const cli = setup({ instance: { ...withAdmin(), foreman } });
    expect(await run(REMOVE(), cli.context)).toBe(0);
    expect(cli.out.join("\n")).not.toContain("foreman");
    const written = JSON.parse(cli.store.files[PATH] as string) as FactoryInstance;
    expect(written.foreman).toEqual(foreman as NonNullable<FactoryInstance["foreman"]>);
  });

  test("a plan with any other change is refused before the question, applying nothing", async () => {
    const cli = setup({ instance: withAdmin(), provisioned: [KEY] });
    expect(await run(REMOVE(), cli.context)).toBe(1);
    expect(cli.err).toEqual([
      `Refusing to terminate the worker: The removal plan changes more than host ${KEY}'s ` +
        "machine: apply factory.json's other changes first",
      '  module.hosts.aws_instance.host["builder-2"] would be created',
      "Next: Apply factory.json's other changes first with `fffactory apply`, or undo them, " +
        `then rerun \`fffactory worker terminate ${KEY}\`.`,
    ]);
    expect(cli.terraform.calls.map(({ call }) => call)).not.toContain("applyPlan");
    expect(cli.store.writes).toEqual([]);
  });

  test("a failed Terraform apply prints where its diagnostics are, never their text", async () => {
    const cli = setup({ instance: withAdmin() });
    const failing = {
      ...cli.context,
      provisioner: {
        ...cli.context.provisioner,
        applyPlan: async () => {
          throw new ProvisioningFailed(
            "`terraform apply` exited with status 1",
            "/home/operator/.cache/fffactory/terraform/diagnostics/apply.log",
          );
        },
      },
    };
    expect(await run(REMOVE(), failing)).toBe(1);
    expect(cli.err).toEqual([
      "Terminating the worker failed: Removing the host failed: `terraform apply` exited with status 1",
      "  Terraform may have destroyed the machine before it stopped. factory.json is unchanged: " +
        `it still declares host ${KEY}.`,
      `Next: Rerun \`fffactory worker terminate ${KEY}\`: it plans the removal again from what ` +
        "exists now, and finishes it.",
      "Terraform's diagnostics: /home/operator/.cache/fffactory/terraform/diagnostics/apply.log",
    ]);
    expect(cli.out.at(-1)).toStartWith("Operation record: s3://");
    expect(cli.store.writes).toEqual([]);
  });

  test("a host whose machine is already gone is removed, saying so", async () => {
    const cli = setup({ instance: withAdmin(), machines: [], provisioned: ["builder-2"] });
    expect(await run(REMOVE(), cli.context)).toBe(0);
    expect(cli.out).toContain(
      `Worker ${KEY} (${HOSTNAME}): no EC2 instance carries its key; its machine is already gone.`,
    );
    expect(cli.out).toContain("Infrastructure: no changes.");
    expect(cli.out).not.toContain(
      "Applying the removal plan. Terraform's output is not shown; this can take several minutes.",
    );
  });

  test("the last host is removed, leaving an empty factory that validates, plans and reports as such", async () => {
    const both = withAdmin();
    const cli = setup({
      instance: { ...both, hosts: (both.hosts ?? []).slice(0, 1) },
      provisioned: [KEY],
    });
    expect(await run(REMOVE(), cli.context)).toBe(0);
    expect(cli.err).toEqual([]);
    expect(cli.out).toContain(`factory.json no longer declares host ${KEY}: ${PATH}`);
    const written = JSON.parse(cli.store.files[PATH] as string) as FactoryInstance;
    expect(written.hosts).toEqual([]);
    expect([...cli.terraform.world.hosts]).toEqual([]);
    expect(cli.admin.calls).toEqual(["open", "devices", "remove nWorker1CNTRL"]);
    expect(cli.lockStore.locks.size).toBe(0);

    const after = (more: Partial<typeof cli.context> = {}) => {
      cli.out.length = 0;
      cli.err.length = 0;
      return {
        ...cli.context,
        machines: fakeMachineInventory({ kind: "machines", machines: [] }).machines,
        tailnet: fakeTailnet(peers()).tailnet,
        ...more,
      };
    };
    expect(await run(["validate"], after())).toBe(0);
    expect(cli.out.at(-1)).toBe("Complete: nothing further is needed.");
    expect(await run(["plan"], after())).toBe(0);
    expect(cli.out).toContain("  Infrastructure   no changes");
    expect(cli.out).toContain(
      "  Workers          none declared. Declare a host in factory.json's hosts, then create it with `fffactory apply`.",
    );
    expect(await run(["status"], after())).toBe(0);
    expect(cli.out.at(-1)).toBe("Ready: no workers are declared.");

    // A replacement of another size is a plain create, never refused as a removed key.
    cli.store.files[PATH] = JSON.stringify({
      ...written,
      hosts: [
        {
          key: "builder-3",
          instance_type: "m7i.2xlarge",
          root_volume_gib: 128,
          lanes: { epic: 1, issue: 1 },
          paseo_password_secret: paseoPasswordArn("builder-3"),
        },
      ],
    });
    // Another plan ID than the first plan's, which is still saved.
    const randomBytes = (count: number) => new Uint8Array(count).fill(1);
    expect(await run(["plan"], after({ randomBytes }))).toBe(0);
    expect(cli.out).toContain('    + module.hosts.aws_instance.host["builder-3"]');
    expect(cli.out).toContain("  Infrastructure   1 to add, 0 to change, 0 to destroy");
    const planned = cli.terraform.calls.filter((entry) => entry.call === "plan").at(-1);
    expect(planned?.request.variables.hosts).toEqual({
      "builder-3": { instance_type: "m7i.2xlarge", root_volume_gib: 128 },
    });
  });

  test("interrupted while Terraform applies: factory.json still declares the host, and the rerun finishes", async () => {
    const cli = setup({ instance: withAdmin() });
    let interrupted = false;
    cli.terraform.world.beforeChange = () => {
      interrupted = true;
    };
    expect(await run(REMOVE(), { ...cli.context, interrupted: () => interrupted })).toBe(1);
    expect(cli.err).toEqual([
      "Terraform was applying the removal and may have destroyed the machine; factory.json " +
        `still declares host ${KEY}, and the rerun finishes the removal.`,
      "Interrupted: the factory stays locked, with a record of this operation. Once fffactory " +
        "has exited, break the lock with `fffactory lock break`, then rerun " +
        `\`fffactory worker terminate ${KEY}\`.`,
    ]);
  });

  test("interrupted once factory.json is written: nothing to rerun, the devices may remain", async () => {
    const cli = setup({ instance: withAdmin() });
    let interrupted = false;
    const write = cli.store.write.bind(cli.store);
    cli.store.write = async (path, contents) => {
      await write(path, contents);
      interrupted = true;
    };
    expect(await run(REMOVE(), { ...cli.context, interrupted: () => interrupted })).toBe(1);
    expect(cli.err).toEqual([
      `factory.json no longer declares host ${KEY}, and Terraform destroyed its machine; its ` +
        "tailnet devices may remain: check them at https://login.tailscale.com/admin/machines.",
      "Interrupted: the factory stays locked, with a record of this operation. Once fffactory " +
        "has exited, break the lock with `fffactory lock break`.",
    ]);
  });
});

const rule = (title: string) => `── ${title} ${"─".repeat(Math.max(2, 49 - title.length))}`;
const inspectionSchemaAccepts = new Ajv2020({ allErrors: true, strict: true }).compile(
  inspectionSchema,
);
const REMOVABLE_SUMMARY =
  `${HOSTNAME} can be terminated: no agent is working or needs input, and no ` +
  "work or checkout would be lost";

describe("fffactory worker inspect (worker-lifecycle §Inspect)", () => {
  test("reports each worker's verdict and agents, exit 0, taking no lock and changing nothing", async () => {
    const cli = setup({ agents: agentsIn("finished") });
    const untouched = JSON.stringify(cli.lockStore);
    expect(await run(["worker", "inspect"], cli.context)).toBe(0);
    expect(cli.err).toEqual([]);
    expect(cli.out).toEqual([
      "fffactory worker inspect · release 0.3.0",
      `Instance  ${PATH} (nearest .fffactory/factory.json)`,
      "",
      rule("Workers"),
      `  ✔ builder-1   removable · ${REMOVABLE_SUMMARY}`,
      "    Agents   1 finished (idle)",
      "      finished   agent-1 (dispatched)",
      "",
      "  ↷ builder-2   not inspected · No EC2 instance carries its key: its machine is already gone.",
      "",
      "✔ 1 removable, 1 not inspected",
    ]);
    expect(JSON.stringify(cli.lockStore)).toBe(untouched);
    expect(cli.control.mutations()).toEqual([]);
    expect(cli.admin.calls).toEqual([]);
  });

  test("with the log archive, each worker's unarchived evidence, unknown when not counted (S1)", async () => {
    const cli = setup({
      agents: agentsIn("finished"),
      instance: { ...declaring(KEY, "builder-2"), log_archive: { enabled: true } },
    });
    expect(await run(["worker", "inspect"], cli.context)).toBe(0);
    expect(cli.out.slice(4, 11)).toEqual([
      `  ✔ builder-1   removable · ${REMOVABLE_SUMMARY}`,
      "    Agents    1 finished (idle)",
      "      finished   agent-1 (dispatched)",
      "    Archive   unarchived evidence unknown",
      "",
      "  ↷ builder-2   not inspected · No EC2 instance carries its key: its machine is already gone.",
      "    Archive   unarchived evidence unknown",
    ]);
  });

  test("a refused worker exits 2, its next action repeating the instance given", async () => {
    const cli = setup({ agents: agentsIn("working", "finished") });
    expect(await run(["worker", "inspect", KEY, "--instance", PATH], cli.context)).toBe(2);
    expect(cli.out.slice(3)).toEqual([
      rule("Workers"),
      `  ! builder-1   refused · 1 agent is working on ${HOSTNAME}: terminating it would end it`,
      "    Agents   1 working, 1 finished (busy)",
      "      working    agent-1 (dispatched)",
      "      finished   agent-2",
      "",
      "! 1 refused",
      "",
      rule("Next"),
      "  builder-1: Wait until no agent there is working or needs input, then rerun " +
        `\`fffactory worker inspect builder-1 --instance ${PATH}\`, or terminate it anyway with ` +
        `\`fffactory worker terminate builder-1 --force --instance ${PATH}\`.`,
    ]);
  });

  test("unpushed work refuses it, listed where terminate would list it", async () => {
    const cli = setup({
      work: workAnswer(HOSTNAME, [
        {
          path: "/workspace/repos/acme/widget",
          state: "inspected",
          unpushed_commits: 0,
          unpushed_branches: [],
          stashes: 1,
          worktrees: [],
        },
      ]),
    });
    expect(await run(["worker", "inspect", KEY], cli.context)).toBe(2);
    expect(cli.out).toContain(
      `  ! builder-1   refused · ${HOSTNAME} holds work not pushed to any remote: terminating it would lose it`,
    );
    expect(cli.out).toContain("    /workspace/repos/acme/widget: 1 stash entry");
  });

  test("a stopped worker is not inspected, as terminate passes it, and keeps exit 0", async () => {
    const cli = setup({ state: "stopped" });
    expect(await run(["worker", "inspect", KEY], cli.context)).toBe(0);
    expect(cli.out).toContain(
      "  ◼ builder-1   not inspected · The machine is stopped: the worker is not inspected, and unpushed work on its disk is not reported.",
    );
    expect(cli.controlPlane.calls).toEqual([]);
    expect(cli.transport.calls).toEqual([]);
  });

  test("--json prints the versioned inspection document, and only it, on standard output", async () => {
    const cli = setup({ agents: agentsIn("working") });
    expect(await run(["worker", "inspect", "--json"], cli.context)).toBe(2);
    expect(cli.out).toHaveLength(1);
    expect(cli.err).toEqual([
      "fffactory worker inspect · release 0.3.0",
      `Instance  ${PATH} (nearest .fffactory/factory.json)`,
    ]);
    const document = JSON.parse(cli.out[0] ?? "");
    expect(inspectionSchemaAccepts(document)).toBe(true);
    expect(document).toEqual({
      schema_version: 1,
      release: "0.3.0",
      factory: {
        factory_id: FACTORY,
        account_id: "123456789012",
        region: "eu-west-2",
        release: RELEASE,
      },
      workers: [
        {
          inspection: {
            key: KEY,
            hostname: HOSTNAME,
            verdict: "refused",
            not_inspected: null,
            summary: `1 agent is working on ${HOSTNAME}: terminating it would end it`,
            details: [],
            activity: {
              state: "busy",
              reason: null,
              agents: [{ id: "agent-1", state: "working", dispatched: true }],
            },
            unarchived: {
              state: "unknown",
              files: null,
              bytes: null,
              complete: null,
              last_success_at: null,
            },
          },
          next_action:
            "Wait until no agent there is working or needs input, then rerun " +
            "`fffactory worker inspect builder-1`, or terminate it anyway with " +
            "`fffactory worker terminate builder-1 --force`.",
        },
        {
          inspection: {
            key: "builder-2",
            hostname: `${FACTORY}-builder-2`,
            verdict: "not_inspected",
            not_inspected: "absent",
            summary: "No EC2 instance carries its key: its machine is already gone.",
            details: [],
            activity: { state: "unknown", reason: null, agents: null },
            unarchived: {
              state: "unknown",
              files: null,
              bytes: null,
              complete: null,
              last_success_at: null,
            },
          },
          next_action: null,
        },
      ],
    });
  });

  test("--json reports each worker's unarchived evidence, byte for byte (fixtures/worker-inspection.json)", async () => {
    const cli = setup({
      agents: agentsIn("finished"),
      work: workAnswer(HOSTNAME, [], true, {
        state: "collected",
        complete: false,
        unarchived_files: 3,
        unarchived_bytes: 70_000,
        last_success_at: "2026-10-30T10:15:00.000Z",
      }),
    });
    // A backlog never refuses a removal (S2): builder-1 stays removable, exit 0.
    expect(await run(["worker", "inspect", "--json"], cli.context)).toBe(0);
    expect(`${cli.out[0]}\n`).toBe(
      await Bun.file(`${import.meta.dir}/fixtures/worker-inspection.json`).text(),
    );
    const document = JSON.parse(cli.out[0] ?? "");
    expect(inspectionSchemaAccepts(document)).toBe(true);
    const [counted, absent] = document.workers;
    const accepts = (unarchived: unknown) =>
      inspectionSchemaAccepts({
        ...document,
        workers: [{ ...counted, inspection: { ...counted.inspection, unarchived } }],
      });
    // Counts exactly when counted; nothing but the state otherwise.
    expect(accepts({ ...counted.inspection.unarchived, files: null })).toBe(false);
    expect(accepts({ ...absent.inspection.unarchived, files: 0 })).toBe(false);
    expect(accepts({ ...absent.inspection.unarchived, state: "not_collected" })).toBe(true);
    expect(accepts({ ...absent.inspection.unarchived, state: "archived" })).toBe(false);
  });

  test("every verdict and reason validates against the schema; a mismatch does not", async () => {
    const cli = setup({ agents: { kind: "outdated" }, state: "running" });
    expect(await run(["worker", "inspect", "--json"], cli.context)).toBe(2);
    const document = JSON.parse(cli.out[0] ?? "");
    const [refused, absent] = document.workers;
    expect(refused.inspection.activity).toEqual({
      state: "unknown",
      reason: "its release predates fffactory's agent states",
      agents: null,
    });
    // Replaced, keeping its host, never removed from factory.json for good (D4).
    expect(refused.next_action).toContain(`\`fffactory worker terminate ${KEY} --keep --force\``);
    expect(inspectionSchemaAccepts(document)).toBe(true);
    const accepts = (worker: unknown) =>
      inspectionSchemaAccepts({ ...document, workers: [worker] });
    // A next action exactly when refused.
    expect(
      accepts({ ...refused, inspection: { ...refused.inspection, verdict: "removable" } }),
    ).toBe(false);
    expect(accepts({ ...refused, next_action: null })).toBe(false);
    expect(accepts({ ...absent, next_action: "Rerun it." })).toBe(false);
    // Why a worker was not inspected, exactly when it was not.
    expect(accepts({ ...absent, inspection: { ...absent.inspection, not_inspected: null } })).toBe(
      false,
    );
    // The document alone, its next action inside it, is not a worker: the action is inspect's.
    expect(accepts({ next_action: refused.next_action, ...refused.inspection })).toBe(false);
  });

  test("its agents are reported as status reports them: one schema definition", () => {
    expect(inspectionSchema.$defs.activity).toEqual(statusSchema.$defs.activity);
    expect(inspectionSchema.$defs.agent).toEqual(statusSchema.$defs.agent);
  });

  test("needs no particular release, not even the one factory.json pins", async () => {
    const cli = setup({ instance: { ...declaring(KEY), release: "0.2.0" as Release } });
    expect(await run(["worker", "inspect", KEY], cli.context)).toBe(0);
    expect(cli.err).toEqual([]);
    expect(cli.out).toContain(`  ✔ builder-1   removable · ${REMOVABLE_SUMMARY}`);
  });

  test("interrupted, it prints no report", async () => {
    const cli = setup();
    const context = { ...cli.context, interrupted: () => true };
    expect(await run(["worker", "inspect"], context)).toBe(1);
    expect(cli.out.slice(2)).toEqual([]);
    expect(cli.err).toEqual([]);
  });
});

describe("fffactory worker inspect's refusals (worker-lifecycle §Inspect)", () => {
  test("a KEY factory.json does not declare, before anything reaches AWS", async () => {
    const cli = setup();
    expect(await run(["worker", "inspect", "builder-9"], cli.context)).toBe(1);
    expect(cli.err).toEqual([
      "",
      "✖ Refusing to inspect the worker: factory.json declares no host builder-9",
      "  Declared hosts: builder-1, builder-2",
      "",
      rule("Next"),
      "  Name a host factory.json declares (hosts[].key)",
    ]);
    expect(cli.identity.requests).toEqual([]);
  });

  test("an argument that is not a host key is never echoed", async () => {
    const cli = setup();
    const pasted = "tskey-auth-kExample1CNTRL-secretvalue";
    expect(await run(["worker", "inspect", pasted], cli.context)).toBe(1);
    expect(cli.err).toContain(
      "✖ Refusing to inspect the worker: The KEY argument is not a host key",
    );
    expect(all(cli)).not.toContain(pasted);
  });

  test("another account, an incomplete factory.json, and bad arguments exit 1", async () => {
    const other = setup({
      identity: fakeCallerIdentity({
        kind: "caller",
        caller: { account: "210987654321", arn: "arn:aws:iam::210987654321:user/other" },
      }),
    });
    expect(await run(["worker", "inspect"], other.context)).toBe(1);
    expect(other.err[0]).toStartWith("Refusing to inspect the workers: ");
    const { aws: _aws, ...incomplete } = declaring(KEY);
    const unready = setup({ instance: incomplete as FactoryInstance });
    expect(await run(["worker", "inspect"], unready.context)).toBe(1);
    expect(unready.err).toContain("✖ Refusing to inspect the workers: factory.json is not ready:");
    expect(unready.err).toContain("  aws.account_id: is required to inspect a worker");
    const cli = setup();
    expect(await run(["worker", "inspect", KEY, "builder-2"], cli.context)).toBe(1);
    expect(cli.err.at(-1)).toBe("fffactory worker inspect: expected at most one host KEY");
    expect(await run(["worker", "inspect", "--profile", ""], cli.context)).toBe(1);
    expect(cli.err.at(-1)).toBe("fffactory worker inspect: --profile needs a profile name");
    expect(await run(["worker", "inspect", "--force"], cli.context)).toBe(1);
    expect(cli.identity.requests).toEqual([]);
  });

  test("is in the usage", async () => {
    const cli = setup();
    expect(await run(["worker", "--help"], cli.context)).toBe(0);
    expect(cli.out).toContain(
      "       fffactory worker inspect [KEY] [--json] [--instance PATH] [--profile NAME]",
    );
  });

  test("the usage scopes the release pin, the lock and their exit codes to the others", async () => {
    const cli = setup();
    expect(await run(["worker", "--help"], cli.context)).toBe(0);
    const usage = cli.out.join("\n");
    expect(usage).toContain("Stop, start and terminate are refused, changing nothing,");
    expect(usage).toContain("Interrupting one leaves the factory locked");
    expect(usage).toContain("Stop, start and terminate exit 0 once the worker is stopped,");
  });
});
