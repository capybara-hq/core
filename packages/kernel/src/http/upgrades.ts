import websocket from "@fastify/websocket";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { errorBody } from "../errors.js";

/** The comma-separated tokens of a header, lowercased. */
function tokens(v: string | string[] | undefined): string[] {
  return [v ?? []]
    .flat()
    .flatMap((x) => x.split(","))
    .map((t) => t.trim().toLowerCase());
}

/**
 * A request Node handed to the server's `upgrade` listeners (`Connection: upgrade` and an
 * `Upgrade` header, any protocol): its socket belongs to no HTTP connection any more.
 */
export function viaUpgrade(req: FastifyRequest): boolean {
  return req.headers.upgrade !== undefined && tokens(req.headers.connection).includes("upgrade");
}

/**
 * A WebSocket upgrade: `Upgrade` lists `websocket` and `Connection` lists `upgrade` (both
 * case-insensitive). Other upgrades (`h2c`, …) are ordinary requests here.
 */
export function isWebSocketUpgrade(req: FastifyRequest): boolean {
  return viaUpgrade(req) && tokens(req.headers.upgrade).includes("websocket");
}

export interface WebSocketScopeOptions {
  /**
   * The largest message `ws` accepts on any socket of the server (a larger one closes the socket
   * with 1009). Each route that needs a lower limit checks its own messages.
   */
  maxPayload: number;
  /** Whether the matched route (`req.routeOptions.url`) may take a WebSocket upgrade. */
  accepts(routeUrl: string): boolean;
}

/**
 * The server's one WebSocket scope. `@fastify/websocket` serves one `upgrade` listener per
 * server and sends every upgrade request through the Fastify router, but only the routes of the
 * scope it is registered in (and its descendants) know how to upgrade: so it is registered once,
 * here, and every route that takes upgrades (the gateway role's device routes, the extension
 * routes of the api role) is registered inside `register`'s scope.
 *
 * The root hooks keep an upgrade from reaching any other route: a WebSocket upgrade to a route
 * `opts.accepts` refuses is answered 404 and its socket closed once answered (Node would have
 * dropped it without a listener). Other upgrades (`h2c`) reach their route as ordinary requests;
 * their socket, which no HTTP connection owns any more, is closed once answered as well (the
 * upgrade is declined). Must be called before Nest `app.init()`, on the root instance.
 */
export async function registerWebSocketScope(
  fastify: FastifyInstance,
  opts: WebSocketScopeOptions,
  register: (scope: FastifyInstance) => Promise<void>,
): Promise<void> {
  fastify.addHook("onRequest", async (req, reply) => {
    if (!isWebSocketUpgrade(req) || opts.accepts(req.routeOptions.url ?? "")) return;
    return reply
      .code(404)
      .send(errorBody("not_found", "This path does not accept a protocol upgrade"));
  });
  fastify.addHook("onResponse", async (req) => {
    if (viaUpgrade(req)) req.raw.socket?.destroy();
  });
  await fastify.register(async (scope) => {
    await scope.register(websocket, { options: { maxPayload: opts.maxPayload } });
    await register(scope);
  });
}
