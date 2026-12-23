/**
 * The host's private address as EC2's instance metadata reports it (`docs/specs/foreman.md` §The
 * MCP surface), over a scripted runner, never the host's `curl` or a real metadata service: an
 * IMDSv2 session token, then `local-ipv4` with that token on curl's standard input, never an
 * argument; each by absolute path, with a fixed environment, no proxy and a timeout; every failure
 * in fffactory's words, never the tool's output or the token.
 */
import { describe, expect, test } from "bun:test";
import { INSTANCE_METADATA_TIMEOUT_MS, instanceMetadata } from "../../src/host/instance-metadata";
import type { ProcessOptions, ProcessOutcome } from "../../src/infrastructure/local-tool-probe";

interface Call {
  readonly argv: readonly string[];
  readonly timeoutMs: number;
  readonly options: ProcessOptions | undefined;
}

const TOKEN = "AQAEAKz0mGzRYb3aB0wVm9yZW1hbi10b2tlbg==";
const TOKEN_URL = "http://169.254.169.254/latest/api/token";
const ADDRESS_URL = "http://169.254.169.254/latest/meta-data/local-ipv4";

const exited = (stdout: string, exitCode = 0, stderr = ""): ProcessOutcome => ({
  kind: "exited",
  exitCode,
  stdout,
  stderr,
});

/** Instance metadata answering by URL: the token, then the address, unless a test says otherwise. */
function metadata(answers: { token?: ProcessOutcome; address?: ProcessOutcome } = {}) {
  const calls: Call[] = [];
  const run = async (argv: readonly string[], timeoutMs: number, options?: ProcessOptions) => {
    calls.push({ argv, timeoutMs, options });
    if (argv.at(-1) === TOKEN_URL) return answers.token ?? exited(TOKEN);
    if (argv.at(-1) === ADDRESS_URL) return answers.address ?? exited("10.78.1.20");
    throw new Error(`unexpected command ${argv.join(" ")}`);
  };
  return { calls, run };
}

const decoded = (bytes: Uint8Array | undefined) => new TextDecoder().decode(bytes);

describe("the host's private address (foreman §The MCP surface)", () => {
  test("asks IMDSv2 for a token, then local-ipv4 with it, by absolute path, a fixed environment and a timeout", async () => {
    const { calls, run } = metadata();
    expect(await instanceMetadata(run).ipv4()).toEqual({ ok: true, address: "10.78.1.20" });
    expect(calls.map(({ argv }) => argv)).toEqual([
      [
        "/usr/bin/curl",
        "--silent",
        "--fail",
        "--noproxy",
        "*",
        "--max-time",
        "4",
        "--request",
        "PUT",
        "--header",
        "X-aws-ec2-metadata-token-ttl-seconds: 60",
        TOKEN_URL,
      ],
      [
        "/usr/bin/curl",
        "--silent",
        "--fail",
        "--noproxy",
        "*",
        "--max-time",
        "4",
        "--header",
        "@-",
        ADDRESS_URL,
      ],
    ]);
    for (const { timeoutMs, options } of calls) {
      expect(timeoutMs).toBe(INSTANCE_METADATA_TIMEOUT_MS);
      expect(options?.env).toEqual({ PATH: "/usr/sbin:/usr/bin:/sbin:/bin", LANG: "C" });
    }
    expect(calls[0]?.options?.stdin).toBeUndefined();
    // The token reaches curl on its standard input alone, never an argument.
    expect(decoded(calls[1]?.options?.stdin)).toBe(`X-aws-ec2-metadata-token: ${TOKEN}\n`);
    for (const { argv } of calls) expect(argv.join(" ")).not.toContain(TOKEN);
  });

  test.each([
    [
      "the token refused",
      { token: exited("", 22, "403 Forbidden") },
      "instance metadata granted no session token (curl exited with status 22)",
    ],
    [
      "the token timed out",
      { token: { kind: "timed_out" } as const },
      "instance metadata granted no session token (curl timed out)",
    ],
    [
      "curl missing",
      { token: { kind: "not_found" } as const },
      "instance metadata granted no session token (curl could not be started (ENOENT))",
    ],
    [
      "a token it cannot send",
      { token: exited("line one\nX-Injected: yes") },
      "instance metadata granted no session token it could read",
    ],
    [
      "an empty token",
      { token: exited("") },
      "instance metadata granted no session token it could read",
    ],
    [
      "the address refused",
      { address: exited("", 22, `401 ${TOKEN}`) },
      "instance metadata did not report the host's private address (curl exited with status 22)",
    ],
    [
      "no address to listen on",
      { address: exited("0.0.0.0") },
      "instance metadata reported no private IPv4 address to listen on",
    ],
    [
      "something else",
      { address: exited("<html>proxy error</html>") },
      "instance metadata reported no private IPv4 address to listen on",
    ],
  ])("%s is a failure in fffactory's words", async (_, answers, reason) => {
    const { calls, run } = metadata(answers);
    const answer = await instanceMetadata(run).ipv4();
    expect(answer).toEqual({ ok: false, reason });
    expect(JSON.stringify(answer)).not.toContain(TOKEN);
    // Without a token, the address is never asked.
    if ("token" in answers) expect(calls).toHaveLength(1);
  });
});
