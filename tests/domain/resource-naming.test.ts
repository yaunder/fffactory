import { describe, expect, test } from "bun:test";
import type { FactoryId, FactoryInstance, HostKey } from "../../src/domain/instance";
import {
  archiveBucketName,
  carriesFactoryId,
  FACTORY_ID_TAG,
  foremanEndpointName,
  HOST_KEY_TAG,
  hostName,
  namespaced,
  secondarySubnetName,
  stateBucketSuffix,
} from "../../src/domain/resource-naming";

const factory = (id: string) => id as FactoryId;
const host = (key: string) => key as HostKey;

describe("resource naming (provisioning §Resources and namespacing)", () => {
  test("a resource name is the factory ID, a hyphen and the resource's own name", () => {
    expect(namespaced(factory("fff-k3x9q2ab"), "host")).toBe("fff-k3x9q2ab-host");
  });

  test("a host's Tailscale hostname is the factory ID, a hyphen and the host key", () => {
    expect(hostName(factory("fff-k3x9q2ab"), host("builder-1"))).toBe("fff-k3x9q2ab-builder-1");
  });

  test("the longest factory ID and host key still make a DNS label", () => {
    const name = hostName(factory("a".repeat(20)), host("b".repeat(32)));
    expect(name.length).toBe(53);
    expect(name.length).toBeLessThanOrEqual(63);
  });

  test("a name carries the factory ID only as its prefix, followed by a hyphen and more", () => {
    const id = factory("fff-k3x9q2ab");
    expect(carriesFactoryId("fff-k3x9q2ab-vpc", id)).toBe(true);
    expect(carriesFactoryId("fff-k3x9q2ab", id)).toBe(false);
    expect(carriesFactoryId("fff-k3x9q2ab-", id)).toBe(false);
    expect(carriesFactoryId("fff-k3x9q2abc-vpc", id)).toBe(false);
    expect(carriesFactoryId("software-factory-host", id)).toBe(false);
    expect(carriesFactoryId("vpc-fff-k3x9q2ab", id)).toBe(false);
  });

  test("two generated factory IDs never share a name", () => {
    const suffixes = [
      "vpc",
      "igw",
      "public",
      "public-2",
      "hosts-",
      "host",
      "read-secrets",
      "foreman",
      "builder-1",
    ];
    const a = factory("fff-aaaa1111");
    const b = factory("fff-bbbb2222");
    const namesOf = (id: FactoryId) => new Set(suffixes.map((suffix) => namespaced(id, suffix)));
    const shared = [...namesOf(a)].filter((name) => namesOf(b).has(name));
    expect(shared).toEqual([]);
    for (const name of namesOf(a)) expect(carriesFactoryId(name, b)).toBe(false);
  });

  describe("a public foreman's names, reserved (instance-configuration §Public foreman)", () => {
    test("its load balancer, target group and web ACL are the factory ID and foreman", () => {
      expect(foremanEndpointName(factory("fff-k3x9q2ab"))).toBe("fff-k3x9q2ab-foreman");
    });

    test("they fit a load balancer's and a target group's 32 characters for every factory ID", () => {
      const name = foremanEndpointName(factory("a".repeat(20)));
      expect(name.length).toBeLessThanOrEqual(32);
      expect(carriesFactoryId(name, factory("a".repeat(20)))).toBe(true);
    });

    test("the second public subnet is the first's name and 2", () => {
      expect(secondarySubnetName(factory("fff-k3x9q2ab"))).toBe("fff-k3x9q2ab-public-2");
    });
  });

  test("the state bucket's suffix is what follows the factory ID and a hyphen", () => {
    const id = factory("example");
    expect(stateBucketSuffix(id, "example-fffactory-state-123456789012")).toBe(
      "fffactory-state-123456789012",
    );
    expect(stateBucketSuffix(id, "fffactory-state")).toBeUndefined();
    expect(stateBucketSuffix(id, "examples-state")).toBeUndefined();
  });

  describe("the log archive's bucket name (instance configuration §Log archive)", () => {
    const enabled = (factoryId: string, region: string): FactoryInstance => ({
      schema_version: 2,
      factory_id: factory(factoryId),
      aws: { account_id: "123456789012", region },
      log_archive: { enabled: true },
    });

    test("is derived in the account-regional namespace: ID, logs, account, Region and -an", () => {
      expect(archiveBucketName(enabled("fff-k3x9q2ab", "us-east-1"))).toBe(
        "fff-k3x9q2ab-logs-123456789012-us-east-1-an",
      );
    });

    test("carries the factory ID, as every factory resource name does", () => {
      const name = archiveBucketName(enabled("example", "eu-west-2")) as string;
      expect(carriesFactoryId(name, factory("example"))).toBe(true);
    });

    test("the longest factory ID and the longest Region names fit S3's 63 characters", () => {
      // Among the longest AWS Region names, partition Regions such as us-isof-south-1.
      for (const region of ["ap-southeast-5", "us-isof-south-1", "us-gov-west-1"]) {
        const name = archiveBucketName(enabled("a".repeat(20), region)) as string;
        expect(name.length).toBeLessThanOrEqual(63);
      }
    });

    test("is undefined when factory.json does not enable the archive", () => {
      const instance = enabled("example", "us-east-1");
      expect(archiveBucketName({ ...instance, log_archive: undefined })).toBeUndefined();
      expect(archiveBucketName({ ...instance, log_archive: { enabled: false } })).toBeUndefined();
    });

    test("is undefined while the factory ID, account or Region it derives from is absent", () => {
      const instance = enabled("example", "us-east-1");
      expect(archiveBucketName({ ...instance, factory_id: undefined })).toBeUndefined();
      expect(archiveBucketName({ ...instance, aws: { region: "us-east-1" } })).toBeUndefined();
      expect(
        archiveBucketName({ ...instance, aws: { account_id: "123456789012" } }),
      ).toBeUndefined();
    });
  });

  test("resources are tagged with the factory ID and host key under fffactory: keys", () => {
    expect(FACTORY_ID_TAG).toBe("fffactory:factory-id");
    expect(HOST_KEY_TAG).toBe("fffactory:host-key");
  });
});
