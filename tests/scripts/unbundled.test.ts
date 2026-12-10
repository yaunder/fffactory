/**
 * Every compilation of the CLI leaves out `scripts/unbundled.ts`'s `UNBUNDLED`
 * (docs/specs/release.md): bundling fastmcp's schema converter's optional peers fails, since
 * they are not installed. `scripts/build.ts` is not the only code that compiles the CLI: the
 * bootstrap fixtures (`tests/support/bootstrap-fixtures-main.ts`, run only by CI's container
 * job) and the foreman server's test compile it too, so each `Bun.build` of `src/cli/main.ts`
 * is checked here, where `just check-all` sees it.
 */
import { describe, expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "../..");
const SEARCHED = ["scripts", "tests"];

async function typescriptFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
    .map((entry) => join(entry.parentPath, entry.name));
}

/** Each `Bun.build({ … })` call's argument text, by balanced braces. */
function buildCalls(source: string): string[] {
  const calls: string[] = [];
  for (
    let at = source.indexOf("Bun.build({");
    at !== -1;
    at = source.indexOf("Bun.build({", at + 1)
  ) {
    const open = at + "Bun.build(".length;
    let depth = 0;
    for (let index = open; index < source.length; index++) {
      if (source[index] === "{") depth++;
      else if (source[index] === "}" && --depth === 0) {
        calls.push(source.slice(open, index + 1));
        break;
      }
    }
  }
  return calls;
}

describe("compiling the CLI", () => {
  test("every compilation of src/cli/main.ts leaves out UNBUNDLED", async () => {
    const files = (
      await Promise.all(SEARCHED.map((name) => typescriptFiles(join(ROOT, name))))
    ).flat();
    const compiled: string[] = [];
    const missing: string[] = [];
    for (const file of files) {
      const calls = buildCalls(await readFile(file, "utf8")).filter(
        (call) => call.includes("compile:") && call.includes("src/cli/main.ts"),
      );
      for (const call of calls) {
        compiled.push(relative(ROOT, file));
        if (!call.includes("external: [...UNBUNDLED]")) missing.push(relative(ROOT, file));
      }
    }
    expect(compiled).toContain("scripts/build.ts");
    expect(compiled).toContain("tests/support/bootstrap-fixtures-main.ts");
    expect(missing).toEqual([]);
  });
});
