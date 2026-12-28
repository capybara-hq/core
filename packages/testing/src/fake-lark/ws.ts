import type { Server } from "node:http";
import { type RawData, WebSocketServer } from "ws";
import { decodeFrame, encodeFrame, type FrameData, hex, obj, str } from "./frame.js";
import type { FakeLarkAck, FakeLarkState } from "./types.js";

function recordAck(state: FakeLarkState, f: FrameData): void {
  const id = f.headers.find((h) => h.key === "message_id")?.value;
  if (id === undefined || !f.payload) return;
  let resp: { code?: unknown; data?: unknown };
  try {
    resp = JSON.parse(Buffer.from(f.payload).toString("utf8")) as typeof resp;
  } catch {
    return;
  }
  let data: unknown;
  if (typeof resp.data === "string") {
    try {
      data = JSON.parse(Buffer.from(resp.data, "base64").toString("utf8"));
    } catch {
      data = resp.data;
    }
  }
  const a: FakeLarkAck = {
    id,
    code: typeof resp.code === "number" ? resp.code : 0,
    ...(data !== undefined && { data }),
    at: Date.now(),
  };
  state.acks.push(a);
  for (const w of state.ackWaiters.get(id) ?? []) w(a);
  state.ackWaiters.delete(id);
}

export function attachWebSocketServer(state: FakeLarkState, server: Server): WebSocketServer {
  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    const u = new URL(req.url ?? "/", "http://x");
    if (u.pathname !== "/ws/link") {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      state.opened++;
      state.sockets.push(ws);
      if (req.socket.remotePort !== undefined) state.peerPorts.set(ws, req.socket.remotePort);
      state.peak = Math.max(state.peak, state.sockets.length);
      ws.on("close", () => {
        const i = state.sockets.indexOf(ws);
        if (i >= 0) state.sockets.splice(i, 1);
        state.held.delete(ws);
      });
      ws.on("message", (data: RawData) => {
        let f: FrameData;
        try {
          f = decodeFrame(Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer));
        } catch {
          return;
        }
        const type = f.headers.find((h) => h.key === "type")?.value;
        if (f.method === 0 && type === "ping") {
          if (!state.listening.has(ws)) {
            state.listening.add(ws);
            for (const b of state.held.get(ws) ?? []) ws.send(b);
            state.held.delete(ws);
          }
          ws.send(
            encodeFrame({
              SeqID: 0,
              LogID: 0,
              service: f.service,
              method: 0,
              headers: [{ key: "type", value: "pong" }],
              payload: Buffer.from(
                JSON.stringify({
                  PingInterval: 120,
                  ReconnectCount: -1,
                  ReconnectInterval: 1,
                  ReconnectNonce: 1,
                }),
              ),
            }),
          );
          return;
        }
        if (f.method === 1) recordAck(state, f);
      });
      if (state.dropLeft > 0) {
        state.dropLeft--;
        setImmediate(() => ws.close(1011));
      }
    });
  });
  return wss;
}

export function pushLarkEvent(state: FakeLarkState, payload: Record<string, unknown>): string {
  const ws = state.sockets.at(-1);
  if (!ws) throw new Error("fake lark: no open long connection");
  const header = { ...obj(payload.header) };
  header.tenant_key ??= state.tenantKey;
  header.app_id ??= state.appId;
  const event = { ...obj(payload.event) };
  const sender = obj(event.sender);
  if (sender) event.sender = { ...sender, tenant_key: sender.tenant_key ?? state.tenantKey };
  const message = obj(event.message);
  const mid = str(message?.message_id);
  const cid = str(message?.chat_id);
  if (mid && cid) {
    const rid = str(message?.root_id);
    state.known.set(mid, { chatId: cid, ...(rid !== undefined && { rootId: rid }) });
  }
  const full = { ...payload, header, event };
  const id = `frame_${++state.seq}_${hex(3)}`;
  const frame = encodeFrame({
    SeqID: state.seq,
    LogID: state.seq,
    service: 1,
    method: 1,
    headers: [
      { key: "type", value: "event" },
      { key: "message_id", value: id },
      { key: "sum", value: "1" },
      { key: "seq", value: "0" },
      { key: "trace_id", value: `trace_${state.seq}` },
    ],
    payload: Buffer.from(JSON.stringify(full)),
  });
  if (state.listening.has(ws)) ws.send(frame);
  else state.held.set(ws, [...(state.held.get(ws) ?? []), frame]);
  return id;
}

export function waitForLarkAck(
  state: FakeLarkState,
  id: string,
  timeoutMs = 5000,
): Promise<FakeLarkAck> {
  const done = state.acks.find((a) => a.id === id);
  if (done) return Promise.resolve(done);
  return new Promise((resolve, reject) => {
    const t = setTimeout(
      () => reject(new Error(`fake lark: frame ${id} not acknowledged`)),
      timeoutMs,
    );
    const list = state.ackWaiters.get(id) ?? [];
    list.push((a) => {
      clearTimeout(t);
      resolve(a);
    });
    state.ackWaiters.set(id, list);
  });
}
