import { describe, expect, test } from "bun:test";
import {
  assessCompleteness,
  deliveredAccounts,
  dispatchSettingsOf,
  type FactoryInstance,
  type HostKey,
  parseFactoryId,
  parseFactoryInstance,
  parseHostKey,
  readDispatchSettings,
  readOperators,
  readPlacement,
  readRepository,
} from "../../src/domain/instance";

const SECRET_ARN = "arn:aws:secretsmanager:us-east-1:123456789012:secret:factory/tailscale-AbCdEf";

function completeDocument(): Record<string, unknown> {
  return {
    schema_version: 2,
    release: "0.1.0",
    factory_id: "yaunder-v2",
    name: "Yaunder factory",
    aws: { account_id: "123456789012", region: "us-east-1" },
    state_backend: { bucket: "yaunder-v2-fffactory-state" },
    network: {
      vpc_cidr: "10.78.0.0/16",
      public_subnet_cidr: "10.78.1.0/24",
      availability_zone: "us-east-1a",
    },
    tailscale: { tag: "tag:software-factory", auth_key_secret: SECRET_ARN },
    repositories: [
      {
        key: "factory",
        remote: "https://github.com/yaunder/fffactory.git",
        path: "factory",
        branch: "main",
      },
    ],
    hosts: [
      {
        key: "builder-1",
        instance_type: "m7i.xlarge",
        root_volume_gib: 200,
        lanes: { epic: 1, issue: 1 },
        paseo_password_secret: SECRET_ARN,
        repositories: ["factory"],
      },
    ],
  };
}

/** The complete document with its one host's `lanes` set to `lanes`. */
function withLanes(lanes: unknown): Record<string, unknown> {
  const complete = completeDocument();
  const [host] = complete.hosts as Record<string, unknown>[];
  return { ...complete, hosts: [{ ...host, lanes }] };
}

const DISPATCH = {
  enabled: true,
  interval: "15min",
  provider: "claude",
  model: "claude-sonnet-5",
  mode: "default",
};

/** The complete document with its foreman placed on `host`, dispatching with `dispatch`. */
function withForeman(host = "builder-1", dispatch: object = DISPATCH): Record<string, unknown> {
  return { ...completeDocument(), foreman: { host, dispatch } };
}

function issuesFor(document: unknown) {
  const result = parseFactoryInstance(document);
  if (result.valid) throw new Error("expected the document to be invalid");
  return result.issues;
}

function parsed(document: unknown): FactoryInstance {
  const result = parseFactoryInstance(document);
  if (!result.valid) throw new Error(`expected valid: ${JSON.stringify(result.issues)}`);
  return result.instance;
}

describe("factory ID", () => {
  test.each(["abc", "yaunder-v2", "f7k2q9x", "a1-b2-c3", "abcdefghijklmnopqrst"])(
    "accepts %p",
    (id) => {
      expect(parseFactoryId(id).ok).toBe(true);
    },
  );

  test.each([
    ["too short", "ab"],
    ["too long", "abcdefghijklmnopqrstu"],
    ["uppercase", "Yaunder"],
    ["leading digit", "1factory"],
    ["trailing hyphen", "factory-"],
    ["double hyphen", "fac--tory"],
    ["underscore", "fac_tory"],
    ["dot", "fac.tory"],
  ])("rejects %s", (_reason, id) => {
    expect(parseFactoryId(id).ok).toBe(false);
  });
});

describe("host key", () => {
  test.each(["b", "builder-1", "gpu2"])("accepts %p", (key) => {
    expect(parseHostKey(key).ok).toBe(true);
  });

  test.each(["", "Builder", "1builder", "builder_1", "builder-", "b".repeat(33)])(
    "rejects %p",
    (key) => {
      expect(parseHostKey(key).ok).toBe(false);
    },
  );
});

describe("parseFactoryInstance", () => {
  test("accepts a complete document", () => {
    expect(parseFactoryInstance(completeDocument()).valid).toBe(true);
  });

  test("accepts a partial document holding only the schema version", () => {
    expect(parseFactoryInstance({ schema_version: 2 }).valid).toBe(true);
  });

  test("accepts an editor $schema reference", () => {
    expect(parseFactoryInstance({ $schema: "../schemas/x.json", schema_version: 2 }).valid).toBe(
      true,
    );
  });

  test("rejects a document that is not an object", () => {
    expect(issuesFor([])).toEqual([{ path: "(root)", message: "must be an object" }]);
  });

  test("requires the schema version", () => {
    expect(issuesFor({})).toEqual([{ path: "schema_version", message: "is required" }]);
  });

  test("rejects an unsupported schema version", () => {
    expect(issuesFor({ schema_version: 3 })).toEqual([
      { path: "schema_version", message: "must be 2" },
    ]);
  });

  test("refuses a schema-1 document with the upgrade advice alone (instance-configuration §Schema version 1)", () => {
    const v1 = {
      schema_version: 1,
      hosts: [{ key: "builder-1", dispatch: { enabled: true } }],
    };
    expect(issuesFor(v1)).toEqual([
      {
        path: "schema_version",
        message:
          "factory.json has schema version 1; this release reads schema version 2: `fffactory upgrade` migrates it",
      },
    ]);
  });

  test("rejects an invalid factory ID with its field path", () => {
    const [issue] = issuesFor({ ...completeDocument(), factory_id: "Not_Valid" });
    expect(issue?.path).toBe("factory_id");
  });

  test("rejects unrecognized fields", () => {
    expect(issuesFor({ schema_version: 2, tailscale: { auth_key: "x" } })).toEqual([
      { path: "tailscale.auth_key", message: "is not a recognized field" },
    ]);
  });

  test.each([
    ["constructor", { schema_version: 2, constructor: 1 }],
    ["toString", { schema_version: 2, toString: "x" }],
    ["__proto__", JSON.parse('{"schema_version":2,"__proto__":{"a":1}}')],
    ["hosts[0].hasOwnProperty", { schema_version: 2, hosts: [{ key: "a", hasOwnProperty: "x" }] }],
    ["hosts[0].constructor", { schema_version: 2, hosts: [{ key: "a", constructor: "x" }] }],
    ["network.valueOf", { schema_version: 2, network: { valueOf: "x" } }],
    ["hosts[0].__proto__", JSON.parse('{"schema_version":2,"hosts":[{"key":"a","__proto__":{}}]}')],
  ])("rejects the built-in object property %s as an unrecognized field", (path, document) => {
    expect(issuesFor(document)).toEqual([{ path, message: "is not a recognized field" }]);
  });

  test.each([
    ["release", { release: "latest" }],
    ["aws.account_id", { aws: { account_id: "12345" } }],
    ["aws.region", { aws: { region: "US East" } }],
    ["state_backend.bucket", { state_backend: { bucket: "Bad_Bucket" } }],
    ["network.vpc_cidr", { network: { vpc_cidr: "10.0.0.300/16" } }],
    ["network.public_subnet_cidr", { network: { public_subnet_cidr: "10.0.0.0/33" } }],
    ["network.vpc_cidr", { network: { vpc_cidr: "10.0.0.0/08" } }],
    ["network.availability_zone", { network: { availability_zone: "us-east-1" } }],
    ["tailscale.tag", { tailscale: { tag: "software-factory" } }],
    ["name", { name: "" }],
    ["hosts", { hosts: {} }],
    ["hosts[0].key", { hosts: [{}] }],
    ["hosts[0].instance_type", { hosts: [{ key: "a", instance_type: "big" }] }],
    ["hosts[0].root_volume_gib", { hosts: [{ key: "a", root_volume_gib: 4 }] }],
    ["foreman", { foreman: "a" }],
    ["foreman.host", { foreman: {} }],
    ["foreman.host", { hosts: [{ key: "a" }], foreman: { host: "A" } }],
    ["foreman.dispatch", { hosts: [{ key: "a" }], foreman: { host: "a", dispatch: true } }],
    ["foreman.dispatch.enabled", { foreman: { host: "a", dispatch: { enabled: "yes" } } }],
    ["foreman.dispatch.provider", { foreman: { host: "a", dispatch: { provider: " " } } }],
    ["repositories[0].remote", { repositories: [{ key: "r", remote: "git@github.com:a/b" }] }],
  ])("rejects an invalid %s", (path, fields) => {
    const paths = issuesFor({ schema_version: 2, ...fields }).map((issue) => issue.path);
    expect(paths).toContain(path);
  });

  describe("secret references", () => {
    test("accepts a Secrets Manager ARN", () => {
      const instance = parsed({ schema_version: 2, tailscale: { auth_key_secret: SECRET_ARN } });
      expect(String(instance.tailscale?.auth_key_secret)).toBe(SECRET_ARN);
    });

    test.each([
      [
        "tailscale.auth_key_secret",
        { tailscale: { auth_key_secret: "tskey-auth-kX1234CNTRL-abc" } },
      ],
      [
        "tailscale.admin_client_secret",
        { tailscale: { admin_client_secret: "tskey-client-kX1234CNTRL-abc" } },
      ],
      [
        "hosts[0].paseo_password_secret",
        { hosts: [{ key: "a", paseo_password_secret: "correct horse battery staple" }] },
      ],
    ])("rejects a raw secret value in %s without echoing it", (path, fields) => {
      const issues = issuesFor({ schema_version: 2, ...fields });
      expect(issues.map((issue) => issue.path)).toEqual([path]);
      expect(issues[0]?.message).toContain("Secrets Manager secret ARN");
      expect(JSON.stringify(issues)).not.toMatch(/tskey|horse/);
    });

    const elsewhere = {
      Region: "arn:aws:secretsmanager:eu-west-2:123456789012:secret:factory/elsewhere-AbCdEf",
      account: "arn:aws:secretsmanager:us-east-1:210987654321:secret:factory/elsewhere-AbCdEf",
    };
    const messages = {
      Region: "must be a secret in the factory Region, aws.region",
      account: "must be a secret in the factory account, aws.account_id",
    };

    test.each(["Region", "account"] as const)(
      "rejects a secret in another %s in every secret field, without echoing it",
      (kind) => {
        const document = completeDocument();
        const arn = elsewhere[kind];
        const issues = issuesFor({
          ...document,
          tailscale: {
            tag: "tag:software-factory",
            auth_key_secret: arn,
            admin_client_secret: arn,
          },
          hosts: [
            (document.hosts as Record<string, unknown>[])[0],
            { key: "builder-2", paseo_password_secret: arn },
          ],
        });
        expect(issues).toEqual([
          { path: "tailscale.auth_key_secret", message: messages[kind] },
          { path: "tailscale.admin_client_secret", message: messages[kind] },
          { path: "hosts[1].paseo_password_secret", message: messages[kind] },
        ]);
        expect(JSON.stringify(issues)).not.toContain("elsewhere");
      },
    );

    test("checks a secret's Region and account only once aws declares them", () => {
      for (const arn of Object.values(elsewhere)) {
        expect(
          parseFactoryInstance({ schema_version: 2, tailscale: { auth_key_secret: arn } }).valid,
        ).toBe(true);
      }
      expect(
        issuesFor({
          schema_version: 2,
          aws: { region: "us-east-1" },
          tailscale: { auth_key_secret: elsewhere.Region },
        }),
      ).toEqual([{ path: "tailscale.auth_key_secret", message: messages.Region }]);
      expect(
        issuesFor({
          schema_version: 2,
          aws: { account_id: "123456789012" },
          hosts: [{ key: "a", paseo_password_secret: elsewhere.account }],
        }),
      ).toEqual([{ path: "hosts[0].paseo_password_secret", message: messages.account }]);
    });
  });

  describe("credential references", () => {
    const GITHUB = "arn:aws:secretsmanager:us-east-1:123456789012:secret:f/github-token-AbCdEf";
    const ANTHROPIC = "arn:aws:secretsmanager:us-east-1:123456789012:secret:f/anthropic-AbCdEf";
    const OPENAI = "arn:aws:secretsmanager:us-east-1:123456789012:secret:f/openai-AbCdEf";

    test("accepts all three references and every interactive login", () => {
      const instance = parsed({
        ...completeDocument(),
        credentials: {
          github_token_secret: GITHUB,
          anthropic_api_key_secret: ANTHROPIC,
          openai_api_key_secret: OPENAI,
        },
        hosts: [{ key: "a", interactive_logins: ["github", "anthropic", "openai"] }],
      });
      expect(String(instance.credentials?.github_token_secret)).toBe(GITHUB);
      expect(instance.hosts?.[0]?.interactive_logins).toEqual(["github", "anthropic", "openai"]);
    });

    test("accepts an empty credentials object and an empty interactive login list", () => {
      expect(
        parseFactoryInstance({
          schema_version: 2,
          credentials: {},
          hosts: [{ key: "a", interactive_logins: [] }],
        }).valid,
      ).toBe(true);
    });

    test.each([
      "credentials.github_token_secret",
      "credentials.anthropic_api_key_secret",
      "credentials.openai_api_key_secret",
    ])("rejects a raw secret value in %s without echoing it", (path) => {
      const field = path.split(".")[1] as string;
      const issues = issuesFor({
        schema_version: 2,
        credentials: { [field]: "sk-ant-api03-pasted-material" },
      });
      expect(issues).toEqual([{ path, message: expect.stringContaining("Secrets Manager") }]);
      expect(JSON.stringify(issues)).not.toContain("pasted");
    });

    test("rejects an unknown credential", () => {
      expect(
        issuesFor({ schema_version: 2, credentials: { gitlab_token_secret: GITHUB } }),
      ).toEqual([
        { path: "credentials.gitlab_token_secret", message: "is not a recognized field" },
      ]);
    });

    test("rejects credentials that are not an object", () => {
      expect(issuesFor({ schema_version: 2, credentials: [GITHUB] })).toEqual([
        { path: "credentials", message: "must be an object" },
      ]);
    });

    test.each(["Region", "account"] as const)(
      "rejects a credential in another %s, naming the field only",
      (kind) => {
        const arn =
          kind === "Region"
            ? "arn:aws:secretsmanager:eu-west-2:123456789012:secret:f/elsewhere-AbCdEf"
            : "arn:aws:secretsmanager:us-east-1:210987654321:secret:f/elsewhere-AbCdEf";
        const message =
          kind === "Region"
            ? "must be a secret in the factory Region, aws.region"
            : "must be a secret in the factory account, aws.account_id";
        const issues = issuesFor({
          ...completeDocument(),
          credentials: {
            github_token_secret: arn,
            anthropic_api_key_secret: arn,
            openai_api_key_secret: arn,
          },
        });
        expect(issues).toEqual([
          { path: "credentials.github_token_secret", message },
          { path: "credentials.anthropic_api_key_secret", message },
          { path: "credentials.openai_api_key_secret", message },
        ]);
        expect(JSON.stringify(issues)).not.toContain("elsewhere");
      },
    );

    test("rejects an unknown interactive login without echoing it", () => {
      expect(
        issuesFor({ schema_version: 2, hosts: [{ key: "a", interactive_logins: ["gitlab"] }] }),
      ).toEqual([
        {
          path: "hosts[0].interactive_logins[0]",
          message: "must be one of github, openai, anthropic",
        },
      ]);
    });

    test.each([
      ["a string", "github", "hosts[0].interactive_logins", "must be an array"],
      ["a number", [1], "hosts[0].interactive_logins[0]", "must be a string"],
    ])("rejects interactive logins holding %s", (_kind, logins, path, message) => {
      expect(
        issuesFor({ schema_version: 2, hosts: [{ key: "a", interactive_logins: logins }] }),
      ).toEqual([{ path, message }]);
    });

    test("rejects a duplicate interactive login", () => {
      expect(
        issuesFor({
          schema_version: 2,
          hosts: [{ key: "a", interactive_logins: ["openai", "github", "openai"] }],
        }),
      ).toEqual([
        { path: "hosts[0].interactive_logins[2]", message: 'duplicates account "openai"' },
      ]);
    });
  });

  describe("the foreman (foreman §Placement)", () => {
    test("accepts a foreman placed on a declared host, with or without dispatch settings", () => {
      expect(parseFactoryInstance(withForeman()).valid).toBe(true);
      expect(
        parseFactoryInstance({ ...completeDocument(), foreman: { host: "builder-1" } }).valid,
      ).toBe(true);
      expect(parseFactoryInstance(withForeman("builder-1", { enabled: false })).valid).toBe(true);
    });

    test("hosts[].dispatch is gone: an unknown field in schema version 2", () => {
      const complete = completeDocument();
      const [host] = complete.hosts as Record<string, unknown>[];
      expect(issuesFor({ ...complete, hosts: [{ ...host, dispatch: DISPATCH }] })).toEqual([
        { path: "hosts[0].dispatch", message: "is not a recognized field" },
      ]);
    });

    test("foreman.host must name a declared host", () => {
      expect(issuesFor(withForeman("builder-2"))).toEqual([
        { path: "foreman.host", message: 'references undeclared host "builder-2"' },
      ]);
      expect(issuesFor({ schema_version: 2, foreman: { host: "builder-1" } })).toEqual([
        { path: "foreman.host", message: 'references undeclared host "builder-1"' },
      ]);
    });

    test("an undeclared host's key is quoted only once it is a well-formed key", () => {
      expect(issuesFor(withForeman("Not_A_Key"))).toEqual([
        { path: "foreman.host", message: expect.stringMatching(/^must be 1-32/) },
      ]);
    });

    test("foreman.host is required inside foreman", () => {
      expect(issuesFor({ ...completeDocument(), foreman: { dispatch: DISPATCH } })).toEqual([
        { path: "foreman.host", message: "is required" },
      ]);
    });
  });

  describe("a host's dispatch lanes (instance-configuration §Document, hosts[].lanes)", () => {
    test("accepts integer slots per lane, 0 keeping the worker off that kind of work", () => {
      expect(parseFactoryInstance(withLanes({ epic: 2, issue: 0 })).valid).toBe(true);
      expect(parseFactoryInstance(withLanes({ epic: 0, issue: 16 })).valid).toBe(true);
      expect(parseFactoryInstance(withLanes({ issue: 16, epic: 0 })).valid).toBe(true);
    });

    test("refuses a value outside 0-16, naming the field without echoing the value", () => {
      for (const value of [17, -1, 1024])
        expect(issuesFor(withLanes({ epic: value, issue: 1 }))).toEqual([
          { path: "hosts[0].lanes.epic", message: "must be an integer from 0 to 16" },
        ]);
    });

    test("refuses a slot count that is not an integer", () => {
      for (const value of [1.5, "2", null, true])
        expect(issuesFor(withLanes({ epic: 1, issue: value }))).toEqual([
          { path: "hosts[0].lanes.issue", message: "must be an integer from 0 to 16" },
        ]);
    });

    test("requires both lanes once lanes is declared", () => {
      expect(issuesFor(withLanes({ epic: 1 }))).toEqual([
        { path: "hosts[0].lanes.issue", message: "is required" },
      ]);
      expect(issuesFor(withLanes({}))).toEqual([
        { path: "hosts[0].lanes.epic", message: "is required" },
        { path: "hosts[0].lanes.issue", message: "is required" },
      ]);
    });

    test("refuses any lane other than epic and issue", () => {
      expect(issuesFor(withLanes({ epic: 1, issue: 1, review: 1 }))).toEqual([
        { path: "hosts[0].lanes.review", message: "is not a recognized field" },
      ]);
    });

    test("refuses lanes that are not an object", () => {
      for (const value of [1, "epic", [1, 1], null])
        expect(issuesFor(withLanes(value))).toEqual([
          { path: "hosts[0].lanes", message: "must be an object" },
        ]);
    });
  });

  describe("host keys", () => {
    test("rejects duplicate host keys", () => {
      const issues = issuesFor({
        schema_version: 2,
        hosts: [{ key: "a" }, { key: "b" }, { key: "a" }],
      });
      expect(issues).toEqual([{ path: "hosts[2].key", message: 'duplicates host key "a"' }]);
    });

    test("rejects placement of an undeclared repository", () => {
      const issues = issuesFor({
        schema_version: 2,
        hosts: [{ key: "a", repositories: ["nope"] }],
      });
      expect(issues).toEqual([
        { path: "hosts[0].repositories[0]", message: 'references undeclared repository "nope"' },
      ]);
    });
  });

  test("rejects a repository a host places twice, since schema version 2", () => {
    const issues = issuesFor({
      ...completeDocument(),
      hosts: [{ key: "a", repositories: ["factory", "factory"] }],
    });
    expect(issues).toEqual([
      { path: "hosts[0].repositories[1]", message: 'places repository "factory" twice' },
    ]);
  });

  describe("state bucket", () => {
    test("rejects a bucket name that does not start with the factory ID and a hyphen", () => {
      for (const bucket of ["fffactory-state", "yaunder-v2state", "yaunder-v2x-state"]) {
        const issues = issuesFor({ ...completeDocument(), state_backend: { bucket } });
        expect(issues).toEqual([
          {
            path: "state_backend.bucket",
            message:
              "must start with the factory ID and a hyphen, so its name carries the factory ID",
          },
        ]);
      }
    });

    test("accepts a bucket without a factory ID yet, and a factory ID without a bucket", () => {
      expect(
        parseFactoryInstance({ schema_version: 2, state_backend: { bucket: "abc" } }).valid,
      ).toBe(true);
      expect(parseFactoryInstance({ schema_version: 2, factory_id: "abc" }).valid).toBe(true);
    });

    describe("never the log archive's bucket (instance configuration §State bucket)", () => {
      // completeDocument's factory ID, account and Region derive this archive name.
      const ARCHIVE = "yaunder-v2-logs-123456789012-us-east-1-an";
      const reserved = {
        path: "state_backend.bucket",
        message:
          "must not be <factory_id>-logs-<aws.account_id>-<aws.region>-an, the log archive's bucket name, reserved for it even while it is not enabled: teardown deletes the state bucket and keeps the archive",
      };

      test.each([
        ["enabled", { log_archive: { enabled: true } }],
        ["disabled", { log_archive: { enabled: false } }],
        ["absent", {}],
      ])("refuses the archive's derived name with the archive %s", (_, archive) => {
        const document = { ...completeDocument(), ...archive, state_backend: { bucket: ARCHIVE } };
        expect(issuesFor(document)).toEqual([reserved]);
      });

      test("is judged once the factory ID, account and Region are well formed", () => {
        const { aws: _, ...withoutAws } = completeDocument();
        expect(
          parseFactoryInstance({ ...withoutAws, state_backend: { bucket: ARCHIVE } }).valid,
        ).toBe(true);
      });
    });
  });

  describe("log archive", () => {
    const inRegion = (region: string, enabled: unknown) => ({
      schema_version: 2,
      aws: { account_id: "123456789012", region },
      log_archive: { enabled },
    });

    test.each([true, false])("accepts enabled %p", (enabled) => {
      expect(parsed({ ...completeDocument(), log_archive: { enabled } }).log_archive).toEqual({
        enabled,
      });
    });

    test("rejects an enabled flag that is not a boolean", () => {
      expect(issuesFor({ schema_version: 2, log_archive: { enabled: "true" } })).toEqual([
        { path: "log_archive.enabled", message: "must be a boolean" },
      ]);
    });

    test("requires the enabled flag of a declared archive", () => {
      expect(issuesFor({ schema_version: 2, log_archive: {} })).toEqual([
        { path: "log_archive.enabled", message: "is required" },
      ]);
    });

    test("rejects a configured bucket: the archive's name is derived, never chosen", () => {
      expect(
        issuesFor({ schema_version: 2, log_archive: { enabled: true, bucket: "logs" } }),
      ).toEqual([{ path: "log_archive.bucket", message: "is not a recognized field" }]);
    });

    test("rejects a log archive that is not an object", () => {
      expect(issuesFor({ schema_version: 2, log_archive: true })).toEqual([
        { path: "log_archive", message: "must be an object" },
      ]);
    });

    test.each(["me-south-1", "me-central-1"])(
      "refuses an enabled archive in %s, which lacks the account-regional namespace",
      (region) => {
        expect(issuesFor(inRegion(region, true))).toEqual([
          {
            path: "log_archive.enabled",
            message: `must not be true in ${region}: S3's account-regional namespace, which names the log archive, is not available there`,
          },
        ]);
      },
    );

    describe("its derived bucket name within S3's 63 characters", () => {
      // A 20-character factory ID leaves 21 for the Region: 20 + "-logs-" + 12 + "-" + 21 + "-an".
      const named = (region: string, enabled: unknown) => ({
        ...inRegion(region, enabled),
        factory_id: "a".repeat(20),
      });
      const longest = `us-${"a".repeat(16)}-1`;
      const tooLong = `us-${"a".repeat(17)}-1`;

      test("accepts an enabled archive whose name is exactly 63 characters", () => {
        expect(longest).toHaveLength(21);
        expect(parseFactoryInstance(named(longest, true)).valid).toBe(true);
      });

      test("refuses an enabled archive whose name would exceed them", () => {
        expect(issuesFor(named(tooLong, true))).toEqual([
          {
            path: "log_archive.enabled",
            message:
              "must not be true while the log archive's bucket name, <factory_id>-logs-<aws.account_id>-<aws.region>-an, would be 64 characters, beyond S3's 63",
          },
        ]);
      });

      test("accepts a disabled archive however long the name would be", () => {
        expect(parseFactoryInstance(named(tooLong, false)).valid).toBe(true);
      });
    });

    test("accepts a disabled archive in a Region without the namespace, and one with no Region yet", () => {
      expect(parseFactoryInstance(inRegion("me-south-1", false)).valid).toBe(true);
      expect(
        parseFactoryInstance({ schema_version: 2, log_archive: { enabled: true } }).valid,
      ).toBe(true);
    });
  });

  describe("repositories", () => {
    const repository = (key: string, path: string) => ({
      key,
      remote: `https://github.com/yaunder/${key}.git`,
      path,
      branch: "main",
    });

    test("rejects duplicate repository keys", () => {
      const issues = issuesFor({
        schema_version: 2,
        repositories: [repository("a", "a"), repository("a", "b")],
      });
      expect(issues).toEqual([
        { path: "repositories[1].key", message: 'duplicates repository key "a"' },
      ]);
    });

    test("rejects duplicate checkout paths", () => {
      const issues = issuesFor({
        schema_version: 2,
        repositories: [repository("a", "shared"), repository("b", "shared")],
      });
      expect(issues).toEqual([
        { path: "repositories[1].path", message: 'duplicates checkout path "shared"' },
      ]);
    });

    test.each(["../escape", "/absolute", "a/./b", "a//b"])("rejects checkout path %p", (path) => {
      const paths = issuesFor({ schema_version: 2, repositories: [repository("a", path)] }).map(
        (issue) => issue.path,
      );
      expect(paths).toEqual(["repositories[0].path"]);
    });

    test("requires every field of a declared repository", () => {
      const paths = issuesFor({ schema_version: 2, repositories: [{ key: "a" }] }).map(
        (issue) => issue.path,
      );
      expect(paths).toEqual([
        "repositories[0].remote",
        "repositories[0].path",
        "repositories[0].branch",
      ]);
    });
  });

  test("reports every issue rather than only the first", () => {
    expect(issuesFor({ schema_version: 2, factory_id: "X", release: "x" })).toHaveLength(2);
  });
});

describe("deliveredAccounts", () => {
  const GITHUB = "arn:aws:secretsmanager:us-east-1:123456789012:secret:f/github-token-AbCdEf";
  const ANTHROPIC = "arn:aws:secretsmanager:us-east-1:123456789012:secret:f/anthropic-AbCdEf";
  const OPENAI = "arn:aws:secretsmanager:us-east-1:123456789012:secret:f/openai-AbCdEf";
  const ALL = {
    github_token_secret: GITHUB,
    anthropic_api_key_secret: ANTHROPIC,
    openai_api_key_secret: OPENAI,
  };
  const key = (value: string) => value as HostKey;

  function delivered(credentials: unknown, hosts: unknown[], host = "a") {
    const document = { ...completeDocument(), hosts };
    if (credentials !== undefined) Object.assign(document, { credentials });
    return deliveredAccounts(parsed(document), key(host)).map(({ id, secret }) => [
      id,
      String(secret),
    ]);
  }

  test("a factory without credentials delivers nothing", () => {
    expect(delivered(undefined, [{ key: "a" }])).toEqual([]);
    expect(delivered({}, [{ key: "a" }])).toEqual([]);
  });

  test("every referenced account is delivered to a host listing no interactive login, in enrollment order", () => {
    expect(delivered(ALL, [{ key: "a" }])).toEqual([
      ["github", GITHUB],
      ["openai", OPENAI],
      ["anthropic", ANTHROPIC],
    ]);
    expect(delivered(ALL, [{ key: "a", interactive_logins: [] }])).toHaveLength(3);
  });

  test("an account the host keeps on interactive login is not delivered to it", () => {
    expect(delivered(ALL, [{ key: "a", interactive_logins: ["anthropic", "github"] }])).toEqual([
      ["openai", OPENAI],
    ]);
    expect(
      delivered(ALL, [{ key: "a", interactive_logins: ["github", "openai", "anthropic"] }]),
    ).toEqual([]);
  });

  test("an account without a reference is never delivered, listed or not", () => {
    const githubOnly = { github_token_secret: GITHUB };
    expect(delivered(githubOnly, [{ key: "a" }])).toEqual([["github", GITHUB]]);
    expect(delivered(githubOnly, [{ key: "a", interactive_logins: ["openai"] }])).toEqual([
      ["github", GITHUB],
    ]);
  });

  test("each host's interactive logins apply to that host alone", () => {
    const hosts = [{ key: "a", interactive_logins: ["github"] }, { key: "b" }];
    expect(delivered({ github_token_secret: GITHUB }, hosts, "a")).toEqual([]);
    expect(delivered({ github_token_secret: GITHUB }, hosts, "b")).toEqual([["github", GITHUB]]);
  });

  test("a host factory.json does not declare is delivered nothing", () => {
    expect(delivered(ALL, [{ key: "a" }], "gone")).toEqual([]);
  });
});

describe("assessCompleteness", () => {
  test("a complete document has nothing missing", () => {
    expect(assessCompleteness(parsed(completeDocument()))).toEqual({
      complete: true,
      missing: [],
      commands: {},
    });
  });

  test("a minimal partial document lists every field still needed", () => {
    expect(assessCompleteness(parsed({ schema_version: 2 }))).toEqual({
      complete: false,
      missing: [
        "release",
        "factory_id",
        "name",
        "aws.account_id",
        "aws.region",
        "state_backend.bucket",
        "network.vpc_cidr",
        "network.public_subnet_cidr",
        "network.availability_zone",
        "tailscale.tag",
        "tailscale.auth_key_secret",
        "hosts",
      ],
      commands: {},
    });
  });

  test("the Tailscale admin client is optional: no command needs it to plan", () => {
    const complete = completeDocument();
    const tailscale = complete.tailscale as Record<string, unknown>;
    const document = { ...complete, tailscale: { ...tailscale, admin_client_secret: SECRET_ARN } };
    expect(assessCompleteness(parsed(document))).toEqual({
      complete: true,
      missing: [],
      commands: {},
    });
  });

  test("the log archive is optional, enabled or not", () => {
    for (const enabled of [true, false]) {
      const document = { ...completeDocument(), log_archive: { enabled } };
      expect(assessCompleteness(parsed(document)).complete).toBe(true);
    }
  });

  test("credential references and interactive logins are optional", () => {
    const complete = completeDocument();
    const [host] = complete.hosts as Record<string, unknown>[];
    const document = {
      ...complete,
      credentials: { github_token_secret: SECRET_ARN },
      hosts: [{ ...host, interactive_logins: ["openai"] }],
    };
    expect(assessCompleteness(parsed(document))).toEqual({
      complete: true,
      missing: [],
      commands: {},
    });
  });

  test("an empty host list is complete: a factory may declare no worker", () => {
    expect(assessCompleteness(parsed({ ...completeDocument(), hosts: [] }))).toEqual({
      complete: true,
      missing: [],
      commands: {},
    });
  });

  test("an absent host list is still needed: an empty one declares no worker on purpose", () => {
    const { hosts: _hosts, ...document } = completeDocument();
    expect(assessCompleteness(parsed(document))).toEqual({
      complete: false,
      missing: ["hosts"],
      commands: {},
    });
  });

  test("lists machine fields, lanes and the Paseo password missing from a declared host", () => {
    const document = { ...completeDocument(), hosts: [{ key: "a" }] };
    expect(assessCompleteness(parsed(document)).missing).toEqual([
      "hosts[0].instance_type",
      "hosts[0].root_volume_gib",
      "hosts[0].lanes",
      "hosts[0].paseo_password_secret",
    ]);
  });

  test("every host needs its lanes: no runtime default, the foreman's host or not", () => {
    const complete = completeDocument();
    const [host] = complete.hosts as Record<string, unknown>[];
    const { lanes: _lanes, ...laneless } = host ?? {};
    const document = { ...complete, hosts: [host, { ...laneless, key: "builder-2" }] };
    expect(assessCompleteness(parsed(document))).toEqual({
      complete: false,
      missing: ["hosts[1].lanes"],
      commands: {},
    });
    const foremanOn = { ...withForeman(), hosts: [laneless] };
    expect(assessCompleteness(parsed(foremanOn)).missing).toEqual(["hosts[0].lanes"]);
  });

  test("lanes with no slot at all are complete: the worker takes no dispatched work", () => {
    expect(assessCompleteness(parsed(withLanes({ epic: 0, issue: 0 }))).complete).toBe(true);
  });

  test("every host needs a Paseo password, named with the command that stores it", () => {
    const complete = completeDocument();
    const [host] = complete.hosts as Record<string, unknown>[];
    const { paseo_password_secret: _password, ...passwordless } = host ?? {};
    const document = { ...complete, hosts: [host, { ...passwordless, key: "builder-2" }] };
    expect(assessCompleteness(parsed(document))).toEqual({
      complete: false,
      missing: ["hosts[1].paseo_password_secret"],
      commands: {
        "hosts[1].paseo_password_secret": "fffactory secret set paseo-password --host builder-2",
      },
    });
  });

  test("the foreman is optional, and complete with its dispatch settings", () => {
    expect(assessCompleteness(parsed(withForeman())).complete).toBe(true);
    expect(assessCompleteness(parsed(withForeman("builder-1", { enabled: false }))).complete).toBe(
      true,
    );
  });

  test("a foreman's host placing no repositories is valid and complete, its GitHub credential the factory-wide one (instance-configuration §A host that runs only the foreman)", () => {
    const github = "arn:aws:secretsmanager:us-east-1:123456789012:secret:f/github-token-AbCdEf";
    const complete = completeDocument();
    const [worker] = complete.hosts as Record<string, unknown>[];
    const foremanOnly = {
      key: "foreman-1",
      instance_type: "t3.small",
      root_volume_gib: 20,
      lanes: { epic: 0, issue: 0 },
      paseo_password_secret: SECRET_ARN,
    };
    const document = {
      ...complete,
      credentials: { github_token_secret: github },
      hosts: [foremanOnly, worker],
      foreman: { host: "foreman-1", dispatch: DISPATCH },
    };
    const instance = parsed(document);
    expect(assessCompleteness(instance)).toEqual({ complete: true, missing: [], commands: {} });
    const accounts = deliveredAccounts(instance, "foreman-1" as HostKey);
    expect(accounts.map(({ id, secret }) => [id, String(secret)])).toEqual([["github", github]]);
    const { lanes: _lanes, paseo_password_secret: _password, ...bare } = foremanOnly;
    expect(assessCompleteness(parsed({ ...document, hosts: [bare, worker] })).missing).toEqual([
      "hosts[0].lanes",
      "hosts[0].paseo_password_secret",
    ]);
  });

  test("an enabled dispatch declaration requires its interval and every launch setting", () => {
    const report = assessCompleteness(parsed(withForeman("builder-1", { enabled: true })));
    expect(report.missing).toEqual([
      "foreman.dispatch.interval",
      "foreman.dispatch.provider",
      "foreman.dispatch.model",
      "foreman.dispatch.mode",
    ]);
  });

  test.each([
    ["cron", "*/15 * * * *"],
    ["timezone", "UTC"],
    ["cwd", "/home/factory"],
  ])("refuses foreman.dispatch.%s, the Paseo schedule's, as an unknown field", (field, value) => {
    expect(issuesFor(withForeman("builder-1", { ...DISPATCH, [field]: value }))).toEqual([
      { path: `foreman.dispatch.${field}`, message: "is not a recognized field" },
    ]);
  });
});

describe("foreman.dispatch.interval (instance-configuration §Document, schema version 2)", () => {
  const INTERVAL_MESSAGE =
    "must be a systemd time span of space-separated <integer><unit> components, units s, min and h, from 1min to 24h, such as 15min or 1h 30min";

  test.each([
    "15min",
    "1min",
    "60s",
    "90s",
    "1h",
    "1h 30min",
    "24h",
    "1440min",
    "86400s",
    "23h 59min 60s",
    "30min 1h",
  ])("accepts %s", (interval) => {
    expect(parseFactoryInstance(withForeman("builder-1", { ...DISPATCH, interval })).valid).toBe(
      true,
    );
  });

  test.each([
    ["below 1min", "59s"],
    ["below 1min", "0min"],
    ["above 24h", "25h"],
    ["above 24h", "24h 1s"],
    ["above 24h", "1441min"],
    ["a unit systemd spells otherwise", "15m"],
    ["a unit systemd spells otherwise", "15minutes"],
    ["a unit systemd spells otherwise", "1sec"],
    ["a unit systemd spells otherwise", "1d"],
    ["no unit", "15"],
    ["a space inside a component", "15 min"],
    ["components not separated by one space", "1h30min"],
    ["components not separated by one space", "1h  30min"],
    ["surrounding space", " 15min"],
    ["surrounding space", "15min "],
    ["a leading zero", "015min"],
    ["a fraction", "1.5h"],
    ["a sign", "-1h"],
    ["empty text", ""],
  ])("refuses %s (%s), naming the accepted units and bounds", (_why, interval) => {
    expect(issuesFor(withForeman("builder-1", { ...DISPATCH, interval }))).toEqual([
      { path: "foreman.dispatch.interval", message: INTERVAL_MESSAGE },
    ]);
  });

  test("refuses a value that is not text, and never echoes the value", () => {
    expect(issuesFor(withForeman("builder-1", { ...DISPATCH, interval: 15 }))).toEqual([
      { path: "foreman.dispatch.interval", message: "must be a string" },
    ]);
    const issues = issuesFor(withForeman("builder-1", { ...DISPATCH, interval: "hunter2" }));
    expect(JSON.stringify(issues)).not.toContain("hunter2");
  });

  test("a v2 factory.json with dispatch enabled and no interval is incomplete", () => {
    const { interval: _interval, ...withoutInterval } = DISPATCH;
    const report = assessCompleteness(parsed(withForeman("builder-1", withoutInterval)));
    expect(report.complete).toBe(false);
    expect(report.missing).toEqual(["foreman.dispatch.interval"]);
  });

  test("dispatch not enabled needs no interval", () => {
    const report = assessCompleteness(parsed(withForeman("builder-1", { enabled: false })));
    expect(report.missing).toEqual([]);
  });
});

describe("dispatchSettingsOf (foreman §Placement)", () => {
  const key = (value: string) => value as HostKey;
  const two = (foreman?: object) =>
    parsed({
      ...completeDocument(),
      hosts: [{ key: "builder-1" }, { key: "builder-2" }],
      ...(foreman === undefined ? {} : { foreman }),
    });

  test("the foreman's host has the foreman's dispatch settings", () => {
    expect(
      dispatchSettingsOf(two({ host: "builder-2", dispatch: DISPATCH }), key("builder-2")),
    ).toEqual(DISPATCH);
  });

  test("every other host has none", () => {
    const instance = two({ host: "builder-2", dispatch: DISPATCH });
    expect(dispatchSettingsOf(instance, key("builder-1"))).toBeUndefined();
    expect(dispatchSettingsOf(instance, key("gone"))).toBeUndefined();
  });

  test("without a foreman, no host has any", () => {
    expect(dispatchSettingsOf(two(), key("builder-1"))).toBeUndefined();
    expect(dispatchSettingsOf(two(), key("builder-2"))).toBeUndefined();
  });

  test("a foreman without dispatch settings gives its host none", () => {
    expect(dispatchSettingsOf(two({ host: "builder-1" }), key("builder-1"))).toBeUndefined();
  });
});

describe("readDispatchSettings (foreman §Reading the factory)", () => {
  test("fully populated settings valid under factory.json's rule are kept unchanged", () => {
    expect(readDispatchSettings(DISPATCH)).toEqual(DISPATCH);
  });

  test("every field factory.json's rule accepts is kept on its own", () => {
    for (const [field, value] of Object.entries(DISPATCH)) {
      expect(readDispatchSettings({ [field]: value })).toEqual({ [field]: value });
    }
  });

  test("its fields come out in factory.json's order, whatever order they came in", () => {
    const reversed = Object.fromEntries(Object.entries(DISPATCH).reverse());
    expect(Object.keys(readDispatchSettings(reversed) ?? {})).toEqual(Object.keys(DISPATCH));
  });

  test("settings factory.json's rule refuses are not read", () => {
    expect(readDispatchSettings({ ...DISPATCH, extra: true })).toBeUndefined();
    expect(readDispatchSettings({ enabled: "yes" })).toBeUndefined();
  });
});

describe("readRepository and readPlacement (foreman §Its configuration)", () => {
  const REPOSITORY = {
    key: "product",
    remote: "https://github.com/example/product",
    path: "checkouts/product",
    branch: "main",
  };

  test("a repository factory.json's rule accepts is kept, its fields in factory.json's order", () => {
    const { branch, path, remote, key } = REPOSITORY;
    const reordered = { branch, path, remote, key };
    expect(readRepository(reordered)).toEqual(REPOSITORY);
    expect(Object.keys(readRepository(reordered) ?? {})).toEqual(Object.keys(REPOSITORY));
  });

  test("a repository factory.json's rule refuses is not read", () => {
    const { branch: _, ...withoutBranch } = REPOSITORY;
    for (const value of [
      withoutBranch,
      { ...REPOSITORY, extra: true },
      { ...REPOSITORY, key: "-product" },
      { ...REPOSITORY, remote: "https://example.com/example/product" },
      { ...REPOSITORY, path: "../product" },
      { ...REPOSITORY, branch: "" },
      "product",
    ])
      expect(readRepository(value)).toBeUndefined();
  });

  test("a placement is its repository keys in order, and a malformed one is not read", () => {
    expect(readPlacement(["tools", "product"])).toEqual(["tools", "product"]);
    expect(readPlacement([])).toEqual([]);
    expect(readPlacement("product")).toBeUndefined();
    expect(readPlacement(["-product"])).toBeUndefined();
    expect(readPlacement([1])).toBeUndefined();
  });
});

describe("a public foreman (instance-configuration §Public foreman)", () => {
  const CERTIFICATE_ARN =
    "arn:aws:acm:us-east-1:123456789012:certificate/0f1e2d3c-4b5a-4978-8a9b-0c1d2e3f4a5b";
  const CLIENT_SECRET_ARN =
    "arn:aws:secretsmanager:us-east-1:123456789012:secret:yaunder-v2/foreman-google-client-AbCdEf";
  const IDENTITY = {
    kind: "google_workspace",
    hosted_domain: "clientco.com",
    client_id: "1234-abc.apps.googleusercontent.com",
    client_secret_secret: CLIENT_SECRET_ARN,
  };
  const PUBLIC = {
    domain_name: "foreman.clientco.com",
    certificate_arn: CERTIFICATE_ARN,
    allowed_cidrs: ["203.0.113.0/24"],
    identity: IDENTITY,
  };
  const SECONDARY = {
    secondary_availability_zone: "us-east-1b",
    secondary_public_subnet_cidr: "10.78.2.0/24",
  };

  /**
   * The complete document with its foreman on builder-1 made public, `fields` over its public
   * settings, and `network`'s fields, the second subnet unless given others, over its network.
   */
  function withPublic(
    fields: Record<string, unknown> = {},
    network: Record<string, unknown> = SECONDARY,
  ): Record<string, unknown> {
    const complete = completeDocument();
    return {
      ...complete,
      network: { ...(complete.network as Record<string, unknown>), ...network },
      foreman: { host: "builder-1", public: { ...PUBLIC, ...fields }, dispatch: DISPATCH },
    };
  }

  /** `withPublic` with `fields` over its identity. */
  const withIdentity = (fields: Record<string, unknown>) =>
    withPublic({ identity: { ...IDENTITY, ...fields } });

  /** The issues of `document`, which must carry none of `values`. */
  function unechoed(document: unknown, ...values: string[]) {
    const issues = issuesFor(document);
    for (const value of values) expect(JSON.stringify(issues)).not.toContain(value);
    return issues;
  }

  test("a public foreman with its second subnet is valid and complete", () => {
    expect(assessCompleteness(parsed(withPublic()))).toEqual({
      complete: true,
      missing: [],
      commands: {},
    });
  });

  test("a document declaring neither is valid, complete and means what it did", () => {
    const instance = parsed(withForeman());
    expect(instance.foreman?.public).toBeUndefined();
    expect(instance.network?.secondary_availability_zone).toBeUndefined();
    expect(assessCompleteness(instance).complete).toBe(true);
  });

  test("allowed_cidrs is optional", () => {
    expect(parseFactoryInstance(withPublic({ allowed_cidrs: undefined })).valid).toBe(true);
  });

  test.each([
    ["foreman.public.domain_name", { domain_name: undefined }],
    ["foreman.public.certificate_arn", { certificate_arn: undefined }],
    ["foreman.public.identity", { identity: undefined }],
    ["foreman.public.identity.kind", { identity: { ...IDENTITY, kind: undefined } }],
    [
      "foreman.public.identity.hosted_domain",
      { identity: { ...IDENTITY, hosted_domain: undefined } },
    ],
    ["foreman.public.identity.client_id", { identity: { ...IDENTITY, client_id: undefined } }],
  ])("requires %s", (path, fields) => {
    expect(issuesFor(withPublic(fields))).toEqual([{ path, message: "is required" }]);
  });

  test.each([
    ["foreman.public.extra", withPublic({ extra: true })],
    ["foreman.public.identity.allowed_emails", withIdentity({ allowed_emails: ["a@b.c"] })],
    ["foreman.public.identity.hosted_domains", withIdentity({ hosted_domains: ["b.c"] })],
    ["network.secondary_subnet", withPublic({}, { ...SECONDARY, secondary_subnet: "x" })],
  ])("refuses the unknown field %s", (path, document) => {
    expect(issuesFor(document)).toEqual([{ path, message: "is not a recognized field" }]);
  });

  test("refuses public settings that are not an object", () => {
    const document = { ...completeDocument(), foreman: { host: "builder-1", public: true } };
    expect(issuesFor(document)).toEqual([{ path: "foreman.public", message: "must be an object" }]);
  });

  describe("domain_name and hosted_domain are domain names", () => {
    test.each(["foreman.clientco.com", "a.b", "xn--bcher-kva.example", "x-1.y-2.example"])(
      "accepts %p",
      (name) => {
        expect(parseFactoryInstance(withPublic({ domain_name: name })).valid).toBe(true);
        expect(parseFactoryInstance(withIdentity({ hosted_domain: name })).valid).toBe(true);
      },
    );

    test.each([
      "foreman",
      "Foreman.ClientCo.com",
      "203.0.113.7",
      "https://foreman.clientco.com",
      "foreman.clientco.com.",
      "foreman.clientco.com/mcp",
      "*.clientco.com",
      "-a.clientco.com",
      "a-.clientco.com",
      "a..clientco.com",
      `${"a".repeat(64)}.clientco.com`,
      `${"a.".repeat(127)}com`,
      "",
    ])("refuses %p without echoing it", (name) => {
      expect(unechoed(withPublic({ domain_name: name }), "clientco")).toEqual([
        {
          path: "foreman.public.domain_name",
          message: "must be a domain name like foreman.example.com",
        },
      ]);
      expect(unechoed(withIdentity({ hosted_domain: name }), "clientco")).toEqual([
        {
          path: "foreman.public.identity.hosted_domain",
          message: "must be a domain name like example.com",
        },
      ]);
    });
  });

  describe("certificate_arn is an ACM certificate in the factory's Region and account", () => {
    test.each([
      "arn:aws:acm:us-east-1:123456789012:certificate/",
      "arn:aws:acm:us-east-1:123456789012:certificate/not-a-certificate-id",
      "arn:aws:acm-pca:us-east-1:123456789012:certificate-authority/0f1e2d3c-4b5a-4978-8a9b-0c1d2e3f4a5b",
      CLIENT_SECRET_ARN,
      "-----BEGIN CERTIFICATE-----",
    ])("refuses %p without echoing it", (arn) => {
      expect(unechoed(withPublic({ certificate_arn: arn }), "BEGIN", "foreman-google")).toEqual([
        { path: "foreman.public.certificate_arn", message: "must be an ACM certificate ARN" },
      ]);
    });

    test.each([
      [
        "Region",
        "arn:aws:acm:eu-west-2:123456789012:certificate/0f1e2d3c-4b5a-4978-8a9b-0c1d2e3f4a5b",
        "must be a certificate in the factory Region, aws.region",
      ],
      [
        "account",
        "arn:aws:acm:us-east-1:210987654321:certificate/0f1e2d3c-4b5a-4978-8a9b-0c1d2e3f4a5b",
        "must be a certificate in the factory account, aws.account_id",
      ],
    ])("refuses a certificate in another %s, without echoing it", (_kind, arn, message) => {
      expect(unechoed(withPublic({ certificate_arn: arn }), "0f1e2d3c")).toEqual([
        { path: "foreman.public.certificate_arn", message },
      ]);
    });

    test("checks its Region and account only once aws declares them", () => {
      const elsewhere =
        "arn:aws:acm:eu-west-2:210987654321:certificate/0f1e2d3c-4b5a-4978-8a9b-0c1d2e3f4a5b";
      const { aws: _aws, ...withoutAws } = withPublic({ certificate_arn: elsewhere });
      expect(parseFactoryInstance(withoutAws).valid).toBe(true);
    });
  });

  describe("allowed_cidrs, when present, lists IPv4 CIDR blocks", () => {
    test("accepts several blocks", () => {
      const cidrs = ["203.0.113.0/24", "198.51.100.7/32", "0.0.0.0/1"];
      expect(parseFactoryInstance(withPublic({ allowed_cidrs: cidrs })).valid).toBe(true);
    });

    test.each(["0.0.0.0/0", "10.0.0.0/0"])(
      "refuses the prefix /0 in %p, which AWS WAF refuses: absent admits every source",
      (cidr) => {
        const document = withPublic({ allowed_cidrs: ["198.51.100.0/24", cidr] });
        expect(unechoed(document, cidr)).toEqual([
          {
            path: "foreman.public.allowed_cidrs[1]",
            message:
              "must have a prefix of at least /1: leave allowed_cidrs out to admit every source",
          },
        ]);
      },
    );

    test.each(["198.51.100.7/24", "203.0.113.1/31", "10.1.0.0/8", "010.0.0.0/8", "10.0.0.00/24"])(
      "refuses %p, not written as its network address, which AWS refuses only at plan",
      (cidr) => {
        const document = withPublic({ allowed_cidrs: ["203.0.113.0/24", cidr] });
        expect(unechoed(document, cidr.split("/")[0] as string)).toEqual([
          {
            path: "foreman.public.allowed_cidrs[1]",
            message: "must be written as its network address: host bits zero, no leading zeros",
          },
        ]);
      },
    );

    test("refuses an empty list: absent admits every source, an empty one would admit none", () => {
      expect(issuesFor(withPublic({ allowed_cidrs: [] }))).toEqual([
        {
          path: "foreman.public.allowed_cidrs",
          message: "must list at least one IPv4 CIDR block",
        },
      ]);
    });

    test.each([
      ["203.0.113.0", "foreman.public.allowed_cidrs[1]", "must be an IPv4 CIDR block"],
      ["2001:db8::/32", "foreman.public.allowed_cidrs[1]", "must be an IPv4 CIDR block"],
      ["203.0.113.0/33", "foreman.public.allowed_cidrs[1]", "must be an IPv4 CIDR block"],
    ])("refuses %p without echoing it", (cidr, path, message) => {
      const document = withPublic({ allowed_cidrs: ["198.51.100.0/24", cidr] });
      expect(unechoed(document, cidr)).toEqual([{ path, message }]);
    });

    test("refuses a block that is not in a list", () => {
      expect(issuesFor(withPublic({ allowed_cidrs: "203.0.113.0/24" }))).toEqual([
        { path: "foreman.public.allowed_cidrs", message: "must be an array" },
      ]);
    });
  });

  describe("identity names its provider and its Google OAuth client", () => {
    test.each(["google", "GOOGLE_WORKSPACE", "azure", ""])("refuses the kind %p", (kind) => {
      expect(issuesFor(withIdentity({ kind }))).toEqual([
        { path: "foreman.public.identity.kind", message: "must be google_workspace" },
      ]);
    });

    test.each([
      "1234-abc",
      "1234-abc.apps.googleusercontent.com.attacker.example",
      ".apps.googleusercontent.com",
      "GOCSPX-pasted-client-secret",
    ])("refuses the client ID %p without echoing it", (clientId) => {
      expect(unechoed(withIdentity({ client_id: clientId }), "GOCSPX", "attacker")).toEqual([
        {
          path: "foreman.public.identity.client_id",
          message: "must be a Google OAuth client ID ending in .apps.googleusercontent.com",
        },
      ]);
    });

    test("refuses a raw client secret in place of its reference, without echoing it", () => {
      const issues = unechoed(
        withIdentity({ client_secret_secret: "GOCSPX-pasted-client-secret" }),
        "GOCSPX",
      );
      expect(issues.map((issue) => issue.path)).toEqual([
        "foreman.public.identity.client_secret_secret",
      ]);
      expect(issues[0]?.message).toContain("Secrets Manager secret ARN");
    });

    test.each([
      [
        "arn:aws:secretsmanager:eu-west-2:123456789012:secret:x/elsewhere-AbCdEf",
        "must be a secret in the factory Region, aws.region",
      ],
      [
        "arn:aws:secretsmanager:us-east-1:210987654321:secret:x/elsewhere-AbCdEf",
        "must be a secret in the factory account, aws.account_id",
      ],
    ])("refuses a client secret outside the factory's Region or account", (arn, message) => {
      expect(unechoed(withIdentity({ client_secret_secret: arn }), "elsewhere")).toEqual([
        { path: "foreman.public.identity.client_secret_secret", message },
      ]);
    });
  });

  describe("the second public subnet", () => {
    const REQUIRED_PUBLIC =
      "is required for a public foreman, foreman.public: its load balancer needs subnets in two availability zones";

    test("a public foreman requires both of its fields", () => {
      expect(issuesFor(withPublic({}, {}))).toEqual([
        { path: "network.secondary_availability_zone", message: REQUIRED_PUBLIC },
        { path: "network.secondary_public_subnet_cidr", message: REQUIRED_PUBLIC },
      ]);
    });

    test("a public foreman requires them even before network declares anything else", () => {
      const { network: _network, ...document } = withPublic();
      expect(issuesFor(document).map((issue) => issue.path)).toEqual([
        "network.secondary_availability_zone",
        "network.secondary_public_subnet_cidr",
      ]);
    });

    test.each([
      [
        { secondary_availability_zone: "us-east-1b" },
        "network.secondary_public_subnet_cidr",
        "is required with network.secondary_availability_zone",
      ],
      [
        { secondary_public_subnet_cidr: "10.78.2.0/24" },
        "network.secondary_availability_zone",
        "is required with network.secondary_public_subnet_cidr",
      ],
    ])("its fields are set together, public or not", (network, path, message) => {
      expect(issuesFor(withPublic({}, network))).toEqual([{ path, message }]);
      const complete = completeDocument();
      const tailnetOnly = {
        ...complete,
        network: { ...(complete.network as Record<string, unknown>), ...network },
      };
      expect(issuesFor(tailnetOnly)).toEqual([{ path, message }]);
    });

    test("may be declared without a public foreman", () => {
      const complete = completeDocument();
      const document = {
        ...complete,
        network: { ...(complete.network as Record<string, unknown>), ...SECONDARY },
      };
      expect(assessCompleteness(parsed(document)).complete).toBe(true);
    });

    test.each([
      ["secondary_availability_zone", "us-east-1", "must be an availability zone like us-east-1b"],
      ["secondary_public_subnet_cidr", "10.78.2.0", "must be an IPv4 CIDR block"],
    ])("refuses a malformed %s", (field, value, message) => {
      expect(issuesFor(withPublic({}, { ...SECONDARY, [field]: value }))).toEqual([
        { path: `network.${field}`, message },
      ]);
    });

    test("its zone differs from network.availability_zone, never echoed", () => {
      const document = withPublic({}, { ...SECONDARY, secondary_availability_zone: "us-east-1a" });
      expect(unechoed(document, "us-east-1a")).toEqual([
        {
          path: "network.secondary_availability_zone",
          message:
            "must differ from network.availability_zone: a load balancer needs subnets in two availability zones",
        },
      ]);
    });

    test.each(["10.79.2.0/24", "10.0.0.0/8", "10.78.0.0/15"])(
      "its block %p must lie inside network.vpc_cidr, never echoed",
      (cidr) => {
        const document = withPublic({}, { ...SECONDARY, secondary_public_subnet_cidr: cidr });
        expect(unechoed(document, "10.7")).toEqual([
          {
            path: "network.secondary_public_subnet_cidr",
            message: "must be inside network.vpc_cidr",
          },
        ]);
      },
    );

    test.each(["10.78.1.0/24", "10.78.1.128/25", "10.78.0.0/23", "10.78.1.7/32"])(
      "its block %p must not overlap network.public_subnet_cidr, never echoed",
      (cidr) => {
        const document = withPublic({}, { ...SECONDARY, secondary_public_subnet_cidr: cidr });
        expect(unechoed(document, "10.78")).toEqual([
          {
            path: "network.secondary_public_subnet_cidr",
            message: "must not overlap network.public_subnet_cidr",
          },
        ]);
      },
    );

    test.each(["10.78.0.0/24", "10.78.2.0/23", "10.78.255.240/28", "10.78.128.0/17"])(
      "accepts the block %p, inside the VPC and beside the first subnet",
      (cidr) => {
        const document = withPublic({}, { ...SECONDARY, secondary_public_subnet_cidr: cidr });
        expect(parseFactoryInstance(document).valid).toBe(true);
      },
    );

    test("is compared with the zone and blocks only once they are declared and well formed", () => {
      const network = {
        vpc_cidr: "10.78.0.0/33",
        availability_zone: "us-east-1",
        ...SECONDARY,
        secondary_availability_zone: "us-east-1b",
        secondary_public_subnet_cidr: "192.168.0.0/24",
      };
      expect(issuesFor(withPublic({}, network)).map((issue) => issue.path)).toEqual([
        "network.vpc_cidr",
        "network.availability_zone",
      ]);
      const { network: _network, ...bare } = withPublic();
      expect(parseFactoryInstance({ ...bare, network: SECONDARY }).valid).toBe(true);
    });
  });

  test("without its client secret it is incomplete, naming the command that stores it", () => {
    expect(assessCompleteness(parsed(withIdentity({ client_secret_secret: undefined })))).toEqual({
      complete: false,
      missing: ["foreman.public.identity.client_secret_secret"],
      commands: {
        "foreman.public.identity.client_secret_secret":
          "fffactory secret set foreman-google-client",
      },
    });
  });
});

describe("the foreman's operators (instance-configuration §The foreman's operators)", () => {
  /** The complete document with its foreman on builder-1 naming `operators`. */
  const withOperators = (operators: unknown): Record<string, unknown> => ({
    ...completeDocument(),
    foreman: { host: "builder-1", operators, dispatch: DISPATCH },
  });
  const LOGIN_MESSAGE = "must be a tailnet login: one token without blanks, at most 320 characters";

  test("a login named twice, without case, is refused as a duplicate, quoting neither", () => {
    const issues = issuesFor(withOperators(["a@x", "A@X"]));
    expect(issues).toEqual([
      {
        path: "foreman.operators[1]",
        message: "duplicates foreman.operators[0]: logins compare without case",
      },
    ]);
    expect(JSON.stringify(issues)).not.toContain("@x");
    expect(JSON.stringify(issues)).not.toContain("@X");
  });

  test("names distinct tailnet logins, complete, in the order given", () => {
    const instance = parsed(withOperators(["alice@example.com", "bob@github", "Carol"]));
    expect(instance.foreman?.operators).toEqual(["alice@example.com", "bob@github", "Carol"]);
    expect(assessCompleteness(instance).complete).toBe(true);
  });

  test("absent, the document is valid, complete and means what it did", () => {
    const instance = parsed(withForeman());
    expect(instance.foreman?.operators).toBeUndefined();
    expect(assessCompleteness(instance).complete).toBe(true);
  });

  test("an empty list is refused: it would name nobody", () => {
    expect(issuesFor(withOperators([]))).toEqual([
      { path: "foreman.operators", message: "must list at least one tailnet login" },
    ]);
  });

  test("a list of anything but logins is refused", () => {
    expect(issuesFor(withOperators("alice@example.com"))).toEqual([
      { path: "foreman.operators", message: "must be an array" },
    ]);
  });

  test.each([
    ["empty", ""],
    ["with a blank", "alice example"],
    ["with a tab", "alice\texample"],
    ["with a newline", "alice\n"],
    ["over 320 characters", `${"a".repeat(310)}@example.com`],
  ])("each entry %s is refused by its index, never quoted", (_, login) => {
    const issues = issuesFor(withOperators(["bob@example.com", login]));
    expect(issues).toEqual([{ path: "foreman.operators[1]", message: LOGIN_MESSAGE }]);
    if (login.length > 0) expect(JSON.stringify(issues)).not.toContain(login.slice(0, 5));
  });

  test("an entry that is not a string is refused by its index", () => {
    expect(issuesFor(withOperators([1, "bob@example.com"]))).toEqual([
      { path: "foreman.operators[0]", message: "must be a string" },
    ]);
  });

  test("320 characters is the longest login, counted in characters", () => {
    expect(parseFactoryInstance(withOperators(["a".repeat(320)])).valid).toBe(true);
    expect(parseFactoryInstance(withOperators(["é".repeat(320)])).valid).toBe(true);
  });

  test("every duplicate names the first entry it repeats", () => {
    expect(issuesFor(withOperators(["a@x", "b@x", "B@x", "A@x", "a@X"]))).toEqual([
      {
        path: "foreman.operators[2]",
        message: "duplicates foreman.operators[1]: logins compare without case",
      },
      {
        path: "foreman.operators[3]",
        message: "duplicates foreman.operators[0]: logins compare without case",
      },
      {
        path: "foreman.operators[4]",
        message: "duplicates foreman.operators[0]: logins compare without case",
      },
    ]);
  });
});

describe("readOperators (foreman §Its configuration)", () => {
  test("logins valid under factory.json's rule are kept, in order", () => {
    expect(readOperators(["b@x", "a@x"])).toEqual(["b@x", "a@x"]);
  });

  test("logins factory.json's rule refuses are not read", () => {
    for (const value of [[], ["a@x", "A@X"], ["a b"], "a@x", [1], null])
      expect(readOperators(value)).toBeUndefined();
  });
});
