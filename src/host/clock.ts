/**
 * The host's clock for deadlines: the foreman's reads and the remote adapter's calls each end
 * within one, and tests give one they expire themselves.
 */

/** A deadline: `expired` settles once its time has passed, unless cancelled first. */
export interface Deadline {
  readonly expired: Promise<void>;
  cancel(): void;
}

/** A clock: a deadline `ms` from now. */
export type Clock = (ms: number) => Deadline;

export const systemClock: Clock = (ms) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  return { expired, cancel: () => clearTimeout(timer) };
};
