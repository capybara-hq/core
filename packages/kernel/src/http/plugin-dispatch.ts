import type { Socket } from "node:net";
import { Readable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import {
  HTTP_REQUEST_BYTES_MAX,
  type Logger,
  type RouteCaller,
  type RouteInput,
  routeKey,
} from "@capybara-hq/plugin-sdk";
import type { WebSocket } from "@fastify/websocket";
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Route } from "../ctx/create-ctx.js";
import { ApiError, ERROR_CODES, errorBody } from "../errors.js";
import { ExtensionDrainingError } from "../extensions/inflight.js";
import { DEVICE_ACCESS_ROUTE_BUDGET_MS } from "../extensions/isolated/codecs/device-access.js";
import { IsolatedRpcError } from "../extensions/isolated/rpc-frame.js";
import { RouteSlots } from "../extensions/routes/rate-limits.js";
import { forwardedRequestHeaders, pathEscapes, routeInput } from "../extensions/routes/request.js";
import {
  type PolicedResponse,
  policeResponse,
  ResponsePolicyError,
} from "../extensions/routes/response-policy.js";
import { createRouteSocket, ROUTE_SOCKET_CLOSE } from "../extensions/routes/socket.js";
import { createPluginRouter, type PluginRouter } from "../extensions/routes/table.js";
import { ISOLATION_UNAVAILABLE_MESSAGE } from "../extensions/sources.js";
import { ACCESS_COOKIE, REFRESH_COOKIE } from "../identity/cookies.js";
import { bindRequestScope } from "../infra/database/org-scope.js";
import { recordRouteRejection } from "../infra/metrics/kernel-metrics.js";
import { withViewerCaller } from "../ui/viewer-binding.js";
import { codeForStatus, redactPath } from "./error.filter.js";
import { isWebSocketUpgrade } from "./upgrades.js";

/**
 * The origin of the `Request` a route's handler gets, in both tiers (the isolated child uses the
 * same): never the client's `Host`, so an absolute link built from `req.url` cannot be steered.
 */
export const ROUTE_REQUEST_ORIGIN = "https://extension.invalid";

/** Every extension route lives under this prefix (`ctx.http.route` adds `/plugins/<name>`). */
export const PLUGIN_PREFIX = "/plugins/";
/** The one Fastify route every extension request is dispatched through. */
export const PLUGIN_DISPATCH_ROUTE = "/plugins/*";

/** The limits of one streamed response or socket (`RouteAccessResolver.streamLimits`). */
export interface StreamLimits {
  /** Its slot: route and caller. */
  key: string;
  concurrent: number;
  streamSeconds: number;
  /** A socket's largest message and messages per second, each way. */
  messageBytes: number;
  messagesPerSecond: number;
}

/**
 * Resolves the caller of an extension route from its declared access (`PluginRouteAccess`), run
 * in the plugin scope's `onRequest` hook: throws an `ApiError` on refusal, never reads the body.
 * `reply` only takes headers (a 429's `retry-after`).
 */
export interface RouteAccessResolver {
  /**
   * The limits of a streamed response or socket for a verified caller (plan task 3.2b): its slot
   * key and concurrency (per replica), and its longest life. Absent: streams are unbounded (tests).
   */
  streamLimits?(route: Route, caller: RouteCaller, ip: string): StreamLimits;
  resolve(
    route: Route,
    req: FastifyRequest,
    reply: FastifyReply,
    params: Record<string, string>,
  ): Promise<RouteCaller>;
}

/**
 * The live source of extension routes (C17): routes change as extension instances are revoked /
 * replaced, and the route table is rebuilt when `revision()` changes.
 * `unavailable(plugin)`: the extension belongs to this deployment but is not in the registry right
 * now (revoked / pending approval / failed to load), and its `/plugins/<plugin>/*` all answer 503
 * `extension.unavailable` (the routes stay mounted and only gate).
 */
export interface PluginRouteTable {
  routes(): Route[];
  draining?(route: Route): boolean;
  revision(): number;
  unavailable(plugin: string): boolean | Promise<boolean>;
  isolationBlock?(plugin: string): Promise<boolean>;
  /**
   * Notified when an extension's routes change: its instance activated, replaced or removed
   * (`instance`, also when `change` is absent), or its current instance withdrew registrations
   * whose permission was revoked (`registrations`). The dispatcher then refreshes that
   * extension's in-progress requests (`refresh`). Returns the unsubscribe function.
   */
  onChange?(listener: (plugin: string, change?: RouteChange) => void): () => void;
}

/** What changed for an extension's routes (see {@link PluginRouteTable.onChange}). */
export type RouteChange = "instance" | "registrations";

/** 固定的路由列表（测试与只挂一次的调用方）：版本不变、没有不可用的插件。 */
export function staticRouteTable(routes: Route[]): PluginRouteTable {
  return { routes: () => routes, revision: () => 0, unavailable: () => false };
}

/** 路径里的插件名（`/plugins/<name>/...` 的 `<name>`）；不在插件前缀下返回 undefined。 */
export function pluginOfPath(path: string): string | undefined {
  if (!path.startsWith(PLUGIN_PREFIX)) return undefined;
  const name = path.slice(PLUGIN_PREFIX.length).split("/", 1)[0];
  return name === undefined || name === "" ? undefined : name;
}

/**
 * Registers `/plugins/*` in its own encapsulated scope and hands each request to the extension handler
 * as a Web `Request`: the scope removes the default parsers and takes every content type as a raw
 * Buffer, so the body the extension gets is the bytes the client sent.
 * Before the body is read (the scope's `onRequest` hook), in this order:
 * - the extension belongs to this deployment but is not in the registry (revoked and so on) -> 503
 *   `extension.unavailable` (its routes are gone, so their access is unknown);
 *   The gate reads the plugin segment decoded (the router decodes too); a malformed escape -> 400
 *   `validation_failed`;
 * - not mounted or no match -> 404 `not_found`; HEAD without its own route uses the GET record
 *   (its access and params) and answers with no body; a `public` / `embed` record matching the
 *   org mount `/plugins/<plugin>/orgs[/...]` (decoded) counts as no match;
 * - the matched record's access is resolved by `access` (authentication, authorization, effective
 *   config, the public write throttle, see extensions/routes/auth.ts): an `ApiError` answers its
 *   status and envelope, any other failure is logged and answers 500 `internal`. A refusal never
 *   reaches the handler. The match and the caller are kept per request (a WeakMap entry).
 * Then the handler stage:
 * - the handler gets `(webReq, caller)`; the Web request carries no kernel credential (`cap_at` /
 *   `cap_rt` cookies and an `Authorization` header with a `cap_pat_` / `cap_svc_` token are
 *   removed; an embed token stays);
 * - a request whose route record stopped being served while its body was read (the extension
 *   was replaced or removed, or the route withdrawn) answers 503 `extension.unavailable` and
 *   never reaches the handler;
 * - when an extension's routes change (the route source's `onChange`), `refresh(plugin, change)`
 *   handles the in-progress requests whose route record the table no longer serves:
 *   - `instance` (revoked, replaced; its records are all gone): their `req.signal` is aborted,
 *     and a handler that still returns has its response sent as usual;
 *   - `registrations` (a route's permission revoked while the instance stays, plan task 1.5c):
 *     only the withdrawn route's requests are aborted and their connection closed, whether or
 *     not the handler honours the signal, and a handler returning afterwards gets 503
 *     `extension.unavailable` instead of its response. The extension's other requests keep
 *     running;
 * - a `Request` that cannot be built (e.g. a malformed Host) -> 400 `validation_failed`, not
 *   logged as an error;
 * - `req.signal` aborts only when the client disconnects before the response is written (not on
 *   normal completion); long-lived handlers use it to unsubscribe;
 * - a throwing handler is logged (path redacted with `redactPath`) and returns 500 `internal` (the
 *   error message is not echoed), except a `model.hook_denied` `ApiError` that escaped from
 *   `ctx.models.embed` (an organization policy hook denied the call, spec B §5.4): a deliberate
 *   outcome, not a failure, so it answers 403 `model.hook_denied` with a generic message (the
 *   policy extension's name and reason are not echoed: the route's caller, possibly anonymous, is
 *   not the org admin who configured the policy).
 * - Fastify's own errors (a body over 1 MiB and so on) are mapped to the error envelope by the
 *   scope's error handler: 4xx by the common error code table (413 `payload_too_large`, 415
 *   `unsupported_media_type` and so on), 5xx are logged and return `internal`.
 * - Shutdown: the returned `abortAll()` aborts the `req.signal` of every in-progress request (the
 *   extension's SSE and other long connections wind down by it without using the http shutdown
 *   budget); requests arriving afterwards start with an aborted `req.signal`. In-progress
 *   AbortControllers are held only for the request's lifetime.
 *   So extension handlers either finish quickly or tolerate the abort (see
 *   .agents/skills/writing-extensions "Extension route matching semantics").
 * Must be called before Nest `app.init()`.
 */
export async function registerPluginDispatch(
  fastify: FastifyInstance,
  getTable: () => PluginRouteTable | undefined,
  log: Logger,
  access: RouteAccessResolver,
): Promise<{
  preservedSockets(): Set<Socket>;
  abortAll(preserveDraining?: boolean): void;
  refresh(plugin: string, change: RouteChange): void;
}> {
  /**
   * In-progress request -> its route record and response (all aborted at shutdown; those of
   * routes no longer served when an extension's routes change).
   */
  const inFlight = new Map<AbortController, Flight>();
  /** Open streamed responses per route and caller on this replica (plan task 3.2b). */
  const slots = new RouteSlots();
  let stopping = false;
  // the route table, cached per route source revision (rebuilt when an extension is revoked / replaced)
  let cached:
    | { table: PluginRouteTable; revision: number; router: PluginRouter; served: Set<Route> }
    | undefined;
  const current = (table: PluginRouteTable) => {
    const revision = table.revision();
    if (!cached || cached.table !== table || cached.revision !== revision) {
      const routes = table.routes();
      cached = { table, revision, router: createPluginRouter(routes), served: new Set(routes) };
    }
    return cached;
  };
  const routerOf = (table: PluginRouteTable): PluginRouter => current(table).router;
  /** Whether the table still serves this route record (not replaced, removed or withdrawn). */
  const servesNow = (route: Route): boolean => {
    const table = getTable();
    return table !== undefined && current(table).served.has(route);
  };
  /** What `onRequest` established for a request the handler stage may serve. */
  const resolved = new WeakMap<
    FastifyRequest,
    {
      route: Route;
      caller: RouteCaller;
      params: Record<string, string>;
      /** When `onRequest` saw the request (`performance.now()`): a unary route's budget starts here. */
      receivedAt: number;
      /** A WebSocket upgrade's validated input and slot, taken before the upgrade. */
      upgrade?: { input: RouteInput; held: Held | undefined };
    }
  >();

  /**
   * Takes a slot of the route and caller on this replica for a stream or socket: "full" over the
   * limit, undefined without limits (tests). Its life is the shorter of the route's longest life
   * and an embed token's expiry.
   */
  const hold = (route: Route, caller: RouteCaller, ip: string): Held | "full" | undefined => {
    const limits = access.streamLimits?.(route, caller, ip);
    if (!limits) return undefined;
    const release = slots.acquire(limits.key, limits.concurrent);
    if (!release) return "full";
    const expiry = "exp" in caller && typeof caller.exp === "number" ? caller.exp * 1000 : Infinity;
    const lifeMs = Math.max(0, Math.min(limits.streamSeconds * 1000, expiry - Date.now()));
    return { release, lifeMs, limits };
  };
  const tooManyStreams = (reply: FastifyReply, route: Route) => {
    recordRouteRejection(route.plugin, routeKey(route.declaration), "concurrency");
    return reply
      .code(429)
      .send(errorBody("rate_limited", "Too many open streams on this route; try again later"));
  };
  /** Runs `fn` after `ms`; an unbounded life sets no timer (setTimeout treats Infinity as 1). */
  const deadline = (ms: number, fn: () => void) =>
    Number.isFinite(ms) ? setTimeout(fn, ms) : undefined;

  /** The org scope of everything a handler runs (RLS spec §5.1). */
  const bindCaller = (caller: RouteCaller) => {
    // its caller's org, platform for a super admin's embed, none for a public route until the
    // extension acts for an org
    if ("orgId" in caller && caller.orgId) bindRequestScope({ kind: "org", orgId: caller.orgId });
    else if (caller.access === "embed" && caller.scope === "platform") {
      bindRequestScope({ kind: "platform", reason: "super admin embed route" });
    }
  };

  /** The validated input of a request (an `ApiError` on a validation failure). */
  const inputOf = (req: FastifyRequest, route: Route, params: Record<string, string>) => {
    const search = req.url.includes("?") ? req.url.slice(req.url.indexOf("?")) : "";
    // the org mount's `:orgId` is the kernel's, not the route's: handlers trust `caller.orgId`
    const { orgId: _mount, ...own } = params;
    const routeParams = route.access === "member" || route.access === "admin" ? own : params;
    const body = Buffer.isBuffer(req.body) ? req.body : undefined;
    return routeInput(
      routeKey(route.declaration),
      route.declaration,
      req.method,
      routeParams,
      search,
      body,
    );
  };

  const unavailable = async (reply: FastifyReply, plugin: string, fallback: string) => {
    const isolation = await getTable()
      ?.isolationBlock?.(plugin)
      .catch(() => false);
    return reply
      .code(503)
      .send(
        errorBody("extension.unavailable", isolation ? ISOLATION_UNAVAILABLE_MESSAGE : fallback),
      );
  };

  const authorize = async (req: FastifyRequest, reply: FastifyReply) => {
    const receivedAt = performance.now();
    const path = req.url.split("?")[0] as string;
    // the router matches decoded paths (`/plugins/%70/x` is `/plugins/p/x`), so the gate and the
    // org-mount guard read them decoded too; a malformed escape matches nothing
    const decoded = safeDecode(path);
    const rawPlugin = pluginOfPath(path);
    const plugin = rawPlugin === undefined ? undefined : safeDecode(rawPlugin);
    if (
      decoded === undefined ||
      (rawPlugin !== undefined && plugin === undefined) ||
      pathEscapes(path, decoded)
    ) {
      return reply.code(400).send(errorBody("validation_failed", "Malformed request"));
    }
    const table = getTable();
    if (table && plugin !== undefined && (await table.unavailable(plugin))) {
      return unavailable(reply, plugin, `Extension ${plugin} is not available right now`);
    }
    const match = table ? routerOf(table).find(req.method, path) : undefined;
    if (!match || catchesOrgMount(match.route, decoded)) {
      return reply.code(404).send(errorBody("not_found", `Route ${req.method} ${path} not found`));
    }
    // a `websocket` route takes only WebSocket upgrades, and only it takes them
    const upgrade = isWebSocketUpgrade(req);
    if (upgrade && stopping) {
      return reply
        .code(503)
        .send(errorBody("extension.unavailable", "This replica is shutting down; reconnect"));
    }
    if (upgrade !== (match.route.declaration.response === "websocket")) {
      return upgrade
        ? reply
            .code(404)
            .send(errorBody("not_found", "This path does not accept a protocol upgrade"))
        : reply
            .code(426)
            .send(
              errorBody(
                "extension.upgrade_required",
                `Route ${req.method} ${path} takes only WebSocket upgrades`,
              ),
            );
    }
    let caller: RouteCaller;
    try {
      caller = await access.resolve(match.route, req, reply, match.params);
    } catch (err) {
      if (err instanceof ApiError) {
        return reply.code(err.status).send(errorBody(err.code, err.message, err.details));
      }
      log.error("plugin route access failed", { method: req.method, path: redactPath(path), err });
      return reply.code(500).send(errorBody("internal", "Internal error"));
    }
    if (!upgrade) {
      resolved.set(req, { route: match.route, caller, params: match.params, receivedAt });
      return;
    }
    // a WebSocket upgrade: everything a client can be refused for is answered over HTTP, before
    // the upgrade (bound, valid input, a free slot)
    if (!match.route.socket) {
      return reply
        .code(501)
        .send(
          errorBody(
            "extension.route_unbound",
            `Route ${req.method} ${path} is declared but not served by the extension`,
          ),
        );
    }
    let input: RouteInput;
    try {
      input = inputOf(req, match.route, match.params);
    } catch (err) {
      if (err instanceof ApiError) {
        return reply.code(err.status).send(errorBody(err.code, err.message));
      }
      throw err;
    }
    const held = hold(match.route, caller, req.ip);
    if (held === "full") return tooManyStreams(reply, match.route);
    // released when the socket closes, also when the upgrade never completes
    if (held) req.raw.socket?.once("close", held.release);
    resolved.set(req, {
      route: match.route,
      caller,
      params: match.params,
      receivedAt,
      upgrade: { input, held },
    });
  };

  const holdStreamLease = (
    route: Route,
    caller: RouteCaller,
    req: FastifyRequest,
    reply: FastifyReply,
    ac: AbortController,
  ): boolean => {
    // A streamed response holds a slot of its route and caller on this replica while it is open,
    // and ends at its longest life (or an embed token's expiry), whatever the handler does
    if (route.declaration.response !== "stream") return true;
    const held = hold(route, caller, req.ip);
    if (held === "full") {
      tooManyStreams(reply, route);
      return false;
    }
    if (held) {
      const timer = deadline(held.lifeMs, () => {
        ac.abort();
        reply.raw.destroy();
      });
      reply.raw.once("close", () => {
        clearTimeout(timer);
        held.release();
      });
    }
    return true;
  };

  const handleRouteError = (
    err: unknown,
    route: Route,
    req: FastifyRequest,
    reply: FastifyReply,
    path: string,
  ) => {
    if (
      err instanceof ExtensionDrainingError ||
      (err instanceof IsolatedRpcError && err.code === "draining")
    )
      return unavailable(reply, route.plugin, "This extension is draining");
    if (err instanceof ApiError && err.code === "model.hook_denied") {
      log.warn("plugin handler refused: a policy hook denied its model call", {
        method: req.method,
        path: redactPath(path),
      });
      return reply
        .code(ERROR_CODES["model.hook_denied"])
        .send(errorBody(err.code, "An organization policy denied this model call"));
    }
    log.error("plugin handler failed", { method: req.method, path: redactPath(path), err });
    return reply.code(500).send(errorBody("internal", "Internal error"));
  };

  const sendPolicedResponse = async (
    req: FastifyRequest,
    reply: FastifyReply,
    out: PolicedResponse,
  ) => {
    reply.code(out.status);
    const grouped = new Map<string, string[]>();
    for (const [name, value] of out.headers)
      grouped.set(name, [...(grouped.get(name) ?? []), value]);
    for (const [name, values] of grouped) {
      reply.header(name, values.length === 1 ? values[0] : values);
    }
    if (out.body === null) return reply.send();
    if (req.method === "HEAD") {
      if (!(out.body instanceof Uint8Array)) await out.body.cancel().catch(() => {});
      return reply.send();
    }
    if (out.body instanceof Uint8Array) return reply.send(Buffer.from(out.body));
    return reply.send(Readable.fromWeb(out.body as NodeReadableStream<Uint8Array>));
  };

  const handler = async (req: FastifyRequest, reply: FastifyReply) => {
    const path = req.url.split("?")[0] as string;
    const entry = resolved.get(req);
    // onRequest answered every request it did not resolve; this is only a guard
    if (!entry) return reply.code(500).send(errorBody("internal", "Internal error"));
    const { route, caller, params, receivedAt } = entry;
    // the route stopped being served while the body was read (onRequest matched it before)
    if (!servesNow(route)) {
      return unavailable(reply, route.plugin, `Route ${req.method} ${path} is not available now`);
    }
    bindCaller(caller);
    // Abort `req.signal` only when the connection closes before the response is written (the
    // client disconnected): long-lived handlers (SSE) unsubscribe on it. A close after a finished
    // response does not abort (writableFinished is true).
    const ac = new AbortController();
    const flight: Flight = {
      transport: req.raw.socket,
      route,
      withdrawn: false,
      end: () => reply.raw.destroy(),
    };
    inFlight.set(ac, flight);
    if (stopping) ac.abort();
    reply.raw.once("close", () => {
      inFlight.delete(ac);
      if (!reply.raw.writableFinished) ac.abort();
    });
    const routeHandler = route.handler;
    if (!routeHandler) {
      return reply
        .code(501)
        .send(
          errorBody(
            "extension.route_unbound",
            `Route ${req.method} ${path} is declared but not served by the extension`,
          ),
        );
    }
    if (!holdStreamLease(route, caller, req, reply, ac)) return reply;
    let input: RouteInput;
    try {
      input = inputOf(req, route, params);
    } catch (err) {
      if (err instanceof ApiError) {
        return reply.code(err.status).send(errorBody(err.code, err.message));
      }
      throw err;
    }
    let webReq: Request;
    try {
      webReq = toWebRequest(req, route, ac.signal);
    } catch {
      return reply.code(400).send(errorBody("validation_failed", "Malformed request"));
    }
    let res: Response;
    try {
      // a unary route's device access budget counts from receipt, the body read included
      const unary =
        route.declaration.response !== "stream" && route.declaration.response !== "websocket";
      res = await withViewerCaller(caller, async () => routeHandler(webReq, caller, input), {
        ...(unary && { deadline: receivedAt + DEVICE_ACCESS_ROUTE_BUDGET_MS }),
        signal: ac.signal,
      });
    } catch (err) {
      return handleRouteError(err, route, req, reply, path);
    }
    // its route stopped being served while the handler ran: the response is not passed on
    if (flight.withdrawn) {
      await res.body?.cancel().catch(() => {});
      return reply
        .code(503)
        .send(
          errorBody("extension.unavailable", `Route ${req.method} ${path} is not available now`),
        );
    }
    let out: PolicedResponse;
    try {
      out = await policeResponse(res, route.plugin, route.declaration, path);
    } catch (err) {
      if (!(err instanceof ResponsePolicyError)) throw err;
      log.warn("plugin route response refused", {
        method: req.method,
        path: redactPath(path),
        reason: err.message,
      });
      return reply.code(502).send(errorBody("extension.bad_response", err.message));
    }
    return sendPolicedResponse(req, reply, out);
  };

  /** An accepted WebSocket upgrade of a `websocket` route (`onRequest` resolved it). */
  const socketHandler = async (ws: WebSocket, req: FastifyRequest) => {
    const entry = resolved.get(req);
    const bound = entry?.route.socket;
    if (!entry?.upgrade || !bound) {
      ws.close(ROUTE_SOCKET_CLOSE.internal, "internal error");
      return;
    }
    const { route, caller, upgrade } = entry;
    const { held, input } = upgrade;
    const { socket, end } = createRouteSocket(
      ws,
      held?.limits ?? { messageBytes: HTTP_REQUEST_BYTES_MAX, messagesPerSecond: Infinity },
    );
    const ac = new AbortController();
    const flight: Flight = {
      transport: req.raw.socket,
      route,
      withdrawn: false,
      end: () => end(ROUTE_SOCKET_CLOSE.policy, "route no longer served"),
    };
    inFlight.set(ac, flight);
    // shutdown is 1001; a route no longer served (revoked, replaced, withdrawn) is 1008
    ac.signal.addEventListener("abort", () =>
      stopping
        ? end(ROUTE_SOCKET_CLOSE.goingAway, "going away")
        : end(ROUTE_SOCKET_CLOSE.policy, "route no longer served"),
    );
    const timer = deadline(held?.lifeMs ?? Infinity, () =>
      end(ROUTE_SOCKET_CLOSE.goingAway, "stream life over"),
    );
    socket.signal.addEventListener("abort", () => {
      inFlight.delete(ac);
      clearTimeout(timer);
      held?.release();
    });
    // the route stopped being served during the upgrade, or the kernel is stopping
    if (stopping || !servesNow(route)) {
      ac.abort();
      return;
    }
    bindCaller(caller);
    const path = req.url.split("?")[0] as string;
    let webReq: Request;
    try {
      webReq = toWebRequest(req, route, socket.signal);
    } catch {
      end(ROUTE_SOCKET_CLOSE.policy, "malformed request");
      return;
    }
    try {
      await bound(socket, webReq, caller, input);
    } catch (err) {
      log.error("plugin socket handler failed", { path: redactPath(path), err });
      end(ROUTE_SOCKET_CLOSE.internal, "handler failed");
    }
  };

  await fastify.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser("*", { parseAs: "buffer" }, (_req, body, done) => done(null, body));
    scope.setErrorHandler((err: FastifyError, req, reply) => {
      const status = typeof err.statusCode === "number" ? err.statusCode : 500;
      if (status >= 400 && status < 500) {
        return reply.code(status).send(errorBody(codeForStatus(status), err.message));
      }
      log.error("plugin request failed", { method: req.method, path: redactPath(req.url), err });
      return reply.code(status >= 500 ? status : 500).send(errorBody("internal", "Internal error"));
    });
    // the gate, the match and the access check run before the body is read
    scope.addHook("onRequest", authorize);
    // GET also takes WebSocket upgrades (the parent is the server's WebSocket scope); HEAD comes
    // with GET
    scope.route({
      method: scope.supportedMethods.filter((m) => m !== "GET" && m !== "HEAD"),
      url: PLUGIN_DISPATCH_ROUTE,
      handler,
    });
    scope.route({ method: "GET", url: PLUGIN_DISPATCH_ROUTE, handler, wsHandler: socketHandler });
  });
  return {
    preservedSockets() {
      return new Set(
        [...inFlight.values()]
          .filter((f) => getTable()?.draining?.(f.route))
          .map((f) => f.transport),
      );
    },
    abortAll(preserveDraining = false) {
      stopping = true;
      for (const [ac, f] of [...inFlight]) {
        if (preserveDraining && getTable()?.draining?.(f.route)) continue;
        ac.abort();
      }
    },
    refresh(plugin, change) {
      for (const [ac, f] of [...inFlight]) {
        if (f.route.plugin !== plugin || servesNow(f.route)) continue;
        if (change === "instance" && getTable()?.draining?.(f.route)) continue;
        ac.abort();
        // a revoked or replaced instance: a unary request ends with its handler, but a stream or
        // socket is ended now, whatever its handler does with the signal (#1852 L5)
        const response = f.route.declaration.response;
        if (change !== "registrations" && response !== "stream" && response !== "websocket") {
          continue;
        }
        // the request ends here, its connection closed even if the handler ignores the signal,
        // and a late result is not passed on
        f.withdrawn = true;
        f.end();
      }
    },
  };
}

/** A slot a stream or socket holds while open, its longest life and its limits. */
interface Held {
  release(): void;
  lifeMs: number;
  limits: StreamLimits;
}

/** An in-progress extension request as the dispatcher tracks it. */
interface Flight {
  transport: Socket;
  route: Route;
  /** Ends it at once when its route is withdrawn (destroys the response, closes the socket). */
  end(): void;
  /** Its route was withdrawn (`refresh` with `registrations`): a late result is not passed on. */
  withdrawn: boolean;
}

/** `decodeURIComponent`, or undefined for a malformed escape. */
function safeDecode(s: string): string | undefined {
  try {
    return decodeURIComponent(s);
  } catch {
    return undefined;
  }
}

/**
 * Defence in depth: `/plugins/<plugin>/orgs[/...]` belongs to the org mount of `member` / `admin`
 * routes (the SDK keeps every declared path out of `/orgs/`), so a `public` / `embed` record
 * that matches it anyway (a `/*` or `/:a/:b/...` pattern) is treated as no match.
 */
function catchesOrgMount(route: Route, decodedPath: string): boolean {
  if (route.access === "member" || route.access === "admin") return false;
  const mount = `${PLUGIN_PREFIX}${route.plugin}/orgs`;
  return decodedPath === mount || decodedPath.startsWith(`${mount}/`);
}

const KERNEL_COOKIES: ReadonlySet<string> = new Set([ACCESS_COOKIE, REFRESH_COOKIE]);

/**
 * Removes the kernel session cookies (`cap_at` / `cap_rt`) from a Cookie header: with them an
 * extension handler could call the kernel API as the user. Returns undefined when nothing is left
 * (no Cookie header is passed on).
 */
export function stripKernelCookies(cookie: string): string | undefined {
  const kept = cookie
    .split(";")
    .map((p) => p.trim())
    .filter((p) => p !== "" && !KERNEL_COOKIES.has(p.split("=", 1)[0]?.trim() ?? ""));
  return kept.length > 0 ? kept.join("; ") : undefined;
}

/**
 * A kernel API token anywhere in an Authorization value (`Bearer cap_pat_…`, a bare token, a quoted
 * or comma / `=` separated one, ...): matched as a substring, never by its position.
 */
const KERNEL_TOKEN_RE = /cap_(pat|svc)_/i;

/**
 * An `Authorization` header value as the extension handler may see it: undefined (dropped) when it
 * carries a kernel API token (`cap_pat_` / `cap_svc_`), which would let the extension call the
 * kernel API as its owner; anything else (an embed token, a webhook signature) is kept.
 */
export function stripKernelAuthorization(value: string): string | undefined {
  return KERNEL_TOKEN_RE.test(value) ? undefined : value;
}

/**
 * The Web `Request` a route's handler gets: the method, URL and raw body, with only the request
 * headers the route may receive (`forwardedRequestHeaders`: the default set plus its declared
 * ones; never cookies, `authorization` or other privileged headers), on the fixed origin
 * {@link ROUTE_REQUEST_ORIGIN}, never the client's `Host`. `signal` aborts when the
 * client disconnects before the response is written.
 */
function toWebRequest(req: FastifyRequest, route: Route, signal: AbortSignal): Request {
  const headers = forwardedRequestHeaders(route.declaration, req.headers);
  const hasBody = req.method !== "GET" && req.method !== "HEAD" && Buffer.isBuffer(req.body);
  // a fixed origin: the client's Host never reaches the handler's URL (links built from it)
  return new Request(`${ROUTE_REQUEST_ORIGIN}${req.url}`, {
    method: req.method,
    headers,
    signal,
    ...(hasBody && { body: req.body as Buffer }),
  });
}
