/**
 * `fffactory upgrade`, the minimal upgrade until milestone M3: run by a newer fffactory, it
 * moves factory.json's release pin to the running release and applies the factory's complete
 * plan made for it, under one approval and the one factory-wide lock. A schema-1 factory.json is
 * migrated to schema version 2 with the same approval.
 *
 * The plan is made, under the lock, from factory.json as it will be once the pin moves: the
 * document read, migrated when it is schema version 1, with only its pin changed. The operator
 * approves the pin move, any migration, and that plan together. Once approved, and only then,
 * the new document is written, provided factory.json is still the exact text the plan was made
 * from; otherwise nothing is written or applied. A migrated document's schema-1 text is kept
 * first, create-only, as `<factory.json>.schema-1.bak`. The pin is written before anything is
 * applied, so from then on factory.json pins the release being installed: a failed or
 * interrupted apply leaves a factory that `fffactory apply` by this release converges, and a
 * partial rollout leaves the pin moved.
 *
 * Refused before anything reaches AWS: a factory.json of a schema version this release neither
 * reads nor migrates (schema migration, D11), an invalid one, a schema-1 one whose foreman's host
 * is ambiguous, a release that needs a newer base generation than the pinned release's workers
 * have (base migration, D11), and a pin that is not earlier than the running release. Refused
 * before the plan: a schema-1 backup that already holds other text, as anything there but a regular
 * file does.
 */
import {
  type FactoryInstance,
  type HostKey,
  type Issue,
  parseFactoryInstance,
  serializeInstance,
} from "../domain/instance";
import {
  migrateToV2,
  parseSchemaV1,
  type SchemaMigration,
  schemaBackupPath,
} from "../domain/instance-migration";
import {
  assessUpgrade,
  pinMove,
  type ReleaseCompatibility,
  type SchemaVersionChange,
  schemaVersionChange,
  type UpgradeAssessment,
} from "../domain/release-compatibility";
import {
  applyFactory,
  type FactoryApply,
  type FactoryApplyDependencies,
  type FactoryApplyRequest,
  type PinUpdate,
} from "./apply-factory";
import type { InstanceStore } from "./instance-store";
import { documentOf } from "./validate-instance";

export interface UpgradeDependencies extends FactoryApplyDependencies {
  /** Where factory.json is, to write its new pin, and its schema-1 backup. */
  readonly store: InstanceStore;
  /** Told once factory.json pins the running release. */
  readonly pinned: () => void;
}

export interface UpgradeRequest
  extends Omit<FactoryApplyRequest, "planId" | "operation" | "pinUpdate" | "instance"> {
  /** factory.json's exact text, which the instance upgraded is read from. */
  readonly text: string;
  /** What the running release declares. */
  readonly compatibility: ReleaseCompatibility;
}

/**
 * factory.json as an upgrade reads it, before anything reaches AWS: a schema-2 document, or a
 * schema-1 one migrated, with what its migration did; or why it cannot be upgraded.
 */
export type UpgradeSource =
  | Exclude<SchemaVersionChange, { readonly kind: "migration" }>
  /** Not a valid document of its schema version: each issue by that version's field path. */
  | { readonly kind: "invalid"; readonly issues: readonly Issue[] }
  /** A schema-1 document in which several hosts declare dispatch (`ambiguousDispatch`). */
  | { readonly kind: "ambiguous_dispatch"; readonly hosts: readonly HostKey[] }
  /** A schema-1 document whose foreman's cron has no interval (`unmappableCron`). */
  | { readonly kind: "unmappable_cron"; readonly host: HostKey; readonly cron?: string }
  | {
      readonly kind: "readable";
      readonly instance: FactoryInstance;
      /** Present only when the document read was schema version 1. */
      readonly migration?: SchemaMigration;
    };

/**
 * Reads factory.json's text for an upgrade: its schema version first, since a release of another
 * one could not validate it, then the document by its version's rule, a schema-1 one migrated.
 */
export function upgradeSource(text: string, compatibility: ReleaseCompatibility): UpgradeSource {
  const change = schemaVersionChange(text, compatibility);
  if (change !== undefined && change.kind !== "migration") return change;
  const document = documentOf(text);
  if (!document.ok) return { kind: "invalid", issues: document.issues };
  if (change === undefined) {
    const parsed = parseFactoryInstance(document.value);
    return parsed.valid
      ? { kind: "readable", instance: parsed.instance }
      : { kind: "invalid", issues: parsed.issues };
  }
  const v1 = parseSchemaV1(document.value);
  if (!v1.valid) return { kind: "invalid", issues: v1.issues };
  const migrated = migrateToV2(v1.instance);
  if (migrated.kind !== "migrated") return migrated;
  return { kind: "readable", instance: migrated.instance, migration: migrated.migration };
}

export type Upgrade =
  | Exclude<UpgradeSource, { readonly kind: "readable" }>
  | Exclude<UpgradeAssessment, { readonly kind: "upgrade" }>
  /** The schema-1 backup already holds other text, or is not a regular file: never replaced. */
  | { readonly kind: "backup_differs"; readonly backup: string }
  /** The operation ran: `apply` is how it ended, `pinned` whether the new pin was written. */
  | { readonly kind: "upgrade"; readonly apply: FactoryApply; readonly pinned: boolean };

/**
 * Whether what is at the schema-1 backup's path is a regular file holding `text`, never following
 * a symbolic link: a directory or a link, even to a file holding `text`, holds other text.
 * Undefined when nothing is there.
 */
async function backupHolds(
  store: InstanceStore,
  backup: string,
  text: string,
): Promise<boolean | undefined> {
  const kind = await store.entryKind(backup);
  if (kind === "absent") return undefined;
  return kind === "file" && (await store.read(backup)) === text;
}

/** Whether the schema-1 backup holds other text than `text`; absent, it holds none. */
async function backupDiffers(store: InstanceStore, backup: string, text: string) {
  return (await backupHolds(store, backup, text)) === false;
}

/**
 * Keeps factory.json's schema-1 `text` as `backup`, create-only: one already holding the same text
 * is kept as it is, and anything else there is never replaced, which fails the pin's write.
 */
async function keepBackup(store: InstanceStore, backup: string, text: string): Promise<void> {
  if ((await store.create(backup, text)) === "created") return;
  if (await backupHolds(store, backup, text)) return;
  throw new Error(
    `${backup} holds other text than factory.json's, and the schema-1 backup is never replaced`,
  );
}

/**
 * Upgrades the factory after the account check allowed the caller: refuses what the running
 * release may not do, then runs apply with the pin move (and any migration), the plan made for
 * the running release, and the operation named `upgrade`.
 */
export async function upgradeFactory(
  deps: UpgradeDependencies,
  request: UpgradeRequest,
): Promise<Upgrade> {
  const { text, compatibility, ...applying } = request;
  const source = upgradeSource(text, compatibility);
  if (source.kind !== "readable") return source;
  const assessment = assessUpgrade(source.instance.release, request.release, compatibility);
  if (assessment.kind !== "upgrade") return assessment;
  const backup =
    source.migration === undefined ? undefined : schemaBackupPath(request.instancePath);
  if (backup !== undefined && (await backupDiffers(deps.store, backup, text)))
    return { kind: "backup_differs", backup };
  const upgraded: FactoryInstance = { ...source.instance, release: request.release };
  let pinned = false;
  const pinUpdate: PinUpdate = {
    move: pinMove(assessment.from, request.release),
    ...(source.migration === undefined ? {} : { migration: source.migration }),
    write: async () => {
      if ((await deps.store.read(request.instancePath)) !== text) return false;
      if (backup !== undefined) await keepBackup(deps.store, backup, text);
      await deps.store.write(request.instancePath, serializeInstance(upgraded));
      pinned = true;
      deps.pinned();
      return true;
    },
  };
  const apply = await applyFactory(deps, {
    ...applying,
    instance: upgraded,
    operation: "upgrade",
    pinUpdate,
  });
  return { kind: "upgrade", apply, pinned };
}
