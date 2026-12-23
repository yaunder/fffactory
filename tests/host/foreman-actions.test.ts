/**
 * Appending the foreman's action log (`docs/specs/foreman.md` §The action log): one line per call
 * under the worker's root, the file created 0600 in `factory`'s state directory, created 0700 as
 * the dispatch lock's is; a line that cannot be written is said in fffactory's words and never
 * thrown. Each text is its length and SHA-256 alone, the SHA-256 the text's own.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, open, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type ForemanAction, parseForemanAction } from "../../src/domain/foreman-action";
import {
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

  test("a short write is said, never taken for a line written", async () => {
    const shortWrite = {
      root,
      openLog: async (path: string) => {
        const handle = await open(path, "a", 0o600);
        return {
          write: async (line: string) => {
            const { bytesWritten } = await handle.write(line.slice(0, 10));
            return { bytesWritten };
          },
          datasync: () => handle.datasync(),
          close: () => handle.close(),
        };
      },
    };
    expect(await appendForemanAction(shortWrite, sent)).toEqual({
      written: false,
      reason: "the action log could not be written (short write)",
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
