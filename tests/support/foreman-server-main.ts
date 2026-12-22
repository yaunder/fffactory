/**
 * The foreman's MCP server as a compiled executable runs it (`tests/host/foreman-server.test.ts`):
 * on loopback at the port its argument names, never a tailnet address, every peer accepted,
 * one target listed with no runs, and every act answered done for the operator alone, until it is
 * killed.
 */
import type { HostKey } from "../../src/domain/instance";
import type { Release } from "../../src/domain/instance";
import { startForemanServer } from "../../src/host/foreman-server";

const port = Number(process.argv[2]);
const runs = [{ key: "builder-1" as HostKey, kind: "listed" as const, runs: [] }];
const started = await startForemanServer({
  reads: {
    runsAcrossWorkers: async () => runs,
    stuckAgents: async () => [],
    dispatchStatus: async () => {
      throw new Error("not read");
    },
    blockedWork: async () => {
      throw new Error("not read");
    },
  },
  acts: {
    act: async (identity) =>
      identity.login === "operator@example.com"
        ? { outcome: "done", log: { written: true } }
        : { outcome: "refused", reason: "not the operator", log: { written: true } },
  },
  authorize: async () => ({
    ok: true,
    identity: { kind: "tailnet", login: "operator@example.com" },
  }),
  host: "127.0.0.1",
  port,
  release: "0.0.12" as Release,
});
if (!started.ok) {
  process.stderr.write(`${started.reason}\n`);
  process.exit(1);
}
