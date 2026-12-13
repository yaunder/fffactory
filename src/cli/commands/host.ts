import { parseArgs } from "node:util";
import { hostInspectionJson } from "../../domain/host-protocol";
import { hostApplyJson } from "../../domain/installation";
import { verificationJson } from "../../domain/readiness";
import { repositoryInspectionJson } from "../../domain/repository-placement";
import { activityJson, controlPlaneActionJson } from "../../domain/control-plane";
import { adoptionReportJson, dispatchSummaryJson } from "../../domain/dispatch-policy";
import { PREPARATION_HOLD_MS, preparationJson } from "../../domain/dispatch-preparation";
import { isRepositoryKey } from "../../domain/instance";
import {
  dispatchAdoptionExitCode,
  dispatchAdoptionJson,
  dispatchInspectionExitCode,
  dispatchInspectionJson,
} from "../../domain/dispatch-projection";
import { workInspectionJson } from "../../domain/work-inspection";
import { foremanInspectionJson } from "../../domain/foreman";
import type { CollectionReport } from "../../host/collect";
import type { CliContext, Command } from "../context";

const USAGE = [
  "Usage: fffactory host inspect --json",
  "       fffactory host apply",
  "       fffactory host verify --json",
  "       fffactory host repositories (--json | --apply)",
  "       fffactory host control-plane (activity | install | reload | restart)",
  "       fffactory host dispatch (adoption | reconcile | inspect)",
  "       fffactory host dispatch run [--adoption-only]",
  "       fffactory host dispatch prepare ALIAS --json [--hold]",
  "       fffactory host work inspect",
  "       fffactory host agents --json",
  "       fffactory host collect --once",
  "       fffactory host foreman serve",
  "       fffactory host foreman tick",
  "       fffactory host foreman inspect --json",
  "",
  "The worker side of the host protocol. The operator's fffactory runs these on a",
  "worker over SSH as fffactory-admin, the dispatch skill runs dispatch run as",
  "factory, and the foreman's timer runs foreman tick as factory; there is no need",
  "to run them yourself.",
  "",
  "  inspect --json  Print the worker's active release, configuration digest, last",
  "                  install, service states and readiness evidence as one",
  "                  versioned JSON document. Reads only; changes nothing.",
  "  apply           As root, run by the activator from the release it unpacked:",
  "                  read the host configuration on standard input, make this",
  "                  release active, run the install steps in order, then verify.",
  "                  Prints its versioned JSON record; exits 0 once it succeeded.",
  "  verify --json   As root: run the verifiers and check which accounts factory",
  "                  has enrolled. Changes nothing.",
  "  repositories    Read the last repository result (--json), or as root reconcile",
  "                  the manifest on standard input (--apply).",
  "  work inspect    As root, run by the activator: report, as the factory account,",
  "                  the uncommitted, unpushed and stashed work in every checkout",
  "                  and worktree. Reads only; changes nothing.",
  "  dispatch run    As factory, run by the dispatch skill from the declared dispatch",
  "                  directory: launch each ready FFFlow epic and standalone issue",
  "                  on a worker placing its repository with a free slot, and print",
  "                  the tick's JSON summary; with --adoption-only, only check the",
  "                  FFFlow adoption of the foreman's configuration's repositories.",
  "  dispatch prepare ALIAS --json [--hold]",
  "                  As factory, run by the foreman: bring the checkout this",
  "                  worker's repository manifest places by ALIAS to its declared",
  "                  remote branch and print one line of JSON, prepared with the",
  "                  checkout and its base, or refused with why; with --hold, then",
  "                  stay until killed, for 5 minutes at most.",
  "  agents --json   As factory: print the worker's agents in fffactory's states as",
  "                  the activity document; exits 1 when they cannot be read, the",
  "                  reason on standard error. Reads only; changes nothing.",
  "  collect --once  As factory, run by the log archive's timer: copy Claude Code's",
  "                  session evidence into the log archive once, as the instance",
  "                  role, and write a heartbeat; one line for the journal. Does",
  "                  nothing without /etc/fffactory/collector.json.",
  "  foreman serve   As factory, run by the foreman's service on the foreman's host:",
  "                  serve the foreman's read-only MCP tools on the host's tailnet",
  "                  address, port 6768, to a user's device on the tailnet. Reads",
  "                  /etc/fffactory/foreman.json; runs until it is stopped.",
  "  foreman tick    As factory, run by the foreman's tick timer on the foreman's",
  "                  host: run one dispatch tick, as dispatch run does, from any",
  "                  directory with foreman.json's launch settings, and record it in",
  "                  /var/lib/fffactory-foreman-tick/last-tick.json. Prints the",
  "                  summary, or why it was skipped (exit 0) or failed (exit 1).",
  "  foreman inspect --json",
  "                  Unprivileged, run by fffactory apply over SSH on the foreman's",
  "                  host: print the foreman's service state and whether it reads",
  "                  each worker it is configured to, as one versioned JSON",
  "                  document. Reads only; changes nothing.",
];

function jsonOnly(args: readonly string[]): boolean {
  const { values } = parseArgs({
    args: [...args],
    options: { json: { type: "boolean", default: false } },
    strict: true,
    allowPositionals: false,
  });
  return values.json;
}

async function inspect(args: readonly string[], context: CliContext): Promise<number> {
  if (!jsonOnly(args)) {
    context.err("fffactory host inspect: the host protocol is JSON; pass --json");
    return 1;
  }
  context.out(hostInspectionJson(await context.worker.inspect()));
  return 0;
}

/** No arguments: the activator passes none, and the configuration comes on standard input. */
async function apply(args: readonly string[], context: CliContext): Promise<number> {
  parseArgs({ args: [...args], options: {}, strict: true, allowPositionals: false });
  const result = await context.worker.apply();
  context.out(hostApplyJson(result));
  return result.state === "succeeded" ? 0 : 1;
}

async function verify(args: readonly string[], context: CliContext): Promise<number> {
  if (!jsonOnly(args)) {
    context.err("fffactory host verify: the host protocol is JSON; pass --json");
    return 1;
  }
  if (!context.worker.isRoot()) {
    context.err(
      "fffactory host verify: run it as root; `fffactory apply` runs it on every install, within host apply",
    );
    return 1;
  }
  context.out(verificationJson(await context.worker.verify()));
  return 0;
}

async function repositories(args: readonly string[], context: CliContext): Promise<number> {
  const { values } = parseArgs({
    args: [...args],
    options: {
      json: { type: "boolean", default: false },
      apply: { type: "boolean", default: false },
    },
    strict: true,
    allowPositionals: false,
  });
  if (values.json === values.apply) throw new Error("pass exactly one of --json or --apply");
  const result = values.apply
    ? await context.worker.reconcileRepositories()
    : await context.worker.inspectRepositories();
  context.out(repositoryInspectionJson(result));
  return result.state === "unresolved" || result.state === "unreadable" ? 1 : 0;
}

async function controlPlane(args: readonly string[], context: CliContext): Promise<number> {
  const [action, ...rest] = args;
  parseArgs({ args: rest, options: {}, strict: true, allowPositionals: false });
  if (!context.worker.isRoot())
    throw new Error("host control-plane runs only through the activator");
  if (action === "activity") {
    context.out(activityJson(await context.worker.activity()));
    return 0;
  }
  const result =
    action === "install"
      ? await context.worker.install()
      : action === "reload"
        ? await context.worker.reload()
        : action === "restart"
          ? await context.worker.restart()
          : undefined;
  if (result === undefined) throw new Error("name a control-plane action");
  context.out(controlPlaneActionJson(result));
  return result.kind === "done" ? 0 : 1;
}

async function adoption(context: CliContext): Promise<number> {
  const result = await context.worker.adoption();
  context.out(dispatchAdoptionJson(result));
  return dispatchAdoptionExitCode(result);
}

async function dispatchStateAction(
  action: string | undefined,
  context: CliContext,
): Promise<number> {
  const result =
    action === "reconcile"
      ? await context.worker.reconcileDispatch()
      : action === "inspect"
        ? await context.worker.inspectDispatch()
        : undefined;
  if (result === undefined) throw new Error("name a dispatch action");
  context.out(dispatchInspectionJson(result));
  return dispatchInspectionExitCode(result);
}

/**
 * One dispatch tick as `factory`, which the dispatch skill runs: the summary on standard output,
 * exit 0; with `--adoption-only` the adoption report, exit 2 when any repository failed it; a
 * failed tick's reason on one line on standard error, nothing on standard output, exit 1.
 */
async function dispatchRun(args: readonly string[], context: CliContext): Promise<number> {
  const { values } = parseArgs({
    args: [...args],
    options: { "adoption-only": { type: "boolean", default: false } },
    strict: true,
    allowPositionals: false,
  });
  if (context.worker.isRoot()) {
    context.err(
      "fffactory host dispatch run: run it as factory, never root; the dispatch skill runs it",
    );
    return 1;
  }
  const tick = await context.worker.runDispatch(values["adoption-only"]);
  if (tick.kind === "failed") {
    context.err(`factory dispatch: ${tick.reason}`);
    return 1;
  }
  if (tick.kind === "dispatched") {
    context.out(dispatchSummaryJson(tick.summary));
    return 0;
  }
  context.out(adoptionReportJson(tick.report));
  return tick.report.adoption === "passed" ? 0 : 2;
}

/**
 * One placed checkout prepared on request as `factory`, which the foreman runs: its document,
 * prepared or refused, on one line of standard output, exit 0; a failure's reason on one line on
 * standard error, nothing on standard output, exit 1. An argument that is no repository alias is
 * never echoed. With `--hold`, as the foreman runs it in a target's terminal, a document is
 * followed by nothing but a wait, until the process is killed or `PREPARATION_HOLD_MS` has
 * passed, so the document stays on the terminal's screen for the foreman to read; a failure
 * never holds. Killed, it exits as any interrupted fffactory does (`cli/interrupts.ts`).
 */
async function dispatchPrepare(args: readonly string[], context: CliContext): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args],
    options: {
      json: { type: "boolean", default: false },
      hold: { type: "boolean", default: false },
    },
    strict: true,
    allowPositionals: true,
  });
  const [alias, ...extra] = positionals;
  if (alias === undefined || extra.length > 0 || !isRepositoryKey(alias)) {
    context.err("fffactory host dispatch prepare: name one repository alias");
    return 1;
  }
  if (!values.json) {
    context.err("fffactory host dispatch prepare: the host protocol is JSON; pass --json");
    return 1;
  }
  if (context.worker.isRoot()) {
    context.err(
      "fffactory host dispatch prepare: run it as factory, never root; the foreman runs it",
    );
    return 1;
  }
  const preparation = await context.worker.prepareDispatch(alias);
  if (preparation.kind === "failed") {
    context.err(`fffactory host dispatch prepare: ${preparation.reason}`);
    return 1;
  }
  context.out(preparationJson(preparation));
  if (values.hold) await context.sleep(PREPARATION_HOLD_MS);
  return 0;
}

async function dispatch(args: readonly string[], context: CliContext): Promise<number> {
  const [action, ...rest] = args;
  if (action === "run") return dispatchRun(rest, context);
  if (action === "prepare") return dispatchPrepare(rest, context);
  parseArgs({ args: rest, options: {}, strict: true, allowPositionals: false });
  if (!context.worker.isRoot()) throw new Error("host dispatch runs only through the activator");
  return action === "adoption" ? adoption(context) : dispatchStateAction(action, context);
}

/** The current work in every checkout and worktree, read as the runtime account. */
async function work(args: readonly string[], context: CliContext): Promise<number> {
  const [action, ...rest] = args;
  parseArgs({ args: rest, options: {}, strict: true, allowPositionals: false });
  if (action !== "inspect") throw new Error("name a work action: inspect");
  if (!context.worker.isRoot()) throw new Error("host work runs only through the activator");
  context.out(workInspectionJson(await context.worker.inspectWork()));
  return 0;
}

/**
 * The worker's agents as `factory`: never through the activator, so it never waits on its lock.
 * The Python dispatcher of releases before #142 runs it for its capacity check, until the
 * upgraded release's dispatch reconcile replaces it; `host dispatch run` asks the backend
 * in-process. Unreadable agents exit 1, so that dispatcher fails safe rather than reading no
 * agents, with their reason on one line on standard error for the tick's error; standard
 * output keeps the document.
 */
// TODO(re-evaluate when no worker runs a release from before #142): keep host agents only if another caller needs it
async function agents(args: readonly string[], context: CliContext): Promise<number> {
  if (!jsonOnly(args)) {
    context.err("fffactory host agents: the host protocol is JSON; pass --json");
    return 1;
  }
  if (context.worker.isRoot()) {
    context.err("fffactory host agents: run it as factory, never root; the dispatcher runs it");
    return 1;
  }
  const result = await context.worker.agents();
  context.out(activityJson(result));
  if (result.kind === "listed") return 0;
  context.err(`fffactory host agents: ${result.reason}`);
  return 1;
}

/** One line for the journal: the run's outcome and progress, in counts and failure classes. */
function collectionLine(report: CollectionReport): string {
  const outcome =
    report.failure === null ? report.outcome : `${report.outcome} (${report.failure})`;
  const progress = [
    `uploaded ${report.uploaded_bytes} bytes`,
    `journal ${report.journal_seq ?? "none"}`,
    `backlog ${report.backlog.files} files (${report.backlog.bytes} bytes)`,
    ...(report.budget_hit === null ? [] : [`${report.budget_hit} budget hit`]),
  ];
  return `fffactory host collect: ${outcome}; ${progress.join(", ")}`;
}

/**
 * One collection run of the log archive's collector, run as `factory` by its timer, never through
 * the activator. Its failures go to the heartbeat and to standard error, the journal; exit 1
 * whenever the run or its heartbeat failed. Without configuration, or busy, it is quiet.
 */
async function collect(args: readonly string[], context: CliContext): Promise<number> {
  const { values } = parseArgs({
    args: [...args],
    options: { once: { type: "boolean", default: false } },
    strict: true,
    allowPositionals: false,
  });
  if (!values.once) {
    context.err("fffactory host collect: it runs once at a time; pass --once");
    return 1;
  }
  if (context.worker.isRoot()) {
    context.err("fffactory host collect: run it as factory, never root; its timer runs it");
    return 1;
  }
  const result = await context.worker.collect();
  if (result.kind === "not_configured" || result.kind === "busy") return 0;
  if (result.kind === "failed") {
    context.err(`fffactory host collect: ${result.reason}`);
    return 1;
  }
  const succeeded = result.report.outcome === "succeeded";
  (succeeded ? context.out : context.err)(collectionLine(result.report));
  if (result.heartbeat.kind !== "failed") return succeeded ? 0 : 1;
  context.err(
    `fffactory host collect: the heartbeat was not written (${result.heartbeat.failure})`,
  );
  return 1;
}

/**
 * The foreman's MCP server, run as `factory` by its service, never through the activator: one line
 * saying where it serves, then it serves until it is stopped; a failure to start is one line on
 * standard error, exit 1.
 */
async function foreman(args: readonly string[], context: CliContext): Promise<number> {
  const [action, ...rest] = args;
  if (action === "inspect") return foremanInspect(rest, context);
  parseArgs({ args: rest, options: {}, strict: true, allowPositionals: false });
  if (action === "tick") return foremanTick(context);
  if (action !== "serve") throw new Error("name a foreman action: serve, tick or inspect");
  if (context.worker.isRoot()) {
    context.err("fffactory host foreman serve: run it as factory, never root; its service runs it");
    return 1;
  }
  const serving = await context.worker.serveForeman();
  if (serving.kind === "failed") {
    context.err(`fffactory host foreman serve: ${serving.reason}`);
    return 1;
  }
  context.out(`fffactory host foreman serve: serving the foreman's MCP at ${serving.url}`);
  await serving.closed;
  return 0;
}

/**
 * One foreman tick as `factory`, run by its timer, never through the activator: a dispatched tick's
 * summary on standard output, exit 0; a skipped one's reason on one line on standard output, exit
 * 0; a failed one's on standard error, nothing on standard output, exit 1. A tick it could not
 * record says so on standard error after its outcome, exit 1.
 */
async function foremanTick(context: CliContext): Promise<number> {
  if (context.worker.isRoot()) {
    context.err("fffactory host foreman tick: run it as factory, never root; its timer runs it");
    return 1;
  }
  const { tick, unrecorded } = await context.worker.runForemanTick();
  if (tick.outcome === "dispatched") context.out(dispatchSummaryJson(tick.summary));
  else if (tick.outcome === "skipped")
    context.out(`fffactory host foreman tick: skipped: ${tick.reason}`);
  else context.err(`fffactory host foreman tick: ${tick.reason}`);
  if (unrecorded !== undefined)
    context.err(`fffactory host foreman tick: the tick was not recorded: ${unrecorded}`);
  return tick.outcome === "failed" || unrecorded !== undefined ? 1 : 0;
}

/**
 * The foreman's inspection, run unprivileged over SSH as `fffactory-admin` by apply's
 * verification, never through the activator: the document whatever it found, exit 0.
 */
async function foremanInspect(args: readonly string[], context: CliContext): Promise<number> {
  if (!jsonOnly(args)) {
    context.err("fffactory host foreman inspect: the host protocol is JSON; pass --json");
    return 1;
  }
  if (context.worker.isRoot()) {
    context.err(
      "fffactory host foreman inspect: run it unprivileged, never as root; `fffactory apply` runs it as fffactory-admin",
    );
    return 1;
  }
  context.out(foremanInspectionJson(await context.worker.inspectForeman()));
  return 0;
}

const SUBCOMMANDS: Readonly<
  Record<string, (args: readonly string[], context: CliContext) => Promise<number>>
> = {
  inspect,
  apply,
  verify,
  repositories,
  "control-plane": controlPlane,
  dispatch,
  work,
  agents,
  collect,
  foreman,
};

async function host(args: readonly string[], context: CliContext): Promise<number> {
  const [subcommand, ...rest] = args;
  const known = subcommand !== undefined && Object.hasOwn(SUBCOMMANDS, subcommand);
  const run = known ? SUBCOMMANDS[subcommand] : undefined;
  if (run !== undefined) return run(rest, context);
  context.err(
    subcommand === undefined
      ? "fffactory host: name a subcommand"
      : `fffactory host: unknown subcommand "${subcommand}"`,
  );
  for (const line of USAGE) context.err(line);
  return 1;
}

export const hostCommand: Command = {
  summary: "Worker side of the host protocol, run over SSH by fffactory (inspect, apply, verify)",
  usage: USAGE,
  run: host,
};
