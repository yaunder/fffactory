/**
 * Google Workspace identity (`docs/specs/foreman.md` §Authorization), the public listener's rule,
 * over a fake sign-in source and requests built in the test: a sign-in whose `hd` claim is the
 * factory's hosted domain, compared without case, with a verified email, is accepted, its email
 * the login; a personal account (no `hd`), another Workspace, an email Google has not verified and
 * a source that fails are refused, and a request with no sign-in is unauthenticated, in
 * fffactory's words alone, never Google's, a claim's or an error's. fastmcp's `GoogleProvider`,
 * the adapter, is driven through a whole sign-in with Google's token endpoint answered in the test,
 * pinning that the claims of Google's ID token reach the session the rule reads. Its registrations
 * are bounded: the 201st since start refused with an OAuth error, those fastmcp refuses not
 * counted, those held still signing in, and fastmcp's own `/oauth/register` route pinned to the
 * bounded method, an upgrade guard.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { createServer } from "node:net";
import type { ConfiguredPublic } from "../../src/domain/foreman";
import type { SecretReference } from "../../src/domain/instance";
import { SecretMaterial } from "../../src/domain/secrets";
import {
  type GoogleSessions,
  type GoogleSignIn,
  googleSignIn,
  MAX_CLIENT_REGISTRATIONS,
  googleWorkspaceAuthorization,
  SIGN_IN_REDIRECTS,
  type SignedIn,
} from "../../src/host/google-identity";
import type { Authorization, AuthorizationRequest } from "../../src/host/peer-identity";
import {
  GOOGLE_TOKEN_ENDPOINT,
  googleAnswering,
  idToken,
  pkce,
  WORKSPACE_CLAIMS,
} from "../support/google-sign-in";

const HOSTED_DOMAIN = "clientco.com";
/** A message a failing source might carry, which must never reach a reason. */
const LEAKY = "token storage failed: Bearer ya29.hunter2";

/** A request carrying `token` as its bearer, or none. */
const bearing = (token?: string): AuthorizationRequest => ({
  address: "10.78.1.20",
  headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
});

/** A source holding one sign-in per bearer token, recording each request it is asked. */
function sessions(held: Readonly<Record<string, SignedIn>>) {
  const asked: AuthorizationRequest[] = [];
  const source: GoogleSessions = {
    session: async (request) => {
      asked.push(request);
      const header = request.headers.authorization;
      const token = typeof header === "string" ? header.replace(/^Bearer /, "") : undefined;
      if (token === "failing") throw new Error(LEAKY);
      return token === undefined ? undefined : held[token];
    },
  };
  return { asked, source };
}

const claims = (fields: Readonly<Record<string, unknown>>): SignedIn => ({
  claims: { sub: "1234567890", email: "dana@clientco.com", email_verified: true, ...fields },
});

const OTHER_WORKSPACE = "an account outside the factory's Google Workspace is refused";
const PERSONAL = "a personal Google account is refused; the foreman answers its Workspace's only";
const UNVERIFIED = "an account without an email Google has verified is refused";
/** The accepted login, handed on as the caller's identity for the action log. */
const DANA: Authorization = {
  ok: true,
  identity: { kind: "google_workspace", login: "dana@clientco.com" },
};

describe("Google Workspace identity (foreman §Authorization)", () => {
  const { asked, source } = sessions({
    right: claims({ hd: "clientco.com" }),
    cased: claims({ hd: "ClientCo.COM" }),
    other: claims({ hd: "elsewhere.com", email: "eve@elsewhere.com" }),
    personal: claims({ email: "dana.clientco.com@gmail.com" }),
    unverified: claims({ hd: "clientco.com", email_verified: false }),
    unstated: (() => {
      const { email_verified: _, ...rest } = claims({ hd: "clientco.com" }).claims ?? {};
      return { claims: rest };
    })(),
    stringly: claims({ hd: "clientco.com", email_verified: "true" }),
    emailless: (() => {
      const { email: _, ...rest } = claims({ hd: "clientco.com" }).claims ?? {};
      return { claims: rest };
    })(),
    claimless: {},
    suffixed: claims({ hd: "evilclientco.com", email: "mallory@evilclientco.com" }),
  });
  const authorize = googleWorkspaceAuthorization(source, HOSTED_DOMAIN);

  test("accepts an account of the hosted domain with a verified email, its email the login", async () => {
    expect(await authorize(bearing("right"))).toEqual(DANA);
  });

  test("compares the hosted domain without case, either side", async () => {
    expect(await authorize(bearing("cased"))).toEqual(DANA);
    const upper = googleWorkspaceAuthorization(source, "CLIENTCO.com");
    expect(await upper(bearing("right"))).toEqual(DANA);
  });

  test("refuses another Workspace, one whose domain merely ends like it included", async () => {
    expect(await authorize(bearing("other"))).toEqual({ ok: false, reason: OTHER_WORKSPACE });
    expect(await authorize(bearing("suffixed"))).toEqual({ ok: false, reason: OTHER_WORKSPACE });
  });

  test("refuses a personal account, which carries no hd, whatever its email says", async () => {
    expect(await authorize(bearing("personal"))).toEqual({ ok: false, reason: PERSONAL });
    expect(await authorize(bearing("claimless"))).toEqual({ ok: false, reason: PERSONAL });
  });

  test("refuses an email Google has not verified: false, missing, or not the boolean true", async () => {
    for (const token of ["unverified", "unstated", "stringly", "emailless"])
      expect(await authorize(bearing(token))).toEqual({ ok: false, reason: UNVERIFIED });
  });

  test("a request with no sign-in is unauthenticated, answered with the sign-in challenge", async () => {
    const none = {
      ok: false,
      unauthenticated: true,
      reason: "the request is not signed in, or its sign-in has ended",
    } as const;
    expect(await authorize(bearing())).toEqual(none);
    expect(await authorize(bearing("unknown-or-expired"))).toEqual(none);
  });

  test("a source that fails is refused in fffactory's words, never the error's", async () => {
    const verdict = await authorize(bearing("failing"));
    expect(verdict).toEqual({ ok: false, reason: "the request's sign-in could not be checked" });
    expect(JSON.stringify(verdict)).not.toContain("hunter2");
  });

  test("never names the hosted domain, a claim or a token in a reason", async () => {
    for (const token of ["other", "personal", "unverified", "suffixed", "failing"]) {
      const text = JSON.stringify(await authorize(bearing(token)));
      for (const value of ["clientco", "elsewhere", "gmail", "dana", "ya29"])
        expect(text).not.toContain(value);
    }
  });

  test("asks the source for the whole request, afresh each time", async () => {
    asked.splice(0);
    await authorize(bearing("right"));
    await authorize(bearing("right"));
    expect(asked).toEqual([bearing("right"), bearing("right")]);
  });
});

const PUBLIC: ConfiguredPublic = {
  domain_name: "foreman.clientco.com",
  identity: {
    kind: "google_workspace",
    hosted_domain: HOSTED_DOMAIN,
    client_id: "1234-abc.apps.googleusercontent.com",
    client_secret_secret:
      "arn:aws:secretsmanager:eu-west-2:123456789012:secret:fff-aaaa1111/foreman-google-client-AbCdEf" as SecretReference,
  },
};
const CLIENT_SECRET = "GOCSPX-not-a-real-secret";
const CALLBACK = "http://localhost:33418/callback";
/** A public client an MCP client registers: sent back to its loopback listener, no secret. */
const LOOPBACK_CLIENT = { redirect_uris: [CALLBACK], token_endpoint_auth_method: "none" };

const restores: (() => void)[] = [];
const stops: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const restore of restores.splice(0)) restore();
  for (const stop of stops.splice(0)) await stop();
});

/**
 * A whole sign-in through the provider's OAuth proxy, as an MCP client and a browser make it:
 * registration, the consent page, Google's redirect, its callback and the code's exchange, with
 * Google's token endpoint answering `claims` in its ID token. The proxy's access token, and what
 * Google's endpoint was sent.
 */
async function signedInThrough(claimsOfGoogle: Readonly<Record<string, unknown>>) {
  const signIn = await googleSignIn(PUBLIC, new SecretMaterial(CLIENT_SECRET));
  stops.push(() => signIn.stop());
  const client = await signIn.provider.getProxy().registerClient(LOOPBACK_CLIENT);
  return { signIn, ...(await signingIn(signIn, client.client_id, claimsOfGoogle)) };
}

/**
 * A sign-in through `signIn`'s OAuth proxy by a client it registered, `clientId`, from the
 * consent page on; the proxy's access token, where the browser was sent and what Google's endpoint
 * was sent.
 */
async function signingIn(
  signIn: GoogleSignIn,
  clientId: string,
  claimsOfGoogle: Readonly<Record<string, unknown>>,
) {
  const google = googleAnswering(claimsOfGoogle);
  restores.push(google.restore);
  const proxy = signIn.provider.getProxy();
  const client = { client_id: clientId };
  const { verifier, challenge } = pkce();
  const consent = await proxy.authorize(
    {
      client_id: client.client_id,
      redirect_uri: CALLBACK,
      response_type: "code",
      code_challenge: challenge,
      code_challenge_method: "S256",
      state: "client-state",
    },
    new Request("https://foreman.clientco.com/oauth/authorize"),
  );
  const cookie = (consent.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  const transaction = /name="transaction_id" value="([^"]+)"/.exec(await consent.text())?.[1] ?? "";
  const toGoogle = await proxy.handleConsent(
    new Request("https://foreman.clientco.com/oauth/consent", {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ transaction_id: transaction, action: "approve" }),
    }),
  );
  const toward = new URL(toGoogle.headers.get("location") ?? "");
  const back = await proxy.handleCallback(
    new Request(
      `https://foreman.clientco.com/oauth/callback?code=google-code&state=${toward.searchParams.get("state")}`,
      { headers: { cookie } },
    ),
  );
  const code = new URL(back.headers.get("location") ?? "").searchParams.get("code") ?? "";
  const tokens = await proxy.exchangeAuthorizationCode({
    grant_type: "authorization_code",
    code,
    client_id: client.client_id,
    redirect_uri: CALLBACK,
    code_verifier: verifier,
  });
  return { google: toward, sent: google.sent, accessToken: tokens.access_token };
}

describe("fastmcp's GoogleProvider, the adapter (foreman §Authorization)", () => {
  test("the claims of Google's ID token reach the session the rule reads", async () => {
    const { signIn, accessToken } = await signedInThrough(WORKSPACE_CLAIMS);
    const signedIn = await signIn.sessions.session(bearing(accessToken));
    expect(signedIn?.claims).toMatchObject({
      hd: "clientco.com",
      email: "dana@clientco.com",
      email_verified: true,
    });
    const authorize = googleWorkspaceAuthorization(signIn.sessions, HOSTED_DOMAIN);
    expect(await authorize(bearing(accessToken))).toEqual(DANA);
  });

  test("a personal account's sign-in carries no hd, and is refused", async () => {
    const { hd: _, ...personal } = { ...WORKSPACE_CLAIMS, email: "dana@gmail.com" };
    const { signIn, accessToken } = await signedInThrough(personal);
    const authorize = googleWorkspaceAuthorization(signIn.sessions, HOSTED_DOMAIN);
    expect(await authorize(bearing(accessToken))).toEqual({ ok: false, reason: PERSONAL });
  });

  test("sends the browser to Google with the client ID, back to https://<domain_name>/oauth/callback", async () => {
    const { google, sent } = await signedInThrough(WORKSPACE_CLAIMS);
    expect(`${google.origin}${google.pathname}`).toBe(
      "https://accounts.google.com/o/oauth2/v2/auth",
    );
    expect(google.searchParams.get("client_id")).toBe("1234-abc.apps.googleusercontent.com");
    expect(google.searchParams.get("redirect_uri")).toBe(
      "https://foreman.clientco.com/oauth/callback",
    );
    expect(google.searchParams.get("scope")).toBe("openid profile email");
    expect(google.toString()).not.toContain(CLIENT_SECRET);
    // The client secret goes to Google's token endpoint alone, in its basic authorization.
    expect(sent.map(({ url }) => url)).toEqual([GOOGLE_TOKEN_ENDPOINT]);
    const headers = new Headers(sent[0]?.init?.headers);
    expect(headers.get("authorization")).toBe(
      `Basic ${Buffer.from(`1234-abc.apps.googleusercontent.com:${CLIENT_SECRET}`).toString("base64")}`,
    );
  });

  test("a token it did not issue, or none, is no sign-in", async () => {
    const { signIn } = await signedInThrough(WORKSPACE_CLAIMS);
    expect(await signIn.sessions.session(bearing())).toBeUndefined();
    expect(await signIn.sessions.session(bearing(idToken(WORKSPACE_CLAIMS)))).toBeUndefined();
  });

  test("registers a client sent back to loopback alone", async () => {
    expect(SIGN_IN_REDIRECTS).toEqual(["http://localhost:*", "http://127.0.0.1:*"]);
    const signIn = await googleSignIn(PUBLIC, new SecretMaterial(CLIENT_SECRET));
    stops.push(() => signIn.stop());
    const proxy = signIn.provider.getProxy();
    for (const uri of ["http://localhost:33418/callback", "http://127.0.0.1:8080/cb"])
      expect((await proxy.registerClient({ redirect_uris: [uri] })).redirect_uris).toEqual([uri]);
    for (const uri of [
      "https://evil.example/callback",
      "http://localhost.evil.example:80/cb",
      "http://evil.example/?http://localhost:1",
    ])
      await expect(proxy.registerClient({ redirect_uris: [uri] })).rejects.toThrow();
  });
});

/** The OAuth error refusing a registration past the bound, as fastmcp's route answers it. */
const BOUND_REACHED = {
  error: "temporarily_unavailable",
  error_description: `the foreman holds ${MAX_CLIENT_REGISTRATIONS} client registrations, as many as it keeps; it registers more once restarted`,
};

/** `count` loopback clients registered through `signIn`'s proxy, one after another. */
async function registered(signIn: GoogleSignIn, count: number) {
  const proxy = signIn.provider.getProxy();
  const clients: string[] = [];
  for (let n = 0; n < count; n++)
    clients.push((await proxy.registerClient(LOOPBACK_CLIENT)).client_id);
  return clients;
}

async function bounded() {
  const signIn = await googleSignIn(PUBLIC, new SecretMaterial(CLIENT_SECRET));
  stops.push(() => signIn.stop());
  return signIn;
}

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (address === null || typeof address === "string") throw new Error("no port");
  return address.port;
}

describe("the public listener's client registrations are bounded (foreman §The public listener)", () => {
  test("holds 200 registrations since start, and refuses the 201st with an OAuth error in fffactory's words", async () => {
    expect(MAX_CLIENT_REGISTRATIONS).toBe(200);
    const signIn = await bounded();
    expect(new Set(await registered(signIn, MAX_CLIENT_REGISTRATIONS)).size).toBe(200);
    const refusal = await signIn.provider
      .getProxy()
      .registerClient(LOOPBACK_CLIENT)
      .then(
        () => undefined,
        (error: { statusCode?: number; toJSON?: () => unknown }) => error,
      );
    expect(refusal?.statusCode).toBe(503);
    expect(refusal?.toJSON?.()).toEqual(BOUND_REACHED);
    // Still refused: nothing expires or frees a registration until a restart.
    await expect(signIn.provider.getProxy().registerClient(LOOPBACK_CLIENT)).rejects.toThrow();
  });

  test("a registration fastmcp refuses holds nothing and does not count", async () => {
    const signIn = await bounded();
    const proxy = signIn.provider.getProxy();
    for (const uri of ["https://evil.example/callback", "http://evil.example/?http://localhost:1"])
      await expect(proxy.registerClient({ redirect_uris: [uri] })).rejects.toThrow();
    await expect(proxy.registerClient({ redirect_uris: [] })).rejects.toThrow();
    await registered(signIn, MAX_CLIENT_REGISTRATIONS);
    await expect(proxy.registerClient(LOOPBACK_CLIENT)).rejects.toMatchObject({
      statusCode: 503,
    });
  });

  test("registrations made at once never pass the bound", async () => {
    const signIn = await bounded();
    const proxy = signIn.provider.getProxy();
    const outcomes = await Promise.allSettled(
      Array.from({ length: MAX_CLIENT_REGISTRATIONS + 10 }, () =>
        proxy.registerClient(LOOPBACK_CLIENT),
      ),
    );
    expect(outcomes.filter(({ status }) => status === "fulfilled")).toHaveLength(200);
    expect(outcomes.filter(({ status }) => status === "rejected")).toHaveLength(10);
  });

  test("the clients held still sign in once the bound is reached", async () => {
    const signIn = await bounded();
    const clients = await registered(signIn, MAX_CLIENT_REGISTRATIONS);
    for (const client of [clients[0], clients.at(-1)]) {
      const { accessToken } = await signingIn(signIn, client ?? "", WORKSPACE_CLAIMS);
      const authorize = googleWorkspaceAuthorization(signIn.sessions, HOSTED_DOMAIN);
      expect(await authorize(bearing(accessToken))).toEqual(DANA);
    }
  });

  // An upgrade guard: the bound wraps the proxy's registerClient, which holds only while fastmcp's
  // /oauth/register route calls that method of the provider's own proxy.
  test("fastmcp's /oauth/register route registers through the bounded proxy, and answers its refusal", async () => {
    const signIn = await bounded();
    const { FastMCP } = await import("fastmcp");
    const quiet = () => {};
    const server = new FastMCP({
      name: "bound-guard",
      version: "1.0.0",
      logger: { debug: quiet, error: quiet, info: quiet, log: quiet, warn: quiet },
      auth: signIn.provider,
    });
    const port = await freePort();
    await server.start({
      transportType: "httpStream",
      httpStream: { host: "127.0.0.1", port, endpoint: "/mcp" },
    });
    stops.push(() => server.stop());
    const register = () =>
      fetch(`http://127.0.0.1:${port}/oauth/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(LOOPBACK_CLIENT),
      });
    expect((await register()).status).toBe(201);
    await registered(signIn, MAX_CLIENT_REGISTRATIONS - 1);
    const refused = await register();
    expect(refused.status).toBe(503);
    expect(await refused.json()).toEqual(BOUND_REACHED);
  });
});
