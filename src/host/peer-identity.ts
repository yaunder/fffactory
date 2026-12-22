/**
 * Who may read and act through the foreman (`docs/specs/foreman.md` §Authorization): the seam its
 * MCP server asks for every request, every tool's alike, so the whole rule can be replaced at
 * once. Today it is tailnet identity: the peer, by its address, is resolved through the host's
 * tailscaled (`PeerIdentities`, the `tailscaled.ts` adapter on a host, a fake in tests); a user's
 * device is accepted, a tagged node (every worker, so every agent on one) and a peer that cannot
 * be resolved are refused. Which users reach the port at all is the operator's tailnet grant. An
 * accepted request carries who the caller is (`CallerIdentity`: `tailnet` and the device's user's
 * login), which the server hands on to its tools, for the action log (`domain/foreman-action.ts`):
 * until the foreman has roles, the log is the control over who acted. Reasons are fffactory's
 * words, never an error's.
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

/** Whether a request may reach the foreman: who it was accepted as, or why it is refused. */
export type Authorization =
  | { readonly ok: true; readonly identity: CallerIdentity }
  | { readonly ok: false; readonly reason: string };

/** Decides one request by its peer's address, as the socket reports it. */
export type Authorize = (address: string | undefined) => Promise<Authorization>;

const UNIDENTIFIED = "the peer could not be identified";

const refused = (reason: string): Authorization => ({ ok: false, reason });

/** The tailnet-identity rule over `identities`, asked afresh for every request. */
// TODO(re-evaluate when the public foreman (#237) lands): replace tailnet identity
export function tailnetAuthorization(identities: PeerIdentities): Authorize {
  return async (address) => {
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
