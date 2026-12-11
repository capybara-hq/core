import type { IncomingMessage } from "node:http";
import websocket from "@fastify/websocket";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { type WebSocket, WebSocketServer } from "ws";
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

/**
 * The bytes Node read past the headers of each upgrade request (the `head` of the `upgrade`
 * event), recorded by a listener that runs before `@fastify/websocket`'s, for the routes that
 * upgrade on their own server ({@link UpgradeServer}).
 */
const upgradeHeads = new WeakMap<IncomingMessage, Buffer>();
const recording = new WeakSet<object>();

export interface WebSocketScopeOptions {
  /**
   * The largest message `ws` accepts on the extension routes' sockets (`extensionHost.routes`
   * `messageBytes` at start, at most 1 MiB): a larger one closes the socket with 1009 before
   * the kernel buffers it. Each route socket also checks its own, lower, hot limit.
   */
  maxPayload: number;
  /** Whether the matched route (`req.routeOptions.url`) may take a WebSocket upgrade. */
  accepts(routeUrl: string): boolean;
}

/**
 * The server's WebSocket upgrades. `@fastify/websocket` serves one `upgrade` listener per server
 * and sends every upgrade request through the Fastify router, but only the routes of the scope it
 * is registered in (and its descendants) upgrade through it, all under one `maxPayload`: so it is
 * registered once, here, for the extension routes (`register`'s scope), with their message limit.
 * Routes with another limit (the gateway's device routes, up to `devices.dialIn.maxFrameBytes`)
 * are registered outside that scope and upgrade on their own {@link UpgradeServer}.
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
  if (!recording.has(fastify.server)) {
    recording.add(fastify.server);
    fastify.server.prependListener("upgrade", (req: IncomingMessage, _socket, head: Buffer) => {
      upgradeHeads.set(req, head);
    });
  }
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

/**
 * A `ws` server of its own for routes outside the extension routes' WebSocket scope (its own
 * `maxPayload`), registered with {@link upgradeRoute} outside that scope. Its sockets close at
 * the server's `close` (`preClose`), as `@fastify/websocket`'s do.
 */
export class UpgradeServer {
  private readonly wss: WebSocketServer;

  constructor(fastify: FastifyInstance, maxPayload: number) {
    this.wss = new WebSocketServer({ noServer: true, maxPayload });
    fastify.addHook("preClose", (done) => {
      for (const client of this.wss.clients) client.close(1001, "server closing");
      this.wss.close(() => done());
    });
  }

  /** Completes the upgrade of `req` (its hooks passed) and hands the socket to `use`. */
  accept(req: FastifyRequest, reply: FastifyReply, use: (socket: WebSocket) => void): void {
    reply.hijack();
    const head = upgradeHeads.get(req.raw) ?? Buffer.alloc(0);
    this.wss.handleUpgrade(req.raw, req.raw.socket, head, (socket) => {
      socket.on("error", () => socket.terminate());
      use(socket);
    });
  }
}

/**
 * The handler of a GET route that takes only WebSocket upgrades, on `server` (a plain request is
 * 404, as on a `@fastify/websocket` route): the route's `preValidation` runs before the upgrade,
 * `use` after it. Registered as `scope.get(PATH, { preValidation }, upgradeHandler(server, use))`.
 */
export function upgradeHandler(
  server: UpgradeServer,
  use: (socket: WebSocket, req: FastifyRequest) => void,
): (req: FastifyRequest, reply: FastifyReply) => Promise<unknown> {
  return async (req, reply) => {
    if (!isWebSocketUpgrade(req)) {
      return reply.code(404).send(errorBody("not_found", "This route takes WebSocket upgrades"));
    }
    server.accept(req, reply, (socket) => use(socket, req));
  };
}
