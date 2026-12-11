/**
 * A fake `DispatchTarget` for the foreman's reads: its runs as a test answers them, and a launch
 * and a preparation it never makes, so a read that asked for either would fail loudly.
 */
import type { WorkerRuns } from "../../src/domain/run";
import type { DispatchTarget } from "../../src/host/dispatch-target";

/** The target whose runs `runs` answers, and which starts nothing. */
export const readTarget = (runs: () => Promise<WorkerRuns>): DispatchTarget => ({
  runs,
  startRun: async () => {
    throw new Error("a read started a run");
  },
  prepare: async () => {
    throw new Error("a read prepared a checkout");
  },
});
