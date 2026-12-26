import { parseArgs } from "node:util";
import {
  credentialSelection,
  PROFILE_ENVIRONMENT_VARIABLE,
} from "../../application/caller-identity";
import { factoryStatus, type StatusOutcome, type StatusTarget } from "../../application/status";
import type { CredentialSelection } from "../../domain/aws-account";
import type { CheckStatus } from "../../domain/check-result";
import { exitCodeFor } from "../../domain/check-result";
import type { Release } from "../../domain/instance";
import { nextActionFields } from "../../domain/readiness";
import type { ForemanEndpoint } from "../../domain/foreman-endpoint";
import type { InspectedTick } from "../../domain/foreman-tick";
import type { ForemanStatus, StatusReport, WorkerState, WorkerStatus } from "../../domain/status";
import { sha256Text } from "../../infrastructure/release-tarball";
import type { CliContext, Command } from "../context";
import { agentsSummary } from "../presentation/agents";
import { foremanLines } from "../presentation/foreman";
import { terraformDirectory } from "./planning";
import { checkJson, checkLines } from "./doctor";
import { loadInstance, printAccountRefusal } from "./selected-instance";

/**
 * Version of the `--json` output format; `schemas/status-report.schema.json` publishes it.
 * Additions keep it; removing, renaming or redefining a field needs a new version.
 */
export const STATUS_JSON_SCHEMA_VERSION = 2;

function workerJson(worker: WorkerStatus) {
  return {
    key: worker.key,
    hostname: worker.hostname,
    status: worker.status,
    summary: worker.summary,
    details: [...worker.details],
    next_action: worker.nextAction,
    machine: { state: worker.machine, instance_id: worker.instanceId },
    tailnet: worker.tailnet,
    release: worker.release,
    configuration: worker.configuration,
    installation: worker.installation,
    repositories: {
      state: worker.repositories,
      unmanaged: worker.unmanagedRepositories === null ? null : [...worker.unmanagedRepositories],
    },
    dispatch: {
      state: worker.dispatch,
      blockers: worker.dispatchBlockers === null ? null : [...worker.dispatchBlockers],
    },
    enrollment:
      worker.enrollment?.map(({ id, title, state, next_action }) => ({
        id,
        title,
        state,
        next_action: next_action === null ? null : nextActionFields(next_action),
      })) ?? null,
    activity: worker.activity,
  };
}

/**
 * The foreman's tick as the JSON report carries it: the last tick's state, its outcome and times
 * once recorded, an unreadable record's reason, and its timer; null when not reported.
 */
function tickJson(tick: InspectedTick | null) {
  if (tick === null) return null;
  const { last, timer } = tick;
  const recorded = last.state === "recorded" ? last : undefined;
  return {
    last: {
      state: last.state,
      outcome: recorded?.outcome ?? null,
      started: recorded?.started ?? null,
      finished: recorded?.finished ?? null,
      reason: last.state === "unreadable" ? last.reason : null,
    },
    timer: { enabled: timer.enabled, active: timer.active, next: timer.next },
  };
}

/** A public foreman's endpoint as the JSON report carries it: the target and reason null unless had. */
function endpointJson(endpoint: ForemanEndpoint) {
  return {
    domain_name: endpoint.domainName,
    state: endpoint.state,
    target: endpoint.state === "created" ? endpoint.target : null,
    reason: endpoint.state === "unknown" ? endpoint.reason : null,
  };
}

/**
 * The foreman as the JSON report carries it; null when factory.json places none. Its operators
 * factory.json's, `[]` when it names none; `public` only for a public foreman, so a report without
 * one is as it was.
 */
function foremanJson(foreman: ForemanStatus | null) {
  if (foreman === null) return null;
  return {
    key: foreman.key,
    hostname: foreman.hostname,
    state: foreman.state,
    service: foreman.service,
    reason: foreman.reason,
    targets:
      foreman.targets?.map((target) => ({
        key: target.key,
        state: target.state,
        reason: target.state === "readable" ? null : target.reason,
      })) ?? null,
    tick: tickJson(foreman.tick),
    operators: [...foreman.operators],
    ...(foreman.endpoint === undefined ? {} : { public: endpointJson(foreman.endpoint) }),
  };
}

/** The factory a report is about, as status's and `worker inspect`'s JSON reports name it. */
export function factoryJson(target: StatusTarget) {
  return {
    factory_id: target.factoryId,
    account_id: target.accountId,
    region: target.region,
    release: target.release,
  };
}

/** The versioned JSON document, with keys in a fixed order. */
export function statusJson(target: StatusTarget, report: StatusReport, release: Release) {
  return {
    schema_version: STATUS_JSON_SCHEMA_VERSION,
    release,
    status: report.status,
    factory: factoryJson(target),
    inventories: report.inventories.map(checkJson),
    workers: report.workers.map(workerJson),
    foreman: foremanJson(report.foreman),
  };
}

const LABELS: Readonly<Record<WorkerState, string>> = {
  ready: "ready",
  not_ready: "not ready",
  error: "error",
  stopped: "stopped",
};
const RESULTS: Readonly<Record<CheckStatus, string>> = {
  ready: "Ready",
  not_ready: "Not ready",
  error: "Error",
};
const STATUS_WIDTH = Math.max(...Object.values(LABELS).map((label) => label.length));
const INDENT = " ".repeat(2 + STATUS_WIDTH + 2);

function machineText(worker: WorkerStatus): string {
  return worker.instanceId === null ? worker.machine : `${worker.machine} (${worker.instanceId})`;
}

function workerLines(worker: WorkerStatus): string[] {
  return [
    `  ${LABELS[worker.status].padEnd(STATUS_WIDTH)}  ${worker.key} (${worker.hostname}): ${worker.summary}`,
    `${INDENT}Machine: ${machineText(worker)}; Tailscale: ${worker.tailnet}; Release: ${worker.release}; Repositories: ${worker.repositories}; Dispatch: ${worker.dispatch}${worker.dispatchBlockers?.length ? ` (${worker.dispatchBlockers.join(", ")})` : ""}`,
    `${INDENT}Agents: ${agentsSummary(worker.activity)}`,
    ...worker.details.map((detail) => `${INDENT}  ${detail}`),
    ...(worker.nextAction === null ? [] : [`${INDENT}Next: ${worker.nextAction}`]),
  ];
}

/** A stopped worker needs no attention: it was stopped on purpose and starts on request. */
function needsAttention(entry: { readonly status: WorkerState }): boolean {
  return entry.status !== "ready" && entry.status !== "stopped";
}

/** The workers section of a factory that declares none, as `worker terminate` can leave it. */
const NO_WORKERS = [
  "  none declared",
  "  Next: Declare a host in factory.json's hosts, then create it with `fffactory apply`.",
];

function readyLine(workers: readonly WorkerStatus[]): string {
  if (workers.length === 0) return `${RESULTS.ready}: no workers are declared.`;
  const stopped = workers.filter((worker) => worker.status === "stopped").length;
  if (stopped === 0) return `${RESULTS.ready}: all ${workers.length} workers are ready.`;
  const running = workers.length - stopped;
  const is = (count: number) => (count === 1 ? "is" : "are");
  return `${RESULTS.ready}: ${running} of ${workers.length} workers ${is(running)} ready; ${stopped} ${is(stopped)} stopped.`;
}

function resultLine(report: StatusReport): string {
  const entries = [...report.inventories, ...report.workers];
  const attention = entries.filter(needsAttention).length;
  if (attention === 0) return readyLine(report.workers);
  const verb = attention === 1 ? "needs" : "need";
  return `${RESULTS[report.status]}: ${attention} of ${entries.length} entries ${verb} attention.`;
}

/** The human-readable report, one line per element. */
export function statusText(target: StatusTarget, report: StatusReport, release: Release): string[] {
  return [
    `fffactory status, release ${release}`,
    `Factory ${target.factoryId} in AWS account ${target.accountId}, ${target.region}; ` +
      `factory.json pins release ${target.release}`,
    "",
    "Inventories:",
    ...report.inventories.flatMap(checkLines),
    "",
    "Workers:",
    ...(report.workers.length === 0 ? NO_WORKERS : report.workers.flatMap(workerLines)),
    "",
    ...foremanLines(report.foreman),
    "",
    resultLine(report),
  ];
}

async function status(args: readonly string[], context: CliContext): Promise<number> {
  const { values } = parseArgs({
    args: [...args],
    options: {
      instance: { type: "string" },
      profile: { type: "string" },
      json: { type: "boolean", default: false },
    },
    strict: true,
    allowPositionals: false,
  });
  if (values.profile === "") {
    context.err("fffactory status: --profile needs a profile name");
    return 1;
  }
  // With --json, standard output holds the document and nothing else.
  const loaded = await loadInstance(
    values.instance,
    values.json ? { ...context, out: context.err } : context,
  );
  if (!loaded) return 1;
  const credentials = credentialSelection(
    values.profile,
    context.env[PROFILE_ENVIRONMENT_VARIABLE],
  );
  const outcome = await factoryStatus(
    {
      identity: context.identity,
      machines: context.machines,
      peers: context.tailnet,
      transport: context.transport,
      controlPlane: context.controlPlane,
      sha256: sha256Text,
      provisioner: context.provisioner,
      terraformDirectory: () => terraformDirectory(context),
    },
    { instance: loaded.instance, credentials, running: context.release },
  );
  // Interrupted, its tools were stopped: a report would show that, not the factory. fffactory
  // exits with the signal's status.
  if (context.interrupted()) return 1;
  return printOutcome(outcome, values.json, credentials, context);
}

/** Prints the report, or why status refused, and returns the exit code. */
function printOutcome(
  outcome: StatusOutcome,
  json: boolean,
  credentials: CredentialSelection,
  context: CliContext,
): number {
  switch (outcome.kind) {
    case "incomplete":
      context.err("Refusing to inspect the factory: factory.json is not ready:");
      for (const path of outcome.missing) context.err(`  ${path}: is required for status`);
      return 1;
    case "account_refused":
      printAccountRefusal("inspect the factory", outcome.requirement, context, {
        expectation: outcome.expectation,
        credentials,
      });
      return 1;
    case "report": {
      const { target, report } = outcome;
      if (json) context.out(JSON.stringify(statusJson(target, report, context.release), null, 2));
      else for (const line of statusText(target, report, context.release)) context.out(line);
      return exitCodeFor(report.status);
    }
  }
}

export const statusCommand: Command = {
  summary: "Show every worker's machine, tailnet presence and installed release (read-only)",
  usage: [
    "Usage: fffactory status [--instance PATH] [--profile NAME] [--json]",
    "",
    "Reports each host factory.json declares: its EC2 instance, found by the",
    "factory ID tag, its device in this machine's Tailscale peer view, and what",
    "the worker itself reports over SSH as fffactory-admin: its active release,",
    "configuration digest, services and readiness evidence. A hostname that is",
    "missing from the peer view, or that more than one device carries, is refused",
    "with the next step: fffactory never guesses. A worker it cannot reach has an",
    "unknown release: status keeps no record of earlier results.",
    "",
    "With a foreman placed, it also shows the foreman: its service, which",
    "workers it reads, and its last tick and next run, from `fffactory host",
    "foreman inspect` on its host. A foreman status cannot ask is unknown. The",
    "foreman is shown, never judged: apply verifies it.",
    "",
    "A public foreman also shows its domain name and its load balancer's DNS",
    "name, the target of the CNAME you create, read from the factory's",
    "Terraform outputs with the managed Terraform. status never reads DNS.",
    "",
    "status changes nothing and takes no lock. It first checks that the",
    "credentials belong to the factory's account, then calls EC2",
    "DescribeInstances and runs `tailscale status --json` and `ssh`, and",
    "only for a public foreman the managed Terraform's `init` and `output`,",
    "installing Terraform and its providers first when not yet cached.",
    "",
    "  --instance PATH  Select the instance, as for `fffactory validate`.",
    "  --profile NAME   Use this AWS profile. Otherwise AWS_PROFILE, or else the",
    "                   standard AWS credential chain.",
    "  --json           Print a versioned JSON report instead of text.",
    "",
    "A worker whose EC2 instance is stopped is shown as stopped, with the command",
    "that starts it, and is not connected to.",
    "",
    "A factory that declares no worker is reported as such, with how to add one.",
    "",
    "Exits 0 when every worker is ready on the pinned release or stopped, or none",
    "is declared, 2 when something is missing, offline, drifting, unhealthy or",
    "pending, and 1 when status itself failed: invalid arguments, an unusable",
    "factory.json, another AWS account, or an inventory or worker it could not",
    "inspect.",
  ],
  run: status,
  waitsOnInterrupt: true,
};
