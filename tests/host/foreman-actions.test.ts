/**
 * Appending the foreman's action log (`docs/specs/foreman.md` §The action log): one line per call
 * under the worker's root, the file created 0600 in `factory`'s state directory, created 0700 as
 * the dispatch lock's is; a line that cannot be written is said in fffactory's words and never
 * thrown. Each text is its length and SHA-256 alone, the SHA-256 the text's own. Appends are
 * serialized, rotate before passing the threshold (a small one given through `maxBytes`), keep
 * four rotated files, and a short or interrupted write is truncated back.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type ForemanAction, parseForemanAction } from "../../src/domain/foreman-action";
import {
  ACTION_LOG_KEPT,
  ACTION_LOG_MAX_BYTES,
  type ActionLogFile,
  actionTextDigest,
  appendForemanAction,
  FOREMAN_ACTIONS,
} from "../../src/host/foreman-actions";

const SECRET = "secret-ish";
const SECRET_SHA256 = "4f3829906cd1d82240168c925d609979e3d0e517e4c15aa8fa309313e02bf534";

const sent: ForemanAction = {
  at: new Date("2026-12-22T10:00:00.000Z"),
  identity: { kind: "tailnet", login: "operator@example.com" },
  role: "operator",
  tool: "send_prompt",
  target: "builder-1",
  agent: "0f7d2b1c-9a4e-4c1b-8d3e-2a6f5b7c8d9e",
  outcome: "done",
  text: actionTextDigest(SECRET),
};

const refused: ForemanAction = {
  at: new Date("2026-12-22T10:01:00.000Z"),
  identity: { kind: "tailnet", login: "operator@example.com" },
  role: "operator",
  tool: "stop_agent",
  target: "builder-1",
  agent: "not-listed",
  outcome: "refused",
  reason: "agent not-listed is not listed on builder-1",
};

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "fffactory-foreman-actions-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const logPath = () => join(root, FOREMAN_ACTIONS);
const lines = async () => (await readFile(logPath(), "utf8")).split("\n").slice(0, -1);
const rotated = (n: number) => `${logPath()}.${n}`;

/** The `n`th of a run of reads, told apart by its time. */
const readAt = (n: number): ForemanAction => ({
  at: new Date(Date.UTC(2026, 11, 22, 10, 0, n)),
  identity: { kind: "tailnet", login: "reader@example.com" },
  role: "reader",
  tool: "stuck_agents",
  outcome: "done",
});

/** One read's line as the log holds it, its newline included. */
const lineOf = async (action: ForemanAction): Promise<string> => {
  const scratch = await mkdtemp(join(tmpdir(), "fffactory-foreman-line-"));
  try {
    await appendForemanAction({ root: scratch }, action);
    return await readFile(join(scratch, FOREMAN_ACTIONS), "utf8");
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
};

/** The log opened for real, each write passed through `write` first. */
const throughLog =
  (
    write: (
      handle: Awaited<ReturnType<typeof open>>,
      line: string,
    ) => Promise<{ readonly bytesWritten: number }>,
  ) =>
  async (path: string): Promise<ActionLogFile> => {
    const handle = await open(path, "a", 0o600);
    return {
      write: (line) => write(handle, line),
      datasync: () => handle.datasync(),
      stat: () => handle.stat(),
      truncate: (length) => handle.truncate(length),
      close: () => handle.close(),
    };
  };

describe("the action log (foreman §The action log)", () => {
  test("is the file beside the dispatch lock in factory's state directory", () => {
    expect(FOREMAN_ACTIONS).toBe("/home/factory/.local/state/fffactory/foreman-actions.jsonl");
  });

  test("a text is its UTF-8 length and its own SHA-256", () => {
    expect(actionTextDigest(SECRET)).toEqual({ length: 10, sha256: SECRET_SHA256 });
    expect(actionTextDigest("héllo").length).toBe(6);
  });

  test("each call appends one line, read back exactly, refused calls included", async () => {
    expect(await appendForemanAction({ root }, sent)).toEqual({ written: true });
    expect(await appendForemanAction({ root }, refused)).toEqual({ written: true });
    const written = await lines();
    expect(written.map((line) => parseForemanAction(line))).toEqual([
      { ok: true, document: sent },
      { ok: true, document: refused },
    ]);
    expect(await readFile(logPath(), "utf8")).not.toContain(SECRET);
  });

  test("creates the file 0600 and its directory 0700 when missing", async () => {
    await appendForemanAction({ root }, sent);
    expect((await stat(logPath())).mode & 0o777).toBe(0o600);
    expect((await stat(dirname(logPath()))).mode & 0o777).toBe(0o700);
  });

  test("appends to a log already there, never replacing it", async () => {
    await mkdir(dirname(logPath()), { recursive: true });
    await writeFile(logPath(), "an earlier line\n");
    await appendForemanAction({ root }, sent);
    expect((await readFile(logPath(), "utf8")).startsWith("an earlier line\n")).toBe(true);
    expect(await lines()).toHaveLength(2);
  });

  test("a line it cannot write is said with the system's code, never thrown", async () => {
    await mkdir(logPath(), { recursive: true });
    expect(await appendForemanAction({ root }, sent)).toEqual({
      written: false,
      reason: "the action log could not be written (EISDIR)",
    });
  });

  test("a short write is said, never taken for a line written, and truncated back", async () => {
    await appendForemanAction({ root }, refused);
    const before = await readFile(logPath(), "utf8");
    const shortWrite = {
      root,
      openLog: throughLog((handle, line) => handle.write(line.slice(0, 10))),
    };
    expect(await appendForemanAction(shortWrite, sent)).toEqual({
      written: false,
      reason: "the action log could not be written (short write)",
    });
    expect(await readFile(logPath(), "utf8")).toBe(before);
    await appendForemanAction({ root }, sent);
    expect((await lines()).map((line) => parseForemanAction(line).ok)).toEqual([true, true]);
  });

  test("a write that fails part way is said with its code and truncated back", async () => {
    await appendForemanAction({ root }, refused);
    const before = await readFile(logPath(), "utf8");
    const interrupted = {
      root,
      openLog: throughLog(async (handle, line) => {
        await handle.write(line.slice(0, 10));
        throw Object.assign(new Error("no space left on /dev/xvda1"), { code: "ENOSPC" });
      }),
    };
    expect(await appendForemanAction(interrupted, sent)).toEqual({
      written: false,
      reason: "the action log could not be written (ENOSPC)",
    });
    expect(await readFile(logPath(), "utf8")).toBe(before);
  });

  test("a flush that fails is said and the line taken back, so the log holds none unsaid", async () => {
    await appendForemanAction({ root }, refused);
    const before = await readFile(logPath(), "utf8");
    const unflushed = {
      root,
      openLog: async (path: string): Promise<ActionLogFile> => {
        const file = await throughLog((handle, line) => handle.write(line))(path);
        return {
          ...file,
          datasync: () => Promise.reject(Object.assign(new Error("flush"), { code: "EIO" })),
        };
      },
    };
    expect(await appendForemanAction(unflushed, sent)).toEqual({
      written: false,
      reason: "the action log could not be written (EIO)",
    });
    expect(await readFile(logPath(), "utf8")).toBe(before);
  });

  test("a truncation that fails is not said apart: the write's own reason is", async () => {
    const untruncated = {
      root,
      openLog: async (path: string): Promise<ActionLogFile> => {
        const file = await throughLog((handle, line) => handle.write(line.slice(0, 10)))(path);
        return {
          ...file,
          truncate: () => Promise.reject(Object.assign(new Error("truncate"), { code: "EIO" })),
        };
      },
    };
    expect(await appendForemanAction(untruncated, sent)).toEqual({
      written: false,
      reason: "the action log could not be written (short write)",
    });
  });

  test("a close that fails is not said apart: a line written and flushed is written", async () => {
    const unclosed = (write: Parameters<typeof throughLog>[0]) => ({
      root,
      openLog: async (path: string): Promise<ActionLogFile> => {
        const file = await throughLog(write)(path);
        return {
          ...file,
          close: async () => {
            await file.close();
            throw Object.assign(new Error("close"), { code: "EIO" });
          },
        };
      },
    });
    expect(
      await appendForemanAction(
        unclosed((handle, line) => handle.write(line)),
        sent,
      ),
    ).toEqual({ written: true });
    expect(await lines()).toHaveLength(1);
    expect(
      await appendForemanAction(
        unclosed((handle, line) => handle.write(line.slice(0, 10))),
        sent,
      ),
    ).toEqual({ written: false, reason: "the action log could not be written (short write)" });
    expect(await lines()).toHaveLength(1);
  });

  test("a log it cannot look at is said with the system's code", async () => {
    await mkdir(dirname(logPath()), { recursive: true });
    await symlink(logPath(), logPath());
    expect(await appendForemanAction({ root }, sent)).toEqual({
      written: false,
      reason: "the action log could not be written (ELOOP)",
    });
  });

  test("a time that is not one is said the same way, writing nothing", async () => {
    const unread = { ...sent, at: new Date(Number.NaN) };
    expect(await appendForemanAction({ root }, unread)).toEqual({
      written: false,
      reason: "the action log could not be written (unexpected error)",
    });
    expect(await readFile(logPath(), "utf8").catch((error) => error.code)).toBe("ENOENT");
  });

  test("a text digest the reader would refuse is said the same way, writing nothing", async () => {
    const unread = { ...sent, text: { length: 10, sha256: SECRET_SHA256.toUpperCase() } };
    expect(await appendForemanAction({ root }, unread)).toEqual({
      written: false,
      reason: "the action log could not be written (unexpected error)",
    });
    expect(await readFile(logPath(), "utf8").catch((error) => error.code)).toBe("ENOENT");
  });

  test("a directory it cannot create is said the same way", async () => {
    await mkdir(join(root, "home/factory/.local"), { recursive: true });
    await writeFile(join(root, "home/factory/.local/state"), "");
    expect(await appendForemanAction({ root }, sent)).toEqual({
      written: false,
      reason: "the action log could not be written (ENOTDIR)",
    });
  });
});

describe("the action log rotates (foreman §The action log)", () => {
  test("past 10 MiB, keeping four rotated files", () => {
    expect(ACTION_LOG_MAX_BYTES).toBe(10 * 1024 * 1024);
    expect(ACTION_LOG_KEPT).toBe(4);
  });

  test("an append that would pass the threshold leaves the old content in .1 and the new line alone", async () => {
    const first = await lineOf(readAt(1));
    const maxBytes = Buffer.byteLength(first) + 1;
    await appendForemanAction({ root, maxBytes }, readAt(1));
    expect(await appendForemanAction({ root, maxBytes }, readAt(2))).toEqual({ written: true });
    expect(await readFile(rotated(1), "utf8")).toBe(first);
    expect(await readFile(logPath(), "utf8")).toBe(await lineOf(readAt(2)));
  });

  test("an append that reaches the threshold exactly is not rotated", async () => {
    const maxBytes = 2 * Buffer.byteLength(await lineOf(readAt(1)));
    await appendForemanAction({ root, maxBytes }, readAt(1));
    await appendForemanAction({ root, maxBytes }, readAt(2));
    expect(await lines()).toHaveLength(2);
    expect(await readFile(rotated(1), "utf8").catch((error) => error.code)).toBe("ENOENT");
    await appendForemanAction({ root, maxBytes }, readAt(3));
    expect(await lines()).toHaveLength(1);
    expect((await readFile(rotated(1), "utf8")).split("\n")).toHaveLength(3);
  });

  test("a line longer than the threshold goes into an empty file, never rotating it", async () => {
    expect(await appendForemanAction({ root, maxBytes: 1 }, readAt(1))).toEqual({ written: true });
    expect(await readdir(dirname(logPath()))).toEqual(["foreman-actions.jsonl"]);
  });

  test("keeps four rotated files, the oldest dropped", async () => {
    for (let n = 1; n <= 7; n++) await appendForemanAction({ root, maxBytes: 1 }, readAt(n));
    expect(await readFile(logPath(), "utf8")).toBe(await lineOf(readAt(7)));
    for (let k = 1; k <= 4; k++) {
      expect(await readFile(rotated(k), "utf8")).toBe(await lineOf(readAt(7 - k)));
    }
    expect((await readdir(dirname(logPath()))).sort()).toEqual([
      "foreman-actions.jsonl",
      "foreman-actions.jsonl.1",
      "foreman-actions.jsonl.2",
      "foreman-actions.jsonl.3",
      "foreman-actions.jsonl.4",
    ]);
  });

  test("keeps every file 0600 and the directory 0700", async () => {
    for (let n = 1; n <= 6; n++) await appendForemanAction({ root, maxBytes: 1 }, readAt(n));
    for (const path of [logPath(), rotated(1), rotated(2), rotated(3), rotated(4)]) {
      expect((await stat(path)).mode & 0o777).toBe(0o600);
    }
    expect((await stat(dirname(logPath()))).mode & 0o777).toBe(0o700);
  });

  test("a rotation that cannot be made is said with its code, appending nothing", async () => {
    await appendForemanAction({ root, maxBytes: 1 }, readAt(1));
    await mkdir(join(rotated(4), "held"), { recursive: true });
    const before = await readFile(logPath(), "utf8");
    expect(await appendForemanAction({ root, maxBytes: 1 }, readAt(2))).toEqual({
      written: false,
      reason: "the action log could not be written (EISDIR)",
    });
    expect(await readFile(logPath(), "utf8")).toBe(before);
  });

  test("concurrent appends never interleave, each rotation between whole lines", async () => {
    const maxBytes = 3 * Buffer.byteLength(await lineOf(readAt(1)));
    const halves = throughLog(async (handle, line) => {
      const middle = Math.floor(line.length / 2);
      const head = await handle.write(line.slice(0, middle));
      await new Promise((resolve) => setTimeout(resolve, 1));
      const tail = await handle.write(line.slice(middle));
      return { bytesWritten: head.bytesWritten + tail.bytesWritten };
    });
    const calls = Array.from({ length: 30 }, (_, n) => readAt(n));
    const answers = await Promise.all(
      calls.map((action) => appendForemanAction({ root, maxBytes, openLog: halves }, action)),
    );
    expect(answers.every((answer) => answer.written)).toBe(true);
    const kept: string[] = [];
    for (const path of [rotated(4), rotated(3), rotated(2), rotated(1), logPath()]) {
      kept.push(...(await readFile(path, "utf8")).split("\n").slice(0, -1));
    }
    expect(kept.map((line) => parseForemanAction(line))).toEqual(
      calls.slice(-15).map((document) => ({ ok: true, document })),
    );
  });
});
