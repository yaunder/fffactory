/**
 * The host projection: the non-secret part of factory.json one worker needs, which apply
 * sends to `host apply` on standard input and the worker keeps as
 * `/var/lib/fffactory/host.json` (`docs/specs/host-protocol.md` §The host projection). It may
 * hold Secrets Manager ARNs but never the secret material they name. Its text is canonical, so
 * its SHA-256 identifies it: status and plan compare the digest the worker reports with the one
 * of the projection apply would send. Every stage builds it with `projectHost`, from a `Host` it
 * took from factory.json's `hosts`, or with `projectHosts`, from the instance itself, so all of
 * them send, install, plan and check the same one. The types do not enforce this (`Host` requires
 * only `key`); the pipeline test does (`tests/application/apply-factory-pipeline.test.ts`): `host
 * apply` and the Paseo install must get the same projection, and the plan and status after the
 * apply must find it current.
 */
import {
  AWS_REGION,
  canonicalDispatchSettings,
  canonicalPublicSettings,
  CREDENTIAL_SECRET_FIELDS,
  type CredentialSecretField,
  deliveredAccounts,
  type DispatchSettings,
  type FactoryId,
  type FactoryInstance,
  type Host,
  type HostKey,
  type Lanes,
  parseSecretReference,
  readLanes,
  parseFactoryId,
  parseHostKey,
  parseRelease,
  type PublicSettings,
  readDispatchSettings,
  readOperators,
  readPlacement,
  readPublicSettings,
  readRepository,
  type Release,
  type Repository,
  S3_BUCKET_NAME,
  type SecretReference,
} from "./instance";
import { ENROLLMENTS, type EnrollmentId } from "./readiness";
import {
  type DocumentParse,
  type Fields,
  HOST_PROTOCOL_VERSION,
  array,
  Invalid,
  parseVersioned,
  record,
  string,
} from "./protocol-fields";
import { placedRepositories } from "./repository-placement";
import { archiveBucketName, hostName } from "./resource-naming";

/** A SHA-256 of text, as 64 lowercase hexadecimal digits; injected where the domain needs one. */
export type Sha256 = (text: string) => string;

/**
 * The references of the API credentials delivered to one host, by factory.json's field name.
 * Never empty: a host delivered none has no `credentials` in its projection.
 */
export type HostCredentials = Readonly<Partial<Record<CredentialSecretField, SecretReference>>>;

/**
 * Where the worker archives its logs: the log archive's derived bucket (`archiveBucketName`) and
 * the factory Region. Only while factory.json enables the archive.
 */
export interface HostLogArchive {
  readonly bucket: string;
  readonly region: string;
}

/**
 * One host the foreman reads: its key, tailnet hostname, Paseo password reference, lanes, and the
 * keys of the repositories it places.
 */
export interface ForemanTarget {
  readonly key: HostKey;
  /** `<factory ID>-<host key>`: the host's Tailscale hostname. */
  readonly hostname: string;
  /** The reference of the host's Paseo password, never the password. */
  readonly paseo_password_secret?: SecretReference;
  readonly lanes?: Lanes;
  /** The keys of the repositories the host places, in `hosts[].repositories` order. */
  readonly repositories?: readonly string[];
}

/**
 * What the foreman is told (`docs/specs/foreman.md` §What the foreman is told): its public
 * settings and its operators while factory.json declares them, its dispatch settings as
 * factory.json declares them,
 * every repository factory.json places on some host, and every host factory.json declares, as its
 * targets. Only on the foreman's host.
 */
export interface HostForeman {
  /**
   * `foreman.public` but its certificate, in factory.json's field order, only while declared: its
   * client secret a reference, never the secret.
   */
  readonly public?: PublicSettings;
  /** `foreman.operators` as declared, in its order, only while declared. */
  readonly operators?: readonly string[];
  /** `foreman.dispatch` in factory.json's field order, `{}` when it declares none; never defaulted. */
  readonly dispatch: DispatchSettings;
  /** Every repository some host places, in `repositories[]` order; `[]` when none is placed. */
  readonly repositories: readonly Repository[];
  readonly targets: readonly ForemanTarget[];
}

/**
 * Every host factory.json declares, in its order, as a target: the foreman's own host among them,
 * each with the keys of the repositories it places (`placedRepositories`). A field a host does not
 * declare is left out, never defaulted; completeness requires a password and lanes on every host
 * before anything is planned, and a host that declares no placement places nothing.
 */
export function foremanTargetsOf(instance: FactoryInstance, factoryId: FactoryId): ForemanTarget[] {
  return (instance.hosts ?? []).map((host) =>
    canonicalForemanTarget({
      key: host.key,
      hostname: hostName(factoryId, host.key),
      paseo_password_secret: host.paseo_password_secret,
      lanes: host.lanes,
      repositories:
        host.repositories === undefined
          ? undefined
          : placedRepositories(instance.repositories ?? [], host).map(({ key }) => key),
    }),
  );
}

/**
 * Every repository factory.json places on some host, once, in `repositories[]` order: what the
 * foreman is told of placement beside each target's keys. One placed nowhere is left out.
 */
function foremanRepositoriesOf(instance: FactoryInstance): Repository[] {
  const repositories = instance.repositories ?? [];
  const placed = new Set(
    (instance.hosts ?? []).flatMap((host) =>
      placedRepositories(repositories, host).map(({ key }) => key),
    ),
  );
  return repositories.filter(({ key }) => placed.has(key)).map(canonicalRepository);
}

/** A target's fields in canonical order, absent ones left out, and nothing else. */
export function canonicalForemanTarget({
  key,
  hostname,
  paseo_password_secret,
  lanes,
  repositories,
}: ForemanTarget): ForemanTarget {
  return {
    key,
    hostname,
    ...(paseo_password_secret === undefined ? {} : { paseo_password_secret }),
    ...(lanes === undefined ? {} : { lanes: { epic: lanes.epic, issue: lanes.issue } }),
    ...(repositories === undefined ? {} : { repositories: [...repositories] }),
  };
}

/** A repository's fields in factory.json's order, and nothing else. */
export function canonicalRepository({ key, remote, path, branch }: Repository): Repository {
  return { key, remote, path, branch };
}

/** The canonical order of `credentials`' fields: factory.json's. */
const CREDENTIAL_FIELDS: readonly CredentialSecretField[] = Object.values(CREDENTIAL_SECRET_FIELDS);

export interface HostProjection {
  readonly protocol_version: typeof HOST_PROTOCOL_VERSION;
  readonly factory_id: FactoryId;
  readonly host_key: HostKey;
  /** `<factory ID>-<host key>`: the worker's OS and Tailscale hostname. */
  readonly hostname: string;
  /** The release factory.json pins, which the worker installs. */
  readonly release: Release;
  /** The reference the factory-owned Paseo client uses; never the password it names. */
  readonly paseo_password_secret?: SecretReference;
  /**
   * The references of the API credentials delivered to the host (`deliveredAccounts`), never
   * the credentials they name. Not the control plane's: see `controlPlaneProjection`.
   */
  readonly credentials?: HostCredentials;
  /**
   * The log archive, present only while factory.json enables it. Not the control plane's either:
   * turning the archive on or off plans a host install, never a Paseo change.
   */
  readonly log_archive?: HostLogArchive;
  /**
   * What the foreman is told, present only on the foreman's host's projection. Not the control
   * plane's either: adding or removing a host, changing the foreman's dispatch settings,
   * declaring it public, or naming its operators, changes this host's configuration, never Paseo.
   */
  readonly foreman?: HostForeman;
}

/** No projection is anywhere near this; `host apply` reads no more of standard input. */
export const MAX_PROJECTION_BYTES = 64 * 1024;

export function hostProjection(
  factoryId: FactoryId,
  hostKey: HostKey,
  release: Release,
  paseoPasswordSecret?: SecretReference,
  credentials?: HostCredentials,
  logArchive?: HostLogArchive,
  foreman?: HostForeman,
): HostProjection {
  const canonical = canonicalCredentials(credentials ?? {});
  return {
    protocol_version: HOST_PROTOCOL_VERSION,
    factory_id: factoryId,
    host_key: hostKey,
    hostname: hostName(factoryId, hostKey),
    release,
    ...(paseoPasswordSecret === undefined ? {} : { paseo_password_secret: paseoPasswordSecret }),
    ...(canonical === undefined ? {} : { credentials: canonical }),
    ...(logArchive === undefined ? {} : { log_archive: canonicalArchive(logArchive) }),
    ...(foreman === undefined ? {} : { foreman: canonicalForeman(foreman) }),
  };
}

/**
 * The foreman's public settings and its operators while it has them and its dispatch settings, in
 * factory.json's field order, then its repositories and its targets, each with its fields in
 * canonical order, and nothing else.
 */
function canonicalForeman({
  public: settings,
  operators,
  dispatch,
  repositories,
  targets,
}: HostForeman): HostForeman {
  return {
    ...(settings === undefined ? {} : { public: canonicalPublicSettings(settings) }),
    ...(operators === undefined ? {} : { operators: [...operators] }),
    dispatch: canonicalDispatchSettings(dispatch),
    repositories: repositories.map(canonicalRepository),
    targets: targets.map(canonicalForemanTarget),
  };
}

/** The archive's fields in canonical order, and nothing else. */
function canonicalArchive({ bucket, region }: HostLogArchive): HostLogArchive {
  return { bucket, region };
}

/** The accounts whose credential `projection` delivers, in `ENROLLMENTS`' order. */
export function projectedAccounts(projection: HostProjection): EnrollmentId[] {
  return ENROLLMENTS.flatMap(({ id }) =>
    projection.credentials?.[CREDENTIAL_SECRET_FIELDS[id]] === undefined ? [] : [id],
  );
}

/** `credentials`' references in canonical order, or undefined when there is none. */
function canonicalCredentials(credentials: HostCredentials): HostCredentials | undefined {
  const entries = CREDENTIAL_FIELDS.flatMap((field) => {
    const secret = credentials[field];
    return secret === undefined ? [] : [[field, secret] as const];
  });
  return entries.length === 0 ? undefined : Object.fromEntries(entries);
}

/**
 * The part of a projection the control plane installs Paseo from: all of it but `credentials`
 * (D3), `log_archive` and `foreman`. The control-plane plan digests only this part, so adding,
 * changing or removing a credential reference, turning the log archive on or off, adding or
 * removing a host the foreman reads, changing the foreman's dispatch settings, or placing a
 * repository elsewhere, plans no Paseo change; it is what a worker without any of them keeps.
 */
export function controlPlaneProjection(projection: HostProjection): HostProjection {
  return hostProjection(
    projection.factory_id,
    projection.host_key,
    projection.release,
    projection.paseo_password_secret,
  );
}

/**
 * The one projection of `instance`'s `host` for the pinned `release`: what the control-plane
 * stage installs from, and plan and status digest. Pass the `Host` from factory.json's `hosts`
 * itself: any value with a `key` type-checks, and a narrower one, such as a planned worker,
 * silently drops the Paseo secret reference (#132). The credential references are those
 * `deliveredAccounts` delivers to the host, the log archive is the factory's while factory.json
 * enables it, and what the foreman is told (its public settings and operators while declared, its
 * dispatch settings, every placed repository, and every declared host as a target) is on the
 * foreman's host alone.
 */
export function projectHost(
  instance: FactoryInstance,
  factoryId: FactoryId,
  release: Release,
  host: Host,
): HostProjection {
  const credentials = Object.fromEntries(
    deliveredAccounts(instance, host.key).map(({ id, secret }) => [
      CREDENTIAL_SECRET_FIELDS[id],
      secret,
    ]),
  );
  return hostProjection(
    factoryId,
    host.key,
    release,
    host.paseo_password_secret,
    credentials,
    projectedArchive(instance),
    projectedForeman(instance, factoryId, host.key),
  );
}

/**
 * What the foreman is told, on the host factory.json places it on; nothing on any other. Its public
 * settings are `foreman.public` without its certificate, and its operators `foreman.operators`,
 * each only while declared, so a factory without them projects what it did; its dispatch settings
 * are `foreman.dispatch` as declared, `{}` when it declares none; its repositories every one some
 * host places, and its targets every declared host.
 */
function projectedForeman(
  instance: FactoryInstance,
  factoryId: FactoryId,
  key: HostKey,
): HostForeman | undefined {
  if (instance.foreman?.host !== key) return undefined;
  const { public: settings, operators } = instance.foreman;
  return {
    ...(settings === undefined ? {} : { public: canonicalPublicSettings(settings) }),
    ...(operators === undefined ? {} : { operators: [...operators] }),
    dispatch: canonicalDispatchSettings(instance.foreman.dispatch ?? {}),
    repositories: foremanRepositoriesOf(instance),
    targets: foremanTargetsOf(instance, factoryId),
  };
}

/** The log archive a host is given: the derived bucket in the factory Region, while enabled. */
function projectedArchive(instance: FactoryInstance): HostLogArchive | undefined {
  const bucket = archiveBucketName(instance);
  const region = instance.aws?.region;
  return bucket === undefined || region === undefined ? undefined : { bucket, region };
}

/**
 * Every host factory.json declares, projected for the pinned `release` in factory.json's order:
 * what the workers stage sends. It reads the hosts from the instance, so its caller never holds
 * a narrower list to project.
 */
export function projectHosts(
  instance: FactoryInstance,
  factoryId: FactoryId,
  release: Release,
): HostProjection[] {
  return (instance.hosts ?? []).map((host) => projectHost(instance, factoryId, release, host));
}

/** The SHA-256 of the projection's canonical text: what a worker holding it reports. */
export function hostProjectionSha256(projection: HostProjection, sha256: Sha256): string {
  return sha256(hostProjectionJson(projection));
}

/** The canonical text: keys in a fixed order, two-space indented, one final newline. */
export function hostProjectionJson(projection: HostProjection): string {
  const {
    protocol_version,
    factory_id,
    host_key,
    hostname,
    release,
    paseo_password_secret,
    credentials,
    log_archive,
    foreman,
  } = projection;
  const canonical = canonicalCredentials(credentials ?? {});
  return `${JSON.stringify(
    {
      protocol_version,
      factory_id,
      host_key,
      hostname,
      release,
      ...(paseo_password_secret === undefined ? {} : { paseo_password_secret }),
      ...(canonical === undefined ? {} : { credentials: canonical }),
      ...(log_archive === undefined ? {} : { log_archive: canonicalArchive(log_archive) }),
      ...(foreman === undefined ? {} : { foreman: canonicalForeman(foreman) }),
    },
    null,
    2,
  )}\n`;
}

function parsed<T>(result: { ok: true; value: T } | { ok: false }, field: string): T {
  if (!result.ok) throw new Invalid(`${field} is missing or malformed`);
  return result.value;
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function readProjection(document: Fields): HostProjection {
  const factoryId = parsed(parseFactoryId(text(document.factory_id)), "factory_id");
  const hostKey = parsed(parseHostKey(text(document.host_key)), "host_key");
  const release = parsed(parseRelease(text(document.release)), "release");
  const secret =
    document.paseo_password_secret === undefined
      ? undefined
      : parsed(parseSecretReference(text(document.paseo_password_secret)), "paseo_password_secret");
  const projection = hostProjection(
    factoryId,
    hostKey,
    release,
    secret,
    document.credentials === undefined ? undefined : readCredentials(document.credentials),
    document.log_archive === undefined ? undefined : readArchive(document.log_archive),
    document.foreman === undefined ? undefined : readForeman(document.foreman, factoryId),
  );
  if (document.hostname !== projection.hostname)
    throw new Invalid("hostname is not the factory ID and host key");
  return projection;
}

/** The known credential references; any other field fails the canonical check. */
function readCredentials(value: unknown): HostCredentials {
  const fields = record(value, "credentials");
  return Object.fromEntries(
    CREDENTIAL_FIELDS.flatMap((field) =>
      fields[field] === undefined
        ? []
        : [
            [
              field,
              parsed(parseSecretReference(text(fields[field])), `credentials.${field}`),
            ] as const,
          ],
    ),
  );
}

/** The log archive's bucket and Region, in the formats factory.json's validation gives them. */
function readArchive(value: unknown): HostLogArchive {
  const fields = record(value, "log_archive");
  return {
    bucket: string(fields.bucket, "log_archive.bucket", S3_BUCKET_NAME),
    region: string(fields.region, "log_archive.region", AWS_REGION),
  };
}

/**
 * The foreman's public settings and its operators, when it has them, and its dispatch settings by
 * factory.json's own rules (`readPublicSettings`, `readOperators`, `readDispatchSettings`), its
 * repositories by the same rule
 * (`readRepository`), and its targets, each in the formats factory.json's validation gives it and
 * named for this factory; any other field fails the canonical check.
 */
function readForeman(value: unknown, factoryId: FactoryId): HostForeman {
  const fields = record(value, "foreman");
  const settings = fields.public === undefined ? undefined : readPublicSettings(fields.public);
  if (fields.public !== undefined && settings === undefined)
    throw new Invalid("foreman.public is missing or malformed");
  const operators = fields.operators === undefined ? undefined : readOperators(fields.operators);
  if (fields.operators !== undefined && operators === undefined)
    throw new Invalid("foreman.operators is missing or malformed");
  const dispatch = readDispatchSettings(fields.dispatch);
  if (dispatch === undefined) throw new Invalid("foreman.dispatch is missing or malformed");
  const repositories = readForemanRepositories(fields.repositories, "foreman.repositories");
  const targets = array(fields.targets, "foreman.targets");
  return {
    ...(settings === undefined ? {} : { public: settings }),
    ...(operators === undefined ? {} : { operators }),
    dispatch,
    repositories,
    targets: targets.map((target, index) =>
      readForemanTarget(target, factoryId, `foreman.targets[${index}]`),
    ),
  };
}

/**
 * The foreman's repositories at `path`, each by factory.json's own rule (`readRepository`),
 * canonical: the projection's reader, and the foreman's configuration's. A malformed one is named
 * by its index alone, never quoted.
 */
export function readForemanRepositories(value: unknown, path: string): Repository[] {
  return array(value, path).map((entry, index) => {
    const repository = readRepository(entry);
    if (repository === undefined) throw new Invalid(`${path}[${index}] is missing or malformed`);
    return repository;
  });
}

/**
 * One foreman target at `path`, in the formats factory.json's validation gives it and named for
 * this factory, canonical: the projection's reader, and the foreman's configuration's.
 */
export function readForemanTarget(
  value: unknown,
  factoryId: FactoryId,
  path: string,
): ForemanTarget {
  const fields = record(value, path);
  const key = parsed(parseHostKey(text(fields.key)), `${path}.key`);
  if (fields.hostname !== hostName(factoryId, key))
    throw new Invalid(`${path}.hostname is not the factory ID and host key`);
  return canonicalForemanTarget({
    key,
    hostname: hostName(factoryId, key),
    paseo_password_secret:
      fields.paseo_password_secret === undefined
        ? undefined
        : parsed(
            parseSecretReference(text(fields.paseo_password_secret)),
            `${path}.paseo_password_secret`,
          ),
    lanes: readTargetLanes(fields.lanes, `${path}.lanes`),
    repositories: readTargetPlacement(fields.repositories, `${path}.repositories`),
  });
}

/** A target's placed keys by factory.json's own rule (`readPlacement`), when it has any. */
function readTargetPlacement(value: unknown, path: string): string[] | undefined {
  if (value === undefined) return undefined;
  const placement = readPlacement(value);
  if (placement === undefined) throw new Invalid(`${path} is missing or malformed`);
  return placement;
}

/** A target's lanes by factory.json's own rule (`readLanes`), when it has any. */
function readTargetLanes(value: unknown, path: string): Lanes | undefined {
  if (value === undefined) return undefined;
  const lanes = readLanes(value);
  if (lanes === undefined) throw new Invalid(`${path} is missing or malformed`);
  return lanes;
}

/**
 * Reads the projection on the worker. Only the canonical text is accepted, so the file the
 * worker keeps has exactly the digest the CLI computed.
 */
export function parseHostProjection(input: string): DocumentParse<HostProjection> {
  if (input.length > MAX_PROJECTION_BYTES)
    return {
      ok: false,
      kind: "invalid",
      problem: `the document is larger than ${MAX_PROJECTION_BYTES} bytes`,
    };
  const result = parseVersioned(input, readProjection);
  if (result.ok && hostProjectionJson(result.document) !== input)
    return { ok: false, kind: "invalid", problem: "the document is not in its canonical form" };
  return result;
}
