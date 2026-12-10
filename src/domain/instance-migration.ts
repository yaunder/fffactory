/**
 * factory.json's migration from schema version 1 to 2, which `fffactory upgrade` alone runs
 * (`docs/specs/plan-apply.md` §Upgrade). The release reads version 1 only to migrate it: version 1
 * is version 2 with each host's `hosts[].dispatch` in place of the one `foreman`, without
 * `hosts[].lanes`, and with a repository a host may place more than once.
 *
 * `migrateToV2` places the foreman on the host whose dispatch is enabled, or on the one host
 * declaring dispatch when none is enabled, and refuses, naming the hosts, when that is ambiguous.
 * It gives every host one slot per lane (`MIGRATED_LANES`), the fixed slots dispatch had before
 * schema version 2. What it did is returned beside the document, for the upgrade's review to show.
 */
import {
  type DispatchSettings,
  dispatchRule,
  documentIssues,
  type FactoryInstance,
  type Foreman,
  type Host,
  type HostKey,
  type Issue,
  type Lanes,
  MIGRATED_SCHEMA_VERSION,
  SCHEMA_VERSION,
  type SchemaRule,
} from "./instance";

/** A schema-1 host: a schema-2 host without lanes that may declare its own dispatch settings. */
export interface HostV1 extends Omit<Host, "lanes"> {
  readonly dispatch?: DispatchSettings;
}

/** A schema-1 factory.json: no `foreman`, and dispatch settings on any host. */
export interface FactoryInstanceV1
  extends Omit<FactoryInstance, "schema_version" | "hosts" | "foreman"> {
  readonly schema_version: typeof MIGRATED_SCHEMA_VERSION;
  readonly hosts?: readonly HostV1[];
}

/**
 * Version 1's rule: version 2's, with `hosts[].dispatch`, without `foreman` or `hosts[].lanes`,
 * repeats allowed.
 */
const SCHEMA_VERSION_1: SchemaRule = {
  version: MIGRATED_SCHEMA_VERSION,
  hostFields: { dispatch: dispatchRule },
  foreman: false,
  placesOnce: false,
};

const schemaVersion1Issues = documentIssues(SCHEMA_VERSION_1);

export type InstanceV1Parse =
  | { readonly valid: true; readonly instance: FactoryInstanceV1 }
  | { readonly valid: false; readonly issues: readonly Issue[] };

/** Validates an untyped document as factory.json schema v1, reporting every issue by field path. */
export function parseSchemaV1(document: unknown): InstanceV1Parse {
  const issues = schemaVersion1Issues(document);
  return issues.length === 0
    ? { valid: true, instance: document as FactoryInstanceV1 }
    : { valid: false, issues };
}

/**
 * The lanes the migration writes on every host: one slot each, the slots dispatch had, fixed in
 * code, before schema version 2, so a migrated factory dispatches as it did.
 */
export const MIGRATED_LANES: Lanes = Object.freeze({ epic: 1, issue: 1 });

/**
 * The host fields schema version 2 lays out before `lanes`: the migration writes a host's lanes
 * right after the last of them it has, where `examples/factory.json` has them. `key` is required,
 * so there always is one.
 */
const FIELDS_BEFORE_LANES: readonly string[] = ["key", "instance_type", "root_volume_gib"];

/** The repositories a host placed more than once, each once, in the order first placed. */
export interface RepeatedPlacement {
  readonly host: HostKey;
  readonly repositories: readonly string[];
}

/**
 * What the migration did, for the upgrade's review: where the foreman was placed, whose
 * dispatch settings were dropped, which hosts were given `MIGRATED_LANES`, and which repeated
 * placements were placed once. Host and repository keys passed their format checks, so they may
 * be shown.
 */
export interface SchemaMigration {
  /** The host whose dispatch settings became the foreman's; absent when no host declared any. */
  readonly foreman?: HostKey;
  /** Every other host that declared dispatch settings, none of them enabled: dropped. */
  readonly dropped: readonly HostKey[];
  /** The hosts given `MIGRATED_LANES`: every host, in order. */
  readonly lanes: readonly HostKey[];
  /** The hosts that placed a repository more than once, which schema version 2 refuses. */
  readonly deduplicated: readonly RepeatedPlacement[];
}

export type MigrationToV2 =
  | {
      readonly kind: "migrated";
      readonly instance: FactoryInstance;
      readonly migration: SchemaMigration;
    }
  /** Several hosts declare dispatch, and which one is the foreman is not for fffactory to guess. */
  | { readonly kind: "ambiguous_dispatch"; readonly hosts: readonly HostKey[] };

/** Why an ambiguous schema-1 document is refused, naming its hosts, whose keys were validated. */
export function ambiguousDispatch(hosts: readonly HostKey[]): string {
  return (
    `several hosts declare dispatch (${hosts.join(", ")}); schema version 2 has one foreman: ` +
    "keep dispatch on one host, with the release factory.json pins, then upgrade"
  );
}

/** The host whose dispatch settings the foreman takes, or the hosts that make it ambiguous. */
function foremanHost(
  hosts: readonly HostV1[],
): { readonly host?: HostV1 } | { readonly ambiguous: readonly HostKey[] } {
  const declaring = hosts.filter((host) => host.dispatch !== undefined);
  const enabled = declaring.filter((host) => host.dispatch?.enabled === true);
  if (enabled.length === 1) return { host: enabled[0] };
  if (enabled.length > 1) return { ambiguous: enabled.map((host) => host.key) };
  if (declaring.length <= 1) return { host: declaring[0] };
  return { ambiguous: declaring.map((host) => host.key) };
}

/** Each repository a host places, once, in the order first placed, and those it repeated. */
function placedOnce(repositories: readonly string[]): { placed: string[]; repeated: string[] } {
  const placed: string[] = [];
  const repeated: string[] = [];
  for (const key of repositories)
    if (!placed.includes(key)) placed.push(key);
    else if (!repeated.includes(key)) repeated.push(key);
  return { placed, repeated };
}

/**
 * A schema-1 host as schema 2 has it, by own entries: no `dispatch`, each repository once, and
 * `MIGRATED_LANES`, a copy of its own, after the last field schema 2 lays out before them.
 */
function migratedHost(host: HostV1): { host: Host; repeated: string[] } {
  const once = placedOnce(host.repositories ?? []);
  const entries = Object.entries(host).flatMap(([field, value]): [string, unknown][] => {
    if (field === "dispatch") return [];
    return [[field, field === "repositories" ? once.placed : value]];
  });
  const before = entries.findLastIndex(([field]) => FIELDS_BEFORE_LANES.includes(field));
  entries.splice(before + 1, 0, ["lanes", { ...MIGRATED_LANES }]);
  return { host: Object.fromEntries(entries) as unknown as Host, repeated: once.repeated };
}

/**
 * factory.json schema version 2 from a valid schema-1 document (pure): every field copied by own
 * entries and in its place, `schema_version` 2, each host's `dispatch` removed, each of its
 * repositories placed once and `MIGRATED_LANES` added, and `foreman` last, from the host the rule
 * picks:
 *
 * - no host declares `dispatch`: no foreman;
 * - exactly one host's `dispatch.enabled` is true: that host, the others' settings dropped;
 * - none enabled and exactly one host declares `dispatch`: that host, disabled as declared;
 * - otherwise, refused, naming the enabled hosts, or, none enabled, every host declaring it.
 */
export function migrateToV2(v1: FactoryInstanceV1): MigrationToV2 {
  const hosts = v1.hosts ?? [];
  const picked = foremanHost(hosts);
  if ("ambiguous" in picked) return { kind: "ambiguous_dispatch", hosts: picked.ambiguous };
  const migrated = hosts.map(migratedHost);
  const foreman: Foreman | undefined =
    picked.host?.dispatch === undefined
      ? undefined
      : {
          host: picked.host.key,
          dispatch: Object.fromEntries(Object.entries(picked.host.dispatch)),
        };
  const entries = Object.entries(v1).map(([field, value]): [string, unknown] => {
    if (field === "schema_version") return [field, SCHEMA_VERSION];
    if (field === "hosts") return [field, migrated.map(({ host }) => host)];
    return [field, value];
  });
  const instance = Object.fromEntries(
    foreman === undefined ? entries : [...entries, ["foreman", foreman]],
  ) as unknown as FactoryInstance;
  return {
    kind: "migrated",
    instance,
    migration: {
      ...(foreman === undefined ? {} : { foreman: foreman.host }),
      dropped: hosts
        .filter((host) => host.dispatch !== undefined && host.key !== foreman?.host)
        .map((host) => host.key),
      lanes: hosts.map((host) => host.key),
      deduplicated: hosts.flatMap((host, index) => {
        const repeated = migrated[index]?.repeated ?? [];
        return repeated.length === 0 ? [] : [{ host: host.key, repositories: repeated }];
      }),
    },
  };
}

/** What a schema-1 factory.json's backup is named after: its path, then this. */
export const SCHEMA_1_BACKUP_SUFFIX = ".schema-1.bak";

/**
 * Where `fffactory upgrade` keeps a schema-1 factory.json's text, create-only, before writing its
 * schema-2 document: beside it. Instance discovery matches only `factory.json`, so it is never
 * selected.
 */
export function schemaBackupPath(instancePath: string): string {
  return `${instancePath}${SCHEMA_1_BACKUP_SUFFIX}`;
}
