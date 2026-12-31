import type { FastifyInstance, FastifyRequest } from "fastify";
import type WebSocket from "ws";
import { isWebSocketUpgrade, UpgradeServer, upgradeHandler } from "../http/upgrades.js";
import { type acceptReadHop, READ_HOP_BYTES } from "./session-read-channel.js";

export const READ_PATH = "/internal/local-session-read";
type Admission = NonNullable<ReturnType<typeof acceptReadHop>>;
export type ReadEndpoint = {
  admit(header: string, localPort?: number): Promise<Admission | undefined>;
  accept(socket: WebSocket, admission: Admission): void;
};

function header(req: FastifyRequest) {
  const headers = req.raw.headersDistinct;
  if (
    !isWebSocketUpgrade(req) ||
    req.raw.url !== READ_PATH ||
    headers.origin ||
    headers.cookie ||
    headers["sec-websocket-extensions"] ||
    headers["sec-websocket-protocol"] ||
    headers.authorization?.length !== 1
  )
    return;
  return /^CapybaraRead ([A-Za-z0-9_-]{1,512})$/.exec(headers.authorization[0] ?? "")?.[1];
}

export function registerReadRoute(scope: FastifyInstance, endpoint: ReadEndpoint) {
  const server = new UpgradeServer(scope, READ_HOP_BYTES);
  const accepted = new WeakMap<FastifyRequest, Admission>();
  scope.get(
    READ_PATH,
    {
      preValidation: async (req, reply) => {
        const token = header(req);
        const admission = token && (await endpoint.admit(token, req.socket.localPort));
        if (!admission) return reply.code(404).send();
        accepted.set(req, admission);
      },
    },
    upgradeHandler(server, (socket, req) => {
      const admission = accepted.get(req);
      accepted.delete(req);
      if (!admission) return socket.terminate();
      endpoint.accept(socket, admission);
    }),
  );
}
