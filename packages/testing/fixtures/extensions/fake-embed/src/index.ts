import { defineExtension, EMBED_PROTOCOL, type RouteCaller } from "@capybara-hq/plugin-sdk";
import { z } from "zod";

/**
 * Test fake of an embed extension (`ui.embeds`): the kernel side of embedded apps (token issue and
 * verification, the `/plugin-ui` proxy, `ctx.bus` across replicas) without the official board.
 * - embeds `panel` (org page, `/ui/panel`) and `panel-conv` (conversation tab, `/ui/panel-conv`);
 *   both pages are static HTML loading the static script `/ui/panel.js`; all three are `public`
 *   GET routes (an iframe navigation carries no token). The script speaks the host's message bridge (`capybara-embed/1`): on `init` it fetches
 *   `claims` with the token it was given, shows `<contribution> <orgId>` in `#status` and posts a
 *   `toast` "fake-embed ready" to the host (a failed fetch shows `error <status>`), then reads the
 *   `/ui/events` stream with the token: `ready` sets `data-live="1"` on the body, each `event`
 *   shows its text in `#event`;
 * - every data route is an `embed` route: the kernel checks the embed token (`Authorization: Bearer`
 *   or `?token=`) and hands the handler the caller; identity comes only from `caller` (an org-scope
 *   caller, 401 otherwise);
 * - `GET /ui/claims` returns the caller;
 * - `POST /ui/events` `{ text }` publishes `{ conversationId, text }` on the bus topic
 *   `events.<orgId>` (202);
 * - `GET /ui/events` is an SSE stream: `ready` first, then an `event` for each message in the
 *   token's scope (its conversation, or org-wide messages for a page token); it ends when the
 *   client disconnects or the token expires (`caller.exp`).
 */

const EventBody = z.object({ text: z.string().min(1).max(200) });

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>Fake embed</title><script src="./panel.js"></script></head><body><p>fake-embed</p><p id="status">waiting</p><p id="event"></p></body></html>`;

const SCRIPT = `(function () {
  var PROTOCOL = "${EMBED_PROTOCOL}";
  var started = false;
  document.addEventListener("DOMContentLoaded", function () { document.body.dataset.ready = "1"; });
  function show(text) { document.getElementById("status").textContent = text; }
  // the current ticket, and who waits for the next one after a token-expired report
  var current;
  var waiting = [];
  // a request with the ticket; on a 401 it reports the ticket expired and retries once with the
  // next one the host sends (a ticket from before a kernel upgrade, plan task 3.2c)
  function call(path, retried) {
    return fetch(path, { headers: { authorization: "Bearer " + current }, credentials: "omit" })
      .then(function (res) {
        if (res.status !== 401 || retried) return res;
        return new Promise(function (resolve) {
          waiting.push(resolve);
          window.parent.postMessage({ protocol: PROTOCOL, type: "token-expired" }, "*");
        }).then(function () { return call(path, true); });
      });
  }
  window.addEventListener("message", function (e) {
    if (e.source !== window.parent) return;
    var m = e.data;
    if (!m || typeof m !== "object" || m.protocol !== PROTOCOL) return;
    if (m.type === "token" && typeof m.token === "string") {
      current = m.token;
      waiting.splice(0).forEach(function (resolve) { resolve(); });
      return;
    }
    if (m.type !== "init") return;
    if (started || typeof m.token !== "string") return;
    started = true;
    current = m.token;
    call("claims", false)
      .then(function (res) {
        if (!res.ok) throw new Error("error " + res.status);
        return res.json();
      })
      .then(function (c) {
        show(c.contribution + " " + c.orgId);
        window.parent.postMessage({ protocol: PROTOCOL, type: "toast", text: "fake-embed ready" }, "*");
        listen(current);
      })
      .catch(function (err) { show(String(err.message)); });
  });
  // The SSE stream of /ui/events, read with fetch (EventSource cannot send the token): "ready"
  // marks the body data-live="1", each "event" shows its text in #event.
  function listen(token) {
    fetch("events", { headers: { authorization: "Bearer " + token }, credentials: "omit" })
      .then(function (res) {
        if (!res.ok || !res.body) throw new Error("events " + res.status);
        var reader = res.body.getReader();
        var decoder = new TextDecoder();
        var buf = "";
        function pump() {
          return reader.read().then(function (r) {
            if (r.done) return;
            buf += decoder.decode(r.value, { stream: true });
            var at;
            while ((at = buf.indexOf("\\n\\n")) >= 0) {
              var block = buf.slice(0, at);
              buf = buf.slice(at + 2);
              var type = (/^event: (.*)$/m.exec(block) || [])[1];
              var data = (/^data: (.*)$/m.exec(block) || [])[1];
              if (type === "ready") document.body.dataset.live = "1";
              if (type === "event") document.getElementById("event").textContent = JSON.parse(data).text;
            }
            return pump();
          });
        }
        return pump();
      })
      .catch(function (err) { document.getElementById("event").textContent = String(err.message); });
  }
})();
`;

const topic = (orgId: string) => `events.${orgId}`;

const json = (status: number, body: unknown) => Response.json(body, { status });
const unauthorized = () =>
  json(401, { error: { code: "unauthorized", message: "A valid embed token is required" } });

export default defineExtension({
  name: "fake-embed",
  version: "0.1.0",
  sdk: "^0.1.0-rc.0",
  provides: [],
  ui: [
    {
      id: "panel",
      title: { zh: "面板", en: "Panel" },
      slot: "org.page",
      kind: "embed",
      path: "/ui/panel",
    },
    {
      id: "panel-conv",
      title: { zh: "面板", en: "Panel" },
      slot: "conversation.panel",
      kind: "embed",
      path: "/ui/panel-conv",
    },
  ],
  permissions: {
    bus: {
      purpose: {
        en: "Publish and receive fixture events across replicas for the embedded panel's event stream.",
        zh: "跨副本发布和订阅测试事件，以验证嵌入面板的事件流。",
      },
    },
    http: [
      {
        covers: [
          { method: "GET", path: "/ui/panel", access: "public" },
          { method: "GET", path: "/ui/panel-conv", access: "public" },
          { method: "GET", path: "/ui/panel.js", access: "public" },
          { method: "GET", path: "/ui/claims", access: "embed", surfaces: ["panel", "panel-conv"] },
          {
            method: "POST",
            path: "/ui/events",
            access: "embed",
            surfaces: ["panel", "panel-conv"],
          },
          {
            method: "GET",
            path: "/ui/events",
            access: "embed",
            response: "stream",
            surfaces: ["panel", "panel-conv"],
          },
        ],
        purpose: {
          en: "Serve test embed assets and exchange scoped events over token-checked routes.",
          zh: "提供测试嵌入资源，并通过验证令牌的路由交换限定范围的事件。",
        },
      },
    ],
    ui: {
      embeds: [
        {
          covers: ["panel", "panel-conv"],
          purpose: {
            en: "Render test embeds on an org page and in a conversation tab.",
            zh: "在组织页面和会话标签页渲染测试嵌入内容。",
          },
        },
      ],
    },
  },
  setup(ctx) {
    /** The org-scope embed caller (every contribution here is in an org slot), or null. */
    const auth = (caller: RouteCaller) =>
      caller.access === "embed" && caller.scope === "org" ? caller : null;
    const page = async () =>
      new Response(PAGE, { headers: { "content-type": "text/html; charset=utf-8" } });
    ctx.http.registerRouter({ "GET /ui/panel": page });
    ctx.http.registerRouter({ "GET /ui/panel-conv": page });
    ctx.http.registerRouter({
      "GET /ui/panel.js": async () =>
        new Response(SCRIPT, { headers: { "content-type": "text/javascript; charset=utf-8" } }),
    });

    ctx.http.registerRouter({
      "GET /ui/claims": async (_req, caller) => {
        const claims = auth(caller);
        return claims ? json(200, claims) : unauthorized();
      },
    });

    ctx.http.registerRouter({
      "POST /ui/events": async (req, caller) => {
        const claims = auth(caller);
        if (!claims) return unauthorized();
        const body = EventBody.safeParse(await req.json().catch(() => undefined));
        if (!body.success) {
          return json(400, { error: { code: "validation_failed", message: "text is required" } });
        }
        await ctx.bus.publish(topic(claims.orgId), {
          conversationId: claims.conversationId ?? null,
          text: body.data.text,
        });
        return json(202, { published: true });
      },
    });

    ctx.http.registerRouter({
      "GET /ui/events": async (req, caller) => {
        const claims = auth(caller);
        if (!claims) return unauthorized();
        // ends when the client disconnects or the token expires (`caller.exp`)
        const done = AbortSignal.any([
          req.signal,
          AbortSignal.timeout(Math.max(1, claims.exp * 1000 - Date.now())),
        ]);
        const enc = new TextEncoder();
        let closed = false;
        let unsubscribe: (() => Promise<void>) | undefined;
        const stream = new ReadableStream<Uint8Array>({
          async start(controller) {
            const send = (s: string) => {
              if (!closed) controller.enqueue(enc.encode(s));
            };
            const finish = () => {
              if (closed) return;
              closed = true;
              void unsubscribe?.().catch(() => {});
              try {
                controller.close();
              } catch {
                // already cancelled
              }
            };
            unsubscribe = await ctx.bus.subscribe(topic(claims.orgId), (m) => {
              const msg = m as { conversationId?: unknown; text?: unknown } | null;
              if ((msg?.conversationId ?? null) !== (claims.conversationId ?? null)) return;
              send(`event: event\ndata: ${JSON.stringify({ text: String(msg?.text ?? "") })}\n\n`);
            });
            if (done.aborted) {
              finish();
              return;
            }
            done.addEventListener("abort", finish, { once: true });
            send("event: ready\ndata: {}\n\n");
          },
          cancel() {
            closed = true;
            void unsubscribe?.().catch(() => {});
          },
        });
        return new Response(stream, {
          headers: {
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-cache",
          },
        });
      },
    });
  },
});
