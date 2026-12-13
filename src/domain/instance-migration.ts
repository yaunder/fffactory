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
  schemaVersion1DispatchRule,
} from "./instance";

/**
 * Schema version 1's dispatch settings: version 2's without `interval`, which it never had, and
 * with the Paseo schedule's `cron`, `timezone` and `cwd`, which version 2 does not have.
 */
export interface DispatchSettingsV1 extends Omit<DispatchSettings, "interval"> {
  readonly cron?: string;
  readonly timezone?: string;
  readonly cwd?: string;
}

/** Schema version 1's dispatch fields schema version 2 does not have; `cron` becomes `interval`. */
const DROPPED_DISPATCH_FIELDS = ["timezone", "cwd"] as const;
export type DroppedDispatchField = (typeof DROPPED_DISPATCH_FIELDS)[number];

/**
 * What the foreman's schema-1 dispatch settings became, as the review shows it: the interval its
 * `cron` gave, in the cron's place, none without a cron, and those of its `timezone` and `cwd` it
 * declared, dropped, in that order.
 */
export interface MigratedDispatch {
  /** A dispatch interval (`isDispatchInterval`), whose format cannot hold a secret. */
  readonly interval?: string;
  readonly dropped: readonly DroppedDispatchField[];
}

/** A schema-1 host: a schema-2 host without lanes that may declare its own dispatch settings. */
export interface HostV1 extends Omit<Host, "lanes"> {
  readonly dispatch?: DispatchSettingsV1;
}

/** A schema-1 factory.json: no `foreman`, and dispatch settings on any host. */
export interface FactoryInstanceV1
  extends Omit<FactoryInstance, "schema_version" | "hosts" | "foreman"> {
  readonly schema_version: typeof MIGRATED_SCHEMA_VERSION;
  readonly hosts?: readonly HostV1[];
}

/**
 * Version 1's rule: version 2's, with `hosts[].dispatch` (without `interval`), without `foreman`
 * or `hosts[].lanes`, repeats allowed.
 */
const SCHEMA_VERSION_1: SchemaRule = {
  version: MIGRATED_SCHEMA_VERSION,
  hostFields: { dispatch: schemaVersion1DispatchRule },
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
  /** What the foreman's dispatch settings became; present exactly when `foreman` is. */
  readonly dispatch?: MigratedDispatch;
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
  | { readonly kind: "ambiguous_dispatch"; readonly hosts: readonly HostKey[] }
  /**
   * The foreman's host's cron has no interval (`intervalFromCron`): the cron, only when it is
   * made of cron's own characters alone (`PRINTABLE_CRON`), so a pasted secret is never echoed.
   */
  | { readonly kind: "unmappable_cron"; readonly host: HostKey; readonly cron?: string };

/** Why an ambiguous schema-1 document is refused, naming its hosts, whose keys were validated. */
export function ambiguousDispatch(hosts: readonly HostKey[]): string {
  return (
    `several hosts declare dispatch (${hosts.join(", ")}); schema version 2 has one foreman: ` +
    "keep dispatch on one host, with the release factory.json pins, then upgrade"
  );
}

/**
 * Every N minutes (`*\/N` then four `*`), N without a leading zero (at most 59, checked apart), the
 * fields apart by spaces or tabs.
 */
const EVERY_N_MINUTES = /^\*\/([1-9][0-9]?)[ \t]+\*[ \t]+\*[ \t]+\*[ \t]+\*$/;

/** `* * * * *`: every minute. */
const EVERY_MINUTE = /^\*([ \t]+\*){4}$/;

/**
 * The interval a schema-1 cron becomes (pure): `*\/N * * * *` is `Nmin` (N from 1 to 59) and
 * `* * * * *` is `1min`; any other cron has none. Surrounding spaces and tabs are ignored.
 */
export function intervalFromCron(cron: string): string | undefined {
  const fields = cron.replace(/^[ \t]+|[ \t]+$/g, "");
  if (EVERY_MINUTE.test(fields)) return "1min";
  const minutes = EVERY_N_MINUTES.exec(fields)?.[1];
  return minutes !== undefined && Number(minutes) <= 59 ? `${minutes}min` : undefined;
}

/**
 * A cron made of five fields of cron's own characters alone (digits, `*`, `,`, `/`, `-`), which
 * cannot hold a pasted secret and so may be echoed; any other text is never shown.
 */
const PRINTABLE_CRON = /^[0-9*,/-]{1,20}([ \t]+[0-9*,/-]{1,20}){4}$/;

/** Why a schema-1 foreman's cron refuses the migration, naming the cron when it may be shown. */
export function unmappableCron(host: HostKey, cron?: string): string {
  const named = cron === undefined ? "" : `, ${cron},`;
  return (
    `${host}'s hosts[].dispatch.cron${named} has no interval: schema version 2's foreman ticks ` +
    "every foreman.dispatch.interval, which the migration takes only from a cron of the form " +
    `*/N * * * * (N from 1 to 59) or * * * * *: set ${host}'s cron to that form, with the ` +
    "release factory.json pins, then upgrade"
  );
}

/**
 * The foreman's dispatch settings as schema version 2 has them, by own entries: its `interval`,
 * from its `cron`, in the cron's place, none without a cron, and its `timezone` and `cwd`
 * dropped. Undefined when the cron has no interval.
 */
function migratedDispatch(dispatch: DispatchSettingsV1): DispatchSettings | undefined {
  const interval = dispatch.cron === undefined ? undefined : intervalFromCron(dispatch.cron);
  if (dispatch.cron !== undefined && interval === undefined) return undefined;
  return Object.fromEntries(
    Object.entries(dispatch).flatMap(([field, value]): [string, unknown][] => {
      if (field === "cron") return [["interval", interval]];
      return (DROPPED_DISPATCH_FIELDS as readonly string[]).includes(field) ? [] : [[field, value]];
    }),
  );
}

/** What the review shows of the foreman's migrated dispatch settings. */
function migratedDispatchShown(foreman: Foreman, declared: DispatchSettingsV1): MigratedDispatch {
  const interval = foreman.dispatch?.interval;
  return {
    ...(interval === undefined ? {} : { interval }),
    dropped: DROPPED_DISPATCH_FIELDS.filter((field) => declared[field] !== undefined),
  };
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

/**
 * The foreman schema version 2 places on `host`, with its dispatch settings migrated; none when no
 * host declares dispatch; or the refusal of its cron, which has no interval.
 */
function migratedForeman(
  host: HostV1 | undefined,
): { readonly foreman?: Foreman } | Extract<MigrationToV2, { kind: "unmappable_cron" }> {
  if (host?.dispatch === undefined) return {};
  const dispatch = migratedDispatch(host.dispatch);
  if (dispatch !== undefined) return { foreman: { host: host.key, dispatch } };
  const cron = host.dispatch.cron ?? "";
  return {
    kind: "unmappable_cron",
    host: host.key,
    ...(PRINTABLE_CRON.test(cron) ? { cron } : {}),
  };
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
 *
 * The foreman's dispatch gains `interval` from its `cron` (`intervalFromCron`), and a cron with
 * none refuses the migration, naming the host (`unmappableCron`); a dropped host's cron is never
 * read.
 */
export function migrateToV2(v1: FactoryInstanceV1): MigrationToV2 {
  const hosts = v1.hosts ?? [];
  const picked = foremanHost(hosts);
  if ("ambiguous" in picked) return { kind: "ambiguous_dispatch", hosts: picked.ambiguous };
  const placed = migratedForeman(picked.host);
  if ("kind" in placed) return placed;
  const { foreman } = placed;
  const declared = picked.host?.dispatch;
  const migrated = hosts.map(migratedHost);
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
      ...(foreman === undefined || declared === undefined
        ? {}
        : { foreman: foreman.host, dispatch: migratedDispatchShown(foreman, declared) }),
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
