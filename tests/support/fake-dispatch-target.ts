/**
 * Fake `DispatchTarget`s. `readTarget` is one for the foreman's reads: its runs as a test answers
 * them, and a launch, a preparation and an act it never makes, so a read that asked for any would
 * fail loudly. `fakeTargets` is every target of the dispatcher's tick: each answering as its test
 * says, by its key, and every call recorded in order with the target it was made on and the budget
 * its port was made with; it never acts on a run, so an act fails loudly too.
 */
import type { TargetPreparation } from "../../src/domain/dispatch-preparation";
import type { ConfiguredTarget } from "../../src/domain/foreman";
import type { HostKey, Repository } from "../../src/domain/instance";
import type { RunRequest, RunStart, WorkerRuns } from "../../src/domain/run";
import type { DispatchTarget } from "../../src/host/dispatch-target";

/** A target's acts, each failing loudly: `who` acts on no run. */
const neverActs = (
  who: string,
): Pick<DispatchTarget, "sendPrompt" | "stop" | "answerPermission"> => ({
  sendPrompt: async () => {
    throw new Error(`${who} sent a prompt`);
  },
  stop: async () => {
    throw new Error(`${who} stopped a run`);
  },
  answerPermission: async () => {
    throw new Error(`${who} answered a permission`);
  },
});

/** The target whose runs `runs` answers, and which starts nothing. */
export const readTarget = (runs: () => Promise<WorkerRuns>): DispatchTarget => ({
  runs,
  startRun: async () => {
    throw new Error("a read started a run");
  },
  prepare: async () => {
    throw new Error("a read prepared a checkout");
  },
  ...neverActs("a read"),
});

/** How one target answers each call. */
export interface TargetAnswers {
  readonly runs: () => Promise<WorkerRuns>;
  readonly prepare: (repository: Repository) => Promise<TargetPreparation>;
  readonly startRun: (request: RunRequest) => Promise<RunStart>;
}

/** A call made on a target, with the budget the port it was made on was given. */
export type TargetCall =
  | { readonly target: HostKey; readonly method: "runs"; readonly budgetMs: number }
  | {
      readonly target: HostKey;
      readonly method: "prepare";
      readonly budgetMs: number;
      readonly repository: Repository;
    }
  | {
      readonly target: HostKey;
      readonly method: "startRun";
      readonly budgetMs: number;
      readonly request: RunRequest;
    };

/** Every target answering as `answers` says for its key; `calls` records each call made. */
export function fakeTargets(answers: (key: HostKey) => TargetAnswers) {
  const calls: TargetCall[] = [];
  const targetOf = (configured: ConfiguredTarget, budgetMs: number): DispatchTarget => {
    const target = configured.key;
    const answer = answers(target);
    return {
      runs: () => {
        calls.push({ target, method: "runs", budgetMs });
        return answer.runs();
      },
      prepare: (repository) => {
        calls.push({ target, method: "prepare", budgetMs, repository });
        return answer.prepare(repository);
      },
      startRun: (request) => {
        calls.push({ target, method: "startRun", budgetMs, request });
        return answer.startRun(request);
      },
      ...neverActs("the tick"),
    };
  };
  return { targetOf, calls };
}
