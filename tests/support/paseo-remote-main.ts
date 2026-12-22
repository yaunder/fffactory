/**
 * The remote Paseo adapter as a compiled executable runs it (`tests/host/paseo-remote.test.ts`):
 * reads `{url, password, stop?}` as JSON from standard input, the password never an argument, and
 * prints as JSON one target's runs at `url`, read with it, or, given an agent ID to `stop`, how
 * stopping that agent's turn ended.
 */
import type { HostKey, SecretReference } from "../../src/domain/instance";
import { SecretMaterial } from "../../src/domain/secrets";
import { paseoRemote } from "../../src/host/paseo-remote";

const { url, password, stop } = JSON.parse(await new Response(Bun.stdin.stream()).text()) as {
  url: string;
  password: string;
  stop?: string;
};
const target = paseoRemote(
  {
    key: "builder-1" as HostKey,
    hostname: "fff-aaaa1111-builder-1",
    paseo_password_secret:
      "arn:aws:secretsmanager:us-east-1:123456789012:secret:fff-aaaa1111/paseo-AbCdEf" as SecretReference,
  },
  {
    budgetMs: 10_000,
    secret: async () => ({ ok: true, value: new SecretMaterial(password) }),
    daemonUrl: () => url,
  },
);
const answer = stop === undefined ? await target.runs() : await target.stop(stop);
process.stdout.write(`${JSON.stringify(answer)}\n`);
