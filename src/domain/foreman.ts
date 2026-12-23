/**
 * The foreman's reads of the factory (`docs/specs/foreman.md` §Reading the factory): its
 * configuration, what it is told on its host, and the four answers its tools give: runs across
 * workers, stuck agents and dispatch status from every target's runs, each run of the first two
 * joined to its repository's open pull request on its branch, and blocked work, the last tick's
 * skips joined to the runs holding them. Each answer reports every target, listed or unknown with
 * the reason it could not be read, never an empty answer in an unknown one's place. Then what
 * apply verifies of it (`docs/specs/plan-apply.md` §Verifying the foreman): `host foreman
 * inspect`'s document, each target readable or unknown with its reason, and the rule judging it,
 * under which only a target the tailnet reports online, and EC2 running unless its inventory
 * cannot be read, that the foreman cannot read fails. Pure: the host reads the targets
 * (`src/host/foreman-read.ts`), the CLI runs the inspection (`src/application/verify-factory.ts`).
 */
import { AGENT_ID } from "./control-plane";
import {
  busyDispatched,
  type PerLane,
  type PullRequest,
  perLane,
  type Skipped,
} from "./dispatch-policy";
import {
  type ForemanTick,
  type InspectedTick,
  inspectedTickFields,
  type LastTickRead,
  readInspectedTick,
} from "./foreman-tick";
import {
  canonicalForemanTarget,
  canonicalRepository,
  type ForemanTarget,
  readForemanRepositories,
  readForemanTarget,
} from "./host-projection";
import {
  remoteCommand,
  SERVICE_STATES,
  type ServiceState,
  WORKER_EXECUTABLE,
} from "./host-protocol";
import {
  canonicalDispatchSettings,
  canonicalPublicSettings,
  type DispatchSettings,
  type FactoryId,
  type ForemanIdentity,
  type HostKey,
  type Lanes,
  parseFactoryId,
  parseHostKey,
  type PublicSettings,
  readDispatchSettings,
  readOperators,
  readPublicSettings,
  type Repository,
  type SecretReference,
} from "./instance";
import {
  array,
  type DocumentParse,
  type Fields,
  HOST_PROTOCOL_VERSION,
  Invalid,
  oneOf,
  parseVersioned,
  record,
  SENTENCE,
  string,
  TOKEN,
} from "./protocol-fields";
import { placedCheckout } from "./repository-registration";
import {
  isRequestId,
  type Lane,
  type LaunchedWork,
  type PendingRequest,
  type Run,
  type RunWorkspace,
  type WorkerRuns,
} from "./run";
import { machineFacts, type MachineInventory, thenRerunApply } from "./status";
import { type PeerView, resolveWorker } from "./tailnet";

/**
 * Where the foreman reads its configuration on its host: root's, readable by `factory`, holding no
 * secret. Missing or invalid, the foreman reads nothing: it is an error, never a default.
 */
export const FOREMAN_CONFIGURATION = "/etc/fffactory/foreman.json";

/** The foreman's service, which runs its MCP server on its host. */
export const FOREMAN_SERVICE = "fffactory-foreman.service";

/** A target as the foreman is configured to read it: always with its slots per lane. */
export interface ConfiguredTarget extends ForemanTarget {
  readonly lanes: Lanes;
}

/** Who signs in to a public foreman as it is configured: always with its client secret's reference. */
export interface ConfiguredIdentity extends ForemanIdentity {
  readonly client_secret_secret: SecretReference;
}

/** A public foreman's settings as it is configured with them: its identity's secret referenced. */
export interface ConfiguredPublic extends PublicSettings {
  readonly identity: ConfiguredIdentity;
}

/**
 * The foreman's configuration: the factory and the host it is placed on, its public settings while
 * factory.json declares them (`foreman.public` but its certificate), its operators while it names
 * them (`foreman.operators`), its dispatch settings as
 * factory.json declares them (`foreman.dispatch`, none defaulted), every repository placed on some
 * host, and the host projection's targets, every host the factory declares, the foreman's own
 * among them, each with the keys it places.
 */
export interface ForemanConfiguration {
  readonly protocol_version: typeof HOST_PROTOCOL_VERSION;
  readonly factory_id: FactoryId;
  /** The host the foreman is placed on: `foreman.host`. */
  readonly host_key: HostKey;
  /** Absent, the foreman is reached on the tailnet alone. */
  readonly public?: ConfiguredPublic;
  /** The tailnet logins it serves as operators; absent, it names none and nobody acts. */
  readonly operators?: readonly string[];
  readonly dispatch: DispatchSettings;
  /** Every repository some host places, in factory.json's `repositories[]` order. */
  readonly repositories: readonly Repository[];
  readonly targets: readonly ConfiguredTarget[];
}

function parsed<T>(result: { ok: true; value: T } | { ok: false }, field: string): T {
  if (!result.ok) throw new Invalid(`${field} is missing or malformed`);
  return result.value;
}

const asText = (value: unknown): string => (typeof value === "string" ? value : "");

function readConfiguredTarget(
  value: unknown,
  factoryId: FactoryId,
  path: string,
): ConfiguredTarget {
  const target = readForemanTarget(value, factoryId, path);
  const { lanes } = target;
  if (lanes === undefined) throw new Invalid(`${path}.lanes is missing or malformed`);
  return { ...target, lanes };
}

/** Public settings by factory.json's own rules (`readPublicSettings`), their secret referenced. */
function readConfiguredPublic(value: unknown): ConfiguredPublic {
  const settings = readPublicSettings(value);
  if (settings === undefined) throw new Invalid("public is missing or malformed");
  const { identity } = settings;
  const { client_secret_secret } = identity;
  if (client_secret_secret === undefined)
    throw new Invalid("public.identity.client_secret_secret is missing or malformed");
  return { ...settings, identity: { ...identity, client_secret_secret } };
}

function readConfiguration(document: Fields): ForemanConfiguration {
  const factoryId = parsed(parseFactoryId(asText(document.factory_id)), "factory_id");
  const hostKey = parsed(parseHostKey(asText(document.host_key)), "host_key");
  const settings =
    document.public === undefined ? undefined : readConfiguredPublic(document.public);
  const operators =
    document.operators === undefined ? undefined : readOperators(document.operators);
  if (document.operators !== undefined && operators === undefined)
    throw new Invalid("operators is missing or malformed");
  const dispatch = readDispatchSettings(document.dispatch);
  if (dispatch === undefined) throw new Invalid("dispatch is missing or malformed");
  const repositories = readForemanRepositories(document.repositories, "repositories");
  const carried = repositories.map(({ key }) => key);
  if (!distinct(carried)) throw new Invalid("repositories name a repository twice");
  const targets = array(document.targets, "targets").map((target, index) =>
    readConfiguredTarget(target, factoryId, `targets[${index}]`),
  );
  targets.forEach(({ repositories: placed = [] }, index) => {
    if (!distinct(placed))
      throw new Invalid(`targets[${index}].repositories name a repository twice`);
    if (!placed.every((key) => carried.includes(key)))
      throw new Invalid(
        `targets[${index}].repositories name a repository the configuration does not carry`,
      );
  });
  const keys = targets.map(({ key }) => key);
  if (!distinct(keys)) throw new Invalid("targets name a host twice");
  if (!keys.includes(hostKey)) throw new Invalid("host_key names no target");
  return {
    protocol_version: HOST_PROTOCOL_VERSION,
    factory_id: factoryId,
    host_key: hostKey,
    ...(settings === undefined ? {} : { public: settings }),
    ...(operators === undefined ? {} : { operators }),
    dispatch,
    repositories,
    targets,
  };
}

const distinct = (keys: readonly string[]): boolean => new Set(keys).size === keys.length;

/** Reads `/etc/fffactory/foreman.json`'s text. Its problems quote no value. */
export function parseForemanConfiguration(text: string): DocumentParse<ForemanConfiguration> {
  return parseVersioned(text, readConfiguration);
}

/**
 * `/etc/fffactory/foreman.json`'s text: its fields in order, the public settings' and the
 * operators while it has them and the dispatch settings' in factory.json's
 * (`canonicalPublicSettings`, `canonicalDispatchSettings`), the repositories and the targets
 * canonical, with one final newline.
 */
export function foremanConfigurationText(configuration: ForemanConfiguration): string {
  const { public: settings, operators } = configuration;
  const document = {
    protocol_version: HOST_PROTOCOL_VERSION,
    factory_id: configuration.factory_id,
    host_key: configuration.host_key,
    ...(settings === undefined ? {} : { public: canonicalPublicSettings(settings) }),
    ...(operators === undefined ? {} : { operators: [...operators] }),
    dispatch: canonicalDispatchSettings(configuration.dispatch),
    repositories: configuration.repositories.map(canonicalRepository),
    targets: configuration.targets.map(canonicalForemanTarget),
  };
  return `${JSON.stringify(document, null, 2)}\n`;
}

/** One target and its runs as the foreman read them, listed or unknown with a reason. */
export interface TargetRead {
  readonly target: ConfiguredTarget;
  readonly runs: WorkerRuns;
}

/** A target that could not be read: its reason, never an empty answer. */
export interface UnknownTarget {
  readonly key: HostKey;
  readonly kind: "unknown";
  readonly reason: string;
}

/**
 * An open pull request as the foreman lists it: gh's list without its body, with whether its head
 * is in another repository when gh said.
 */
export type ListedPullRequest = Omit<PullRequest, "body">;

/** An open pull request as the foreman shows it beside a run: one headed in its own repository. */
export type OpenPullRequest = Omit<ListedPullRequest, "crossRepository">;

/** A repository's open pull requests as the foreman listed them, or why they could not be. */
export type PullRequestList =
  | { readonly kind: "listed"; readonly pulls: readonly ListedPullRequest[] }
  | { readonly kind: "unknown"; readonly reason: string };

/** One configured repository and its open pull requests as listed. */
export interface RepositoryPulls {
  readonly repository: Repository;
  readonly pulls: PullRequestList;
}

/**
 * The open pull request a run shows: the one headed by its workspace's branch in its repository,
 * `none` when it has no workspace, no repository or no such pull request, or `unknown` with the
 * reason its repository's list could not be had, never `none` in its place.
 */
export type RunPullRequest =
  | ({ readonly kind: "open" } & OpenPullRequest)
  | { readonly kind: "none" }
  | { readonly kind: "unknown"; readonly reason: string };

const NO_PULL_REQUEST: RunPullRequest = { kind: "none" };

/**
 * A run's repository among `pulls`' repositories: the one dispatch launched it for when it reports
 * its work, else the one placed on `target` whose checkout is its workspace's project; none
 * otherwise, never a guess.
 */
function runRepository(
  run: Run,
  target: ConfiguredTarget,
  pulls: readonly RepositoryPulls[],
): RepositoryPulls | undefined {
  if (run.work !== undefined)
    return pulls.find(({ repository }) => repository.key === run.work?.repository);
  const project = run.workspace?.project;
  if (project === undefined) return undefined;
  const placed = target.repositories ?? [];
  return pulls.find(
    ({ repository }) =>
      placed.includes(repository.key) && placedCheckout(repository.path) === project,
  );
}

/**
 * Whether `pull` is headed by `branch` in its own repository: a fork's branch of the same name is
 * not the run's, and one gh did not say is the repository's own is never taken for it.
 */
const headedBy = (pull: ListedPullRequest, branch: string) =>
  pull.crossRepository === false && pull.branch === branch;

/**
 * The open pull request `run` on `target` shows (`docs/specs/foreman.md` §A run's open pull
 * request): joined by its repository and its workspace's branch, the head branch of a pull request
 * from that repository itself.
 */
export function runPullRequest(
  run: Run,
  target: ConfiguredTarget,
  pulls: readonly RepositoryPulls[],
): RunPullRequest {
  const branch = run.workspace?.branch;
  if (branch === undefined) return NO_PULL_REQUEST;
  const listed = runRepository(run, target, pulls)?.pulls;
  if (listed === undefined) return NO_PULL_REQUEST;
  if (listed.kind === "unknown") return listed;
  const pull = listed.pulls.find((candidate) => headedBy(candidate, branch));
  if (pull === undefined) return NO_PULL_REQUEST;
  const { crossRepository: _, ...shown } = pull;
  return { kind: "open", ...shown };
}

/**
 * A run as runs across workers shows it: its ID, state, the work and lane when reported, where it
 * works when reported, and its open pull request.
 */
export interface RunSeen {
  readonly id: string;
  readonly state: Run["state"];
  readonly work?: LaunchedWork;
  readonly lane?: Lane;
  readonly workspace?: RunWorkspace;
  readonly pr: RunPullRequest;
}

export type TargetRuns =
  | { readonly key: HostKey; readonly kind: "listed"; readonly runs: readonly RunSeen[] }
  | UnknownTarget;

/**
 * An agent waiting on a person: its ID, the work it was launched for, where it works, its open
 * pull request, and what it waits on.
 */
export interface StuckAgent {
  readonly id: string;
  readonly work?: LaunchedWork;
  readonly workspace?: RunWorkspace;
  readonly pr: RunPullRequest;
  readonly waiting: readonly PendingRequest[];
}

export type TargetStuck =
  | { readonly key: HostKey; readonly kind: "listed"; readonly agents: readonly StuckAgent[] }
  | UnknownTarget;

/**
 * A target's lanes: its configured slots against its dispatched runs busy by the busy rule
 * (`busyDispatched`); unreadable, its slots alone, its busy runs unknown.
 */
export type TargetLanes =
  | {
      readonly key: HostKey;
      readonly kind: "listed";
      readonly slots: PerLane;
      readonly busy: PerLane;
    }
  | (UnknownTarget & { readonly slots: PerLane });

/** The dispatch settings dispatch status shows: enabled only while they say so; the rest as declared. */
export interface ShownDispatch {
  readonly enabled: boolean;
  readonly interval?: string;
  readonly provider?: string;
  readonly model?: string;
}

export interface DispatchStatus {
  /** The host the foreman is placed on. */
  readonly host: HostKey;
  readonly dispatch: ShownDispatch;
  /** The last tick and the timer that starts the next, as read on the foreman's host. */
  readonly tick: ForemanTick;
  readonly targets: readonly TargetLanes[];
}

/** Each target as `listed` maps its runs, or unknown with its reason. */
function perTarget<T extends { readonly kind: "listed" }>(
  reads: readonly TargetRead[],
  listed: (target: ConfiguredTarget, runs: readonly Run[]) => T,
): (T | UnknownTarget)[] {
  return reads.map(({ target, runs }) =>
    runs.kind === "listed"
      ? listed(target, runs.runs)
      : { key: target.key, kind: "unknown", reason: runs.reason },
  );
}

const optional = <K extends string, V>(key: K, value: V | undefined) =>
  (value === undefined ? {} : { [key]: value }) as Partial<Record<K, V>>;

/** `run` on `target` as runs across workers shows it, its open pull request among `pulls`. */
function runSeen(run: Run, target: ConfiguredTarget, pulls: readonly RepositoryPulls[]): RunSeen {
  return {
    id: run.id,
    state: run.state,
    ...optional("work", run.work),
    ...optional("lane", run.lane),
    ...optional("workspace", run.workspace),
    pr: runPullRequest(run, target, pulls),
  };
}

/**
 * Runs across workers: every target's runs, with their state, work and lane, where each works and
 * its open pull request among `pulls` (`runPullRequest`).
 */
export function runsAcrossWorkers(
  reads: readonly TargetRead[],
  pulls: readonly RepositoryPulls[],
): TargetRuns[] {
  return perTarget(reads, (target, runs) => ({
    key: target.key,
    kind: "listed" as const,
    runs: runs.map((run) => runSeen(run, target, pulls)),
  }));
}

/**
 * Stuck agents: every target's agents in `needs_input`, each with where it works, its open pull
 * request and what it waits on; one whose requests were not reported waits on none known, and is
 * still listed.
 */
export function stuckAgents(
  reads: readonly TargetRead[],
  pulls: readonly RepositoryPulls[],
): TargetStuck[] {
  return perTarget(reads, (target, runs) => ({
    key: target.key,
    kind: "listed" as const,
    agents: runs
      .filter(({ state }) => state === "needs_input")
      .map((run) => ({
        id: run.id,
        ...optional("work", run.work),
        ...optional("workspace", run.workspace),
        pr: runPullRequest(run, target, pulls),
        waiting: run.waiting ?? [],
      })),
  }));
}

/**
 * Dispatch status: the foreman's placement and settings, its tick as read, and each target's lane
 * occupancy.
 */
export function dispatchStatus(
  configuration: Pick<ForemanConfiguration, "host_key" | "dispatch">,
  reads: readonly TargetRead[],
  tick: ForemanTick,
): DispatchStatus {
  const { enabled, interval, provider, model } = configuration.dispatch;
  return {
    host: configuration.host_key,
    dispatch: {
      enabled: enabled === true,
      ...(interval === undefined ? {} : { interval }),
      ...(provider === undefined ? {} : { provider }),
      ...(model === undefined ? {} : { model }),
    },
    tick,
    targets: reads.map(({ target, runs }) => {
      const slots = perLane((lane) => target.lanes[lane]);
      if (runs.kind === "unknown")
        return { key: target.key, kind: "unknown", reason: runs.reason, slots };
      return {
        key: target.key,
        kind: "listed",
        slots,
        busy: perLane((lane) => busyDispatched(runs.runs, lane)),
      };
    }),
  };
}

/**
 * What holds skipped work as the foreman reads it now (`docs/specs/foreman.md` §Blocked work): a
 * run on its target, as runs across workers shows it; the run a skip names, its target no longer
 * listing it; or a target that could not be read, with its reason, which may hold it.
 */
export type Holder =
  | { readonly target: HostKey; readonly kind: "run"; readonly run: RunSeen }
  | { readonly target: HostKey; readonly kind: "not_listed"; readonly agent_id: string }
  | { readonly target: HostKey; readonly kind: "unknown"; readonly reason: string };

/** A skip as the last tick recorded it, its work, reason and blocker, and what holds it now. */
export type BlockedSkip = Skipped & { readonly held_by: readonly Holder[] };

/** A dispatched tick's times and outcome; its skips are listed apart. */
export interface DispatchedTick {
  readonly state: "recorded";
  readonly started: string;
  readonly finished: string;
  readonly outcome: "dispatched";
}

/**
 * Blocked work: the last tick, dispatched, with each skip it recorded and what holds it; or the
 * tick as dispatch status reports it when it has no summary (none yet, unreadable, or skipped or
 * failed whole), never an empty list in its place.
 */
export type BlockedWork =
  | { readonly tick: DispatchedTick; readonly skipped: readonly BlockedSkip[] }
  | {
      readonly tick: Exclude<LastTickRead, { readonly outcome: "dispatched" }>;
      readonly skipped?: never;
    };

/**
 * Every run, on any target, whose workspace is on `branch` in `repository` by the run's own
 * repository (`runRepository`, a run's open pull request's join); a target not read is unknown
 * with its reason, never taken for holding nothing. A pull request blocker from a fork still lists
 * a local run on a branch of the same name: the record does not say whose head it is, and each
 * holder's own `pr` says whether its branch's pull request is the blocker.
 */
function onBranch(
  repository: string,
  branch: string,
  reads: readonly TargetRead[],
  pulls: readonly RepositoryPulls[],
): Holder[] {
  return reads.flatMap(({ target, runs }): Holder[] => {
    if (runs.kind === "unknown")
      return [{ target: target.key, kind: "unknown", reason: runs.reason }];
    // TODO(re-evaluate when a factory's repository takes pull requests from forks): leave out
    // the local runs of a fork's pull request blocker rather than list them by branch name alone.
    return runs.runs
      .filter(
        (run) =>
          run.workspace?.branch === branch &&
          runRepository(run, target, pulls)?.repository.key === repository,
      )
      .map((run) => ({ target: target.key, kind: "run", run: runSeen(run, target, pulls) }));
  });
}

/** The run a skip names, as read now on its target: listed, not listed, or its target unknown. */
function namedRun(
  key: HostKey,
  agent_id: string,
  reads: readonly TargetRead[],
  pulls: readonly RepositoryPulls[],
): Holder {
  const read = reads.find(({ target }) => target.key === key);
  if (read?.runs.kind === "unknown")
    return { target: key, kind: "unknown", reason: read.runs.reason };
  const run = read?.runs.runs.find(({ id }) => id === agent_id);
  if (read === undefined || run === undefined) return { target: key, kind: "not_listed", agent_id };
  return { target: key, kind: "run", run: runSeen(run, read.target, pulls) };
}

const isText = (value: unknown): value is string => typeof value === "string";

/** A recorded value's own fields when it is an object, else none. */
const fieldsOf = (value: unknown): Fields =>
  typeof value === "object" && value !== null ? (value as Fields) : {};

/**
 * What holds one recorded skip, read as written: by its blocker's kind, none without one. A
 * malformed blocker is held by none: a branch or pull request one needs its branch and the skip's
 * repository as text, a run one its target and agent ID, and any other kind holds nothing, so a
 * missing field never matches a run's missing one.
 */
function holdersOf(
  skip: Fields,
  reads: readonly TargetRead[],
  pulls: readonly RepositoryPulls[],
): Holder[] {
  const { kind, branch, target, agent_id } = fieldsOf(skip.blocker);
  if ((kind === "pull_request" || kind === "branch") && isText(branch) && isText(skip.repository))
    return onBranch(skip.repository, branch, reads, pulls);
  if (kind === "run" && isText(target) && isText(agent_id))
    return [namedRun(target as HostKey, agent_id, reads, pulls)];
  return [];
}

/**
 * Blocked work (`docs/specs/foreman.md` §Blocked work): the last tick's skips, each as recorded,
 * its entries read as written, with what holds it among every target's runs as read now
 * (`reads`), each shown with its open pull request among `pulls`.
 */
export function blockedWork(
  last: LastTickRead,
  reads: readonly TargetRead[],
  pulls: readonly RepositoryPulls[],
): BlockedWork {
  if (last.state !== "recorded" || last.outcome !== "dispatched") return { tick: last };
  const { started, finished, summary } = last;
  return {
    tick: { state: "recorded", started, finished, outcome: "dispatched" },
    skipped: summary.skipped.map((skip) => {
      const fields = fieldsOf(skip);
      const held_by = holdersOf(fields, reads, pulls);
      return Object.fromEntries([...Object.entries(fields), ["held_by", held_by]]) as BlockedSkip;
    }),
  };
}

/**
 * The largest prompt or denial message an acting tool sends, in UTF-8 bytes: well under the 1 MiB
 * Paseo's client buffers before it waits for its socket to drain, where a connection closing would
 * be told apart from a refusal no longer, even escaped as JSON six bytes to one.
 */
export const ACT_TEXT_LIMIT = 65_536;

/** A call of a tool that acts, as its parameters gave it, none of it checked yet. */
export type ActCall =
  | {
      readonly tool: "send_prompt";
      readonly target: string;
      readonly agent: string;
      readonly text: string;
    }
  | { readonly tool: "stop_agent"; readonly target: string; readonly agent: string }
  | {
      readonly tool: "answer_permission";
      readonly target: string;
      readonly agent: string;
      readonly request: string;
      readonly decision: "allow" | "deny";
      readonly message?: string;
    };

/** A call of `answer_permission`. */
export type AnswerCall = Extract<ActCall, { readonly tool: "answer_permission" }>;

/**
 * The message an answer carries: none when none was given or it is empty, as a client filling an
 * optional string gives it, with allow or deny alike.
 */
export function answerMessage(call: AnswerCall): string | undefined {
  return call.message === "" ? undefined : call.message;
}

/** Whether a call goes on to read its target: the target, or why it is refused. */
export type ActAdmission =
  | { readonly ok: true; readonly target: ConfiguredTarget }
  | { readonly ok: false; readonly reason: string };

/**
 * Every refusal of a call, in fffactory's words with its next action. Only a target, agent or
 * request that passed its format check is ever named, and no text the caller gave.
 */
const ACT_REFUSALS = {
  targetMalformed: "the target is not a host key: name a target runs_across_workers lists",
  undeclared: (target: string) =>
    `${target} is not a target the foreman reads: name a target runs_across_workers lists`,
  agentMalformed: "the agent is not an agent ID: name an agent runs_across_workers lists",
  requestMalformed: "the request is not a request ID: name a request stuck_agents lists",
  emptyPrompt: "the prompt is empty: give it text",
  largePrompt: `the prompt is larger than ${ACT_TEXT_LIMIT} bytes: send a shorter one`,
  largeMessage: `the message is larger than ${ACT_TEXT_LIMIT} bytes: deny with a shorter one`,
  messageWithAllow: "a message goes only with deny: allow without one, or deny",
  unreadable: (target: string, reason: string) =>
    `${target} could not be read: ${reason}; act once runs_across_workers lists it`,
  notListed: (agent: string, target: string) =>
    `${agent} is not listed on ${target}: name an agent runs_across_workers lists there`,
  waiting: (agent: string) =>
    `${agent} is waiting on a permission: answer it with answer_permission, or stop_agent then send_prompt`,
  notWaitingOn: (agent: string) =>
    `${agent} is not waiting on that request: answer one stuck_agents lists for it`,
} as const;

const overLimit = (text: string): boolean => new TextEncoder().encode(text).length > ACT_TEXT_LIMIT;

/** What is wrong with a prompt, or nothing. */
function promptProblem(text: string): string | undefined {
  if (text === "") return ACT_REFUSALS.emptyPrompt;
  return overLimit(text) ? ACT_REFUSALS.largePrompt : undefined;
}

/** What is wrong with an answer's request and message, an empty message none, or nothing. */
function answerProblem(call: AnswerCall): string | undefined {
  if (!isRequestId(call.request)) return ACT_REFUSALS.requestMalformed;
  const message = answerMessage(call);
  if (message === undefined) return undefined;
  if (call.decision === "allow") return ACT_REFUSALS.messageWithAllow;
  return overLimit(message) ? ACT_REFUSALS.largeMessage : undefined;
}

/** What is wrong with a call's own fields, its target apart, or nothing. */
function callProblem(call: ActCall): string | undefined {
  if (!AGENT_ID.test(call.agent)) return ACT_REFUSALS.agentMalformed;
  if (call.tool === "send_prompt") return promptProblem(call.text);
  return call.tool === "answer_permission" ? answerProblem(call) : undefined;
}

/**
 * Whether `call` goes on to read its target, decided before anything is read: its target a host
 * key the configuration declares, its agent an agent ID (`AGENT_ID`) and its request a request ID
 * (`isRequestId`), a prompt neither empty nor over `ACT_TEXT_LIMIT`, and a message only with deny
 * and not over it, an empty one none (`answerMessage`).
 */
export function admitAct(configuration: ForemanConfiguration, call: ActCall): ActAdmission {
  if (!parseHostKey(call.target).ok) return { ok: false, reason: ACT_REFUSALS.targetMalformed };
  const target = configuration.targets.find(({ key }) => key === call.target);
  if (target === undefined) return { ok: false, reason: ACT_REFUSALS.undeclared(call.target) };
  const problem = callProblem(call);
  return problem === undefined ? { ok: true, target } : { ok: false, reason: problem };
}

/**
 * Why `call` may not act on what its target's fresh read shows, or nothing: the target unreadable;
 * the agent not listed there by its exact ID, never a prefix or a title Paseo would resolve; for
 * `send_prompt`, the agent waiting on a permission (`needs_input`); for `answer_permission`, the
 * request not among those the agent waits on, by its exact ID. Any listed agent may be acted on,
 * dispatched or not. Only for a call `admitAct` admitted, so the agent it names passed its check.
 */
export function actRefusal(read: TargetRead, call: ActCall): string | undefined {
  const { target, runs } = read;
  if (runs.kind === "unknown") return ACT_REFUSALS.unreadable(target.key, runs.reason);
  const run = runs.runs.find(({ id }) => id === call.agent);
  if (run === undefined) return ACT_REFUSALS.notListed(call.agent, target.key);
  if (call.tool === "send_prompt" && run.state === "needs_input")
    return ACT_REFUSALS.waiting(call.agent);
  if (
    call.tool === "answer_permission" &&
    !(run.waiting ?? []).some(({ id }) => id === call.request)
  )
    return ACT_REFUSALS.notWaitingOn(call.agent);
  return undefined;
}

/** The port the foreman's MCP listens on, on its host's tailnet IPv4 address alone. */
export const FOREMAN_PORT = 6768;

/** Tailscale's IPv4 range, 100.64.0.0/10: the only addresses the foreman ever listens on. */
const TAILNET_FIRST = 100;
const TAILNET_SECOND_MIN = 64;
const TAILNET_SECOND_MAX = 127;
const OCTET = /^(?:0|[1-9][0-9]{0,2})$/;

/**
 * The address the foreman listens on, from what tailscaled reports as its tailnet IPv4 address
 * (`tailscale ip -4`): exactly one address in Tailscale's range, 100.64.0.0/10. Anything else,
 * every address (`0.0.0.0`), loopback, an IPv6 address, another network's or several, is none:
 * the foreman never listens there.
 */
export function tailnetListenAddress(text: string): string | undefined {
  const lines = text.split("\n").filter((line) => line.trim() !== "");
  if (lines.length !== 1) return undefined;
  const address = (lines[0] ?? "").trim();
  const parts = address.split(".");
  if (parts.length !== 4 || !parts.every((part) => OCTET.test(part))) return undefined;
  const [first, second, third, fourth] = parts.map(Number);
  if ([third, fourth].some((octet) => octet === undefined || octet > 255)) return undefined;
  if (first !== TAILNET_FIRST || second === undefined) return undefined;
  return second >= TAILNET_SECOND_MIN && second <= TAILNET_SECOND_MAX ? address : undefined;
}

/**
 * The port a public foreman's second listener serves on, on its host's private VPC IPv4 address
 * alone, where the factory's load balancer forwards to it.
 */
export const FOREMAN_PUBLIC_PORT = 6769;

/**
 * The idle timeout, in seconds, of a public foreman's load balancer (`modules/foreman-endpoint`'s
 * `idle_timeout`). AWS requires the target's keep-alive to outlast it, or the load balancer may
 * reuse a connection the foreman has just closed and answer 502: the public listener keeps an
 * idle connection 300 s (mcp-proxy's default, which fastmcp gives no option to change). fastmcp
 * pings an open MCP session every 5 s and a tool answers within seconds, so no stream idles this
 * long.
 */
export const FOREMAN_ENDPOINT_IDLE_TIMEOUT_S = 240;

/**
 * The address a public foreman's second listener listens on, from what instance metadata reports
 * as the host's private IPv4 address (`local-ipv4`): exactly one unicast IPv4 address. Anything
 * else, every address (0.0.0.0/8), loopback, link-local, multicast or broadcast, an IPv6 address
 * or several, is none: the foreman never listens there.
 */
export function privateListenAddress(text: string): string | undefined {
  const lines = text.split("\n").filter((line) => line.trim() !== "");
  if (lines.length !== 1) return undefined;
  const address = (lines[0] ?? "").trim();
  const parts = address.split(".");
  if (parts.length !== 4 || !parts.every((part) => OCTET.test(part))) return undefined;
  const [first = 0, second = 0, third = 0, fourth = 0] = parts.map(Number);
  if ([first, second, third, fourth].some((octet) => octet > 255)) return undefined;
  if (first === 0 || first === 127 || first >= 224) return undefined;
  return first === 169 && second === 254 ? undefined : address;
}

/** `host foreman inspect --json`, run with the active release over SSH as `fffactory-admin`. */
export const FOREMAN_INSPECT_COMMAND = remoteCommand([
  WORKER_EXECUTABLE,
  "host",
  "foreman",
  "inspect",
  "--json",
]);

/** A target as the foreman's inspection read it: readable, or unknown with the reason. */
export type InspectedTarget =
  | { readonly key: HostKey; readonly state: "readable" }
  | { readonly key: HostKey; readonly state: "unknown"; readonly reason: string };

/** The foreman's configuration as the inspection found it: read, or why not. */
export type InspectedConfiguration =
  | { readonly state: "read" }
  | { readonly state: "unreadable"; readonly reason: string };

/**
 * `host foreman inspect`'s document: the host it ran on, the foreman's service state, every target
 * its configuration names, read through the foreman's own reads, and its tick, without its summary
 * or reason. `targets` is null exactly when the configuration was not read, so an unconfigured
 * foreman never reads as one with none. `tick` is absent from a release before it (unreachable
 * since version 2: the TODO at `HOST_PROTOCOL_VERSION`), and read as absent when malformed.
 */
export interface ForemanInspection {
  readonly protocol_version: typeof HOST_PROTOCOL_VERSION;
  readonly hostname: string;
  readonly service: ServiceState;
  readonly configuration: InspectedConfiguration;
  readonly targets: readonly InspectedTarget[] | null;
  readonly tick?: InspectedTick;
}

/** `host foreman inspect` as the CLI had it: its document, or why it was not read. */
export type ForemanRead =
  | { readonly kind: "inspected"; readonly inspection: ForemanInspection }
  | { readonly kind: "not_read"; readonly reason: string };

/** Each target read: `listed` is readable, unknown keeps its reason. */
export function inspectedTargets(reads: readonly TargetRead[]): InspectedTarget[] {
  return reads.map(({ target, runs }) =>
    runs.kind === "listed"
      ? { key: target.key, state: "readable" }
      : { key: target.key, state: "unknown", reason: runs.reason },
  );
}

const TARGET_STATES = ["readable", "unknown"] as const;
const CONFIGURATION_STATES = ["read", "unreadable"] as const;

/** The document as the worker prints it, its fields in order, indented by two spaces. */
export function foremanInspectionJson(inspection: ForemanInspection): string {
  const document = {
    protocol_version: HOST_PROTOCOL_VERSION,
    hostname: inspection.hostname,
    service: inspection.service,
    configuration:
      inspection.configuration.state === "read"
        ? { state: "read" }
        : { state: "unreadable", reason: inspection.configuration.reason },
    targets:
      inspection.targets?.map((target) =>
        target.state === "readable"
          ? { key: target.key, state: "readable" }
          : { key: target.key, state: "unknown", reason: target.reason },
      ) ?? null,
    ...(inspection.tick === undefined ? {} : { tick: inspectedTickFields(inspection.tick) }),
  };
  return JSON.stringify(document, null, 2);
}

function readInspectedTarget(value: unknown, path: string): InspectedTarget {
  const fields = record(value, path);
  const key = parsed(parseHostKey(asText(fields.key)), `${path}.key`);
  const state = oneOf(fields.state, `${path}.state`, TARGET_STATES);
  if (state === "readable") return { key, state };
  return { key, state, reason: string(fields.reason, `${path}.reason`, SENTENCE) };
}

function readInspectedConfiguration(value: unknown): InspectedConfiguration {
  const fields = record(value, "configuration");
  const state = oneOf(fields.state, "configuration.state", CONFIGURATION_STATES);
  if (state === "read") return { state };
  return { state, reason: string(fields.reason, "configuration.reason", SENTENCE) };
}

function readInspection(document: Fields): ForemanInspection {
  const hostname = string(document.hostname, "hostname", TOKEN);
  const service = oneOf(document.service, "service", SERVICE_STATES);
  const configuration = readInspectedConfiguration(document.configuration);
  if ((document.targets === null) !== (configuration.state === "unreadable"))
    throw new Invalid("targets must be null exactly when the configuration was not read");
  const targets =
    document.targets === null
      ? null
      : array(document.targets, "targets").map((target, index) =>
          readInspectedTarget(target, `targets[${index}]`),
        );
  const tick = readInspectedTick(document.tick);
  return {
    protocol_version: HOST_PROTOCOL_VERSION,
    hostname,
    service,
    configuration,
    targets,
    ...(tick === undefined ? {} : { tick }),
  };
}

/** Reads `host foreman inspect`'s answer. Its problems name a field, never quote its value. */
export function parseForemanInspection(text: string): DocumentParse<ForemanInspection> {
  return parseVersioned(text, readInspection);
}

/**
 * What EC2 and the operator's tailnet view say of a target as apply verifies the foreman: whether
 * EC2 reports its one machine running, null when its inventory was not read, and whether the one
 * device carrying its hostname and the factory's tag is online, false when the view says nothing
 * of it. Without EC2's word the target is judged by the tailnet alone, as status judges a stopped
 * worker (`stoppedWorkers`).
 */
export interface TargetPresence {
  readonly running: boolean | null;
  readonly online: boolean;
}

/** A target's presence from EC2's inventory (undefined when not read) and the tailnet's view. */
export function targetPresence(
  inventory: MachineInventory | undefined,
  view: PeerView,
  target: { readonly key: HostKey; readonly hostname: string },
  tag: string,
): TargetPresence {
  const running =
    inventory === undefined || inventory.kind === "unavailable"
      ? null
      : machineFacts(inventory, target.key).machine === "running";
  if (view.kind !== "peers") return { running, online: false };
  const resolution = resolveWorker(view.peers, target.hostname, tag).kind;
  return { running, online: resolution === "found" || resolution === "no_ssh" };
}

/**
 * A target as apply judges the foreman's read of it: `readable`; `unreadable`, not read though the
 * tailnet reports it online and EC2 running, or EC2's inventory was not read, which fails
 * verification; or `unknown`, not read while either does not, which fails nothing.
 */
export type TargetReach =
  | { readonly key: HostKey; readonly reach: "readable" }
  | {
      readonly key: HostKey;
      readonly reach: "unknown" | "unreadable";
      readonly reason: string;
      readonly presence: TargetPresence;
    };

/**
 * The verification rule: online, running or not known by EC2, and not read fails; anything else
 * not read is unknown.
 */
export function targetReach(target: InspectedTarget, presence: TargetPresence): TargetReach {
  if (target.state === "readable") return { key: target.key, reach: "readable" };
  const reach = presence.online && presence.running !== false ? "unreadable" : "unknown";
  return { key: target.key, reach, reason: target.reason, presence };
}

/** The foreman's host, by its key and tailnet hostname. */
export interface ForemanHost {
  readonly key: HostKey;
  readonly hostname: string;
}

/**
 * What apply observed of the foreman: its host stopped, or skipped by the workers stage, so not
 * inspected; its inspection not had, with why and the next action; or its inspection.
 */
export type ForemanObservation =
  | { readonly kind: "stopped" }
  | { readonly kind: "skipped" }
  | { readonly kind: "not_read"; readonly reason: string; readonly nextAction: string }
  | { readonly kind: "inspected"; readonly inspection: ForemanInspection };

/** A next action the foreman's verification leaves, and the hosts it is for. */
export interface ForemanAction {
  readonly keys: readonly HostKey[];
  readonly action: string;
}

/**
 * Apply's verdict on the foreman (`docs/specs/plan-apply.md` §Verifying the foreman): `inspected`,
 * with its service's state and each target's reach, or null for those its configuration could not
 * give; `not_inspected`; or `stopped`, its host stopped and nothing checked. Ready when its service
 * is active, its configuration names every declared host, and no target is unreadable; a stopped
 * host is ready, as a stopped worker does not keep the factory from it.
 */
export interface ForemanVerification extends ForemanHost {
  readonly state: "inspected" | "not_inspected" | "stopped";
  readonly service: ServiceState | null;
  readonly targets: readonly TargetReach[] | null;
  readonly ready: boolean;
  readonly summary: string;
  /** Anything not read or not ready, in fffactory's own words. */
  readonly details: readonly string[];
  readonly nextActions: readonly ForemanAction[];
}

/**
 * What a verdict on the foreman is judged against: its host, every declared host, and the port
 * each target's execution backend is read on, as its adapter names it (`ControlPlane.tailnetPort`).
 */
export interface ForemanContext {
  readonly foreman: ForemanHost;
  readonly declared: readonly ForemanHost[];
  readonly port: string;
}

/**
 * The tailnet grant a foreman needs to read every target: the factory's tag to itself on the
 * backend's port. The tag is never echoed: its format could hold a pasted secret.
 */
export function foremanGrant({ foreman, port }: Pick<ForemanContext, "foreman" | "port">): string {
  return thenRerunApply(
    `Grant the factory's tag (tailscale.tag in factory.json) access to its own hosts on tcp:${port} in the tailnet policy, ` +
      `so the foreman on ${foreman.hostname} can read their agents`,
  );
}

function checkService(foreman: ForemanHost): string {
  return thenRerunApply(`Check \`systemctl status ${FOREMAN_SERVICE}\` on ${foreman.hostname}`);
}

function reachDetail(target: TargetReach): string[] {
  if (target.reach === "readable") return [];
  if (target.reach === "unreadable") return [`${target.key} cannot be read: ${target.reason}`];
  const why =
    target.presence.running === null
      ? "the tailnet not reporting it online and EC2's inventory not read"
      : target.presence.running
        ? "the tailnet not reporting it online"
        : "EC2 not reporting it running";
  return [`${target.key} is unknown, ${why}: ${target.reason}`];
}

function notInspected(
  foreman: ForemanHost,
  summary: string,
  nextActions: readonly ForemanAction[],
): ForemanVerification {
  return {
    ...foreman,
    state: "not_inspected",
    service: null,
    targets: null,
    ready: false,
    summary,
    details: [],
    nextActions,
  };
}

/** What keeps the foreman itself from being ready: its service, configuration and coverage. */
function foremanProblems(
  declared: readonly ForemanHost[],
  inspection: ForemanInspection,
  targets: readonly TargetReach[] | null,
): string[] {
  const named = new Set(targets?.map(({ key }) => key));
  const unnamed = targets === null ? [] : declared.filter(({ key }) => !named.has(key));
  return [
    ...(inspection.service === "active" ? [] : [`${FOREMAN_SERVICE} is ${inspection.service}`]),
    ...(inspection.configuration.state === "read" ? [] : [inspection.configuration.reason]),
    ...unnamed.map(({ key }) => `Its configuration does not name ${key}`),
  ];
}

function inspectedSummary(
  foreman: ForemanHost,
  problems: readonly string[],
  targets: readonly TargetReach[],
): string {
  const count = (reach: TargetReach["reach"]) =>
    targets.filter((target) => target.reach === reach).length;
  if (problems.length > 0) return `The foreman on ${foreman.key} is not ready`;
  const unreadable = count("unreadable");
  if (unreadable > 0)
    return `The foreman on ${foreman.key} cannot read ${unreadable} of ${targets.length} workers`;
  const read = count("readable");
  return read === targets.length
    ? `The foreman on ${foreman.key} reads every worker`
    : `The foreman on ${foreman.key} reads ${read} of ${targets.length} workers; the others are not running and online`;
}

function inspectedVerdict(
  context: ForemanContext,
  inspection: ForemanInspection,
  presence: (key: HostKey) => TargetPresence,
): ForemanVerification {
  const { foreman, declared } = context;
  const targets =
    inspection.targets?.map((target) => targetReach(target, presence(target.key))) ?? null;
  const problems = foremanProblems(declared, inspection, targets);
  const unreadable = (targets ?? []).filter(({ reach }) => reach === "unreadable");
  const nextActions: ForemanAction[] = [];
  if (problems.length > 0) nextActions.push({ keys: [foreman.key], action: checkService(foreman) });
  if (unreadable.length > 0)
    nextActions.push({ keys: unreadable.map(({ key }) => key), action: foremanGrant(context) });
  return {
    ...foreman,
    state: "inspected",
    service: inspection.service,
    targets,
    ready: nextActions.length === 0,
    summary: inspectedSummary(foreman, problems, targets ?? []),
    details: [...problems, ...(targets ?? []).flatMap(reachDetail)],
    nextActions,
  };
}

/**
 * The foreman's verdict from what apply observed of it, judged against its context, and each
 * target's presence, asked only of a target not read.
 */
export function foremanVerdict(
  context: ForemanContext,
  observation: ForemanObservation,
  presence: (key: HostKey) => TargetPresence,
): ForemanVerification {
  const { foreman } = context;
  switch (observation.kind) {
    case "stopped":
      return {
        ...foreman,
        state: "stopped",
        service: null,
        targets: null,
        ready: true,
        summary: `The foreman's host ${foreman.key} is stopped: nothing was checked`,
        details: [],
        nextActions: [],
      };
    case "skipped":
      return notInspected(foreman, `The foreman was not inspected: ${foreman.key} was skipped`, []);
    case "not_read":
      return notInspected(foreman, `The foreman could not be inspected: ${observation.reason}`, [
        { keys: [foreman.key], action: observation.nextAction },
      ]);
    case "inspected":
      return inspectedVerdict(context, observation.inspection, presence);
  }
}
