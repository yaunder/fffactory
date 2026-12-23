/**
 * The foreman's MCP server as a compiled executable runs it (`tests/host/foreman-server.test.ts`):
 * on loopback at the port its argument names, never a tailnet address, every peer accepted,
 * one target listed with no runs, and every act answered done for the operator alone, and, given
 * a second port, a public listener on 127.0.0.2 with fastmcp's `GoogleProvider`, its client
 * secret a placeholder, until it is killed.
 */
import type { ConfiguredPublic } from "../../src/domain/foreman";
import type { HostKey, Release, SecretReference } from "../../src/domain/instance";
import { SecretMaterial } from "../../src/domain/secrets";
import type { ForemanActs } from "../../src/host/foreman-acts";
import { type ReadLog, type ServerStart, startForemanServer } from "../../src/host/foreman-server";
import { googleSignIn, googleWorkspaceAuthorization } from "../../src/host/google-identity";

const [port, publicPort] = process.argv.slice(2).map(Number);
const runs = [{ key: "builder-1" as HostKey, kind: "listed" as const, runs: [] }];
const reads = {
  runsAcrossWorkers: async () => runs,
  stuckAgents: async () => [],
  dispatchStatus: async () => {
    throw new Error("not read");
  },
  blockedWork: async () => {
    throw new Error("not read");
  },
};
/** Every read's line kept nowhere, said written. */
const log: ReadLog = { now: () => new Date(), append: async () => ({ written: true }) };
const acts: ForemanActs = {
  act: async ({ identity }) =>
    identity.login === "operator@example.com"
      ? { outcome: "done", log: { written: true } }
      : { outcome: "refused", reason: "not the operator", log: { written: true } },
};
const PUBLIC: ConfiguredPublic = {
  domain_name: "foreman.clientco.com",
  identity: {
    kind: "google_workspace",
    hosted_domain: "clientco.com",
    client_id: "1234-abc.apps.googleusercontent.com",
    client_secret_secret:
      "arn:aws:secretsmanager:eu-west-2:123456789012:secret:fff-aaaa1111/foreman-google-client-AbCdEf" as SecretReference,
  },
};

function exitUnless(started: ServerStart): void {
  if (started.ok) return;
  process.stderr.write(`${started.reason}\n`);
  process.exit(1);
}

exitUnless(
  await startForemanServer({
    reads,
    acts,
    log,
    authorize: async () => ({
      ok: true,
      identity: { kind: "tailnet", login: "operator@example.com" },
    }),
    operators: ["operator@example.com"],
    host: "127.0.0.1",
    port: port ?? 0,
    release: "0.0.12" as Release,
  }),
);
if (publicPort !== undefined) {
  const signIn = await googleSignIn(PUBLIC, new SecretMaterial("GOCSPX-not-a-real-secret"));
  exitUnless(
    await startForemanServer({
      reads,
      acts,
      log,
      authorize: googleWorkspaceAuthorization(signIn.sessions, "clientco.com"),
      operators: ["operator@example.com"],
      host: "127.0.0.2",
      port: publicPort,
      release: "0.0.12" as Release,
      signIn: signIn.provider,
    }),
  );
}
