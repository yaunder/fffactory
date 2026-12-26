/**
 * Who the foreman admits (`docs/specs/foreman.md` §Authorization): the seam its
 * MCP server asks for every request, every tool's alike, given the whole request (its peer's
 * address and its headers), so the whole rule can be replaced at once. Today it is tailnet
 * identity: the peer, by its address alone, is resolved through the host's tailscaled
 * (`PeerIdentities`, the `tailscaled.ts` adapter on a host, a fake in tests); a user's device is
 * accepted, a tagged node (every worker, so every agent on one) and a peer that cannot be resolved
 * are refused. Which users reach the port at all is the operator's tailnet grant. An accepted
 * request carries who the caller is (`CallerIdentity`: `tailnet` and the device's user's login),
 * which the server gives its role (`domain/foreman-role.ts`: an operator only when the configured
 * operators name its login) and hands on to its tools, for the action log
 * (`domain/foreman-action.ts`). Reasons are fffactory's words, never an error's.
 */
import type { CallerIdentity } from "../domain/foreman-action";

/** A peer as the tailnet knows it: a user's device, a tagged node, or not known. */
export type PeerIdentity =
  | { readonly kind: "user"; readonly login: string }
  | { readonly kind: "tagged" }
  | { readonly kind: "unresolved"; readonly reason: string };

/** The port to the tailnet's view of a peer. */
export interface PeerIdentities {
  /** The peer at `address`, or unresolved with fffactory's reason. */
  whois(address: string): Promise<PeerIdentity>;
}

/**
 * Whether a request may reach the foreman: who it was accepted as, or why it is refused. A refusal
 * is `unauthenticated` when the request presents no identity at all, which a listener offering
 * sign-in answers with its challenge (401) rather than a refusal (403).
 */
export type Authorization =
  | { readonly ok: true; readonly identity: CallerIdentity }
  | { readonly ok: false; readonly reason: string; readonly unauthenticated?: true };

/** One request as the seam sees it: its peer's address, as the socket reports it, and its headers. */
export interface AuthorizationRequest {
  readonly address: string | undefined;
  readonly headers: Readonly<Record<string, string | readonly string[] | undefined>>;
}

/** Decides one request. */
export type Authorize = (request: AuthorizationRequest) => Promise<Authorization>;

const UNIDENTIFIED = "the peer could not be identified";

const refused = (reason: string): Authorization => ({ ok: false, reason });

/**
 * The tailnet-identity rule over `identities`, asked afresh for every request. It decides by the
 * peer's address alone, never a header: a forwarding header names whatever its sender likes.
 */
// TODO(re-evaluate when an operator must act without the tailnet): remove the tailnet listener once a public caller can be an operator
export function tailnetAuthorization(identities: PeerIdentities): Authorize {
  return async ({ address }) => {
    if (address === undefined || address === "")
      return refused(`${UNIDENTIFIED} (its address is unknown)`);
    let identity: PeerIdentity;
    try {
      identity = await identities.whois(address);
    } catch {
      return refused(UNIDENTIFIED);
    }
    switch (identity.kind) {
      case "user":
        return { ok: true, identity: { kind: "tailnet", login: identity.login } };
      case "tagged":
        return refused("a tagged node is refused; the foreman answers a user's device only");
      case "unresolved":
        return refused(`${UNIDENTIFIED} (${identity.reason})`);
    }
  };
}
