import { RUNTIME_ACCOUNT, RUNTIME_PATH } from "../domain/readiness";

/** The runtime account's home: its commands' HOME, and their working directory. */
export const FACTORY_HOME = `/home/${RUNTIME_ACCOUNT}`;

/**
 * fffactory's state directory in the runtime account's own home, created 0700 by whichever writes
 * there first, as `factory`: the dispatch lock and the foreman's action log.
 */
export const FACTORY_STATE = `${FACTORY_HOME}/.local/state/fffactory`;

/**
 * How a command runs as the runtime account: `runuser`, then `env -i` so it gets exactly the
 * environment its agents get (its own tools first) and nothing of root's.
 */
export const AS_FACTORY = [
  "/usr/sbin/runuser",
  "-u",
  RUNTIME_ACCOUNT,
  "--",
  "/usr/bin/env",
  "-i",
  `HOME=${FACTORY_HOME}`,
  `PATH=${RUNTIME_PATH}`,
  "LANG=C.UTF-8",
  "DISABLE_UPDATES=1",
] as const;
