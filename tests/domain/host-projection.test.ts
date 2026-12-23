import { describe, expect, test } from "bun:test";
import {
  controlPlaneProjection,
  foremanTargetsOf,
  type HostProjection,
  hostProjection,
  hostProjectionJson,
  hostProjectionSha256,
  MAX_PROJECTION_BYTES,
  parseHostProjection,
  projectHost,
  projectHosts,
} from "../../src/domain/host-projection";
import type {
  FactoryId,
  FactoryInstance,
  HostKey,
  PublicForeman,
  Release,
  SecretReference,
} from "../../src/domain/instance";
import { sha256Text } from "../../src/infrastructure/release-tarball";

const PROJECTION = hostProjection(
  "fff-abcd1234" as FactoryId,
  "builder-1" as HostKey,
  "0.3.0" as Release,
);
const TEXT = hostProjectionJson(PROJECTION);

function arn(name: string): SecretReference {
  return `arn:aws:secretsmanager:eu-west-2:123456789012:secret:fff-abcd1234/${name}-AbCdEf` as SecretReference;
}

const CERTIFICATE =
  "arn:aws:acm:eu-west-2:123456789012:certificate/0e5f1c2a-3b4d-4e6f-8a9b-1c2d3e4f5a6b";

/** factory.json's `foreman.public`, every field set. */
const PUBLIC: PublicForeman = {
  domain_name: "foreman.clientco.com",
  certificate_arn: CERTIFICATE,
  allowed_cidrs: ["203.0.113.0/24", "198.51.100.0/24"],
  identity: {
    kind: "google_workspace",
    hosted_domain: "clientco.com",
    client_id: "1234-abc.apps.googleusercontent.com",
    client_secret_secret: arn("foreman-google-client"),
  },
};

describe("the host's non-secret projection (host protocol §apply)", () => {
  test("names the factory, the host and its namespaced hostname, and the release", () => {
    expect(TEXT).toBe(
      `${JSON.stringify(
        {
          protocol_version: 2,
          factory_id: "fff-abcd1234",
          host_key: "builder-1",
          hostname: "fff-abcd1234-builder-1",
          release: "0.3.0",
        },
        null,
        2,
      )}\n`,
    );
  });

  test("projects factory.json's host whole, so its secret reference is never dropped (#132)", () => {
    const arn =
      "arn:aws:secretsmanager:eu-west-2:123456789012:secret:fff-abcd1234/paseo-AbCdEf" as SecretReference;
    const factoryId = "fff-abcd1234" as FactoryId;
    const release = "0.3.0" as Release;
    const host = {
      key: "builder-1" as HostKey,
      instance_type: "t3.large",
      repositories: ["product"],
      paseo_password_secret: arn,
    };
    const instance: FactoryInstance = { schema_version: 2, hosts: [host] };
    expect(projectHost(instance, factoryId, release, host)).toEqual(
      hostProjection(factoryId, host.key, release, arn),
    );
    expect(projectHost(instance, factoryId, release, { key: host.key })).toEqual(PROJECTION);
  });

  test("projects every host of factory.json, in its order, each whole (#132)", () => {
    const arn =
      "arn:aws:secretsmanager:eu-west-2:123456789012:secret:fff-abcd1234/paseo-AbCdEf" as SecretReference;
    const factoryId = "fff-abcd1234" as FactoryId;
    const release = "0.3.0" as Release;
    const instance: FactoryInstance = {
      schema_version: 2,
      hosts: [
        { key: "builder-2" as HostKey, paseo_password_secret: arn },
        { key: "builder-1" as HostKey },
      ],
    };
    expect(projectHosts(instance, factoryId, release)).toEqual([
      hostProjection(factoryId, "builder-2" as HostKey, release, arn),
      PROJECTION,
    ]);
    expect(projectHosts({ schema_version: 2 }, factoryId, release)).toEqual([]);
  });

  test("never carries the factory-wide Tailscale references, the admin client's above all", () => {
    const factoryId = "fff-abcd1234" as FactoryId;
    const release = "0.3.0" as Release;
    const arn = (name: string) =>
      `arn:aws:secretsmanager:eu-west-2:123456789012:secret:fff-abcd1234/${name}-AbCdEf` as SecretReference;
    const instance: FactoryInstance = {
      schema_version: 2,
      tailscale: {
        tag: "tag:factory",
        auth_key_secret: arn("tailscale-auth-key"),
        admin_client_secret: arn("tailscale-admin-client"),
      },
      hosts: [{ key: "builder-1" as HostKey }],
    };
    const projections = projectHosts(instance, factoryId, release);
    expect(projections).toEqual([PROJECTION]);
    expect(projections.map(hostProjectionJson).join("")).not.toContain("tailscale");
  });

  test("carries the references delivered to the host only, in canonical order (D3)", () => {
    const factoryId = "fff-abcd1234" as FactoryId;
    const release = "0.3.0" as Release;
    const instance: FactoryInstance = {
      schema_version: 2,
      tailscale: { admin_client_secret: arn("tailscale-admin-client") },
      credentials: {
        openai_api_key_secret: arn("openai-api-key"),
        anthropic_api_key_secret: arn("anthropic-api-key"),
        github_token_secret: arn("github-token"),
      },
      hosts: [
        { key: "builder-1" as HostKey },
        { key: "builder-2" as HostKey, interactive_logins: ["anthropic"] },
        { key: "builder-3" as HostKey, interactive_logins: ["github", "openai", "anthropic"] },
      ],
    };
    const [all, optedOut, none] = projectHosts(instance, factoryId, release);
    expect(all?.credentials).toEqual({
      github_token_secret: arn("github-token"),
      anthropic_api_key_secret: arn("anthropic-api-key"),
      openai_api_key_secret: arn("openai-api-key"),
    });
    expect(optedOut?.credentials).toEqual({
      github_token_secret: arn("github-token"),
      openai_api_key_secret: arn("openai-api-key"),
    });
    expect(none).toEqual(hostProjection(factoryId, "builder-3" as HostKey, release));
    expect(none !== undefined && "credentials" in none).toBe(false);
    const text = hostProjectionJson(all as HostProjection);
    expect(text).toBe(
      `${JSON.stringify(
        {
          protocol_version: 2,
          factory_id: "fff-abcd1234",
          host_key: "builder-1",
          hostname: "fff-abcd1234-builder-1",
          release: "0.3.0",
          credentials: {
            github_token_secret: arn("github-token"),
            anthropic_api_key_secret: arn("anthropic-api-key"),
            openai_api_key_secret: arn("openai-api-key"),
          },
        },
        null,
        2,
      )}\n`,
    );
    expect(text).not.toContain("tailscale");
    expect(parseHostProjection(text)).toEqual({ ok: true, document: all as HostProjection });
  });

  test("carries no credentials when factory.json references none", () => {
    const factoryId = "fff-abcd1234" as FactoryId;
    const release = "0.3.0" as Release;
    const instance: FactoryInstance = {
      schema_version: 2,
      credentials: {},
      hosts: [{ key: "builder-1" as HostKey, interactive_logins: ["github"] }],
    };
    expect(projectHosts(instance, factoryId, release)).toEqual([PROJECTION]);
  });

  test("its control-plane part is the projection without its credentials (D3)", () => {
    const paseo = arn("paseo");
    const withCredentials = hostProjection(
      "fff-abcd1234" as FactoryId,
      "builder-1" as HostKey,
      "0.3.0" as Release,
      paseo,
      { github_token_secret: arn("github-token") },
    );
    const without = hostProjection(
      "fff-abcd1234" as FactoryId,
      "builder-1" as HostKey,
      "0.3.0" as Release,
      paseo,
    );
    expect(controlPlaneProjection(withCredentials)).toEqual(without);
    expect(hostProjectionJson(controlPlaneProjection(withCredentials))).toBe(
      hostProjectionJson(without),
    );
    expect(controlPlaneProjection(without)).toEqual(without);
  });

  describe("the log archive's settings (worker log archive phase 2, S3)", () => {
    const factoryId = "fff-abcd1234" as FactoryId;
    const release = "0.3.0" as Release;
    const ARCHIVE = {
      bucket: "fff-abcd1234-logs-123456789012-eu-west-2-an",
      region: "eu-west-2",
    };
    const base: FactoryInstance = {
      schema_version: 2,
      factory_id: factoryId,
      aws: { account_id: "123456789012", region: "eu-west-2" },
      hosts: [{ key: "builder-1" as HostKey }],
    };
    const enabled: FactoryInstance = { ...base, log_archive: { enabled: true } };

    test("projects the derived bucket and the factory Region only while the archive is enabled", () => {
      expect(projectHosts(enabled, factoryId, release)).toEqual([
        hostProjection(factoryId, "builder-1" as HostKey, release, undefined, undefined, ARCHIVE),
      ]);
      for (const instance of [base, { ...base, log_archive: { enabled: false } }]) {
        const [projection] = projectHosts(instance, factoryId, release);
        expect(projection).toEqual(PROJECTION);
        // Byte-identical to a projection from before the archive.
        expect(hostProjectionJson(projection as HostProjection)).toBe(TEXT);
      }
    });

    test("is canonical after the credentials, and read back exactly", () => {
      const projection = hostProjection(
        factoryId,
        "builder-1" as HostKey,
        release,
        arn("paseo"),
        { github_token_secret: arn("github-token") },
        ARCHIVE,
      );
      const text = hostProjectionJson(projection);
      expect(text).toBe(
        `${JSON.stringify(
          {
            protocol_version: 2,
            factory_id: "fff-abcd1234",
            host_key: "builder-1",
            hostname: "fff-abcd1234-builder-1",
            release: "0.3.0",
            paseo_password_secret: arn("paseo"),
            credentials: { github_token_secret: arn("github-token") },
            log_archive: ARCHIVE,
          },
          null,
          2,
        )}\n`,
      );
      expect(parseHostProjection(text)).toEqual({ ok: true, document: projection });
    });

    test("is never the control plane's: toggling it changes the host digest alone", () => {
      const [on] = projectHosts(enabled, factoryId, release);
      const [off] = projectHosts(base, factoryId, release);
      if (on === undefined || off === undefined) throw new Error("expected projections");
      expect(controlPlaneProjection(on)).toEqual(off);
      const digest = (projection: HostProjection) =>
        hostProjectionSha256(projection, (text) => `sha256 of ${text}`);
      expect(digest(on)).not.toBe(digest(off));
      expect(digest(controlPlaneProjection(on))).toBe(digest(controlPlaneProjection(off)));
    });

    test("refuses a log archive that is not a bucket name and a Region", () => {
      const document = { ...JSON.parse(TEXT), log_archive: ARCHIVE };
      const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
      expect(parseHostProjection(json(document)).ok).toBe(true);
      const cases: [string, string][] = [
        [json({ ...document, log_archive: "bucket" }), "log_archive must be an object"],
        [
          json({ ...document, log_archive: { ...ARCHIVE, bucket: "Not A Bucket" } }),
          "log_archive.bucket is missing or malformed",
        ],
        [
          json({ ...document, log_archive: { region: ARCHIVE.region } }),
          "log_archive.bucket is missing or malformed",
        ],
        [
          json({ ...document, log_archive: { ...ARCHIVE, region: "mars" } }),
          "log_archive.region is missing or malformed",
        ],
        [
          json({ ...document, log_archive: { region: ARCHIVE.region, bucket: ARCHIVE.bucket } }),
          "the document is not in its canonical form",
        ],
        [
          json({ ...document, log_archive: { ...ARCHIVE, prefix: "workers/" } }),
          "the document is not in its canonical form",
        ],
      ];
      for (const [text, problem] of cases)
        expect(parseHostProjection(text)).toEqual({ ok: false, kind: "invalid", problem });
    });
  });

  describe("the foreman's targets (foreman §What the foreman is told)", () => {
    const factoryId = "fff-abcd1234" as FactoryId;
    const release = "0.3.0" as Release;
    const host = (key: string, epic: number, issue: number) => ({
      key: key as HostKey,
      instance_type: "t3.large",
      root_volume_gib: 64,
      lanes: { epic, issue },
      paseo_password_secret: arn(`paseo-password-${key}`),
    });
    const target = (key: string, epic: number, issue: number) => ({
      key: key as HostKey,
      hostname: `fff-abcd1234-${key}`,
      paseo_password_secret: arn(`paseo-password-${key}`),
      lanes: { epic, issue },
    });
    const placed: FactoryInstance = {
      schema_version: 2,
      hosts: [host("builder-1", 1, 1), host("builder-2", 2, 0)],
      foreman: { host: "builder-2" as HostKey },
    };
    const digest = (projection: HostProjection | undefined) => {
      if (projection === undefined) throw new Error("expected a projection");
      return hostProjectionSha256(projection, (text) => `sha256 of ${text}`);
    };

    test("only the foreman's host's projection lists every declared host as a target", () => {
      const [worker, foreman] = projectHosts(placed, factoryId, release);
      expect(worker !== undefined && "foreman" in worker).toBe(false);
      expect(foreman?.foreman).toEqual({
        dispatch: {},
        repositories: [],
        targets: [target("builder-1", 1, 1), target("builder-2", 2, 0)],
      });
    });

    const repository = (key: string) => ({
      key,
      remote: `https://github.com/example/${key}`,
      path: `checkouts/${key}`,
      branch: "main",
    });
    const placing: FactoryInstance = {
      ...placed,
      repositories: [
        repository("alpha"),
        repository("beta"),
        repository("gamma"),
        repository("delta"),
      ],
      hosts: [
        { ...host("builder-1", 1, 1), repositories: ["gamma", "alpha"] },
        { ...host("builder-2", 2, 0), repositories: [] },
        host("builder-3", 1, 1),
        { ...host("builder-4", 1, 1), repositories: ["gamma", "beta"] },
      ],
    };

    test("carries every repository placed on some host, in factory.json's order, and each target's keys in its placement order", () => {
      const projections = projectHosts(placing, factoryId, release);
      const foreman = projections[1]?.foreman;
      // delta is placed nowhere; gamma, placed twice, is carried once.
      expect(foreman?.repositories).toEqual([
        repository("alpha"),
        repository("beta"),
        repository("gamma"),
      ]);
      expect(foreman?.targets).toEqual([
        { ...target("builder-1", 1, 1), repositories: ["gamma", "alpha"] },
        { ...target("builder-2", 2, 0), repositories: [] },
        // A host that declares no placement has none, never a default.
        target("builder-3", 1, 1),
        { ...target("builder-4", 1, 1), repositories: ["gamma", "beta"] },
      ]);
      for (const [index, projection] of projections.entries())
        if (index !== 1) expect("foreman" in projection).toBe(false);
      const document = JSON.parse(hostProjectionJson(projections[1] as HostProjection));
      expect(Object.keys(document.foreman)).toEqual(["dispatch", "repositories", "targets"]);
      expect(Object.keys(document.foreman.repositories[0])).toEqual([
        "key",
        "remote",
        "path",
        "branch",
      ]);
      expect(Object.keys(document.foreman.targets[0])).toEqual([
        "key",
        "hostname",
        "paseo_password_secret",
        "lanes",
        "repositories",
      ]);
      const told = projections[1] as HostProjection;
      expect(parseHostProjection(hostProjectionJson(told))).toEqual({ ok: true, document: told });
    });

    test("is never the control plane's: a placement change alters the foreman's host's projection alone", () => {
      const moved: FactoryInstance = {
        ...placing,
        hosts: [
          { ...host("builder-1", 1, 1), repositories: ["alpha"] },
          { ...host("builder-2", 2, 0), repositories: ["delta"] },
          host("builder-3", 1, 1),
          { ...host("builder-4", 1, 1), repositories: ["gamma", "beta"] },
        ],
      };
      const before = projectHosts(placing, factoryId, release);
      const after = projectHosts(moved, factoryId, release);
      for (const index of [0, 2, 3]) expect(digest(after[index])).toBe(digest(before[index]));
      expect(digest(after[1])).not.toBe(digest(before[1]));
      const [foremanBefore, foremanAfter] = [before[1], after[1]];
      if (foremanBefore === undefined || foremanAfter === undefined)
        throw new Error("expected the foreman's projections");
      expect(foremanAfter.foreman?.repositories.map(({ key }) => key)).toEqual([
        "alpha",
        "beta",
        "gamma",
        "delta",
      ]);
      expect(controlPlaneProjection(foremanAfter)).toEqual(controlPlaneProjection(foremanBefore));
    });

    test("refuses repositories that are missing or malformed, without quoting a value", () => {
      const [, foreman] = projectHosts(placing, factoryId, release);
      const document = JSON.parse(hostProjectionJson(foreman as HostProjection));
      const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
      const withForeman = (fields: Record<string, unknown>) =>
        json({ ...document, foreman: { ...document.foreman, ...fields } });
      const withRepository = (fields: Record<string, unknown>) =>
        withForeman({ repositories: [{ ...repository("alpha"), ...fields }] });
      const withPlacement = (repositories: unknown) =>
        withForeman({
          targets: [{ ...document.foreman.targets[0], repositories }],
        });
      expect(parseHostProjection(withRepository({})).ok).toBe(true);
      expect(parseHostProjection(withPlacement(["alpha"])).ok).toBe(true);
      const { repositories: _, ...unplaced } = document.foreman;
      const cases: [string, string][] = [
        [json({ ...document, foreman: unplaced }), "foreman.repositories must be an array"],
        [withForeman({ repositories: {} }), "foreman.repositories must be an array"],
        [
          withForeman({ repositories: ["alpha"] }),
          "foreman.repositories[0] is missing or malformed",
        ],
        [withRepository({ key: "-secret-x" }), "foreman.repositories[0] is missing or malformed"],
        [
          withRepository({ remote: "https://secret.example/x" }),
          "foreman.repositories[0] is missing or malformed",
        ],
        [withRepository({ path: "../secret" }), "foreman.repositories[0] is missing or malformed"],
        [withRepository({ branch: "" }), "foreman.repositories[0] is missing or malformed"],
        [withRepository({ branch: undefined }), "foreman.repositories[0] is missing or malformed"],
        [withRepository({ token: "secret" }), "foreman.repositories[0] is missing or malformed"],
        [
          withForeman({ repositories: [{ ...repository("alpha"), key: undefined, key2: 1 }] }),
          "foreman.repositories[0] is missing or malformed",
        ],
        [
          withForeman({
            repositories: [
              {
                remote: "https://github.com/example/alpha",
                key: "alpha",
                path: "checkouts/alpha",
                branch: "main",
              },
            ],
          }),
          "the document is not in its canonical form",
        ],
        [withPlacement("alpha"), "foreman.targets[0].repositories is missing or malformed"],
        [withPlacement(["-secret"]), "foreman.targets[0].repositories is missing or malformed"],
        [
          json({
            ...document,
            foreman: {
              dispatch: document.foreman.dispatch,
              targets: document.foreman.targets,
              repositories: document.foreman.repositories,
            },
          }),
          "the document is not in its canonical form",
        ],
      ];
      for (const [text, problem] of cases) {
        expect(parseHostProjection(text)).toEqual({ ok: false, kind: "invalid", problem });
        expect(problem).not.toContain("secret");
      }
    });

    test("carries the foreman's dispatch settings as declared, in factory.json's order, never defaulted", () => {
      const declared: FactoryInstance = {
        ...placed,
        foreman: {
          host: "builder-2" as HostKey,
          // Given out of factory.json's order, and without every field.
          dispatch: { model: "claude-sonnet-5", enabled: false, interval: "15min" },
        },
      };
      const [worker, foreman] = projectHosts(declared, factoryId, release);
      expect(worker !== undefined && "foreman" in worker).toBe(false);
      expect(foreman?.foreman?.dispatch).toEqual({
        enabled: false,
        interval: "15min",
        model: "claude-sonnet-5",
      });
      expect(Object.keys(foreman?.foreman?.dispatch ?? {})).toEqual([
        "enabled",
        "interval",
        "model",
      ]);
      const document = JSON.parse(hostProjectionJson(foreman as HostProjection));
      expect(Object.keys(document.foreman)).toEqual(["dispatch", "repositories", "targets"]);
      expect(Object.keys(document.foreman.dispatch)).toEqual(["enabled", "interval", "model"]);
    });

    test("no projection has it without a foreman placed", () => {
      const { foreman: _, ...unplaced } = placed;
      for (const projection of projectHosts(unplaced, factoryId, release))
        expect("foreman" in projection).toBe(false);
    });

    test("is canonical after the log archive, carries ARNs never secrets, and is read back exactly", () => {
      const [, foreman] = projectHosts(placed, factoryId, release);
      if (foreman === undefined) throw new Error("expected the foreman's projection");
      const text = hostProjectionJson(foreman);
      expect(text).toBe(
        `${JSON.stringify(
          {
            protocol_version: 2,
            factory_id: "fff-abcd1234",
            host_key: "builder-2",
            hostname: "fff-abcd1234-builder-2",
            release: "0.3.0",
            paseo_password_secret: arn("paseo-password-builder-2"),
            foreman: {
              dispatch: {},
              repositories: [],
              targets: [target("builder-1", 1, 1), target("builder-2", 2, 0)],
            },
          },
          null,
          2,
        )}\n`,
      );
      expect(parseHostProjection(text)).toEqual({ ok: true, document: foreman });
      const ARCHIVE = {
        bucket: "fff-abcd1234-logs-123456789012-eu-west-2-an",
        region: "eu-west-2",
      };
      const both = hostProjection(
        factoryId,
        foreman.host_key,
        release,
        foreman.paseo_password_secret,
        { github_token_secret: arn("github-token") },
        ARCHIVE,
        foreman.foreman,
      );
      const keys = Object.keys(JSON.parse(hostProjectionJson(both)));
      expect(keys.slice(-3)).toEqual(["credentials", "log_archive", "foreman"]);
      expect(parseHostProjection(hostProjectionJson(both))).toEqual({ ok: true, document: both });
    });

    test("is never the control plane's: a host added or removed changes the foreman's host digest alone", () => {
      const added: FactoryInstance = {
        ...placed,
        hosts: [...(placed.hosts ?? []), host("builder-3", 1, 1)],
      };
      const [workerBefore, foremanBefore] = projectHosts(placed, factoryId, release);
      const [workerAfter, foremanAfter] = projectHosts(added, factoryId, release);
      expect(digest(workerAfter)).toBe(digest(workerBefore));
      expect(digest(foremanAfter)).not.toBe(digest(foremanBefore));
      if (foremanBefore === undefined || foremanAfter === undefined)
        throw new Error("expected the foreman's projections");
      expect(controlPlaneProjection(foremanAfter)).toEqual(controlPlaneProjection(foremanBefore));
      expect("foreman" in controlPlaneProjection(foremanAfter)).toBe(false);
      const { foreman: _, ...unplaced } = placed;
      expect(controlPlaneProjection(foremanAfter)).toEqual(
        projectHosts(unplaced, factoryId, release)[1] as HostProjection,
      );
    });

    test("is never the control plane's: a dispatch-settings change alters the foreman's host's projection alone", () => {
      const changed: FactoryInstance = {
        ...placed,
        foreman: {
          host: "builder-2" as HostKey,
          dispatch: { enabled: true, interval: "1h", provider: "claude" },
        },
      };
      const [workerBefore, foremanBefore] = projectHosts(placed, factoryId, release);
      const [workerAfter, foremanAfter] = projectHosts(changed, factoryId, release);
      expect(digest(workerAfter)).toBe(digest(workerBefore));
      expect(digest(foremanAfter)).not.toBe(digest(foremanBefore));
      if (foremanBefore === undefined || foremanAfter === undefined)
        throw new Error("expected the foreman's projections");
      expect(foremanAfter.foreman?.targets).toEqual(foremanBefore.foreman?.targets ?? []);
      expect(controlPlaneProjection(foremanAfter)).toEqual(controlPlaneProjection(foremanBefore));
    });

    test("refuses dispatch settings that are missing, malformed or not canonical", () => {
      const [, foreman] = projectHosts(placed, factoryId, release);
      const document = JSON.parse(hostProjectionJson(foreman as HostProjection));
      const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
      const withDispatch = (dispatch: unknown) =>
        json({ ...document, foreman: { ...document.foreman, dispatch } });
      expect(parseHostProjection(withDispatch({ enabled: true, interval: "1h" })).ok).toBe(true);
      const cases: [string, string][] = [
        [
          json({
            ...document,
            foreman: { repositories: [], targets: document.foreman.targets },
          }),
          "foreman.dispatch is missing or malformed",
        ],
        [withDispatch({ enabled: "yes" }), "foreman.dispatch is missing or malformed"],
        [withDispatch({ capacity: 3 }), "foreman.dispatch is missing or malformed"],
        [withDispatch({ cron: "*/15 * * * *" }), "foreman.dispatch is missing or malformed"],
        [withDispatch({ cwd: "/home/factory" }), "foreman.dispatch is missing or malformed"],
        [
          withDispatch({ interval: "1h", enabled: true }),
          "the document is not in its canonical form",
        ],
        [
          json({
            ...document,
            foreman: { repositories: [], targets: document.foreman.targets, dispatch: {} },
          }),
          "the document is not in its canonical form",
        ],
      ];
      for (const [text, problem] of cases)
        expect(parseHostProjection(text)).toEqual({ ok: false, kind: "invalid", problem });
    });

    test("refuses targets that are not canonical validated references", () => {
      const [, foreman] = projectHosts(placed, factoryId, release);
      const document = JSON.parse(hostProjectionJson(foreman as HostProjection));
      const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
      const withTarget = (fields: Record<string, unknown>) =>
        json({
          ...document,
          foreman: {
            dispatch: {},
            repositories: [],
            targets: [{ ...target("builder-1", 1, 1), ...fields }],
          },
        });
      expect(parseHostProjection(withTarget({})).ok).toBe(true);
      const cases: [string, string][] = [
        [json({ ...document, foreman: "builder-2" }), "foreman must be an object"],
        [
          json({ ...document, foreman: { dispatch: {}, repositories: [] } }),
          "foreman.targets must be an array",
        ],
        [
          json({
            ...document,
            foreman: { dispatch: {}, repositories: [], targets: ["builder-1"] },
          }),
          "foreman.targets[0] must be an object",
        ],
        [withTarget({ key: "-x" }), "foreman.targets[0].key is missing or malformed"],
        [
          withTarget({ hostname: "fff-abcd1234-builder-2" }),
          "foreman.targets[0].hostname is not the factory ID and host key",
        ],
        [
          withTarget({ paseo_password_secret: "raw-password" }),
          "foreman.targets[0].paseo_password_secret is missing or malformed",
        ],
        [
          withTarget({ lanes: { epic: 17, issue: 1 } }),
          "foreman.targets[0].lanes is missing or malformed",
        ],
        [withTarget({ lanes: { issue: 1, epic: 1 } }), "the document is not in its canonical form"],
        [withTarget({ capacity: 3 }), "the document is not in its canonical form"],
        [
          json({ ...document, foreman: { ...document.foreman, host: "builder-2" } }),
          "the document is not in its canonical form",
        ],
      ];
      for (const [text, problem] of cases)
        expect(parseHostProjection(text)).toEqual({ ok: false, kind: "invalid", problem });
    });

    describe("a public foreman's settings", () => {
      const public_: FactoryInstance = {
        ...placed,
        foreman: { host: "builder-2" as HostKey, public: PUBLIC },
      };
      const TOLD = {
        domain_name: "foreman.clientco.com",
        allowed_cidrs: ["203.0.113.0/24", "198.51.100.0/24"],
        identity: {
          kind: "google_workspace" as const,
          hosted_domain: "clientco.com",
          client_id: "1234-abc.apps.googleusercontent.com",
          client_secret_secret: arn("foreman-google-client"),
        },
      };

      test("only the foreman's host is told its name, the sources admitted and who signs in, never its certificate", () => {
        const [worker, foreman] = projectHosts(public_, factoryId, release);
        if (worker === undefined || foreman === undefined) throw new Error("expected projections");
        expect("foreman" in worker).toBe(false);
        expect(foreman.foreman).toEqual({
          public: TOLD,
          dispatch: {},
          repositories: [],
          targets: [target("builder-1", 1, 1), target("builder-2", 2, 0)],
        });
        const text = hostProjectionJson(foreman);
        // The host has no use for the certificate: only the load balancer serves it.
        expect(text).not.toContain("certificate");
        expect(text).not.toContain(CERTIFICATE);
        expect(parseHostProjection(text)).toEqual({ ok: true, document: foreman });
      });

      test("is canonical: in factory.json's order, before the dispatch settings", () => {
        const [, foreman] = projectHosts(public_, factoryId, release);
        const document = JSON.parse(hostProjectionJson(foreman as HostProjection));
        expect(Object.keys(document.foreman)).toEqual([
          "public",
          "dispatch",
          "repositories",
          "targets",
        ]);
        expect(Object.keys(document.foreman.public)).toEqual([
          "domain_name",
          "allowed_cidrs",
          "identity",
        ]);
        expect(Object.keys(document.foreman.public.identity)).toEqual([
          "kind",
          "hosted_domain",
          "client_id",
          "client_secret_secret",
        ]);
        // Given out of factory.json's order, it is projected in it.
        const { identity, allowed_cidrs, domain_name, certificate_arn } = PUBLIC;
        const shuffled: PublicForeman = {
          identity: { ...identity },
          allowed_cidrs,
          certificate_arn,
          domain_name,
        };
        const [, reordered] = projectHosts(
          { ...public_, foreman: { host: "builder-2" as HostKey, public: shuffled } },
          factoryId,
          release,
        );
        expect(hostProjectionJson(reordered as HostProjection)).toBe(
          hostProjectionJson(foreman as HostProjection),
        );
      });

      test("leaves out what factory.json does not declare, never defaulting it", () => {
        const { allowed_cidrs: _, ...everySource } = PUBLIC;
        const { client_secret_secret: __, ...identity } = PUBLIC.identity;
        const [, foreman] = projectHosts(
          {
            ...public_,
            foreman: { host: "builder-2" as HostKey, public: { ...everySource, identity } },
          },
          factoryId,
          release,
        );
        const { allowed_cidrs: ___, ...told } = TOLD;
        const { client_secret_secret: ____, ...toldIdentity } = TOLD.identity;
        if (foreman === undefined) throw new Error("expected the foreman's projection");
        expect(foreman.foreman?.public).toEqual({ ...told, identity: toldIdentity });
        const text = hostProjectionJson(foreman);
        expect(parseHostProjection(text)).toEqual({ ok: true, document: foreman });
      });

      test("is never the control plane's: declaring it alters the foreman's host's projection alone", () => {
        const [workerBefore, foremanBefore] = projectHosts(placed, factoryId, release);
        const [workerAfter, foremanAfter] = projectHosts(public_, factoryId, release);
        expect(digest(workerAfter)).toBe(digest(workerBefore));
        expect(digest(foremanAfter)).not.toBe(digest(foremanBefore));
        if (foremanBefore === undefined || foremanAfter === undefined)
          throw new Error("expected the foreman's projections");
        expect(controlPlaneProjection(foremanAfter)).toEqual(controlPlaneProjection(foremanBefore));
        // Without it, the foreman's host's projection is what it was.
        if (foremanAfter.foreman === undefined) throw new Error("expected the foreman");
        const { public: _, ...told } = foremanAfter.foreman;
        const without: HostProjection = { ...foremanAfter, foreman: told };
        expect(without).toEqual(foremanBefore);
      });

      test("refuses settings that are malformed or not canonical, quoting no value", () => {
        const [, foreman] = projectHosts(public_, factoryId, release);
        const document = JSON.parse(hostProjectionJson(foreman as HostProjection));
        const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
        const withPublic = (value: unknown) =>
          json({ ...document, foreman: { ...document.foreman, public: value } });
        const withIdentity = (fields: Record<string, unknown>) =>
          withPublic({ ...TOLD, identity: { ...TOLD.identity, ...fields } });
        expect(parseHostProjection(withPublic(TOLD)).ok).toBe(true);
        const malformed = "foreman.public is missing or malformed";
        const cases: [string, string][] = [
          [withPublic("foreman.secret.example"), malformed],
          [withPublic({ ...TOLD, domain_name: "secret..example" }), malformed],
          [withPublic({ ...TOLD, certificate_arn: CERTIFICATE }), malformed],
          [withPublic({ ...TOLD, allowed_cidrs: [] }), malformed],
          [withPublic({ ...TOLD, allowed_cidrs: ["secret"] }), malformed],
          [withPublic({ ...TOLD, identity: undefined }), malformed],
          [withIdentity({ kind: "secret_provider" }), malformed],
          [withIdentity({ hosted_domain: undefined }), malformed],
          [withIdentity({ client_id: "secret-client" }), malformed],
          [withIdentity({ client_secret_secret: "raw-secret-value" }), malformed],
          [withIdentity({ client_secret: "raw-secret-value" }), malformed],
          [
            withPublic({ identity: TOLD.identity, domain_name: TOLD.domain_name }),
            "the document is not in its canonical form",
          ],
          [
            json({
              ...document,
              foreman: {
                dispatch: document.foreman.dispatch,
                public: document.foreman.public,
                repositories: document.foreman.repositories,
                targets: document.foreman.targets,
              },
            }),
            "the document is not in its canonical form",
          ],
        ];
        for (const [text, problem] of cases) {
          expect(parseHostProjection(text)).toEqual({ ok: false, kind: "invalid", problem });
          expect(problem).not.toContain("secret");
        }
      });
    });

    describe("the foreman's operators", () => {
      const OPERATORS = ["alice@example.com", "Bob@github"];
      const operating: FactoryInstance = {
        ...placed,
        foreman: { host: "builder-2" as HostKey, operators: OPERATORS },
      };

      test("only the foreman's host is told them, in factory.json's order, read back exactly", () => {
        const [worker, foreman] = projectHosts(operating, factoryId, release);
        if (worker === undefined || foreman === undefined) throw new Error("expected projections");
        expect("foreman" in worker).toBe(false);
        expect(foreman.foreman).toEqual({
          operators: OPERATORS,
          dispatch: {},
          repositories: [],
          targets: [target("builder-1", 1, 1), target("builder-2", 2, 0)],
        });
        expect(parseHostProjection(hostProjectionJson(foreman))).toEqual({
          ok: true,
          document: foreman,
        });
      });

      test("is canonical: after the public settings, before the dispatch settings", () => {
        const both: FactoryInstance = {
          ...placed,
          foreman: { host: "builder-2" as HostKey, operators: OPERATORS, public: PUBLIC },
        };
        const [, foreman] = projectHosts(both, factoryId, release);
        const document = JSON.parse(hostProjectionJson(foreman as HostProjection));
        expect(Object.keys(document.foreman)).toEqual([
          "public",
          "operators",
          "dispatch",
          "repositories",
          "targets",
        ]);
        expect(parseHostProjection(hostProjectionJson(foreman as HostProjection)).ok).toBe(true);
      });

      test("is never the control plane's: naming them alters the foreman's host's projection alone", () => {
        const [workerBefore, foremanBefore] = projectHosts(placed, factoryId, release);
        const [workerAfter, foremanAfter] = projectHosts(operating, factoryId, release);
        expect(digest(workerAfter)).toBe(digest(workerBefore));
        expect(digest(foremanAfter)).not.toBe(digest(foremanBefore));
        if (foremanBefore === undefined || foremanAfter?.foreman === undefined)
          throw new Error("expected the foreman's projections");
        expect(controlPlaneProjection(foremanAfter)).toEqual(controlPlaneProjection(foremanBefore));
        const { operators: _, ...told } = foremanAfter.foreman;
        const without: HostProjection = { ...foremanAfter, foreman: told };
        expect(without).toEqual(foremanBefore);
      });

      test("refuses operators that are malformed or not canonical, quoting no login", () => {
        const [, foreman] = projectHosts(operating, factoryId, release);
        const document = JSON.parse(hostProjectionJson(foreman as HostProjection));
        const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
        const withOperators = (value: unknown) =>
          json({ ...document, foreman: { ...document.foreman, operators: value } });
        const malformed = "foreman.operators is missing or malformed";
        const cases: [string, string][] = [
          [withOperators([]), malformed],
          [withOperators("secret@example.com"), malformed],
          [withOperators(["secret example"]), malformed],
          [withOperators(["secret@example.com", "SECRET@example.com"]), malformed],
          [withOperators([1]), malformed],
          [
            json({
              ...document,
              foreman: {
                dispatch: document.foreman.dispatch,
                operators: document.foreman.operators,
                repositories: document.foreman.repositories,
                targets: document.foreman.targets,
              },
            }),
            "the document is not in its canonical form",
          ],
        ];
        for (const [text, problem] of cases) {
          expect(parseHostProjection(text)).toEqual({ ok: false, kind: "invalid", problem });
          expect(problem).not.toContain("secret");
        }
      });
    });
  });

  test("refuses credentials that are not canonical validated references", () => {
    const document = {
      ...JSON.parse(TEXT),
      credentials: {
        github_token_secret: arn("github-token"),
        openai_api_key_secret: arn("openai-api-key"),
      },
    };
    const canonical = `${JSON.stringify(document, null, 2)}\n`;
    expect(parseHostProjection(canonical).ok).toBe(true);
    const cases: [string, string][] = [
      [
        `${JSON.stringify({ ...document, credentials: { github_token_secret: "ghp_raw" } }, null, 2)}\n`,
        "credentials.github_token_secret is missing or malformed",
      ],
      [
        `${JSON.stringify({ ...document, credentials: "arn" }, null, 2)}\n`,
        "credentials must be an object",
      ],
      [
        `${JSON.stringify({ ...document, credentials: {} }, null, 2)}\n`,
        "the document is not in its canonical form",
      ],
      [
        `${JSON.stringify(
          {
            ...document,
            credentials: {
              openai_api_key_secret: arn("openai-api-key"),
              github_token_secret: arn("github-token"),
            },
          },
          null,
          2,
        )}\n`,
        "the document is not in its canonical form",
      ],
      [
        `${JSON.stringify(
          { ...document, credentials: { admin_client_secret: arn("tailscale-admin-client") } },
          null,
          2,
        )}\n`,
        "the document is not in its canonical form",
      ],
    ];
    for (const [text, problem] of cases)
      expect(parseHostProjection(text)).toEqual({ ok: false, kind: "invalid", problem });
  });

  test("digests the canonical text with the injected SHA-256", () => {
    expect(hostProjectionSha256(PROJECTION, (text) => `sha256 of ${text}`)).toBe(
      `sha256 of ${TEXT}`,
    );
  });

  test("the worker reads back exactly the canonical text", () => {
    expect(parseHostProjection(TEXT)).toEqual({ ok: true, document: PROJECTION });
  });

  test("carries only a validated Paseo secret reference, never secret material", () => {
    const arn =
      "arn:aws:secretsmanager:eu-west-2:123456789012:secret:fff-abcd1234/paseo-AbCdEf" as SecretReference;
    const projection = hostProjection(
      "fff-abcd1234" as FactoryId,
      "builder-1" as HostKey,
      "0.3.0" as Release,
      arn,
    );
    const text = hostProjectionJson(projection);
    expect(text).toContain(arn);
    expect(text).not.toContain("raw-password");
    expect(parseHostProjection(text)).toEqual({ ok: true, document: projection });
    expect(
      parseHostProjection(
        `${JSON.stringify({ ...projection, paseo_password_secret: "raw-password" }, null, 2)}\n`,
      ),
    ).toEqual({
      ok: false,
      kind: "invalid",
      problem: "paseo_password_secret is missing or malformed",
    });
  });

  test("refuses text that is not the canonical projection, naming why", () => {
    const document = JSON.parse(TEXT);
    const cases: [string, string][] = [
      ["{", "the output is not JSON"],
      [JSON.stringify({ ...document, factory_id: "FFF" }), "factory_id is missing or malformed"],
      [JSON.stringify({ ...document, host_key: "-x" }), "host_key is missing or malformed"],
      [
        JSON.stringify({ ...document, hostname: "fff-abcd1234-builder-2" }),
        "hostname is not the factory ID and host key",
      ],
      [JSON.stringify({ ...document, release: "latest" }), "release is missing or malformed"],
      [JSON.stringify(document), "the document is not in its canonical form"],
      [
        `${JSON.stringify({ ...document, extra: 1 }, null, 2)}\n`,
        "the document is not in its canonical form",
      ],
      [" ".repeat(MAX_PROJECTION_BYTES + 1), "the document is larger than 65536 bytes"],
    ];
    for (const [text, problem] of cases)
      expect(parseHostProjection(text)).toEqual({ ok: false, kind: "invalid", problem });
  });
});

const FACTORY_ID = "fff-abcd1234" as FactoryId;

describe("the foreman's targets, every declared host (foreman §What the foreman is told)", () => {
  test("every host factory.json declares, in its order, with its hostname, password ARN, lanes and placed keys", () => {
    const instance: FactoryInstance = {
      schema_version: 2,
      repositories: [
        {
          key: "product",
          remote: "https://github.com/example/product",
          path: "product",
          branch: "main",
        },
      ],
      hosts: [
        {
          key: "builder-2" as HostKey,
          instance_type: "t3.large",
          lanes: { epic: 2, issue: 0 },
          paseo_password_secret: arn("paseo-password-builder-2"),
          repositories: ["product"],
        },
        {
          key: "builder-1" as HostKey,
          lanes: { epic: 1, issue: 1 },
          paseo_password_secret: arn("paseo-password-builder-1"),
        },
      ],
      foreman: { host: "builder-1" as HostKey },
    };
    expect(foremanTargetsOf(instance, FACTORY_ID)).toEqual([
      {
        key: "builder-2" as HostKey,
        hostname: "fff-abcd1234-builder-2",
        paseo_password_secret: arn("paseo-password-builder-2"),
        lanes: { epic: 2, issue: 0 },
        repositories: ["product"],
      },
      {
        key: "builder-1" as HostKey,
        hostname: "fff-abcd1234-builder-1",
        paseo_password_secret: arn("paseo-password-builder-1"),
        lanes: { epic: 1, issue: 1 },
      },
    ]);
  });

  test("leaves out what an incomplete host does not declare, never defaulting it", () => {
    const instance: FactoryInstance = {
      schema_version: 2,
      hosts: [{ key: "builder-1" as HostKey }],
      foreman: { host: "builder-1" as HostKey },
    };
    expect(foremanTargetsOf(instance, FACTORY_ID)).toEqual([
      { key: "builder-1" as HostKey, hostname: "fff-abcd1234-builder-1" },
    ]);
  });

  test("none while factory.json declares no host", () => {
    expect(foremanTargetsOf({ schema_version: 2 }, FACTORY_ID)).toEqual([]);
    expect(foremanTargetsOf({ schema_version: 2, hosts: [] }, FACTORY_ID)).toEqual([]);
  });
});

describe("a factory without a public foreman or operators projects what it did (foreman §What the foreman is told)", () => {
  const FOREMAN = {
    host: "builder-2" as HostKey,
    dispatch: { enabled: true, interval: "15min", provider: "claude" },
  };
  // Every field a projection carries today: credentials, the log archive, a foreman with its
  // dispatch settings, repositories and targets, on one host of three.
  const instance: FactoryInstance = {
    schema_version: 2,
    factory_id: FACTORY_ID,
    aws: { account_id: "123456789012", region: "eu-west-2" },
    log_archive: { enabled: true },
    credentials: { github_token_secret: arn("github-token") },
    repositories: [
      {
        key: "product",
        remote: "https://github.com/example/product",
        path: "product",
        branch: "main",
      },
    ],
    hosts: [
      {
        key: "builder-1" as HostKey,
        lanes: { epic: 1, issue: 1 },
        paseo_password_secret: arn("paseo-password-builder-1"),
        repositories: ["product"],
      },
      {
        key: "builder-2" as HostKey,
        lanes: { epic: 2, issue: 0 },
        paseo_password_secret: arn("paseo-password-builder-2"),
      },
      { key: "builder-3" as HostKey, lanes: { epic: 0, issue: 1 } },
    ],
    foreman: FOREMAN,
  };
  /** Each host's projection digest, by the CLI's own SHA-256, pinned before `foreman.public`. */
  const PINNED = [
    "7ceb435b282e29cfebf73ef2e40cde5ea1fdef8e481da609904f6174213d516f",
    "f587235a48fa030f40b17659f4dee603626d7f8f6ca96e8f92efc23a7655f139",
    "6e758e0584326a5d8148cd82c0624cbae96f7a3612a6deec9c530dc905f18aaf",
  ];
  const digests = (factory: FactoryInstance) =>
    projectHosts(factory, FACTORY_ID, "0.3.0" as Release).map((projection) =>
      hostProjectionSha256(projection, sha256Text),
    );

  test("every host's projection digest is the one projected before public foremen", () => {
    // A digest that moves is a configuration every worker of an unchanged factory.json would be
    // told it has not got.
    expect(digests(instance)).toEqual(PINNED);
  });

  test("declaring one changes the foreman's host's digest alone", () => {
    const declared = digests({ ...instance, foreman: { ...FOREMAN, public: PUBLIC } });
    expect(declared[0]).toBe(PINNED[0]);
    expect(declared[1]).not.toBe(PINNED[1]);
    expect(declared[2]).toBe(PINNED[2]);
  });

  test("naming operators changes the foreman's host's digest alone", () => {
    const named = digests({
      ...instance,
      foreman: { ...FOREMAN, operators: ["alice@example.com"] },
    });
    expect(named[0]).toBe(PINNED[0]);
    expect(named[1]).not.toBe(PINNED[1]);
    expect(named[2]).toBe(PINNED[2]);
  });
});
