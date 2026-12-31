import { once } from "node:events";
import WebSocket, { WebSocketServer } from "ws";
export async function pair<T>(
  f: { guard: { control: AbortController } },
  run: (client: WebSocket, server: WebSocket, wire: Buffer[]) => Promise<T>,
) {
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0, perMessageDeflate: false });
  await once(wss, "listening");
  const addr = wss.address();
  if (!addr || typeof addr === "string") throw Error("expected loopback");
  const connection = once(wss, "connection");
  const client = new WebSocket(`ws://127.0.0.1:${addr.port}`, { perMessageDeflate: false });
  const [[server]] = (await Promise.all([connection, once(client, "open")])) as [
    [WebSocket],
    unknown,
  ];
  const wire: Buffer[] = [];
  for (const ws of [server, client])
    ws.on("message", (data) => wire.push(Buffer.from(data as Buffer)));
  try {
    return await run(client, server, wire);
  } finally {
    f.guard.control.abort();
    client.terminate();
    server.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
  }
}
