import { request } from "node:http";
import { connect as tcp } from "node:net";
import type { RouteCaller } from "@capybara-hq/plugin-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import type { Route } from "../../src/ctx/create-ctx.js";
import { ApiError } from "../../src/errors.js";
import { createPluginRouter } from "../../src/extensions/routes/table.js";
import type { KernelHttpApp } from "../../src/http/app.js";
import {
  type PluginRouteTable,
  type RouteAccessResolver,
  type RouteChange,
  type StreamLimits,
  stripKernelAuthorization,
} from "../../src/http/plugin-dispatch.js";
import { createLogger, type KernelLogger } from "../../src/log.js";
import { testHttpApp } from "../helpers/http-app.js";

const apps: KernelHttpApp[] = [];

async function app(
  log: KernelLogger = createLogger("info", { write: () => {} }),
  routeAccess?: RouteAccessResolver,
): Promise<KernelHttpApp> {
  const a = await testHttpApp({
    log,
    servePlugins: true,
    ...(routeAccess !== undefined && { routeAccess }),
  });
  apps.push(a);
  return a;
}

const route = (
  method: Route["method"],
  path: string,
  handler: Route["handler"],
  access: Route["access"] = "public",
): Route => ({
  plugin: "p",
  method,
  path,
  access,
  // the reviewed entry: its path relative to the mount; streamed like the handlers here
  declaration: {
    method,
    path: path.replace(/^\/plugins\/[^/]+(\/orgs\/:orgId)?/, ""),
    access,
    response: "stream",
  },
  handler,
  verifyEmbed: async () => null,
});

/** Echoes the caller and the credentials the handler received. */
const echo: Route["handler"] = async (req, caller) =>
  Response.json({
    caller,
    auth: req.headers.get("authorization"),
    cookie: req.headers.get("cookie"),
  });

afterEach(async () => {
  await Promise.all(apps.splice(0).map((a) => a.close()));
});

describe("插件路由的 req.signal", () => {
  it("响应正常写完后不中止；写完之前客户端断开才中止", async () => {
    const a = await app();
    const seen: { done?: AbortSignal; stream?: AbortSignal } = {};
    let streamAborted: () => void = () => {};
    const aborted = new Promise<void>((r) => {
      streamAborted = r;
    });
    a.mountPlugins([
      route("GET", "/plugins/p/done", async (req) => {
        seen.done = req.signal;
        return Response.json({ ok: true });
      }),
      route("GET", "/plugins/p/stream", async (req) => {
        seen.stream = req.signal;
        req.signal.addEventListener("abort", () => streamAborted(), { once: true });
        const body = new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(new TextEncoder().encode("data: hi\n\n"));
          },
        });
        return new Response(body, { headers: { "content-type": "text/event-stream" } });
      }),
    ]);
    const port = await a.listen(0);
    const done = await fetch(`http://127.0.0.1:${port}/plugins/p/done`);
    expect(await done.json()).toEqual({ ok: true });
    await new Promise((r) => setTimeout(r, 50));
    expect(seen.done?.aborted).toBe(false);

    const ac = new AbortController();
    const res = await fetch(`http://127.0.0.1:${port}/plugins/p/stream`, { signal: ac.signal });
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    await reader.read();
    expect(seen.stream?.aborted).toBe(false);
    ac.abort();
    await aborted;
    expect(seen.stream?.aborted).toBe(true);
  });
});

describe("插件路由分发", () => {
  it("passes method, query, headers and raw body", async () => {
    const a = await app();
    a.mountPlugins([
      route("POST", "/plugins/p/echo", async (req) =>
        Response.json({
          method: req.method,
          url: req.url,
          ct: req.headers.get("content-type"),
          body: await req.text(),
        }),
      ),
    ]);
    const r = await a.inject({
      method: "POST",
      url: "/plugins/p/echo?x=1",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: "a=1&b=2",
    });
    expect(r.statusCode).toBe(200);
    const body = r.json();
    expect(body.method).toBe("POST");
    expect(body.url).toContain("/plugins/p/echo?x=1");
    expect(body.ct).toBe("application/x-www-form-urlencoded");
    expect(body.body).toBe("a=1&b=2");
  });

  it("forwards only the default and declared request headers: never a cookie or authorization (3.2a)", async () => {
    const a = await app();
    const headersRoute = route("POST", "/plugins/p/hook", async (req) =>
      Response.json(Object.fromEntries(req.headers)),
    );
    headersRoute.declaration = { ...headersRoute.declaration, headers: ["x-signature"] };
    a.mountPlugins([headersRoute]);
    const r = await a.inject({
      method: "POST",
      url: "/plugins/p/hook",
      headers: {
        cookie: "cap_at=secret-at; theme=dark",
        authorization: "Signature abc",
        "x-signature": "sig",
        "x-forwarded-for": "10.0.0.1",
        "x-other": "1",
        accept: "application/json",
        "content-type": "application/json",
      },
      payload: "{}",
    });
    expect(r.statusCode, r.body).toBe(200);
    const seen = r.json() as Record<string, string>;
    expect(seen).toMatchObject({
      accept: "application/json",
      "content-type": "application/json",
      "x-signature": "sig",
    });
    for (const name of ["cookie", "authorization", "x-forwarded-for", "x-other", "host"]) {
      expect(seen, name).not.toHaveProperty(name);
    }
  });

  it("body over 1 MiB is rejected with 413 before the handler", async () => {
    const a = await app();
    let called = false;
    a.mountPlugins([
      route("POST", "/plugins/p/big", async () => {
        called = true;
        return new Response(null, { status: 204 });
      }),
    ]);
    const r = await a.inject({
      method: "POST",
      url: "/plugins/p/big",
      headers: { "content-type": "application/octet-stream" },
      payload: Buffer.alloc(2 * 1024 * 1024),
    });
    expect(r.statusCode).toBe(413);
    expect(called).toBe(false);
    // 插件作用域的 Fastify 错误同样映射为内核错误信封
    expect((r.json() as { error: { code: string } }).error.code).toBe("payload_too_large");
  });

  it("HEAD falls back to the GET route without a body", async () => {
    const a = await app();
    a.mountPlugins([route("GET", "/plugins/p/page", async () => new Response("page body"))]);
    const r = await a.inject({ method: "HEAD", url: "/plugins/p/page" });
    expect(r.statusCode).toBe(200);
    expect(r.body).toBe("");
  });

  it("a malformed Host changes nothing: the handler's URL has the fixed origin (L4)", async () => {
    const lines: Record<string, unknown>[] = [];
    const a = await app(createLogger("debug", { write: (l) => lines.push(JSON.parse(l)) }));
    a.mountPlugins([route("GET", "/plugins/p/x", async (req) => Response.json({ url: req.url }))]);
    const r = await a.inject({ method: "GET", url: "/plugins/p/x?q=1", headers: { host: "a b" } });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ url: "https://extension.invalid/plugins/p/x?q=1" });
    expect(lines.filter((l) => l.level === "error")).toEqual([]);
  });

  it("plugin handler failure log redacts tokens in the path", async () => {
    const lines: Record<string, unknown>[] = [];
    const a = await app(createLogger("info", { write: (l) => lines.push(JSON.parse(l)) }));
    a.mountPlugins([
      route("GET", "/plugins/p/hook/:token", async () => {
        throw new Error("boom");
      }),
    ]);
    const r = await a.inject({ method: "GET", url: "/plugins/p/hook/cap_SECRETtoken?q=cap_x" });
    expect(r.statusCode).toBe(500);
    const failed = lines.filter((l) => l.msg === "plugin handler failed");
    expect(failed).toHaveLength(1);
    expect(failed[0]?.path).toBe("/plugins/p/hook/:redacted");
    expect(JSON.stringify(lines)).not.toContain("SECRETtoken");
  });

  it("binary body arrives intact", async () => {
    const a = await app();
    a.mountPlugins([
      route("PUT", "/plugins/p/bin", async (req) =>
        Response.json([...new Uint8Array(await req.arrayBuffer())]),
      ),
    ]);
    const r = await a.inject({
      method: "PUT",
      url: "/plugins/p/bin",
      headers: { "content-type": "application/octet-stream" },
      payload: Buffer.from([0, 255, 1]),
    });
    expect(r.json()).toEqual([0, 255, 1]);
  });

  it("json body is not pre-parsed", async () => {
    const a = await app();
    a.mountPlugins([
      route("POST", "/plugins/p/json", async (req) => new Response(await req.text())),
    ]);
    const r = await a.inject({
      method: "POST",
      url: "/plugins/p/json",
      headers: { "content-type": "application/json" },
      payload: '{"a":1}',
    });
    expect(r.body).toBe('{"a":1}');
  });

  it("passes the status and allowlisted headers; cookies, CORS and origin-wide headers never leave (3.2a)", async () => {
    const a = await app();
    a.mountPlugins([
      route(
        "GET",
        "/plugins/p/h",
        async () =>
          new Response("x", {
            status: 201,
            headers: [
              ["x-a", "1"],
              ["set-cookie", "a=1"],
              ["set-cookie", "b=2"],
              ["access-control-allow-origin", "*"],
              ["access-control-allow-credentials", "true"],
              ["strict-transport-security", "max-age=1"],
              ["clear-site-data", '"*"'],
              ["x-frame-options", "ALLOWALL"],
              ["connection", "close"],
              ["cache-control", "no-store"],
              ["etag", '"v1"'],
              ["content-security-policy", "sandbox"],
            ],
          }),
      ),
      route("GET", "/plugins/p/ui/page", async () => new Response("page")),
    ]);
    const r = await a.inject({ method: "GET", url: "/plugins/p/h" });
    expect(r.statusCode).toBe(201);
    expect(r.body).toBe("x");
    for (const name of [
      "x-a",
      "set-cookie",
      "access-control-allow-origin",
      "access-control-allow-credentials",
      "strict-transport-security",
      "clear-site-data",
    ]) {
      expect(r.headers, name).not.toHaveProperty(name);
    }
    expect(r.headers["cache-control"]).toBe("no-store");
    expect(r.headers.etag).toBe('"v1"');
    // the handler's CSP stays beside the kernel's; the kernel frames and sniffs
    expect(r.headers["content-security-policy"]).toEqual(["sandbox", "frame-ancestors 'none'"]);
    expect(r.headers["x-frame-options"]).toBe("DENY");
    expect(r.headers["x-content-type-options"]).toBe("nosniff");
    // an embed page may be framed by the app
    const ui = await a.inject({ method: "GET", url: "/plugins/p/ui/page" });
    expect(ui.headers["content-security-policy"]).toBe("frame-ancestors 'self'");
    expect(ui.headers).not.toHaveProperty("x-frame-options");
  });

  it("sandboxes HTML and gives the handler a fixed origin, never the client's Host (L2, L4)", async () => {
    const a = await app();
    a.mountPlugins([
      route(
        "GET",
        "/plugins/p/page",
        async (req) =>
          new Response(`<p>${new URL(req.url).origin}</p>`, {
            headers: { "content-type": "text/html" },
          }),
      ),
    ]);
    const r = await a.inject({
      method: "GET",
      url: "/plugins/p/page",
      headers: { host: "attacker.example" },
    });
    expect(r.body).toBe("<p>https://extension.invalid</p>");
    expect(r.headers["content-security-policy"]).toBe(
      "frame-ancestors 'none'; sandbox allow-forms",
    );
  });

  it("allows a redirect only within the extension (3.2a)", async () => {
    const a = await app();
    const to = (location: string) => async () =>
      new Response(null, { status: 302, headers: { location } });
    a.mountPlugins([
      route("GET", "/plugins/p/rel", to("next")),
      route("GET", "/plugins/p/own", to("/plugins/p/next")),
      route("GET", "/plugins/p/api", to("/api/v1/me")),
      route("GET", "/plugins/p/other", to("/plugins/q/next")),
      route("GET", "/plugins/p/escape", to("/plugins/p/../q/next")),
      route("GET", "/plugins/p/abs", to("https://evil.example/")),
      route("GET", "/plugins/p/proto", to("//evil.example/")),
      route("GET", "/plugins/p/a/b/climb", to("../../../api/v1/x")),
      route("GET", "/plugins/p/a/b/sibling", to("../../../q/x")),
      route("GET", "/plugins/p/a/b/up", to("../c")),
    ]);
    for (const [url, location] of [
      ["/plugins/p/rel", "next"],
      ["/plugins/p/own", "/plugins/p/next"],
      ["/plugins/p/a/b/up", "../c"],
    ] as const) {
      const r = await a.inject({ method: "GET", url });
      expect(r.statusCode, url).toBe(302);
      expect(r.headers.location).toBe(location);
    }
    for (const url of [
      "/plugins/p/api",
      "/plugins/p/other",
      "/plugins/p/escape",
      "/plugins/p/abs",
      "/plugins/p/proto",
      "/plugins/p/a/b/climb",
      "/plugins/p/a/b/sibling",
    ]) {
      const r = await a.inject({ method: "GET", url });
      expect(r.statusCode, url).toBe(502);
      expect(r.json().error.code).toBe("extension.bad_response");
    }
  });

  it("streams response body", async () => {
    const a = await app();
    a.mountPlugins([
      route("GET", "/plugins/p/stream", async () => {
        const enc = new TextEncoder();
        const stream = new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(enc.encode("he"));
            c.enqueue(enc.encode("llo"));
            c.close();
          },
        });
        return new Response(stream);
      }),
    ]);
    const r = await a.inject({ method: "GET", url: "/plugins/p/stream" });
    expect(r.statusCode).toBe(200);
    expect(r.body).toBe("hello");
  });

  it("handler error is 500 without detail", async () => {
    const a = await app();
    a.mountPlugins([
      route("GET", "/plugins/p/boom", async () => {
        throw new Error("secret-detail");
      }),
    ]);
    const r = await a.inject({ method: "GET", url: "/plugins/p/boom" });
    expect(r.statusCode).toBe(500);
    expect(r.json().error.code).toBe("internal");
    expect(r.body).not.toContain("secret-detail");
  });

  it("route params syntax", async () => {
    const a = await app();
    a.mountPlugins([route("GET", "/plugins/p/items/:id", async () => new Response("item"))]);
    const r = await a.inject({ method: "GET", url: "/plugins/p/items/42" });
    expect(r.statusCode).toBe(200);
    expect(r.body).toBe("item");
  });

  it("unmatched and unmounted are 404", async () => {
    const a = await app();
    const before = await a.inject({ method: "GET", url: "/plugins/p/echo" });
    expect(before.statusCode).toBe(404);
    expect(before.json().error.code).toBe("not_found");
    a.mountPlugins([route("GET", "/plugins/p/echo", async () => new Response("ok"))]);
    expect((await a.inject({ method: "GET", url: "/plugins/p/echo" })).statusCode).toBe(200);
    for (const url of ["/plugins/p/nope", "/echo", "/nope"]) {
      const r = await a.inject({ method: "GET", url });
      expect(r.statusCode, url).toBe(404);
      expect(r.json().error.code, url).toBe("not_found");
    }
    // 方法不匹配同样 404
    const post = await a.inject({ method: "POST", url: "/plugins/p/echo" });
    expect(post.statusCode).toBe(404);
    expect(post.json().error.code).toBe("not_found");
  });

  it("mount outside prefix throws", async () => {
    const a = await app();
    expect(() => a.mountPlugins([route("GET", "/x", async () => new Response("x"))])).toThrow(
      "/plugins/",
    );
  });

  it("mountPlugins may be called once", async () => {
    const a = await app();
    a.mountPlugins([]);
    expect(() => a.mountPlugins([])).toThrow();
  });

  it("close waits for in-flight requests; closeAllConnections forces it", async () => {
    const a = await app();
    apps.splice(apps.indexOf(a), 1); // 本用例自己关闭
    let entered!: () => void;
    const inHandler = new Promise<void>((r) => {
      entered = r;
    });
    a.mountPlugins([
      route("GET", "/plugins/p/hang", () => {
        entered();
        return new Promise<Response>(() => {});
      }),
    ]);
    const port = await a.listen(0);
    const req = fetch(`http://127.0.0.1:${port}/plugins/p/hang`);
    req.catch(() => {});
    await inHandler;
    let closed = false;
    const closing = a.close().then(() => {
      closed = true;
    });
    await new Promise((r) => setTimeout(r, 200));
    expect(closed).toBe(false);
    a.closeAllConnections();
    await closing;
    await expect(req).rejects.toThrow();
  });

  it("serves health endpoints and records routes", async () => {
    const a = await app();
    const h = await a.inject({ method: "GET", url: "/healthz" });
    expect(h.statusCode).toBe(200);
    expect(h.json()).toEqual({ ok: true });
    const r = await a.inject({ method: "GET", url: "/readyz" });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ ok: true, pg: "ok", redis: "ok" });
    const urls = a.routes().map((x) => `${x.method} ${x.url}`);
    expect(urls).toContain("GET /healthz");
    expect(urls).toContain("GET /readyz");
  });
});

describe("route access in the dispatch", () => {
  /** A resolver that records its calls and answers `answer` (or throws it). */
  const resolver = (answer: (route: Route, params: Record<string, string>) => RouteCaller) => {
    const calls: { access: string; path: string; params: Record<string, string> }[] = [];
    const r: RouteAccessResolver = {
      async resolve(rt, _req, _reply, params) {
        calls.push({ access: rt.access, path: rt.path, params });
        return answer(rt, params);
      },
    };
    return { r, calls };
  };
  const member = (orgId: string): RouteCaller => ({
    access: "member",
    orgId,
    accountId: "a1",
    role: "member",
    config: {},
  });

  it("the router returns the matched record and its params; HEAD falls back to the GET record", () => {
    const get = route("GET", "/plugins/p/orgs/:orgId/items", echo, "member");
    const post = route("POST", "/plugins/p/hook", echo, "public");
    const router = createPluginRouter([get, post]);
    expect(router.find("GET", "/plugins/p/orgs/o1/items")).toEqual({
      route: get,
      params: { orgId: "o1" },
    });
    expect(router.find("HEAD", "/plugins/p/orgs/o2/items")).toEqual({
      route: get,
      params: { orgId: "o2" },
    });
    expect(router.find("POST", "/plugins/p/hook")?.route).toBe(post);
    expect(router.find("HEAD", "/plugins/p/hook")).toBeUndefined();
    expect(router.find("GET", "/plugins/p/items")).toBeUndefined();
  });

  it("stripKernelAuthorization drops kernel tokens and keeps everything else", () => {
    for (const v of [
      "Bearer cap_pat_abc",
      "bearer  cap_svc_x",
      "cap_pat_bare",
      'Bearer "cap_pat_x"',
      "Bearer,cap_pat_x",
      "Token=cap_svc_x",
      "Basic x, Bearer cap_pat_y",
    ]) {
      expect(stripKernelAuthorization(v), v).toBeUndefined();
    }
    for (const v of ["Bearer eyJ.abc", "Signature x", "Bearer cap_at_lookalike"]) {
      expect(stripKernelAuthorization(v), v).toBe(v);
    }
  });

  it("the resolved caller reaches the handler with the matched params", async () => {
    const { r, calls } = resolver((_rt, params) => member(params.orgId as string));
    const a = await app(undefined, r);
    a.mountPlugins([route("GET", "/plugins/p/orgs/:orgId/items", echo, "member")]);
    const res = await a.inject({ method: "GET", url: "/plugins/p/orgs/o1/items?x=1" });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().caller).toEqual(member("o1"));
    expect(calls).toEqual([
      { access: "member", path: "/plugins/p/orgs/:orgId/items", params: { orgId: "o1" } },
    ]);
  });

  it("a refusal answers its error envelope and never reaches the handler", async () => {
    let called = false;
    const { r } = resolver(() => {
      throw new ApiError("org.not_found", "Organization not found");
    });
    const a = await app(undefined, r);
    a.mountPlugins([
      route(
        "GET",
        "/plugins/p/orgs/:orgId/items",
        async () => {
          called = true;
          return new Response("x");
        },
        "member",
      ),
    ]);
    const res = await a.inject({ method: "GET", url: "/plugins/p/orgs/o1/items" });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({
      error: { code: "org.not_found", message: "Organization not found" },
    });
    expect(called).toBe(false);
  });

  it("a resolver failure that is not an ApiError is a logged 500 internal", async () => {
    const lines: Record<string, unknown>[] = [];
    const { r } = resolver(() => {
      throw new Error("pg down secret");
    });
    const a = await app(createLogger("info", { write: (l) => lines.push(JSON.parse(l)) }), r);
    a.mountPlugins([route("GET", "/plugins/p/x", echo)]);
    const res = await a.inject({ method: "GET", url: "/plugins/p/x" });
    expect(res.statusCode).toBe(500);
    expect(res.json().error.code).toBe("internal");
    expect(res.body).not.toContain("secret");
    expect(lines.some((l) => l.msg === "plugin route access failed")).toBe(true);
  });

  it("a refusal comes before the body is read: a 2 MiB body gets 401, not 413", async () => {
    const { r } = resolver(() => {
      throw new ApiError("auth.required", "Authentication required");
    });
    const a = await app(undefined, r);
    a.mountPlugins([route("POST", "/plugins/p/big", echo, "member")]);
    const res = await a.inject({
      method: "POST",
      url: "/plugins/p/big",
      headers: { "content-type": "application/octet-stream" },
      payload: Buffer.alloc(2 * 1024 * 1024),
    });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe("auth.required");
  });

  it("the unavailable gate answers 503 before access is resolved", async () => {
    const { r, calls } = resolver(() => ({ access: "public" }));
    const a = await app(undefined, r);
    a.mountPlugins({
      routes: () => [route("GET", "/plugins/p/orgs/:orgId/items", echo, "member")],
      revision: () => 0,
      unavailable: () => true,
    });
    const res = await a.inject({ method: "GET", url: "/plugins/p/orgs/o1/items" });
    expect(res.statusCode).toBe(503);
    expect(res.json().error.code).toBe("extension.unavailable");
    expect(calls).toEqual([]);
  });

  it("the unavailable gate decodes the plugin segment: /plugins/%70/... is still 503", async () => {
    const { r, calls } = resolver(() => ({ access: "public" }));
    const a = await app(undefined, r);
    a.mountPlugins({
      routes: () => [route("GET", "/plugins/p/:a/:b", echo, "public")],
      revision: () => 0,
      unavailable: (plugin) => plugin === "p",
    });
    for (const url of ["/plugins/p/x/y", "/plugins/%70/x/y"]) {
      const res = await a.inject({ method: "GET", url });
      expect(res.statusCode, url).toBe(503);
      expect(res.json().error.code).toBe("extension.unavailable");
    }
    expect(calls).toEqual([]);
  });

  it("a malformed escape in the plugin segment is refused before access is resolved", async () => {
    const { r, calls } = resolver(() => ({ access: "public" }));
    const a = await app(undefined, r);
    a.mountPlugins([route("GET", "/plugins/p/*", echo, "public")]);
    const res = await a.inject({ method: "GET", url: "/plugins/%E0%A4%A/x" });
    // Fastify refuses a malformed URL before the dispatch; the dispatch's own decode guard is a backstop
    expect(res.statusCode, res.body).toBe(400);
    expect(calls).toEqual([]);
  });

  it("a public or embed route never catches the org mount, however the path is spelled", async () => {
    const { r, calls } = resolver(() => ({ access: "public" }));
    const a = await app(undefined, r);
    a.mountPlugins([
      route("GET", "/plugins/p/*", echo, "public"),
      route("POST", "/plugins/p/:a/:b/:c", echo, "public"),
    ]);
    for (const [method, url] of [
      ["GET", "/plugins/p/orgs"],
      ["GET", "/plugins/p/orgs/"],
      ["GET", "/plugins/p/orgs/o1/items"],
      ["GET", "/plugins/p/%6Frgs/o1/items"],
      ["GET", "/plugins/%70/orgs/o1/items"],
      ["POST", "/plugins/p/orgs/o1/items"],
      ["POST", "/plugins/p/%6frgs/o1/items"],
    ] as const) {
      const res = await a.inject({ method, url });
      expect(res.statusCode, `${method} ${url}`).toBe(404);
      expect(res.json().error.code).toBe("not_found");
    }
    // an encoded separator is refused before matching (3.2a)
    const escaped = await a.inject({ method: "GET", url: "/plugins/p/orgs%2Fo1/items" });
    expect(escaped.statusCode).toBe(400);
    expect(calls).toEqual([]);
    // the same routes still serve everything else
    expect((await a.inject({ method: "GET", url: "/plugins/p/orgsx/1" })).statusCode).toBe(200);
    expect((await a.inject({ method: "POST", url: "/plugins/p/a/b/c" })).statusCode).toBe(200);
  });

  it("no credential reaches the handler: kernel tokens, embed tokens and cookies stay with the kernel (3.2a)", async () => {
    const { r } = resolver((rt) => (rt.access === "member" ? member("o1") : { access: "public" }));
    const a = await app(undefined, r);
    a.mountPlugins([
      route("GET", "/plugins/p/orgs/:orgId/items", echo, "member"),
      route("GET", "/plugins/p/ui/data", echo, "public"),
    ]);
    const m = await a.inject({
      method: "GET",
      url: "/plugins/p/orgs/o1/items",
      headers: { authorization: "Bearer cap_pat_secret", cookie: "cap_at=s; theme=dark" },
    });
    expect(m.json()).toMatchObject({ auth: null, cookie: null });
    const e = await a.inject({
      method: "GET",
      url: "/plugins/p/ui/data",
      headers: { authorization: "Bearer eyJhbGc.sig" },
    });
    expect(e.json().auth).toBeNull();
  });

  // (an injected request resolves dot segments itself; pathEscapes' unit test covers them)
  it("refuses encoded path escapes before matching (3.2a)", async () => {
    const { r, calls } = resolver(() => ({ access: "public" }));
    const a = await app(undefined, r);
    a.mountPlugins([route("GET", "/plugins/p/*", echo, "public")]);
    for (const url of ["/plugins/p/a%2Fb", "/plugins/p/a%2fb", "/plugins/p/a%5Cb"]) {
      const res = await a.inject({ method: "GET", url });
      expect(res.statusCode, url).toBe(400);
      expect(res.json().error.code).toBe("validation_failed");
    }
    expect(calls).toEqual([]);
  });

  it("passes the route's own validated params, never the org mount's (3.2a)", async () => {
    const { r } = resolver(() => member("o1"));
    const a = await app(undefined, r);
    const items = route(
      "GET",
      "/plugins/p/orgs/:orgId/items/:id",
      async (_req, _caller, input) => Response.json(input.params),
      "member",
    );
    items.declaration = {
      ...items.declaration,
      schema: {
        params: {
          type: "object",
          properties: { id: { type: "string", maxLength: 4 } },
          required: ["id"],
          additionalProperties: false,
        },
      },
    };
    a.mountPlugins([items]);
    const ok = await a.inject({ method: "GET", url: "/plugins/p/orgs/o1/items/i1" });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json()).toEqual({ id: "i1" });
    const long = await a.inject({ method: "GET", url: "/plugins/p/orgs/o1/items/toolong" });
    expect(long.statusCode).toBe(400);
  });

  it("answers 501 for a declared route the extension did not bind (3.2a)", async () => {
    const a = await app();
    a.mountPlugins([route("GET", "/plugins/p/unbound", undefined)]);
    const res = await a.inject({ method: "GET", url: "/plugins/p/unbound" });
    expect(res.statusCode).toBe(501);
    expect(res.json().error.code).toBe("extension.route_unbound");
  });

  it("routes follow the table revision: a route whose access changed is matched by its new record", async () => {
    let revision = 0;
    let routes = [route("GET", "/plugins/p/x", echo, "public")];
    const table: PluginRouteTable = {
      routes: () => routes,
      revision: () => revision,
      unavailable: () => false,
    };
    const { r, calls } = resolver((rt, params) =>
      rt.access === "member" ? member(params.orgId as string) : { access: "public" },
    );
    const a = await app(undefined, r);
    a.mountPlugins(table);
    expect((await a.inject({ method: "GET", url: "/plugins/p/x" })).json().caller).toEqual({
      access: "public",
    });
    // the extension reloaded with the route as a member route: the stale public record is gone
    routes = [route("GET", "/plugins/p/orgs/:orgId/x", echo, "member")];
    revision = 1;
    expect((await a.inject({ method: "GET", url: "/plugins/p/x" })).statusCode).toBe(404);
    const now = await a.inject({ method: "GET", url: "/plugins/p/orgs/o9/x" });
    expect(now.json().caller).toEqual(member("o9"));
    expect(calls.map((c) => c.access)).toEqual(["public", "member"]);
  });
});

describe("refresh after an extension's routes change (plan task 1.5c)", () => {
  /** A streaming route that never ends on its own and ignores `req.signal`. */
  const streaming = (path: string, signals: Map<string, AbortSignal>) =>
    route("GET", path, async (req) => {
      signals.set(path, req.signal);
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new TextEncoder().encode("data: hi\n\n"));
        },
      });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    });
  /** Reads the first chunk, then resolves with how the stream ended ("done" or "error"). */
  const open = async (url: string) => {
    const res = await fetch(url);
    const reader = res.body?.getReader();
    if (!reader) throw new Error("A streaming response has a body");
    await reader.read();
    const ended = (async () => {
      try {
        while (!(await reader.read()).done) {}
        return "done";
      } catch {
        return "error";
      }
    })();
    return { ended, cancel: () => reader.cancel().catch(() => {}) };
  };
  /** A mutable route table whose `change` notifies the dispatcher. */
  const mutableTable = (initial: Route[]) => {
    let routes = initial;
    let revision = 0;
    const listeners = new Set<(plugin: string, change?: RouteChange) => void>();
    const table: PluginRouteTable = {
      routes: () => routes,
      revision: () => revision,
      unavailable: () => false,
      onChange: (l) => {
        listeners.add(l);
        return () => listeners.delete(l);
      },
    };
    return {
      table,
      change(next: Route[], change: RouteChange, plugin = "p") {
        routes = next;
        revision += 1;
        for (const l of listeners) l(plugin, change);
      },
    };
  };
  const gate = () => {
    let open: () => void = () => {};
    const opened = new Promise<void>((r) => {
      open = r;
    });
    return { open, opened };
  };

  it("a withdrawn route: only its requests end, their connection closed", async () => {
    const signals = new Map<string, AbortSignal>();
    const revoked = streaming("/plugins/p/revoked", signals);
    const kept = streaming("/plugins/p/kept", signals);
    const t = mutableTable([revoked, kept]);
    const a = await app();
    a.mountPlugins(t.table);
    const port = await a.listen(0);
    const r1 = await open(`http://127.0.0.1:${port}/plugins/p/revoked`);
    const k1 = await open(`http://127.0.0.1:${port}/plugins/p/kept`);

    t.change([kept], "registrations");
    expect(await r1.ended).toBe("error");
    expect(signals.get("/plugins/p/revoked")?.aborted).toBe(true);
    expect(signals.get("/plugins/p/kept")?.aborted).toBe(false);

    // the instance is replaced (new records): the remaining stream's signal aborts, and the
    // stream is cut at once although its handler ignores the signal (#1852 L5)
    t.change([streaming("/plugins/p/kept", new Map())], "instance");
    expect(signals.get("/plugins/p/kept")?.aborted).toBe(true);
    expect(await k1.ended).toBe("error");
  });

  it("leaves the requests of other extensions alone", async () => {
    const signals = new Map<string, AbortSignal>();
    const other = { ...streaming("/plugins/q/s", signals), plugin: "q" };
    const t = mutableTable([other]);
    const a = await app();
    a.mountPlugins(t.table);
    const port = await a.listen(0);
    const s = await open(`http://127.0.0.1:${port}/plugins/q/s`);
    t.change([other], "registrations", "p");
    expect(signals.get("/plugins/q/s")?.aborted).toBe(false);
    await s.cancel();
  });

  /** A route whose handler waits for `release`, then answers 200. */
  const slowRoute = () => {
    const entered = gate();
    const release = gate();
    const streamed = route("GET", "/plugins/p/slow", async () => {
      entered.open();
      await release.opened;
      return Response.json({ ok: true });
    });
    // a unary route: a replaced instance's unary request ends with its handler
    const r: Route = { ...streamed, declaration: { ...streamed.declaration, response: "unary" } };
    return { route: r, entered: entered.opened, release: release.open };
  };

  it("a handler returning after its route was withdrawn answers 503 extension.unavailable", async () => {
    const slow = slowRoute();
    const t = mutableTable([slow.route]);
    const a = await app();
    a.mountPlugins(t.table);
    const res = a.inject({ method: "GET", url: "/plugins/p/slow" });
    await slow.entered;
    t.change([], "registrations");
    slow.release();
    const r = await res;
    expect(r.statusCode).toBe(503);
    expect(r.json().error.code).toBe("extension.unavailable");
  });

  it("a handler returning after its instance was replaced still has its response sent", async () => {
    const slow = slowRoute();
    const t = mutableTable([slow.route]);
    const a = await app();
    a.mountPlugins(t.table);
    const res = a.inject({ method: "GET", url: "/plugins/p/slow" });
    await slow.entered;
    t.change([slowRoute().route], "instance");
    slow.release();
    const r = await res;
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ ok: true });
  });

  it.each([false, true])(
    "a route withdrawn while uploading answers 503 and never runs (isolation refusal: %s)",
    async (isolation) => {
      let ran = false;
      const upload = route("POST", "/plugins/p/upload", async () => {
        ran = true;
        return Response.json({ ok: true });
      });
      const t = mutableTable([upload]);
      const matched = gate();
      const a = await app(undefined, {
        async resolve() {
          matched.open();
          return { access: "public" };
        },
      });
      a.mountPlugins({
        ...t.table,
        isolationBlock: async () => isolation,
      });
      const port = await a.listen(0);
      const response = new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = request(
          {
            host: "127.0.0.1",
            port,
            method: "POST",
            path: "/plugins/p/upload",
            headers: { "content-type": "application/octet-stream", "content-length": "10" },
          },
          (res) => {
            let body = "";
            res.on("data", (c: Buffer) => {
              body += c.toString();
            });
            res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
          },
        );
        req.on("error", reject);
        req.write("12345");
        // the access check ran (onRequest matched the route); the body is still uploading
        void matched.opened.then(() => {
          t.change([], "registrations");
          req.end("67890");
        });
      });
      const res = await response;
      expect(res.status).toBe(503);
      expect(JSON.parse(res.body).error).toMatchObject({
        code: "extension.unavailable",
        message: isolation
          ? "This replica's isolation supervisor is unavailable"
          : "Route POST /plugins/p/upload is not available now",
      });
      expect(res.body).not.toContain("replica-report-id");
      expect(ran).toBe(false);
    },
  );
});

describe("streamed responses: slots and deadlines (plan task 3.2b)", () => {
  /** A stream that never ends on its own; `aborted` resolves when the handler's signal aborts. */
  function endless() {
    let resolveAborted!: () => void;
    const aborted = new Promise<void>((r) => {
      resolveAborted = r;
    });
    const handler: Route["handler"] = async (req) => {
      req.signal.addEventListener("abort", () => resolveAborted(), { once: true });
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new TextEncoder().encode("data: hi\n\n"));
        },
      });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    };
    return { handler, aborted };
  }

  const limited = (
    caller: RouteCaller,
    limits: { concurrent: number; streamSeconds: number },
  ): RouteAccessResolver => ({
    async resolve() {
      return caller;
    },
    streamLimits: () => ({
      key: "p:GET /s:ip",
      messageBytes: 1024,
      messagesPerSecond: 50,
      ...limits,
    }),
  });

  it("ends a stream at an embed token's expiry and aborts its handler", async () => {
    const stream = endless();
    const caller = {
      access: "embed",
      scope: "platform",
      accountId: "a1",
      role: "superAdmin",
      contribution: "c",
      exp: Math.floor(Date.now() / 1000) + 1,
    } as RouteCaller;
    const a = await app(undefined, limited(caller, { concurrent: 4, streamSeconds: 3600 }));
    a.mountPlugins([route("GET", "/plugins/p/ui/s", stream.handler, "embed")]);
    const port = await a.listen(0);
    const res = await fetch(`http://127.0.0.1:${port}/plugins/p/ui/s`);
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    await reader.read();
    // the kernel ends it at the token's expiry, whatever the handler does
    await stream.aborted;
    await expect(
      (async () => {
        for (;;) if ((await reader.read()).done) return;
      })(),
    ).rejects.toBeDefined();
  });

  it("holds one slot per open stream of a route and caller, released when it closes", async () => {
    const first = endless();
    const a = await app(
      undefined,
      limited({ access: "public" }, { concurrent: 1, streamSeconds: 3600 }),
    );
    a.mountPlugins([route("GET", "/plugins/p/s", first.handler)]);
    const port = await a.listen(0);
    const ac = new AbortController();
    const open = await fetch(`http://127.0.0.1:${port}/plugins/p/s`, { signal: ac.signal });
    await (open.body as ReadableStream<Uint8Array>).getReader().read();
    const second = await fetch(`http://127.0.0.1:${port}/plugins/p/s`);
    expect(second.status).toBe(429);
    expect(((await second.json()) as { error: { code: string } }).error.code).toBe("rate_limited");
    ac.abort();
    await first.aborted;
    // the slot is free again once the first stream closed
    let status = 429;
    for (let i = 0; i < 50 && status === 429; i++) {
      const again = await fetch(`http://127.0.0.1:${port}/plugins/p/s`, {
        signal: AbortSignal.timeout(2_000),
      });
      status = again.status;
      await again.body?.cancel();
    }
    expect(status).toBe(200);
  });
});

describe("websocket routes (plan task 3.2b)", () => {
  /** A `websocket` route bound to `socket` (no HTTP handler). */
  const wsRoute = (path: string, socket: Route["socket"]): Route => ({
    plugin: "p",
    method: "GET",
    path,
    access: "public",
    declaration: {
      method: "GET",
      path: path.replace(/^\/plugins\/p/, ""),
      access: "public",
      response: "websocket",
    },
    handler: undefined,
    ...(socket !== undefined && { socket }),
    verifyEmbed: async () => null,
  });

  /** Echoes each message back; `closed` resolves with the close code the handler saw. */
  function echoSocket() {
    let resolveClosed!: (code: number) => void;
    const closed = new Promise<number>((r) => {
      resolveClosed = r;
    });
    const socket: Route["socket"] = (s, req) => {
      s.onMessage((m) =>
        s.send(typeof m === "string" ? `echo ${m} ${new URL(req.url).pathname}` : m),
      );
      s.onClose((code) => resolveClosed(code));
    };
    return { socket, closed };
  }

  const limitedTo = (limits: Partial<StreamLimits>): RouteAccessResolver => ({
    async resolve() {
      return { access: "public" } as RouteCaller;
    },
    streamLimits: () => ({
      key: "p:GET /ws:ip",
      concurrent: 4,
      streamSeconds: 3600,
      messageBytes: 1024,
      messagesPerSecond: 50,
      ...limits,
    }),
  });

  /** Opens a client socket; resolves once open, or rejects with the refusal's status. */
  function connect(port: number, path: string): Promise<WebSocket> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`);
      ws.once("open", () => resolve(ws));
      ws.once("unexpected-response", (_req, res) => reject(new Error(`status ${res.statusCode}`)));
      ws.once("error", reject);
    });
  }
  const closeOf = (ws: WebSocket) =>
    new Promise<number>((r) => ws.once("close", (code) => r(code)));
  const nextMessage = (ws: WebSocket) =>
    new Promise<string>((r) => ws.once("message", (data) => r(String(data))));

  it("cuts ordinary HTTP at its deadline while a leased transport finishes", async () => {
    const a = await app(undefined, limitedTo({}));
    const route = wsRoute("/plugins/p/ws", echoSocket().socket);
    a.mountPlugins({
      routes: () => [route],
      revision: () => 1,
      unavailable: () => false,
      draining: (r) => r === route,
    });
    const port = await a.listen(0);
    const ws = await connect(port, "/plugins/p/ws");
    const stuck = tcp(port, "127.0.0.1");
    stuck.on("error", () => {});
    const closed = new Promise<void>((resolve) => stuck.once("close", () => resolve()));
    await new Promise<void>((resolve) => stuck.once("connect", resolve));
    stuck.write("GET /healthz HTTP/1.1\r\nHost: localhost\r\n");
    let finish!: () => void;
    const drain = new Promise<void>((resolve) => {
      finish = resolve;
    });
    a.abortPluginRequests();
    const closing = a.close(drain);
    try {
      a.closeAllConnections(true);
      await closed;
      const reply = Promise.race([nextMessage(ws), closeOf(ws)]);
      ws.send("alive");
      expect(await reply).toBe("echo alive /plugins/p/ws");
    } finally {
      finish();
      ws.terminate();
      stuck.destroy();
      await closing;
    }
  });
  it("upgrades, passes messages both ways and tells the handler of the close", async () => {
    const echo = echoSocket();
    const a = await app(undefined, limitedTo({}));
    a.mountPlugins([wsRoute("/plugins/p/ws", echo.socket)]);
    const port = await a.listen(0);
    const ws = await connect(port, "/plugins/p/ws");
    const reply = nextMessage(ws);
    ws.send("hi");
    expect(await reply).toBe("echo hi /plugins/p/ws");
    ws.close(1000);
    expect(await echo.closed).toBe(1000);
  });

  it("answers a plain request 426 and an upgrade to another route 404, before any upgrade", async () => {
    const a = await app(undefined, limitedTo({}));
    a.mountPlugins([
      wsRoute("/plugins/p/ws", echoSocket().socket),
      route("GET", "/plugins/p/plain", async () => Response.json({ ok: true })),
    ]);
    const plain = await a.inject({ method: "GET", url: "/plugins/p/ws" });
    expect(plain.statusCode).toBe(426);
    expect(plain.json().error.code).toBe("extension.upgrade_required");
    const port = await a.listen(0);
    await expect(connect(port, "/plugins/p/plain")).rejects.toThrow("status 404");
  });

  it("answers an unbound websocket route 501 before the upgrade", async () => {
    const a = await app(undefined, limitedTo({}));
    a.mountPlugins([wsRoute("/plugins/p/ws", undefined)]);
    const port = await a.listen(0);
    await expect(connect(port, "/plugins/p/ws")).rejects.toThrow("status 501");
  });

  it("refuses an upgrade over the open-socket limit with 429 and frees the slot on close", async () => {
    const echo = echoSocket();
    const a = await app(undefined, limitedTo({ concurrent: 1 }));
    a.mountPlugins([wsRoute("/plugins/p/ws", echo.socket)]);
    const port = await a.listen(0);
    const first = await connect(port, "/plugins/p/ws");
    await expect(connect(port, "/plugins/p/ws")).rejects.toThrow("status 429");
    first.close(1000);
    await echo.closed;
    const again = await connect(port, "/plugins/p/ws");
    again.close(1000);
  });

  it("closes a socket that sends a message over messageBytes with 1009", async () => {
    const echo = echoSocket();
    const a = await app(undefined, limitedTo({ messageBytes: 8 }));
    a.mountPlugins([wsRoute("/plugins/p/ws", echo.socket)]);
    const port = await a.listen(0);
    const ws = await connect(port, "/plugins/p/ws");
    const closed = closeOf(ws);
    ws.send("x".repeat(9));
    expect(await closed).toBe(1009);
  });

  it("closes a socket at its longest life with 1001", async () => {
    const echo = echoSocket();
    const a = await app(undefined, limitedTo({ streamSeconds: 1 }));
    a.mountPlugins([wsRoute("/plugins/p/ws", echo.socket)]);
    const port = await a.listen(0);
    const ws = await connect(port, "/plugins/p/ws");
    expect(await closeOf(ws)).toBe(1001);
    expect(await echo.closed).toBe(1001);
  });

  it("closes a socket with 1008 once its route is no longer served", async () => {
    const echo = echoSocket();
    const served = wsRoute("/plugins/p/ws", echo.socket);
    let routes = [served];
    let revision = 0;
    let notify: (plugin: string, change?: RouteChange) => void = () => {};
    const a = await app(undefined, limitedTo({}));
    a.mountPlugins({
      routes: () => routes,
      revision: () => revision,
      unavailable: () => false,
      onChange: (l) => {
        notify = l;
        return () => {};
      },
    });
    const port = await a.listen(0);
    const ws = await connect(port, "/plugins/p/ws");
    const closed = closeOf(ws);
    routes = [];
    revision += 1;
    notify("p", "registrations");
    expect(await closed).toBe(1008);
  });

  it("refuses upgrades with 503 once the replica is shutting down", async () => {
    const a = await app(undefined, limitedTo({}));
    a.mountPlugins([wsRoute("/plugins/p/ws", echoSocket().socket)]);
    const port = await a.listen(0);
    a.abortPluginRequests();
    await expect(connect(port, "/plugins/p/ws")).rejects.toThrow("status 503");
  });

  it("refuses an extension message over the scope limit in ws, before it is buffered, beside dial-in's larger frames (#1852 M1)", async () => {
    const seen: number[] = [];
    const socket: Route["socket"] = (s) => {
      s.onMessage((m) => seen.push(typeof m === "string" ? m.length : m.byteLength));
    };
    const machine: number[] = [];
    const a = await testHttpApp({
      log: createLogger("info", { write: () => {} }),
      servePlugins: true,
      // the extension sockets' ws limit at start; the route's own (hot) limit is far higher
      routeMessageBytes: 64 * 1024,
      routeAccess: limitedTo({ messageBytes: 10 * 1024 * 1024 }),
      gateway: {
        webhooks: { handle: async () => ({ status: 200, body: "" }) } as never,
        webhookMaxBodyBytes: 1024,
        devices: {
          maxFrameBytes: 16 * 1024 * 1024,
          throttler: { reserve: async () => {}, succeeded: async () => {} },
          gateway: {
            allowConnect: async () => true,
            admit: async () =>
              ({ identity: {}, serving: { plugin: "dev", protocol: "fake/1" } }) as never,
            accept: async (ws) => {
              ws.on("message", (data) => machine.push((data as Buffer).byteLength));
            },
          },
        },
      },
    });
    apps.push(a);
    a.mountPlugins([wsRoute("/plugins/p/ws", socket)]);
    const port = await a.listen(0);
    // the extension socket: ws itself closes with 1009, the route never sees the message
    const ws = await connect(port, "/plugins/p/ws");
    const closed = closeOf(ws);
    ws.send(Buffer.alloc(100 * 1024));
    expect(await closed).toBe(1009);
    expect(seen).toEqual([]);
    // the device route in the same process keeps its own, larger limit
    const device = new WebSocket(`ws://127.0.0.1:${port}/device/connect`, {
      headers: { authorization: "Bearer machine", "x-capybara-device-protocol": "fake/1" },
    });
    await new Promise<void>((resolve, reject) => {
      device.once("open", () => resolve());
      device.once("error", reject);
    });
    device.send(Buffer.alloc(2 * 1024 * 1024));
    await vi.waitFor(() => expect(machine).toEqual([2 * 1024 * 1024]));
    device.close(1000);
  });

  it("closes open sockets with 1001 at shutdown", async () => {
    const echo = echoSocket();
    const a = await app(undefined, limitedTo({}));
    a.mountPlugins([wsRoute("/plugins/p/ws", echo.socket)]);
    const port = await a.listen(0);
    const ws = await connect(port, "/plugins/p/ws");
    const closed = closeOf(ws);
    a.abortPluginRequests();
    expect(await closed).toBe(1001);
  });
});
