/**
 * The foreman's action log (`docs/specs/foreman.md` §The action log): one JSON line for each tool
 * call, reads included, done, refused and failed alike: when, who the authorization seam accepted
 * and its role (`foreman-role.ts`), the tool, and for a tool that acts its target and agent, how it
 * ended, and what the tool was given, any text only as its length and SHA-256, never the text
 * itself. The writer holds every field to the reader's rule (the enumerated ones, role, tool,
 * outcome, identity kind and decision, by their types), so every line it writes reads back. A
 * `reason` is held only to `SENTENCE`, printable ASCII of at most 400 characters: keeping it to
 * fffactory's own words, never quoting caller-supplied text or Paseo's messages apart from IDs
 * that passed their format check, is the caller's duty. Pure: the SHA-256 is given (`Sha256`);
 * `host/foreman-actions.ts` appends the line.
 */
import type { Sha256 } from "./host-projection";
import {
  type ActingTool,
  FOREMAN_TOOL_NAMES,
  type ForemanTool,
  isReadTool,
  type ReadTool,
  ROLES,
  type Role,
} from "./foreman-role";
import { isLogin, parseHostKey } from "./instance";
import {
  type DocumentParse,
  type Fields,
  Invalid,
  isoTime,
  oneOf,
  parseVersioned,
  record,
  SENTENCE,
  sha256 as sha256Field,
  string,
} from "./protocol-fields";
import { isRequestId } from "./run";

/**
 * The action log's own version, each line's `protocol_version`: apart from the host protocol's, so
 * a host protocol change leaves the lines already written readable. Adding a field keeps it;
 * widening what one may hold bumps it, as 2 widened `tool` to every tool, adding `role`.
 */
export const ACTION_LOG_VERSION = 2;

/**
 * How the caller was identified: the tailnet's login of a user's device on the tailnet listener,
 * or the verified email of a Google Workspace account on a public foreman's listener.
 */
export const IDENTITY_KINDS = ["tailnet", "google_workspace"] as const;
export type IdentityKind = (typeof IDENTITY_KINDS)[number];

/** Who the authorization seam accepted. */
export interface CallerIdentity {
  readonly kind: IdentityKind;
  readonly login: string;
}

/** The caller as a line records it: its login null when not one by factory.json's `isLogin`. */
export interface LoggedIdentity {
  readonly kind: IdentityKind;
  readonly login: string | null;
}

/** A reason that is not a `SENTENCE`, as a line records it in its place. */
export const UNRECORDED_REASON = "the reason could not be recorded";

/** How a call ended: done, or refused before acting, failed, or unknown, each with why. */
export const ACTION_OUTCOMES = ["done", "refused", "failed", "unknown"] as const;
export type ActionOutcome = (typeof ACTION_OUTCOMES)[number];

export type ActionEnd =
  | { readonly outcome: "done" }
  | { readonly outcome: "refused" | "failed" | "unknown"; readonly reason: string };

/** How a read ended: done, or failed with why; a read is never refused, and acts on nothing. */
export const READ_OUTCOMES = ["done", "failed"] as const;

export type ReadEnd =
  | { readonly outcome: "done" }
  | { readonly outcome: "failed"; readonly reason: string };

/** A text as the log keeps it: its length in UTF-8 bytes and the SHA-256 of those bytes. */
export interface TextDigest {
  readonly length: number;
  readonly sha256: string;
}

/** `text` as the log keeps it, never the text itself. */
export function textDigest(text: string, sha256: Sha256): TextDigest {
  return { length: new TextEncoder().encode(text).length, sha256: sha256(text) };
}

/** What each tool was given, beyond its target and agent; text only as its digest. */
export type ToolCall =
  | { readonly tool: "send_prompt"; readonly text: TextDigest }
  | { readonly tool: "stop_agent" }
  | {
      readonly tool: "answer_permission";
      readonly request: string | null;
      readonly decision: "allow" | "deny";
      readonly message?: TextDigest;
    };

/** When a call ended, by the foreman's clock, who made it, and its role. */
interface Called {
  readonly at: Date;
  readonly identity: CallerIdentity | LoggedIdentity;
  readonly role: Role;
}

/** A read's call: its tool and how it ended, given nothing. */
export type ReadAction = Called & { readonly tool: ReadTool } & ReadEnd;

/** A call of a tool that acts: on which target and agent, what it was given, how it ended. */
export type ActingAction = Called & {
  readonly target: string | null;
  readonly agent: string | null;
} & ToolCall &
  ActionEnd;

/**
 * One call. A target, agent, request or login that is not of its form is null, and a reason that
 * is not a `SENTENCE` is `UNRECORDED_REASON`: each field is written as given only once it meets
 * the reader's rule. A `SENTENCE` is still any printable ASCII: that a reason is fffactory's own
 * words is the caller's to keep.
 */
export type ForemanAction = ReadAction | ActingAction;

/** An agent's or a request's ID as a line may carry it: printable ASCII, no blanks, bounded. */
const isIdentifier = (value: unknown): value is string =>
  typeof value === "string" && isRequestId(value);

const isTarget = (value: unknown): value is string =>
  typeof value === "string" && parseHostKey(value).ok;

const isLoginField = (value: unknown): value is string =>
  typeof value === "string" && isLogin(value);

const recordedReason = (reason: unknown): string =>
  typeof reason === "string" && SENTENCE.test(reason) ? reason : UNRECORDED_REASON;

/**
 * A text's digest held to the reader's rule (`readDigest`): a byte count and a lowercase SHA-256,
 * or it throws, so no line is built with either as given.
 */
const digestOf = (digest: unknown, path: string): TextDigest => readDigest(digest, path);

/**
 * `at` as `Date.prototype.toISOString` writes it, whatever the caller passed: a value that is not
 * a `Date` throws a TypeError and an invalid `Date` a RangeError, so no line is built for either.
 */
const writtenTime = (at: Date): string => Date.prototype.toISOString.call(at);

/** Every field a call may carry, each read once, whatever its tool, so a check and its write agree. */
interface ActionFields {
  readonly at: Date;
  readonly identity: CallerIdentity | LoggedIdentity;
  readonly role: Role;
  readonly tool: ForemanTool;
  readonly target: string | null;
  readonly agent: string | null;
  readonly outcome: ActionOutcome;
  readonly reason?: string;
  readonly text?: TextDigest;
  readonly request?: string | null;
  readonly decision?: "allow" | "deny";
  readonly message?: TextDigest;
}

/** What a tool that acts was given, field by field, so nothing else of a call reaches the line. */
function callFields(
  tool: ActingTool,
  {
    text,
    request,
    decision,
    message,
  }: Pick<ActionFields, "text" | "request" | "decision" | "message">,
): Record<string, unknown> {
  switch (tool) {
    case "send_prompt":
      return { text: digestOf(text, "text") };
    case "stop_agent":
      return {};
    case "answer_permission":
      return {
        request: isIdentifier(request) ? request : null,
        decision,
        ...(message === undefined ? {} : { message: digestOf(message, "message") }),
      };
  }
}

/**
 * One line of the log: its fields in order, built field by field, each read from `action` once
 * and held to `parseForemanAction`'s rule, so what is checked is what is written, with one final
 * newline. A read's line carries no target, agent or arguments: a read is given none. Throws,
 * building no line, when `at` is not a valid `Date` or a text's digest is not a byte count and a
 * lowercase SHA-256.
 */
export function foremanActionLine(action: ForemanAction): string {
  const fields = action as ActionFields;
  const { at, identity, role, tool, outcome, reason } = fields;
  const { kind, login } = identity;
  const read = isReadTool(tool);
  const { target, agent, text, request, decision, message } = read
    ? ({} as Partial<ActionFields>)
    : fields;
  const document = {
    protocol_version: ACTION_LOG_VERSION,
    at: writtenTime(at),
    identity: { kind, login: isLoginField(login) ? login : null },
    role,
    tool,
    ...(read
      ? {}
      : {
          target: isTarget(target) ? target : null,
          agent: isIdentifier(agent) ? agent : null,
        }),
    outcome,
    ...(outcome === "done" ? {} : { reason: recordedReason(reason) }),
    ...(read ? {} : callFields(tool, { text, request, decision, message })),
  };
  return `${JSON.stringify(document)}\n`;
}

function readDigest(value: unknown, path: string): TextDigest {
  const fields = record(value, path);
  const length = fields.length;
  if (!Number.isSafeInteger(length) || (length as number) < 0)
    throw new Invalid(`${path}.length must be a byte count`);
  return { length: length as number, sha256: sha256Field(fields.sha256, `${path}.sha256`) };
}

function readNullable(
  value: unknown,
  path: string,
  valid: (value: string | null) => boolean,
): string | null {
  if (value === null) return null;
  if (typeof value !== "string" || !valid(value)) throw new Invalid(`${path} is malformed`);
  return value;
}

function readAnswer(document: Fields): ToolCall {
  const tool = "answer_permission";
  const request = readNullable(document.request, "request", isIdentifier);
  const decision = oneOf(document.decision, "decision", ["allow", "deny"] as const);
  if (document.message === undefined) return { tool, request, decision };
  return { tool, request, decision, message: readDigest(document.message, "message") };
}

function readCall(document: Fields, tool: ActingTool): ToolCall {
  switch (tool) {
    case "send_prompt":
      return { tool, text: readDigest(document.text, "text") };
    case "stop_agent":
      return { tool };
    case "answer_permission":
      return readAnswer(document);
  }
}

/** How a call ended, its outcome one of `outcomes`: a read's or a tool's that acts. */
function readEnd(document: Fields, outcomes: readonly ActionOutcome[]): ActionEnd {
  const outcome = oneOf(document.outcome, "outcome", outcomes);
  if (outcome === "done") return { outcome };
  return { outcome, reason: string(document.reason, "reason", SENTENCE) };
}

function readAction(document: Fields): ForemanAction {
  const identity = record(document.identity, "identity");
  const called: Called = {
    at: new Date(isoTime(document.at, "at")),
    identity: {
      kind: oneOf(identity.kind, "identity.kind", IDENTITY_KINDS),
      login: readNullable(identity.login, "identity.login", isLoginField),
    },
    role: oneOf(document.role, "role", ROLES),
  };
  const tool = oneOf(document.tool, "tool", FOREMAN_TOOL_NAMES);
  if (isReadTool(tool))
    return { ...called, tool, ...readEnd(document, READ_OUTCOMES) } as ReadAction;
  return {
    ...called,
    target: readNullable(document.target, "target", isTarget),
    agent: readNullable(document.agent, "agent", isIdentifier),
    ...readEnd(document, ACTION_OUTCOMES),
    ...readCall(document, tool),
  } as ActingAction;
}

/** Reads one line of the log back. Its problems quote no value. */
export function parseForemanAction(line: string): DocumentParse<ForemanAction> {
  return parseVersioned(line, readAction, ACTION_LOG_VERSION);
}
