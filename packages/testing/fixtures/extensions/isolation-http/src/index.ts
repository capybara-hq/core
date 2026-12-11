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
 * - `GET /away`: a redirect outside the extension, which the kernel refuses.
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
    });
  },
});
