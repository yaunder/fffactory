/**
 * The foreman's action log as written on its host (`docs/specs/foreman.md` §The action log): each
 * tool's call, reads included, appended as one line, `domain/foreman-action.ts`'s, with its
 * caller's identity and role, to `FOREMAN_ACTIONS` in `factory`'s state directory under the
 * worker's root, as the foreman's service, `factory`. A line it cannot build (a time or a text
 * digest the reader would refuse), cannot write, or writes only part of, is said in fffactory's
 * words, never thrown, so the caller reports it and never undoes what the call did or fails a read.
 */
import { createHash } from "node:crypto";
import { mkdir, open } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  type ForemanAction,
  foremanActionLine,
  type TextDigest,
  textDigest,
} from "../domain/foreman-action";
import { errorCode } from "./failures";
import { FACTORY_STATE } from "./runtime-account";

/** The action log, beside the dispatch lock, in `factory`'s state directory. */
// TODO(re-evaluate when #255 ships): rotate the action log inside the foreman, now that every call is logged
// TODO(re-evaluate when an operator must read the action log off its host): serve it to the operator role
export const FOREMAN_ACTIONS = `${FACTORY_STATE}/foreman-actions.jsonl`;

/** Whether a call's line was written, or why not. */
export type ActionLogWrite =
  | { readonly written: true }
  | { readonly written: false; readonly reason: string };

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

/** A prompt's or a message's text as the log keeps it: its UTF-8 length and SHA-256. */
export const actionTextDigest = (text: string): TextDigest => textDigest(text, sha256);

/** The log as opened for one append: what `appendForemanAction` asks of a `FileHandle`. */
export interface ActionLogFile {
  write(line: string): Promise<{ readonly bytesWritten: number }>;
  datasync(): Promise<void>;
  close(): Promise<void>;
}

/** The log opened for appending, created 0600. */
const openForAppend = (path: string): Promise<ActionLogFile> => open(path, "a", 0o600);

const notWritten = (code: string): ActionLogWrite => ({
  written: false,
  reason: `the action log could not be written (${code})`,
});

/**
 * Appends `action`'s line to the log under `system.root`: its directory created 0700 as the
 * dispatch lock's is, the file 0600, each line one append, written only once every byte of it
 * was. `openLog` is for tests alone. A time that is not one, or a text digest the reader would
 * refuse, builds no line, before anything is created.
 */
export async function appendForemanAction(
  system: {
    readonly root: string;
    readonly openLog?: (path: string) => Promise<ActionLogFile>;
  },
  action: ForemanAction,
): Promise<ActionLogWrite> {
  const path = join(system.root, FOREMAN_ACTIONS);
  let line: string;
  let bytesWritten: number;
  try {
    line = foremanActionLine(action);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const handle = await (system.openLog ?? openForAppend)(path);
    try {
      ({ bytesWritten } = await handle.write(line));
      await handle.datasync();
    } finally {
      await handle.close();
    }
  } catch (error) {
    return notWritten(errorCode(error));
  }
  // TODO(re-evaluate when the action log is read): a short or interrupted write leaves a
  // partial line the next append joins onto; truncate back to the length before the append, or
  // have the reader skip and count each line it cannot read.
  return bytesWritten === Buffer.byteLength(line, "utf8")
    ? { written: true }
    : notWritten("short write");
}
