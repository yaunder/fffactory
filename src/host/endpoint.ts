/**
 * A worker's side of every `fffactory host` subcommand, over the worker `system` describes:
 * `cli/main.ts` makes this machine's from `localWorkerSystem`; tests lay one out.
 */
import { type ApplySystem, type HostApplier, workerApplier } from "./apply";
import { type HostInspector, workerInspector } from "./inspect";
import { type HostVerifier, workerVerifier } from "./verify";
import { type HostRepositories, workerRepositories } from "./repositories";
import { type ControlPlaneEndpoint, workerControlPlane } from "./control-plane";
import { type HostDispatch, workerDispatch } from "./dispatch";
import { type DispatchCaller, type HostDispatcher, workerDispatcher } from "./dispatcher";
import { type HostWork, workerWork } from "./work";
import type { HostCollector } from "./collection";
import { foremanSeams, type ForemanEndpoint, workerForeman } from "./foreman-server";
import { type ForemanInspector, workerForemanInspector } from "./foreman-inspect";
import { ADMIN_INSTANCE_ROLE_AWS_ENV } from "./secret-value";

export interface WorkerEndpoint
  extends HostInspector,
    HostApplier,
    HostVerifier,
    HostRepositories,
    ControlPlaneEndpoint,
    HostDispatch,
    HostDispatcher,
    HostWork,
    HostCollector,
    ForemanEndpoint,
    ForemanInspector {
  /** Whether this process runs as root, as `host apply` and `host verify` need. */
  isRoot(): boolean;
}

/**
 * `collector` is the log archive's (`collection.ts`), over a system of its own; `caller` is the
 * process the dispatcher runs in, whose environment and directory its commands get.
 */
export function workerEndpoint(
  system: ApplySystem,
  collector: HostCollector,
  caller: DispatchCaller,
): WorkerEndpoint {
  const inspector = workerInspector(system);
  const verifier = workerVerifier(system);
  const applier = workerApplier(system, verifier);
  const repositories = workerRepositories(system);
  const controlPlane = workerControlPlane(system);
  const dispatch = workerDispatch(system);
  const dispatcher = workerDispatcher(system, caller);
  const work = workerWork(system);
  const foreman = workerForeman(system);
  const foremanInspector = workerForemanInspector(
    system,
    foremanSeams(system, ADMIN_INSTANCE_ROLE_AWS_ENV),
  );
  return {
    inspect: () => inspector.inspect(),
    apply: () => applier.apply(),
    verify: () => verifier.verify(),
    inspectRepositories: () => repositories.inspectRepositories(),
    reconcileRepositories: () => repositories.reconcileRepositories(),
    activity: () => controlPlane.activity(),
    agents: () => controlPlane.agents(),
    install: () => controlPlane.install(),
    reload: () => controlPlane.reload(),
    restart: () => controlPlane.restart(),
    adoption: () => dispatch.adoption(),
    reconcileDispatch: () => dispatch.reconcileDispatch(),
    inspectDispatch: () => dispatch.inspectDispatch(),
    runDispatch: (adoptionOnly) => dispatcher.runDispatch(adoptionOnly),
    runForemanTick: () => dispatcher.runForemanTick(),
    prepareDispatch: (alias) => dispatcher.prepareDispatch(alias),
    inspectWork: () => work.inspectWork(),
    collect: () => collector.collect(),
    serveForeman: () => foreman.serveForeman(),
    inspectForeman: () => foremanInspector.inspectForeman(),
    isRoot: system.isRoot,
  };
}
