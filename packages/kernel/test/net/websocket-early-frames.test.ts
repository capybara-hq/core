// Frames a server sends right behind its handshake answer reach the extension even when the
// kernel wraps the socket a few turns after the handshake (plugins#546: a Slack gateway that took
// over a connection got its queued envelopes in the handshake's own read and never saw them).
import { createHash } from "node:crypto";
import { connect, createServer, type Server, type Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import type { ConnectionGuard } from "../../src/net/upgrade.js";
import { KernelWebSocket, websocketHandshake } from "../../src/net/websocket.js";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

/** An unmasked server text frame (payload under 126 bytes). */
const textFrame = (s: string) => {
  const payload = Buffer.from(s);
  return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
};

/** A guard that admits everything: this test is about delivery, not the ceilings. */
const openGuard = () =>
  ({
    policy: { maxMessageBytes: 1 << 20 },
    start() {},
    stop() {},
    pong() {},
    serverPing() {},
    received: () => 0,
    sending: () => 0,
  }) as unknown as ConnectionGuard;

let server: Server | undefined;
/** The server's side of the one connection. */
let peer: Socket | undefined;
const sockets: Socket[] = [];

afterEach(async () => {
  for (const s of sockets.splice(0)) s.destroy();
  await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
  server = undefined;
});

/** A server whose 101 answer and first frames leave in one write, so they arrive together. */
async function startServer(frames: string[]): Promise<number> {
  const s = createServer((socket) => {
    sockets.push(socket);
    peer = socket;
    let head = "";
    let answered = false;
    socket.on("data", (chunk) => {
      if (answered) return;
      head += chunk.toString("latin1");
      if (!head.includes("\r\n\r\n")) return;
      answered = true;
      const key = /sec-websocket-key: *(\S+)/i.exec(head)?.[1] ?? "";
      const accept = createHash("sha1").update(`${key}${GUID}`).digest("base64");
      socket.write(
        Buffer.concat([
          Buffer.from(
            "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
              `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
          ),
          ...frames.map(textFrame),
        ]),
      );
    });
  });
  server = s;
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return (s.address() as { port: number }).port;
}

describe("KernelWebSocket: frames that arrive with the handshake", () => {
  it("keeps them for the extension when the socket is wrapped turns after the handshake", async () => {
    const frames = ["hello", "env-1", "env-2", "env-3"];
    const port = await startServer(frames);
    const socket = await new Promise<Socket>((resolve, reject) => {
      const s = connect(port, "127.0.0.1", () => resolve(s));
      s.once("error", reject);
    });
    sockets.push(socket);
    const outcome = await websocketHandshake(
      socket,
      new URL(`ws://127.0.0.1:${port}/link`),
      { protocols: [], headers: new Headers(), maxPayload: 1 << 20 },
      AbortSignal.timeout(10_000),
    );
    if (outcome.kind !== "done") throw new Error("expected a completed handshake");
    // the kernel's own work between the handshake and the wrap (connection records, policy):
    // a few event loop turns, in which `ws` would emit the frames that came with the answer
    for (let i = 0; i < 3; i++) await new Promise<void>((r) => setImmediate(r));
    const ws = new KernelWebSocket(
      outcome.value,
      "ws://x",
      () => openGuard(),
      () => {},
    );
    // one frame sent after the wrap ends the read, so a lost early frame fails the assertion
    peer?.write(textFrame("tail"));
    const got: string[] = [];
    for await (const frame of ws) {
      got.push(String(frame));
      if (frame === "tail") break;
    }
    expect(got).toEqual([...frames, "tail"]);
    ws.close();
  });
});
