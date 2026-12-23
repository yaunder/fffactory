/**
 * A loopback stand-in for a worker's Paseo daemon, as far as the foreman reaches it over the
 * tailnet (`docs/specs/execution-backend.md` §A remote target): its WebSocket at `/ws`, the
 * password check (a bearer subprotocol checked at the upgrade, closing 4401 `Incorrect password` as
 * 0.20.3 does, or the hello's password, refused with `hello.rejected`), the `server_info` status
 * that admits a client, with 0.20.3's creation lifecycle, workspace terminals and workspace
 * multiplicity, `fetch_agents_request`, answered with the agents it holds, `pageSize` at a time, as
 * 0.20.3's agent directory pages them, `fetch_workspaces_request`, answered with the workspace
 * descriptors it holds, paged the same way, and a launch: `workspace.create.request`, answered with
 * a worktree workspace it then holds, and `agent.create.request`, answered with a running agent in
 * that workspace it then holds, newest first. And a preparation, as 0.20.3 behaves in
 * `docs/research/paseo-0.20.x.md` §A command in a terminal: the registered projects
 * (`project.list.request`), a checkout's own workspace opened (`open_project_request`, registering
 * an unregistered directory as 0.20.3 does), and one terminal running a scripted command: created
 * in a workspace with its size, listed while its command runs, captured as screen rows (each
 * logical line wrapped at its columns, nothing marking a wrap, blank rows padding the screen), and,
 * once its command has exited, gone from the list with its buffer, its capture empty rather than
 * refused; killed, gone too, and a kill of a terminal already gone still answered success. And
 * acting on an agent it holds, as 0.20.3's session answers each act: a prompt
 * (`send_agent_message_request`), accepted for a listed agent, queued behind a running turn when
 * the prompt asks to queue, refused (`accepted: false`) for any other; a stop (`cancel_agent_request`),
 * its running turn cancelled and the agent idle, still listed, a stop of any other answered with an
 * error; and an answer to a pending permission (`agent_permission_response`), which resolves it
 * (`agent_permission_resolved`), or, for a request the agent does not wait on, the session's
 * `rpc_error` under the permission's own request ID; or, as misbehaviors, every act refused, never
 * answered, or its connection closed once the act is recorded; and a daemon from before 0.18.2,
 * announcing no queue for a prompt from no agent. Never a real daemon: it binds 127.0.0.1 on a
 * free port, and a test points the adapter at it.
 */
import type { Server, ServerWebSocket } from "bun";

/** How the daemon answers, beside its agents. */
export type DaemonBehavior =
  /** As 0.20.3 answers. */
  | "answers"
  /** Accepts the connection and never answers the hello. */
  | "silent"
  /** Refuses every hello as from an incompatible protocol, whatever its password. */
  | "incompatible"
  /** Admits the client, then answers the agent list with a payload no schema accepts. */
  | "malformed"
  /** Admits the client, then answers the agent list with an RPC error. */
  | "rpc_error"
  /** Admits the client, then never answers the agent list. */
  | "hangs";

/** How the daemon answers the workspace list, whatever it answers the agent list. */
export type WorkspaceListBehavior =
  /** As 0.20.3 answers: the workspaces it holds. */
  | "answers"
  /** Answers with a payload no schema accepts. */
  | "malformed"
  /** Answers with an RPC error carrying `REFUSAL`. */
  | "rpc_error"
  /** Never answers. */
  | "hangs";

/** How the daemon answers a launch's two requests. */
export type LaunchBehavior =
  /** As 0.20.3 answers: the workspace, then the agent, `LAUNCHED_AGENT`. */
  | "answers"
  /** Refuses the workspace with `REFUSAL`. */
  | "workspace_refused"
  /** Never answers the workspace. */
  | "workspace_hangs"
  /** Creates the workspace, then refuses the agent with `REFUSAL`. */
  | "agent_refused"
  /** Creates the workspace, then never answers the agent. */
  | "agent_hangs"
  /** Creates both, the agent with an ID that could be read as an option. */
  | "invalid_agent_id";

/** How the daemon answers a preparation's requests, beside the terminal's command. */
export type PreparationBehavior =
  /** As 0.20.3 answers. */
  | "answers"
  /** Refuses the project list with an RPC error. */
  | "projects_refused"
  /** Refuses to open the checkout's workspace with `REFUSAL`. */
  | "open_refused"
  /** Refuses the terminal with `REFUSAL`, as for a command that does not exist. */
  | "terminal_refused"
  /** Never answers the terminal's creation, though it runs its command. */
  | "terminal_hangs"
  /** Refuses every capture with an RPC error. */
  | "capture_refused"
  /** Never answers a capture. */
  | "capture_hangs"
  /** Never answers a kill. */
  | "kill_hangs";

/** How the daemon answers an act on an agent: a prompt, a stop or a permission's answer. */
export type ActingBehavior =
  /** As 0.20.3 answers, by the agents it holds. */
  | "answers"
  /** Refuses every act with `REFUSAL`, as for an agent it does not hold. */
  | "refused"
  /** Records every act and never answers. */
  | "hangs"
  /** Records every act, then closes the connection without answering it. */
  | "drops";

/**
 * What a terminal's command does, counted in the captures asked of it: the logical lines it has
 * printed by each capture (`printed[n]` by the n-th, the last from then on), and the capture by
 * which it has exited (never: it holds until it is killed).
 */
export interface TerminalCommand {
  readonly printed: readonly (readonly string[])[];
  readonly exitsBy?: number;
}

export interface FakeDaemonOptions {
  readonly password: string;
  readonly agents?: readonly Record<string, unknown>[];
  readonly behavior?: DaemonBehavior;
  /** The workspace descriptors it holds (`workspaceDescriptor`), none unless given. */
  readonly workspaces?: readonly Record<string, unknown>[];
  readonly workspaceList?: WorkspaceListBehavior;
  readonly launch?: LaunchBehavior;
  readonly pageSize?: number;
  /** The project roots registered with the daemon, as a worker's registration leaves them. */
  readonly projects?: readonly string[];
  readonly preparation?: PreparationBehavior;
  /** What a created terminal's command does; by default it prints nothing and holds. */
  readonly command?: TerminalCommand;
  readonly acting?: ActingBehavior;
  /**
   * Whether its `server_info` announces `nonAgentMessageQueue`, as every daemon since 0.18.2
   * does; one before it leaves the feature out.
   */
  readonly queuesNonAgentPrompts?: boolean;
}

/** A terminal the daemon holds while its command runs. */
export interface FakeTerminal {
  readonly id: string;
  readonly workspaceId: string;
  readonly cwd: string;
  readonly rows: number;
  readonly cols: number;
  /** Captures asked of it so far: the command's clock. */
  captures: number;
  /** Whether its creation was answered, so the client learned its ID. */
  answered: boolean;
  /** Whether it was killed. */
  killed: boolean;
}

export interface FakeDaemon {
  /** `ws://127.0.0.1:PORT/ws`. */
  readonly url: string;
  readonly port: number;
  /** Every agent-list request received, as sent. */
  readonly requests: Record<string, unknown>[];
  /** Every workspace-list request received, as sent. */
  readonly workspaceRequests: Record<string, unknown>[];
  /** Every workspace and agent creation request received, as sent, in order. */
  readonly creations: Record<string, unknown>[];
  /** Every project, workspace and terminal request a preparation makes, as sent, in order. */
  readonly preparations: Record<string, unknown>[];
  /** Every prompt, stop and permission answer received, as sent, in order. */
  readonly actions: Record<string, unknown>[];
  /** The type of every session request received, whatever it asked, in order. */
  readonly received: string[];
  /** Every terminal created, running or not. */
  readonly terminals: FakeTerminal[];
  /** The project roots registered, an unregistered one opened among them. */
  readonly projects: string[];
  /** How many connections were opened, and how many are still open. */
  readonly connections: { opened: number; open: number };
  stop(): Promise<void>;
}

const BEARER = "paseo.bearer.";

/** The agent a launch the daemon answers creates. */
export const LAUNCHED_AGENT = "agent-1";
/** The workspace it creates, and its worktree's directory. */
export const LAUNCHED_WORKSPACE = "workspace-1";
export const WORKTREE_DIRECTORY = "/home/factory/.paseo/worktrees/product/dispatch-epic-101";
/** What the daemon says when it refuses a creation: its address and a password, never repeated. */
export const REFUSAL = "ws://127.0.0.1:6767/ws refused Paseo-pw-7f3e9a";
/** The workspace a checkout opens as, the same at every open. */
export const CHECKOUT_WORKSPACE = "workspace-checkout";
/** A terminal's size when its creation names none, as 0.20.3's. */
export const DEFAULT_TERMINAL = { rows: 24, cols: 80 } as const;

interface Socket {
  readonly bearer: string | null;
}

/** A Paseo 0.20.3 agent snapshot with the fields its schema requires, and `fields` over them. */
export function agentSnapshot(fields: Record<string, unknown>): Record<string, unknown> {
  return {
    provider: "claude",
    cwd: "/home/factory/.paseo/worktrees/repo/one",
    model: "claude-sonnet-5",
    createdAt: "2026-12-10T10:00:00.000Z",
    updatedAt: "2026-12-10T10:05:00.000Z",
    lastUserMessageAt: null,
    capabilities: {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: true,
      supportsMcpServers: true,
      supportsReasoningStream: true,
      supportsToolInvocations: true,
    },
    currentModeId: "default",
    availableModes: [],
    pendingPermissions: [],
    persistence: null,
    title: null,
    labels: {},
    ...fields,
  };
}

/**
 * A Paseo 0.20.3 workspace descriptor with the fields its schema requires, and `fields` over
 * them: by default a worktree of `/workspace/repos/product` on no branch.
 */
export function workspaceDescriptor(fields: Record<string, unknown>): Record<string, unknown> {
  return {
    id: "workspace-0",
    projectId: "project-1",
    projectDisplayName: "product",
    projectRootPath: "/workspace/repos/product",
    projectKind: "git",
    workspaceKind: "worktree",
    name: "workspace",
    status: "running",
    activityAt: null,
    ...fields,
  };
}

const PROJECT = {
  projectKey: "repo",
  projectName: "repo",
  checkout: {
    cwd: "/workspace/repos/repo",
    isGit: true,
    currentBranch: "main",
    remoteUrl: null,
    isPaseoOwnedWorktree: false,
  },
};

const session = (message: Record<string, unknown>) => JSON.stringify({ type: "session", message });

function serverInfo(queuesNonAgentPrompts = true): string {
  return session({
    type: "status",
    payload: {
      status: "server_info",
      protocolVersion: 1,
      serverId: "srv_fake",
      hostname: "fake",
      version: "0.20.3",
      features: {
        backgroundWorkspaces: true,
        backgroundAgents: true,
        creationLifecycle: true,
        workspaceTerminals: true,
        // Every daemon since 0.1.97 says so; without it the client makes a workspace list of agents.
        workspaceMultiplicity: true,
        // Since 0.18.2: a prompt from no agent may queue behind a running turn.
        ...(queuesNonAgentPrompts ? { nonAgentMessageQueue: true } : {}),
      },
    },
  });
}

/** One page of `items` after the request's cursor, `pageSize` long, with the next one's cursor. */
function paged<T>(items: readonly T[], request: Record<string, unknown>, pageSize: number) {
  const cursor = (request.page as { cursor?: string } | undefined)?.cursor;
  const start = cursor === undefined ? 0 : Number(cursor);
  const next = start + pageSize < items.length ? String(start + pageSize) : null;
  return {
    entries: items.slice(start, start + pageSize),
    pageInfo: { nextCursor: next, prevCursor: cursor ?? null, hasMore: next !== null },
  };
}

function page(
  agents: readonly Record<string, unknown>[],
  request: Record<string, unknown>,
  pageSize: number,
): Record<string, unknown> {
  const { entries, pageInfo } = paged(agents, request, pageSize);
  return {
    type: "fetch_agents_response",
    payload: {
      requestId: request.requestId,
      entries: entries.map((agent) => ({ agent, project: PROJECT })),
      pageInfo,
    },
  };
}

/** The worktree workspace 0.20.3 answers a branch-off source with, on its new branch. */
function worktreeWorkspace(source: Record<string, unknown>): Record<string, unknown> {
  return {
    id: LAUNCHED_WORKSPACE,
    projectId: "project-1",
    projectDisplayName: "product",
    projectRootPath: source.cwd,
    workspaceDirectory: WORKTREE_DIRECTORY,
    projectKind: "git",
    workspaceKind: "worktree",
    name: source.branchName,
    branch: source.branchName,
    baseBranch: source.baseBranch,
    status: "running",
    activityAt: null,
  };
}

/** A project as 0.20.3 lists it. */
const projectOf = (root: string, index: number) => ({
  projectId: `project-${index + 1}`,
  projectKey: root,
  projectDisplayName: root.split("/").at(-1) ?? root,
  projectRootPath: root,
  projectKind: "git",
});

/** The checkout's own workspace, as 0.20.3 opens a registered checkout. */
const checkoutWorkspace = (root: string) => ({
  id: CHECKOUT_WORKSPACE,
  projectId: "project-1",
  projectDisplayName: root.split("/").at(-1) ?? root,
  projectRootPath: root,
  workspaceDirectory: root,
  projectKind: "git",
  workspaceKind: "local_checkout",
  name: "main",
  branch: "main",
  status: "done",
  activityAt: null,
});

/** A logical line as a terminal's rows: cut at its columns, each row's end trimmed. */
const wrapped = (line: string, cols: number): string[] => {
  const rows: string[] = [];
  for (let at = 0; at < Math.max(line.length, 1); at += cols)
    rows.push(line.slice(at, at + cols).trimEnd());
  return rows;
};

/** Starts a fake daemon on a free loopback port. */
export function fakePaseoDaemon(options: FakeDaemonOptions): FakeDaemon {
  const behavior = options.behavior ?? "answers";
  const launch = options.launch ?? "answers";
  // Its own copies: an act changes the agent it holds, never the test's.
  const agents = (options.agents ?? []).map((agent) => ({ ...agent }));
  const pageSize = options.pageSize ?? 200;
  const requests: Record<string, unknown>[] = [];
  const workspaces = [...(options.workspaces ?? [])];
  const workspaceList = options.workspaceList ?? "answers";
  const workspaceRequests: Record<string, unknown>[] = [];
  const creations: Record<string, unknown>[] = [];
  const connections = { opened: 0, open: 0 };
  const preparation = options.preparation ?? "answers";
  const command = options.command ?? { printed: [[]] };
  const projects = [...(options.projects ?? [])];
  const preparations: Record<string, unknown>[] = [];
  const terminals: FakeTerminal[] = [];
  const actions: Record<string, unknown>[] = [];
  const received: string[] = [];

  /** Whether the terminal's command still runs: neither killed nor exited by its captures. */
  const running = (terminal: FakeTerminal) =>
    !terminal.killed && (command.exitsBy === undefined || terminal.captures < command.exitsBy);

  const respond = (ws: ServerWebSocket<Socket>, type: string, payload: Record<string, unknown>) =>
    ws.send(session({ type, payload }));

  const rpcError = (ws: ServerWebSocket<Socket>, message: Record<string, unknown>) =>
    respond(ws, "rpc_error", {
      requestId: message.requestId,
      requestType: message.type,
      error: REFUSAL,
      code: "internal_error",
    });

  function openProject(ws: ServerWebSocket<Socket>, message: Record<string, unknown>) {
    const cwd = String(message.cwd);
    const refused = preparation === "open_refused";
    // 0.20.3 registers a Git directory it was never told of, then opens it.
    if (!refused && !projects.includes(cwd)) projects.push(cwd);
    respond(ws, "open_project_response", {
      requestId: message.requestId,
      workspace: refused ? null : checkoutWorkspace(cwd),
      error: refused ? REFUSAL : null,
    });
  }

  function createTerminal(ws: ServerWebSocket<Socket>, message: Record<string, unknown>) {
    if (preparation === "terminal_refused")
      return respond(ws, "create_terminal_response", {
        requestId: message.requestId,
        terminal: null,
        error: REFUSAL,
      });
    const size = (message.size as { rows: number; cols: number } | undefined) ?? DEFAULT_TERMINAL;
    const terminal: FakeTerminal = {
      id: `terminal-${terminals.length + 1}`,
      workspaceId: String(message.workspaceId),
      cwd: String(message.cwd),
      rows: size.rows,
      cols: size.cols,
      captures: 0,
      answered: preparation !== "terminal_hangs",
      killed: false,
    };
    terminals.push(terminal);
    if (!terminal.answered) return;
    const { id, workspaceId, cwd } = terminal;
    respond(ws, "create_terminal_response", {
      requestId: message.requestId,
      terminal: { id, workspaceId, cwd, name: "Terminal" },
      error: null,
    });
  }

  /** The screen's rows, or nothing once its command has exited and the daemon discarded it. */
  function screen(terminal: FakeTerminal | undefined): string[] {
    if (terminal === undefined || !running(terminal)) return [];
    const printed = command.printed[Math.min(terminal.captures, command.printed.length - 1)];
    const rows = (printed ?? []).flatMap((line) => wrapped(line, terminal.cols));
    return [...rows, ...Array<string>(Math.max(terminal.rows - rows.length, 0)).fill("")];
  }

  function capture(ws: ServerWebSocket<Socket>, message: Record<string, unknown>) {
    if (preparation === "capture_hangs") return;
    if (preparation === "capture_refused") return rpcError(ws, message);
    const terminal = terminals.find(({ id }) => id === message.terminalId);
    const lines = screen(terminal);
    if (terminal !== undefined) terminal.captures += 1;
    respond(ws, "capture_terminal_response", {
      requestId: message.requestId,
      terminalId: message.terminalId,
      lines,
      totalLines: lines.length,
    });
  }

  function listProjects(ws: ServerWebSocket<Socket>, message: Record<string, unknown>) {
    if (preparation === "projects_refused") return rpcError(ws, message);
    respond(ws, "project.list.response", {
      requestId: message.requestId,
      projects: projects.map(projectOf),
    });
  }

  function listTerminals(ws: ServerWebSocket<Socket>, message: Record<string, unknown>) {
    respond(ws, "list_terminals_response", {
      requestId: message.requestId,
      terminals: terminals
        .filter((terminal) => running(terminal) && terminal.workspaceId === message.workspaceId)
        .map(({ id, workspaceId, cwd }) => ({ id, workspaceId, cwd, name: "Terminal" })),
    });
  }

  /** Kills the terminal; one already gone is answered success all the same, as 0.20.3 does. */
  function killTerminal(ws: ServerWebSocket<Socket>, message: Record<string, unknown>) {
    if (preparation === "kill_hangs") return;
    const killed = terminals.find(({ id }) => id === message.terminalId);
    if (killed !== undefined) killed.killed = true;
    respond(ws, "kill_terminal_response", {
      requestId: message.requestId,
      terminalId: message.terminalId,
      success: true,
    });
  }

  const PREPARING: Readonly<
    Record<string, (ws: ServerWebSocket<Socket>, message: Record<string, unknown>) => void>
  > = {
    "project.list.request": listProjects,
    open_project_request: openProject,
    create_terminal_request: createTerminal,
    list_terminals_request: listTerminals,
    capture_terminal_request: capture,
    kill_terminal_request: killTerminal,
  };

  function hello(ws: ServerWebSocket<Socket>, message: Record<string, unknown>) {
    if (behavior === "silent") return;
    if (behavior === "incompatible") {
      ws.send(
        JSON.stringify({ type: "hello.rejected", reason: "incompatible_protocol", accepts: [] }),
      );
      ws.close(4003, "Incompatible protocol version");
      return;
    }
    const auth = message.auth as { kind?: string; password?: string } | undefined;
    const admitted = ws.data.bearer !== null || auth?.password === options.password;
    if (!admitted) {
      ws.send(
        JSON.stringify({
          type: "hello.rejected",
          reason: auth === undefined ? "password_required" : "incorrect_password",
          accepts: ["password"],
        }),
      );
      ws.close(4401, "Incorrect password");
      return;
    }
    ws.send(serverInfo(options.queuesNonAgentPrompts));
  }

  function createWorkspace(ws: ServerWebSocket<Socket>, message: Record<string, unknown>) {
    creations.push(message);
    if (launch === "workspace_hangs") return;
    const refused = launch === "workspace_refused";
    const workspace = refused ? null : worktreeWorkspace(message.source as Record<string, unknown>);
    if (workspace !== null) workspaces.unshift(workspace);
    ws.send(
      session({
        type: "workspace.create.response",
        payload: {
          requestId: message.requestId,
          workspace,
          setupTerminalId: null,
          error: refused ? REFUSAL : null,
        },
      }),
    );
  }

  /** The running agent a creation request makes, or none when the daemon refuses it. */
  function launched(message: Record<string, unknown>): Record<string, unknown> | null {
    if (launch === "agent_refused") return null;
    const config = message.config as Record<string, unknown>;
    return agentSnapshot({
      id: launch === "invalid_agent_id" ? "--all" : LAUNCHED_AGENT,
      provider: config.provider,
      model: config.model,
      cwd: config.cwd,
      workspaceId: message.workspaceId,
      currentModeId: config.modeId,
      status: "running",
      labels: message.labels,
    });
  }

  function createAgent(ws: ServerWebSocket<Socket>, message: Record<string, unknown>) {
    creations.push(message);
    if (launch === "agent_hangs") return;
    const agent = launched(message);
    if (agent !== null) agents.unshift(agent);
    ws.send(
      session({
        type: "agent.create.response",
        payload: {
          requestId: message.requestId,
          agent,
          error: agent === null ? REFUSAL : null,
        },
      }),
    );
  }

  /** The agent an act names, by its exact ID, unless the daemon refuses every act. */
  const actedOn = (message: Record<string, unknown>) =>
    options.acting === "refused" ? undefined : agents.find(({ id }) => id === message.agentId);

  /** A prompt: accepted for an agent it holds, queued behind its running turn when asked to. */
  function sendMessage(ws: ServerWebSocket<Socket>, message: Record<string, unknown>) {
    const agent = actedOn(message);
    const queued = agent?.status === "running" && message.activeTurnBehavior === "queue";
    respond(ws, "send_agent_message_response", {
      requestId: message.requestId,
      agentId: message.agentId,
      accepted: agent !== undefined,
      ...(queued
        ? { deliveryStatus: "queued", activeTurnBehavior: "queue", messageId: message.messageId }
        : {}),
      error: agent === undefined ? REFUSAL : null,
    });
  }

  /** A stop: the agent's turn cancelled, the agent idle and still held; any other an error. */
  function cancelAgent(ws: ServerWebSocket<Socket>, message: Record<string, unknown>) {
    const agent = actedOn(message);
    if (agent !== undefined) {
      agent.status = "idle";
      agent.pendingPermissions = [];
    }
    respond(ws, "cancel_agent_response", {
      requestId: message.requestId,
      agentId: message.agentId,
      agent: agent ?? null,
      error: agent === undefined ? REFUSAL : null,
    });
  }

  /**
   * An answer: the pending permission it names resolved and dropped; one the agent does not wait
   * on fails in the session's handler, answered as an `rpc_error` under the permission's ID.
   */
  function answerPermission(ws: ServerWebSocket<Socket>, message: Record<string, unknown>) {
    const agent = actedOn(message);
    const pending = (agent?.pendingPermissions ?? []) as Record<string, unknown>[];
    if (agent === undefined || !pending.some(({ id }) => id === message.requestId))
      return respond(ws, "rpc_error", {
        requestId: message.requestId,
        requestType: message.type,
        error: `Request failed: ${REFUSAL}`,
        code: "handler_error",
      });
    agent.pendingPermissions = pending.filter(({ id }) => id !== message.requestId);
    respond(ws, "agent_permission_resolved", {
      agentId: message.agentId,
      requestId: message.requestId,
      resolution: message.response,
    });
  }

  const ACTING: Readonly<
    Record<string, (ws: ServerWebSocket<Socket>, message: Record<string, unknown>) => void>
  > = {
    send_agent_message_request: sendMessage,
    cancel_agent_request: cancelAgent,
    agent_permission_response: answerPermission,
  };

  /**
   * An act, recorded, then answered, unless the daemon never answers one or closes the connection
   * once it has it, as a daemon stopped or a tailnet lost after the act reached it would.
   */
  function actOn(ws: ServerWebSocket<Socket>, message: Record<string, unknown>) {
    actions.push(message);
    if (options.acting === "drops") return ws.close(1001, "Going away");
    if (options.acting !== "hangs") ACTING[String(message.type)]?.(ws, message);
  }

  const ANSWERING: Readonly<
    Record<string, (ws: ServerWebSocket<Socket>, message: Record<string, unknown>) => void>
  > = {
    "workspace.create.request": createWorkspace,
    "agent.create.request": createAgent,
    fetch_agents_request: listAgents,
    fetch_workspaces_request: listWorkspaces,
  };

  function request(ws: ServerWebSocket<Socket>, message: Record<string, unknown>) {
    const type = String(message.type);
    received.push(type);
    if (Object.hasOwn(ACTING, type)) return actOn(ws, message);
    if (Object.hasOwn(PREPARING, type)) {
      preparations.push(message);
      return PREPARING[type]?.(ws, message);
    }
    if (Object.hasOwn(ANSWERING, type)) ANSWERING[type]?.(ws, message);
  }

  function listWorkspaces(ws: ServerWebSocket<Socket>, message: Record<string, unknown>) {
    workspaceRequests.push(message);
    switch (workspaceList) {
      case "hangs":
        return;
      case "malformed":
        return respond(ws, "fetch_workspaces_response", {
          requestId: message.requestId,
          entries: [{ id: 7 }],
        });
      case "rpc_error":
        return rpcError(ws, message);
      default:
        respond(ws, "fetch_workspaces_response", {
          requestId: message.requestId,
          ...paged(workspaces, message, pageSize),
        });
    }
  }

  function listAgents(ws: ServerWebSocket<Socket>, message: Record<string, unknown>) {
    requests.push(message);
    switch (behavior) {
      case "hangs":
        return;
      case "malformed":
        ws.send(
          session({
            type: "fetch_agents_response",
            payload: { requestId: message.requestId, entries: [{ agent: { id: 7 } }] },
          }),
        );
        return;
      case "rpc_error":
        ws.send(
          session({
            type: "rpc_error",
            payload: {
              requestId: message.requestId,
              requestType: "fetch_agents_request",
              error: "boom",
              code: "internal_error",
            },
          }),
        );
        return;
      default:
        ws.send(session(page(agents, message, pageSize)));
    }
  }

  const server: Server<Socket> = Bun.serve<Socket>({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req, srv) {
      if (new URL(req.url).pathname !== "/ws") return new Response("not found", { status: 404 });
      const offered = (req.headers.get("sec-websocket-protocol") ?? "")
        .split(",")
        .map((protocol) => protocol.trim())
        .find((protocol) => protocol.startsWith(BEARER));
      const bearer = offered === undefined ? null : offered.slice(BEARER.length);
      const upgraded = srv.upgrade(req, {
        data: { bearer },
        ...(offered === undefined ? {} : { headers: { "Sec-WebSocket-Protocol": offered } }),
      });
      return upgraded ? undefined : new Response("upgrade failed", { status: 400 });
    },
    websocket: {
      open(ws) {
        connections.opened += 1;
        connections.open += 1;
        if (ws.data.bearer !== null && ws.data.bearer !== options.password)
          ws.close(4401, "Incorrect password");
      },
      close() {
        connections.open -= 1;
      },
      message(ws, raw) {
        const message = JSON.parse(String(raw)) as Record<string, unknown>;
        if (message.type === "hello") hello(ws, message);
        else if (message.type === "ping")
          ws.send(JSON.stringify({ type: "pong", ...(message as object) }));
        else if (message.type === "session")
          request(ws, message.message as Record<string, unknown>);
      },
    },
  });
  const port = server.port ?? 0;
  return {
    url: `ws://127.0.0.1:${port}/ws`,
    port,
    requests,
    workspaceRequests,
    creations,
    preparations,
    actions,
    received,
    terminals,
    projects,
    connections,
    stop: async () => {
      await server.stop(true);
    },
  };
}
