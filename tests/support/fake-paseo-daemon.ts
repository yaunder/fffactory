/**
 * A loopback stand-in for a worker's Paseo daemon, as far as the foreman reads it over the
 * tailnet (`docs/specs/execution-backend.md` §Reading a remote target): its WebSocket at `/ws`,
 * the password check (a bearer subprotocol checked at the upgrade, closing 4401 `Incorrect
 * password` as 0.20.3 does, or the hello's password, refused with `hello.rejected`), the
 * `server_info` status that admits a client, and `fetch_agents_request`, answered with the
 * agents it holds, `pageSize` at a time, as 0.20.3's agent directory pages them. Never a real
 * daemon: it binds 127.0.0.1 on a free port, and a test points the adapter at it.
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

export interface FakeDaemonOptions {
  readonly password: string;
  readonly agents?: readonly Record<string, unknown>[];
  readonly behavior?: DaemonBehavior;
  readonly pageSize?: number;
}

export interface FakeDaemon {
  /** `ws://127.0.0.1:PORT/ws`. */
  readonly url: string;
  readonly port: number;
  /** Every agent-list request received, as sent. */
  readonly requests: Record<string, unknown>[];
  /** How many connections were opened, and how many are still open. */
  readonly connections: { opened: number; open: number };
  stop(): Promise<void>;
}

const BEARER = "paseo.bearer.";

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

function serverInfo(): string {
  return session({
    type: "status",
    payload: {
      status: "server_info",
      protocolVersion: 1,
      serverId: "srv_fake",
      hostname: "fake",
      version: "0.20.3",
      features: { backgroundWorkspaces: true, backgroundAgents: true },
    },
  });
}

function page(
  agents: readonly Record<string, unknown>[],
  request: Record<string, unknown>,
  pageSize: number,
): Record<string, unknown> {
  const cursor = (request.page as { cursor?: string } | undefined)?.cursor;
  const start = cursor === undefined ? 0 : Number(cursor);
  const entries = agents
    .slice(start, start + pageSize)
    .map((agent) => ({ agent, project: PROJECT }));
  const next = start + pageSize < agents.length ? String(start + pageSize) : null;
  return {
    type: "fetch_agents_response",
    payload: {
      requestId: request.requestId,
      entries,
      pageInfo: { nextCursor: next, prevCursor: cursor ?? null, hasMore: next !== null },
    },
  };
}

/** Starts a fake daemon on a free loopback port. */
export function fakePaseoDaemon(options: FakeDaemonOptions): FakeDaemon {
  const behavior = options.behavior ?? "answers";
  const agents = options.agents ?? [];
  const pageSize = options.pageSize ?? 200;
  const requests: Record<string, unknown>[] = [];
  const connections = { opened: 0, open: 0 };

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
    ws.send(serverInfo());
  }

  function request(ws: ServerWebSocket<Socket>, message: Record<string, unknown>) {
    if (message.type !== "fetch_agents_request") return;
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
    connections,
    stop: async () => {
      await server.stop(true);
    },
  };
}
