/**
 * Files written whole or not at all, 0644 in a 0755 directory, so any account can read them and
 * only their writer change them: root's an install step writes outside the runtime account's home,
 * and `factory`'s record of the foreman's last tick in its state directory.
 */
import { randomUUID } from "node:crypto";
import { chmod, mkdir, open, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";

/** Writes `text` to `path` whole or not at all, readable by all, in a 0755 directory. */
export async function writeReadableFile(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o755 });
  await chmod(dirname(path), 0o755);
  const staging = `${path}.${randomUUID()}.tmp`;
  try {
    const handle = await open(staging, "wx", 0o644);
    try {
      await handle.chmod(0o644);
      await handle.writeFile(text);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(staging, path);
  } finally {
    await rm(staging, { force: true });
  }
}
