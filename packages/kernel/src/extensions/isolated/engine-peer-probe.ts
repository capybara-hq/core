import { EventEmitter, once } from "node:events";
import { createConnection, createServer, type Socket } from "node:net";
import {
  deriveEngineKeys,
  engineTag,
  keyConfirm,
  parseEngineInfo,
  readEngineKey,
} from "../../sandbox/device-engine-guard/engine-identity.js";
import {
  ByteReader,
  DEVICE_ENGINE_API,
  engineCall,
} from "../../sandbox/device-engine-guard/engine-wire.js";
import { PROBE_NONCE_BYTES } from "../../sandbox/device-engine-guard/peer.js";
import { type GuardReason, reasonOf, refuse } from "../../sandbox/device-engine-guard/reasons.js";
import { closeServer, listenUnix } from "../../sandbox/device-engine-guard/unix-listen.js";
import { assertEngineSocket, EngineConnectivity } from "./engine-socket.js";

/** At most 32 probes at once (spec §6). */
export const MAX_CONCURRENT_PROBES = 32;
/** The probe's deadline inside the device guard's attest (spec §2.3). */
export const PROBE_DEADLINE_MS = 2_000;

export interface EnginePeerProbeOptions {
  /** The Unix socket the two guards share. */
  listen: string;
  /** The isolation Engine I. */
  engineSocket: string;
  /** The group that must own I's socket. */
  engineGid: number;
  /** Test seam: the owner I's socket must have (production: root, 0). */
  engineOwnerUid?: number;
  /** K, created by the device guard; this side only reads it. */
  keyPath: string;
  maxConcurrent?: number;
  deadlineMs?: number;
  onRefusal?: (reason: GuardReason) => void;
  /** Optional structured transition logger for Engine disconnect/reconnect. */
  log?: (entry: Record<string, unknown>) => void;
}

/**
 * I's ID through the strict parse, on a fresh connection closed after the one request. The socket
 * is checked with lstat first, as the device guard checks D's: a socket, the expected owner and
 * group, not writable by others.
 */
async function isolationEngineId(
  options: EnginePeerProbeOptions,
  connectivity: EngineConnectivity | undefined,
  signal: AbortSignal,
): Promise<string> {
  const path = options.engineSocket;
  const attempt = connectivity?.beginAttempt();
  try {
    await assertEngineSocket(path, {
      gid: options.engineGid,
      ownerUid: options.engineOwnerUid ?? 0,
    });
  } catch (error) {
    connectivity?.markDisconnected(error);
    refuse("engine_socket_unsafe");
  }
  const socket = createConnection({ path, signal });
  socket.on("error", () => socket.destroy());
  try {
    await once(socket, "connect").catch((error: unknown) => {
      connectivity?.markDisconnected(error);
      refuse("engine_unreachable");
    });
    const response = await engineCall(
      { socket, reader: new ByteReader(socket) },
      "GET",
      `${DEVICE_ENGINE_API}/info`,
    );
    connectivity?.markConnected(attempt);
    if (response.status !== 200) refuse("info_invalid");
    return parseEngineInfo(response.body).id;
  } finally {
    socket.destroy();
  }
}

/**
 * The isolation guard's peer probe (spec §2.3): a server of its own, with no path into the
 * guard's forwarding router. Its one verb takes a fixed 32-byte nonce and answers a fixed 64 bytes,
 * `tagI = HMAC(K_cmp, "engine-id" ‖ ID_I)` then `kc = HMAC(K_kc, nonce ‖ tagI)`. Anything else, a
 * missing or unreadable K, an ambiguous `/info` or the deadline closes the connection without an
 * answer.
 */
export async function startEnginePeerProbe(options: EnginePeerProbeOptions) {
  const maxConcurrent = options.maxConcurrent ?? MAX_CONCURRENT_PROBES;
  const deadlineMs = options.deadlineMs ?? PROBE_DEADLINE_MS;
  const connectivity = options.log
    ? new EngineConnectivity(options.log, "peer_probe_engine")
    : undefined;
  const live = new Set<Socket>();
  const changes = new EventEmitter();

  async function answer(socket: Socket, nonce: Buffer, signal: AbortSignal) {
    const keys = deriveEngineKeys(await readEngineKey(options.keyPath));
    const tag = engineTag(keys.cmp, await isolationEngineId(options, connectivity, signal));
    if (!socket.destroyed) socket.end(Buffer.concat([tag, keyConfirm(keys.kc, nonce, tag)]));
  }

  const server = createServer((socket) => {
    if (live.size >= maxConcurrent) {
      options.onRefusal?.("connection_refused");
      socket.destroy();
      return;
    }
    live.add(socket);
    changes.emit("change");
    const deadline = new AbortController();
    const timer = setTimeout(() => {
      deadline.abort();
      socket.destroy();
    }, deadlineMs);
    socket.once("close", () => {
      clearTimeout(timer);
      deadline.abort();
      live.delete(socket);
      changes.emit("change");
    });
    socket.on("error", () => socket.destroy());
    let received = Buffer.alloc(0);
    let answering = false;
    socket.on("data", (chunk: Buffer) => {
      received = Buffer.concat([received, chunk]);
      if (answering || received.length > PROBE_NONCE_BYTES) {
        options.onRefusal?.("peer_invalid");
        socket.destroy();
        return;
      }
      if (received.length < PROBE_NONCE_BYTES) return;
      answering = true;
      void answer(socket, received, deadline.signal).catch((error: unknown) => {
        options.onRefusal?.(reasonOf(error, "engine_unreachable"));
        socket.destroy();
      });
    });
    socket.once("end", () => {
      if (!answering) socket.destroy();
    });
  });

  await listenUnix(server, options.listen);
  return {
    server,
    close: () => closeServer(server, live),
    /** Test seam: resolves once at least `count` probes are open. */
    async waitForActive(count: number) {
      while (live.size < count) await once(changes, "change");
    },
  };
}
