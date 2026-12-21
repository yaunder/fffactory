import { describe, expect, test } from "bun:test";
import { assessCompleteness, type HostKey, parseFactoryInstance } from "../../src/domain/instance";
import {
  ambiguousDispatch,
  type FactoryInstanceV1,
  intervalFromCron,
  MIGRATED_LANES,
  migrateToV2,
  parseSchemaV1,
  schemaBackupPath,
  unmappableCron,
} from "../../src/domain/instance-migration";

const SECRET_ARN = "arn:aws:secretsmanager:us-east-1:123456789012:secret:factory/tailscale-AbCdEf";

const DISPATCH = {
  enabled: true,
  cron: "*/15 * * * *",
  timezone: "UTC",
  provider: "claude",
  model: "claude-sonnet-5",
  mode: "default",
  cwd: "/home/factory",
};
const DISABLED = { enabled: false, cron: "*/30 * * * *" };

/**
 * `DISPATCH` as the migration writes it: its interval, from its cron, in the cron's place, and
 * neither its timezone nor its directory, which schema version 2 does not have.
 */
const MIGRATED_DISPATCH = {
  enabled: true,
  interval: "15min",
  provider: "claude",
  model: "claude-sonnet-5",
  mode: "default",
};
const MIGRATED_DISABLED = { enabled: false, interval: "30min" };

const host = (key: string, more: object = {}) => ({
  key,
  instance_type: "m7i.xlarge",
  root_volume_gib: 200,
  paseo_password_secret: SECRET_ARN,
  repositories: ["factory"],
  ...more,
});

const LANES = { epic: 1, issue: 1 };

/** `host(key, more)` as the migration writes it: one slot per lane, where schema 2 has them. */
const migratedHost = (key: string, more: object = {}) => {
  const { paseo_password_secret, ...rest } = host(key, more) as Record<string, unknown>;
  const { key: _, instance_type, root_volume_gib, ...after } = rest;
  return { key, instance_type, root_volume_gib, lanes: LANES, paseo_password_secret, ...after };
};

/** A complete schema-1 document whose hosts are `hosts`, each with `hosts[].dispatch` as given. */
function v1Document(...hosts: object[]): Record<string, unknown> {
  return {
    $schema: "../schemas/factory.schema.json",
    schema_version: 1,
    release: "0.0.12",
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
        remote: "https://github.com/yaunder/fffactory",
        path: "factory",
        branch: "main",
      },
      {
        key: "product",
        remote: "https://github.com/yaunder/product",
        path: "product",
        branch: "main",
      },
    ],
    hosts,
  };
}

function v1(document: unknown): FactoryInstanceV1 {
  const parsed = parseSchemaV1(document);
  if (!parsed.valid) throw new Error(`expected valid: ${JSON.stringify(parsed.issues)}`);
  return parsed.instance;
}

function migrated(document: unknown) {
  const result = migrateToV2(v1(document));
  if (result.kind !== "migrated") throw new Error(`expected a migration: ${result.kind}`);
  return result;
}

const keys = (...values: string[]) => values as HostKey[];

describe("schema version 1, read only to migrate it (plan-apply §Upgrade)", () => {
  test("accepts a schema-1 document with hosts[].dispatch, which schema version 2 refuses", () => {
    const document = v1Document(host("builder-1", { dispatch: DISPATCH }));
    expect(parseSchemaV1(document)).toEqual({ valid: true, instance: document as never });
  });

  test("validates each host's dispatch by the dispatch settings' rule, at its schema-1 path", () => {
    const document = v1Document(
      host("builder-1", { dispatch: { ...DISPATCH, cwd: "relative", extra: 1 } }),
    );
    expect(parseSchemaV1(document)).toEqual({
      valid: false,
      issues: [
        { path: "hosts[0].dispatch.extra", message: "is not a recognized field" },
        { path: "hosts[0].dispatch.cwd", message: "must be an absolute path" },
      ],
    });
  });

  test("refuses `foreman`, which schema version 1 never had, and anything else version 2 refuses", () => {
    const document = {
      ...v1Document(host("builder-1")),
      foreman: { host: "builder-1" },
      factory_id: "NOT AN ID",
    };
    const parsed = parseSchemaV1(document);
    expect(parsed.valid).toBe(false);
    if (parsed.valid) return;
    expect(parsed.issues).toContainEqual({ path: "foreman", message: "is not a recognized field" });
    expect(parsed.issues.map((issue) => issue.path)).toContain("factory_id");
    expect(parsed.issues).toHaveLength(2);
  });

  test("refuses hosts[].lanes, which schema version 1 never had", () => {
    const document = v1Document(host("builder-1", { lanes: { epic: 1, issue: 1 } }));
    expect(parseSchemaV1(document)).toEqual({
      valid: false,
      issues: [{ path: "hosts[0].lanes", message: "is not a recognized field" }],
    });
  });

  test("refuses network.secondary_*, the second subnet only schema version 2's public foreman has", () => {
    const document = v1Document(host("builder-1"));
    const network = {
      ...(document.network as object),
      secondary_availability_zone: "us-east-1b",
      secondary_public_subnet_cidr: "10.78.2.0/24",
    };
    expect(parseSchemaV1({ ...document, network })).toEqual({
      valid: false,
      issues: [
        { path: "network.secondary_availability_zone", message: "is not a recognized field" },
        { path: "network.secondary_public_subnet_cidr", message: "is not a recognized field" },
      ],
    });
  });

  test("allows a repository a host places twice, as schema version 1 did", () => {
    const document = v1Document(host("builder-1", { repositories: ["factory", "factory"] }));
    expect(parseSchemaV1(document).valid).toBe(true);
  });

  test("refuses hosts[].dispatch.interval, which schema version 1 never had", () => {
    const document = v1Document(
      host("builder-1", { dispatch: { ...DISPATCH, interval: "15min" } }),
    );
    expect(parseSchemaV1(document)).toEqual({
      valid: false,
      issues: [{ path: "hosts[0].dispatch.interval", message: "is not a recognized field" }],
    });
  });

  test("refuses any other schema version", () => {
    const parsed = parseSchemaV1({ ...v1Document(), schema_version: 2 });
    expect(parsed).toEqual({
      valid: false,
      issues: [{ path: "schema_version", message: "must be 1" }],
    });
  });
});

describe("migrateToV2 (plan-apply §Upgrade, foreman §Placement)", () => {
  test("no host declares dispatch: no foreman", () => {
    const document = v1Document(host("builder-1"), host("builder-2"));
    const { instance, migration } = migrated(document);
    expect(instance).toEqual({
      ...document,
      schema_version: 2,
      hosts: [migratedHost("builder-1"), migratedHost("builder-2")],
    } as never);
    expect("foreman" in instance).toBe(false);
    expect(migration).toEqual({
      dropped: [],
      lanes: keys("builder-1", "builder-2"),
      deduplicated: [],
    });
  });

  test("no hosts at all: no foreman, and no host given lanes", () => {
    const { hosts: _, ...document } = v1Document();
    const { instance, migration } = migrated(document);
    expect(instance).toEqual({ ...document, schema_version: 2 } as never);
    expect(migration).toEqual({ dropped: [], lanes: [], deduplicated: [] });
  });

  test("an empty hosts list stays empty, no host given lanes", () => {
    const { instance, migration } = migrated(v1Document());
    expect(instance.hosts).toEqual([]);
    expect(migration.lanes).toEqual([]);
  });

  test("every host gets one slot per lane, the slots dispatch had before lanes, the foreman's or not", () => {
    expect(MIGRATED_LANES).toEqual({ epic: 1, issue: 1 });
    const document = v1Document(
      host("builder-1", { dispatch: DISPATCH }),
      host("builder-2", { dispatch: DISABLED }),
      host("builder-3"),
    );
    const { instance, migration } = migrated(document);
    expect(instance.hosts?.map((entry) => entry.lanes)).toEqual([LANES, LANES, LANES]);
    expect(migration.lanes).toEqual(keys("builder-1", "builder-2", "builder-3"));
    // Each host its own object, never one shared between hosts or with MIGRATED_LANES.
    const [first, second] = instance.hosts ?? [];
    expect(first?.lanes).not.toBe(second?.lanes);
    expect(first?.lanes).not.toBe(MIGRATED_LANES);
  });

  test("a host's lanes go where schema 2's host has them: right after the last of its key, instance type and root volume", () => {
    const placed = (fields: Record<string, unknown>) => {
      const { instance } = migrated(v1Document(fields));
      return Object.keys(instance.hosts?.[0] ?? {});
    };
    expect(
      placed({ key: "builder-1", instance_type: "m7i.xlarge", repositories: ["factory"] }),
    ).toEqual(["key", "instance_type", "lanes", "repositories"]);
    expect(placed({ key: "builder-1", interactive_logins: ["github"] })).toEqual([
      "key",
      "lanes",
      "interactive_logins",
    ]);
    expect(placed({ key: "builder-1", root_volume_gib: 200 })).toEqual([
      "key",
      "root_volume_gib",
      "lanes",
    ]);
    expect(placed({ repositories: ["factory"], root_volume_gib: 200, key: "builder-1" })).toEqual([
      "repositories",
      "root_volume_gib",
      "key",
      "lanes",
    ]);
  });

  test("exactly one host enabled: it becomes the foreman, the others' disabled settings dropped", () => {
    const document = v1Document(
      host("builder-1", { dispatch: DISABLED }),
      host("builder-2", { dispatch: DISPATCH }),
      host("builder-3"),
      host("builder-4", { dispatch: { enabled: false } }),
    );
    const { instance, migration } = migrated(document);
    expect(instance).toEqual({
      ...document,
      schema_version: 2,
      hosts: [
        migratedHost("builder-1"),
        migratedHost("builder-2"),
        migratedHost("builder-3"),
        migratedHost("builder-4"),
      ],
      foreman: { host: "builder-2", dispatch: MIGRATED_DISPATCH },
    } as never);
    expect(migration).toEqual({
      foreman: "builder-2" as HostKey,
      dispatch: { interval: "15min", dropped: ["timezone", "cwd"] },
      dropped: keys("builder-1", "builder-4"),
      lanes: keys("builder-1", "builder-2", "builder-3", "builder-4"),
      deduplicated: [],
    });
  });

  test("none enabled, exactly one declared: it becomes the foreman, disabled as declared", () => {
    const document = v1Document(host("builder-1"), host("builder-2", { dispatch: DISABLED }));
    const { instance, migration } = migrated(document);
    expect(instance.foreman).toEqual({ host: "builder-2" as HostKey, dispatch: MIGRATED_DISABLED });
    expect(instance.hosts).toEqual([migratedHost("builder-1"), migratedHost("builder-2")] as never);
    expect(migration).toEqual({
      foreman: "builder-2" as HostKey,
      dispatch: { interval: "30min", dropped: [] },
      dropped: [],
      lanes: keys("builder-1", "builder-2"),
      deduplicated: [],
    });
  });

  test("several enabled: refused, naming the enabled hosts", () => {
    const document = v1Document(
      host("builder-1", { dispatch: DISPATCH }),
      host("builder-2", { dispatch: DISABLED }),
      host("builder-3", { dispatch: DISPATCH }),
    );
    expect(migrateToV2(v1(document))).toEqual({
      kind: "ambiguous_dispatch",
      hosts: keys("builder-1", "builder-3"),
    });
  });

  test("several declared, none enabled: refused, naming every host that declares dispatch", () => {
    const document = v1Document(
      host("builder-1", { dispatch: DISABLED }),
      host("builder-2"),
      host("builder-3", { dispatch: {} }),
    );
    expect(migrateToV2(v1(document))).toEqual({
      kind: "ambiguous_dispatch",
      hosts: keys("builder-1", "builder-3"),
    });
  });

  test("the refusal's words name the hosts and what to do", () => {
    expect(ambiguousDispatch(keys("builder-1", "builder-3"))).toBe(
      "several hosts declare dispatch (builder-1, builder-3); schema version 2 has one foreman: " +
        "keep dispatch on one host, with the release factory.json pins, then upgrade",
    );
  });

  test("a repository a host places twice is placed once, first occurrences kept in order, and the preview says so", () => {
    const document = v1Document(
      host("builder-1", { repositories: ["product", "factory", "product", "product", "factory"] }),
      host("builder-2", { repositories: ["factory"] }),
    );
    const { instance, migration } = migrated(document);
    expect(instance.hosts?.map((entry) => entry.repositories)).toEqual([
      ["product", "factory"],
      ["factory"],
    ]);
    expect(migration.deduplicated).toEqual([
      { host: "builder-1" as HostKey, repositories: ["product", "factory"] },
    ]);
  });

  test("every other field is copied as it is, by own entries, in its place", () => {
    const document: Record<string, unknown> = {
      ...v1Document(
        host("builder-1", {
          dispatch: DISPATCH,
          interactive_logins: ["github"],
        }),
      ),
      log_archive: { enabled: true },
      credentials: { github_token_secret: SECRET_ARN },
    };
    const { instance } = migrated(document);
    expect(Object.keys(instance)).toEqual([...Object.keys(document), "foreman"]);
    expect(instance.hosts?.[0]).toEqual(
      migratedHost("builder-1", { interactive_logins: ["github"] }) as never,
    );
    expect(Object.keys(instance.hosts?.[0] ?? {})).toEqual([
      "key",
      "instance_type",
      "root_volume_gib",
      "lanes",
      "paseo_password_secret",
      "repositories",
      "interactive_logins",
    ]);
    // The schema-1 document is left as it was.
    expect(document.schema_version).toBe(1);
    expect((document.hosts as { dispatch?: unknown }[])[0]?.dispatch).toEqual(DISPATCH);
  });

  test("a complete schema-1 document migrates to a valid and complete schema-2 document", () => {
    const documents = [
      v1Document(),
      v1Document(host("builder-1")),
      v1Document(host("builder-1", { dispatch: DISPATCH }), host("builder-2", { dispatch: {} })),
      v1Document(host("builder-1", { dispatch: DISABLED, repositories: ["factory", "factory"] })),
    ];
    for (const document of documents) {
      const { instance } = migrated(document);
      expect(parseFactoryInstance(instance).valid).toBe(true);
      expect(assessCompleteness(instance)).toEqual({ complete: true, missing: [], commands: {} });
    }
  });
});

describe("the foreman's interval from schema 1's cron (plan-apply §From schema version 1)", () => {
  test.each([
    ["*/15 * * * *", "15min"],
    ["*/1 * * * *", "1min"],
    ["*/59 * * * *", "59min"],
    ["* * * * *", "1min"],
    ["*/30  *\t* * *", "30min"],
    [" */5 * * * * ", "5min"],
  ])("maps %j to %s", (cron, interval) => {
    expect(intervalFromCron(cron)).toBe(interval);
  });

  test.each([
    "0 9 * * 1-5",
    "0 * * * *",
    "*/60 * * * *",
    "*/0 * * * *",
    "*/05 * * * *",
    "*/15 9-17 * * *",
    "*/15 * * * 1-5",
    "*/15 * * *",
    "*/15 * * * * *",
    "@hourly",
    "15min",
  ])("has no interval for %j", (cron) => {
    expect(intervalFromCron(cron)).toBeUndefined();
  });

  test("the foreman's dispatch takes the interval in its cron's place, its timezone and directory dropped", () => {
    const declared = {
      provider: "claude",
      cron: "*/15 * * * *",
      enabled: true,
      timezone: "UTC",
      cwd: "/home/factory",
    };
    const { instance, migration } = migrated(v1Document(host("builder-1", { dispatch: declared })));
    expect(instance.foreman?.dispatch).toEqual({
      provider: "claude",
      interval: "15min",
      enabled: true,
    });
    // The review says so: the interval its cron became, and the fields dropped, as declared.
    expect(migration.dispatch).toEqual({ interval: "15min", dropped: ["timezone", "cwd"] });
    expect(Object.keys(instance.foreman?.dispatch ?? {})).toEqual([
      "provider",
      "interval",
      "enabled",
    ]);
  });

  test("a foreman's dispatch without a cron gains no interval, and still loses its timezone and directory", () => {
    const declared = { enabled: false, cwd: "/home/factory", timezone: "UTC" };
    const { instance, migration } = migrated(v1Document(host("builder-1", { dispatch: declared })));
    expect(instance.foreman?.dispatch).toEqual({ enabled: false });
    expect(migration.dispatch).toEqual({ dropped: ["timezone", "cwd"] });
  });

  test("a cron it cannot map refuses the migration, naming the foreman's host and the cron", () => {
    const document = v1Document(
      host("builder-1", { dispatch: { ...DISPATCH, cron: "0 9 * * 1-5" } }),
    );
    expect(migrateToV2(v1(document))).toEqual({
      kind: "unmappable_cron",
      host: "builder-1" as HostKey,
      cron: "0 9 * * 1-5",
    });
  });

  test("a disabled foreman's cron it cannot map is refused too: schema version 2 keeps only the interval", () => {
    const document = v1Document(
      host("builder-1", { dispatch: { enabled: false, cron: "@daily" } }),
    );
    expect(migrateToV2(v1(document))).toEqual({
      kind: "unmappable_cron",
      host: "builder-1" as HostKey,
    });
  });

  test("a dropped host's cron is never mapped, so it never refuses", () => {
    const document = v1Document(
      host("builder-1", { dispatch: { enabled: false, cron: "0 9 * * 1-5" } }),
      host("builder-2", { dispatch: DISPATCH }),
    );
    expect(migrated(document).instance.foreman?.dispatch).toEqual(MIGRATED_DISPATCH);
  });

  test("an ambiguous foreman is refused first", () => {
    const document = v1Document(
      host("builder-1", { dispatch: { ...DISPATCH, cron: "0 9 * * 1-5" } }),
      host("builder-2", { dispatch: DISPATCH }),
    );
    expect(migrateToV2(v1(document)).kind).toBe("ambiguous_dispatch");
  });

  test("the refusal's words name the cron and the form it must take", () => {
    expect(unmappableCron("builder-1" as HostKey, "0 9 * * 1-5")).toBe(
      "builder-1's hosts[].dispatch.cron, 0 9 * * 1-5, has no interval: schema version 2's " +
        "foreman ticks every foreman.dispatch.interval, which the migration takes only from a " +
        "cron of the form */N * * * * (N from 1 to 59) or * * * * *: set builder-1's cron to " +
        "that form, with the release factory.json pins, then upgrade",
    );
  });

  test("the refusal never echoes a cron that is not made of cron's own characters", () => {
    expect(unmappableCron("builder-1" as HostKey)).toBe(
      "builder-1's hosts[].dispatch.cron has no interval: schema version 2's " +
        "foreman ticks every foreman.dispatch.interval, which the migration takes only from a " +
        "cron of the form */N * * * * (N from 1 to 59) or * * * * *: set builder-1's cron to " +
        "that form, with the release factory.json pins, then upgrade",
    );
    const document = v1Document(
      host("builder-1", { dispatch: { enabled: true, cron: "ghp_pasted token" } }),
    );
    expect(JSON.stringify(migrateToV2(v1(document)))).not.toContain("ghp_pasted");
  });
});

describe("the schema-1 backup (plan-apply §The pin move and the plan)", () => {
  test("is kept beside factory.json", () => {
    expect(schemaBackupPath("/work/.fffactory/factory.json")).toBe(
      "/work/.fffactory/factory.json.schema-1.bak",
    );
  });
});
