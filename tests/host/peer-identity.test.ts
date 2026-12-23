/**
 * The foreman's authorization seam (`docs/specs/foreman.md` §Authorization), given the whole
 * request: a peer is accepted only when the identity source names a user's device; a tagged node,
 * a peer it cannot resolve, a peer without an address and a source that fails are refused, in
 * fffactory's words alone, whatever headers the request carries.
 */
import { describe, expect, test } from "bun:test";
import {
  type AuthorizationRequest,
  type PeerIdentities,
  type PeerIdentity,
  tailnetAuthorization,
} from "../../src/host/peer-identity";

/** A message a failing source might carry, which must never reach a reason. */
const LEAKY = "dial unix /var/run/tailscale/tailscaled.sock: token=hunter2";

/** A request from `address`, with no headers unless given. */
const from = (
  address: string | undefined,
  headers: AuthorizationRequest["headers"] = {},
): AuthorizationRequest => ({ address, headers });

function identities(answers: Readonly<Record<string, PeerIdentity>>) {
  const asked: string[] = [];
  const source: PeerIdentities = {
    whois: async (address) => {
      asked.push(address);
      const answer = answers[address];
      if (answer === undefined) throw new Error(LEAKY);
      return answer;
    },
  };
  return { asked, source };
}

describe("tailnet identity (foreman §Authorization)", () => {
  const { asked, source } = identities({
    "100.64.0.1": { kind: "user", login: "operator@example.com" },
    "100.64.0.2": { kind: "tagged" },
    "100.64.0.3": { kind: "unresolved", reason: "tailscaled does not know the peer" },
  });
  const authorize = tailnetAuthorization(source);

  test("accepts a user's device, handing on its tailnet login as the caller's identity", async () => {
    expect(await authorize(from("100.64.0.1"))).toEqual({
      ok: true,
      identity: { kind: "tailnet", login: "operator@example.com" },
    });
  });

  test("refuses a tagged node, as every worker and its agents are", async () => {
    expect(await authorize(from("100.64.0.2"))).toEqual({
      ok: false,
      reason: "a tagged node is refused; the foreman answers a user's device only",
    });
  });

  test("refuses a peer the tailnet cannot resolve, with the source's reason", async () => {
    expect(await authorize(from("100.64.0.3"))).toEqual({
      ok: false,
      reason: "the peer could not be identified (tailscaled does not know the peer)",
    });
  });

  test("refuses a peer whose identity source fails, never in the error's words", async () => {
    const answer = await authorize(from("100.64.0.9"));
    expect(answer).toEqual({ ok: false, reason: "the peer could not be identified" });
    expect(JSON.stringify(answer)).not.toContain("hunter2");
  });

  test("refuses a peer without an address, asking nothing", async () => {
    const before = asked.length;
    expect(await authorize(from(undefined))).toEqual({
      ok: false,
      reason: "the peer could not be identified (its address is unknown)",
    });
    expect(asked.length).toBe(before);
  });

  test("decides by the peer's address alone, whatever headers the request carries", async () => {
    const before = asked.length;
    const headers = {
      authorization: "Bearer token",
      "x-forwarded-for": "100.64.0.1",
      "x-real-ip": "100.64.0.1",
    };
    expect(await authorize(from("100.64.0.2", headers))).toEqual({
      ok: false,
      reason: "a tagged node is refused; the foreman answers a user's device only",
    });
    expect(await authorize(from(undefined, headers))).toEqual({
      ok: false,
      reason: "the peer could not be identified (its address is unknown)",
    });
    expect(asked.slice(before)).toEqual(["100.64.0.2"]);
  });

  test("asks afresh for every request", async () => {
    const counted = identities({ "100.64.0.1": { kind: "user", login: "operator@example.com" } });
    const again = tailnetAuthorization(counted.source);
    await again(from("100.64.0.1"));
    await again(from("100.64.0.1"));
    expect(counted.asked).toEqual(["100.64.0.1", "100.64.0.1"]);
  });
});
