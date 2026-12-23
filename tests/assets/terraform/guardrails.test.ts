import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import example from "../../../examples/factory.json";
import publicExample from "../../../examples/factory-public-foreman.json";
import {
  projectArchiveVariables,
  projectBackendVariables,
  projectFactoryVariables,
} from "../../../src/application/project-terraform-inputs";
import { FOREMAN_ENDPOINT_IDLE_TIMEOUT_S, FOREMAN_PUBLIC_PORT } from "../../../src/domain/foreman";
import { parseFactoryInstance } from "../../../src/domain/instance";
import { FACTORY_STATE_KEY } from "../../../src/domain/plan";
import { HOST_KEYS_OUTPUT } from "../../../src/domain/stable-host-keys";
import { FOREMAN_HEALTH_PATH } from "../../../src/host/foreman-server";
import {
  type HclBlock,
  objectEntries,
  parseHcl,
  stringList,
  stringLiteral,
} from "../../support/hcl";
import { checkTerraformGuardrails } from "../../support/terraform-guardrails";

const MODULES = join(import.meta.dir, "../../../assets/terraform");
const FIXTURES = join(import.meta.dir, "fixtures");
const ROOT_MODULES = ["factory", "backend", "archive"];

async function violations(fixture: string) {
  return (await checkTerraformGuardrails(join(FIXTURES, fixture))).violations;
}

/** The root module's variables whose default is null: those the projection may leave out. */
async function nullDefaultsOf(root: string): Promise<string[]> {
  const path = join(MODULES, root, "variables.tf");
  return parseHcl(await readFile(path, "utf8"), path)
    .blocks.filter(
      (block) =>
        block.type === "variable" &&
        block.body.attributes.some(
          ({ name, expression }) => name === "default" && expression === "null",
        ),
    )
    .map((block) => block.labels[0] as string)
    .sort();
}

async function variablesOf(root: string): Promise<string[]> {
  const path = join(MODULES, root, "variables.tf");
  return parseHcl(await readFile(path, "utf8"), path)
    .blocks.filter((block) => block.type === "variable")
    .map((block) => block.labels[0] as string)
    .sort();
}

describe("guardrails over the shipped Terraform modules (provisioning §Guardrails)", () => {
  test("the modules pass every guardrail", async () => {
    const report = await checkTerraformGuardrails(MODULES);
    expect(report.violations).toEqual([]);
    expect(report.resources).toContain("aws_iam_role.host");
    expect(report.resources).toContain("aws_instance.host");
    expect(report.resources).toContain("aws_s3_bucket.state");
    expect(report.resources).toContain("aws_s3_bucket.archive");
    expect(report.resources).toContain("aws_s3_bucket_abac.archive");
    expect(report.resources.length).toBeGreaterThanOrEqual(17);
  });

  test("a deliberately unprefixed fixture fails on every unprefixed name", async () => {
    expect(await violations("unprefixed")).toEqual([
      { at: "main.tf:3", message: "aws_iam_role.host: name does not start with the factory ID" },
      { at: "main.tf:8", message: "aws_vpc.factory: tags.Name does not start with the factory ID" },
      {
        at: "main.tf:13",
        message: "aws_security_group.hosts: name_prefix does not start with the factory ID",
      },
      {
        at: "main.tf:13",
        message: "aws_security_group.hosts: tags.Name does not start with the factory ID",
      },
      {
        at: "main.tf:18",
        message:
          "aws_instance.host: root_block_device.tags.Name does not start with the factory ID",
      },
      { at: "main.tf:26", message: "aws_instance.host: tags overrides the factory-ID tag" },
      {
        at: "main.tf:29",
        message: "aws_s3_bucket.state: bucket does not start with the factory ID",
      },
      { at: "main.tf:33", message: "aws_subnet.public: has no tags.Name" },
      { at: "main.tf:37", message: "aws_eip.host: resource type has no naming rule" },
    ]);
  });

  test("mutating IAM statements not conditioned on the factory-ID tag fail", async () => {
    const statement = (line: number, problem: string) => ({
      at: `main.tf:${line}`,
      message: `data.aws_iam_policy_document.hosts: statement ${problem}`,
    });
    const untagged = (action: string) =>
      `allows ${action} without a StringEquals condition on the factory-ID resource tag`;
    expect(await violations("untagged-iam")).toEqual([
      statement(4, untagged("ec2:TerminateInstances")),
      statement(10, untagged("ec2:StopInstances")),
      statement(23, untagged("ec2:RebootInstances")),
      statement(35, untagged("*")),
      statement(41, "is a resource policy statement allowing more than sts:AssumeRole"),
      statement(50, "uses not_actions, which the guardrail cannot read"),
      statement(56, "has actions that are not a list of literal strings"),
      statement(62, "trusts principals other than named AWS services"),
      statement(72, "trusts principals other than named AWS services"),
      statement(82, "uses not_principals, which the guardrail cannot read"),
    ]);
  });

  test("tag-conditioned, read-only, trust and deny statements pass, a conditional document's among them", async () => {
    expect(await violations("tagged-iam")).toEqual([]);
  });

  test("a policy the guardrail cannot read fails rather than being trusted", async () => {
    expect(await violations("unreadable")).toEqual([
      {
        at: "extra.tf.json:1",
        message: "Terraform JSON configuration cannot be read by the guardrail",
      },
      {
        at: "main.tf:5",
        message:
          "aws_iam_role.host: assume_role_policy is not an aws_iam_policy_document the guardrail can read",
      },
      {
        at: "main.tf:13",
        message:
          "aws_iam_role_policy.inline: policy is not an aws_iam_policy_document the guardrail can read",
      },
      {
        at: "main.tf:19",
        message:
          "data.aws_iam_policy_document.merged: source_policy_documents cannot be read by the guardrail",
      },
      {
        at: "main.tf:21",
        message:
          'data.aws_iam_policy_document.merged: dynamic "statement" cannot be read by the guardrail',
      },
      {
        at: "main.tf:28",
        message:
          "data.aws_iam_policy_document.merged: statement has an effect that is not a literal",
      },
      {
        at: "main.tf:34",
        message: "aws_iam_role_policy_attachment.admin: resource type has no naming rule",
      },
      // Flagged as a policy in its own right, so classifying the attachment's type in
      // NAMED_RESOURCES would not let an attached policy through.
      {
        at: "main.tf:36",
        message:
          "aws_iam_role_policy_attachment.admin: policy_arn is a policy the guardrail cannot read",
      },
      {
        at: "main.tf:43",
        message:
          "aws_iam_role_policy.indexed: policy is not an aws_iam_policy_document the guardrail can read",
      },
    ]);
  });

  test("a dynamic block, in a resource or a policy document at any depth, fails", async () => {
    expect(await violations("dynamic")).toEqual([
      {
        at: "main.tf:7",
        message: 'aws_iam_role.host: dynamic "inline_policy" cannot be read by the guardrail',
      },
      {
        at: "main.tf:21",
        message:
          'data.aws_iam_policy_document.trust: dynamic "principals" cannot be read by the guardrail',
      },
      {
        at: "main.tf:40",
        message:
          'data.aws_iam_policy_document.trust: dynamic "not_principals" cannot be read by the guardrail',
      },
    ]);
  });

  test("a resource setting the factory-ID tag to anything else, at any depth, fails", async () => {
    expect(await violations("tag-override")).toEqual([
      {
        at: "main.tf:8",
        message: "aws_instance.host: root_block_device.tags overrides the factory-ID tag",
      },
      { at: "main.tf:11", message: "aws_instance.host: volume_tags overrides the factory-ID tag" },
      {
        at: "main.tf:18",
        message: "aws_instance.merged: volume_tags is not an object the guardrail can read",
      },
      // A templated key could name the factory-ID tag, so the whole object is unreadable, its
      // Name included; an escaped `$${` is a plain literal.
      { at: "main.tf:27", message: "aws_instance.templated: has no root_block_device.tags.Name" },
      {
        at: "main.tf:29",
        message: "aws_instance.templated: volume_tags is not an object the guardrail can read",
      },
      {
        at: "main.tf:32",
        message:
          "aws_instance.templated: root_block_device.tags is not an object the guardrail can read",
      },
    ]);
  });

  test("top-level blocks, data sources and provisioners outside the allowlist fail", async () => {
    expect(await violations("escape-hatches")).toEqual([
      { at: "main.tf:4", message: "import blocks are not allowed by the guardrail" },
      { at: "main.tf:9", message: "moved blocks are not allowed by the guardrail" },
      { at: "main.tf:14", message: "removed blocks are not allowed by the guardrail" },
      { at: "main.tf:18", message: "check blocks are not allowed by the guardrail" },
      {
        at: "main.tf:29",
        message: "data.aws_iam_role.admin: data source type is not allowed by the guardrail",
      },
      {
        at: "main.tf:40",
        message: "aws_instance.host: provisioner blocks are not allowed by the guardrail",
      },
      {
        at: "main.tf:43",
        message: "aws_instance.host: connection blocks are not allowed by the guardrail",
      },
      {
        at: "main.tf:48",
        message: "aws_instance.host: connection blocks are not allowed by the guardrail",
      },
    ]);
  });

  test("a symbolic link anywhere in the checked tree fails, since Terraform follows it", async () => {
    const scratch = await mkdtemp(join(tmpdir(), "fffactory-guardrails-"));
    try {
      const outside = join(scratch, "outside");
      const tree = join(scratch, "modules");
      await mkdir(outside);
      await mkdir(join(tree, "child"), { recursive: true });
      await writeFile(join(outside, "evil.tf"), 'resource "aws_eip" "x" {}\n');
      await writeFile(join(tree, "child", "main.tf"), "");
      await symlink(join(outside, "evil.tf"), join(tree, "child", "evil.tf"));
      await symlink(join(outside, "evil.tf"), join(tree, "child", "evil.tf.json"));
      await symlink(outside, join(tree, "linked"));
      const link = "is a symbolic link, which the guardrail does not follow";
      expect((await checkTerraformGuardrails(tree)).violations).toEqual([
        { at: "child/evil.tf:1", message: link },
        { at: "child/evil.tf.json:1", message: link },
        { at: "linked:1", message: link },
      ]);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });

  test("module calls must be local modules the check reads, passed the factory ID", async () => {
    const local = "is not a local module the guardrail checks";
    const passes = "does not pass factory_id = var.factory_id";
    expect(await violations("module-calls")).toEqual([
      { at: "main.tf:3", message: `module.registry: source ${local}` },
      { at: "main.tf:8", message: `module.git: source ${local}` },
      { at: "main.tf:13", message: `module.outside: source ${local}` },
      { at: "main.tf:18", message: `module.missing: source ${local}` },
      { at: "main.tf:23", message: `module.no_factory_id: ${passes}` },
      { at: "main.tf:27", message: `module.other_factory_id: ${passes}` },
    ]);
  });

  test("only root modules configure the provider, each tagging with the factory ID, and root variables have no default but null", async () => {
    expect(await violations("root")).toEqual([
      {
        at: "empty/.terraform.lock.hcl:1",
        message: "the root module does not configure the AWS provider",
      },
      { at: "main.tf:5", message: "the provider does not tag every resource with the factory ID" },
      {
        at: "main.tf:15",
        message: "variable region has a default; factory.json must be its only source",
      },
      {
        at: "main.tf:25",
        message: "variable empty_section has a default; factory.json must be its only source",
      },
      { at: "modules/child/main.tf:1", message: "only a root module may configure a provider" },
      {
        at: "no-provider/.terraform.lock.hcl:1",
        message: "the root module does not configure the AWS provider",
      },
    ]);
  });

  test("Terraform override files fail, since Terraform merges them into other blocks", async () => {
    const override = "is a Terraform override file, which the guardrail does not merge";
    expect(await violations("overrides")).toEqual([
      { at: "iam_override.tf:1", message: override },
      { at: "iam_override.tf.json:1", message: override },
      { at: "override.tf:1", message: override },
      { at: "override.tf.json:1", message: override },
    ]);
  });

  test("only the AWS provider, and only an S3 backend in a root module, are allowed", async () => {
    expect(await violations("providers")).toEqual([
      {
        at: "main.tf:6",
        message: 'backend "local": only an s3 backend is allowed by the guardrail',
      },
      { at: "main.tf:8", message: "cloud blocks are not allowed by the guardrail" },
      {
        at: "main.tf:16",
        message: "required provider null: only hashicorp/aws is allowed by the guardrail",
      },
      {
        at: "main.tf:24",
        message: "required provider aws: only hashicorp/aws is allowed by the guardrail",
      },
      { at: "main.tf:36", message: 'provider "null": only aws is allowed by the guardrail' },
      {
        at: "modules/child/main.tf:2",
        message: 'backend "s3": only a root module may configure a backend',
      },
    ]);
  });

  test("each root module's lockfile pins the provider version its configuration requires", async () => {
    for (const root of ROOT_MODULES) {
      const versions = await readFile(join(MODULES, root, "versions.tf"), "utf8");
      const lockfile = await readFile(join(MODULES, root, ".terraform.lock.hcl"), "utf8");
      const required = /version\s*=\s*"([0-9.]+)"/.exec(versions)?.[1];
      expect(required).toMatch(/^\d+\.\d+\.\d+$/);
      expect(lockfile).toContain(`version     = "${required}"`);
      expect(lockfile).toContain(`constraints = "${required}"`);
    }
  });

  test("the factory root keeps its state where plan freshness reads its revision", async () => {
    const versions = parseHcl(
      await readFile(join(MODULES, "factory", "versions.tf"), "utf8"),
      "factory/versions.tf",
    );
    const terraform = versions.blocks.find((block) => block.type === "terraform");
    const backend = terraform?.body.blocks.find((block) => block.type === "backend");
    expect(backend?.labels).toEqual(["s3"]);
    const key = backend?.body.attributes.find((attribute) => attribute.name === "key");
    expect(stringLiteral(key?.expression ?? "")).toBe(FACTORY_STATE_KEY);
  });

  test("the factory root outputs the host keys its state records", async () => {
    const outputs = parseHcl(
      await readFile(join(MODULES, "factory", "outputs.tf"), "utf8"),
      "factory/outputs.tf",
    );
    expect(
      outputs.blocks.some(
        (block) => block.type === "output" && block.labels[0] === HOST_KEYS_OUTPUT,
      ),
    ).toBe(true);
  });

  test("the archive root keeps its bucket: prevent_destroy, and no expiry, Object Lock or KMS", async () => {
    const path = join(MODULES, "modules", "log-archive", "main.tf");
    const source = await readFile(path, "utf8");
    const resources = parseHcl(source, path).blocks.filter((block) => block.type === "resource");
    const bucket = resources.find((block) => block.labels.join(".") === "aws_s3_bucket.archive");
    const lifecycle = bucket?.body.blocks.find((block) => block.type === "lifecycle");
    const prevent = lifecycle?.body.attributes.find(({ name }) => name === "prevent_destroy");
    expect(prevent?.expression).toBe("true");
    for (const forbidden of [
      "aws_s3_bucket_lifecycle_configuration",
      "aws_s3_bucket_object_lock_configuration",
      "aws_kms_key",
    ])
      expect(resources.map((block) => block.labels[0])).not.toContain(forbidden);
    expect(source).not.toMatch(/object_lock_enabled\s*=\s*true|aws:kms|force_destroy\s*=\s*true/);
  });

  test("an empty factory's projection passes the hosts variable: no validation requires a host", async () => {
    const parsed = parseFactoryInstance({ ...example, hosts: [], foreman: undefined });
    if (!parsed.valid) throw new Error("the empty example instance is invalid");
    const projection = projectFactoryVariables(parsed.instance, []);
    expect(projection.ok && projection.variables.hosts).toEqual({});
    const path = join(MODULES, "factory", "variables.tf");
    const hosts = parseHcl(await readFile(path, "utf8"), path).blocks.find(
      (block) => block.type === "variable" && block.labels[0] === "hosts",
    );
    const conditions = (hosts?.body.blocks ?? [])
      .filter((block) => block.type === "validation")
      .map((block) => block.body.attributes.find(({ name }) => name === "condition")?.expression);
    expect(conditions.length).toBeGreaterThan(0);
    for (const condition of conditions) expect(condition).not.toContain("length(var.hosts)");
  });

  test("security group and WAF descriptions are literals in the characters AWS accepts: no apostrophe", async () => {
    const described = await describedResources();
    const offenders = described.filter(
      ({ expression, pattern }) => !pattern.test(stringLiteral(expression) ?? "\u0000"),
    );
    expect(offenders.map(({ at, expression }) => `${at}: ${expression}`)).toEqual([]);
    expect(described.length).toBeGreaterThanOrEqual(8);
  });

  test("the projection supplies exactly each root module's variables, a public foreman's only when declared", async () => {
    const parsed = parseFactoryInstance(example);
    if (!parsed.valid) throw new Error("the example instance is invalid");
    const factory = projectFactoryVariables(parsed.instance, []);
    const backend = projectBackendVariables(parsed.instance);
    const archive = projectArchiveVariables(parsed.instance);
    const optional = await nullDefaultsOf("factory");
    expect(optional).toEqual(["public_foreman"]);
    expect(factory.ok && Object.keys(factory.variables).sort()).toEqual(
      (await variablesOf("factory")).filter((name) => !optional.includes(name)),
    );
    const publicParsed = parseFactoryInstance(publicExample);
    if (!publicParsed.valid) throw new Error("the public foreman's example instance is invalid");
    const publicFactory = projectFactoryVariables(publicParsed.instance, []);
    expect(publicFactory.ok && Object.keys(publicFactory.variables).sort()).toEqual(
      await variablesOf("factory"),
    );
    expect(backend.ok && Object.keys(backend.variables).sort()).toEqual(
      await variablesOf("backend"),
    );
    expect(archive.ok && Object.keys(archive.variables).sort()).toEqual(
      await variablesOf("archive"),
    );
  });
});

/** The characters AWS accepts in a security group's description; a rule's are the same but `&`. */
const GROUP_DESCRIPTION = /^[a-zA-Z0-9. _\-:/()#,@[\]+=&;{}!$*]*$/;
const RULE_DESCRIPTION = /^[a-zA-Z0-9. _\-:/()#,@[\]+=;{}!$*]*$/;
/** WAFv2's description pattern, for a web ACL, an IP set or any other WAF resource. */
const WAF_DESCRIPTION = /^[\w+=:#@/\-,.][\w+=:#@/\-,.\s]+[\w+=:#@/\-,.]$/;

/** The description pattern AWS applies to a resource of `type`, or undefined for none checked. */
function descriptionPattern(type: string): RegExp | undefined {
  if (type === "aws_security_group") return GROUP_DESCRIPTION;
  if (/^aws_(vpc_)?security_group(_ingress|_egress)?_rule$/.test(type)) return RULE_DESCRIPTION;
  return type.startsWith("aws_wafv2_") ? WAF_DESCRIPTION : undefined;
}

/** A `description` AWS checks, where it is and the characters it may hold. */
interface Described {
  readonly at: string;
  readonly expression: string;
  readonly pattern: RegExp;
}

/** `block`'s description and its inline rules', each with the pattern AWS applies. */
function descriptionsOf(block: HclBlock, file: string, pattern: RegExp): Described[] {
  const inline = block.body.blocks.filter(({ type }) => type === "ingress" || type === "egress");
  return [
    { at: block, pattern },
    ...inline.map((rule) => ({ at: rule, pattern: RULE_DESCRIPTION })),
  ].flatMap(({ at, pattern: allowed }) => {
    const expression = expressionOf(at, "description");
    return expression === undefined
      ? []
      : [{ at: `${file}:${at.line}`, expression, pattern: allowed }];
  });
}

/**
 * Every description of a security group, security group rule or WAF resource in the shipped
 * Terraform, which AWS refuses only at apply when it holds another character.
 */
async function describedResources(): Promise<Described[]> {
  const files = (await readdir(MODULES, { recursive: true }))
    .filter((name) => name.endsWith(".tf"))
    .sort();
  const described: Described[] = [];
  for (const name of files) {
    const path = join(MODULES, name);
    for (const block of parseHcl(await readFile(path, "utf8"), path).blocks) {
      const pattern =
        block.type === "resource" ? descriptionPattern(block.labels[0] ?? "") : undefined;
      if (pattern !== undefined) described.push(...descriptionsOf(block, name, pattern));
    }
  }
  return described;
}

/** Every top-level block of the module at `module`, a path under `assets/terraform`. */
async function blocksOf(module: string): Promise<HclBlock[]> {
  const directory = join(MODULES, module);
  const files = (await readdir(directory)).filter((name) => name.endsWith(".tf")).sort();
  const parsed = await Promise.all(
    files.map(async (name) => {
      const path = join(directory, name);
      return parseHcl(await readFile(path, "utf8"), path).blocks;
    }),
  );
  return parsed.flat();
}

const MODULE_DIRECTORIES = [
  "factory",
  "backend",
  "archive",
  ...["network", "host-identity", "hosts", "foreman-endpoint", "state-bucket", "log-archive"].map(
    (module) => `modules/${module}`,
  ),
];

/** The `resource` blocks of `type` in `blocks`. */
const resources = (blocks: readonly HclBlock[], type: string) =>
  blocks.filter((block) => block.type === "resource" && block.labels[0] === type);

/** The one block of `type` labelled `labels` in `blocks`. */
function only(blocks: readonly HclBlock[], type: string, ...labels: string[]): HclBlock {
  const found = blocks.filter(
    (block) => block.type === type && block.labels.join(".") === labels.join("."),
  );
  if (found.length !== 1) throw new Error(`no single ${type} ${labels.join(".")}`);
  return found[0] as HclBlock;
}

/** The expression of `block`'s attribute `name`, or undefined. */
const expressionOf = (block: HclBlock | undefined, name: string) =>
  block?.body.attributes.find((attribute) => attribute.name === name)?.expression;

/** The nested blocks of `type` in `block`. */
const nested = (block: HclBlock | undefined, type: string) =>
  block?.body.blocks.filter((child) => child.type === type) ?? [];

/** Every resource of every shipped module, by module. */
async function everyResource(type: string): Promise<{ module: string; block: HclBlock }[]> {
  const all = await Promise.all(
    MODULE_DIRECTORIES.map(async (module) =>
      resources(await blocksOf(module), type).map((block) => ({ module, block })),
    ),
  );
  return all.flat();
}

const PUBLIC_ONLY = "var.public_foreman == null ? 0 : 1";

describe("a public foreman's front door (provisioning §Guardrails)", () => {
  test("exists only for a public foreman: none of its resources without foreman.public", async () => {
    const root = await blocksOf("factory");
    expect(expressionOf(only(root, "module", "foreman_endpoint"), "count")).toBe(PUBLIC_ONLY);
    const network = only(root, "module", "network");
    expect(expressionOf(network, "secondary_subnet")).toStartWith(
      "var.public_foreman == null ? null :",
    );
    const hosts = only(root, "module", "hosts");
    expect(expressionOf(hosts, "foreman_public_listener")).toStartWith(
      "var.public_foreman == null ? null :",
    );
    const subnets = await blocksOf("modules/network");
    for (const name of ["aws_subnet.secondary", "aws_route_table_association.secondary"])
      expect(expressionOf(only(subnets, "resource", ...name.split(".")), "count")).toBe(
        "var.secondary_subnet == null ? 0 : 1",
      );
  });

  test("the hosts' security group admits only the public listener, from the load balancer's group alone, and only for a public foreman", async () => {
    // No inline ingress and no legacy rule resource anywhere: every ingress rule is read here.
    for (const { block } of await everyResource("aws_security_group"))
      expect(nested(block, "ingress")).toEqual([]);
    expect(await everyResource("aws_security_group_rule")).toEqual([]);
    const ingress = await everyResource("aws_vpc_security_group_ingress_rule");
    const onHosts = ingress.filter(({ module }) => module === "modules/hosts");
    expect(onHosts.map(({ block }) => block.labels.join("."))).toEqual([
      "aws_vpc_security_group_ingress_rule.foreman_public",
    ]);
    const [rule] = onHosts.map(({ block }) => block);
    expect(expressionOf(rule, "count")).toBe("var.foreman_public_listener == null ? 0 : 1");
    expect(expressionOf(rule, "security_group_id")).toBe("var.security_group_id");
    expect(expressionOf(rule, "ip_protocol")).toBe('"tcp"');
    expect(expressionOf(rule, "from_port")).toBe("var.foreman_public_listener.port");
    expect(expressionOf(rule, "to_port")).toBe("var.foreman_public_listener.port");
    expect(expressionOf(rule, "referenced_security_group_id")).toBe(
      "var.foreman_public_listener.source_security_group_id",
    );
    for (const source of ["cidr_ipv4", "cidr_ipv6", "prefix_list_id"])
      expect(expressionOf(rule, source)).toBeUndefined();
    // The group it admits is the load balancer's own.
    const listener = expressionOf(
      only(await blocksOf("factory"), "module", "hosts"),
      "foreman_public_listener",
    );
    expect(listener).toContain(
      "source_security_group_id = module.foreman_endpoint[0].security_group_id",
    );
    const endpoint = await blocksOf("modules/foreman-endpoint");
    expect(expressionOf(only(endpoint, "output", "security_group_id"), "value")).toBe(
      "aws_security_group.endpoint.id",
    );
    // Every other ingress rule is the load balancer's, on HTTPS.
    for (const { block } of ingress.filter(({ module }) => module !== "modules/hosts")) {
      expect(expressionOf(block, "security_group_id")).toBe("aws_security_group.endpoint.id");
      expect(expressionOf(block, "from_port")).toBe("443");
      expect(expressionOf(block, "to_port")).toBe("443");
    }
  });

  test("the load balancer has one listener, HTTPS on 443 with the operator's certificate: no port 80 listener", async () => {
    const listeners = await everyResource("aws_lb_listener");
    expect(listeners.map(({ block }) => block.labels.join("."))).toEqual(["aws_lb_listener.https"]);
    const [https] = listeners.map(({ block }) => block);
    expect(expressionOf(https, "port")).toBe("443");
    expect(expressionOf(https, "protocol")).toBe('"HTTPS"');
    expect(expressionOf(https, "certificate_arn")).toBe("var.certificate_arn");
    const endpoint = await blocksOf("modules/foreman-endpoint");
    const balancer = only(endpoint, "resource", "aws_lb", "foreman");
    expect(expressionOf(balancer, "internal")).toBe("false");
    expect(expressionOf(balancer, "drop_invalid_header_fields")).toBe("true");
    // The foreman's keep-alive outlasts it (tests/host/foreman-server.test.ts).
    expect(expressionOf(balancer, "idle_timeout")).toBe(String(FOREMAN_ENDPOINT_IDLE_TIMEOUT_S));
  });

  test("the HTTPS listener's TLS policy is pinned: TLS 1.2 and 1.3 alone", async () => {
    const [https] = (await everyResource("aws_lb_listener")).map(({ block }) => block);
    expect(expressionOf(https, "ssl_policy")).toBe('"ELBSecurityPolicy-TLS13-1-2-Res-2021-06"');
  });

  test("only the MCP and OAuth paths reach the foreman, on its public port and health path; anything else is a 404", async () => {
    const endpoint = await blocksOf("modules/foreman-endpoint");
    const [https] = (await everyResource("aws_lb_listener")).map(({ block }) => block);
    const fallback = nested(https, "default_action");
    expect(fallback.map((action) => expressionOf(action, "type"))).toEqual(['"fixed-response"']);
    expect(expressionOf(nested(fallback[0], "fixed_response")[0], "status_code")).toBe('"404"');
    const rules = resources(endpoint, "aws_lb_listener_rule");
    expect(rules.map((rule) => rule.labels[1])).toEqual(["foreman"]);
    const [paths] = nested(nested(rules[0], "condition")[0], "path_pattern");
    expect(stringList(expressionOf(paths, "values") ?? "")).toEqual([
      "/mcp",
      "/oauth/*",
      "/.well-known/oauth-*",
    ]);
    const [action] = nested(rules[0], "action");
    expect(expressionOf(action, "type")).toBe('"forward"');
    expect(expressionOf(action, "target_group_arn")).toBe("aws_lb_target_group.foreman.arn");
    const group = only(endpoint, "resource", "aws_lb_target_group", "foreman");
    expect(expressionOf(group, "port")).toBe("var.target_port");
    expect(expressionOf(group, "protocol")).toBe('"HTTP"');
    expect(expressionOf(nested(group, "health_check")[0], "path")).toBe(`"${FOREMAN_HEALTH_PATH}"`);
    const root = await blocksOf("factory");
    const locals = root.filter((block) => block.type === "locals");
    expect(locals.map((block) => expressionOf(block, "foreman_public_port"))).toEqual([
      String(FOREMAN_PUBLIC_PORT),
    ]);
    expect(expressionOf(only(root, "module", "foreman_endpoint"), "target_port")).toBe(
      "local.foreman_public_port",
    );
  });

  test("the web ACL is associated with the load balancer, its managed groups and rate limits first, the admitted sources last before its default block", async () => {
    const endpoint = await blocksOf("modules/foreman-endpoint");
    const associations = resources(endpoint, "aws_wafv2_web_acl_association");
    expect(associations.map((block) => block.labels[1])).toEqual(["foreman"]);
    expect(expressionOf(associations[0], "count")).toBeUndefined();
    expect(expressionOf(associations[0], "resource_arn")).toBe("aws_lb.foreman.arn");
    expect(expressionOf(associations[0], "web_acl_arn")).toBe("aws_wafv2_web_acl.foreman.arn");
    const acl = only(endpoint, "resource", "aws_wafv2_web_acl", "foreman");
    expect(expressionOf(acl, "scope")).toBe('"REGIONAL"');
    expect(
      nested(acl, "default_action").map((action) => action.body.blocks.map((b) => b.type)),
    ).toEqual([["block"]]);
    const rules = nested(acl, "rule").map((rule) => ({
      priority: Number(expressionOf(rule, "priority")),
      statement: nested(rule, "statement")[0]?.body.blocks[0],
      action: [...nested(rule, "action"), ...nested(rule, "override_action")][0]?.body.blocks[0]
        ?.type,
    }));
    rules.sort((a, b) => a.priority - b.priority);
    expect(
      rules.map(({ statement, action }) => [
        statement?.type,
        stringLiteral(expressionOf(statement, "name") ?? "") ??
          expressionOf(statement, "limit") ??
          expressionOf(statement, "arn"),
        action,
      ]),
    ).toEqual([
      ["managed_rule_group_statement", "AWSManagedRulesAmazonIpReputationList", "none"],
      ["managed_rule_group_statement", "AWSManagedRulesKnownBadInputsRuleSet", "none"],
      ["managed_rule_group_statement", "AWSManagedRulesCommonRuleSet", "none"],
      ["rate_based_statement", "100", "block"],
      ["rate_based_statement", "1000", "block"],
      ["ip_set_reference_statement", "aws_wafv2_ip_set.sources.arn", "allow"],
    ]);
    // A native MCP client's OAuth redirect_uri, http://127.0.0.1:<port>/..., is a URL with an
    // IPv4 host, which the common rule set's two remote-file-inclusion rules would block on
    // /oauth/*: those two alone are counted, and no other managed rule's action is overridden.
    const overrides = rules.map(({ statement }) =>
      nested(statement, "rule_action_override").map((override) => [
        stringLiteral(expressionOf(override, "name") ?? ""),
        nested(override, "action_to_use").map((use) => use.body.blocks.map((b) => b.type)),
      ]),
    );
    expect(overrides).toEqual([
      [],
      [],
      [
        ["GenericRFI_QUERYARGUMENTS", [["count"]]],
        ["GenericRFI_BODY", [["count"]]],
      ],
      [],
      [],
      [],
    ]);
    // The unauthenticated OAuth routes first, by source, then every path.
    const oauth = rules[3]?.statement;
    expect(expressionOf(oauth, "aggregate_key_type")).toBe('"IP"');
    expect(expressionOf(oauth, "evaluation_window_sec")).toBe("300");
    const scope = nested(nested(oauth, "scope_down_statement")[0], "byte_match_statement");
    expect(scope).toHaveLength(1);
    expect(expressionOf(scope[0], "search_string")).toBe('"/oauth/"');
    expect(expressionOf(scope[0], "positional_constraint")).toBe('"STARTS_WITH"');
    expect(nested(nested(scope[0], "field_to_match")[0], "uri_path")).toHaveLength(1);
    expect(nested(scope[0], "text_transformation").map((t) => expressionOf(t, "type"))).toEqual([
      '"LOWERCASE"',
    ]);
    const rate = rules[4]?.statement;
    expect(expressionOf(rate, "aggregate_key_type")).toBe('"IP"');
    expect(expressionOf(rate, "evaluation_window_sec")).toBe("300");
    expect(nested(rate, "scope_down_statement")).toEqual([]);
    // Every source when factory.json admits every one: WAF takes no /0, so both halves of IPv4.
    const sources = only(endpoint, "resource", "aws_wafv2_ip_set", "sources");
    expect(expressionOf(sources, "addresses")).toBe("local.waf_sources");
    expect(resources(endpoint, "aws_wafv2_web_acl_logging_configuration")).toEqual([]);
  });

  test("the hosts' read policy lists the client secret only for a public foreman, and never the admin client", async () => {
    const identity = only(await blocksOf("factory"), "module", "host_identity");
    expect(expressionOf(identity, "secret_arns")).toContain(
      "var.public_foreman == null ? [] : [var.public_foreman.client_secret_arn]",
    );
    const admin = "arn:aws:secretsmanager:us-east-1:123456789012:secret:example/ts-admin-XyZ123";
    for (const document of [example, publicExample]) {
      const parsed = parseFactoryInstance({
        ...document,
        tailscale: { ...document.tailscale, admin_client_secret: admin },
      });
      if (!parsed.valid) throw new Error("the example instance is invalid");
      const projection = JSON.stringify(projectFactoryVariables(parsed.instance, []));
      expect(projection).not.toContain("ts-admin");
      expect(projection.includes(publicExample.foreman.public.identity.client_secret_secret)).toBe(
        document === publicExample,
      );
    }
  });
});

describe("the HCL reader the guardrails use", () => {
  test("reads blocks, labels, attributes and one-line blocks", () => {
    const body = parseHcl(
      'resource "aws_vpc" "x" {\n  cidr_block = "10.0.0.0/16" # comment\n  lifecycle { prevent_destroy = true }\n}\n',
      "x.tf",
    );
    expect(body.blocks[0]?.labels).toEqual(["aws_vpc", "x"]);
    expect(body.blocks[0]?.body.attributes).toEqual([
      { name: "cidr_block", expression: '"10.0.0.0/16"', line: 2 },
    ]);
    expect(body.blocks[0]?.body.blocks[0]?.body.attributes[0]?.expression).toBe("true");
  });

  test("keeps multi-line expressions, templates, heredocs and comments whole", () => {
    const source = [
      "a = {",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: HCL template syntax, deliberately
      '  Name = "${var.x}-${lookup(var.m, "k", "}")}" // not a close',
      "}",
      "b = <<-EOT",
      "  } not a close",
      "  EOT",
      '/* c = "skipped" */',
      'd = "$${literal}"',
      "",
    ].join("\n");
    const names = parseHcl(source, "x.tf").attributes.map((item) => item.name);
    expect(names).toEqual(["a", "b", "d"]);
  });

  test("throws on syntax it cannot read, naming the file and line", () => {
    expect(() => parseHcl('a = "open\n', "x.tf")).toThrow("x.tf:1: unterminated string");
    expect(() => parseHcl("block {\n", "x.tf")).toThrow("missing }");
    expect(() => parseHcl("a = )\n", "x.tf")).toThrow("unexpected )");
    expect(() => parseHcl("= 1\n", "x.tf")).toThrow("expected an attribute or block");
  });

  test("reads object constructors, string literals and literal lists", () => {
    expect(objectEntries('{ Name = "x", "a:b" = var.y }')).toEqual(
      new Map([
        ["Name", '"x"'],
        ["a:b", "var.y"],
      ]),
    );
    expect(objectEntries("merge(a, b)")).toBeUndefined();
    // Templated keys are not literals, nor is a template after an escaped backslash, an
    // ambiguous run of `$` before `{`, or an escape HCL does not have.
    // biome-ignore lint/suspicious/noTemplateCurlyInString: HCL template syntax, deliberately
    expect(objectEntries('{ "a:${var.k}" = "x" }')).toBeUndefined();
    expect(objectEntries('{ "a:%{if true}b%{endif}" = "x" }')).toBeUndefined();
    // biome-ignore lint/suspicious/noTemplateCurlyInString: HCL template syntax, deliberately
    expect(objectEntries('{ "\\\\${x}" = "x" }')).toBeUndefined();
    expect(objectEntries('{ "$$$${x}" = "x" }')).toBeUndefined();
    expect(objectEntries('{ "\\/" = "x" }')).toBeUndefined();
    expect(objectEntries('{ "$${x}" = "a", "%%{y}" = "b", "\\u0041" = "c" }')).toEqual(
      new Map([
        // biome-ignore lint/suspicious/noTemplateCurlyInString: an escaped HCL template
        ["${x}", '"a"'],
        ["%{y}", '"b"'],
        ["A", '"c"'],
      ]),
    );
    expect(stringLiteral('"plain"')).toBe("plain");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: HCL template syntax, deliberately
    expect(stringLiteral('"${var.x}"')).toBeUndefined();
    expect(stringList('["a", "b"]')).toEqual(["a", "b"]);
    expect(stringList("var.actions")).toBeUndefined();
    expect(stringList('["a", var.b]')).toBeUndefined();
  });
});
