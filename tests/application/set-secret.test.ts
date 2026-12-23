import { describe, expect, test } from "bun:test";
import { type SetSecretRequest, setSecret } from "../../src/application/set-secret";
import type { Release } from "../../src/domain/instance";
import { MAX_SECRET_BYTES } from "../../src/domain/secrets";
import { FAKE_CALLER, fakeCallerIdentity } from "../support/doctor-fakes";
import { fakePrompt, fakeSecretStore } from "../support/fake-secrets";
import { MemoryInstanceStore } from "../support/memory-instance-store";

const PATH = "/work/.fffactory/factory.json";
const VALUE = "tskey-auth-kSECRETVALUE-0123456789";
const ARN =
  "arn:aws:secretsmanager:eu-west-2:123456789012:secret:fff-abcd1234/tailscale-auth-key-AbCdEf";

const DOCUMENT = {
  schema_version: 2,
  factory_id: "fff-abcd1234",
  aws: { account_id: "123456789012", region: "eu-west-2" },
  tailscale: { tag: "tag:factory" },
  hosts: [{ key: "builder-1" }],
};

const IDENTITY = {
  kind: "google_workspace",
  hosted_domain: "clientco.example",
  client_id: "1234-abc.apps.googleusercontent.com",
};

/** `DOCUMENT` with a public foreman on builder-1, its client secret not yet set. */
const PUBLIC_DOCUMENT = {
  ...DOCUMENT,
  network: {
    secondary_availability_zone: "eu-west-2b",
    secondary_public_subnet_cidr: "10.0.2.0/24",
  },
  foreman: {
    host: "builder-1",
    public: {
      domain_name: "foreman.clientco.example",
      certificate_arn:
        "arn:aws:acm:eu-west-2:123456789012:certificate/0f1e2d3c-4b5a-4978-8a9b-0c1d2e3f4a5b",
      identity: IDENTITY,
    },
  },
};

function files(document: object = DOCUMENT) {
  return new MemoryInstanceStore({ [PATH]: `${JSON.stringify(document, null, 2)}\n` });
}

function request(overrides: Partial<SetSecretRequest> = {}): SetSecretRequest {
  return {
    path: PATH,
    name: "tailscale-auth-key",
    host: undefined,
    credentials: { source: "chain" },
    release: "0.3.0" as Release,
    ...overrides,
  };
}

function setup(
  options: {
    store?: MemoryInstanceStore;
    prompt?: ReturnType<typeof fakePrompt>;
    identity?: ReturnType<typeof fakeCallerIdentity>;
  } = {},
) {
  const store = options.store ?? files();
  const secrets = fakeSecretStore();
  const prompt = options.prompt ?? fakePrompt({ input: `${VALUE}\n` });
  const identity = options.identity ?? fakeCallerIdentity();
  const deps = {
    identity: identity.identity,
    store,
    secrets: secrets.store,
    prompt: prompt.prompt,
  };
  return { deps, store, secrets, prompt, identity };
}

describe("setSecret", () => {
  test("stores standard input in Secrets Manager and only its ARN in factory.json", async () => {
    const { deps, store, secrets } = setup();
    const result = await setSecret(deps, request());
    expect(result).toMatchObject({ kind: "stored", arn: ARN, created: true, reference: "added" });
    expect(secrets.writes).toEqual([
      {
        name: "fff-abcd1234/tailscale-auth-key",
        description: "Tailscale auth key of factory fff-abcd1234",
        tags: { "fffactory:factory-id": "fff-abcd1234", "fffactory:managed-by": "fffactory" },
        region: "eu-west-2",
        credentials: { source: "chain" },
        value: VALUE,
      },
    ]);
    const written = store.files[PATH] ?? "";
    expect(JSON.parse(written).tailscale).toEqual({ tag: "tag:factory", auth_key_secret: ARN });
    expect(written).not.toContain(VALUE);
    expect(JSON.stringify(result)).not.toContain(VALUE);
  });

  test("at a terminal, reads the material from a hidden prompt", async () => {
    const prompt = fakePrompt({ interactive: true, answers: [VALUE] });
    const { deps, secrets } = setup({ prompt });
    const result = await setSecret(deps, request());
    expect(result.kind).toBe("stored");
    expect(prompt.hidden).toEqual([
      "Tailscale auth key of factory fff-abcd1234 (input is hidden): ",
    ]);
    expect(prompt.asked).toEqual([]);
    expect(prompt.limits).toEqual([]);
    expect(secrets.writes[0]?.value).toBe(VALUE);
  });

  test("a Paseo password is stored for its host", async () => {
    const { deps, store, secrets } = setup();
    const result = await setSecret(deps, request({ name: "paseo-password", host: "builder-1" }));
    expect(result).toMatchObject({ kind: "stored", reference: "added" });
    expect(secrets.writes[0]?.name).toBe("fff-abcd1234/builder-1/paseo-password");
    expect(JSON.parse(store.files[PATH] ?? "").hosts).toEqual([
      {
        key: "builder-1",
        paseo_password_secret:
          "arn:aws:secretsmanager:eu-west-2:123456789012:secret:fff-abcd1234/builder-1/paseo-password-AbCdEf",
      },
    ]);
  });

  test("the Tailscale admin client is stored factory-wide beside the auth key", async () => {
    const { deps, store, secrets } = setup({
      store: files({ ...DOCUMENT, tailscale: { tag: "tag:factory", auth_key_secret: ARN } }),
    });
    const result = await setSecret(deps, request({ name: "tailscale-admin-client" }));
    expect(result).toMatchObject({ kind: "stored", created: true, reference: "added" });
    expect(secrets.writes).toEqual([
      {
        name: "fff-abcd1234/tailscale-admin-client",
        description: "Tailscale admin client of factory fff-abcd1234",
        tags: { "fffactory:factory-id": "fff-abcd1234", "fffactory:managed-by": "fffactory" },
        region: "eu-west-2",
        credentials: { source: "chain" },
        value: VALUE,
      },
    ]);
    const written = store.files[PATH] ?? "";
    expect(JSON.parse(written).tailscale).toEqual({
      tag: "tag:factory",
      auth_key_secret: ARN,
      admin_client_secret:
        "arn:aws:secretsmanager:eu-west-2:123456789012:secret:fff-abcd1234/tailscale-admin-client-AbCdEf",
    });
    expect(written).not.toContain(VALUE);
  });

  test("the Tailscale admin client takes no --host, refused before reaching AWS", async () => {
    const { deps, identity, secrets } = setup();
    const result = await setSecret(
      deps,
      request({ name: "tailscale-admin-client", host: "builder-1" }),
    );
    expect(result).toEqual({
      kind: "refused",
      message: "tailscale-admin-client belongs to the whole factory and takes no --host",
    });
    expect(identity.requests).toEqual([]);
    expect(secrets.writes).toEqual([]);
  });

  test.each([
    ["github-token", "github_token_secret", "GitHub token"],
    ["anthropic-api-key", "anthropic_api_key_secret", "Anthropic API key"],
    ["openai-api-key", "openai_api_key_secret", "OpenAI API key"],
  ])(
    "the API credential %s is stored factory-wide under credentials.%s, and rotates on rerun",
    async (name, field, what) => {
      const { deps, store, secrets } = setup();
      const arn = `arn:aws:secretsmanager:eu-west-2:123456789012:secret:fff-abcd1234/${name}-AbCdEf`;
      const first = await setSecret(deps, request({ name }));
      expect(first).toMatchObject({ kind: "stored", arn, created: true, reference: "added" });
      expect(secrets.writes).toEqual([
        {
          name: `fff-abcd1234/${name}`,
          description: `${what} of factory fff-abcd1234`,
          tags: { "fffactory:factory-id": "fff-abcd1234", "fffactory:managed-by": "fffactory" },
          region: "eu-west-2",
          credentials: { source: "chain" },
          value: VALUE,
        },
      ]);
      const written = store.files[PATH] ?? "";
      expect(JSON.parse(written)).toEqual({ ...DOCUMENT, credentials: { [field]: arn } });
      expect(written).not.toContain(VALUE);
      expect(JSON.stringify(first)).not.toContain(VALUE);

      const writes = store.writes.length;
      const again = await setSecret(deps, request({ name }));
      expect(again).toMatchObject({ kind: "stored", arn, created: false, reference: "unchanged" });
      expect(secrets.writes.map((write) => write.name)).toEqual([
        `fff-abcd1234/${name}`,
        `fff-abcd1234/${name}`,
      ]);
      expect(store.writes).toHaveLength(writes);
    },
  );

  test.each(["github-token", "anthropic-api-key", "openai-api-key"])(
    "the API credential %s takes no --host, refused before reaching AWS",
    async (name) => {
      const { deps, identity, secrets } = setup();
      expect(await setSecret(deps, request({ name, host: "builder-1" }))).toEqual({
        kind: "refused",
        message: `${name} belongs to the whole factory and takes no --host`,
      });
      expect(identity.requests).toEqual([]);
      expect(secrets.writes).toEqual([]);
    },
  );

  test("a public foreman's Google client is stored factory-wide, its ARN set in the foreman's identity", async () => {
    const { deps, store, secrets } = setup({ store: files(PUBLIC_DOCUMENT) });
    const arn =
      "arn:aws:secretsmanager:eu-west-2:123456789012:secret:fff-abcd1234/foreman-google-client-AbCdEf";
    const result = await setSecret(deps, request({ name: "foreman-google-client" }));
    expect(result).toMatchObject({ kind: "stored", arn, created: true, reference: "added" });
    expect(secrets.writes).toEqual([
      {
        name: "fff-abcd1234/foreman-google-client",
        description: "Google OAuth client of the public foreman of factory fff-abcd1234",
        tags: { "fffactory:factory-id": "fff-abcd1234", "fffactory:managed-by": "fffactory" },
        region: "eu-west-2",
        credentials: { source: "chain" },
        value: VALUE,
      },
    ]);
    const written = store.files[PATH] ?? "";
    const foreman = PUBLIC_DOCUMENT.foreman;
    expect(JSON.parse(written)).toEqual({
      ...PUBLIC_DOCUMENT,
      foreman: {
        ...foreman,
        public: { ...foreman.public, identity: { ...IDENTITY, client_secret_secret: arn } },
      },
    });
    expect(written).not.toContain(VALUE);
    expect(JSON.stringify(result)).not.toContain(VALUE);
  });

  test.each([
    [
      "a foreman that is not public",
      DOCUMENT,
      undefined,
      "foreman-google-client belongs to a public foreman: declare foreman.public in factory.json first",
    ],
    [
      "a host given",
      PUBLIC_DOCUMENT,
      "builder-1",
      "foreman-google-client belongs to the whole factory and takes no --host",
    ],
  ])(
    "a Google client for %s is refused before reaching AWS",
    async (_, document, host, message) => {
      const { deps, identity, secrets, store } = setup({ store: files(document) });
      expect(await setSecret(deps, request({ name: "foreman-google-client", host }))).toEqual({
        kind: "refused",
        message,
      });
      expect(identity.requests).toEqual([]);
      expect(secrets.writes).toEqual([]);
      expect(store.writes).toEqual([]);
    },
  );

  test("setting it again stores a new value and leaves factory.json as it is", async () => {
    const { deps, store } = setup();
    await setSecret(deps, request());
    const writes = store.writes.length;
    const again = await setSecret(deps, request());
    expect(again).toMatchObject({ kind: "stored", created: false, reference: "unchanged" });
    expect(store.writes).toHaveLength(writes);
  });

  test("a different reference already in factory.json is replaced", async () => {
    const other = "arn:aws:secretsmanager:eu-west-2:123456789012:secret:hand-made-XyZabc";
    const { deps, store } = setup({
      store: files({ ...DOCUMENT, tailscale: { tag: "tag:factory", auth_key_secret: other } }),
    });
    const result = await setSecret(deps, request());
    expect(result).toMatchObject({ kind: "stored", reference: "replaced" });
    expect(JSON.parse(store.files[PATH] ?? "").tailscale.auth_key_secret).toBe(ARN);
  });

  test("the account check comes before any material is read or written", async () => {
    const identity = fakeCallerIdentity({
      kind: "caller",
      caller: { ...FAKE_CALLER, account: "210987654321" },
    });
    const prompt = fakePrompt({ input: VALUE });
    const { deps, secrets, store } = setup({ identity, prompt });
    const result = await setSecret(deps, request());
    expect(result).toMatchObject({
      kind: "wrong_account",
      requirement: { allowed: false, verdict: { kind: "mismatch", expected: "123456789012" } },
    });
    expect(identity.requests).toEqual([{ credentials: { source: "chain" }, region: "eu-west-2" }]);
    expect(prompt.limits).toEqual([]);
    expect(secrets.writes).toEqual([]);
    expect(store.writes).toEqual([]);
  });

  test.each([
    [
      "a missing factory ID",
      { ...DOCUMENT, factory_id: undefined },
      "factory.json needs factory_id before a secret can be named",
    ],
    [
      "a missing Region",
      { ...DOCUMENT, aws: { account_id: "123456789012" } },
      "factory.json needs aws.region: secrets are stored in the factory Region",
    ],
  ])("refuses %s before reaching AWS", async (_, document, message) => {
    const { deps, identity, secrets } = setup({ store: files(document) });
    expect(await setSecret(deps, request())).toEqual({ kind: "refused", message });
    expect(identity.requests).toEqual([]);
    expect(secrets.writes).toEqual([]);
  });

  test("the CLI/pin match guard refuses another release before reaching AWS (plan-apply §CLI/pin match guard)", async () => {
    const { deps, identity, secrets, store, prompt } = setup({
      store: files({ ...DOCUMENT, release: "0.2.0" }),
    });
    const result = await setSecret(deps, request());
    expect(result).toMatchObject({ kind: "release_mismatch" });
    expect(result.kind === "release_mismatch" && result.message).toStartWith(
      "factory.json pins another fffactory release than this one, 0.3.0:",
    );
    expect(identity.requests).toEqual([]);
    expect(prompt.limits).toEqual([]);
    expect(secrets.writes).toEqual([]);
    expect(store.writes).toEqual([]);
  });

  test("the pinned release, or a factory.json that pins none yet, may store a secret", async () => {
    for (const release of ["0.3.0", undefined]) {
      const { deps } = setup({ store: files({ ...DOCUMENT, release }) });
      expect((await setSecret(deps, request())).kind).toBe("stored");
    }
  });

  test("an invalid factory.json is refused with its issues", async () => {
    const { deps, identity } = setup({ store: files({ schema_version: 3 }) });
    const result = await setSecret(deps, request());
    expect(result).toMatchObject({ kind: "invalid", issues: [{ path: "schema_version" }] });
    expect(identity.requests).toEqual([]);
  });

  test.each([
    ["a cancelled prompt", fakePrompt({ interactive: true, answers: [undefined] }), "cancelled"],
    ["an empty prompt answer", fakePrompt({ interactive: true, answers: [""] }), "empty"],
    ["empty standard input", fakePrompt({ input: "\n" }), "empty"],
    [
      "oversized standard input",
      fakePrompt({ input: "a".repeat(MAX_SECRET_BYTES + 3) }),
      "too_large",
    ],
  ])("%s stores nothing", async (_, prompt, reason) => {
    const { deps, secrets, store } = setup({ prompt });
    expect((await setSecret(deps, request())) as unknown).toEqual({ kind: "no_material", reason });
    expect(secrets.writes).toEqual([]);
    expect(store.writes).toEqual([]);
  });

  test("standard input may carry one line ending past the size limit", async () => {
    const prompt = fakePrompt({ input: `${"a".repeat(MAX_SECRET_BYTES)}\r\n` });
    const { deps } = setup({ prompt });
    expect((await setSecret(deps, request())).kind).toBe("stored");
    expect(prompt.limits).toEqual([MAX_SECRET_BYTES + 2]);
  });

  test("a factory.json that became invalid meanwhile keeps its contents; the ARN is reported", async () => {
    const { deps, store } = setup();
    const invalid = '{"schema_version": 3}\n';
    const write = deps.secrets.write;
    const racing = {
      ...deps,
      secrets: {
        ...deps.secrets,
        write: async (...args: Parameters<typeof write>) => {
          store.files[PATH] = invalid;
          return write(...args);
        },
      },
    };
    const result = await setSecret(racing, request());
    expect(result).toMatchObject({ kind: "stored_unreferenced", arn: ARN });
    expect(store.files[PATH]).toBe(invalid);
  });

  test("a public foreman withdrawn meanwhile keeps factory.json as it is; the ARN is reported", async () => {
    const { deps, store } = setup({ store: files(PUBLIC_DOCUMENT) });
    const write = deps.secrets.write;
    const racing = {
      ...deps,
      secrets: {
        ...deps.secrets,
        write: async (...args: Parameters<typeof write>) => {
          store.files[PATH] = `${JSON.stringify(DOCUMENT)}\n`;
          return write(...args);
        },
      },
    };
    const result = await setSecret(racing, request({ name: "foreman-google-client" }));
    expect(result.kind).toBe("stored_unreferenced");
    expect(store.writes).toEqual([]);
  });

  test("a host removed meanwhile keeps factory.json as it is; the ARN is reported", async () => {
    const { deps, store } = setup();
    const write = deps.secrets.write;
    const racing = {
      ...deps,
      secrets: {
        ...deps.secrets,
        write: async (...args: Parameters<typeof write>) => {
          store.files[PATH] = `${JSON.stringify({ ...DOCUMENT, hosts: [] })}\n`;
          return write(...args);
        },
      },
    };
    const result = await setSecret(racing, request({ name: "paseo-password", host: "builder-1" }));
    expect(result.kind).toBe("stored_unreferenced");
    expect(store.writes).toEqual([]);
  });
});
