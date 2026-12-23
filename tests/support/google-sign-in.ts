/**
 * Google's side of a sign-in, for the tests of a public foreman (`tests/host/google-identity.test.ts`,
 * `tests/host/foreman-server.test.ts`): Google's token endpoint answered in the test process, with an
 * ID token carrying the claims a test gives, its signature never checked (the proxy trusts the
 * exchange, not the signature), every other request passed on to the real `fetch`; and a PKCE pair
 * as an MCP client makes one. Nothing reaches Google.
 */
import { spyOn } from "bun:test";
import { createHash } from "node:crypto";

export const GOOGLE_TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";

const base64url = (value: string | Buffer) => Buffer.from(value).toString("base64url");

/** An ID token as Google issues one, its signature a placeholder. */
export const idToken = (payload: Readonly<Record<string, unknown>>): string =>
  [
    base64url(JSON.stringify({ alg: "RS256", typ: "JWT" })),
    base64url(JSON.stringify(payload)),
    "c2lnbmF0dXJl",
  ].join(".");

/** A Workspace account's claims, as Google's ID token carries them. */
export const WORKSPACE_CLAIMS = {
  iss: "https://accounts.google.com",
  aud: "1234-abc.apps.googleusercontent.com",
  sub: "1234567890",
  hd: "clientco.com",
  email: "dana@clientco.com",
  email_verified: true,
} as const;

/** A PKCE verifier and its S256 challenge. */
export function pkce(): { readonly verifier: string; readonly challenge: string } {
  const verifier = base64url(createHash("sha256").update(String(Math.random())).digest());
  return { verifier, challenge: base64url(createHash("sha256").update(verifier).digest()) };
}

/**
 * Google's token endpoint answering every exchange with `claims` in its ID token, until `restore`;
 * what it was sent, in order. Any other request goes to the real `fetch`.
 */
export function googleAnswering(claims: Readonly<Record<string, unknown>>) {
  const sent: { readonly url: string; readonly init: RequestInit | undefined }[] = [];
  const real = globalThis.fetch;
  const spy = spyOn(globalThis, "fetch").mockImplementation((async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url !== GOOGLE_TOKEN_ENDPOINT) return real(input, init);
    sent.push({ url, init });
    return Response.json({
      access_token: "ya29.not-a-jwt",
      expires_in: 3599,
      id_token: idToken(claims),
      scope: "openid https://www.googleapis.com/auth/userinfo.email",
      token_type: "Bearer",
    });
  }) as typeof fetch);
  return { sent, restore: () => spy.mockRestore() };
}
