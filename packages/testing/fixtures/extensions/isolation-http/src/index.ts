import { defineExtension } from "@capybara-hq/plugin-sdk";

const purpose = {
  en: "Answer fixture requests so the isolated harness can call declared routes.",
  zh: "响应测试请求，使隔离测试工具可以调用声明的路由。",
};

/**
 * Fixture of `@capybara-hq/testing/isolation`: declared HTTP routes (plan task 3.2a), served
 * isolated only under the test seam's `httpRoutesFixture` until HTTP is marked isolatable.
 * - `GET /pid`: the answering process id (to tell the sandboxed child from the kernel), with a
 *   `set-cookie` the kernel must strip;
 * - `POST /echo/:id`: a schema-checked JSON route echoing the validated input, the path and the
 *   `host` it saw (the child's canonical origin, never the request's);
 * - `GET /away`: a redirect outside the extension, which the kernel refuses;
 * - `POST /size` (plan task 3.2b): a raw body up to 1 MiB the child pulls in chunks, answered with
 *   its length and a checksum;
 * - `GET /large`: a 4 MiB unary response the child writes in chunks;
 * - `GET /events`: a streamed response (three server-sent events);
 * - `GET /live`: a WebSocket echoing each message.
 */
export default defineExtension({
  name: "isolation-http",
  version: "0.1.0",
  sdk: "^0.1.0-rc.0",
  provides: [],
  permissions: {
    http: [
      { method: "GET", path: "/pid", access: "public", purpose },
      {
        method: "POST",
        path: "/echo/:id",
        access: "public",
        schema: {
          params: {
            type: "object",
            properties: { id: { type: "string", maxLength: 8 } },
            required: ["id"],
          },
          body: {
            type: "object",
            properties: { text: { type: "string" } },
            required: ["text"],
            additionalProperties: false,
          },
        },
        purpose,
      },
      { method: "GET", path: "/away", access: "public", purpose },
      {
        method: "POST",
        path: "/size",
        access: "public",
        body: "raw",
        limits: { requestBytes: 1024 * 1024 },
        purpose,
      },
      { method: "GET", path: "/large", access: "public", purpose },
      { method: "GET", path: "/events", access: "public", response: "stream", purpose },
      { method: "GET", path: "/live", access: "public", response: "websocket", purpose },
    ],
  },
  setup(ctx) {
    ctx.http.registerRouter({
      "GET /pid": async () =>
        Response.json({ pid: process.pid }, { headers: { "set-cookie": "fixture=1" } }),
      "POST /echo/:id": async (req, _caller, input) =>
        Response.json({
          params: input.params,
          body: input.body,
          path: new URL(req.url).pathname,
          origin: new URL(req.url).origin,
        }),
      "GET /away": async () =>
        new Response(null, { status: 302, headers: { location: "https://evil.example/" } }),
      "POST /size": async (_req, _caller, input) => {
        const bytes = input.body as Uint8Array;
        let sum = 0;
        for (const b of bytes) sum = (sum + b) % 65_521;
        return Response.json({ length: bytes.byteLength, sum });
      },
      "GET /large": async () =>
        new Response(new Uint8Array(4 * 1024 * 1024).fill(7), {
          headers: { "content-type": "application/octet-stream" },
        }),
      "GET /events": async () => {
        let i = 0;
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (i === 3) controller.close();
            else controller.enqueue(new TextEncoder().encode(`data: ${i++}\n\n`));
          },
        });
        return new Response(body, { headers: { "content-type": "text/event-stream" } });
      },
      "GET /live": {
        websocket: (socket) => {
          socket.onMessage((m) => socket.send(typeof m === "string" ? `echo ${m}` : m));
        },
      },
    });
  },
});
