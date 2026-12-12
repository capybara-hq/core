import type { Socket } from "node:net";
import "reflect-metadata";
import { HTTP_REQUEST_BYTES_MAX, type Logger } from "@capybara-hq/plugin-sdk";
import fastifyCookie from "@fastify/cookie";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import type { FastifyInstance, FastifyReply, InjectOptions, LightMyRequestResponse } from "fastify";
import type { Route } from "../ctx/create-ctx.js";
import { DEVICE_UPGRADE_ROUTES } from "../dial-in/routes.js";
import { ApiError, errorBody } from "../errors.js";
import { PluginRouteAccess } from "../extensions/routes/auth.js";
import { createPluginRouter } from "../extensions/routes/table.js";
import type { GitGateway } from "../git/gateway.js";
import { registerGitGatewayRoute } from "../git/gateway.route.js";
import { AccountsService } from "../identity/accounts.js";
import { ApiTokenService } from "../identity/api-tokens.js";
import {
  type AuthServices,
  authenticateOrgUploader,
  authorizeSuperAdmin,
} from "../identity/auth.guard.js";
import { SessionService } from "../identity/sessions.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { withOrgScope, withRequestScopeSlot } from "../infra/database/org-scope.js";
import { withLogContext } from "../log-context.js";
import { authorizeOrgAction } from "../orgs/org.guard.js";
import { redactPath } from "./error.filter.js";
import { type GatewayRoutes, registerGatewayRoutes } from "./gateway-routes.js";
import {
  PLUGIN_DISPATCH_ROUTE,
  type PluginRouteTable,
  type RouteAccessResolver,
  registerPluginDispatch,
  staticRouteTable,
} from "./plugin-dispatch.js";
import { registerWebSocketScope } from "./upgrades.js";

/** 内核 HTTP 的只读视图：进程内注入请求与列出路由（测试与元测试用）。 */
export interface KernelHttp {
  inject(opts: InjectOptions): Promise<LightMyRequestResponse>;
  /** 已注册的全部路由（Fastify onRoute 收集），供元测试遍历。 */
  routes(): { method: string; url: string }[];
  /** 服务端当前打开的 TCP 连接数（测试观察连接是否被释放）。 */
  connections(): Promise<number>;
}

/** 内核 HTTP 应用。 */
export interface KernelHttpApp extends KernelHttp {
  /**
   * Mounts extension routes; paths must start with `/plugins/`. May be called only once. With a route
   * source ({@link PluginRouteTable}) routes are resolved live per request (an extension revoked /
   * replaced takes effect right away), and a revoked extension answers 503 `extension.unavailable`.
   */
  mountPlugins(routes: Route[] | PluginRouteTable): void;
  /** Listens on `host` (default 0.0.0.0, every IPv4 interface); returns the actual port. */
  listen(port: number, host?: string): Promise<number>;
  close(drain?: Promise<unknown>): Promise<void>;
  finishPluginDrain(): void;
  /** 中止进行中（及此后到达）的插件请求的 `req.signal`：停机开始时调用，插件长连接据此收尾。 */
  abortPluginRequests(): void;
  /** 强制断开所有连接（含进行中的请求）；停机时 `close()` 超时后调用。 */
  closeAllConnections(preserveDraining?: boolean): void;
}

export interface CreateHttpAppOptions {
  log: Logger;
  /** Whether `/plugins/*` is dispatched to extension routes. */
  servePlugins: boolean;
  /**
   * Resolves the caller of an extension route from its declared access; default the application's
   * {@link PluginRouteAccess}, looked up on the first extension request.
   */
  routeAccess?: RouteAccessResolver;
  /**
   * Gateway-role routes (the channel webhook), registered only when given: the kernel passes them
   * when `roles` includes `gateway` (`serveGateway`).
   */
  gateway?: GatewayRoutes;
  /**
   * The git gateway (`/git/v1/*`, a raw route outside Nest), registered only when given: the
   * kernel passes it when `roles` includes `api`.
   */
  git?: Pick<GitGateway, "handle" | "says">;
  /** 副本标识（`http.replicaId`）：设置时每个响应带 `x-capybara-replica` 头。 */
  replicaId?: string | undefined;
  /**
   * The size limit for package uploads ({@link PACKAGE_UPLOAD_ROUTES}: extension packages and
   * platform catalog packages, `application/octet-stream`), i.e. `packages.maxBytes`. The route
   * bodyLimit is one byte more: a package exactly one byte over reaches the handler and returns
   * `extension.package_too_large`; larger ones are refused by Fastify itself (413
   * `payload_too_large`).
   */
  packageMaxBytes?: number;
  /**
   * `extensionHost.routes.messageBytes` at start: the `ws` message limit of extension WebSocket
   * routes (at most 1 MiB; default 1 MiB). Each route socket also enforces the hot value.
   */
  routeMessageBytes?: number;
}

/** The extension package upload route (Fastify route template). */
export const EXTENSION_PACKAGE_UPLOAD_ROUTE = "/api/v1/admin/extensions/packages/file";
/** The plugin package upload route of the catalog import (Fastify route template). */
export const CATALOG_UPLOAD_ROUTE = "/api/v1/admin/catalog/import/file";
/** The platform skill version upload route (a skill package zip as the raw body). */
export const COMPONENT_SKILL_UPLOAD_ROUTE = "/api/v1/admin/components/skill/:id/versions";
/**
 * The upload routes that take raw bytes (`application/octet-stream`, limit `packages.maxBytes`,
 * the super admin is authenticated before the body is read).
 */
export const PACKAGE_UPLOAD_ROUTES: ReadonlySet<string> = new Set([
  EXTENSION_PACKAGE_UPLOAD_ROUTE,
  CATALOG_UPLOAD_ROUTE,
  COMPONENT_SKILL_UPLOAD_ROUTE,
]);

/** An org admin's plugin package upload (spec §14, ruling P3-7; a tgz as the raw body). */
export const ORG_PLUGIN_UPLOAD_ROUTE = "/api/v1/orgs/:orgId/catalog/uploads/file";
/**
 * The org routes that take raw package bytes (limit `packages.maxBytes`): before the body is read
 * the caller is authenticated as a person with the org role of `catalog.upload` (ruling P3-29).
 */
export const ORG_PACKAGE_UPLOAD_ROUTES: ReadonlySet<string> = new Set([ORG_PLUGIN_UPLOAD_ROUTE]);

/** Paths without an access log line (probes). */
const QUIET_PATHS = new Set(["/healthz", "/readyz"]);

/**
 * Request ids and the access log. Every request runs in a log context with its `reqId` (records
 * logged while handling it carry it) and answers with `x-request-id` (set on the raw response, so
 * hijacked SSE streams carry it too). One access line per request when the response is done:
 * `info`, except event streams (`debug`, when they close) and the probes (none).
 */
function registerRequestLog(fastify: FastifyInstance, log: Logger & { debug?: Logger["info"] }) {
  fastify.addHook("onRequest", (req, reply, done) => {
    reply.raw.setHeader("x-request-id", req.id);
    const started = performance.now();
    const path = req.url.split("?")[0] ?? "";
    let logged = false;
    const accessLine = () => {
      if (logged || QUIET_PATHS.has(path)) return;
      logged = true;
      const type = String(reply.raw.getHeader("content-type") ?? "");
      const fields = {
        method: req.method,
        url: redactPath(req.url),
        status: reply.raw.statusCode,
        ms: Math.round(performance.now() - started),
        reqId: req.id,
      };
      if (type.startsWith("text/event-stream")) log.debug?.("request", fields);
      else log.info("request", fields);
    };
    reply.raw.once("finish", accessLine);
    reply.raw.once("close", accessLine);
    // an empty org scope slot the guards bind (RLS spec §5.1), then the log context
    withRequestScopeSlot(() => withLogContext({ reqId: req.id }, done));
  });
}

/** 允许较大请求体的路由（Fastify 路由模板，只读常量表）及其上限。 */
const LARGE_BODY_ROUTES = new Set([
  "/api/v1/orgs/:orgId/connectors",
  "/api/v1/orgs/:orgId/connectors/preview",
]);
const LARGE_BODY_LIMIT = 6 * 1024 * 1024;
/**
 * The platform icon upload (mobile layout spec §10.2.1): a file of up to 1 MiB as JSON base64 is
 * about 1.4 MB; 2 MiB lets a file somewhat over the limit reach `platform_icon.too_large`.
 */
const PLATFORM_ICON_ROUTE = "/api/v1/admin/platform/icons/:purpose";
const PLATFORM_ICON_BODY_LIMIT = 2 * 1024 * 1024;

/**
 * Sets up the Fastify side of the kernel's Nest application (built by `buildKernelApp` from
 * `KernelModule`, which provides the health endpoints and the API) without connecting to anything,
 * and returns it uninitialized: `init()` is the caller's (it runs the start sequence), `close()`
 * closes only the HTTP server (the rest of the application is closed by the caller's shutdown).
 * Extension routes do not go through Nest: `/plugins/*` is dispatched in its own Fastify scope
 * (see plugin-dispatch.ts), which checks each route's declared access before the body is read, and
 * answers 404 until extensions are loaded. Unmatched kernel routes
 * answer the 404 error envelope as well.
 */
export async function createHttpApp(
  opts: CreateHttpAppOptions,
  app: NestFastifyApplication,
): Promise<KernelHttpApp> {
  // Cookie 解析（会话 Cookie）；必须在 init 之前注册
  await app.register(fastifyCookie);
  const fastify = app.getHttpAdapter().getInstance();
  const sockets = new Set<Socket>();
  const protectedSockets = new Set<Socket>();
  fastify.server.on("connection", (socket: Socket) => {
    sockets.add(socket);
    socket.once("close", () => {
      sockets.delete(socket);
      protectedSockets.delete(socket);
    });
  });
  registerRequestLog(fastify, opts.log);
  const replicaId = opts.replicaId;
  if (replicaId !== undefined) {
    // 直接设在原始响应上：hijack 后自己 writeHead 的 SSE 流也会带上（writeHead 合并已 setHeader 的头）
    fastify.addHook("onRequest", async (_req, reply) => {
      reply.raw.setHeader("x-capybara-replica", replicaId);
    });
  }
  const routes: { method: string; url: string }[] = [];
  fastify.addHook("onRoute", (r) => {
    for (const method of [r.method].flat()) routes.push({ method, url: r.url });
    // 安装 / 预览连接器的请求体可带最大 2 MB 的 OpenAPI 文档（JSON 转义后更大），其余路由保持默认 1 MiB
    if (LARGE_BODY_ROUTES.has(r.url) && [r.method].flat().includes("POST")) {
      r.bodyLimit = LARGE_BODY_LIMIT;
    }
    if (r.url === PLATFORM_ICON_ROUTE && [r.method].flat().includes("PUT")) {
      r.bodyLimit = PLATFORM_ICON_BODY_LIMIT;
    }
    const upload = PACKAGE_UPLOAD_ROUTES.has(r.url) || ORG_PACKAGE_UPLOAD_ROUTES.has(r.url);
    if (upload && opts.packageMaxBytes !== undefined) {
      r.bodyLimit = opts.packageMaxBytes + 1;
    }
  });
  // 读请求体之前：包上传（插件包、平台目录包）先认证（未认证 / 非超级管理员的大请求体不读进内存）；其余内核路由不收
  // application/octet-stream（415）。插件路由 /plugins/* 在自己的作用域里收任何类型，不受影响
  let authServices: AuthServices | undefined;
  const services = (): AuthServices => {
    authServices ??= {
      accounts: app.get(AccountsService, { strict: false }),
      sessions: app.get(SessionService, { strict: false }),
      tokens: app.get(ApiTokenService, { strict: false }),
    };
    return authServices;
  };
  const sendError = (reply: FastifyReply, e: unknown, method: string, url: string) => {
    if (e instanceof ApiError) {
      return reply.code(e.status).send(errorBody(e.code, e.message, e.details));
    }
    opts.log.error("http handler failed", { method, path: redactPath(url), err: e });
    return reply.code(500).send(errorBody("internal", "Internal error"));
  };
  fastify.addHook("onRequest", async (req, reply) => {
    if (!req.url.startsWith("/api/")) return;
    if (req.method === "POST" && PACKAGE_UPLOAD_ROUTES.has(req.routeOptions.url ?? "")) {
      try {
        await authorizeSuperAdmin(req, services());
      } catch (e) {
        return sendError(reply, e, req.method, req.url);
      }
      return;
    }
    if (req.method === "POST" && ORG_PACKAGE_UPLOAD_ROUTES.has(req.routeOptions.url ?? "")) {
      try {
        // the org admin role before the body (ruling P3-29): no one else makes the kernel buffer
        // a package-sized body
        const principal = await authenticateOrgUploader(req, services());
        const orgId = (req.params as Record<string, string | undefined>).orgId;
        if (!orgId) throw new ApiError("org.not_found", "Organization not found");
        await withOrgScope(orgId, () =>
          authorizeOrgAction(
            app.get(KernelDb, { strict: false }).db,
            principal,
            orgId,
            "catalog.upload",
          ),
        );
      } catch (e) {
        return sendError(reply, e, req.method, req.url);
      }
      return;
    }
    const type = String(req.headers["content-type"] ?? "")
      .split(";")[0]
      ?.trim()
      .toLowerCase();
    if (type === "application/octet-stream") {
      return reply
        .code(415)
        .send(
          errorBody(
            "unsupported_media_type",
            "This endpoint does not accept application/octet-stream request bodies",
          ),
        );
    }
  });
  // 原始字节的请求体（只有包上传路由能走到这里，见上面的 onRequest）：交给处理函数一个 Buffer
  fastify.addContentTypeParser(
    "application/octet-stream",
    { parseAs: "buffer" },
    (_req, body, done) => done(null, body),
  );

  /** A resolver without stream limits (tests): streams are not slotted or timed. */
  const unboundedStreams = {
    key: "",
    concurrent: Number.POSITIVE_INFINITY,
    streamSeconds: Number.POSITIVE_INFINITY,
    messageBytes: HTTP_REQUEST_BYTES_MAX,
    messagesPerSecond: Number.POSITIVE_INFINITY,
  };
  let table: PluginRouteTable | undefined;
  let unwatch: (() => void) | undefined;
  let routeAccess: RouteAccessResolver | undefined = opts.routeAccess;
  const resolver = (): RouteAccessResolver => {
    if (routeAccess === undefined) routeAccess = app.get(PluginRouteAccess, { strict: false });
    return routeAccess as RouteAccessResolver;
  };
  const lazyRouteAccess: RouteAccessResolver = {
    resolve: (...args) => resolver().resolve(...args),
    // every method of the resolver is forwarded (a dropped one would silently lift its limits)
    streamLimits: (...args) => resolver().streamLimits?.(...args) ?? unboundedStreams,
  };
  // the server's WebSocket upgrades (`@fastify/websocket` serves one upgrade listener): the
  // extension routes (`response: "websocket"`) upgrade in its scope, whose `maxPayload` is their
  // message limit; the gateway role's device routes upgrade outside it on their own `ws` server
  // (`devices.dialIn.maxFrameBytes`), so neither inherits the other's limit
  let dispatch: Awaited<ReturnType<typeof registerPluginDispatch>> | undefined;
  const gateway = opts.gateway;
  if (opts.servePlugins || gateway) {
    await registerWebSocketScope(
      fastify,
      {
        maxPayload: Math.min(
          opts.routeMessageBytes ?? HTTP_REQUEST_BYTES_MAX,
          HTTP_REQUEST_BYTES_MAX,
        ),
        accepts: (url) =>
          (opts.servePlugins === true && url === PLUGIN_DISPATCH_ROUTE) ||
          (gateway !== undefined && DEVICE_UPGRADE_ROUTES.has(url)),
      },
      async (scope) => {
        if (opts.servePlugins) {
          dispatch = await registerPluginDispatch(scope, () => table, opts.log, lazyRouteAccess);
        }
      },
    );
  }
  if (gateway) await registerGatewayRoutes(fastify, gateway, opts.log);
  if (opts.git) await registerGitGatewayRoute(fastify, opts.git, opts.log);

  return {
    inject: (o) => fastify.inject(o),
    routes: () => [...routes],
    connections: () =>
      new Promise<number>((resolve, reject) =>
        fastify.server.getConnections((err, n) => (err ? reject(err) : resolve(n))),
      ),
    mountPlugins(pluginRoutes) {
      if (table) throw new Error("plugin routes already mounted");
      const t = Array.isArray(pluginRoutes) ? staticRouteTable(pluginRoutes) : pluginRoutes;
      // 先建一次：路径不在 /plugins/ 下的立即报错
      createPluginRouter(t.routes());
      table = t;
      // an extension's routes changed (instance revoked / replaced, a registration withdrawn):
      // abort its in-progress requests whose route is no longer served (SSE included)
      unwatch = t.onChange?.((plugin, change) => dispatch?.refresh(plugin, change ?? "instance"));
    },
    async listen(port, host = "0.0.0.0") {
      await app.listen(port, host);
      const addr = fastify.server.address();
      return addr && typeof addr === "object" ? addr.port : port;
    },
    close: async (drain) => {
      // Stop accepting immediately. Fastify preClose also tears down upgraded sockets.
      if (drain && dispatch?.preservedSockets().size) {
        fastify.server.close();
        await drain;
      }

      unwatch?.();
      dispatch?.abortAll();
      return fastify.close();
    },
    abortPluginRequests: () => dispatch?.abortAll(true),
    closeAllConnections(preserve) {
      const keep = preserve ? dispatch?.preservedSockets() : undefined;
      if (!keep?.size) return fastify.server.closeAllConnections();
      for (const socket of sockets) {
        if (keep.has(socket)) protectedSockets.add(socket);
        else socket.destroy();
      }
    },
    finishPluginDrain() {
      dispatch?.abortAll();
      for (const socket of protectedSockets) socket.destroy();
      protectedSockets.clear();
    },
  };
}
