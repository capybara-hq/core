import { once } from "node:events";
import { createServer } from "node:http";
import { safeFetch } from "../../src/net/safe-fetch.js";

// Exercise the actual outbound encoder. Only the receiver and destination are local.
export async function receiveMultipart(init?: RequestInit): Promise<FormData> {
  let received: Response | undefined;
  const server = createServer(async (req, res) => {
    const parts: Buffer[] = [];
    for await (const part of req) parts.push(part);
    received = new Response(Buffer.concat(parts), {
      headers: { "content-type": req.headers["content-type"] ?? "" },
    });
    res.end('{"ok":true}');
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("No receiver");
    const reply = await safeFetch(
      `http://127.0.0.1:${addr.port}/`,
      { ...init, signal: init?.signal ?? new AbortController().signal },
      { allowInsecureLoopback: true, allowPrivateHosts: [], trustedOrigins: [] },
    );
    await reply.text();
    if (!received) throw new Error("Missing upload");
    return received.formData();
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
