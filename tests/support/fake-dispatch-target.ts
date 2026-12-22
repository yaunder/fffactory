/**
 * Fake `DispatchTarget`s. `readTarget` is one for the foreman's reads: its runs as a test answers
 * them, and a launch, a preparation and an act it never makes, so a read that asked for any would
 * fail loudly. `fakeTargets` is every target of the dispatcher's tick: each answering as its test
 * says, by its key, and every call recorded in order with the target it was made on and the budget
 * its port was made with; it never acts on a run, so an act fails loudly too. `actingTarget` is one
 * for the foreman's tools that act: its runs as a test answers them, each act recorded in order
 * and answered as the test says, `done` unless it says otherwise, and no launch or preparation.
 */
import type { TargetPreparation } from "../../src/domain/dispatch-preparation";
import type { ConfiguredTarget } from "../../src/domain/foreman";
import type { HostKey, Repository } from "../../src/domain/instance";
import type {
  PermissionAnswer,
  RunActOutcome,
  RunRequest,
  RunStart,
  WorkerRuns,
} from "../../src/domain/run";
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

/** An act made on a target, as the port was asked it. */
export type TargetAct =
  | { readonly method: "sendPrompt"; readonly agent: string; readonly text: string }
  | { readonly method: "stop"; readonly agent: string }
  | {
      readonly method: "answerPermission";
      readonly agent: string;
      readonly request: string;
      readonly answer: PermissionAnswer;
    };

const DONE: RunActOutcome = { kind: "done" };

/**
 * The target whose runs `runs` answers and whose acts `outcome` answers, `done` unless a test says
 * otherwise; `acts` records each act asked, in order. It starts and prepares nothing.
 */
export function actingTarget(
  runs: () => Promise<WorkerRuns>,
  outcome: (act: TargetAct) => Promise<RunActOutcome> = async () => DONE,
) {
  const acts: TargetAct[] = [];
  const asked = (act: TargetAct) => {
    acts.push(act);
    return outcome(act);
  };
  const target: DispatchTarget = {
    runs,
    startRun: async () => {
      throw new Error("an act started a run");
    },
    prepare: async () => {
      throw new Error("an act prepared a checkout");
    },
    sendPrompt: (agent, text) => asked({ method: "sendPrompt", agent, text }),
    stop: (agent) => asked({ method: "stop", agent }),
    answerPermission: (agent, request, answer) =>
      asked({ method: "answerPermission", agent, request, answer }),
  };
  return { target, acts };
}
