/** Port: where factory instance documents live. Paths are absolute. */
export interface InstanceStore {
  /** True when `path` names an existing regular file. */
  isFile(path: string): Promise<boolean>;
  /**
   * What is at `path` itself, never following a symbolic link: nothing (`absent`), a regular
   * `file`, or anything else (`other`): a directory, or a symbolic link, dangling or not.
   */
  entryKind(path: string): Promise<"absent" | "file" | "other">;
  /** Reads the document at `path` as UTF-8 text. */
  read(path: string): Promise<string>;
  /**
   * Replaces the document at `path` with `contents`, creating missing parent directories.
   * The replacement is atomic: on failure the previous document, if any, is left intact.
   */
  write(path: string, contents: string): Promise<void>;
  /**
   * Creates the document at `path` with `contents` only while nothing is there: `exists`, and
   * nothing written, when anything is, a symbolic link included, which it never follows. The
   * document appears complete or not at all.
   */
  create(path: string, contents: string): Promise<"created" | "exists">;
}
