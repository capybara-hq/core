import type { IncomingMessage } from "node:http";
import type { Socket } from "node:net";
import type { TLSSocket } from "node:tls";
import { type WebSocket, WebSocketServer } from "ws";
import { EXEC_PROTOCOL, ROUTE, status } from "./protocol.js";
import type { FakeKubernetesState } from "./state.js";
import type { FakeExecSession, FakeObject } from "./types.js";

export function createExecWebSocketServer(execProtocol: string | undefined): WebSocketServer {
  return new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    maxPayload: 64 * 1024 * 1024,
    handleProtocols: (offered) =>
      execProtocol ?? (offered.has(EXEC_PROTOCOL) ? EXEC_PROTOCOL : false),
  });
}

function refuseUpgrade(socket: Socket, code: number, text: string): void {
  socket.end(`HTTP/1.1 ${code} ${text}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
}

function runExec(
  state: FakeKubernetesState,
  ws: WebSocket,
  namespace: string,
  pod: string,
  query: URLSearchParams,
): void {
  const queue: Buffer[] = [];
  let stdinEnded = false;
  let wake: (() => void) | undefined;
  const stdinFrames: number[] = [];
  const resizes: Array<{ Width: number; Height: number }> = [];
  let ended = false;
  ws.on("message", (data: Buffer, isBinary: boolean) => {
    if (!isBinary || data.length === 0) return;
    const channel = data[0];
    if (channel === 0) {
      stdinFrames.push(data.length);
      queue.push(data.subarray(1));
    } else if (channel === 4) {
      try {
        resizes.push(JSON.parse(data.subarray(1).toString("utf8")));
      } catch {
        ws.close(1002);
      }
    } else if (channel === 255 && data[1] === 0) {
      stdinEnded = true;
    }
    wake?.();
  });
  ws.on("close", () => {
    stdinEnded = true;
    ended = true;
    wake?.();
  });
  const stdin: AsyncIterable<Buffer> = {
    async *[Symbol.asyncIterator]() {
      for (;;) {
        const next = queue.shift();
        if (next) {
          yield next;
          continue;
        }
        if (stdinEnded) return;
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
        wake = undefined;
      }
    },
  };
  const frame = (channel: number, data: string | Uint8Array) =>
    Buffer.concat([Buffer.from([channel]), Buffer.from(data)]);
  const finish = (st: FakeObject) => {
    if (ended) return;
    ended = true;
    ws.send(frame(3, JSON.stringify(st)), { binary: true }, () => ws.close(1000));
  };
  const session: FakeExecSession = {
    namespace,
    pod,
    container: query.get("container") ?? undefined,
    command: query.getAll("command"),
    stdin,
    stdinFrames,
    resizes,
    stdout: (data) => {
      if (!ended) ws.send(frame(1, data), { binary: true });
    },
    stderr: (data) => {
      if (!ended) ws.send(frame(2, data), { binary: true });
    },
    send: (data) => {
      if (!ended) ws.send(data, { binary: true });
    },
    exit: (code) =>
      finish(
        code === 0
          ? { metadata: {}, status: "Success" }
          : {
              metadata: {},
              status: "Failure",
              message: `command terminated with non-zero exit code: error executing command [${query.getAll("command").join(" ")}], exit code ${code}`,
              reason: "NonZeroExitCode",
              details: { causes: [{ reason: "ExitCode", message: String(code) }] },
            },
      ),
    fail: (st) => finish(st),
  };
  const handler = state.execHandler;
  if (!handler) {
    session.fail(status("InternalError", "no exec handler"));
    return;
  }
  void Promise.resolve()
    .then(() => handler(session))
    .then(
      () => session.exit(0),
      () => session.fail(status("InternalError", "exec handler failed")),
    );
}

export function handleExecUpgrade(
  state: FakeKubernetesState,
  wss: WebSocketServer,
  req: IncomingMessage,
  socket: Socket,
  head: Buffer,
): void {
  const url = new URL(req.url ?? "/", "https://fake");
  const entry = { method: "GET", path: url.pathname, query: url.searchParams };
  state.requests.push({ ...entry, serverName: (socket as TLSSocket).servername || undefined });
  if (!state.isAuthorized(req)) {
    refuseUpgrade(socket, 401, "Unauthorized");
    return;
  }
  const match = ROUTE.exec(url.pathname);
  if (match?.[3] !== "pods" || match[5] !== "exec" || match[4] === undefined) {
    refuseUpgrade(socket, 404, "Not Found");
    return;
  }
  const namespace = match[2] as string;
  const pod = match[4];
  if (!state.bucket("pods", namespace).has(pod)) {
    refuseUpgrade(socket, 404, "Not Found");
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    runExec(state, ws, namespace, pod, url.searchParams);
  });
}
