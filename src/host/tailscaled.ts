/**
 * The host's tailscaled, as the foreman asks it (`docs/specs/foreman.md` §Authorization, §The MCP
 * surface): who a peer is (`tailscale whois --json`) and the host's own tailnet IPv4 address
 * (`tailscale ip -4`). Both are reads tailscaled grants any local account over its socket, so the
 * foreman asks them as `factory`. The CLI runs by absolute path through the injected runner, with
 * a fixed environment and a timeout; its output never reaches a reason.
 */
import { tailnetListenAddress } from "../domain/foreman";
import type { ProcessOutcome, ProcessRunner } from "../infrastructure/local-tool-probe";
import { systemCode } from "./failures";
import type { PeerIdentities, PeerIdentity } from "./peer-identity";

/** Each question to tailscaled ends within this. */
export const TAILSCALED_TIMEOUT_MS = 5_000;

const TAILSCALE = "/usr/bin/tailscale";
const ENVIRONMENT = { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", LANG: "C" };
const IPV4 = /^(?:(?:0|[1-9][0-9]{0,2})\.){3}(?:0|[1-9][0-9]{0,2})$/;
const UNREADABLE = "tailscaled's answer could not be read";

/** The host's tailnet IPv4 address to listen on, or why there is none. */
export type ListenAddress =
  | { readonly ok: true; readonly address: string }
  | { readonly ok: false; readonly reason: string };

export interface TailnetAddress {
  ipv4(): Promise<ListenAddress>;
}

/** How a question to tailscaled failed, or undefined when it answered. */
function failure(outcome: ProcessOutcome, exited: (status: number) => string): string | undefined {
  switch (outcome.kind) {
    case "exited":
      return outcome.exitCode === 0 ? undefined : exited(outcome.exitCode);
    case "timed_out":
      return "asking tailscaled timed out";
    case "not_found":
      return "the tailscale CLI is not installed";
    case "not_started":
      return `tailscale could not be started (${systemCode(outcome.code)})`;
  }
}

const fields = (value: unknown): Readonly<Record<string, unknown>> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;

/** whois's answer: a node with tags is tagged; otherwise its user's login, when it names one. */
function identityOf(stdout: string): PeerIdentity {
  let answer: unknown;
  try {
    answer = JSON.parse(stdout);
  } catch {
    return { kind: "unresolved", reason: UNREADABLE };
  }
  const node = fields(fields(answer)?.Node);
  if (node === undefined) return { kind: "unresolved", reason: UNREADABLE };
  const tags = node.Tags;
  if (Array.isArray(tags) && tags.length > 0) return { kind: "tagged" };
  const login = fields(fields(answer)?.UserProfile)?.LoginName;
  return typeof login === "string" && login.trim() !== ""
    ? { kind: "user", login }
    : { kind: "unresolved", reason: UNREADABLE };
}

/** The tailscaled adapter over `run`. */
export function tailscaled(run: ProcessRunner): PeerIdentities & TailnetAddress {
  const ask = (args: readonly string[]) =>
    run([TAILSCALE, ...args], TAILSCALED_TIMEOUT_MS, { env: ENVIRONMENT });
  return {
    async whois(address) {
      if (!IPV4.test(address))
        return { kind: "unresolved", reason: "its address is not an IPv4 address" };
      const outcome = await ask(["whois", "--json", address]);
      const failed = failure(
        outcome,
        (status) => `tailscaled did not identify it (exit status ${status})`,
      );
      if (failed !== undefined) return { kind: "unresolved", reason: failed };
      return identityOf(outcome.kind === "exited" ? outcome.stdout : "");
    },
    async ipv4() {
      const outcome = await ask(["ip", "-4"]);
      const failed = failure(
        outcome,
        (status) => `tailscaled did not report the host's tailnet address (exit status ${status})`,
      );
      if (failed !== undefined) return { ok: false, reason: failed };
      const address = tailnetListenAddress(outcome.kind === "exited" ? outcome.stdout : "");
      return address === undefined
        ? { ok: false, reason: "tailscaled reported no tailnet IPv4 address to listen on" }
        : { ok: true, address };
    },
  };
}
