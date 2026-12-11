/**
 * `fffactory host dispatch prepare product --json --hold` in its own process, with real signal
 * handling and real output: `cli/interrupts.ts` and the descriptor writers wired to this process
 * as `cli/main.ts` wires them, and its real sleep, over a fake worker whose preparation answers
 * `prepared`. Run from source, `main.ts` reads this machine's own repository manifest, so it
 * never reaches the hold; this does. It prints the document, then holds until it is killed
 * (`tests/cli/host.test.ts`).
 */
import { constants } from "node:os";
import { descriptorOutput } from "../../src/cli/descriptor-lines";
import { interruptible, RETURN_GRACE_MS } from "../../src/cli/interrupts";
import { plainStyle, writer } from "../../src/cli/presentation/style";
import { run } from "../../src/cli/run";
import {
  killRunningTools,
  stopRunningTools,
  stopsGracefully,
} from "../../src/infrastructure/local-tool-probe";
import { harness } from "./cli-harness";
import { fakeWorker, inspection } from "./fake-workers";
import { MemoryInstanceStore } from "./memory-instance-store";

const output = descriptorOutput();
const interrupts = interruptible({
  on: (signal, handler) => process.on(signal, handler),
  off: (signal, handler) => process.off(signal, handler),
  exit: (code) => process.exit(code),
  flushOutput: output.flush,
  cancelOutput: output.cancel,
  signalNumber: (signal) => constants.signals[signal],
  stopRunningTools,
  killRunningTools,
  stopsGracefully,
  err: output.lines(2),
  graceMs: RETURN_GRACE_MS,
});

const worker = fakeWorker(inspection("fff-aaaaaaaa-builder-1"), {
  isRoot: () => false,
  prepareDispatch: async (alias) => ({
    kind: "prepared",
    repository: alias,
    checkout: `/workspace/repos/${alias}`,
    base: "origin/main",
  }),
});
const { context } = harness(
  new MemoryInstanceStore(),
  {},
  { worker, interrupted: interrupts.interrupted, sleep: interrupts.sleep },
);

await interrupts.run(
  () =>
    run(["host", "dispatch", "prepare", "product", "--json", "--hold"], {
      ...context,
      out: writer(output.lines(1), plainStyle),
      err: writer(output.lines(2), plainStyle),
    }),
  { waitsOnInterrupt: false },
);
