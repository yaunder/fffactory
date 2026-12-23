/**
 * A public foreman's endpoint, as apply and status read it: the factory root's Terraform outputs,
 * read with the managed Terraform from the state in the state bucket (`Provisioner.output`, which
 * takes no state lock). Never DNS: whether the operator's CNAME exists is never asked.
 */
import {
  endpointUnread,
  type ForemanEndpoint,
  foremanEndpointOf,
} from "../domain/foreman-endpoint";
import type { FactoryInstance } from "../domain/instance";
import { diagnosticsFileOf, type Provisioner, type ProvisioningTarget } from "./provisioner";

/** Why the outputs could not be read, in fffactory's words, with where Terraform's are kept. */
function unreadReason(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const diagnostics = diagnosticsFileOf(error);
  return `Terraform's outputs could not be read: ${message}${
    diagnostics === undefined ? "" : `; its diagnostics are in ${diagnostics}`
  }`;
}

/**
 * `instance`'s public foreman's endpoint, from the factory root's outputs at `target`; undefined
 * without a public foreman, which reads nothing. A failure to read them, the target's included,
 * is the endpoint unknown with why, never the caller's failure.
 */
export async function readForemanEndpoint(
  provisioner: Provisioner,
  instance: FactoryInstance,
  target: () => Promise<ProvisioningTarget>,
): Promise<ForemanEndpoint | undefined> {
  const domainName = instance.foreman?.public?.domain_name;
  if (domainName === undefined) return undefined;
  try {
    return foremanEndpointOf(domainName, await provisioner.output(await target()));
  } catch (error) {
    return endpointUnread(domainName, unreadReason(error));
  }
}
