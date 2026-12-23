/**
 * Google Workspace identity (`docs/specs/foreman.md` §Authorization), the public listener's rule
 * behind the authorization seam (`Authorize`, `peer-identity.ts`): the request's sign-in, as the
 * foreman holds it (`GoogleSessions`; fastmcp's `GoogleProvider` on a host, a fake in tests), must
 * carry the `hd` claim of Google's ID token equal to the factory's hosted domain, compared without
 * case, and a verified email, which is the accepted login, handed on as a `google_workspace`
 * identity (`CallerIdentity`) for the action log. A personal account has no `hd`; an email suffix
 * is never the check, since a personal account can carry a client-domain address.
 * Reasons are fffactory's words, never Google's, a claim's or an error's, and name no domain.
 *
 * `googleSignIn` is the adapter: fastmcp's `GoogleProvider`, an OAuth proxy in front of Google,
 * imported only once a public listener starts. Its client secret is handed to it in memory alone;
 * its tokens and signing key live in memory, so every restart signs everyone out.
 */
import type { AuthProvider, OAuthSession } from "fastmcp/auth";
import type { IncomingMessage } from "node:http";
import type { ConfiguredPublic } from "../domain/foreman";
import type { SecretMaterial } from "../domain/secrets";
import type { Authorization, AuthorizationRequest, Authorize } from "./peer-identity";

/** A sign-in as the foreman holds it: the claims Google's ID token carried, when any. */
export interface SignedIn {
  readonly claims?: Readonly<Record<string, unknown>>;
}

/** The port to the sign-ins the foreman holds: the request's, or none. */
export interface GoogleSessions {
  session(request: AuthorizationRequest): Promise<SignedIn | undefined>;
}

const refused = (reason: string): Authorization => ({ ok: false, reason });

/** A sign-in's claims judged: the hosted domain (`domain`, lower case), then a verified email. */
function verdictOf({ claims }: SignedIn, domain: string): Authorization {
  const { hd, email, email_verified } = claims ?? {};
  if (typeof hd !== "string" || hd === "")
    return refused(
      "a personal Google account is refused; the foreman answers its Workspace's only",
    );
  if (hd.toLowerCase() !== domain)
    return refused("an account outside the factory's Google Workspace is refused");
  if (email_verified !== true || typeof email !== "string" || email === "")
    return refused("an account without an email Google has verified is refused");
  return { ok: true, identity: { kind: "google_workspace", login: email } };
}

/**
 * The Google Workspace rule over `sessions`, asked afresh for every request: no sign-in is
 * unauthenticated; then the hosted domain, then a verified email, each refused otherwise.
 */
export function googleWorkspaceAuthorization(
  sessions: GoogleSessions,
  hostedDomain: string,
): Authorize {
  const domain = hostedDomain.toLowerCase();
  return async (request) => {
    let signedIn: SignedIn | undefined;
    try {
      signedIn = await sessions.session(request);
    } catch {
      return refused("the request's sign-in could not be checked");
    }
    if (signedIn === undefined)
      return {
        ok: false,
        unauthenticated: true,
        reason: "the request is not signed in, or its sign-in has ended",
      };
    return verdictOf(signedIn, domain);
  };
}

/**
 * Where an MCP client may ask to be sent back after signing in, by Dynamic Client Registration:
 * its own listener on loopback, on any port, and nowhere else.
 */
export const SIGN_IN_REDIRECTS: readonly string[] = ["http://localhost:*", "http://127.0.0.1:*"];

/** A public foreman's sign-in: the provider serving the OAuth routes, its sessions, and its end. */
export interface GoogleSignIn {
  readonly provider: AuthProvider<OAuthSession>;
  readonly sessions: GoogleSessions;
  stop(): void;
}

/**
 * fastmcp's `GoogleProvider` for `settings`: reached at `https://<domain_name>`, Google's callback
 * `/oauth/callback` under it, the client ID configured and its secret given, registration open to
 * `SIGN_IN_REDIRECTS` alone, PKCE by S256 alone, and a consent page before Google's (fastmcp's
 * default). Its sessions
 * are its own `authenticate`, which reads the request's bearer token alone.
 */
// TODO(re-evaluate when re-sign-in after apply is a complaint): keep tokens and the signing key in Secrets Manager
// TODO(re-evaluate when the foreman's memory or its rate of client registrations becomes a concern): bound
// client registrations. fastmcp keeps each one (up to 32 KB) in memory without limit or expiry until a
// restart; `tokenStorage` is pluggable, but the proxy also caches every registration in its own map, which
// no option reaches, so bounding it would mean patching fastmcp (4.30.18).
export async function googleSignIn(
  settings: ConfiguredPublic,
  clientSecret: SecretMaterial,
): Promise<GoogleSignIn> {
  const { GoogleProvider } = await import("fastmcp/auth");
  const provider = new GoogleProvider({
    baseUrl: `https://${settings.domain_name}`,
    clientId: settings.identity.client_id,
    clientSecret: clientSecret.reveal(),
    allowedRedirectUriPatterns: [...SIGN_IN_REDIRECTS],
    allowPlainPkce: false,
  });
  return {
    provider,
    sessions: {
      session: async ({ headers }) =>
        provider.authenticate({ headers } as unknown as IncomingMessage),
    },
    stop: () => provider.getProxy().destroy(),
  };
}
