/**
 * The foreman's tools that act, as its host runs them (`docs/specs/foreman.md` §The tools that act):
 * each call's role checked first (`ROLE_TOOLS`), then the call by `domain/foreman.ts`'s rules
 * before anything is read, its target then read afresh through the `DispatchTarget` port and
 * checked again, and only then acted on through the same port, within the read's budget on the
 * injected clock; every call, refused ones included, appended to the action log
 * (`foreman-actions.ts`) as one line with who the authorization seam accepted and its role. A line
 * that cannot be written is said in the answer and never undoes the act. Every reason is
 * fffactory's: the rules', the port's, or this module's own words.
 */
import {
  type ActCall,
  type AnswerCall,
  actRefusal,
  admitAct,
  answerMessage,
  type ConfiguredTarget,
  type ForemanConfiguration,
  type TargetRead,
} from "../domain/foreman";
import type { ActionEnd, ToolCall } from "../domain/foreman-action";
import { type Caller, ROLE_TOOLS } from "../domain/foreman-role";
import type { PermissionAnswer, RunActOutcome } from "../domain/run";
import type { DispatchTarget } from "./dispatch-target";
import { type ActionLogWrite, actionTextDigest, appendForemanAction } from "./foreman-actions";
import { type ReadOptions, readTargets, within } from "./foreman-read";

/** What the acts read, act and log through: the reads' options, the worker's root and the time. */
export interface ActOptions extends ReadOptions {
  /** The worker's root, under which the action log is appended. */
  readonly root: string;
  /** The foreman's clock's time, when each call ended. */
  readonly now: () => Date;
  /** The fresh read of a call's target: the reads' own (`readTargets`) unless a test gives one. */
  readonly readTargets?: typeof readTargets;
}

/** A call's answer: how it ended, and whether its line was written to the action log. */
export type ActAnswer = ActionEnd & { readonly log: ActionLogWrite };

/** The foreman's tools that act, each call by the caller the seam accepted, with its role. */
export interface ForemanActs {
  act(caller: Caller, call: ActCall): Promise<ActAnswer>;
}

/** Why a call of a tool that acts is refused to a reader, with its next action. */
export const READER_REFUSED =
  "the caller is a reader and may not act: only an operator, a tailnet login factory.json's foreman.operators names, acts";

/** An act's outcome when the port threw or overran its budget: it may have acted. */
const ACTING = {
  failed: "acting on the target failed before its outcome was had",
  timedOut: "acting on the target timed out",
} as const;

const unknownAct = (reason: string): RunActOutcome => ({ kind: "unknown", reason });

/**
 * The answer a call's permission decision gives the port: allow once, or deny with its message,
 * an empty one none (`answerMessage`).
 */
function permissionAnswer(call: AnswerCall): PermissionAnswer {
  if (call.decision === "allow") return { decision: "allow" };
  const message = answerMessage(call);
  return message === undefined ? { decision: "deny" } : { decision: "deny", message };
}

/** The port's act for `call`. */
function perform(port: DispatchTarget, call: ActCall): Promise<RunActOutcome> {
  switch (call.tool) {
    case "send_prompt":
      return port.sendPrompt(call.agent, call.text);
    case "stop_agent":
      return port.stop(call.agent);
    case "answer_permission":
      return port.answerPermission(call.agent, call.request, permissionAnswer(call));
  }
}

/** What the log keeps of what the tool was given: any text only as its length and SHA-256. */
function loggedCall(call: ActCall): ToolCall {
  switch (call.tool) {
    case "send_prompt":
      return { tool: call.tool, text: actionTextDigest(call.text) };
    case "stop_agent":
      return { tool: call.tool };
    case "answer_permission": {
      const message = answerMessage(call);
      return {
        tool: call.tool,
        request: call.request,
        decision: call.decision,
        ...(message === undefined ? {} : { message: actionTextDigest(message) }),
      };
    }
  }
}

const refused = (reason: string): ActionEnd => ({ outcome: "refused", reason });

/** Why a fresh read that answered without the call's target leaves it unread. */
const UNANSWERED = "its read did not answer for it";

/**
 * `target`'s read among `reads`, by its key; a read that answered without it is the target
 * unknown, so the call is refused as unreadable and never acted on unchecked.
 */
function readOf(target: ConfiguredTarget, reads: readonly TargetRead[]): TargetRead {
  return (
    reads.find((read) => read.target.key === target.key) ?? {
      target,
      runs: { kind: "unknown", reason: UNANSWERED },
    }
  );
}

/**
 * How `call` ends: refused to a role not served its tool, whatever fastmcp listed, or before
 * anything is read, or after its target's fresh read (one that answered without the target refused
 * as unreadable), else the port's outcome for the act, unknown when the port threw or overran the
 * budget.
 */
async function decide(
  configuration: ForemanConfiguration,
  options: ActOptions,
  caller: Caller,
  call: ActCall,
): Promise<ActionEnd> {
  if (!ROLE_TOOLS[caller.role].includes(call.tool)) return refused(READER_REFUSED);
  const admitted = admitAct(configuration, call);
  if (!admitted.ok) return refused(admitted.reason);
  const reads = await (options.readTargets ?? readTargets)([admitted.target], options);
  const refusal = actRefusal(readOf(admitted.target, reads), call);
  if (refusal !== undefined) return refused(refusal);
  const outcome = await within(
    options,
    () => perform(options.targetOf(admitted.target), call),
    unknownAct(ACTING.failed),
    unknownAct(ACTING.timedOut),
  );
  return outcome.kind === "done"
    ? { outcome: "done" }
    : { outcome: outcome.kind, reason: outcome.reason };
}

/** The acts over `configuration`'s targets, each call logged under `options.root`. */
export function foremanActs(configuration: ForemanConfiguration, options: ActOptions): ForemanActs {
  return {
    async act(caller, call) {
      const end = await decide(configuration, options, caller, call);
      const log = await appendForemanAction(
        { root: options.root },
        {
          at: options.now(),
          identity: caller.identity,
          role: caller.role,
          target: call.target,
          agent: call.agent,
          ...end,
          ...loggedCall(call),
        },
      );
      return { ...end, log };
    },
  };
}
