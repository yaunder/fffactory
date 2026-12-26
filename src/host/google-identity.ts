/**
 * Google Workspace identity (`docs/specs/foreman.md` §Authorization), the public listener's rule
 * behind the authorization seam (`Authorize`, `peer-identity.ts`): the request's sign-in, as the
 * foreman holds it (`GoogleSessions`; fastmcp's `GoogleProvider` on a host, a fake in tests), must
 * carry the `hd` claim of Google's ID token equal to the factory's hosted domain, compared without
 * case, and a verified email, which is the accepted login, handed on as a `google_workspace`
 * identity (`CallerIdentity`) for the action log. A personal account has no `hd`; an email suffix
 * is never the check, since a personal account can carry an address in the hosted domain.
 * Reasons are fffactory's words, never Google's, a claim's or an error's, and name no domain.
 *
 * `googleSignIn` is the adapter: fastmcp's `GoogleProvider`, an OAuth proxy in front of Google,
 * imported only once a public listener starts. Its client secret is handed to it in memory alone;
 * its tokens, its signing key and the clients it registers, at most `MAX_CLIENT_REGISTRATIONS`
 * since it started, live in memory, so every restart signs everyone out.
 */
import type { AuthProvider, OAuthProxy, OAuthSession } from "fastmcp/auth";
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

/**
 * The most clients a public foreman's sign-in registers since it started, each up to fastmcp's
 * 32 KB, which it keeps twice (saved and cached), about 13 MB in all; it refuses the next until a
 * restart, since fastmcp keeps every registration, unauthenticated, in memory with no expiry.
 */
export const MAX_CLIENT_REGISTRATIONS = 200;

/** A public foreman's sign-in: the provider serving the OAuth routes, its sessions, and its end. */
export interface GoogleSignIn {
  readonly provider: AuthProvider<OAuthSession>;
  readonly sessions: GoogleSessions;
  stop(): void;
}

/**
 * fastmcp's `GoogleProvider` for `settings`: reached at `https://<domain_name>`, Google's callback
 * `/oauth/callback` under it, the client ID configured and its secret given, registration open to
 * `SIGN_IN_REDIRECTS` alone and bounded (`boundRegistrations`), PKCE by S256 alone, and a consent
 * page before Google's (fastmcp's default). Its sessions
 * are its own `authenticate`, which reads the request's bearer token alone.
 */
// TODO(re-evaluate when re-sign-in after apply is a complaint): keep tokens and the signing key in Secrets Manager
export async function googleSignIn(
  settings: ConfiguredPublic,
  clientSecret: SecretMaterial,
): Promise<GoogleSignIn> {
  const { GoogleProvider, OAuthProxyError } = await import("fastmcp/auth");
  const provider = new GoogleProvider({
    baseUrl: `https://${settings.domain_name}`,
    clientId: settings.identity.client_id,
    clientSecret: clientSecret.reveal(),
    allowedRedirectUriPatterns: [...SIGN_IN_REDIRECTS],
    allowPlainPkce: false,
  });
  boundRegistrations(
    provider.getProxy(),
    () =>
      new OAuthProxyError(
        "temporarily_unavailable",
        `the foreman holds ${MAX_CLIENT_REGISTRATIONS} client registrations, as many as it keeps; it registers more once restarted`,
        503,
      ),
  );
  return {
    provider,
    sessions: {
      session: async ({ headers }) =>
        provider.authenticate({ headers } as unknown as IncomingMessage),
    },
    stop: () => provider.getProxy().destroy(),
  };
}

/**
 * Bounds `proxy`'s registrations to `MAX_CLIENT_REGISTRATIONS` since start, refusing each past it
 * with `refusal()`, an OAuth error. fastmcp's `/oauth/register` route calls this very method of
 * the provider's proxy (`tests/host/google-identity.test.ts` pins it), and no option of fastmcp's
 * reaches the map it caches registrations in. A slot is taken before fastmcp's own checks and given
 * back when they refuse, so concurrent registrations never pass the bound and a refused one never
 * counts.
 */
function boundRegistrations(proxy: OAuthProxy, refusal: () => Error): void {
  const register = proxy.registerClient.bind(proxy);
  let held = 0;
  proxy.registerClient = async (request) => {
    if (held >= MAX_CLIENT_REGISTRATIONS) throw refusal();
    held += 1;
    try {
      return await register(request);
    } catch (error) {
      held -= 1;
      throw error;
    }
  };
}
