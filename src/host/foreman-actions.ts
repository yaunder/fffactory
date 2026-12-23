/**
 * The foreman's action log as written on its host (`docs/specs/foreman.md` §The action log): each
 * tool's call, reads included, appended as one line, `domain/foreman-action.ts`'s, with its
 * caller's identity and role, to `FOREMAN_ACTIONS` in `factory`'s state directory under the
 * worker's root, as the foreman's service, `factory`. Appends are serialized in one in-process
 * queue, and the log rotates before an append would take it past `ACTION_LOG_MAX_BYTES`, keeping
 * `ACTION_LOG_KEPT` rotated files. A line it cannot build (a time or a text digest the reader
 * would refuse), cannot write, or writes only part of, is said in fffactory's words, never thrown,
 * so the caller reports it and never undoes what the call did or fails a read; a line written only
 * in part, or not flushed, is truncated away first.
 */
import { createHash } from "node:crypto";
import { mkdir, open, rename, stat, unlink } from "node:fs/promises";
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
// TODO(re-evaluate when an operator must read the action log off its host): serve it to the operator role
export const FOREMAN_ACTIONS = `${FACTORY_STATE}/foreman-actions.jsonl`;

/** The size past which no append takes the log: it rotates first. */
export const ACTION_LOG_MAX_BYTES = 10 * 1024 * 1024;

/** The rotated files kept, `.1` the newest, so the log and they hold at most 50 MiB. */
export const ACTION_LOG_KEPT = 4;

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
  stat(): Promise<{ readonly size: number }>;
  truncate(length: number): Promise<void>;
  close(): Promise<void>;
}

/** The log opened for appending, created 0600. */
const openForAppend = (path: string): Promise<ActionLogFile> => open(path, "a", 0o600);

const notWritten = (code: string): ActionLogWrite => ({
  written: false,
  reason: `the action log could not be written (${code})`,
});

const isMissing = (error: unknown): boolean =>
  (error as NodeJS.ErrnoException | null)?.code === "ENOENT";

/** Ignores a file already missing; anything else is thrown. */
const unlessMissing = (step: Promise<void>): Promise<void> =>
  step.catch((error) => {
    if (!isMissing(error)) throw error;
  });

/** The log's size, 0 while there is none. */
const sizeOf = (path: string): Promise<number> =>
  stat(path).then(
    ({ size }) => size,
    (error) => {
      if (isMissing(error)) return 0;
      throw error;
    },
  );

/**
 * Rotates the log: the oldest kept file deleted, each other moved one older, the log to `.1`, each
 * a rename in its directory, so every file keeps its mode. A step that fails stops it, thrown.
 */
async function rotate(path: string): Promise<void> {
  await unlessMissing(unlink(`${path}.${ACTION_LOG_KEPT}`));
  for (let n = ACTION_LOG_KEPT - 1; n >= 1; n--) {
    await unlessMissing(rename(`${path}.${n}`, `${path}.${n + 1}`));
  }
  await rename(path, `${path}.1`);
}

/** Where the log is appended: the worker's root, and for tests alone how it is opened and rotated. */
export interface ActionLogSystem {
  readonly root: string;
  readonly openLog?: (path: string) => Promise<ActionLogFile>;
  readonly maxBytes?: number;
}

/** The tail of the one queue every append waits its turn in. */
let queue: Promise<unknown> = Promise.resolve();

/** Runs `task` once every append queued before it has ended, however it ended. */
function serialized<T>(task: () => Promise<T>): Promise<T> {
  const turn = queue.then(task, task);
  queue = turn;
  return turn;
}

/**
 * Appends `action`'s line to the log under `system.root`, after every append queued before it: its
 * directory created 0700 as the dispatch lock's is, the file 0600, rotated first when the line
 * would take a log already holding any past `maxBytes`, each line one append, written only once
 * every byte of it was and flushed. A write short, failing or not flushed truncates the log back
 * to its length before the append. `openLog` and `maxBytes` are for tests alone. A time that is not
 * one, or a text digest the reader would refuse, builds no line, before anything is created.
 */
export function appendForemanAction(
  system: ActionLogSystem,
  action: ForemanAction,
): Promise<ActionLogWrite> {
  return serialized(() => append(system, action));
}

async function append(system: ActionLogSystem, action: ForemanAction): Promise<ActionLogWrite> {
  const path = join(system.root, FOREMAN_ACTIONS);
  try {
    const line = foremanActionLine(action);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const size = await sizeOf(path);
    const maxBytes = system.maxBytes ?? ACTION_LOG_MAX_BYTES;
    if (size > 0 && size + Buffer.byteLength(line, "utf8") > maxBytes) await rotate(path);
    const handle = await (system.openLog ?? openForAppend)(path);
    try {
      const before = (await handle.stat()).size;
      const failure = await writeWhole(handle, line);
      if (failure === undefined) return { written: true };
      // A partial line would join the next one, and a line not flushed is one the answer denies.
      // TODO(re-evaluate when the action log is read): the foreman dying mid-append still leaves a
      // partial last line; have the reader skip and count each line it cannot read.
      await handle.truncate(before).catch(() => undefined);
      return notWritten(failure);
    } finally {
      // The line is decided once flushed or truncated back: a close failing changes neither.
      await handle.close().catch(() => undefined);
    }
  } catch (error) {
    return notWritten(errorCode(error));
  }
}

/** Writes `line` whole and flushes it: undefined once done, else why not. */
async function writeWhole(handle: ActionLogFile, line: string): Promise<string | undefined> {
  try {
    const { bytesWritten } = await handle.write(line);
    if (bytesWritten !== Buffer.byteLength(line, "utf8")) return "short write";
    await handle.datasync();
    return undefined;
  } catch (error) {
    return errorCode(error);
  }
}
