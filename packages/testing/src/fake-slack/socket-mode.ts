import type { Server } from "node:http";
import { type WebSocket, WebSocketServer } from "ws";
import { slackEventCallback } from "./events.js";
import type {
  FakeSlackAck,
  FakeSlackPushTarget,
  FakeSlackServer,
  FakeSlackState,
} from "./types.js";

export interface FakeSlackSocketMode {
  recordConnectionOpened(appToken: string): number;
  connectionsOpened(appToken?: string): number;
  openSockets(appToken?: string): number;
  maxConcurrentSockets(appToken?: string): number;
  pendingEnvelopes(appToken?: string): number;
  socketPeerPorts(appToken?: string): number[];
  dropNextConnections(count: number): void;
  push: FakeSlackServer["push"];
  pushEvent: FakeSlackServer["pushEvent"];
  pushInteractive: FakeSlackServer["pushInteractive"];
  waitForAck: FakeSlackServer["waitForAck"];
  acked(envelopeId: string): boolean;
  disconnectAll(reason?: string): void;
  closeAll(): void;
}

export function createSocketMode(
  server: Server,
  state: FakeSlackState,
  redeliver: boolean,
): FakeSlackSocketMode {
  const sockets: WebSocket[] = [];
  const peerPorts = new WeakMap<WebSocket, number>();
  /** Which app each socket belongs to; the ticket from `apps.connections.open` names the app. */
  const socketApp = new WeakMap<WebSocket, string>();
  const ticketApp = new Map<number, string>();
  const openedBy = new Map<string, number>();
  const peakBy = new Map<string, number>();
  /** Pushed, not yet acked envelopes in push order; `ws` is set while delivered to an open socket. */
  const pending = new Map<
    string,
    { app: string; envelope: Record<string, unknown>; attempt: number; ws?: WebSocket | undefined }
  >();
  const ackWaiters = new Map<string, ((a: FakeSlackAck) => void)[]>();
  let dropLeft = 0;
  let opened = 0;
  let peak = 0;
  let envSeq = 0;

  function socketsOf(app: string): WebSocket[] {
    return sockets.filter((ws) => socketApp.get(ws) === app);
  }

  /** Delivers the app's queued envelopes (push order) to its most recently opened open socket. */
  function flush(app: string): void {
    const ws = socketsOf(app)
      .filter((s) => s.readyState === s.OPEN)
      .at(-1);
    if (!ws) return;
    for (const [envelope_id, p] of pending) {
      if (p.app !== app || p.ws !== undefined) continue;
      p.ws = ws;
      ws.send(
        JSON.stringify({
          ...p.envelope,
          envelope_id,
          accepts_response_payload: false,
          ...(p.attempt > 0 && { retry_attempt: p.attempt, retry_reason: "timeout" }),
        }),
      );
    }
  }

  function handleSocketClose(ws: WebSocket, app: string): void {
    const i = sockets.indexOf(ws);
    if (i >= 0) sockets.splice(i, 1);
    // Envelopes this socket never acked: retried on the app's next socket, or dropped.
    for (const [id, p] of pending) {
      if (p.ws !== ws) continue;
      if (!redeliver) {
        pending.delete(id);
        continue;
      }
      p.ws = undefined;
      p.attempt++;
    }
    flush(app);
  }

  function handleSocketMessage(data: unknown): void {
    let msg: { envelope_id?: unknown; payload?: unknown };
    try {
      msg = JSON.parse(String(data)) as typeof msg;
    } catch {
      return;
    }
    if (typeof msg.envelope_id !== "string") return;
    const a: FakeSlackAck = {
      envelopeId: msg.envelope_id,
      payload: msg.payload,
      at: Date.now(),
    };
    state.acks.push(a);
    pending.delete(a.envelopeId);
    for (const w of ackWaiters.get(a.envelopeId) ?? []) w(a);
    ackWaiters.delete(a.envelopeId);
  }

  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    const u = new URL(req.url ?? "/", "http://x");
    if (u.pathname !== "/link") {
      socket.destroy();
      return;
    }
    const app = ticketApp.get(Number(u.searchParams.get("ticket"))) ?? state.appToken;
    wss.handleUpgrade(req, socket, head, (ws) => {
      sockets.push(ws);
      socketApp.set(ws, app);
      if (req.socket.remotePort !== undefined) peerPorts.set(ws, req.socket.remotePort);
      peak = Math.max(peak, sockets.length);
      peakBy.set(app, Math.max(peakBy.get(app) ?? 0, socketsOf(app).length));
      ws.on("close", () => handleSocketClose(ws, app));
      ws.on("message", handleSocketMessage);
      ws.send(
        JSON.stringify({
          type: "hello",
          num_connections: sockets.length,
          debug_info: { host: "fake-slack" },
          connection_info: { app_id: "A0001" },
        }),
      );
      if (dropLeft > 0) {
        dropLeft--;
        ws.close(1011);
        return;
      }
      flush(app);
    });
  });

  const appTokenOf = (target?: FakeSlackPushTarget) => {
    const app = target?.appToken ?? state.appToken;
    if (!state.apps.has(app)) throw new Error(`fake slack: unknown app token ${app}`);
    return app;
  };

  const push: FakeSlackServer["push"] = (envelope, target) => {
    const app = appTokenOf(target);
    const envelope_id = envelope.envelope_id ?? `env-${++envSeq}`;
    const { envelope_id: _, ...rest } = envelope;
    pending.set(envelope_id, { app, envelope: rest, attempt: 0 });
    flush(app);
    return envelope_id;
  };

  return {
    recordConnectionOpened(appToken) {
      opened++;
      ticketApp.set(opened, appToken);
      openedBy.set(appToken, (openedBy.get(appToken) ?? 0) + 1);
      return opened;
    },
    connectionsOpened: (app) => (app === undefined ? opened : (openedBy.get(app) ?? 0)),
    openSockets: (app) => (app === undefined ? sockets : socketsOf(app)).length,
    maxConcurrentSockets: (app) => (app === undefined ? peak : (peakBy.get(app) ?? 0)),
    pendingEnvelopes: (app) =>
      [...pending.values()].filter((p) => app === undefined || p.app === app).length,
    socketPeerPorts: (app) =>
      (app === undefined ? sockets : socketsOf(app)).flatMap((ws) => {
        const port = peerPorts.get(ws);
        return port === undefined ? [] : [port];
      }),
    dropNextConnections(count) {
      dropLeft = count;
    },
    push,
    pushEvent(event, o = {}) {
      const app = appTokenOf(o);
      return push(
        {
          type: "events_api",
          payload: slackEventCallback(event, {
            teamId: o.teamId ?? state.apps.get(app)?.teamId ?? state.teamId,
            eventId: o.eventId ?? `Ev${++envSeq}`,
          }),
        },
        { appToken: app },
      );
    },
    pushInteractive(payload, target) {
      return push({ type: "interactive", payload }, { appToken: appTokenOf(target) });
    },
    waitForAck(envelopeId, timeoutMs = 5000) {
      const done = state.acks.find((a) => a.envelopeId === envelopeId);
      if (done) return Promise.resolve(done);
      return new Promise((resolve, reject) => {
        const t = setTimeout(
          () => reject(new Error(`fake slack: envelope ${envelopeId} not acked`)),
          timeoutMs,
        );
        const list = ackWaiters.get(envelopeId) ?? [];
        list.push((a) => {
          clearTimeout(t);
          resolve(a);
        });
        ackWaiters.set(envelopeId, list);
      });
    },
    acked: (id) => state.acks.some((a) => a.envelopeId === id),
    disconnectAll(reason = "refresh_requested") {
      for (const ws of [...sockets]) {
        ws.send(JSON.stringify({ type: "disconnect", reason }));
        ws.close(1000);
      }
    },
    closeAll() {
      for (const ws of [...sockets]) ws.terminate();
      wss.close();
    },
  };
}
