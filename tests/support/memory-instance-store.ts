import type { InstanceStore } from "../../src/application/instance-store";

/**
 * In-memory InstanceStore keyed by absolute path. A path in `others` holds what is not a regular
 * file: a directory, or a symbolic link, dangling unless `files` gives the text read through it.
 */
export class MemoryInstanceStore implements InstanceStore {
  readonly reads: string[] = [];
  readonly writes: string[] = [];
  readonly others = new Set<string>();

  constructor(readonly files: Record<string, string> = {}) {}

  async isFile(path: string): Promise<boolean> {
    return path in this.files;
  }

  async entryKind(path: string): Promise<"absent" | "file" | "other"> {
    if (this.others.has(path)) return "other";
    return path in this.files ? "file" : "absent";
  }

  async read(path: string): Promise<string> {
    this.reads.push(path);
    const contents = this.files[path];
    if (contents === undefined) throw new Error(`no such file: ${path}`);
    return contents;
  }

  async write(path: string, contents: string): Promise<void> {
    this.writes.push(path);
    this.files[path] = contents;
  }

  /** Create-only: records the path in `writes` only when it created the document. */
  async create(path: string, contents: string): Promise<"created" | "exists"> {
    if (path in this.files || this.others.has(path)) return "exists";
    this.writes.push(path);
    this.files[path] = contents;
    return "created";
  }
}
