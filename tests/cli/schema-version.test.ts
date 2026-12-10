import { describe, expect, test } from "bun:test";
import { run } from "../../src/cli/run";
import { harness } from "../support/cli-harness";
import { fakeCallerIdentity } from "../support/doctor-fakes";
import { fakePrompt } from "../support/fake-secrets";
import { declaring, withoutLanes } from "../support/factory-world";
import { MemoryInstanceStore } from "../support/memory-instance-store";

const PATH = "/work/repo/.fffactory/factory.json";
/** At a terminal, so `apply` and `upgrade` read factory.json; nothing is ever asked. */
const prompt = fakePrompt({ interactive: true, answers: [] }).prompt;
const ADVICE =
  "factory.json has schema version 1; this release reads schema version 2: `fffactory upgrade` migrates it";

/** A complete schema-1 factory.json: builder-1 dispatching through `hosts[].dispatch`. */
function schemaOne(): string {
  const instance = declaring("builder-1");
  const v1 = {
    ...instance,
    schema_version: 1,
    hosts: (instance.hosts ?? []).map((host) => ({
      ...withoutLanes(host),
      dispatch: { enabled: false, cron: "*/15 * * * *" },
    })),
  };
  return `${JSON.stringify(v1, null, 2)}\n`;
}

/**
 * Every command but `upgrade` refuses a schema-1 factory.json with the upgrade advice, before
 * anything reaches AWS, and leaves it as it is (instance-configuration §Schema version 1).
 */
describe("a schema-1 factory.json (instance-configuration §Schema version 1)", () => {
  test.each([
    [["validate"]],
    [["init"]],
    [["doctor"]],
    [["plan"]],
    [["apply"]],
    [["status"]],
    [["secret", "set", "tailscale-auth-key"]],
    [["worker", "stop", "builder-1"]],
    [["worker", "start", "builder-1"]],
    [["worker", "terminate", "builder-1"]],
    [["worker", "inspect"]],
    [["teardown"]],
    [["lock", "break"]],
  ])("is refused by %p with the upgrade advice", async (args) => {
    const text = schemaOne();
    const store = new MemoryInstanceStore({ [PATH]: text });
    const identity = fakeCallerIdentity();
    const { context, out, err } = harness(store, {}, { identity: identity.identity, prompt });
    expect(await run(args, context)).not.toBe(0);
    expect([...out, ...err].some((line) => line.includes(ADVICE))).toBe(true);
    if (args[0] !== "doctor") expect(identity.requests).toEqual([]);
    expect(store.files[PATH]).toBe(text);
    expect(store.writes).toEqual([]);
  });

  test("`upgrade` alone reads it, by schema version 1's rule, to migrate it (plan-apply §Upgrade)", async () => {
    // An ambiguous one, refused by the migration itself, before anything reaches AWS.
    const instance = declaring("builder-1", "builder-2");
    const enabled = { enabled: true, cron: "*/15 * * * *" };
    const text = `${JSON.stringify(
      {
        ...instance,
        schema_version: 1,
        hosts: (instance.hosts ?? []).map((host) => ({ ...withoutLanes(host), dispatch: enabled })),
      },
      null,
      2,
    )}\n`;
    const store = new MemoryInstanceStore({ [PATH]: text });
    const identity = fakeCallerIdentity();
    const { context, err } = harness(store, {}, { identity: identity.identity, prompt });
    expect(await run(["upgrade"], context)).toBe(1);
    expect(err.join("\n")).not.toContain(ADVICE);
    expect(err).toEqual([
      expect.stringContaining("several hosts declare dispatch (builder-1, builder-2)"),
    ]);
    expect(identity.requests).toEqual([]);
    expect(store.files[PATH]).toBe(text);
  });
});
