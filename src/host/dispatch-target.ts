/**
 * One dispatch target as the foreman reaches it over the tailnet (`docs/specs/execution-backend.md`
 * §A remote target): a narrow driven port the foreman owns, beside the worker-local
 * `ExecutionBackend`, not an `application/` port, since the foreman runs on a host as `fffactory
 * host foreman …`. It reads the target's runs, prepares a repository's checkout there, starts a
 * run there, and acts on a run there: a prompt sent, its turn stopped, or what it waits on
 * answered. Its answers are in fffactory's states and words, never the backend's own.
 */
import type { TargetPreparation } from "../domain/dispatch-preparation";
import type { ForemanTarget } from "../domain/host-projection";
import type { Repository } from "../domain/instance";
import type {
  PermissionAnswer,
  RunActOutcome,
  RunRequest,
  RunStart,
  WorkerRuns,
} from "../domain/run";
import type { ProcessRunner } from "../infrastructure/local-tool-probe";
import { paseoRemote, type RemoteOptions } from "./paseo-remote";
import { INSTANCE_ROLE_AWS_ENV, readSecretValue } from "./secret-value";

export interface DispatchTarget {
  /**
   * The target's runs, in fffactory's states, each with whether dispatch launched it, the work and
   * lane it was launched for when its backend reports them, and, for one in `needs_input`, what
   * it waits on (`waiting`). Unknown, with fffactory's reason, when any of it cannot be read:
   * never an empty list in its place.
   */
  runs(): Promise<WorkerRuns>;
  /**
   * Starts `request`'s run on the target, as the worker's own backend would start it there: its
   * handle, or `failed` with fffactory's reason. The whole launch ends within the adapter's budget.
   */
  startRun(request: RunRequest): Promise<RunStart>;
  /**
   * Prepares `repository`'s checkout on the target, as the target's own `host dispatch prepare`
   * does from its own manifest: `prepared` with the checkout and its base, `refused` with the
   * target's reason, or `unknown` with fffactory's reason when its answer could not be had. It
   * takes the foreman configuration's record, whose path finds the checkout on the target; only
   * its alias reaches the command. It ends within the adapter's preparation budget.
   */
  prepare(repository: Repository): Promise<TargetPreparation>;
  /**
   * Sends `text` to the run `agentId` names as a prompt, queued behind its running turn if it has
   * one, never interrupting or steering it. `done`, or `failed` or `unknown` with fffactory's
   * reason; the text never reaches either. It ends within the adapter's budget.
   */
  sendPrompt(agentId: string, text: string): Promise<RunActOutcome>;
  /**
   * Cancels the turn of the run `agentId` names. It never closes, archives or deletes the run,
   * which stays listed. Answered and bounded as `sendPrompt`.
   */
  stop(agentId: string): Promise<RunActOutcome>;
  /**
   * Answers the request `requestId` the run `agentId` waits on: allowed once, or denied with the
   * answer's message if any, never "allow always". Answered and bounded as `sendPrompt`; the
   * message never reaches the answer.
   */
  answerPermission(
    agentId: string,
    requestId: string,
    answer: PermissionAnswer,
  ): Promise<RunActOutcome>;
}

/** What a dispatch target's adapter is given: its budget, and how to read its password. */
export type TargetOptions = Pick<RemoteOptions, "budgetMs" | "secret">;

/** Chooses the adapter for one target. */
export type TargetSelection = (target: ForemanTarget, options: TargetOptions) => DispatchTarget;

/** The one place a dispatch target's adapter is chosen. */
// TODO(re-evaluate when a second dispatch target adapter is built): select the adapter from factory.json's hosts[].execution_backend
export const dispatchTarget: TargetSelection = (target, options) => paseoRemote(target, options);

/** The port to one target on a host, each call within `budgetMs`. */
export type HostTarget = (target: ForemanTarget, budgetMs: number) => DispatchTarget;

/**
 * Each target on a host through the one selection point, its password read with the AWS CLI in
 * `awsEnv`, by default as `factory` with the instance role alone (`INSTANCE_ROLE_AWS_ENV`), within
 * the call's budget: the foreman's server and inspection, and the dispatcher's tick.
 */
export const hostTargets =
  (
    run: ProcessRunner,
    awsEnv: Readonly<Record<string, string>> = INSTANCE_ROLE_AWS_ENV,
  ): HostTarget =>
  (target, budgetMs) =>
    dispatchTarget(target, {
      budgetMs,
      secret: (reference) =>
        readSecretValue((argv) => run(argv, budgetMs, { env: awsEnv }), reference),
    });
