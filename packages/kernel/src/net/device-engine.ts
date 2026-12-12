import { Agent, type IncomingMessage, request } from "node:http";
import type { Socket } from "node:net";
import { z } from "zod";
import type { LinkedSignal } from "../linked-signal.js";

import type { DeviceEngine, EngineOperation } from "./device-engine-policy.js";
import { NetDeniedError } from "./public-address.js";

// Each phase starts a fresh bounded deadline. The caller, instance and lease
// remain linked across all phases, even while a pull is making progress.
export const ENGINE_DEADLINES_MS = {
  identity: 10_000,
  operation: 60_000,
  imagePull: 15 * 60_000,
  unread: 60_000,
} as const;

// Only the test harness supplies a direct connection to a single fake backend.
// Neither an operator setting nor a keep-alive socket to a proxy establishes this
// property. Production stays closed pending a separately reviewed identity protocol.
export interface FakeEngineBinding {
  direct(endpoint: string, signal: AbortSignal): Promise<Socket>;
  isolationId(signal: AbortSignal): Promise<string | undefined>;
}

export function engineDenied() {
  return new NetDeniedError(
    "net.private_address",
    "device-engine",
    "Device Engine access refused. Check the named grant, operation and verified backend identity.",
  );
}

type Reply = { status: number; bytes: Buffer; socket?: Socket };
const ID = z.string().regex(/^[a-zA-Z0-9:_-]{1,128}$/);
const MAX = 4 * 1024 * 1024;
function single(res: IncomingMessage, key: string) {
  const values = res.headersDistinct[key];
  if (values && values.length !== 1) throw engineDenied();
  return values?.[0]?.toLowerCase();
}

function exchange(
  agent: Agent,
  signal: AbortSignal,
  method: string,
  path: string,
  body?: string,
  upgrade = false,
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request({
      agent,
      host: "device-engine",
      method,
      path,
      signal,
      maxHeaderSize: 16384,
      headers: {
        ...(body !== undefined && {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
        }),
        ...(upgrade && { Connection: "Upgrade", Upgrade: "tcp" }),
      },
    });
    req.on("error", reject);
    req.on("information", () => req.destroy(engineDenied()));
    req.on("upgrade", (res, socket, head) => {
      try {
        if (
          !upgrade ||
          res.httpVersion !== "1.1" ||
          res.statusCode !== 101 ||
          single(res, "upgrade") !== "tcp" ||
          single(res, "connection") !== "upgrade" ||
          res.headers["content-length"] !== undefined ||
          res.headers["transfer-encoding"] !== undefined ||
          res.headers["content-encoding"] !== undefined
        )
          throw engineDenied();
        if (head.length) socket.unshift(head);
        resolve({ status: 101, bytes: Buffer.alloc(0), socket });
      } catch {
        socket.destroy();
        reject(engineDenied());
      }
    });
    req.on("response", (res) => {
      const chunks: Buffer[] = [];
      let length = 0;
      res.on("error", reject);
      try {
        const status = res.statusCode ?? 0;
        if (
          res.httpVersion !== "1.1" ||
          status < 200 ||
          status > 599 ||
          (status >= 300 && status < 400 && status !== 304) ||
          res.headers.upgrade ||
          res.headers["content-encoding"] ||
          res.headers.location ||
          (res.headers["transfer-encoding"] !== undefined &&
            single(res, "transfer-encoding") !== "chunked")
        )
          throw engineDenied();
        if (
          path !== "/_ping" &&
          status !== 204 &&
          status !== 304 &&
          single(res, "content-type")?.split(";")[0] !== "application/json"
        )
          throw engineDenied();
        res.on("data", (chunk: Buffer) => {
          length += chunk.length;
          if (length > MAX) res.destroy(engineDenied());
          else chunks.push(chunk);
        });
        res.on("end", () => {
          if (!res.complete || res.rawTrailers.length) reject(engineDenied());
          else resolve({ status, bytes: Buffer.concat(chunks) });
        });
      } catch {
        res.destroy();
        reject(engineDenied());
      }
    });
    req.end(body);
  });
}

// Only return fields the provider consumes. In particular an inspect response may
// include environment variables, host paths and credentials in other fields.
const strings = z.record(z.string(), z.string()).nullish();
const config = z.object({ Labels: strings, Image: z.string().optional() });
const resource = z.object({ Name: z.string().min(1), Labels: strings });
const volume = resource.extend({ Options: z.object({ size: z.string().optional() }).nullish() });
const network = resource.extend({
  Options: z.object({ "com.docker.network.bridge.inhibit_ipv4": z.string().optional() }).nullish(),
});
const created = z.object({ Id: z.string().min(1) });
const responses: Partial<Record<EngineOperation, z.ZodType>> = {
  "GET /version": z.object({ Version: z.string().min(1) }),
  "GET /exec/{id}/json": z.object({ Running: z.boolean(), ExitCode: z.number().int().nullable() }),
  "POST /containers/{container}/exec": z.object({ Id: z.string().regex(/^[a-f0-9]{64}$/) }),
  "POST /containers/create": created,
  "POST /networks/create": created,
  "GET /images/{image}/json": z.object({ Id: z.string().min(1), Config: config.optional() }),
  "GET /volumes/{volume}": volume,
  "POST /volumes/create": resource,
  "GET /networks/{network}": network,
  "GET /containers/{container}/json": z.object({
    State: z.object({ Running: z.boolean(), Paused: z.boolean().optional() }),
    Config: config,
    Image: z.string().optional(),
    HostConfig: z
      .object({ NanoCpus: z.number().optional(), Memory: z.number().optional() })
      .optional(),
  }),
  "POST /images/create": z
    .object({
      status: z.string().optional(),
      error: z.string().optional(),
      id: z.string().optional(),
    })
    .refine((x) => x.status !== undefined || x.error !== undefined),
};
const emptyResponses = new Set<EngineOperation>([
  "DELETE /volumes/{volume}",
  "DELETE /networks/{network}",
  "DELETE /containers/{container}",
  "POST /containers/{container}/start",
  "POST /containers/{container}/stop",
  "POST /containers/{container}/restart",
  "POST /containers/{container}/unpause",
]);
function checkedResponse(op: EngineOperation, reply: Reply, ids: string[]): Reply {
  const { status, bytes } = reply;
  if (status === 204 || status === 304) {
    if (
      bytes.length ||
      !emptyResponses.has(op) ||
      (status === 304 &&
        op !== "POST /containers/{container}/start" &&
        op !== "POST /containers/{container}/stop")
    )
      throw engineDenied();
    return reply;
  }
  const error = status >= 400;
  const schema = error ? z.object({ message: z.string() }) : responses[op];
  if (!schema || (!error && status !== 200 && status !== 201)) throw engineDenied();
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const lines = op === "POST /images/create" && !error ? text.trim().split("\n") : [text];
  const projected = lines.map((line) => {
    const output = JSON.stringify(schema.parse(JSON.parse(line)));
    if (ids.some((id) => output.includes(id))) throw engineDenied();
    return output;
  });
  return { status, bytes: Buffer.from(projected.join("\n")) };
}

export async function engineExchange(
  binding: FakeEngineBinding | undefined,
  engine: DeviceEngine,
  isolationConfigured: boolean,
  op: EngineOperation,
  path: string,
  body: string | undefined,
  link: LinkedSignal,
  handshakeTimeoutMs: number,
): Promise<Reply> {
  const { signal } = link;
  link.deadline(ENGINE_DEADLINES_MS.identity);
  if (!binding) throw engineDenied();
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  let socket: Socket | undefined;
  let handedOff = false;
  try {
    signal.throwIfAborted();
    const isolation = isolationConfigured ? ID.parse(await binding.isolationId(signal)) : undefined;
    signal.throwIfAborted();
    const direct = await binding.direct(engine.endpoint, signal);
    socket = direct;
    let used = false;
    // No implicit reconnect between either probe and the one authorized operation.
    agent.createConnection = (_options, callback) => {
      if (used || direct.destroyed) {
        // The Agent can ask for a replacement asynchronously from a socket close event.
        callback?.(engineDenied(), direct);
        return;
      }
      used = true;
      return direct;
    };
    signal.throwIfAborted();
    const ping = await exchange(agent, signal, "GET", "/_ping");
    if (ping.status !== 200 || ping.bytes.toString() !== "OK") throw engineDenied();
    const info = await exchange(agent, signal, "GET", "/info");
    if (info.status !== 200) throw engineDenied();
    // Only accept the fake backend's single identity field. Duplicate keys or an
    // unfiltered daemon info response cannot serve as an identity proof.
    const proof = new TextDecoder("utf-8", { fatal: true }).decode(info.bytes);
    const id = ID.parse(/^\s*\{\s*"ID"\s*:\s*"([a-zA-Z0-9:_-]+)"\s*\}\s*$/.exec(proof)?.[1]);
    if (
      id === isolation ||
      (engine.identity.engineId !== undefined && engine.identity.engineId !== id)
    )
      throw engineDenied();
    signal.throwIfAborted();
    const upgrade = op === "POST /exec/{id}/start";
    link.deadline(
      upgrade
        ? handshakeTimeoutMs
        : op === "POST /images/create"
          ? ENGINE_DEADLINES_MS.imagePull
          : ENGINE_DEADLINES_MS.operation,
    );
    const result = await exchange(agent, signal, op.split(" ")[0] as string, path, body, upgrade);
    signal.throwIfAborted();
    if (result.socket) handedOff = true;
    else {
      if (upgrade && result.status < 400) throw engineDenied();
      return checkedResponse(op, result, isolation ? [id, isolation] : [id]);
    }
    return result;
  } catch {
    throw engineDenied();
  } finally {
    agent.destroy();
    if (!handedOff) socket?.destroy();
  }
}
