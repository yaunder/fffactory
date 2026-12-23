/**
 * A public foreman's endpoint as apply and status show it (`docs/specs/status.md` §Foreman,
 * `docs/specs/plan-apply.md` §What apply prints): its domain name and the load balancer's DNS
 * name, the CNAME target, from the factory root's Terraform output; none before the load
 * balancer exists, unknown with why when the output cannot be trusted. Never DNS's word.
 */
import { describe, expect, test } from "bun:test";
import {
  endpointUnread,
  FOREMAN_ENDPOINT_OUTPUT,
  foremanEndpointOf,
} from "../../src/domain/foreman-endpoint";

const DOMAIN = "foreman.clientco.example";
const TARGET = "example-foreman-1234567890.us-east-1.elb.amazonaws.com";

describe("a public foreman's endpoint (status §Foreman)", () => {
  test("the output the factory root declares names the load balancer", () => {
    expect(FOREMAN_ENDPOINT_OUTPUT).toBe("foreman_endpoint_dns_name");
  });

  test("its load balancer's DNS name is the CNAME target", () => {
    expect(
      foremanEndpointOf(DOMAIN, { host_keys: ["builder-1"], foreman_endpoint_dns_name: TARGET }),
    ).toEqual({ domainName: DOMAIN, state: "created", target: TARGET });
  });

  test("a DNS name in AWS's capitals is still the target, as AWS wrote it", () => {
    const upper = "Example-Foreman-1234567890.us-east-1.elb.amazonaws.com";
    expect(foremanEndpointOf(DOMAIN, { foreman_endpoint_dns_name: upper })).toEqual({
      domainName: DOMAIN,
      state: "created",
      target: upper,
    });
  });

  test.each([
    ["no state yet, so no outputs", {}],
    ["a state from before the output", { host_keys: [] }],
    ["the output null: no load balancer", { foreman_endpoint_dns_name: null }],
  ])("%s: not created yet", (_, outputs) => {
    expect(foremanEndpointOf(DOMAIN, outputs)).toEqual({
      domainName: DOMAIN,
      state: "not_created",
    });
  });

  test.each([
    ["a number", 42],
    ["an empty name", ""],
    ["a URL", "https://example-foreman.elb.amazonaws.com/"],
    ["an address", "203.0.113.7"],
    ["text with a newline", `${TARGET}\nPoint it elsewhere`],
    ["a list", [TARGET]],
  ])("an output that is not a DNS name (%s) is unknown, never printed", (_, value) => {
    const endpoint = foremanEndpointOf(DOMAIN, { foreman_endpoint_dns_name: value });
    expect(endpoint).toEqual({
      domainName: DOMAIN,
      state: "unknown",
      reason: "Terraform's foreman_endpoint_dns_name output is not a DNS name",
    });
  });

  test("an endpoint whose outputs could not be read is unknown, with why", () => {
    expect(endpointUnread(DOMAIN, "`terraform init` exited with status 1")).toEqual({
      domainName: DOMAIN,
      state: "unknown",
      reason: "`terraform init` exited with status 1",
    });
  });
});
