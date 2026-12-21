import { describe, expect, test } from "bun:test";
import { inspect } from "node:util";
import type { FactoryId, FactoryInstance, SecretReference } from "../../src/domain/instance";
import { parseFactoryInstance } from "../../src/domain/instance";
import {
  classifySecrets,
  MAX_SECRET_BYTES,
  ownsSecret,
  readSecretMaterial,
  resolveSecretTarget,
  SecretMaterial,
  secretReference,
  secretReferences,
  secretRegion,
  secretTags,
  withSecretReference,
} from "../../src/domain/secrets";

const VALUE = "tskey-auth-kSECRETVALUE-0123456789";
const ARN =
  "arn:aws:secretsmanager:eu-west-2:123456789012:secret:fff-abcd1234/tailscale-auth-key-AbCdEf" as SecretReference;
const ADMIN_ARN =
  "arn:aws:secretsmanager:eu-west-2:123456789012:secret:fff-abcd1234/tailscale-admin-client-AbCdEf" as SecretReference;
const PASEO_ARN =
  "arn:aws:secretsmanager:eu-west-2:123456789012:secret:fff-abcd1234/builder-2/paseo-password-AbCdEf" as SecretReference;

function instance(document: Record<string, unknown>): FactoryInstance {
  const parsed = parseFactoryInstance({ schema_version: 2, ...document });
  if (!parsed.valid) throw new Error(JSON.stringify(parsed.issues));
  return parsed.instance;
}

const FACTORY = instance({
  factory_id: "fff-abcd1234",
  name: "Test",
  tailscale: { tag: "tag:factory" },
  hosts: [{ key: "builder-1" }, { key: "builder-2", instance_type: "m7i.large" }],
});

const GOOGLE_CLIENT_ARN =
  "arn:aws:secretsmanager:eu-west-2:123456789012:secret:fff-abcd1234/foreman-google-client-AbCdEf" as SecretReference;
const IDENTITY = {
  kind: "google_workspace",
  hosted_domain: "clientco.example",
  client_id: "1234-abc.apps.googleusercontent.com",
};

/** `FACTORY` with a public foreman on builder-1, its identity without a client secret. */
const PUBLIC_FACTORY = instance({
  factory_id: "fff-abcd1234",
  network: {
    secondary_availability_zone: "eu-west-2b",
    secondary_public_subnet_cidr: "10.0.2.0/24",
  },
  hosts: [{ key: "builder-1" }],
  foreman: {
    host: "builder-1",
    public: {
      domain_name: "foreman.clientco.example",
      certificate_arn:
        "arn:aws:acm:eu-west-2:123456789012:certificate/0f1e2d3c-4b5a-4978-8a9b-0c1d2e3f4a5b",
      identity: IDENTITY,
    },
    dispatch: { enabled: false },
  },
});

describe("SecretMaterial", () => {
  test("never shows its value when printed, interpolated, inspected or serialized", () => {
    const material = new SecretMaterial(VALUE);
    expect(material.reveal()).toBe(VALUE);
    expect(`${material}`).toBe("[secret]");
    expect(String(material)).toBe("[secret]");
    expect(JSON.stringify({ material })).toBe('{"material":"[secret]"}');
    expect(inspect(material)).toBe("[secret]");
    expect(Object.keys(material)).toEqual([]);
  });
});

describe("readSecretMaterial", () => {
  test("a hidden prompt's answer is taken as typed", () => {
    const read = readSecretMaterial(` ${VALUE} `, "prompt");
    expect(read.ok && read.material.reveal()).toBe(` ${VALUE} `);
  });

  test.each([
    [`${VALUE}\n`, VALUE],
    [`${VALUE}\r\n`, VALUE],
    [`${VALUE}\n\n`, `${VALUE}\n`],
    [VALUE, VALUE],
  ])("standard input drops one final line ending", (raw, expected) => {
    const read = readSecretMaterial(raw, "input");
    expect(read.ok && read.material.reveal()).toBe(expected);
  });

  test.each([
    ["", "prompt"],
    ["   ", "prompt"],
    ["\n", "input"],
  ] as const)("empty material %j from %s is refused", (raw, source) => {
    expect(readSecretMaterial(raw, source)).toEqual({ ok: false, reason: "empty" });
  });

  test("material over Secrets Manager's size limit is refused, counted in UTF-8 bytes", () => {
    expect(readSecretMaterial("a".repeat(MAX_SECRET_BYTES), "prompt").ok).toBe(true);
    expect(readSecretMaterial("é".repeat(MAX_SECRET_BYTES / 2 + 1), "prompt")).toEqual({
      ok: false,
      reason: "too_large",
    });
  });
});

describe("resolveSecretTarget", () => {
  test("the Tailscale auth key goes to tailscale.auth_key_secret, named under the factory ID", () => {
    expect(resolveSecretTarget(FACTORY, "tailscale-auth-key", undefined) as unknown).toEqual({
      ok: true,
      target: {
        name: "tailscale-auth-key",
        field: "tailscale.auth_key_secret",
        secretName: "fff-abcd1234/tailscale-auth-key",
        description: "Tailscale auth key of factory fff-abcd1234",
        factoryId: "fff-abcd1234",
      },
    });
  });

  test("the Tailscale admin client goes to tailscale.admin_client_secret, named under the factory ID", () => {
    expect(resolveSecretTarget(FACTORY, "tailscale-admin-client", undefined) as unknown).toEqual({
      ok: true,
      target: {
        name: "tailscale-admin-client",
        field: "tailscale.admin_client_secret",
        secretName: "fff-abcd1234/tailscale-admin-client",
        description: "Tailscale admin client of factory fff-abcd1234",
        factoryId: "fff-abcd1234",
      },
    });
  });

  test.each([
    ["github-token", "credentials.github_token_secret", "GitHub token"],
    ["anthropic-api-key", "credentials.anthropic_api_key_secret", "Anthropic API key"],
    ["openai-api-key", "credentials.openai_api_key_secret", "OpenAI API key"],
  ])("the API credential %s goes to %s, named under the factory ID", (name, field, what) => {
    expect(resolveSecretTarget(FACTORY, name, undefined) as unknown).toEqual({
      ok: true,
      target: {
        name,
        field,
        secretName: `fff-abcd1234/${name}`,
        description: `${what} of factory fff-abcd1234`,
        factoryId: "fff-abcd1234",
      },
    });
  });

  test("a public foreman's Google client goes to foreman.public.identity.client_secret_secret, named under the factory ID", () => {
    expect(
      resolveSecretTarget(PUBLIC_FACTORY, "foreman-google-client", undefined) as unknown,
    ).toEqual({
      ok: true,
      target: {
        name: "foreman-google-client",
        field: "foreman.public.identity.client_secret_secret",
        secretName: "fff-abcd1234/foreman-google-client",
        description: "Google OAuth client of the public foreman of factory fff-abcd1234",
        factoryId: "fff-abcd1234",
      },
    });
  });

  test("a Paseo password goes to its host's paseo_password_secret", () => {
    expect(resolveSecretTarget(FACTORY, "paseo-password", "builder-2") as unknown).toEqual({
      ok: true,
      target: {
        name: "paseo-password",
        field: "hosts[1].paseo_password_secret",
        secretName: "fff-abcd1234/builder-2/paseo-password",
        description: "Paseo password of host builder-2 of factory fff-abcd1234",
        factoryId: "fff-abcd1234",
        hostKey: "builder-2",
      },
    });
  });

  test.each([
    [
      "an unknown name, never echoed",
      FACTORY,
      VALUE,
      undefined,
      "unknown secret name; expected tailscale-auth-key, tailscale-admin-client, paseo-password, " +
        "github-token, anthropic-api-key, openai-api-key or foreman-google-client",
    ],
    [
      "a host for a public foreman's Google client",
      PUBLIC_FACTORY,
      "foreman-google-client",
      "builder-1",
      "foreman-google-client belongs to the whole factory and takes no --host",
    ],
    [
      "a Google client for a foreman that is not public",
      FACTORY,
      "foreman-google-client",
      undefined,
      "foreman-google-client belongs to a public foreman: declare foreman.public in factory.json first",
    ],
    [
      "a factory without an ID",
      instance({}),
      "tailscale-auth-key",
      undefined,
      "factory.json needs factory_id before a secret can be named",
    ],
    [
      "a host for the factory-wide key",
      FACTORY,
      "tailscale-auth-key",
      "builder-1",
      "tailscale-auth-key belongs to the whole factory and takes no --host",
    ],
    [
      "a host for the factory-wide admin client",
      FACTORY,
      "tailscale-admin-client",
      "builder-1",
      "tailscale-admin-client belongs to the whole factory and takes no --host",
    ],
    ...["github-token", "anthropic-api-key", "openai-api-key"].map(
      (name) =>
        [
          `a host for the factory-wide ${name}`,
          FACTORY,
          name,
          "builder-1",
          `${name} belongs to the whole factory and takes no --host`,
        ] as const,
    ),
    [
      "a Paseo password without a host",
      FACTORY,
      "paseo-password",
      undefined,
      "paseo-password belongs to one host: name it with --host KEY",
    ],
    [
      "a malformed host key, never echoed",
      FACTORY,
      "paseo-password",
      VALUE,
      "--host must be a host key declared in factory.json",
    ],
    [
      "an undeclared host",
      FACTORY,
      "paseo-password",
      "builder-9",
      'host "builder-9" is not declared in factory.json',
    ],
  ])("refuses %s", (_, factory, name, host, message) => {
    expect(resolveSecretTarget(factory, name, host)).toEqual({ ok: false, message });
  });
});

describe("secret references in factory.json", () => {
  test("setting the Tailscale reference keeps every other field and their order", () => {
    const target = resolveSecretTarget(FACTORY, "tailscale-auth-key", undefined);
    if (!target.ok) throw new Error(target.message);
    expect(secretReference(FACTORY, target.target)).toBeUndefined();
    const updated = withSecretReference(FACTORY, target.target, ARN);
    expect(updated.tailscale).toEqual({ tag: "tag:factory", auth_key_secret: ARN });
    expect(Object.keys(updated)).toEqual(Object.keys(FACTORY));
    expect(updated.hosts).toEqual(FACTORY.hosts);
    expect(FACTORY.tailscale?.auth_key_secret).toBeUndefined();
    expect(secretReference(updated, target.target)).toBe(ARN);
    expect(parseFactoryInstance(updated).valid).toBe(true);
  });

  test("setting the admin client reference leaves the auth key's alone, and the reverse", () => {
    const admin = resolveSecretTarget(FACTORY, "tailscale-admin-client", undefined);
    const key = resolveSecretTarget(FACTORY, "tailscale-auth-key", undefined);
    if (!admin.ok || !key.ok) throw new Error("expected both targets");
    const withKey = withSecretReference(FACTORY, key.target, ARN);
    expect(secretReference(withKey, admin.target)).toBeUndefined();
    const updated = withSecretReference(withKey, admin.target, ADMIN_ARN);
    expect(updated.tailscale).toEqual({
      tag: "tag:factory",
      auth_key_secret: ARN,
      admin_client_secret: ADMIN_ARN,
    });
    expect(secretReference(updated, admin.target)).toBe(ADMIN_ARN);
    expect(secretReference(updated, key.target)).toBe(ARN);
    expect(updated.hosts).toEqual(FACTORY.hosts);
    expect(parseFactoryInstance(updated).valid).toBe(true);
  });

  test("each API credential's reference lands under credentials, leaving the rest alone", () => {
    let updated = FACTORY;
    const arns: Record<string, SecretReference> = {};
    for (const name of ["github-token", "anthropic-api-key", "openai-api-key"]) {
      const target = resolveSecretTarget(updated, name, undefined);
      if (!target.ok) throw new Error(target.message);
      expect(secretReference(updated, target.target)).toBeUndefined();
      const arn =
        `arn:aws:secretsmanager:eu-west-2:123456789012:secret:fff-abcd1234/${name}-AbCdEf` as SecretReference;
      arns[name] = arn;
      updated = withSecretReference(updated, target.target, arn);
      expect(secretReference(updated, target.target)).toBe(arn);
    }
    expect(updated.credentials as unknown).toEqual({
      github_token_secret: arns["github-token"],
      anthropic_api_key_secret: arns["anthropic-api-key"],
      openai_api_key_secret: arns["openai-api-key"],
    });
    expect(updated.tailscale).toEqual(FACTORY.tailscale);
    expect(updated.hosts).toEqual(FACTORY.hosts);
    expect(Object.keys(updated)).toEqual([...Object.keys(FACTORY), "credentials"]);
    expect(parseFactoryInstance(updated).valid).toBe(true);
  });

  test("a factory without a tailscale block gets one", () => {
    const bare = instance({ factory_id: "fff-abcd1234" });
    const target = resolveSecretTarget(bare, "tailscale-auth-key", undefined);
    if (!target.ok) throw new Error(target.message);
    expect(withSecretReference(bare, target.target, ARN).tailscale).toEqual({
      auth_key_secret: ARN,
    });
  });

  test("setting a Paseo reference changes only that host", () => {
    const target = resolveSecretTarget(FACTORY, "paseo-password", "builder-2");
    if (!target.ok) throw new Error(target.message);
    const updated = withSecretReference(FACTORY, target.target, PASEO_ARN);
    expect(updated.hosts as unknown).toEqual([
      { key: "builder-1" },
      { key: "builder-2", instance_type: "m7i.large", paseo_password_secret: PASEO_ARN },
    ]);
    expect(secretReference(updated, target.target)).toBe(PASEO_ARN);
    expect(
      secretReference(instance({ factory_id: "fff-abcd1234" }), target.target),
    ).toBeUndefined();
  });

  test("setting a public foreman's Google client changes only its identity's reference", () => {
    const target = resolveSecretTarget(PUBLIC_FACTORY, "foreman-google-client", undefined);
    if (!target.ok) throw new Error(target.message);
    expect(secretReference(PUBLIC_FACTORY, target.target)).toBeUndefined();
    const updated = withSecretReference(PUBLIC_FACTORY, target.target, GOOGLE_CLIENT_ARN);
    expect(updated.foreman?.public?.identity as unknown).toEqual({
      ...IDENTITY,
      client_secret_secret: GOOGLE_CLIENT_ARN,
    });
    const { identity: _updated, ...settings } = updated.foreman?.public ?? {};
    const { identity: _before, ...before } = PUBLIC_FACTORY.foreman?.public ?? {};
    expect(settings).toEqual(before);
    expect(Object.keys(updated.foreman ?? {})).toEqual(["host", "public", "dispatch"]);
    expect(updated.foreman?.dispatch).toEqual({ enabled: false });
    expect(Object.keys(updated)).toEqual(Object.keys(PUBLIC_FACTORY));
    expect(PUBLIC_FACTORY.foreman?.public?.identity.client_secret_secret).toBeUndefined();
    expect(secretReference(updated, target.target)).toBe(GOOGLE_CLIENT_ARN);
    expect(parseFactoryInstance(updated).valid).toBe(true);
    expect(secretReference(FACTORY, target.target)).toBeUndefined();
  });

  test("secrets carry the factory ID and managed-by tags", () => {
    expect(secretTags(FACTORY.factory_id as never)).toEqual({
      "fffactory:factory-id": "fff-abcd1234",
      "fffactory:managed-by": "fffactory",
    });
  });
});

describe("secret ownership (secrets §Deleting a factory's secrets)", () => {
  const ID = "acme" as FactoryId;
  const TAGS = { "fffactory:factory-id": "acme", "fffactory:managed-by": "fffactory" };

  function listed(name: string, tags: Record<string, string> = TAGS, pendingDeletion = false) {
    return {
      name,
      arn: `arn:aws:secretsmanager:eu-west-2:123456789012:secret:${name}-AbCdEf` as SecretReference,
      tags,
      pendingDeletion,
    };
  }

  test.each([
    ["its own name with both tags", listed("acme/tailscale-auth-key"), true],
    ["a host's secret with both tags", listed("acme/builder-1/paseo-password"), true],
    [
      "its own name without the managed-by tag",
      listed("acme/github-token", { "fffactory:factory-id": "acme" }),
      false,
    ],
    [
      "its own name managed by something else",
      listed("acme/github-token", { ...TAGS, "fffactory:managed-by": "terraform" }),
      false,
    ],
    ["its own name without the factory-id tag", listed("acme/github-token", {}), false],
    ["another factory's name with this factory's tags", listed("other/github-token"), false],
    ["a harness fffv source with this factory's tags", listed("fffv/anthropic-api-key"), false],
    ["a longer factory ID's name: acme-lab/ is not acme/", listed("acme-lab/github-token"), false],
    [
      "this name tagged for a longer factory ID",
      listed("acme/github-token", { ...TAGS, "fffactory:factory-id": "acme-lab" }),
      false,
    ],
    ["the bare prefix", listed("acme/"), false],
    ["the factory ID without a slash", listed("acme"), false],
  ])("%s: owned is %p", (_, secret, owned) => {
    expect(ownsSecret(ID, secret)).toBe(owned);
  });

  test("a longer factory ID owns its own secrets and not the shorter one's", () => {
    const lab = "acme-lab" as FactoryId;
    const tags = { ...TAGS, "fffactory:factory-id": "acme-lab" };
    expect(ownsSecret(lab, listed("acme-lab/github-token", tags))).toBe(true);
    expect(ownsSecret(lab, listed("acme/github-token", tags))).toBe(false);
    expect(ownsSecret(lab, listed("acme-lab/github-token"))).toBe(false);
  });

  test("every reference factory.json holds, each once", () => {
    const github = listed("acme/github-token").arn;
    const source = listed("fffv/anthropic-api-key").arn;
    const paseo = listed("acme/builder-1/paseo-password").arn;
    const references = secretReferences(
      instance({
        factory_id: "acme",
        tailscale: { tag: "tag:factory", auth_key_secret: ARN, admin_client_secret: ADMIN_ARN },
        credentials: { github_token_secret: github, anthropic_api_key_secret: source },
        hosts: [
          { key: "builder-1", paseo_password_secret: paseo },
          { key: "builder-2", paseo_password_secret: paseo },
          { key: "builder-3" },
        ],
        network: PUBLIC_FACTORY.network,
        foreman: {
          ...PUBLIC_FACTORY.foreman,
          public: {
            ...PUBLIC_FACTORY.foreman?.public,
            identity: { ...IDENTITY, client_secret_secret: GOOGLE_CLIENT_ARN },
          },
        },
      }),
    );
    expect(references).toEqual([ARN, ADMIN_ARN, github, source, paseo, GOOGLE_CLIENT_ARN]);
    expect(secretReferences(instance({ factory_id: "acme" }))).toEqual([]);
  });

  test("classifies listed secrets and references: owned, tagged not owned, referenced not owned", () => {
    const owned = listed("acme/tailscale-auth-key");
    const pending = listed("acme/github-token", TAGS, true);
    const untagged = listed("acme/openai-api-key", { "fffactory:factory-id": "acme" });
    const borrowed = listed("fffv/anthropic-api-key");
    const longer = listed("acme-lab/github-token", {
      ...TAGS,
      "fffactory:factory-id": "acme-lab",
    });
    const handMade =
      "arn:aws:secretsmanager:eu-west-2:123456789012:secret:hand/made-XyZ123" as SecretReference;
    const inventory = classifySecrets(
      ID,
      [owned, pending, untagged, borrowed, longer],
      [owned.arn, borrowed.arn, handMade],
    );
    expect(inventory.owned).toEqual([owned, pending] as never);
    expect(inventory.taggedNotOwned).toEqual([untagged, borrowed]);
    expect(inventory.referencedNotOwned).toEqual([borrowed.arn, handMade]);
  });

  test("a partial ARN in factory.json refers to the owned secret it names", () => {
    const owned = listed("acme/github-token");
    const partial = owned.arn.replace(/-AbCdEf$/, "") as SecretReference;
    const other = `${partial}-x` as SecretReference;
    const inventory = classifySecrets(ID, [owned], [partial, other]);
    expect(inventory.owned).toEqual([owned] as never);
    expect(inventory.referencedNotOwned).toEqual([other]);
  });

  test("nothing listed: every reference is referenced, not owned", () => {
    const inventory = classifySecrets(ID, [], [ARN]);
    expect(inventory).toEqual({ owned: [], taggedNotOwned: [], referencedNotOwned: [ARN] });
  });

  test("a secret's Region is the one its ARN names", () => {
    expect(secretRegion(ARN)).toBe("eu-west-2");
    expect(
      secretRegion(
        "arn:aws-us-gov:secretsmanager:us-gov-west-1:123456789012:secret:acme/github-token-AbCdEf" as SecretReference,
      ),
    ).toBe("us-gov-west-1");
  });
});
