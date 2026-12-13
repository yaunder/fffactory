import { describe, expect, test } from "bun:test";
import { applyFactory, type FactoryApplyRequest } from "../../src/application/apply-factory";
import type { Approval } from "../../src/application/approval";
import type { HostCommandOutcome } from "../../src/application/host-transport";
import { breakFactoryLock } from "../../src/application/factory-lock";
import { type UpgradeRequest, upgradeFactory } from "../../src/application/upgrade";
import type { FactoryInstance, HostKey, Release } from "../../src/domain/instance";
import { activateCommand, UPLOAD_COMMAND } from "../../src/domain/host-protocol";
import { SYNC_COMMAND } from "../../src/domain/repository-placement";
import type { DispatchSettingsV1 } from "../../src/domain/instance-migration";
import type { OperationRecord } from "../../src/domain/operation";
import type { PlanReview } from "../../src/domain/plan";
import type { ReleaseCompatibility } from "../../src/domain/release-compatibility";
import {
  ARCHIVE,
  BUCKET,
  currentWorker,
  declaring,
  FACTORY,
  factory,
  NOW,
  planRequest,
  withoutLanes,
  workerFleet,
} from "../support/factory-world";
import { FAKE_WORKER_RELEASE } from "../support/doctor-fakes";
import { agentsIn, fakeControlPlane, fakeWorkflowQueue } from "../support/fake-control-plane";
import { type Answer, appliedRecord, installableWorker } from "../support/fake-workers";
import { MemoryInstanceStore } from "../support/memory-instance-store";
import { paseoControlPlane } from "../../src/infrastructure/paseo-control-plane";
import { type MemoryLockStore, READY_ARCHIVE } from "../support/memory-lock-store";
import type { MemoryPlanStore } from "../support/memory-plan-store";

const PATH = "/work/.fffactory/factory.json";
const BACKUP = "/work/.fffactory/factory.json.schema-1.bak";
const RUNNING = "0.3.0" as Release;
const COMPATIBLE: ReleaseCompatibility = {
  schema_version: 2,
  base_generation: 1,
  base_generation_since: "0.0.0" as Release,
};

/** factory.json pinning `release`, as its text is written. */
function pinnedTo(release: string | undefined): FactoryInstance {
  return { ...declaring("builder-1"), release };
}
const textOf = (instance: FactoryInstance) => `${JSON.stringify(instance, null, 2)}\n`;

/** What happened, in order: lock writes, Terraform calls, factory.json writes. */
type Event = string;

/** A factory pinned to `pin`, its factory.json in a store, an approval and an event log. */
function upgrading(
  options: {
    pin?: string;
    answers?: boolean[];
    hosts?: string[];
    bucket?: boolean;
    workers?: ReturnType<typeof workerFleet>;
  } = {},
) {
  const world = factory({
    hosts: options.hosts ?? ["builder-1"],
    ...(options.bucket === undefined ? {} : { bucket: options.bucket }),
    ...(options.workers === undefined ? {} : { workers: options.workers }),
  });
  const instance = pinnedTo("pin" in options ? options.pin : "0.2.0");
  const text = textOf(instance);
  const store = new MemoryInstanceStore({ [PATH]: text });
  const events: Event[] = [];
  const shown: PlanReview[] = [];
  const answers = [...(options.answers ?? [true])];
  let beforeAnswer: (() => void) | undefined;
  const approval: Approval = {
    approve: async (review) => {
      shown.push(review);
      beforeAnswer?.();
      return answers.shift() ?? false;
    },
  };
  const signal = { interrupted: false };
  const write = store.write.bind(store);
  store.write = async (path, contents) => {
    events.push(`write factory.json (locked: ${world.lockStore.locks.size > 0})`);
    await write(path, contents);
  };
  const create = store.create.bind(store);
  store.create = async (path, contents) => {
    const created = await create(path, contents);
    const name = path === BACKUP ? "the schema-1 backup" : path;
    events.push(`create ${name}: ${created} (locked: ${world.lockStore.locks.size > 0})`);
    return created;
  };
  const applyPlan = world.terraform.provisioner.applyPlan;
  world.terraform.provisioner.applyPlan = async (request) => {
    events.push("terraform apply");
    return applyPlan(request);
  };
  const pinned: string[] = [];
  const deps = {
    ...world.deps,
    approval,
    interrupted: () => signal.interrupted,
    store,
    pinned: () => {
      pinned.push("pinned");
    },
  };
  let ticks = 0;
  const { now: _, ...base } = planRequest({ instance, instancePath: PATH });
  const request: UpgradeRequest = {
    ...base,
    release: RUNNING,
    text,
    compatibility: COMPATIBLE,
    host: "operator-laptop",
    clock: () => new Date(NOW.getTime() + 1000 * ticks++),
  };
  return {
    ...world,
    store,
    events,
    shown,
    signal,
    deps,
    request,
    pinned,
    setBeforeAnswer: (run: () => void) => {
      beforeAnswer = run;
    },
  };
}

/**
 * What a command sent to a worker is: the upload, the activator given the running release's
 * digest, its activity read, `host inspect`, or the command itself.
 */
function commandName(command: readonly string[]): string {
  const text = command.join(" ");
  if (command[0] === "dd") return "upload";
  if (text === activateCommand(FAKE_WORKER_RELEASE.sha256).join(" ")) return "activate";
  if (text.endsWith("control-plane activity")) return "activity";
  if (text === SYNC_COMMAND.join(" ")) return "repositories";
  return text.includes("host inspect") ? "inspect" : text;
}

const pinOf = (store: MemoryInstanceStore) => JSON.parse(store.files[PATH] ?? "{}").release;

function stages(record: OperationRecord | undefined) {
  return record?.stages.map(({ name, status }) => `${name}:${status}`).join(" ");
}

describe("fffactory upgrade (plan-apply §Upgrade)", () => {
  test("an empty factory moves its pin with nothing to install", async () => {
    const { deps, request, store, shown, terraform, lockStore } = upgrading({ hosts: [] });
    // Its shared infrastructure exists, as `worker terminate` leaves it after the last host.
    terraform.world.network = true;
    const instance: FactoryInstance = { ...pinnedTo("0.2.0"), hosts: [] };
    const text = textOf(instance);
    store.files[PATH] = text;
    const result = await upgradeFactory(deps, { ...request, text });
    expect(result).toMatchObject({
      kind: "upgrade",
      pinned: true,
      apply: { kind: "applied", infrastructure: "unchanged", workers: [] },
    });
    expect(shown).toMatchObject([
      {
        kind: "factory",
        changes: [],
        workers: [],
        repositories: [],
        controlPlane: [],
        dispatch: [],
        pinMove: { from: "0.2.0", to: "0.3.0" },
      },
    ]);
    expect(JSON.parse(store.files[PATH] ?? "")).toEqual({ ...instance, release: "0.3.0" });
    expect(lockStore.locks.size).toBe(0);
  });

  test("shows the pin move with the plan made for the running release, writes the pin once approved under the lock, then applies", async () => {
    const { deps, request, store, events, shown, lockStore, pinned } = upgrading();
    const result = await upgradeFactory(deps, request);
    expect(result).toMatchObject({ kind: "upgrade", pinned: true, apply: { kind: "applied" } });
    // The pin move, and every stage of the plan made for the running release.
    const builder = { key: "builder-1" as HostKey, hostname: "fff-abcd1234-builder-1" };
    expect(shown).toEqual([
      {
        kind: "factory",
        target: {
          instancePath: PATH,
          name: "Test factory",
          factoryId: FACTORY,
          accountId: "123456789012",
          region: "eu-west-2",
          release: RUNNING,
        },
        changes: [],
        workers: [builder],
        repositories: [{ ...builder, placed: [] }],
        controlPlane: [
          {
            ...builder,
            observation: "no-release",
            changes: ["paseo-package", "service-definition", "listen-address", "password"],
          },
        ],
        dispatch: [{ ...builder, requested: false, launch: null, lanes: null, registers: 0 }],
        stopped: [],
        pinMove: { from: "0.2.0" as Release, to: RUNNING },
      },
    ]);
    expect(pinOf(store)).toBe("0.3.0");
    // The rest of factory.json is unchanged: only the pin moved.
    expect(JSON.parse(store.files[PATH] ?? "")).toEqual(pinnedTo("0.3.0"));
    expect(events).toEqual(["write factory.json (locked: true)"]);
    expect(pinned).toEqual(["pinned"]);
    expect(lockStore.locks.size).toBe(0);
    const records = lockStore.operationWrites;
    expect(records[0]?.operation).toBe("upgrade");
    expect(records[0]?.release).toBe(RUNNING);
    expect(records.map(stages)).toEqual([
      "pin:pending infrastructure:planning",
      "pin:pending infrastructure:awaiting_approval",
      "pin:written infrastructure:awaiting_approval",
      "pin:written infrastructure:unchanged",
      "pin:written infrastructure:unchanged workers:installing",
      "pin:written infrastructure:unchanged workers:installing",
      "pin:written infrastructure:unchanged workers:installed",
      "pin:written infrastructure:unchanged workers:installed repositories:synchronizing",
      "pin:written infrastructure:unchanged workers:installed repositories:synchronizing",
      "pin:written infrastructure:unchanged workers:installed repositories:synchronized",
      "pin:written infrastructure:unchanged workers:installed repositories:synchronized",
    ]);
    expect(records.at(-1)?.status).toBe("succeeded");
  });

  test("with infrastructure changes, the pin is written before Terraform applies them", async () => {
    const { deps, request, events } = upgrading({ hosts: [] });
    const result = await upgradeFactory(deps, request);
    expect(result).toMatchObject({ kind: "upgrade", pinned: true, apply: { kind: "applied" } });
    expect(events).toEqual(["write factory.json (locked: true)", "terraform apply"]);
  });

  test("a missing log archive is created through the same infrastructure stage, after the pin", async () => {
    const { deps, request, store, events, shown, lockStore, terraform } = upgrading();
    const instance: FactoryInstance = { ...pinnedTo("0.2.0"), log_archive: { enabled: true } };
    const text = textOf(instance);
    store.files[PATH] = text;
    const result = await upgradeFactory(deps, { ...request, text });
    expect(result).toMatchObject({
      kind: "upgrade",
      pinned: true,
      apply: { kind: "applied", infrastructure: "applied" },
    });
    expect(shown).toMatchObject([{ kind: "factory", archive: { bucket: ARCHIVE, creates: true } }]);
    expect(events).toEqual(["write factory.json (locked: true)", "terraform apply"]);
    expect(terraform.calls.filter(({ call }) => call === "applyPlan")).toMatchObject([
      { request: { configuration: { root: "archive" } } },
    ]);
    expect(lockStore.buckets.has(ARCHIVE)).toBe(true);
    expect(stages(lockStore.operationWrites.at(-1))).toContain("infrastructure:applied");
  });

  test("a log archive that appears during approval refuses the plan before the pin moves", async () => {
    const { deps, request, store, events, lockStore, pinned, setBeforeAnswer } = upgrading();
    const instance: FactoryInstance = { ...pinnedTo("0.2.0"), log_archive: { enabled: true } };
    const text = textOf(instance);
    store.files[PATH] = text;
    setBeforeAnswer(() => {
      lockStore.buckets.add(ARCHIVE);
    });
    const result = await upgradeFactory(deps, { ...request, text });
    expect(result).toMatchObject({
      kind: "upgrade",
      pinned: false,
      apply: { kind: "stale", reasons: [{ kind: "archive_created" }] },
    });
    expect(store.files[PATH]).toBe(text);
    expect(store.writes).toEqual([]);
    expect(pinned).toEqual([]);
    expect(events).toEqual([]);
    expect(lockStore.locks.size).toBe(0);
    expect(stages(lockStore.operationWrites.at(-1))).toBe("pin:refused infrastructure:refused");
    expect(lockStore.operationWrites.at(-1)?.status).toBe("refused");
  });

  test.each([
    [
      "a log archive found present that disappears during approval is stale",
      (lockStore: MemoryLockStore) => lockStore.buckets.delete(ARCHIVE),
      { kind: "stale", reasons: [{ kind: "archive_missing" }] },
    ],
    [
      "a log archive found ready that loses a setting during approval is unready",
      (lockStore: MemoryLockStore) =>
        lockStore.archives.set(ARCHIVE, { ...READY_ARCHIVE, tlsOnly: false }),
      { kind: "unready_archive", bucket: { missing: ["tls_only_policy"] } },
    ],
  ])("%s: refused before the pin moves, applying nothing", async (_, change, apply) => {
    const { deps, request, store, events, lockStore, pinned, setBeforeAnswer } = upgrading({
      hosts: [],
    });
    lockStore.buckets.add(ARCHIVE);
    const instance: FactoryInstance = { ...pinnedTo("0.2.0"), log_archive: { enabled: true } };
    const text = textOf(instance);
    store.files[PATH] = text;
    setBeforeAnswer(() => {
      change(lockStore);
    });
    const result = await upgradeFactory(deps, { ...request, text });
    expect(result).toMatchObject({ kind: "upgrade", pinned: false, apply });
    expect(store.files[PATH]).toBe(text);
    expect(store.writes).toEqual([]);
    expect(pinned).toEqual([]);
    expect(events).toEqual([]);
    expect(lockStore.locks.size).toBe(0);
    expect(stages(lockStore.operationWrites.at(-1))).toBe("pin:refused infrastructure:refused");
  });

  test("interrupted while the log archive is rechecked: the pin is not moved", async () => {
    const { deps, request, store, events, lockStore, pinned, signal, setBeforeAnswer } =
      upgrading();
    const instance: FactoryInstance = { ...pinnedTo("0.2.0"), log_archive: { enabled: true } };
    const text = textOf(instance);
    store.files[PATH] = text;
    setBeforeAnswer(() => {
      const bucketExists = lockStore.bucketExists.bind(lockStore);
      lockStore.bucketExists = async (bucket) => {
        signal.interrupted = true;
        return bucketExists(bucket);
      };
    });
    const result = await upgradeFactory(deps, { ...request, text });
    expect(result).toMatchObject({
      kind: "upgrade",
      pinned: false,
      apply: { kind: "interrupted", locked: true },
    });
    expect(store.files[PATH]).toBe(text);
    expect(pinned).toEqual([]);
    expect(events).toEqual([]);
  });

  test("declined: the pin is not moved and nothing is applied", async () => {
    const { deps, request, store, events, lockStore } = upgrading({ answers: [false] });
    const result = await upgradeFactory(deps, request);
    expect(result).toMatchObject({
      kind: "upgrade",
      pinned: false,
      apply: { kind: "declined", stage: "infrastructure" },
    });
    expect(pinOf(store)).toBe("0.2.0");
    expect(events).toEqual([]);
    expect(lockStore.locks.size).toBe(0);
    // The record ends with the pin stage ended too, not left pending.
    expect(stages(lockStore.operationWrites.at(-1))).toBe("pin:declined infrastructure:declined");
    expect(lockStore.operationWrites.at(-1)?.status).toBe("declined");
  });

  test("a factory without its state bucket yet is refused: nothing is bootstrapped, asked, locked or written", async () => {
    const { deps, request, store, events, lockStore, terraform, shown, pinned } = upgrading({
      bucket: false,
    });
    const planStore = deps.planStore as MemoryPlanStore;
    const result = await upgradeFactory(deps, request);
    expect(result).toMatchObject({
      kind: "upgrade",
      pinned: false,
      apply: { kind: "no_state_bucket" },
    });
    expect(shown).toEqual([]);
    expect(terraform.calls).toEqual([]);
    expect(lockStore.buckets.size).toBe(0);
    expect(lockStore.locks.size).toBe(0);
    expect(lockStore.operationWrites).toEqual([]);
    expect(planStore.directories.size).toBe(0);
    expect(store.writes).toEqual([]);
    expect(events).toEqual([]);
    expect(pinned).toEqual([]);
    expect(pinOf(store)).toBe("0.2.0");
  });

  test("a planning refusal ends the pin stage refused, moving nothing", async () => {
    const { deps, request, store, events, lockStore, terraform } = upgrading();
    terraform.world.replace.add("builder-1");
    const result = await upgradeFactory(deps, request);
    expect(result).toMatchObject({ kind: "upgrade", pinned: false, apply: { kind: "d11" } });
    expect(stages(lockStore.operationWrites.at(-1))).toBe("pin:refused infrastructure:refused");
    expect(lockStore.operationWrites.at(-1)?.status).toBe("refused");
    expect(pinOf(store)).toBe("0.2.0");
    expect(events).toEqual([]);
  });

  test("a planning failure ends the pin stage failed, moving nothing", async () => {
    const { deps, request, store, events, lockStore, terraform } = upgrading();
    terraform.world.failNext = "plan";
    const result = await upgradeFactory(deps, request);
    expect(result).toMatchObject({
      kind: "upgrade",
      pinned: false,
      apply: { kind: "failed", step: "planning" },
    });
    expect(stages(lockStore.operationWrites.at(-1))).toBe("pin:failed infrastructure:failed");
    expect(pinOf(store)).toBe("0.2.0");
    expect(events).toEqual([]);
  });

  test("factory.json changed after the plan was made: the pin is not moved and nothing is applied", async () => {
    const { deps, request, store, events, lockStore, setBeforeAnswer } = upgrading({
      hosts: [],
    });
    const edited = `${store.files[PATH]} `;
    setBeforeAnswer(() => {
      store.files[PATH] = edited;
    });
    const result = await upgradeFactory(deps, request);
    expect(result).toMatchObject({
      kind: "upgrade",
      pinned: false,
      apply: { kind: "configuration_changed" },
    });
    expect(store.files[PATH]).toBe(edited);
    expect(events).toEqual([]);
    expect(lockStore.locks.size).toBe(0);
    expect(stages(lockStore.operationWrites.at(-1))).toBe(
      "pin:refused infrastructure:awaiting_approval",
    );
    expect(lockStore.operationWrites.at(-1)?.status).toBe("refused");
  });

  test("a failed apply leaves factory.json pinned to the new release, and a plain apply by it converges", async () => {
    const { deps, request, store, terraform, lockStore } = upgrading({
      hosts: [],
      answers: [true, true],
    });
    terraform.world.failNext = "applyPlan";
    const result = await upgradeFactory(deps, request);
    expect(result).toMatchObject({
      kind: "upgrade",
      pinned: true,
      apply: { kind: "failed", step: "applying" },
    });
    expect(pinOf(store)).toBe("0.3.0");
    expect(lockStore.locks.size).toBe(0);
    // The pin now matches the running release, so `fffactory apply` by it is allowed.
    const { text: _, compatibility: __, ...base } = request;
    const rerun: FactoryApplyRequest = { ...base, instance: pinnedTo("0.3.0") };
    expect(await applyFactory(deps, rerun)).toMatchObject({ kind: "applied" });
    expect([...terraform.world.hosts]).toEqual(["builder-1"]);
  });

  test("a failure writing the pin applies nothing and leaves the pin", async () => {
    const { deps, request, store, events, lockStore } = upgrading({ hosts: [] });
    store.write = async () => {
      throw new Error("EACCES: permission denied");
    };
    const result = await upgradeFactory(deps, request);
    expect(result).toMatchObject({
      kind: "upgrade",
      pinned: false,
      apply: { kind: "failed", step: "pinning", reason: "EACCES: permission denied" },
    });
    expect(pinOf(store)).toBe("0.2.0");
    expect(events).toEqual([]);
    expect(stages(lockStore.operationWrites.at(-1))).toBe(
      "pin:failed infrastructure:awaiting_approval",
    );
  });

  test("a failure after the pin was written, before anything is applied, reports the pin as moved", async () => {
    const { deps, request, store, events, lockStore } = upgrading({ hosts: [] });
    const write = lockStore.writeOperation.bind(lockStore);
    let failed = false;
    lockStore.writeOperation = async (bucket, record) => {
      const written = record.stages.some(
        ({ name, status }) => name === "pin" && status === "written",
      );
      if (written && !failed) {
        failed = true;
        throw new Error("S3 answered SlowDown");
      }
      return write(bucket, record);
    };
    const result = await upgradeFactory(deps, request);
    expect(result).toMatchObject({
      kind: "upgrade",
      pinned: true,
      apply: { kind: "failed", step: "pinned", reason: "S3 answered SlowDown" },
    });
    expect(pinOf(store)).toBe("0.3.0");
    expect(events).toEqual(["write factory.json (locked: true)"]);
    // The pin moved: the failure is the infrastructure stage's, never the pin's.
    expect(stages(lockStore.operationWrites.at(-1))).toBe("pin:written infrastructure:failed");
    expect(lockStore.operationWrites.at(-1)?.status).toBe("failed");
  });

  test("interrupted after the pin is written: the lock and record stay, the pin is moved", async () => {
    const { deps, request, store, lockStore, signal, events } = upgrading({ hosts: [] });
    deps.pinned = () => {
      signal.interrupted = true;
    };
    const result = await upgradeFactory(deps, request);
    expect(result).toMatchObject({
      kind: "upgrade",
      pinned: true,
      apply: { kind: "interrupted", locked: true },
    });
    expect(pinOf(store)).toBe("0.3.0");
    expect(events).toEqual(["write factory.json (locked: true)"]);
    expect(lockStore.locks.size).toBe(1);
    // The lock an interrupted upgrade left names the upgrade, and breaks as any other.
    const held = lockStore.locks.get(BUCKET);
    expect(held?.record?.operation).toBe("upgrade");
  });

  describe("refusals before anything reaches AWS", () => {
    test.each([
      [
        "the running release's own pin: nothing to upgrade",
        "0.3.0",
        COMPATIBLE,
        { kind: "current" },
      ],
      ["a later pin: downgrade is not supported", "0.3.1", COMPATIBLE, { kind: "downgrade" }],
      ["no pin", undefined, COMPATIBLE, { kind: "unpinned" }],
      [
        "a release needing a newer base generation (D11)",
        "0.2.0",
        { ...COMPATIBLE, base_generation: 2, base_generation_since: "0.2.5" as Release },
        { kind: "d11", refusal: { capability: "base migration" } },
      ],
      [
        "a release changing the schema version (D11)",
        "0.2.0",
        { ...COMPATIBLE, schema_version: 3 },
        { kind: "d11", refusal: { capability: "schema migration" } },
      ],
    ] as const)("%s", async (_, pin, compatibility, expected) => {
      const { deps, request, store, lockStore, terraform, shown } = upgrading({ pin });
      const result = await upgradeFactory(deps, { ...request, compatibility });
      expect(result).toMatchObject(expected);
      expect(store.writes).toEqual([]);
      expect(lockStore.calls).toEqual([]);
      expect(terraform.calls).toEqual([]);
      expect(shown).toEqual([]);
    });
  });

  test.each([
    ["not JSON", "{", [{ path: "(root)", message: "is not valid JSON" }]],
    [
      "an invalid schema-2 document",
      textOf({ ...pinnedTo("0.2.0"), name: "" }),
      [{ path: "name", message: "must not be empty" }],
    ],
  ])("%s is refused by its issues before anything reaches AWS", async (_, text, issues) => {
    const { deps, request, store, lockStore, shown } = upgrading();
    store.files[PATH] = text;
    expect(await upgradeFactory(deps, { ...request, text })).toEqual({ kind: "invalid", issues });
    expect(store.writes).toEqual([]);
    expect(lockStore.calls).toEqual([]);
    expect(shown).toEqual([]);
  });

  test("a lock an interrupted upgrade left is broken like any other, then the upgrade finishes with apply", async () => {
    const { deps, request, lockStore, signal } = upgrading({ hosts: [], answers: [true, true] });
    deps.pinned = () => {
      signal.interrupted = true;
    };
    await upgradeFactory(deps, request);
    signal.interrupted = false;
    const held = lockStore.locks.get(BUCKET);
    if (held === undefined) throw new Error("expected the lock");
    const broken = await breakFactoryLock(lockStore, {
      bucket: {
        factoryId: FACTORY,
        bucket: BUCKET,
        accountId: "123456789012",
        region: "eu-west-2",
        credentials: { source: "chain" },
      },
      held,
      confirmation: held.record?.lock_id ?? "",
      breaker: { principal: "arn:aws:iam::123456789012:user/op", host: "operator-laptop" },
      now: NOW,
      release: RUNNING,
    });
    expect(broken.kind).toBe("broken");
    const { text: _, compatibility: __, ...base } = request;
    const rerun = await applyFactory(deps, { ...base, instance: pinnedTo("0.3.0") });
    expect(rerun).toMatchObject({ kind: "applied", infrastructure: "applied" });
  });

  describe("from schema version 1 (plan-apply §Upgrade)", () => {
    const DISPATCH: DispatchSettingsV1 = {
      enabled: true,
      cron: "*/15 * * * *",
      timezone: "UTC",
      provider: "claude",
      model: "configured-model",
      mode: "default",
      cwd: "/home/factory",
    };
    const DISABLED: DispatchSettingsV1 = { enabled: false };

    /** `instance` as schema version 1 wrote it: no foreman, `dispatch` on the hosts given. */
    function schemaOne(
      instance: FactoryInstance,
      dispatch: Readonly<Record<string, DispatchSettingsV1>> = {},
    ): string {
      const { foreman: _, ...rest } = instance;
      const hosts = (rest.hosts ?? []).map((host) => {
        const settings = dispatch[host.key];
        const v1 = withoutLanes(host);
        return settings === undefined ? v1 : { ...v1, dispatch: settings };
      });
      return textOf({ ...rest, schema_version: 1, hosts } as never);
    }

    /** A schema-1 factory.json pinning 0.2.0, declaring `hosts`, in an upgrading world. */
    function fromSchemaOne(
      hosts: string[],
      dispatch: Readonly<Record<string, DispatchSettingsV1>>,
      options: {
        answers?: boolean[];
        instance?: FactoryInstance;
        workers?: ReturnType<typeof workerFleet>;
      } = {},
    ) {
      const world = upgrading({ hosts, ...options });
      const instance = options.instance ?? { ...declaring(...hosts), release: "0.2.0" };
      const text = schemaOne(instance, dispatch);
      world.store.files[PATH] = text;
      return { ...world, instance, text, request: { ...world.request, text } };
    }

    /** A schema-1 factory.json whose one host, builder-1, dispatches. */
    function dispatching(options: { answers?: boolean[] } = {}) {
      return fromSchemaOne(["builder-1"], { "builder-1": DISPATCH }, options);
    }

    test("one dispatch-enabled host becomes the foreman: the review shows the migration beside the pin move, and once approved the schema-1 text is kept, then the schema-2 document written, under the lock", async () => {
      const { deps, request, store, events, shown, lockStore, instance, text } = fromSchemaOne(
        ["builder-1", "builder-2"],
        { "builder-1": DISPATCH, "builder-2": DISABLED },
      );
      const result = await upgradeFactory(deps, request);
      expect(result).toMatchObject({ kind: "upgrade", pinned: true });
      // One review, one approval: the pin move and the migration together.
      expect(shown).toHaveLength(1);
      expect(shown[0]).toMatchObject({
        kind: "factory",
        pinMove: { from: "0.2.0", to: RUNNING },
        migration: {
          foreman: "builder-1",
          // Its cron's interval, in its place; its timezone and directory dropped.
          dispatch: { interval: "15min", dropped: ["timezone", "cwd"] },
          dropped: ["builder-2"],
          lanes: ["builder-1", "builder-2"],
          deduplicated: [],
        },
        // The plan is made from the migrated document: dispatch on the foreman's host alone.
        dispatch: [
          { key: "builder-1", requested: true },
          { key: "builder-2", requested: false },
        ],
      });
      expect(events.slice(0, 2)).toEqual([
        "create the schema-1 backup: created (locked: true)",
        "write factory.json (locked: true)",
      ]);
      expect(store.files[BACKUP]).toBe(text);
      // Every host written with one slot per lane, where schema 2's host has them: complete.
      expect(store.files[PATH]).toBe(
        textOf({
          ...instance,
          release: "0.3.0",
          // Its interval, from its cron, in the cron's place: `*/15 * * * *` is `15min`, and
          // neither its timezone nor its directory, which schema version 2 does not have.
          foreman: {
            host: "builder-1" as HostKey,
            dispatch: {
              enabled: true,
              interval: "15min",
              provider: "claude",
              model: "configured-model",
              mode: "default",
            },
          },
        }),
      );
      const written = JSON.parse(store.files[PATH] ?? "") as { hosts: { lanes: unknown }[] };
      expect(written.hosts.map((host) => host.lanes)).toEqual([
        { epic: 1, issue: 1 },
        { epic: 1, issue: 1 },
      ]);
      expect(stages(lockStore.operationWrites.at(-1))).toStartWith("pin:written");
    });

    /**
     * builder-1 on the release factory.json pins, which speaks host protocol version 1: every
     * command but the upload and the activator answered as that release does, in version 1 (its
     * activity as `activity` gives, idle unless given), until the activator, given the running
     * release's digest, runs that release's `host apply`; from then on the worker is the running
     * release's, speaking version 2. Its repositories command, before then, synchronizes as
     * 0.0.9's `sync-repositories.sh` does and answers a version-1 repository document. Every
     * command is logged in `log` by what it is, beside the calls the control plane and dispatch
     * ports get. `version` is the host protocol version the pinned release speaks.
     */
    function versionOneWorker(
      log: string[],
      activity: HostCommandOutcome = versionOneActivity({ kind: "idle" }, []),
      version = 1,
    ) {
      const hostname = `${FACTORY}-builder-1`;
      const upgraded = installableWorker(appliedRecord(hostname, RUNNING), {
        inspection: currentWorker("builder-1"),
      });
      const pinned = {
        ...currentWorker("builder-1"),
        protocol_version: version,
        release: { state: "active", version: "0.2.0", sha256: "c".repeat(64) },
      };
      // The pinned release's answers: its activity, its sync's repository document, and its
      // inspection for every other command.
      const answers: Readonly<Record<string, HostCommandOutcome>> = {
        activity,
        repositories: {
          kind: "completed",
          exitCode: 0,
          stdout: JSON.stringify({
            protocol_version: version,
            state: "synchronized",
            unmanaged: [],
          }),
        },
      };
      const inspected: HostCommandOutcome = {
        kind: "completed",
        exitCode: 0,
        stdout: JSON.stringify(pinned),
      };
      const running = upgraded as Exclude<Answer, HostCommandOutcome>;
      let activated = false;
      const answer: Answer = (command, stdin) => {
        const name = commandName(command);
        log.push(name);
        activated ||= name === "activate";
        if (activated || name === "upload") return running(command, stdin);
        return answers[name] ?? inspected;
      };
      return { hostname, answer, upgraded };
    }

    /** An activity answer as a release speaking host protocol version 1 (0.0.9) writes it. */
    function versionOneActivity(activity: unknown, agents: unknown): HostCommandOutcome {
      return {
        kind: "completed",
        exitCode: 0,
        stdout: JSON.stringify({ protocol_version: 1, activity, agents }, null, 2),
      };
    }

    /**
     * The upgrade from a schema-1 factory.json whose one host, builder-1, is `worker`, the ports
     * the later stages drive logged in `log` beside the worker's commands. The version-1 agents
     * are read by the Paseo adapter itself over the worker's transport; the rest of the control
     * plane is the fake's.
     */
    async function upgradingVersionOne(log: string[], worker: ReturnType<typeof versionOneWorker>) {
      const fleet = workerFleet(["builder-1"], { [worker.hostname]: worker.answer });
      const { deps, request, shown } = fromSchemaOne(
        ["builder-1"],
        { "builder-1": DISPATCH },
        { workers: fleet },
      );
      const { controlPlane } = fakeControlPlane("healthy", agentsIn());
      const { queue } = fakeWorkflowQueue();
      const logged = <T extends object>(port: T, name: string): T =>
        Object.fromEntries(
          Object.entries(port).map(([method, value]) => [
            method,
            typeof value === "function"
              ? (...args: unknown[]) => {
                  log.push(`${name} ${method}`);
                  return value(...args);
                }
              : value,
          ]),
        ) as T;
      const { versionOneAgents } = paseoControlPlane(fleet.transport.transport);
      const result = await upgradeFactory(
        {
          ...deps,
          controlPlane: logged({ ...controlPlane, versionOneAgents }, "control plane"),
          workflowQueue: logged(queue, "dispatch"),
        },
        request,
      );
      return { result, shown, fleet };
    }

    /** Every document sent to the worker on standard input, as text. */
    const sentText = (fleet: ReturnType<typeof workerFleet>) =>
      fleet.transport.calls
        .filter(({ stdin }) => stdin !== undefined)
        .map(({ stdin }) => new TextDecoder().decode(stdin));

    test("a worker on the pinned release, speaking host protocol version 1, is planned for every change, its agents read idle by its own release, and installed by the running release before any other command (host protocol §Versioning)", async () => {
      const log: string[] = [];
      const worker = versionOneWorker(log);
      const { result, shown, fleet } = await upgradingVersionOne(log, worker);
      expect(result).toMatchObject({ kind: "upgrade", pinned: true });
      // The plan reads its version-1 inspection as unsupported, and plans every change.
      expect(shown[0]).toMatchObject({
        kind: "factory",
        controlPlane: [
          {
            key: "builder-1",
            observation: "unavailable:unsupported_protocol",
            changes: ["paseo-package", "service-definition", "listen-address", "password"],
          },
        ],
      });
      // Before the activator, only the plan's and apply's read-only inspections, the
      // pre-activation activity read, which its own release answers in version 1, and the upload:
      // no control-plane or dispatch command, no version-2 document.
      expect(log.slice(0, 6)).toEqual([
        "inspect",
        "inspect",
        "control plane versionOneAgents",
        "activity",
        "upload",
        "activate",
      ]);
      // After it, the new release answers every stage: the agents it reads before any restart.
      const after = log.slice(6);
      expect(after.indexOf("control plane agents")).toBeGreaterThanOrEqual(0);
      expect(after.indexOf("control plane agents")).toBeLessThan(
        after.indexOf("control plane restart"),
      );
      expect(after).not.toContain("control plane versionOneAgents");
      expect(after).toContain("dispatch reconcileDispatch");
      // The activity read sends nothing; the activator runs the uploaded bundle by the running
      // release's digest, its host projection the first version-2 document the worker is sent;
      // and the running release's `host apply` answers.
      const activityCall = fleet.transport.calls.find(
        ({ command }) => commandName(command) === "activity",
      );
      expect(activityCall?.stdin).toBeUndefined();
      const sent = fleet.transport.calls.filter(({ stdin }) => stdin !== undefined);
      expect(sent[0]?.command).toEqual([...UPLOAD_COMMAND]);
      expect(sent[0]?.stdin).toEqual(FAKE_WORKER_RELEASE.tarball);
      expect(sent[1]?.command).toEqual([...activateCommand(FAKE_WORKER_RELEASE.sha256)]);
      expect(JSON.parse(new TextDecoder().decode(sent[1]?.stdin)).protocol_version).toBe(2);
      expect(worker.upgraded.projections).toHaveLength(1);
      if (result.kind !== "upgrade" || result.apply.kind !== "applied")
        throw new Error("expected the upgrade to apply");
      expect(result.apply.workers).toMatchObject([{ key: "builder-1", kind: "installed" }]);
    });

    test.each([
      [
        "busy agents defer the install",
        versionOneActivity({ kind: "active", count: 1 }, [
          { id: "agent-1", state: "working", dispatched: true },
          { id: "agent-2", state: "finished", dispatched: false },
        ]),
        "Maintenance (paseo-package, service-definition, listen-address, password) was deferred while 1 agent is working on fff-abcd1234-builder-1; it stays on its complete current release",
      ],
      [
        "an unreadable activity answer fails safe, deferring it like busy",
        { kind: "completed", exitCode: 0, stdout: "not json" } as HostCommandOutcome,
        "Maintenance (paseo-package, service-definition, listen-address, password) was deferred while agents may be busy on fff-abcd1234-builder-1 (Paseo activity returned invalid data); it stays on its complete current release",
      ],
      [
        "an activity read that fails defers it like busy",
        { kind: "completed", exitCode: 1, stdout: "" } as HostCommandOutcome,
        "Maintenance (paseo-package, service-definition, listen-address, password) was deferred while agents may be busy on fff-abcd1234-builder-1 (Paseo activity could not be read); it stays on its complete current release",
      ],
      [
        "an answer without agents, from a release before agent states, defers it, its worker to be replaced",
        versionOneActivity({ kind: "idle" }, undefined),
        "Maintenance (paseo-package, service-definition, listen-address, password) was deferred while agents may be busy on fff-abcd1234-builder-1 (its release predates fffactory's agent states); it stays on its complete current release",
      ],
    ])(
      "a version-1 worker: %s, its release left as it is and sent no version-2 document (control-plane §Pre-activation deferral)",
      async (_, activity, summary) => {
        const log: string[] = [];
        const worker = versionOneWorker(log, activity);
        const { result, fleet } = await upgradingVersionOne(log, worker);
        expect(result).toMatchObject({ kind: "upgrade", pinned: true });
        expect(log.slice(0, 4)).toEqual([
          "inspect",
          "inspect",
          "control plane versionOneAgents",
          "activity",
        ]);
        // No upload, activation, Paseo install or restart, no repository synchronization, whose
        // version-1 answer this release could not read, and nothing on standard input at all.
        expect(log).not.toContain("upload");
        expect(log).not.toContain("activate");
        expect(log).not.toContain("control plane install");
        expect(log).not.toContain("control plane restart");
        expect(log).not.toContain("repositories");
        expect(log).not.toContain("dispatch reconcileDispatch");
        expect(sentText(fleet)).toEqual([]);
        expect(worker.upgraded.projections).toHaveLength(0);
        if (result.kind !== "upgrade" || result.apply.kind !== "applied")
          throw new Error("expected the upgrade to apply");
        expect(result.apply.workers).toMatchObject([{ key: "builder-1", kind: "skipped" }]);
        // Skipped for what its release speaks, with the deferral's own next action, said once.
        const [skippedWorker] = result.apply.workers;
        if (skippedWorker?.kind !== "skipped") throw new Error("expected the worker skipped");
        expect(result.apply.repositories).toEqual([
          {
            key: skippedWorker.key,
            hostname: skippedWorker.hostname,
            kind: "skipped",
            summary: `Its release speaks host protocol version 1, not this release's 2: its repositories are synchronized once apply installs ${RUNNING}`,
            nextAction: skippedWorker.nextAction,
          },
        ]);
        expect(result.apply.controlPlane).toMatchObject([
          { key: "builder-1", kind: "deferred", summary },
        ]);
        expect(result.apply.dispatch).toMatchObject([
          { key: "builder-1", kind: "skipped", reason: "deferred" },
        ]);
      },
    );

    test("a worker answering a newer host protocol version is not asked for its agents, and defers like unknown activity (control-plane §Pre-activation deferral)", async () => {
      const log: string[] = [];
      const worker = versionOneWorker(log, versionOneActivity({ kind: "idle" }, []), 3);
      const { result, fleet } = await upgradingVersionOne(log, worker);
      expect(result).toMatchObject({ kind: "upgrade", pinned: true });
      // Only the plan's and apply's inspections: no activity read in any version, nothing sent.
      expect(log).toEqual(["inspect", "inspect"]);
      expect(sentText(fleet)).toEqual([]);
      if (result.kind !== "upgrade" || result.apply.kind !== "applied")
        throw new Error("expected the upgrade to apply");
      expect(result.apply.workers).toMatchObject([{ key: "builder-1", kind: "skipped" }]);
      expect(result.apply.controlPlane).toMatchObject([
        {
          key: "builder-1",
          kind: "deferred",
          summary:
            "Maintenance (paseo-package, service-definition, listen-address, password) was deferred while agents may be busy on fff-abcd1234-builder-1 (its release speaks a newer host protocol version); it stays on its complete current release",
        },
      ]);
      expect(result.apply.repositories).toMatchObject([
        {
          key: "builder-1",
          kind: "skipped",
          summary: `Its release speaks host protocol version 3, not this release's 2: its repositories are synchronized once apply installs ${RUNNING}`,
        },
      ]);
      expect(result.apply.dispatch).toMatchObject([
        { key: "builder-1", kind: "skipped", reason: "deferred" },
      ]);
    });

    test("a repository a host placed twice is placed once, and the review says so", async () => {
      const base = declaring("builder-1");
      const instance: FactoryInstance = {
        ...base,
        release: "0.2.0",
        repositories: [
          {
            key: "product",
            remote: "https://github.com/yaunder/product",
            path: "product",
            branch: "main",
          },
        ],
        hosts: (base.hosts ?? []).map((host) => ({
          ...host,
          repositories: ["product", "product"],
        })),
      };
      const { deps, request, store, shown } = fromSchemaOne(["builder-1"], {}, { instance });
      expect(await upgradeFactory(deps, request)).toMatchObject({ kind: "upgrade", pinned: true });
      expect(shown[0]).toMatchObject({
        migration: {
          dropped: [],
          lanes: ["builder-1"],
          deduplicated: [{ host: "builder-1", repositories: ["product"] }],
        },
        repositories: [{ key: "builder-1", placed: ["product"] }],
      });
      expect(shown[0]?.kind === "factory" && "foreman" in (shown[0].migration ?? {})).toBe(false);
      const written = JSON.parse(store.files[PATH] ?? "");
      expect(written.hosts[0].repositories).toEqual(["product"]);
      expect(written.hosts[0].lanes).toEqual({ epic: 1, issue: 1 });
      expect(written.schema_version).toBe(2);
      expect("foreman" in written).toBe(false);
    });

    test.each([
      ["several hosts enabled", { "builder-1": DISPATCH, "builder-2": DISPATCH }],
      ["several declared, none enabled", { "builder-1": DISABLED, "builder-2": DISABLED }],
    ])(
      "ambiguous dispatch (%s) is refused before anything reaches AWS, naming the hosts",
      async (_, dispatch) => {
        const { deps, request, store, lockStore, terraform, shown, text } = fromSchemaOne(
          ["builder-1", "builder-2"],
          dispatch,
        );
        expect(await upgradeFactory(deps, request)).toEqual({
          kind: "ambiguous_dispatch",
          hosts: ["builder-1", "builder-2"] as HostKey[],
        });
        expect(store.writes).toEqual([]);
        expect(store.files[PATH]).toBe(text);
        expect(lockStore.calls).toEqual([]);
        expect(terraform.calls).toEqual([]);
        expect(shown).toEqual([]);
      },
    );

    test("a foreman's cron with no interval is refused before anything reaches AWS, naming the host and the cron", async () => {
      const { deps, request, store, lockStore, terraform, shown, text } = fromSchemaOne(
        ["builder-1"],
        { "builder-1": { ...DISPATCH, cron: "0 9 * * 1-5" } },
      );
      expect(await upgradeFactory(deps, request)).toEqual({
        kind: "unmappable_cron",
        host: "builder-1" as HostKey,
        cron: "0 9 * * 1-5",
      });
      expect(store.writes).toEqual([]);
      expect(store.files[PATH]).toBe(text);
      expect(lockStore.calls).toEqual([]);
      expect(terraform.calls).toEqual([]);
      expect(shown).toEqual([]);
    });

    test("an invalid schema-1 document is refused by its schema-1 field paths, before anything reaches AWS", async () => {
      const { deps, request, store, lockStore, shown } = fromSchemaOne(["builder-1"], {
        "builder-1": { ...DISPATCH, cwd: "relative" },
      });
      expect(await upgradeFactory(deps, request)).toEqual({
        kind: "invalid",
        issues: [{ path: "hosts[0].dispatch.cwd", message: "must be an absolute path" }],
      });
      expect(store.writes).toEqual([]);
      expect(lockStore.calls).toEqual([]);
      expect(shown).toEqual([]);
    });

    test("an existing backup with other text refuses the upgrade before the plan: nothing is locked, planned, asked or written", async () => {
      const { deps, request, store, lockStore, terraform, shown, text } = fromSchemaOne(
        ["builder-1"],
        { "builder-1": DISPATCH },
      );
      store.files[BACKUP] = "an earlier schema-1 text\n";
      expect(await upgradeFactory(deps, request)).toEqual({
        kind: "backup_differs",
        backup: BACKUP,
      });
      expect(store.files[BACKUP]).toBe("an earlier schema-1 text\n");
      expect(store.files[PATH]).toBe(text);
      expect(store.writes).toEqual([]);
      expect(lockStore.calls).toEqual([]);
      expect(terraform.calls).toEqual([]);
      expect(shown).toEqual([]);
    });

    // What `others` models at the backup's path: a dangling link holds no text, a directory
    // cannot be read, and a link to a file holding factory.json's text reads as that text.
    const NOT_REGULAR: ReadonlyArray<[string, (store: MemoryInstanceStore, text: string) => void]> =
      [
        ["a dangling symbolic link", (store) => store.others.add(BACKUP)],
        ["a directory", (store) => store.others.add(BACKUP)],
        [
          "a symbolic link to a file holding factory.json's text",
          (store, text) => {
            store.others.add(BACKUP);
            store.files[BACKUP] = text;
          },
        ],
      ];

    test.each(NOT_REGULAR)(
      "%s at the backup's path refuses the upgrade before the plan, as other text: nothing is locked, planned, asked or written",
      async (_, occupy) => {
        const { deps, request, store, lockStore, terraform, shown, text } = fromSchemaOne(
          ["builder-1"],
          { "builder-1": DISPATCH },
        );
        occupy(store, text);
        expect(await upgradeFactory(deps, request)).toEqual({
          kind: "backup_differs",
          backup: BACKUP,
        });
        expect(store.files[PATH]).toBe(text);
        expect(store.writes).toEqual([]);
        expect(lockStore.calls).toEqual([]);
        expect(terraform.calls).toEqual([]);
        expect(shown).toEqual([]);
      },
    );

    test.each(NOT_REGULAR)(
      "%s that appears at the backup's path while the plan is shown fails moving the pin as other text, never a filesystem error",
      async (_, occupy) => {
        const { deps, request, store, events, text, setBeforeAnswer } = dispatching();
        setBeforeAnswer(() => occupy(store, text));
        const result = await upgradeFactory(deps, request);
        expect(result).toMatchObject({
          kind: "upgrade",
          pinned: false,
          apply: { kind: "failed", step: "pinning" },
        });
        if (result.kind !== "upgrade" || result.apply.kind !== "failed") return;
        expect(result.apply.reason).toBe(
          `${BACKUP} holds other text than factory.json's, and the schema-1 backup is never replaced`,
        );
        expect(store.files[PATH]).toBe(text);
        expect(events).toEqual(["create the schema-1 backup: exists (locked: true)"]);
      },
    );

    test("an existing backup with the same text is kept as it is", async () => {
      const { deps, request, store, events, text } = dispatching();
      store.files[BACKUP] = text;
      expect(await upgradeFactory(deps, request)).toMatchObject({ kind: "upgrade", pinned: true });
      expect(store.files[BACKUP]).toBe(text);
      expect(events.slice(0, 2)).toEqual([
        "create the schema-1 backup: exists (locked: true)",
        "write factory.json (locked: true)",
      ]);
      expect(JSON.parse(store.files[PATH] ?? "").schema_version).toBe(2);
    });

    test("factory.json changed after the plan was made: neither the backup nor the schema-2 document is written", async () => {
      const { deps, request, store, events, setBeforeAnswer } = dispatching();
      const edited = `${store.files[PATH]} `;
      setBeforeAnswer(() => {
        store.files[PATH] = edited;
      });
      expect(await upgradeFactory(deps, request)).toMatchObject({
        kind: "upgrade",
        pinned: false,
        apply: { kind: "configuration_changed" },
      });
      expect(store.files[PATH]).toBe(edited);
      expect(BACKUP in store.files).toBe(false);
      expect(events).toEqual([]);
    });

    test("a backup with other text that appears while the plan is shown fails moving the pin: nothing is written or applied", async () => {
      const { deps, request, store, events, lockStore, text, setBeforeAnswer } = dispatching();
      setBeforeAnswer(() => {
        store.files[BACKUP] = "another text\n";
      });
      const result = await upgradeFactory(deps, request);
      expect(result).toMatchObject({
        kind: "upgrade",
        pinned: false,
        apply: { kind: "failed", step: "pinning" },
      });
      if (result.kind !== "upgrade" || result.apply.kind !== "failed") return;
      expect(result.apply.reason).toBe(
        `${BACKUP} holds other text than factory.json's, and the schema-1 backup is never replaced`,
      );
      expect(store.files[BACKUP]).toBe("another text\n");
      expect(store.files[PATH]).toBe(text);
      expect(events).toEqual(["create the schema-1 backup: exists (locked: true)"]);
      expect(stages(lockStore.operationWrites.at(-1))).toBe(
        "pin:failed infrastructure:awaiting_approval",
      );
    });

    test("stopped once the backup was kept, before factory.json was written: a rerun keeps it and finishes", async () => {
      const { deps, request, store, text, events } = dispatching({ answers: [true, true] });
      const write = store.write;
      store.write = async () => {
        throw new Error("EACCES: permission denied");
      };
      expect(await upgradeFactory(deps, request)).toMatchObject({
        kind: "upgrade",
        pinned: false,
        apply: { kind: "failed", step: "pinning" },
      });
      expect(store.files[BACKUP]).toBe(text);
      expect(store.files[PATH]).toBe(text);
      store.write = write;
      events.length = 0;
      expect(await upgradeFactory(deps, request)).toMatchObject({ kind: "upgrade", pinned: true });
      expect(store.files[BACKUP]).toBe(text);
      expect(events.slice(0, 2)).toEqual([
        "create the schema-1 backup: exists (locked: true)",
        "write factory.json (locked: true)",
      ]);
      expect(JSON.parse(store.files[PATH] ?? "")).toMatchObject({
        schema_version: 2,
        release: "0.3.0",
        foreman: { host: "builder-1" },
      });
    });

    test("a factory.json of schema version 2 keeps no backup", async () => {
      const { deps, request, store, events } = upgrading();
      expect(await upgradeFactory(deps, request)).toMatchObject({ kind: "upgrade", pinned: true });
      expect(BACKUP in store.files).toBe(false);
      expect(events).toEqual(["write factory.json (locked: true)"]);
    });
  });
});
