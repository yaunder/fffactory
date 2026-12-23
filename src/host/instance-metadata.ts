/**
 * The host's private VPC IPv4 address, as EC2's instance metadata reports it (`docs/specs/foreman.md`
 * §The MCP surface), where a public foreman's second listener listens: IMDSv2, a session token
 * (`PUT /latest/api/token`) then `local-ipv4` with it, each asked with `/usr/bin/curl` through the
 * injected runner, by absolute path, with a fixed environment, never through a proxy, and a timeout.
 * The token reaches curl on its standard input alone, never an argument, and neither it nor curl's
 * output reaches a reason. Any local account may ask, so the foreman asks as `factory` and its
 * install step as root. A seam beside `tailscaled.ts`, which reports the tailnet address.
 */
import { privateListenAddress } from "../domain/foreman";
import type { ProcessOutcome, ProcessRunner } from "../infrastructure/local-tool-probe";
import { ended } from "./failures";
import type { ListenAddress } from "./tailscaled";

/** Each question to instance metadata ends within this, curl's own deadline within it. */
export const INSTANCE_METADATA_TIMEOUT_MS = 5_000;

const ENDPOINT = "http://169.254.169.254/latest";
const ENVIRONMENT = { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", LANG: "C" };
const ASK = ["/usr/bin/curl", "--silent", "--fail", "--noproxy", "*", "--max-time", "4"] as const;
/** A token as IMDSv2 grants one: base64, so one header line and nothing more. */
const TOKEN = /^[A-Za-z0-9+/=_-]{1,1024}$/;

/** The host's private IPv4 address to listen on, or why there is none. */
export interface PrivateAddress {
  ipv4(): Promise<ListenAddress>;
}

const refused = (reason: string): ListenAddress => ({ ok: false, reason });

type Ask = (args: readonly string[], stdin?: Uint8Array) => Promise<ProcessOutcome>;

/** An IMDSv2 session token, or why none was granted. */
async function sessionToken(
  ask: Ask,
): Promise<
  { readonly ok: true; readonly token: string } | { readonly ok: false; readonly reason: string }
> {
  const granted = await ask([
    "--request",
    "PUT",
    "--header",
    "X-aws-ec2-metadata-token-ttl-seconds: 60",
    `${ENDPOINT}/api/token`,
  ]);
  const failed = ended("curl", granted);
  if (failed !== undefined)
    return { ok: false, reason: `instance metadata granted no session token (${failed})` };
  const token = granted.kind === "exited" ? granted.stdout.trim() : "";
  return TOKEN.test(token)
    ? { ok: true, token }
    : { ok: false, reason: "instance metadata granted no session token it could read" };
}

/** The instance metadata adapter over `run`. */
export function instanceMetadata(run: ProcessRunner): PrivateAddress {
  const ask: Ask = (args, stdin) =>
    run([...ASK, ...args], INSTANCE_METADATA_TIMEOUT_MS, {
      env: ENVIRONMENT,
      ...(stdin === undefined ? {} : { stdin }),
    });
  return {
    async ipv4() {
      const granted = await sessionToken(ask);
      if (!granted.ok) return granted;
      const header = new TextEncoder().encode(`X-aws-ec2-metadata-token: ${granted.token}\n`);
      const reported = await ask(["--header", "@-", `${ENDPOINT}/meta-data/local-ipv4`], header);
      const failed = ended("curl", reported);
      if (failed !== undefined)
        return refused(`instance metadata did not report the host's private address (${failed})`);
      const address = privateListenAddress(reported.kind === "exited" ? reported.stdout : "");
      return address === undefined
        ? refused("instance metadata reported no private IPv4 address to listen on")
        : { ok: true, address };
    },
  };
}
