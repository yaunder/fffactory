import { describe, expect, test } from "bun:test";
import { observeControlPlane, planControlPlane } from "../../src/application/plan-control-plane";
import type { ConfigurationState } from "../../src/domain/host-protocol";
import {
  controlPlaneProjection,
  hostProjection,
  hostProjectionJson,
  type HostProjection,
  projectHost,
} from "../../src/domain/host-projection";
import {
  type FactoryId,
  type FactoryInstance,
  type HostKey,
  parseFactoryInstance,
  type Release,
  type SecretReference,
} from "../../src/domain/instance";
import { sha256Text } from "../../src/infrastructure/release-tarball";
import { hostName } from "../../src/domain/resource-naming";
import {
  answers,
  fakeTailnet,
  fakeTransport,
  inspection,
  peer,
  TAG,
} from "../support/fake-workers";

const EXAMPLE = JSON.parse(await Bun.file("examples/factory.json").text());
const parsed = parseFactoryInstance(EXAMPLE);
if (!parsed.valid) throw new Error("example factory must be valid");
const INSTANCE = parsed.instance;
const HOST = INSTANCE.hosts?.[0];
if (HOST === undefined) throw new Error("example factory must declare a host");
const TARGET = {
  instancePath: "/work/factory.json",
  factoryId: "example" as FactoryId,
  accountId: "123456789012",
  region: "us-east-1",
  release: "0.1.0" as Release,
};
const HOSTNAME = hostName(TARGET.factoryId, HOST.key);
const ASSETS_SHA256 = "a".repeat(64);
const CONFIGURATION_SHA256 = "b".repeat(64);

function dependencies(
  answer: ReturnType<typeof answers>,
  sha256: (text: string) => string = () => CONFIGURATION_SHA256,
) {
  const transport = fakeTransport({ [HOSTNAME]: answer });
  return {
    deps: {
      peers: fakeTailnet({ kind: "peers", peers: [peer(HOSTNAME)] }).tailnet,
      transport: transport.transport,
      sha256,
    },
    transport,
  };
}

function credentialArn(name: string): SecretReference {
  return `arn:aws:secretsmanager:us-east-1:123456789012:secret:example/${name}-AbCdEf` as SecretReference;
}

/** The example factory with `credentials` as given. */
function withCredentials(credentials: FactoryInstance["credentials"]): FactoryInstance {
  return { ...INSTANCE, credentials };
}

/** What a worker keeping `projection` as host.json reports, by the release it runs. */
function keeping(projection: HostProjection, reportsControlPlane: boolean): ConfigurationState {
  const sha256 = sha256Text(hostProjectionJson(projection));
  if (!reportsControlPlane) return { state: "present", sha256 };
  const part = hostProjection(
    projection.factory_id,
    projection.host_key,
    projection.release,
    projection.paseo_password_secret,
  );
  return { state: "present", sha256, control_plane_sha256: sha256Text(hostProjectionJson(part)) };
}

async function planKeeping(configuration: ConfigurationState, instance: FactoryInstance) {
  const worker = inspection(
    HOSTNAME,
    {
      release: { state: "active", version: TARGET.release, sha256: ASSETS_SHA256 },
      configuration,
    },
    TARGET.release,
  );
  const { deps } = dependencies(answers(worker), sha256Text);
  return planControlPlane(deps, TARGET, TAG, instance, ASSETS_SHA256);
}

describe("control-plane planning", () => {
  test("plans no live change when the active release and projected configuration match", async () => {
    const current = inspection(
      HOSTNAME,
      {
        release: { state: "active", version: TARGET.release, sha256: ASSETS_SHA256 },
        configuration: { state: "present", sha256: CONFIGURATION_SHA256 },
      },
      TARGET.release,
    );
    const { deps } = dependencies(answers(current));

    expect(await planControlPlane(deps, TARGET, TAG, INSTANCE, ASSETS_SHA256)).toEqual([
      {
        key: HOST.key,
        hostname: HOSTNAME,
        observation: JSON.stringify({
          release: current.release,
          configuration: current.configuration,
        }),
        changes: [],
      },
    ]);
  });

  test("plans every configuration input when the worker holds another projection", async () => {
    const stale = inspection(
      HOSTNAME,
      {
        release: { state: "active", version: TARGET.release, sha256: ASSETS_SHA256 },
        configuration: { state: "present", sha256: "c".repeat(64) },
      },
      TARGET.release,
    );
    const { deps } = dependencies(answers(stale));

    const [plan] = await planControlPlane(deps, TARGET, TAG, INSTANCE, ASSETS_SHA256);
    expect(plan?.changes).toEqual(["listen-address", "password"]);
    expect(
      hostProjectionJson(
        hostProjection(TARGET.factoryId, HOST.key, TARGET.release, HOST.paseo_password_secret),
      ),
    ).toContain(HOSTNAME);
  });

  test("fails closed and plans a complete repair when inspection is unreadable", async () => {
    const { deps } = dependencies({ kind: "completed", exitCode: 1, stdout: "" });

    expect(await planControlPlane(deps, TARGET, TAG, INSTANCE, ASSETS_SHA256)).toEqual([
      {
        key: HOST.key,
        hostname: HOSTNAME,
        observation: "unavailable:failed",
        changes: ["paseo-package", "service-definition", "listen-address", "password"],
      },
    ]);
  });

  test.each([1, 3])(
    "a worker answering in host protocol version %d plans every change, the version it answered in kept for apply's pre-activation deferral (§Pre-activation deferral)",
    async (version) => {
      const current = inspection(
        HOSTNAME,
        {
          release: { state: "active", version: TARGET.release, sha256: ASSETS_SHA256 },
          configuration: { state: "present", sha256: CONFIGURATION_SHA256 },
        },
        TARGET.release,
      );
      const { deps } = dependencies({
        kind: "completed",
        exitCode: 0,
        stdout: JSON.stringify({ ...current, protocol_version: version }),
      });
      const observed = await observeControlPlane(deps, TARGET, TAG, INSTANCE, ASSETS_SHA256);
      expect(observed.planned).toEqual([
        {
          key: HOST.key,
          hostname: HOSTNAME,
          observation: "unavailable:unsupported_protocol",
          changes: ["paseo-package", "service-definition", "listen-address", "password"],
        },
      ]);
      expect([...observed.otherProtocol]).toEqual([[HOST.key, version]]);
    },
  );

  test("a credential reference added to factory.json plans no Paseo change on a worker from before credentials (D3)", async () => {
    // A release from before credential references held no log archive either.
    const before = controlPlaneProjection(
      projectHost(INSTANCE, TARGET.factoryId, TARGET.release, HOST),
    );
    const instance = withCredentials({ github_token_secret: credentialArn("github-token") });
    const [plan] = await planKeeping(keeping(before, false), instance);
    expect(plan?.changes).toEqual([]);
  });

  test("a credential reference changed or removed plans no Paseo change (D3)", async () => {
    const kept = projectHost(
      withCredentials({ github_token_secret: credentialArn("github-token") }),
      TARGET.factoryId,
      TARGET.release,
      HOST,
    );
    expect(kept.credentials).toBeDefined();
    for (const instance of [
      withCredentials({ github_token_secret: credentialArn("github-token-2") }),
      withCredentials({ openai_api_key_secret: credentialArn("openai-api-key") }),
      INSTANCE,
    ]) {
      const [plan] = await planKeeping(keeping(kept, true), instance);
      expect(plan?.changes).toEqual([]);
    }
  });

  test("turning the log archive on or off plans no Paseo change", async () => {
    // The example factory enables the archive.
    const archived = projectHost(INSTANCE, TARGET.factoryId, TARGET.release, HOST);
    expect(archived.log_archive).toBeDefined();
    const disabled: FactoryInstance = { ...INSTANCE, log_archive: { enabled: false } };
    // A worker from before the archive held neither it nor the foreman's targets.
    const { foreman: _, ...unplaced } = disabled;
    const plain = projectHost(unplaced, TARGET.factoryId, TARGET.release, HOST);
    expect((await planKeeping(keeping(archived, true), disabled))[0]?.changes).toEqual([]);
    expect((await planKeeping(keeping(plain, false), INSTANCE))[0]?.changes).toEqual([]);
  });

  test("a host added to or removed from factory.json plans no Paseo change on the foreman's host", async () => {
    // The example factory places its foreman on its one host.
    const added: FactoryInstance = {
      ...INSTANCE,
      hosts: [...(INSTANCE.hosts ?? []), { ...HOST, key: "builder-2" as HostKey }],
    };
    const before = projectHost(INSTANCE, TARGET.factoryId, TARGET.release, HOST);
    const after = projectHost(added, TARGET.factoryId, TARGET.release, HOST);
    expect(before.foreman?.targets).toHaveLength(1);
    expect(after.foreman?.targets).toHaveLength(2);
    expect((await planKeeping(keeping(before, true), added))[0]?.changes).toEqual([]);
    expect((await planKeeping(keeping(after, true), INSTANCE))[0]?.changes).toEqual([]);
  });

  test("a placement change plans no Paseo change on the foreman's host", async () => {
    // The example factory places its one repository on its one host, the foreman's.
    const unplaced: FactoryInstance = {
      ...INSTANCE,
      hosts: (INSTANCE.hosts ?? []).map((host) => ({ ...host, repositories: [] })),
    };
    const before = projectHost(INSTANCE, TARGET.factoryId, TARGET.release, HOST);
    const after = projectHost(unplaced, TARGET.factoryId, TARGET.release, {
      ...HOST,
      repositories: [],
    });
    expect(before.foreman?.repositories).toHaveLength(1);
    expect(after.foreman?.repositories).toEqual([]);
    expect(after.foreman?.targets[0]?.repositories).toEqual([]);
    expect((await planKeeping(keeping(before, true), unplaced))[0]?.changes).toEqual([]);
    expect((await planKeeping(keeping(after, true), INSTANCE))[0]?.changes).toEqual([]);
  });

  test("a change to the foreman's dispatch settings plans no Paseo change on its host", async () => {
    // The example factory's foreman has dispatch disabled.
    const foreman = INSTANCE.foreman;
    if (foreman === undefined) throw new Error("expected the example's foreman");
    const enabled: FactoryInstance = {
      ...INSTANCE,
      foreman: { ...foreman, dispatch: { ...foreman.dispatch, enabled: true } },
    };
    const before = projectHost(INSTANCE, TARGET.factoryId, TARGET.release, HOST);
    const after = projectHost(enabled, TARGET.factoryId, TARGET.release, HOST);
    expect(before.foreman?.dispatch.enabled).toBe(false);
    expect(after.foreman?.dispatch.enabled).toBe(true);
    expect((await planKeeping(keeping(before, true), enabled))[0]?.changes).toEqual([]);
    expect((await planKeeping(keeping(after, true), INSTANCE))[0]?.changes).toEqual([]);
  });

  test("still plans the Paseo settings when the control plane's own part changed", async () => {
    const kept = projectHost(
      withCredentials({ github_token_secret: credentialArn("github-token") }),
      TARGET.factoryId,
      TARGET.release,
      { key: HOST.key },
    );
    const [plan] = await planKeeping(keeping(kept, true), INSTANCE);
    expect(plan?.changes).toEqual(["listen-address", "password"]);
  });
});
