import { describe, expect, test } from "bun:test";
import Ajv2020 from "ajv/dist/2020";
import example from "../../examples/factory.json";
import publicExample from "../../examples/factory-public-foreman.json";
import schema from "../../schemas/factory.schema.json";
import { assessCompleteness, parseFactoryInstance } from "../../src/domain/instance";

// The published JSON Schema serves editors; the domain validator is authoritative.
// These cases keep their structural rules in agreement.
const schemaAccepts = new Ajv2020({ allErrors: true }).compile(schema);

const ARN = "arn:aws:secretsmanager:us-east-1:123456789012:secret:x-AbCdEf";
const repository = { key: "r", remote: "https://github.com/a/b.git", path: "r", branch: "main" };
const CERTIFICATE =
  "arn:aws:acm:us-east-1:123456789012:certificate/0f1e2d3c-4b5a-4978-8a9b-0c1d2e3f4a5b";
const IDENTITY = {
  kind: "google_workspace",
  hosted_domain: "clientco.com",
  client_id: "1234-abc.apps.googleusercontent.com",
};
const PUBLIC = {
  domain_name: "foreman.clientco.com",
  certificate_arn: CERTIFICATE,
  identity: IDENTITY,
};
const SECONDARY = {
  secondary_availability_zone: "us-east-1b",
  secondary_public_subnet_cidr: "10.0.2.0/24",
};

/** A document whose foreman, on host `a`, has `fields` over `PUBLIC`, with `network`. */
const publicForeman = (fields: object = {}, network: object = SECONDARY) => ({
  schema_version: 2,
  network,
  hosts: [{ key: "a" }],
  foreman: { host: "a", public: { ...PUBLIC, ...fields } },
});

/** A document whose foreman, on host `a`, names `operators`. */
const operating = (operators: unknown) => ({
  schema_version: 2,
  hosts: [{ key: "a" }],
  foreman: { host: "a", operators },
});

const valid: Record<string, unknown>[] = [
  { schema_version: 2 },
  example,
  publicExample,
  publicForeman(),
  publicForeman({ allowed_cidrs: ["203.0.113.0/24", "0.0.0.0/1", "10.0.0.0/10"] }),
  publicForeman({ identity: { ...IDENTITY, client_secret_secret: ARN } }),
  publicForeman({ domain_name: "xn--bcher-kva.example" }),
  operating(["alice@example.com"]),
  operating(["alice@example.com", "bob@github", "a".repeat(320), "é".repeat(320)]),
  { schema_version: 2, network: SECONDARY },
  {
    schema_version: 2,
    network: { vpc_cidr: "0.0.0.0/0", public_subnet_cidr: "255.255.255.255/32" },
  },
  { schema_version: 2, network: { vpc_cidr: "010.001.0.09/9", public_subnet_cidr: "10.0.0.0/19" } },
  { schema_version: 2, repositories: [{ ...repository, path: "a/b.c/..d" }] },
  { schema_version: 2, hosts: [{ key: "a", paseo_password_secret: ARN, repositories: [] }] },
  { schema_version: 2, tailscale: { auth_key_secret: ARN, admin_client_secret: ARN } },
  {
    schema_version: 2,
    credentials: {
      github_token_secret: ARN,
      anthropic_api_key_secret: ARN,
      openai_api_key_secret: ARN,
    },
  },
  { schema_version: 2, credentials: {} },
  { schema_version: 2, log_archive: { enabled: true } },
  { schema_version: 2, log_archive: { enabled: false } },
  { schema_version: 2, hosts: [{ key: "a", interactive_logins: [] }] },
  { schema_version: 2, hosts: [{ key: "a", lanes: { epic: 2, issue: 0 } }] },
  { schema_version: 2, hosts: [{ key: "a", lanes: { epic: 0, issue: 16 } }] },
  {
    schema_version: 2,
    hosts: [{ key: "a", interactive_logins: ["github", "anthropic", "openai"] }],
  },
  { schema_version: 2, hosts: [{ key: "a" }], foreman: { host: "a" } },
  { schema_version: 2, hosts: [{ key: "a" }], foreman: { host: "a", dispatch: {} } },
  {
    schema_version: 2,
    hosts: [{ key: "a" }],
    foreman: { host: "a", dispatch: { enabled: false } },
  },
  {
    schema_version: 2,
    hosts: [{ key: "a" }, { key: "b" }],
    foreman: {
      host: "b",
      dispatch: {
        enabled: true,
        interval: "1h 30min",
        provider: "codex",
        model: "configured",
        mode: "default",
      },
    },
  },
];

const invalid: Record<string, unknown>[] = [
  {},
  { schema_version: 1 },
  { schema_version: 3 },
  { schema_version: 1, hosts: [{ key: "a", dispatch: { enabled: false } }] },
  { schema_version: 2, extra: true },
  { schema_version: 2, constructor: 1 },
  { schema_version: 2, toString: "x" },
  JSON.parse('{"schema_version":2,"__proto__":{"a":1}}'),
  { schema_version: 2, hosts: [{ key: "a", hasOwnProperty: "x" }] },
  { schema_version: 2, network: { valueOf: "x" } },
  JSON.parse('{"schema_version":2,"hosts":[{"key":"a","__proto__":{"a":1}}]}'),
  { schema_version: 2, release: "v1" },
  { schema_version: 2, factory_id: "ab" },
  { schema_version: 2, factory_id: "a".repeat(21) },
  { schema_version: 2, factory_id: "bad-" },
  { schema_version: 2, name: " " },
  { schema_version: 2, aws: { account_id: "1234567890123" } },
  { schema_version: 2, aws: { region: "useast1" } },
  { schema_version: 2, state_backend: { bucket: "a" } },
  { schema_version: 2, network: { vpc_cidr: "256.0.0.0/8" } },
  { schema_version: 2, network: { vpc_cidr: "10.0.0.0/33" } },
  { schema_version: 2, network: { vpc_cidr: "10.0.0.0/08" } },
  { schema_version: 2, network: { vpc_cidr: "10.0.0.0/00" } },
  { schema_version: 2, network: { vpc_cidr: "0010.0.0.0/8" } },
  { schema_version: 2, network: { vpc_cidr: "10.0.0.0/032" } },
  { schema_version: 2, network: { availability_zone: "us-east-1" } },
  { schema_version: 2, tailscale: { tag: "tag:" } },
  { schema_version: 2, tailscale: { auth_key_secret: "tskey-auth-abc" } },
  { schema_version: 2, tailscale: { admin_client_secret: "tskey-client-abc" } },
  { schema_version: 2, tailscale: { admin_client_secret: 1 } },
  { schema_version: 2, repositories: [{ key: "r" }] },
  { schema_version: 2, repositories: [{ ...repository, path: "../r" }] },
  { schema_version: 2, repositories: [{ ...repository, path: "a/./b" }] },
  { schema_version: 2, repositories: [{ ...repository, remote: "https://gitlab.com/a/b" }] },
  { schema_version: 2, hosts: [{}] },
  { schema_version: 2, hosts: [{ key: "a", root_volume_gib: 8.5 }] },
  { schema_version: 2, hosts: [{ key: "a", paseo_password_secret: "hunter2" }] },
  { schema_version: 2, hosts: [{ key: "a", dispatch: { enabled: false } }] },
  { schema_version: 2, hosts: [{ key: "a", lanes: 1 }] },
  { schema_version: 2, hosts: [{ key: "a", lanes: null }] },
  { schema_version: 2, hosts: [{ key: "a", lanes: {} }] },
  { schema_version: 2, hosts: [{ key: "a", lanes: { epic: 1 } }] },
  { schema_version: 2, hosts: [{ key: "a", lanes: { issue: 1 } }] },
  { schema_version: 2, hosts: [{ key: "a", lanes: { epic: 1, issue: 1, review: 1 } }] },
  { schema_version: 2, hosts: [{ key: "a", lanes: { epic: 1.5, issue: 1 } }] },
  { schema_version: 2, hosts: [{ key: "a", lanes: { epic: "1", issue: 1 } }] },
  { schema_version: 2, hosts: [{ key: "a", lanes: { epic: 17, issue: 1 } }] },
  { schema_version: 2, hosts: [{ key: "a", lanes: { epic: 1, issue: -1 } }] },
  {
    schema_version: 2,
    repositories: [repository],
    hosts: [{ key: "a", repositories: ["r", "r"] }],
  },
  { schema_version: 2, hosts: [{ key: "a" }], foreman: "a" },
  { schema_version: 2, hosts: [{ key: "a" }], foreman: {} },
  { schema_version: 2, hosts: [{ key: "a" }], foreman: { host: "A" } },
  { schema_version: 2, hosts: [{ key: "a" }], foreman: { host: "a", lanes: 1 } },
  { schema_version: 2, hosts: [{ key: "a" }], foreman: { host: "a", dispatch: true } },
  { schema_version: 2, hosts: [{ key: "a" }], foreman: { host: "a", dispatch: { enabled: 1 } } },
  // Schema 2's dispatch never had the Paseo schedule's cron, timezone or directory.
  ...[{ cron: "*/15 * * * *" }, { timezone: "UTC" }, { cwd: "/home/factory" }].map((field) => ({
    schema_version: 2,
    hosts: [{ key: "a" }],
    foreman: { host: "a", dispatch: { enabled: false, ...field } },
  })),
  // The span's grammar; its bounds, 1min to 24h, are the domain's alone.
  ...["15m", "15 min", "1h30min", "1h  30min", " 15min", "015min", "1.5h", "15", ""].map(
    (interval) => ({
      schema_version: 2,
      hosts: [{ key: "a" }],
      foreman: { host: "a", dispatch: { interval } },
    }),
  ),
  { schema_version: 2, hosts: [{ key: "a" }], foreman: { host: "a", dispatch: { interval: 15 } } },
  { schema_version: 2, hosts: [{ key: "a" }], foreman: { host: "a", dispatch: { extra: "x" } } },
  { schema_version: 2, credentials: { github_token_secret: "ghp_pasted" } },
  { schema_version: 2, credentials: { anthropic_api_key_secret: "sk-ant-pasted" } },
  { schema_version: 2, credentials: { openai_api_key_secret: "sk-pasted" } },
  { schema_version: 2, credentials: { gitlab_token_secret: ARN } },
  { schema_version: 2, credentials: [ARN] },
  { schema_version: 2, hosts: [{ key: "a", interactive_logins: "github" }] },
  { schema_version: 2, hosts: [{ key: "a", interactive_logins: ["gitlab"] }] },
  { schema_version: 2, hosts: [{ key: "a", interactive_logins: ["github", "github"] }] },
  { schema_version: 2, log_archive: {} },
  { schema_version: 2, log_archive: true },
  { schema_version: 2, log_archive: { enabled: "true" } },
  { schema_version: 2, log_archive: { enabled: true, bucket: "example-logs" } },
  // A public foreman (instance-configuration §Public foreman): its structure; the certificate's
  // Region and account, an admitted block's network address, and the second subnet's zone and
  // block, are the domain's alone.
  publicForeman({}, {}),
  publicForeman({}, { secondary_availability_zone: "us-east-1b" }),
  { schema_version: 2, hosts: [{ key: "a" }], foreman: { host: "a", public: PUBLIC } },
  { schema_version: 2, network: { secondary_public_subnet_cidr: "10.0.2.0/24" } },
  { schema_version: 2, network: { ...SECONDARY, secondary_availability_zone: "us-east-1" } },
  { schema_version: 2, network: { ...SECONDARY, secondary_public_subnet_cidr: "10.0.2.0" } },
  publicForeman({ extra: true }),
  publicForeman({ domain_name: undefined }),
  publicForeman({ certificate_arn: undefined }),
  publicForeman({ identity: undefined }),
  publicForeman({ domain_name: "Foreman.ClientCo.com" }),
  publicForeman({ domain_name: "203.0.113.7" }),
  publicForeman({ domain_name: "foreman" }),
  publicForeman({ certificate_arn: ARN }),
  publicForeman({ certificate_arn: "arn:aws:acm:us-east-1:123456789012:certificate/x" }),
  publicForeman({ allowed_cidrs: [] }),
  publicForeman({ allowed_cidrs: ["203.0.113.0"] }),
  publicForeman({ allowed_cidrs: ["0.0.0.0/0"] }),
  publicForeman({ allowed_cidrs: ["203.0.113.0/24", "10.0.0.0/0"] }),
  publicForeman({ allowed_cidrs: "203.0.113.0/24" }),
  publicForeman({ identity: { ...IDENTITY, kind: "google" } }),
  publicForeman({ identity: { ...IDENTITY, kind: undefined } }),
  publicForeman({ identity: { ...IDENTITY, hosted_domain: undefined } }),
  publicForeman({ identity: { ...IDENTITY, hosted_domain: "ClientCo.com" } }),
  publicForeman({ identity: { ...IDENTITY, client_id: undefined } }),
  publicForeman({ identity: { ...IDENTITY, client_id: "1234-abc" } }),
  publicForeman({ identity: { ...IDENTITY, client_secret_secret: "GOCSPX-pasted" } }),
  publicForeman({ identity: { ...IDENTITY, allowed_emails: ["a@b.c"] } }),
  // The foreman's operators (instance-configuration §The foreman's operators): their structure;
  // distinctness without case is the domain's alone.
  operating([]),
  operating("alice@example.com"),
  operating([1]),
  operating([""]),
  operating(["alice example"]),
  operating(["a".repeat(321)]),
  operating(["alice@example.com", "alice@example.com"]),
];

describe("schemas/factory.schema.json", () => {
  test.each(valid.map((document) => [JSON.stringify(document), document]))(
    "agrees %s is valid",
    (_label, document) => {
      expect(schemaAccepts(document)).toBe(true);
      expect(parseFactoryInstance(document).valid).toBe(true);
    },
  );

  test.each(invalid.map((document) => [JSON.stringify(document), document]))(
    "agrees %s is invalid",
    (_label, document) => {
      expect(schemaAccepts(document)).toBe(false);
      expect(parseFactoryInstance(document).valid).toBe(false);
    },
  );
});

describe("foreman.operators' distinctness (instance-configuration §The foreman's operators)", () => {
  test("logins differing only in case: the schema cannot say so, validation refuses them", () => {
    const document = operating(["alice@example.com", "Alice@Example.com"]);
    expect(schemaAccepts(document)).toBe(true);
    expect(parseFactoryInstance(document).valid).toBe(false);
  });
});

describe("examples/factory.json (instance-configuration §Document, schema version 2)", () => {
  test("declares every host's lanes, one slot each", () => {
    expect(example.hosts.every((host) => host.lanes.epic === 1 && host.lanes.issue === 1)).toBe(
      true,
    );
  });

  test("its foreman ticks every 15 minutes", () => {
    expect(example.foreman.dispatch.interval).toBe("15min");
  });

  test("places its foreman, and no host declares dispatch", () => {
    expect(example.schema_version).toBe(2);
    expect(example.foreman.host).toBe(example.hosts[0]?.key ?? "");
    expect(example.hosts.every((host) => !("dispatch" in host))).toBe(true);
  });
});

describe("examples/factory-public-foreman.json (instance-configuration §Public foreman)", () => {
  test("is examples/factory.json with its foreman public and a second subnet, and nothing else", () => {
    const { foreman, network, ...rest } = publicExample;
    const { public: settings, ...tailnetForeman } = foreman;
    const { secondary_availability_zone, secondary_public_subnet_cidr, ...firstSubnet } = network;
    expect({ ...rest, network: firstSubnet, foreman: tailnetForeman }).toEqual(example);
    expect(settings.identity.kind).toBe("google_workspace");
    expect([secondary_availability_zone, secondary_public_subnet_cidr]).toEqual([
      "us-east-1b",
      "10.78.2.0/24",
    ]);
  });

  test("is valid and complete, its client secret set", () => {
    const parsed = parseFactoryInstance(publicExample);
    expect(parsed.valid && assessCompleteness(parsed.instance).complete).toBe(true);
  });
});
