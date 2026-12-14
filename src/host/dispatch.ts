/** Worker-side dispatch adoption, reconciliation and observation. */
import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  type DispatchAdoption,
  type DispatchInspection,
  type DispatchProjection,
  type RecordedInspection,
  DISPATCH_PROJECTION_PATH,
  DISPATCH_RESULT_PATH,
  dispatchInspectionJson,
  parseDispatchInspection,
  parseDispatchProjection,
} from "../domain/dispatch-projection";
import { HOST_PROTOCOL_VERSION } from "../domain/host-protocol";
import { REPOSITORY_MANIFEST_PATH } from "../domain/repository-placement";
import { placedCheckouts, type RepositoryRegistration } from "../domain/repository-registration";
import { WORK_ROOTS } from "../domain/work-inspection";
import type { ApplySystem } from "./apply";
import {
  type DispatchTrigger,
  dispatchTrigger,
  matching,
  type TriggerInspection,
  type TriggerSelection,
} from "./dispatch-trigger";
import { rootAdoption } from "./dispatcher";
import { executionBackend } from "./execution-backend";

/** Each of the trigger's commands' timeout. */
const TIMEOUT_MS = 15 * 60_000;
// TODO(re-evaluate when a dispatch reconcile is seen outlasting the CLI's WORKFLOW_TIMEOUT_MS,
// or TIMEOUT_MS changes): give reconcileDispatch one deadline under WORKFLOW_TIMEOUT_MS that
// the trigger's inspection, its reconcile and the registration share, as activity's budget
// sits under its CLI wait.
/** Every execution backend call of one repository registration together. */
const REGISTRATION_BUDGET_MS = 2 * 60_000;
/**
 * Where releases before the dispatcher's port installed the Python dispatcher, which the skill
 * they installed ran. The trigger removes that skill; nothing runs the program.
 */
const RETIRED_DISPATCHER = "/usr/local/bin/factory-dispatch";

export interface HostDispatch {
  adoption(): Promise<DispatchAdoption>;
  reconcileDispatch(): Promise<DispatchInspection>;
  inspectDispatch(): Promise<DispatchInspection>;
}

function pathAt(root: string, path: string): string {
  return join(root, path);
}

async function atomically(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o755 });
  const temporary = `${path}.new`;
  try {
    await writeFile(temporary, text, { mode: 0o644 });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

// TODO(re-evaluate when no worker runs a release from before the dispatcher's port, #142): stop removing RETIRED_DISPATCHER
/** Removes the Python dispatcher an earlier release installed; whether there was one. */
async function removeRetired(path: string): Promise<boolean> {
  try {
    await lstat(path);
  } catch {
    return false;
  }
  await rm(path, { recursive: true, force: true });
  return true;
}

function stateFor(projection: DispatchProjection, changed: boolean): RecordedInspection {
  if (!projection.requested)
    return {
      protocol_version: HOST_PROTOCOL_VERSION,
      state: "not_requested",
      blockers: [],
      changed,
    };
  if (!projection.active)
    return {
      protocol_version: HOST_PROTOCOL_VERSION,
      state: "pending",
      blockers: projection.blockers,
      changed,
    };
  return { protocol_version: HOST_PROTOCOL_VERSION, state: "active", blockers: [], changed };
}

function failed(blockers: DispatchProjection["blockers"], reason: string): RecordedInspection {
  return { protocol_version: HOST_PROTOCOL_VERSION, state: "failed", blockers, reason };
}

function projectionForHost(
  input: string,
  hostname: string,
): { readonly projection: DispatchProjection } | { readonly failure: DispatchInspection } {
  const parsed = parseDispatchProjection(input);
  if (!parsed.ok) return { failure: failed([], "invalid dispatch projection") };
  if (parsed.projection.hostname.toLowerCase() !== hostname.toLowerCase())
    return {
      failure: failed(parsed.projection.blockers, "dispatch projection is for another worker"),
    };
  return { projection: parsed.projection };
}

/** Whether `input` is the persisted projection and the trigger already matches it. */
async function triggerMatches(
  projectionPath: string,
  input: string,
  trigger: DispatchTrigger,
): Promise<boolean> {
  try {
    return (await readFile(projectionPath, "utf8")) === input && matching(await trigger.inspect());
  } catch {
    return false;
  }
}

/** The trigger's reason for not matching, in its own fffactory words. */
function why(inspection: TriggerInspection): string {
  return "reason" in inspection ? inspection.reason : "it answered for another state";
}

function reconcileResult(
  projection: DispatchProjection,
  matches: boolean,
  reconciled: TriggerInspection | undefined,
  assetsChanged: boolean,
): RecordedInspection {
  if (matches || reconciled === undefined) return stateFor(projection, assetsChanged);
  return matching(reconciled)
    ? stateFor(projection, true)
    : failed(projection.blockers, `dispatch trigger did not reconcile: ${why(reconciled)}`);
}

/** Whether every path from the repository root down to `checkout` is a directory, never a link. */
async function presentOnDisk(root: string, checkout: string): Promise<boolean> {
  const components = checkout.slice(WORK_ROOTS.repositories.length + 1).split("/");
  const paths = components.map((_, index) =>
    [WORK_ROOTS.repositories, ...components.slice(0, index + 1)].join("/"),
  );
  for (const path of [WORK_ROOTS.repositories, ...paths]) {
    const directory = await lstat(pathAt(root, path)).then(
      (details) => details.isDirectory(),
      () => false,
    );
    if (!directory) return false;
  }
  return true;
}

/**
 * The checkouts this worker's repository manifest places that are directories on disk, whatever
 * their sync result, in placement order: one not yet cloned is left out, and so is one reached
 * through a link, the repository root's or any directory's down to it, as sync refuses it.
 * Without a manifest, none: nothing placed has reached the worker. Undefined when the manifest
 * cannot be read or is invalid: what it places is unknown.
 */
async function presentCheckouts(root: string): Promise<readonly string[] | undefined> {
  let text: string;
  try {
    text = await readFile(pathAt(root, REPOSITORY_MANIFEST_PATH), "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? [] : undefined;
  }
  const placed = placedCheckouts(text);
  if (!placed.ok) return undefined;
  const present = await Promise.all(
    placed.checkouts.map((checkout) => presentOnDisk(root, checkout)),
  );
  return placed.checkouts.filter((_, index) => present[index]);
}

/**
 * Makes the placed checkouts present on disk available through the worker's execution backend
 * (`docs/specs/dispatch.md` §Repository registration), never a backend's commands; or none when
 * the manifest cannot be read, or anything throws: the trigger's result is persisted regardless.
 */
async function registerRepositories(
  system: ApplySystem,
): Promise<RepositoryRegistration | undefined> {
  try {
    const checkouts = await presentCheckouts(system.root);
    if (checkouts === undefined) return undefined;
    const backend = executionBackend(system, REGISTRATION_BUDGET_MS);
    return await backend.registerRepositories(checkouts);
  } catch {
    return undefined;
  }
}

/** The stored registration, carried as it is. */
function registrationOf(inspection: DispatchInspection) {
  return "repository_registration" in inspection && inspection.repository_registration
    ? { repository_registration: inspection.repository_registration }
    : {};
}

async function readResult(root: string): Promise<DispatchInspection> {
  try {
    return (
      parseDispatchInspection(await readFile(pathAt(root, DISPATCH_RESULT_PATH), "utf8")) ?? {
        protocol_version: HOST_PROTOCOL_VERSION,
        state: "unreadable",
      }
    );
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT"
      ? { protocol_version: HOST_PROTOCOL_VERSION, state: "none" }
      : { protocol_version: HOST_PROTOCOL_VERSION, state: "unreadable" };
  }
}

/**
 * The dispatch endpoint on `system`. `selectTrigger` is the worker's trigger selection point;
 * tests give a fake trigger's.
 */
export function workerDispatch(
  system: ApplySystem,
  selectTrigger: TriggerSelection = dispatchTrigger,
): HostDispatch {
  const projectionPath = pathAt(system.root, DISPATCH_PROJECTION_PATH);
  const resultPath = pathAt(system.root, DISPATCH_RESULT_PATH);
  const trigger = () => selectTrigger(system, TIMEOUT_MS);
  return {
    async adoption() {
      if (!system.isRoot())
        throw new Error("host dispatch adoption must run through the activator");
      const report = await rootAdoption(system);
      return {
        protocol_version: HOST_PROTOCOL_VERSION,
        state: report.adoption,
        failed_repositories: report.failed_repositories,
      };
    },
    async reconcileDispatch() {
      if (!system.isRoot())
        throw new Error("host dispatch reconcile must run through the activator");
      const input = await system.readInput();
      const parsed = projectionForHost(input, system.hostname());
      if ("failure" in parsed) return parsed.failure;
      const assetsChanged = parsed.projection.active
        ? await removeRetired(pathAt(system.root, RETIRED_DISPATCHER))
        : false;
      const chosen = trigger();
      const matches = await triggerMatches(projectionPath, input, chosen);
      await atomically(projectionPath, input);
      // The trigger reconciles to the projection persisted as desired state.
      const reconciled = matches ? undefined : await chosen.reconcile(parsed.projection);
      const outcome = reconcileResult(parsed.projection, matches, reconciled, assetsChanged);
      // After the trigger, whatever the projection; it never changes the trigger's result.
      const registration = await registerRepositories(system);
      const result: RecordedInspection =
        registration === undefined
          ? outcome
          : { ...outcome, repository_registration: registration };
      await atomically(resultPath, `${dispatchInspectionJson(result)}\n`);
      return result;
    },
    async inspectDispatch() {
      if (!system.isRoot()) throw new Error("host dispatch inspect must run through the activator");
      const saved = await readResult(system.root);
      if (saved.state === "none" || saved.state === "unreadable" || saved.state === "failed")
        return saved;
      const inspection = await trigger().inspect();
      if (matching(inspection)) return { ...saved, changed: false };
      return {
        protocol_version: HOST_PROTOCOL_VERSION,
        state: "failed",
        blockers: "blockers" in saved ? saved.blockers : [],
        reason: `dispatch trigger differs from its recorded state: ${why(inspection)}`,
        ...registrationOf(saved),
      };
    },
  };
}
