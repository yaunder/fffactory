import {
  arrayOf,
  boolean,
  duplicateKeys,
  fieldPath,
  type Issue,
  integer,
  isRecord,
  itemPath,
  literal,
  nonEmptyArrayOf,
  nonEmptyText,
  object,
  pattern,
  ROOT,
  type Rule,
  text,
} from "./validation";
import { ENROLLMENTS, type EnrollmentId } from "./readiness";
import { archiveBucketName, carriesFactoryId } from "./resource-naming";

export type { Issue } from "./validation";
export { ROOT as DOCUMENT_ROOT } from "./validation";

export const SCHEMA_VERSION = 2;

/**
 * The earlier schema version `fffactory upgrade` migrates from: every other command refuses a
 * document of it with this advice alone (`docs/specs/instance-configuration.md` §Schema version 1).
 */
export const MIGRATED_SCHEMA_VERSION = 1;
const MIGRATION_ADVICE =
  `factory.json has schema version ${MIGRATED_SCHEMA_VERSION}; this release reads schema ` +
  `version ${SCHEMA_VERSION}: \`fffactory upgrade\` migrates it`;

declare const brand: unique symbol;
type Brand<T, B extends string> = T & { readonly [brand]: B };

/** Permanent factory identifier that namespaces AWS resources and Tailscale hostnames. */
export type FactoryId = Brand<string, "FactoryId">;
/** Factory release version, `MAJOR.MINOR.PATCH` with an optional `-prerelease`. */
export type Release = Brand<string, "Release">;
/** Stable host identifier; renaming one means declaring a new host. */
export type HostKey = Brand<string, "HostKey">;
/** Secrets Manager ARN standing in for a secret value that never enters configuration. */
export type SecretReference = Brand<string, "SecretReference">;

export type Parsed<T> = { ok: true; value: T } | { ok: false; message: string };

const FACTORY_ID = /^(?=.{3,20}$)[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
const FACTORY_ID_MESSAGE =
  "must be 3-20 lowercase letters, digits and single hyphens, starting with a letter";
const HOST_KEY = /^(?=.{1,32}$)[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
const HOST_KEY_MESSAGE =
  "must be 1-32 lowercase letters, digits and single hyphens, starting with a letter";
const SECRET_ARN = /^arn:aws[a-z-]*:secretsmanager:[a-z0-9-]+:\d{12}:secret:[A-Za-z0-9/_+=.@-]+$/;
const SECRET_MESSAGE =
  "must be a Secrets Manager secret ARN; secret values never belong in factory.json";
const RELEASE = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;
const RELEASE_MESSAGE = "must be a release version like 1.2.3";
const ACCOUNT_ID = /^\d{12}$/;
const REGION = /^[a-z]{2}(-[a-z]+)+-\d+$/;
const BUCKET = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
/** The formats factory.json's validation gives an AWS Region and an S3 bucket name. */
export { BUCKET as S3_BUCKET_NAME, REGION as AWS_REGION };
/** S3's longest bucket name. */
const S3_BUCKET_NAME_MAX = 63;
/** Regions without S3's account-regional namespace, which names the log archive. */
const NO_ACCOUNT_REGIONAL_NAMESPACE: readonly string[] = ["me-south-1", "me-central-1"];
const REPOSITORY_KEY = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
/** Whether `value` is a repository key, the alias a manifest places it by. */
export const isRepositoryKey = (value: string) => REPOSITORY_KEY.test(value);
const isHostKey = (value: string) => HOST_KEY.test(value);

function parseWith<T>(expression: RegExp, message: string) {
  return (value: string): Parsed<T> =>
    expression.test(value) ? { ok: true, value: value as T } : { ok: false, message };
}

export const parseFactoryId = parseWith<FactoryId>(FACTORY_ID, FACTORY_ID_MESSAGE);
export const parseHostKey = parseWith<HostKey>(HOST_KEY, HOST_KEY_MESSAGE);
export const parseRelease = parseWith<Release>(RELEASE, RELEASE_MESSAGE);
export const parseSecretReference = parseWith<SecretReference>(SECRET_ARN, SECRET_MESSAGE);

export interface DispatchSettings {
  readonly enabled?: boolean;
  /** The foreman's tick cadence, a systemd time span (`isDispatchInterval`). */
  readonly interval?: string;
  readonly provider?: string;
  readonly model?: string;
  readonly mode?: string;
}

/**
 * A host's dispatch slots per lane (`docs/specs/instance-configuration.md` §Document): how many
 * epics and standalone issues may run on it at once, each 0-16. 0 keeps it off that kind of work.
 */
export interface Lanes {
  readonly epic: number;
  readonly issue: number;
}

export interface Host {
  readonly key: HostKey;
  readonly instance_type?: string;
  readonly root_volume_gib?: number;
  /** Required for completeness on every host: there is no runtime default. */
  readonly lanes?: Lanes;
  readonly paseo_password_secret?: SecretReference;
  readonly repositories?: readonly string[];
  /** Accounts kept on a human's login on this host: their references are not delivered to it. */
  readonly interactive_logins?: readonly EnrollmentId[];
}

/**
 * Who may sign in to a public foreman (`docs/decisions/0004-public-foreman.md`): one Google
 * Workspace, by its hosted domain, through the client's own OAuth client. `kind` names the
 * provider; another is added by a release, with no new schema version.
 */
export interface ForemanIdentity {
  readonly kind: "google_workspace";
  readonly hosted_domain: string;
  readonly client_id: string;
  /** Required for completeness; `fffactory secret set foreman-google-client` sets it. */
  readonly client_secret_secret?: SecretReference;
}

/**
 * A foreman reachable from the internet behind the factory's own load balancer
 * (`docs/specs/instance-configuration.md` §Public foreman): the name it is reached by, the ACM
 * certificate that name is served with, the sources admitted, every one when absent, and who may
 * sign in. It needs the second public subnet, `network.secondary_*`.
 */
export interface PublicForeman {
  readonly domain_name: string;
  readonly certificate_arn: string;
  readonly allowed_cidrs?: readonly string[];
  readonly identity: ForemanIdentity;
}

/**
 * The factory's one foreman (`docs/specs/foreman.md` §Placement): the declared host it is placed
 * on, whether it is public, who acts through it, and the dispatch settings it runs there.
 */
export interface Foreman {
  readonly host: HostKey;
  /** Absent, the foreman is reached on the tailnet alone. */
  readonly public?: PublicForeman;
  /**
   * The tailnet logins of the callers the foreman serves as operators (`roleOf`,
   * [decision 0005](../../docs/decisions/0005-foreman-roles.md)), distinct without case. Absent,
   * it names none, and nobody acts through the foreman.
   */
  readonly operators?: readonly string[];
  readonly dispatch?: DispatchSettings;
}

export interface Repository {
  readonly key: string;
  readonly remote: string;
  readonly path: string;
  readonly branch: string;
}

/** The `.fffactory/factory.json` document. Every field but the schema version may be absent. */
export interface FactoryInstance {
  readonly $schema?: string;
  readonly schema_version: typeof SCHEMA_VERSION;
  readonly release?: string;
  readonly factory_id?: FactoryId;
  readonly name?: string;
  readonly aws?: { readonly account_id?: string; readonly region?: string };
  readonly state_backend?: { readonly bucket?: string };
  // TODO(re-evaluate when the reader ships): make the archive default-on, absent meaning
  // enabled and shown in the reviewed plan; `init` never fills it, as it never makes an
  // operator's choice.
  /** The worker log archive; absent or disabled, there is none. Its name is `archiveBucketName`. */
  readonly log_archive?: { readonly enabled: boolean };
  readonly network?: {
    readonly vpc_cidr?: string;
    readonly public_subnet_cidr?: string;
    readonly availability_zone?: string;
    /** The second public subnet's, set together, which a public foreman's load balancer needs. */
    readonly secondary_availability_zone?: string;
    readonly secondary_public_subnet_cidr?: string;
  };
  readonly tailscale?: {
    readonly tag?: string;
    /** Workers' join-only enrollment key, read at first boot. */
    readonly auth_key_secret?: SecretReference;
    /** The operator-only OAuth client (`devices:core`) that deletes devices; never a worker's. */
    readonly admin_client_secret?: SecretReference;
  };
  /** Factory-wide API credentials, delivered to every host that does not keep a human login. */
  readonly credentials?: {
    readonly github_token_secret?: SecretReference;
    readonly anthropic_api_key_secret?: SecretReference;
    readonly openai_api_key_secret?: SecretReference;
  };
  readonly repositories?: readonly Repository[];
  readonly hosts?: readonly Host[];
  /** Absent, no foreman is placed and dispatch is requested on no host. */
  readonly foreman?: Foreman;
}

/** The secret reference fields under factory.json's `tailscale`; the schema lists the same. */
export const TAILSCALE_SECRET_FIELDS = [
  "auth_key_secret",
  "admin_client_secret",
] as const satisfies readonly (keyof NonNullable<FactoryInstance["tailscale"]>)[];
export type TailscaleSecretField = (typeof TAILSCALE_SECRET_FIELDS)[number];

/** Each account's credential reference field under factory.json's `credentials`. */
export const CREDENTIAL_SECRET_FIELDS = {
  github: "github_token_secret",
  anthropic: "anthropic_api_key_secret",
  openai: "openai_api_key_secret",
} as const satisfies Record<EnrollmentId, keyof NonNullable<FactoryInstance["credentials"]>>;
export type CredentialSecretField =
  (typeof CREDENTIAL_SECRET_FIELDS)[keyof typeof CREDENTIAL_SECRET_FIELDS];

const ACCOUNT_IDS: readonly string[] = ENROLLMENTS.map(({ id }) => id);
const isAccountId = (value: string) => ACCOUNT_IDS.includes(value);

const OCTET = String.raw`(25[0-5]|2[0-4]\d|1\d\d|0?\d?\d)`;
/** Same rule as the schema's CIDR pattern: octets 0-255, prefix 0-32 without a leading zero. */
const IPV4_CIDR = new RegExp(String.raw`^(${OCTET}\.){3}${OCTET}/(3[0-2]|[12]?\d)$`);
const IPV4_CIDR_MESSAGE = "must be an IPv4 CIDR block";
const AVAILABILITY_ZONE = /^[a-z]{2}(-[a-z]+)+-\d+[a-z]$/;
/**
 * A lowercase DNS name of two or more labels, at most 253 characters, each label 1-63 letters,
 * digits and inner hyphens, the last starting with a letter, so never an IPv4 address.
 */
const DOMAIN_NAME =
  /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/;

/** Whether `value` is a DNS name by factory.json's rule for `foreman.public.domain_name`. */
export const isDomainName = (value: string): boolean => DOMAIN_NAME.test(value);
const ACM_CERTIFICATE_ARN =
  /^arn:aws[a-z-]*:acm:[a-z0-9-]+:\d{12}:certificate\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const GOOGLE_CLIENT_ID = /^[A-Za-z0-9-]+\.apps\.googleusercontent\.com$/;

/** A well-formed IPv4 CIDR block's first and last addresses, as numbers. */
function cidrRange(block: string): { readonly first: number; readonly last: number } {
  const [address = "", prefix = ""] = block.split("/");
  const value = address.split(".").reduce((sum, octet) => sum * 256 + Number(octet), 0);
  const size = 2 ** (32 - Number(prefix));
  const first = value - (value % size);
  return { first, last: first + size - 1 };
}

type AddressRange = ReturnType<typeof cidrRange>;
const within = (inner: AddressRange, outer: AddressRange) =>
  inner.first >= outer.first && inner.last <= outer.last;
const overlaps = (a: AddressRange, b: AddressRange) => a.first <= b.last && b.first <= a.last;

/** A checkout path relative to the repository root: no empty, `.` or `..` segment, nothing to escape it. */
export function isCheckoutPath(value: string): boolean {
  const segments = value.split("/");
  return segments.every(
    (segment) => /^[A-Za-z0-9._-]+$/.test(segment) && segment !== "." && segment !== "..",
  );
}

const secretReference = pattern(SECRET_ARN, SECRET_MESSAGE);
const repositoryKey = pattern(
  REPOSITORY_KEY,
  "must be letters, digits, dots, underscores and hyphens, starting with a letter or digit",
);

/** A lane's slots: 0 keeps the worker off that kind of work, and 16 only catches typos. */
const LANE_SLOTS = integer(0, 16);
const lanesRule = object({ epic: LANE_SLOTS, issue: LANE_SLOTS }, ["epic", "issue"]);

/**
 * `value` read as a host's lanes by factory.json's own rule, epic then issue; undefined unless it
 * is exactly that, for the documents that carry them on (the dispatch projection, a saved plan).
 */
export function readLanes(value: unknown): Lanes | undefined {
  const issues: Issue[] = [];
  lanesRule(value, ROOT, issues);
  if (issues.length > 0) return undefined;
  const { epic, issue } = value as Lanes;
  return { epic, issue };
}

/** A host's placement: the keys of the repositories it places. */
const placementRule = arrayOf(repositoryKey);

/** The host fields every schema version has. */
const HOST_FIELDS: Readonly<Record<string, Rule>> = {
  key: pattern(HOST_KEY, HOST_KEY_MESSAGE),
  instance_type: pattern(/^[a-z0-9-]+\.[a-z0-9]+$/, "must be an EC2 instance type"),
  root_volume_gib: integer(8, 16384),
  paseo_password_secret: secretReference,
  repositories: placementRule,
  interactive_logins: arrayOf(text(isAccountId, `must be one of ${ACCOUNT_IDS.join(", ")}`)),
};

/** Seconds per unit of a dispatch interval: systemd's canonical spellings, and only these. */
const INTERVAL_UNIT_SECONDS: Readonly<Record<string, number>> = { s: 1, min: 60, h: 3600 };

/** One or more `<integer><unit>` components, one space apart, no leading zero. */
const INTERVAL_SPAN = /^[1-9][0-9]*(s|min|h)( [1-9][0-9]*(s|min|h))*$/;

/** The bounds of a dispatch interval, in seconds: 1min to 24h. */
const INTERVAL_BOUNDS = { min: 60, max: 24 * 3600 } as const;

/**
 * Whether `value` is a dispatch interval (`docs/specs/instance-configuration.md` §Document): a
 * systemd time span, written verbatim into the foreman's tick timer, of one or more
 * space-separated `<integer><unit>` components with units `s`, `min` and `h`, totalling 1min to
 * 24h, such as `15min`, `1h` or `1h 30min`. systemd's other spellings are refused.
 */
function isDispatchInterval(value: string): boolean {
  if (!INTERVAL_SPAN.test(value)) return false;
  let seconds = 0;
  for (const [, count, unit] of value.matchAll(/(\d+)(s|min|h)/g))
    seconds += Number(count) * (INTERVAL_UNIT_SECONDS[unit ?? ""] ?? Number.NaN);
  return seconds >= INTERVAL_BOUNDS.min && seconds <= INTERVAL_BOUNDS.max;
}

const INTERVAL_MESSAGE =
  "must be a systemd time span of space-separated <integer><unit> components, units s, min and h, from 1min to 24h, such as 15min or 1h 30min";

/** The dispatch settings' fields and their rules, in factory.json's order. */
const DISPATCH_FIELD_RULES: Readonly<Record<keyof DispatchSettings, Rule>> = {
  enabled: boolean,
  interval: text(isDispatchInterval, INTERVAL_MESSAGE),
  provider: nonEmptyText,
  model: nonEmptyText,
  mode: nonEmptyText,
};

/** The dispatch settings' fields, in factory.json's order: the rule's own. */
const DISPATCH_FIELDS = Object.keys(DISPATCH_FIELD_RULES);

/** The dispatch settings' rule: `foreman.dispatch`'s. */
const dispatchRule = object(DISPATCH_FIELD_RULES);

/**
 * Schema version 1's `hosts[].dispatch` rule, in its order: no `interval`, which the migration
 * derives from `cron`, and the Paseo schedule's `cron`, `timezone` and `cwd`, which version 2
 * does not have.
 */
export const schemaVersion1DispatchRule = object({
  enabled: DISPATCH_FIELD_RULES.enabled,
  cron: nonEmptyText,
  timezone: nonEmptyText,
  provider: DISPATCH_FIELD_RULES.provider,
  model: DISPATCH_FIELD_RULES.model,
  mode: DISPATCH_FIELD_RULES.mode,
  cwd: text(
    (value) =>
      value.startsWith("/") &&
      !value.includes("\0") &&
      !value.includes("\r") &&
      !value.includes("\n"),
    "must be an absolute path",
  ),
});

/** `settings` with only the fields factory.json's rule declares, in their order: the canonical form. */
export function canonicalDispatchSettings(settings: DispatchSettings): DispatchSettings {
  const fields = settings as Readonly<Record<string, unknown>>;
  return Object.fromEntries(
    DISPATCH_FIELDS.filter((field) => Object.hasOwn(fields, field)).map((field) => [
      field,
      fields[field],
    ]),
  ) as DispatchSettings;
}

/**
 * `value` read as the foreman's dispatch settings by factory.json's own rule (`dispatchRule`),
 * canonical (`canonicalDispatchSettings`); undefined unless it passes, for the documents that
 * carry them on (the foreman's configuration). Nothing is defaulted.
 */
export function readDispatchSettings(value: unknown): DispatchSettings | undefined {
  const issues: Issue[] = [];
  dispatchRule(value, ROOT, issues);
  if (issues.length > 0) return undefined;
  return canonicalDispatchSettings(value as DispatchSettings);
}

/**
 * A public foreman's identity: `google_workspace` alone today, an adapter compiled into the
 * release; its client secret is a reference, set by `secret set`, so not required here.
 */
const identityRule = object(
  {
    kind: text((value) => value === "google_workspace", "must be google_workspace"),
    hosted_domain: pattern(DOMAIN_NAME, "must be a domain name like example.com"),
    client_id: pattern(
      GOOGLE_CLIENT_ID,
      "must be a Google OAuth client ID ending in .apps.googleusercontent.com",
    ),
    client_secret_secret: secretReference,
  },
  ["kind", "hosted_domain", "client_id"],
);

const domainNameRule = pattern(DOMAIN_NAME, "must be a domain name like foreman.example.com");
/** A well-formed IPv4 CIDR block's network address, in dotted decimal without leading zeros. */
function networkAddress(block: string): string {
  const { first } = cidrRange(block);
  return [24, 16, 8, 0].map((shift) => Math.floor(first / 2 ** shift) % 256).join(".");
}

/**
 * An admitted source: an IPv4 CIDR block, prefix /1 or longer, since AWS WAF's IP sets refuse /0,
 * written as its network address, host bits zero and no leading zeros, since the hosts' ingress
 * rule refuses any other at plan; absent `allowed_cidrs` admits every source.
 */
const admittedSourceRule: Rule = (value, path, issues) => {
  const before = issues.length;
  pattern(IPV4_CIDR, IPV4_CIDR_MESSAGE)(value, path, issues);
  if (issues.length > before) return;
  const block = value as string;
  if (block.endsWith("/0"))
    issues.push({
      path,
      message: "must have a prefix of at least /1: leave allowed_cidrs out to admit every source",
    });
  else if (block.split("/")[0] !== networkAddress(block))
    issues.push({
      path,
      message: "must be written as its network address: host bits zero, no leading zeros",
    });
};
const allowedCidrsRule = nonEmptyArrayOf(
  admittedSourceRule,
  "must list at least one IPv4 CIDR block",
);

/** `foreman.public`'s rule. Absent `allowed_cidrs` admits every source; an empty one would admit none. */
const publicForemanRule = object(
  {
    domain_name: domainNameRule,
    certificate_arn: pattern(ACM_CERTIFICATE_ARN, "must be an ACM certificate ARN"),
    allowed_cidrs: allowedCidrsRule,
    identity: identityRule,
  },
  ["domain_name", "certificate_arn", "identity"],
);

/** What its host is told of it (`PublicSettings`), by the same rules: a certificate is no field. */
const publicSettingsRule = object(
  { domain_name: domainNameRule, allowed_cidrs: allowedCidrsRule, identity: identityRule },
  ["domain_name", "identity"],
);

/**
 * What a public foreman's host is told of it (`docs/specs/foreman.md` §What the foreman is told):
 * all factory.json declares but `certificate_arn`, which the load balancer alone serves.
 */
export type PublicSettings = Omit<PublicForeman, "certificate_arn">;

/**
 * A public foreman's settings in factory.json's field order, the certificate and anything else
 * left out, and nothing absent defaulted: what the host projection and the foreman's configuration
 * carry, so their text is canonical.
 */
export function canonicalPublicSettings({
  domain_name,
  allowed_cidrs,
  identity: { kind, hosted_domain, client_id, client_secret_secret },
}: PublicSettings): PublicSettings {
  return {
    domain_name,
    ...(allowed_cidrs === undefined ? {} : { allowed_cidrs: [...allowed_cidrs] }),
    identity: {
      kind,
      hosted_domain,
      client_id,
      ...(client_secret_secret === undefined ? {} : { client_secret_secret }),
    },
  };
}

/**
 * `value` read as a public foreman's settings by factory.json's own rules, canonical
 * (`canonicalPublicSettings`); undefined unless it passes, a certificate among them included, for
 * the documents that carry them on (the host projection, the foreman's configuration).
 */
export function readPublicSettings(value: unknown): PublicSettings | undefined {
  const issues: Issue[] = [];
  publicSettingsRule(value, ROOT, issues);
  if (issues.length > 0) return undefined;
  return canonicalPublicSettings(value as PublicSettings);
}

/**
 * A login or email: one token without blanks, at most 320 characters: an operator's tailnet login,
 * and the action log's caller's.
 */
const LOGIN = /^\S{1,320}$/u;

/** Whether `value` is a login by factory.json's rule for `foreman.operators`, the action log's. */
export const isLogin = (value: string): boolean => LOGIN.test(value);

const loginsRule = nonEmptyArrayOf(
  text(isLogin, "must be a tailnet login: one token without blanks, at most 320 characters"),
  "must list at least one tailnet login",
);

/**
 * `foreman.operators`' rule: at least one login, none named twice, compared without case. A
 * duplicate names the entry it repeats by its index: a login is never quoted.
 */
const operatorsRule: Rule = (value, path, issues) => {
  const before = issues.length;
  loginsRule(value, path, issues);
  if (issues.length > before) return;
  const first = new Map<string, number>();
  (value as string[]).forEach((login, index) => {
    const folded = login.toLowerCase();
    const earlier = first.get(folded);
    if (earlier === undefined) first.set(folded, index);
    else
      issues.push({
        path: itemPath(path, index),
        message: `duplicates ${itemPath(path, earlier)}: logins compare without case`,
      });
  });
};

/**
 * `value` read as the foreman's operators by factory.json's own rule, in order; undefined unless
 * it passes, for the documents that carry them on (the host projection, the foreman's
 * configuration).
 */
export function readOperators(value: unknown): string[] | undefined {
  const issues: Issue[] = [];
  operatorsRule(value, ROOT, issues);
  if (issues.length > 0) return undefined;
  return [...(value as string[])];
}

const foremanRule = object(
  {
    host: pattern(HOST_KEY, HOST_KEY_MESSAGE),
    public: publicForemanRule,
    operators: operatorsRule,
    dispatch: dispatchRule,
  },
  ["host"],
);

/** The second public subnet's fields, set together, in factory.json's order. */
const SECONDARY_SUBNET_FIELDS = [
  "secondary_availability_zone",
  "secondary_public_subnet_cidr",
] as const;

/** `network`'s fields every schema version has. */
const NETWORK_FIELDS: Readonly<Record<string, Rule>> = {
  vpc_cidr: pattern(IPV4_CIDR, IPV4_CIDR_MESSAGE),
  public_subnet_cidr: pattern(IPV4_CIDR, IPV4_CIDR_MESSAGE),
  availability_zone: pattern(AVAILABILITY_ZONE, "must be an availability zone like us-east-1a"),
};

/** The second public subnet's rules: version 2's alone, with the foreman it serves. */
const SECONDARY_NETWORK_FIELDS: Readonly<Record<string, Rule>> = {
  secondary_availability_zone: pattern(
    AVAILABILITY_ZONE,
    "must be an availability zone like us-east-1b",
  ),
  secondary_public_subnet_cidr: pattern(IPV4_CIDR, IPV4_CIDR_MESSAGE),
};

const repositoryRule = object(
  {
    key: repositoryKey,
    remote: pattern(
      /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/,
      "must be an https://github.com/OWNER/NAME remote",
    ),
    path: text(isCheckoutPath, "must be a relative path without empty, '.' or '..' segments"),
    branch: nonEmptyText,
  },
  ["key", "remote", "path", "branch"],
);

/**
 * `value` read as one of factory.json's `repositories[]` by its own rule, its fields in
 * factory.json's order; undefined unless it passes, for the documents that carry them on (the
 * foreman's configuration).
 */
export function readRepository(value: unknown): Repository | undefined {
  const issues: Issue[] = [];
  repositoryRule(value, ROOT, issues);
  if (issues.length > 0) return undefined;
  const { key, remote, path, branch } = value as Repository;
  return { key, remote, path, branch };
}

/**
 * `value` read as a host's placement, `hosts[].repositories`, by factory.json's own rule: its
 * repository keys, in order; undefined unless it passes.
 */
export function readPlacement(value: unknown): string[] | undefined {
  const issues: Issue[] = [];
  placementRule(value, ROOT, issues);
  if (issues.length > 0) return undefined;
  return [...(value as string[])];
}

/**
 * What tells one factory.json schema version's rule from another's: version 2's
 * (`SCHEMA_VERSION_2`), and version 1's, which `fffactory upgrade` alone reads, to migrate it
 * (`instance-migration.ts`). Every other rule is the same in both.
 */
export interface SchemaRule {
  readonly version: number;
  /**
   * The fields a host holds beyond those both versions share: version 1's `dispatch`, 2's `lanes`.
   */
  readonly hostFields: Readonly<Record<string, Rule>>;
  /**
   * Whether `foreman` is a field, and with it the second public subnet a public foreman needs,
   * `network.secondary_*`: version 2's alone.
   */
  readonly foreman: boolean;
  /** Whether a host places each repository at most once: version 2's alone. */
  readonly placesOnce: boolean;
}

const SCHEMA_VERSION_2: SchemaRule = {
  version: SCHEMA_VERSION,
  hostFields: { lanes: lanesRule },
  foreman: true,
  placesOnce: true,
};

function documentRuleOf(schema: SchemaRule): Rule {
  const host = object({ ...HOST_FIELDS, ...schema.hostFields }, ["key"]);
  return object(
    {
      $schema: nonEmptyText,
      schema_version: literal(schema.version),
      release: pattern(RELEASE, RELEASE_MESSAGE),
      factory_id: pattern(FACTORY_ID, FACTORY_ID_MESSAGE),
      name: nonEmptyText,
      aws: object({
        account_id: pattern(ACCOUNT_ID, "must be a 12-digit AWS account ID"),
        region: pattern(REGION, "must be an AWS Region like us-east-1"),
      }),
      state_backend: object({
        bucket: pattern(BUCKET, "must be an S3 bucket name"),
      }),
      log_archive: object({ enabled: boolean }, ["enabled"]),
      network: object({
        ...NETWORK_FIELDS,
        ...(schema.foreman ? SECONDARY_NETWORK_FIELDS : {}),
      }),
      tailscale: object({
        tag: pattern(/^tag:[A-Za-z][A-Za-z0-9-]*$/, "must be a Tailscale tag like tag:factory"),
        auth_key_secret: secretReference,
        admin_client_secret: secretReference,
      }),
      credentials: object(
        Object.fromEntries(
          Object.values(CREDENTIAL_SECRET_FIELDS).map((field) => [field, secretReference]),
        ),
      ),
      repositories: arrayOf(repositoryRule),
      hosts: arrayOf(host),
      ...(schema.foreman ? { foreman: foremanRule } : {}),
    },
    ["schema_version"],
  );
}

interface KeyedEntry {
  readonly key: string;
  readonly path: string;
  readonly itemPath: string;
  readonly value: Record<string, unknown>;
}

/** Array entries whose field is a well-formed string, so messages may safely quote it. */
function wellFormedEntries(
  list: unknown,
  listPath: string,
  field: string,
  accept: (value: string) => boolean,
): KeyedEntry[] {
  if (!Array.isArray(list)) return [];
  return list.flatMap((value, index) => {
    const key = isRecord(value) ? value[field] : undefined;
    if (typeof key !== "string" || !accept(key)) return [];
    const entryPath = itemPath(listPath, index);
    return [{ key, value, itemPath: entryPath, path: fieldPath(entryPath, field) }];
  });
}

function checkRepositories(document: Record<string, unknown>, issues: Issue[]): Set<string> {
  const repositories = document.repositories;
  const byKey = wellFormedEntries(repositories, "repositories", "key", isRepositoryKey);
  duplicateKeys(byKey, (key) => `duplicates repository key "${key}"`, issues);
  const byPath = wellFormedEntries(repositories, "repositories", "path", isCheckoutPath);
  duplicateKeys(byPath, (path) => `duplicates checkout path "${path}"`, issues);
  return new Set(byKey.map((entry) => entry.key));
}

/**
 * A host places declared repositories, each at most once: since schema version 2, as one placed
 * twice would be counted twice in the plan's Repositories and Dispatch rows and registered twice.
 */
function checkPlacement(
  host: KeyedEntry,
  declared: Set<string>,
  schema: SchemaRule,
  issues: Issue[],
): void {
  const placed = host.value.repositories;
  if (!Array.isArray(placed)) return;
  const listPath = fieldPath(host.itemPath, "repositories");
  const keys = placed.flatMap((repository, index) =>
    typeof repository === "string" && isRepositoryKey(repository)
      ? [{ key: repository, path: itemPath(listPath, index) }]
      : [],
  );
  for (const { key, path } of keys)
    if (!declared.has(key))
      issues.push({ path, message: `references undeclared repository "${key}"` });
  if (schema.placesOnce) duplicateKeys(keys, (key) => `places repository "${key}" twice`, issues);
}

/** A host lists each account it keeps on interactive login at most once. */
function checkInteractiveLogins(host: Record<string, unknown>, hostPath: string, issues: Issue[]) {
  const logins = host.interactive_logins;
  if (!Array.isArray(logins)) return;
  const listPath = fieldPath(hostPath, "interactive_logins");
  const accounts = logins.flatMap((account, index) =>
    typeof account === "string" && isAccountId(account)
      ? [{ key: account, path: itemPath(listPath, index) }]
      : [],
  );
  duplicateKeys(accounts, (account) => `duplicates account "${account}"`, issues);
}

function checkHosts(
  document: Record<string, unknown>,
  declared: Set<string>,
  schema: SchemaRule,
  issues: Issue[],
) {
  const hosts = wellFormedEntries(document.hosts, "hosts", "key", isHostKey);
  duplicateKeys(hosts, (key) => `duplicates host key "${key}"`, issues);
  for (const host of hosts) checkPlacement(host, declared, schema, issues);
  if (Array.isArray(document.hosts))
    document.hosts.forEach((host, index) => {
      if (isRecord(host)) checkInteractiveLogins(host, itemPath("hosts", index), issues);
    });
  if (schema.foreman) checkForemanHost(document, new Set(hosts.map((host) => host.key)), issues);
}

/** The foreman is placed on a declared host; its key is quoted once it passed its format check. */
function checkForemanHost(
  document: Record<string, unknown>,
  declared: Set<string>,
  issues: Issue[],
): void {
  const host = nested(document, "foreman", "host");
  if (typeof host !== "string" || !isHostKey(host) || declared.has(host)) return;
  issues.push({ path: "foreman.host", message: `references undeclared host "${host}"` });
}

/** The state bucket's name carries the factory ID, as every factory resource name does. */
function checkStateBucket(document: Record<string, unknown>, issues: Issue[]): void {
  const factoryId = document.factory_id;
  const backend = document.state_backend;
  const bucket = isRecord(backend) ? backend.bucket : undefined;
  if (typeof factoryId !== "string" || !FACTORY_ID.test(factoryId)) return;
  if (typeof bucket !== "string" || !BUCKET.test(bucket)) return;
  if (!carriesFactoryId(bucket, factoryId as FactoryId))
    issues.push({
      path: "state_backend.bucket",
      message: "must start with the factory ID and a hyphen, so its name carries the factory ID",
    });
}

/**
 * The log archive's bucket is named in S3's account-regional namespace, which some Regions
 * lack. The message names the Region, a fixed one that has passed its format check.
 */
function checkLogArchiveRegion(document: Record<string, unknown>, issues: Issue[]): void {
  if (nested(document, "log_archive", "enabled") !== true) return;
  const region = nested(document, "aws", "region");
  if (typeof region !== "string" || !NO_ACCOUNT_REGIONAL_NAMESPACE.includes(region)) return;
  issues.push({
    path: "log_archive.enabled",
    message: `must not be true in ${region}: S3's account-regional namespace, which names the log archive, is not available there`,
  });
}

/**
 * The log archive's bucket name (`archiveBucketName`) as if enabled, whether or not it is:
 * undefined until the factory ID, account and Region it derives from are well formed.
 */
function derivedArchiveName(document: Record<string, unknown>): string | undefined {
  const factoryId = document.factory_id;
  const account = nested(document, "aws", "account_id");
  const region = nested(document, "aws", "region");
  if (typeof factoryId !== "string" || !FACTORY_ID.test(factoryId)) return undefined;
  if (typeof account !== "string" || !ACCOUNT_ID.test(account)) return undefined;
  if (typeof region !== "string" || !REGION.test(region)) return undefined;
  return archiveBucketName({
    schema_version: SCHEMA_VERSION,
    factory_id: factoryId as FactoryId,
    aws: { account_id: account, region },
    log_archive: { enabled: true },
  });
}

/**
 * The state bucket never takes the log archive's derived name, enabled or not: a retained
 * archive would pass as a ready state bucket, and teardown, which deletes the state bucket,
 * would then delete the archive it promises to keep. Reserved while the archive is disabled
 * too, so evidence kept from when it was enabled stays protected. The message names the rule,
 * never a configured value.
 */
function checkStateBucketNotArchive(document: Record<string, unknown>, issues: Issue[]): void {
  const bucket = nested(document, "state_backend", "bucket");
  if (typeof bucket !== "string" || bucket !== derivedArchiveName(document)) return;
  issues.push({
    path: "state_backend.bucket",
    message:
      "must not be <factory_id>-logs-<aws.account_id>-<aws.region>-an, the log archive's bucket name, reserved for it even while it is not enabled: teardown deletes the state bucket and keeps the archive",
  });
}

/**
 * The log archive's derived bucket name must fit S3's 63 characters, which a long Region name
 * could exceed. Judged once the factory ID, account and Region it derives from are well formed;
 * the message names only the rule and the length, never a configured value.
 */
function checkLogArchiveName(document: Record<string, unknown>, issues: Issue[]): void {
  if (nested(document, "log_archive", "enabled") !== true) return;
  const name = derivedArchiveName(document);
  if (name === undefined || name.length <= S3_BUCKET_NAME_MAX) return;
  issues.push({
    path: "log_archive.enabled",
    message: `must not be true while the log archive's bucket name, <factory_id>-logs-<aws.account_id>-<aws.region>-an, would be ${name.length} characters, beyond S3's ${S3_BUCKET_NAME_MAX}`,
  });
}

/** A field of the document's nested objects, by the fields leading to it, or undefined. */
function nested(document: Record<string, unknown>, ...path: readonly string[]): unknown {
  let value: unknown = document;
  for (const field of path) value = isRecord(value) ? value[field] : undefined;
  return value;
}

const TWO_ZONES = "needs subnets in two availability zones";

/** Whether `value` is a string `expression` accepts. */
const wellFormed = (value: unknown, expression: RegExp): value is string =>
  typeof value === "string" && expression.test(value);

const networkPath = (field: string) => fieldPath("network", field);

/**
 * The second public subnet (`docs/specs/instance-configuration.md` §Public foreman): its fields
 * set together, both required by a public foreman, whose load balancer needs subnets in two
 * zones; its zone not the first subnet's, and its block inside the VPC's and clear of the first
 * subnet's, each compared once both sides are well formed. Messages name fields, never values.
 */
function checkSecondarySubnet(document: Record<string, unknown>, issues: Issue[]): void {
  const network = isRecord(document.network) ? document.network : {};
  const declared = SECONDARY_SUBNET_FIELDS.filter((field) => network[field] !== undefined);
  if (declared.length === 0 && isRecord(nested(document, "foreman", "public")))
    for (const field of SECONDARY_SUBNET_FIELDS)
      issues.push({
        path: networkPath(field),
        message: `is required for a public foreman, foreman.public: its load balancer ${TWO_ZONES}`,
      });
  const [present] = declared;
  if (declared.length === 1 && present !== undefined)
    for (const field of SECONDARY_SUBNET_FIELDS.filter((field) => field !== present))
      issues.push({
        path: networkPath(field),
        message: `is required with ${networkPath(present)}`,
      });
  checkSecondaryZone(network, issues);
  checkSecondaryBlock(network, issues);
}

/** The second subnet's zone is not the first's: its load balancer needs two. */
function checkSecondaryZone(network: Record<string, unknown>, issues: Issue[]): void {
  const zone = network.secondary_availability_zone;
  if (wellFormed(zone, AVAILABILITY_ZONE) && zone === network.availability_zone)
    issues.push({
      path: networkPath("secondary_availability_zone"),
      message: `must differ from network.availability_zone: a load balancer ${TWO_ZONES}`,
    });
}

/** The second subnet's block lies inside the VPC's, and, once it does, clear of the first subnet's. */
function checkSecondaryBlock(network: Record<string, unknown>, issues: Issue[]): void {
  const block = network.secondary_public_subnet_cidr;
  if (!wellFormed(block, IPV4_CIDR)) return;
  const path = networkPath("secondary_public_subnet_cidr");
  const range = cidrRange(block);
  const vpc = network.vpc_cidr;
  const first = network.public_subnet_cidr;
  if (wellFormed(vpc, IPV4_CIDR) && !within(range, cidrRange(vpc)))
    issues.push({ path, message: "must be inside network.vpc_cidr" });
  else if (wellFormed(first, IPV4_CIDR) && overlaps(range, cidrRange(first)))
    issues.push({ path, message: "must not overlap network.public_subnet_cidr" });
}

/** Every secret field that holds a well-formed ARN, by field path. */
function secretFields(document: Record<string, unknown>): { path: string; arn: string }[] {
  const fields = [
    ...TAILSCALE_SECRET_FIELDS.map((field) => ({
      path: fieldPath("tailscale", field),
      arn: nested(document, "tailscale", field),
    })),
    ...Object.values(CREDENTIAL_SECRET_FIELDS).map((field) => ({
      path: fieldPath("credentials", field),
      arn: nested(document, "credentials", field),
    })),
  ];
  if (Array.isArray(document.hosts))
    document.hosts.forEach((host, index) => {
      if (!isRecord(host)) return;
      const path = fieldPath(itemPath("hosts", index), "paseo_password_secret");
      fields.push({ path, arn: host.paseo_password_secret });
    });
  fields.push({
    path: "foreman.public.identity.client_secret_secret",
    arn: nested(document, "foreman", "public", "identity", "client_secret_secret"),
  });
  return fields.flatMap(({ path, arn }) =>
    typeof arn === "string" && SECRET_ARN.test(arn) ? [{ path, arn }] : [],
  );
}

/**
 * Each ARN in `fields` names the factory's own Region and account, once `aws` declares them well
 * formed; `what` the ARN names. Messages name the field, never the ARN.
 */
function checkFactoryOwn(
  document: Record<string, unknown>,
  fields: readonly { readonly path: string; readonly arn: string }[],
  what: string,
  issues: Issue[],
): void {
  const region = nested(document, "aws", "region");
  const account = nested(document, "aws", "account_id");
  for (const { path, arn } of fields) {
    const [, , , arnRegion, arnAccount] = arn.split(":");
    if (wellFormed(region, REGION) && arnRegion !== region)
      issues.push({ path, message: `must be a ${what} in the factory Region, aws.region` });
    if (wellFormed(account, ACCOUNT_ID) && arnAccount !== account)
      issues.push({ path, message: `must be a ${what} in the factory account, aws.account_id` });
  }
}

/**
 * Every secret lives in the factory's own Region and account: first boot reads the Tailscale
 * key in the factory Region, and the host role has no access to another account. The
 * operator-only admin client follows the same rule, so every secret is the factory's own.
 * So does a public foreman's certificate: its load balancer, in the factory, serves it.
 */
function checkPlacements(document: Record<string, unknown>, issues: Issue[]): void {
  checkFactoryOwn(document, secretFields(document), "secret", issues);
  const certificate = nested(document, "foreman", "public", "certificate_arn");
  if (wellFormed(certificate, ACM_CERTIFICATE_ARN))
    checkFactoryOwn(
      document,
      [{ path: "foreman.public.certificate_arn", arn: certificate }],
      "certificate",
      issues,
    );
}

/** An account whose credential factory.json's reference delivers to one host. */
export interface DeliveredAccount {
  readonly id: EnrollmentId;
  readonly secret: SecretReference;
}

/**
 * The accounts delivered to host `hostKey`, in `ENROLLMENTS`' order: each one `credentials`
 * references and the host does not keep on interactive login. A host factory.json does not
 * declare is delivered nothing.
 */
export function deliveredAccounts(
  instance: FactoryInstance,
  hostKey: HostKey,
): readonly DeliveredAccount[] {
  const host = instance.hosts?.find((candidate) => candidate.key === hostKey);
  if (host === undefined) return [];
  return ENROLLMENTS.flatMap(({ id }) => {
    const secret = instance.credentials?.[CREDENTIAL_SECRET_FIELDS[id]];
    return secret === undefined || host.interactive_logins?.includes(id) ? [] : [{ id, secret }];
  });
}

/** factory.json's text: two-space indented JSON and a final newline. */
export function serializeInstance(instance: FactoryInstance): string {
  return `${JSON.stringify(instance, null, 2)}\n`;
}

export type InstanceParse =
  | { readonly valid: true; readonly instance: FactoryInstance }
  | { readonly valid: false; readonly issues: readonly Issue[] };

/** Every issue of an untyped document by `schema`'s rule, by field path. */
export function documentIssues(schema: SchemaRule): (document: unknown) => Issue[] {
  const documentRule = documentRuleOf(schema);
  return (document) => {
    const issues: Issue[] = [];
    documentRule(document, ROOT, issues);
    if (isRecord(document)) {
      const declared = checkRepositories(document, issues);
      checkHosts(document, declared, schema, issues);
      checkStateBucket(document, issues);
      checkStateBucketNotArchive(document, issues);
      checkPlacements(document, issues);
      checkLogArchiveRegion(document, issues);
      checkLogArchiveName(document, issues);
      if (schema.foreman) checkSecondarySubnet(document, issues);
    }
    return issues;
  };
}

const schemaVersion2Issues = documentIssues(SCHEMA_VERSION_2);

/**
 * Validates an untyped document as factory.json schema v2, reporting every issue by field path.
 * A schema-1 document is refused with the upgrade advice alone, never judged by v2's rules.
 */
export function parseFactoryInstance(document: unknown): InstanceParse {
  if (isRecord(document) && document.schema_version === MIGRATED_SCHEMA_VERSION)
    return { valid: false, issues: [{ path: "schema_version", message: MIGRATION_ADVICE }] };
  const issues = schemaVersion2Issues(document);
  return issues.length === 0
    ? { valid: true, instance: document as unknown as FactoryInstance }
    : { valid: false, issues };
}

export interface CompletenessReport {
  readonly complete: boolean;
  readonly missing: readonly string[];
  /** The command that fills a missing field, by its path, for the fields one fills. */
  readonly commands: Readonly<Record<string, string>>;
}

const REQUIRED_FOR_COMPLETENESS: readonly (readonly [string, (i: FactoryInstance) => unknown])[] = [
  ["release", (i) => i.release],
  ["factory_id", (i) => i.factory_id],
  ["name", (i) => i.name],
  ["aws.account_id", (i) => i.aws?.account_id],
  ["aws.region", (i) => i.aws?.region],
  ["state_backend.bucket", (i) => i.state_backend?.bucket],
  ["network.vpc_cidr", (i) => i.network?.vpc_cidr],
  ["network.public_subnet_cidr", (i) => i.network?.public_subnet_cidr],
  ["network.availability_zone", (i) => i.network?.availability_zone],
  ["tailscale.tag", (i) => i.tailscale?.tag],
  ["tailscale.auth_key_secret", (i) => i.tailscale?.auth_key_secret],
];

/**
 * A host's machine, its dispatch lanes, never defaulted at run time, and its Paseo password: a
 * worker is ready only once its Paseo daemon runs, and the daemon never starts without a
 * password, so every host needs one (`docs/specs/control-plane.md` §The daemon password).
 */
const REQUIRED_HOST_FIELDS = [
  "instance_type",
  "root_volume_gib",
  "lanes",
  "paseo_password_secret",
] as const;

/** A missing field, and the command that fills it when one does. */
interface MissingField {
  readonly path: string;
  readonly command?: string;
}

/**
 * The host fields still needed: `hosts` itself while it is absent, then each declared host's
 * machine fields, lanes and Paseo password. An empty list is complete: a factory may declare no
 * worker, as when `fffactory worker terminate` removed its last one.
 */
function missingHostFields(hosts: readonly Host[] | undefined): MissingField[] {
  if (!hosts) return [{ path: "hosts" }];
  return hosts.flatMap((host, index) =>
    REQUIRED_HOST_FIELDS.filter((field) => host[field] === undefined).map((field) => ({
      path: fieldPath(itemPath("hosts", index), field),
      ...(field === "paseo_password_secret"
        ? { command: `fffactory secret set paseo-password --host ${host.key}` }
        : {}),
    })),
  );
}

/** A public foreman signs no one in without its Google OAuth client's secret, which `secret set` stores. */
function missingPublicForemanFields(foreman: Foreman | undefined): MissingField[] {
  const identity = foreman?.public?.identity;
  if (identity === undefined || identity.client_secret_secret !== undefined) return [];
  return [
    {
      path: "foreman.public.identity.client_secret_secret",
      command: "fffactory secret set foreman-google-client",
    },
  ];
}

/** Enabled dispatch needs its interval and every launch setting: no runtime default is ever applied. */
function missingDispatchFields(foreman: Foreman | undefined): MissingField[] {
  const dispatch = foreman?.dispatch;
  if (dispatch?.enabled !== true) return [];
  const fields = ["interval", "provider", "model", "mode"] as const;
  return fields
    .filter((field) => dispatch[field] === undefined)
    .map((field) => ({ path: fieldPath("foreman.dispatch", field) }));
}

/**
 * The dispatch settings factory.json gives host `key` (`docs/specs/foreman.md` §Placement): the
 * foreman's on the foreman's host, none on every other, so dispatch is requested on the
 * foreman's host alone. Every reader of a host's dispatch settings asks here.
 */
export function dispatchSettingsOf(
  instance: FactoryInstance,
  key: HostKey,
): DispatchSettings | undefined {
  return instance.foreman?.host === key ? instance.foreman.dispatch : undefined;
}

/** Lists the fields a valid, possibly partial, instance still needs before it can be planned. */
export function assessCompleteness(instance: FactoryInstance): CompletenessReport {
  const fields: MissingField[] = [
    ...REQUIRED_FOR_COMPLETENESS.filter(([, read]) => read(instance) === undefined).map(
      ([path]) => ({ path }),
    ),
    ...missingHostFields(instance.hosts),
    ...missingPublicForemanFields(instance.foreman),
    ...missingDispatchFields(instance.foreman),
  ];
  return {
    complete: fields.length === 0,
    missing: fields.map(({ path }) => path),
    commands: Object.fromEntries(
      fields.flatMap(({ path, command }) => (command === undefined ? [] : [[path, command]])),
    ),
  };
}
