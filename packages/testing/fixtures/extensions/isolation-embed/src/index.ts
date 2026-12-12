import { defineExtension } from "@capybara-hq/plugin-sdk";

const purpose = {
  en: "Serve a fixture embed so the isolated harness can open it and call its routes.",
  zh: "提供测试嵌入内容，使隔离测试工具可以打开它并调用其路由。",
};

/**
 * Fixture of `@capybara-hq/testing/isolation`: a UI embed (P3.2), isolated only under the test
 * seam's `embedsFixture` (the embed) and `httpRoutesFixture` (its routes) until 3.3a marks them.
 * - embed `board` on an org page, at `/ui/board`;
 * - `GET /ui/board`: the page an iframe loads (a `public` GET), naming the answering process;
 * - `GET /ui/claims`: an `embed` route of surface `board`; the kernel resolves the ticket before
 *   the child is called, and the handler answers the caller it got and its process id.
 */
export default defineExtension({
  name: "isolation-embed",
  version: "0.1.0",
  sdk: "^0.1.0-rc.0",
  provides: [],
  ui: [
    {
      id: "board",
      title: { zh: "看板", en: "Board" },
      slot: "org.page",
      kind: "embed",
      path: "/ui/board",
    },
  ],
  permissions: {
    http: [
      {
        covers: [
          { method: "GET", path: "/ui/board", access: "public" },
          { method: "GET", path: "/ui/claims", access: "embed", surfaces: ["board"] },
        ],
        purpose,
      },
    ],
    ui: { embeds: [{ covers: ["board"], purpose }] },
  },
  setup(ctx) {
    ctx.http.registerRouter({
      "GET /ui/board": async () =>
        new Response(`<!doctype html><p id="pid">board from process ${process.pid}</p>`, {
          headers: { "content-type": "text/html; charset=utf-8" },
        }),
      "GET /ui/claims": async (_req, caller) => {
        if (caller.access !== "embed")
          return Response.json({ error: "embed only" }, { status: 401 });
        const { config: _config, ...claims } = caller as typeof caller & { config?: unknown };
        return Response.json({ caller: claims, pid: process.pid });
      },
    });
  },
});
