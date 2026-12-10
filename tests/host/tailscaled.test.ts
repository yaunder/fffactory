/**
 * The tailscaled adapter (`docs/specs/foreman.md` §Authorization, §The MCP surface) over a
 * scripted runner, never the host's `tailscale`: a peer's identity by `tailscale whois --json`,
 * and the host's tailnet IPv4 address by `tailscale ip -4`, each by absolute path, with a fixed
 * environment and a timeout; every failure in fffactory's words, never the tool's output.
 */
import { describe, expect, test } from "bun:test";
import type { ProcessOptions, ProcessOutcome } from "../../src/infrastructure/local-tool-probe";
import { TAILSCALED_TIMEOUT_MS, tailscaled } from "../../src/host/tailscaled";

interface Call {
  readonly argv: readonly string[];
  readonly timeoutMs: number;
  readonly options: ProcessOptions | undefined;
}

function scripted(answer: (argv: readonly string[]) => ProcessOutcome) {
  const calls: Call[] = [];
  const run = async (argv: readonly string[], timeoutMs: number, options?: ProcessOptions) => {
    calls.push({ argv, timeoutMs, options });
    return answer(argv);
  };
  return { calls, run };
}

const exited = (stdout: string, exitCode = 0, stderr = ""): ProcessOutcome => ({
  kind: "exited",
  exitCode,
  stdout,
  stderr,
});

/** What tailscaled says alongside a failure, which must never reach a reason. */
const NOISY = "peer 100.64.0.9 not found; token=hunter2";

const USER = JSON.stringify({
  Node: {
    ID: 101,
    Name: "laptop.tail1234.ts.net.",
    User: 456,
    Addresses: ["100.64.0.1/32"],
  },
  UserProfile: { ID: 456, LoginName: "operator@example.com", DisplayName: "Operator" },
});

const TAGGED = JSON.stringify({
  Node: {
    ID: 102,
    Name: "fff-aaaa1111-builder-1.tail1234.ts.net.",
    Tags: ["tag:fffactory"],
    Addresses: ["100.64.0.2/32"],
  },
  UserProfile: { ID: 789, LoginName: "tagged-devices", DisplayName: "Tagged Devices" },
});

describe("a peer's identity (foreman §Authorization)", () => {
  test("asks tailscaled with whois by absolute path, a fixed environment and a timeout", async () => {
    const { calls, run } = scripted(() => exited(USER));
    expect(await tailscaled(run).whois("100.64.0.1")).toEqual({
      kind: "user",
      login: "operator@example.com",
    });
    expect(calls).toEqual([
      {
        argv: ["/usr/bin/tailscale", "whois", "--json", "100.64.0.1"],
        timeoutMs: TAILSCALED_TIMEOUT_MS,
        options: { env: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", LANG: "C" } },
      },
    ]);
  });

  test("a node with tags is tagged, whatever user it reports", async () => {
    const { run } = scripted(() => exited(TAGGED));
    expect(await tailscaled(run).whois("100.64.0.2")).toEqual({ kind: "tagged" });
  });

  test.each([
    [
      "tailscaled does not know the peer",
      exited("", 1, NOISY),
      "tailscaled did not identify it (exit status 1)",
    ],
    ["it times out", { kind: "timed_out" } as const, "asking tailscaled timed out"],
    ["the CLI is missing", { kind: "not_found" } as const, "the tailscale CLI is not installed"],
    [
      "it cannot start",
      { kind: "not_started", code: "EACCES" } as const,
      "tailscale could not be started (EACCES)",
    ],
    ["its answer is not JSON", exited(NOISY), "tailscaled's answer could not be read"],
    [
      "its answer has no node",
      exited(JSON.stringify({ UserProfile: { LoginName: "a@b" } })),
      "tailscaled's answer could not be read",
    ],
    [
      "its answer names no login",
      exited(JSON.stringify({ Node: { ID: 1 }, UserProfile: {} })),
      "tailscaled's answer could not be read",
    ],
  ])("unresolved when %s", async (_, outcome, reason) => {
    const { run } = scripted(() => outcome);
    const identity = await tailscaled(run).whois("100.64.0.9");
    expect(identity).toEqual({ kind: "unresolved", reason });
    expect(JSON.stringify(identity)).not.toContain("hunter2");
  });

  test.each([
    ["an IPv6 address", "fd7a:115c:a1e0::1"],
    ["an option", "--socket=/tmp/x"],
    ["a hostname", "laptop"],
    ["an address and port", "100.64.0.1:443"],
  ])("unresolved for %s, asking nothing", async (_, address) => {
    const { calls, run } = scripted(() => exited(USER));
    expect(await tailscaled(run).whois(address)).toEqual({
      kind: "unresolved",
      reason: "its address is not an IPv4 address",
    });
    expect(calls).toEqual([]);
  });
});

describe("the host's tailnet address (foreman §The MCP surface)", () => {
  test("asks tailscaled for its IPv4 address", async () => {
    const { calls, run } = scripted(() => exited("100.64.0.7\n"));
    expect(await tailscaled(run).ipv4()).toEqual({ ok: true, address: "100.64.0.7" });
    expect(calls).toEqual([
      {
        argv: ["/usr/bin/tailscale", "ip", "-4"],
        timeoutMs: TAILSCALED_TIMEOUT_MS,
        options: { env: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", LANG: "C" } },
      },
    ]);
  });

  test.each([
    ["every address", exited("0.0.0.0\n")],
    ["loopback", exited("127.0.0.1\n")],
    ["no address", exited("")],
    ["several addresses", exited("100.64.0.7\n100.64.0.8\n")],
  ])("refuses %s, never a default", async (_, outcome) => {
    const { run } = scripted(() => outcome);
    expect(await tailscaled(run).ipv4()).toEqual({
      ok: false,
      reason: "tailscaled reported no tailnet IPv4 address to listen on",
    });
  });

  test.each([
    [
      "tailscaled is down",
      exited("", 1, NOISY),
      "tailscaled did not report the host's tailnet address (exit status 1)",
    ],
    ["it times out", { kind: "timed_out" } as const, "asking tailscaled timed out"],
    ["the CLI is missing", { kind: "not_found" } as const, "the tailscale CLI is not installed"],
  ])("fails when %s", async (_, outcome, reason) => {
    const { run } = scripted(() => outcome);
    expect(await tailscaled(run).ipv4()).toEqual({ ok: false, reason });
  });
});
