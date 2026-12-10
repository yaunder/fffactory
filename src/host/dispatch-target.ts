/**
 * One dispatch target as the foreman reaches it over the tailnet (`docs/specs/execution-backend.md`
 * §Reading a remote target): a narrow driven port the foreman owns, beside the worker-local
 * `ExecutionBackend`, not an `application/` port, since the foreman runs on a host as `fffactory
 * host foreman …`. It reads the target's runs; phase 5 adds `startRun`. Its answers are in
 * fffactory's states and words, never the backend's own.
 */
import type { WorkerRuns } from "../domain/run";

export interface DispatchTarget {
  /**
   * The target's runs, in fffactory's states, each with whether dispatch launched it, the work and
   * lane it was launched for when its backend reports them, and, for one in `needs_input`, what
   * it waits on (`waiting`). Unknown, with fffactory's reason, when any of it cannot be read:
   * never an empty list in its place.
   */
  runs(): Promise<WorkerRuns>;
}
