/**
 * A public foreman's endpoint as apply and status show it (`docs/specs/status.md` §Foreman,
 * `docs/specs/plan-apply.md` §What apply prints): its domain name, from factory.json, and its
 * load balancer's DNS name, the target of the operator's CNAME, from the factory root's
 * Terraform output. fffactory manages no DNS: nothing here says whether the CNAME exists.
 */
import { isDomainName } from "./instance";

/** The factory root's output naming a public foreman's load balancer; null without one. */
export const FOREMAN_ENDPOINT_OUTPUT = "foreman_endpoint_dns_name";

/**
 * `created`: the load balancer exists, `target` its DNS name. `not_created`: the state records
 * none yet, as before the apply that creates it. `unknown`: the outputs could not be read, or
 * named something that is not a DNS name, `reason` saying why.
 */
export type ForemanEndpoint = { readonly domainName: string } & (
  | { readonly state: "created"; readonly target: string }
  | { readonly state: "not_created" }
  | { readonly state: "unknown"; readonly reason: string }
);

/** An endpoint whose outputs could not be read, `reason` in fffactory's words. */
export const endpointUnread = (domainName: string, reason: string): ForemanEndpoint => ({
  domainName,
  state: "unknown",
  reason,
});

/**
 * The endpoint of the public foreman reached at `domainName`, from the factory root's outputs:
 * an output that is not a DNS name is never printed, since it would become the operator's CNAME.
 */
export function foremanEndpointOf(
  domainName: string,
  outputs: Readonly<Record<string, unknown>>,
): ForemanEndpoint {
  const target = Object.hasOwn(outputs, FOREMAN_ENDPOINT_OUTPUT)
    ? outputs[FOREMAN_ENDPOINT_OUTPUT]
    : null;
  if (target === null || target === undefined) return { domainName, state: "not_created" };
  if (typeof target !== "string" || !isDomainName(target.toLowerCase()))
    return endpointUnread(
      domainName,
      `Terraform's ${FOREMAN_ENDPOINT_OUTPUT} output is not a DNS name`,
    );
  return { domainName, state: "created", target };
}
