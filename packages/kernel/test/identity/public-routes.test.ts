import { startTestPostgres, startTestRedis, type TestContainer } from "@capybara-hq/testing";
import type { CallHandler, ExecutionContext, NestInterceptor } from "@nestjs/common";
import { APP_INTERCEPTOR } from "@nestjs/core";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import type { FastifyRequest } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeKernelApp, createKernelApp } from "../../src/app.js";
import { KernelConfigSchema } from "../../src/config/schema.js";
import type { KernelHttpApp } from "../../src/http/app.js";
import { KernelLifecycle } from "../../src/lifecycle/kernel-lifecycle.js";
import { createLogger } from "../../src/log.js";
import { prepareRlsTestConfig } from "../helpers/runs.js";

/**
 * 公开路由清单（`METHOD /path`）：不带凭据也不会得到 401 `auth.required` 的路由。
 * 新增公开路由（`@Public()`）时必须同时改这份清单——这道元测试保证全局 AuthGuard 默认拒绝。
 */
const PUBLIC_ROUTES = new Set([
  "GET /healthz",
  "GET /readyz",
  "POST /api/v1/auth/login",
  "POST /api/v1/auth/refresh",
  "POST /api/v1/auth/logout",
  "GET /api/v1/invitations/:token",
  "POST /api/v1/invitations/:token/accept",
  "GET /api/v1/meta",
  "GET /api/v1/setup",
  "POST /api/v1/setup",
  "GET /api/v1/oauth/callback",
  "GET /api/v1/auth/sources",
  "GET /api/v1/auth/sso/:plugin/start",
  "GET /api/v1/auth/sso/:plugin/callback",
  // Login extensions spec §5: the link page, before a session exists (ticket + binding cookie)
  "GET /api/v1/auth/sso/link",
  "POST /api/v1/auth/sso/link",
  // Themes spec §8: styles are not sensitive; the URLs reveal only that a theme version exists
  "GET /api/v1/themes/:id/:version/:revision/theme.css",
  "GET /api/v1/themes/:id/:version/assets/:file",
  "GET /api/v1/platform/theme",
  // Mobile layout spec §10.2.1: the platform icon for the manifest, favicons and native clients,
  // before sign-in; an icon is not sensitive
  "GET /api/v1/platform/icon/:purpose",
  // Device sign-in (environments spec §13.3): the program has no credential yet
  "POST /api/v1/device/authorize",
  "POST /api/v1/device/authorize-local",
  "POST /api/v1/device/finish",
  "POST /api/v1/device/token",
  "POST /api/v1/device/logout",
  // Native-app sign-in (desktop client spec §6.5): the app has only its one-time code
  "POST /api/v1/app-auth/token",
  // Gateway role: raw Fastify route outside Nest (P-4); the channel plugin verifies signatures
  "POST /channels/webhook/:connectionId",
  // Gateway role: the device WebSocket checks its machine credential itself (environments §13.4)
  "GET /device/connect",
  // Gateway role: the browser live view (browser use spec §6.2); the single-use viewer ticket is the
  // only credential, the replica hop carries an HMAC with issued-at, accepted once per ticket
  "GET /device/stream",
  "GET /internal/device-stream/:ticketId",
  // Gateway-only raw upgrade. A single-use keyring offer replaces Nest authentication.
  "GET /internal/local-session-read",
  // API role: the git gateway, a raw Fastify route outside Nest; the run ticket is checked by the
  // gateway itself (sandbox git credentials spec §5)
  "GET /git/v1/*",
  "POST /git/v1/*",
  // File sharing spec §4: the HTML document; its short-lived signed token is the authority
  "GET /api/v1/html/*",
  // File sharing spec §3: public share links; the 10-character code is the authority, misses
  // are rate limited per address (`share-open`), internal shares check the member's session
  "GET /api/v1/s/:code",
  "GET /api/v1/s/:code/content",
  "GET /api/v1/s/:code/text",
  "GET /api/v1/s/:code/inline",
  "GET /api/v1/s/:code/html",
  // File sharing spec §7: the share page's extension previewers, behind the same open checks
  "POST /api/v1/s/:code/embed-token/:plugin/:previewerId",
  "GET /api/v1/s/:code/previews/:plugin/:previewerId",
]);

const ZERO_UUID = "00000000-0000-0000-0000-000000000000";
const PROBE_HEADER = "x-probe-id";

/** 错误信封里的 code；body 不是 JSON（如 204 空 body）时为 undefined。 */
function errorCode(body: string): string | undefined {
  try {
    return (JSON.parse(body) as { error?: { code?: string } } | null)?.error?.code;
  } catch {
    return undefined;
  }
}

/**
 * 探针拦截器（`APP_INTERCEPTOR`）：拦截器只在全部守卫放行后、handler 之前执行。
 * 记下每个请求是否走到了 handler，以及当时 `req.principal` 是否已由 AuthGuard 写入。
 * 不带凭据的请求走到了非公开路由的 handler，说明守卫没有拒绝——即使 handler 自己抛了 `auth.required`
 * （响应看起来和守卫拒绝一样），也要判失败。
 */
const reached = new Map<string, { principal: boolean }>();
const probe: NestInterceptor = {
  intercept(ctx: ExecutionContext, next: CallHandler) {
    const req = ctx.switchToHttp().getRequest<FastifyRequest>();
    const id = req.headers[PROBE_HEADER];
    if (typeof id === "string") reached.set(id, { principal: req.principal !== undefined });
    return next.handle();
  },
};

let pgc: TestContainer;
let rd: TestContainer;
let app: NestFastifyApplication;
let probed: KernelHttpApp;

beforeAll(async () => {
  [pgc, rd] = await Promise.all([startTestPostgres(), startTestRedis()]);
  const masterKey = Buffer.alloc(32, 7).toString("base64");
  // The kernel application itself (every role: the API, and the gateway's webhook route), with the
  // probe as an application interceptor
  app = await createKernelApp(
    await prepareRlsTestConfig(
      KernelConfigSchema.parse({
        db: { url: pgc.url },
        redis: { url: rd.url },
        masterKey,
        marketplaces: { official: { enabled: false } },
        http: { port: 0 },
      }),
    ),
    {
      env: {},
      logger: createLogger("error", { write: () => {} }),
      overrides: [{ provide: APP_INTERCEPTOR, useValue: probe }],
    },
  );
  probed = app.get(KernelLifecycle).http;
});
afterAll(async () => {
  if (app) await closeKernelApp(app);
  await Promise.all([pgc?.stop(), rd?.stop()]);
});

const apiRoutes = (routes: { method: string; url: string }[]) =>
  routes
    .filter((r) => !r.url.startsWith("/plugins/") && r.method !== "HEAD" && r.method !== "OPTIONS")
    .map((r) => `${r.method} ${r.url}`)
    .sort();

describe("默认拒绝：公开路由清单", () => {
  it("内核注册了 API 与网关的 webhook 路由", () => {
    const routes = apiRoutes(probed.routes());
    expect(routes).toContain("GET /api/v1/setup");
    expect(routes).toContain("POST /channels/webhook/:connectionId");
  });

  it("清单外的路由不带凭据 → 守卫拒绝（401 auth.required 且 handler 未执行）；清单内的不是 401", async () => {
    const routes = apiRoutes(probed.routes());
    // 至少要覆盖到内核 API，否则这道测试形同虚设
    expect(routes.some((r) => r.includes(" /api/v1/"))).toBe(true);
    const violations: string[] = [];
    const publicReached: string[] = [];
    let n = 0;
    for (const key of routes) {
      const [method, path] = key.split(" ") as [string, string];
      const id = String(n++);
      const res = await probed.inject({
        method: method as "GET",
        url: path.replace(/:[^/]+/g, ZERO_UUID),
        headers: { "x-capybara-csrf": "1", [PROBE_HEADER]: id },
      });
      const code = errorCode(res.body);
      const denied = res.statusCode === 401 && code === "auth.required";
      const hit = reached.get(id);
      if (PUBLIC_ROUTES.has(key)) {
        if (hit) publicReached.push(key);
        if (denied) violations.push(`${key}: listed as public but returned 401 auth.required`);
        continue;
      }
      if (hit) {
        violations.push(
          `${key}: not in PUBLIC_ROUTES but AuthGuard let it through (handler ran, principal ${
            hit.principal ? "set" : "missing"
          }); returned ${res.statusCode} ${code ?? ""}`,
        );
      } else if (!denied) {
        violations.push(
          `${key}: not in PUBLIC_ROUTES but returned ${res.statusCode} ${code ?? ""}`,
        );
      }
    }
    for (const p of PUBLIC_ROUTES) {
      if (!routes.includes(p)) violations.push(`${p}: listed in PUBLIC_ROUTES but no such route`);
    }
    expect(violations).toEqual([]);
    // 探针确实挂上了（否则「handler 未执行」的判断形同虚设）
    expect(publicReached).toContain("GET /api/v1/setup");
  });
});
