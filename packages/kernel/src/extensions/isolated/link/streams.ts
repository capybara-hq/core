import { randomBytes } from "node:crypto";
import { PassThrough } from "node:stream";
import type { TLSSocket } from "node:tls";
import type { PgLaneAttachment } from "../backend.js";
import { MAX_STAGED_ARCHIVE } from "../engine-binds.js";
import { MAX_LANE_CLIENTS } from "../pg-multiplexer.js";
import { SANDBOX_CHECK_RECEIVED } from "../sandbox-diagnostic.js";
import {
  authenticate,
  type Hello,
  type LaneIdentity,
  type LinkAuthority,
  matches,
} from "./auth.js";

export interface LinkRegistration extends LaneIdentity {
  archive: Buffer;
  postgres?: PgLaneAttachment | undefined;
}
interface Transport {
  rpc: TLSSocket;
  stderr: PassThrough;
}
export interface LaneLink {
  ready: Promise<Transport | null>;
  exited: Promise<void>;
  destroy(): void;
}

// readSandboxCheck discards chunks over 1536 bytes. Keep each chunk intact even
// when the reader attaches after frames have accumulated.
const STDERR_CHUNK = 1024;

// Only diagnostics carry framing. A zero length is a heartbeat response.
function diagnostics(socket: TLSSocket, stderr: PassThrough, destroy: () => void) {
  let last = performance.now();
  const ping = setInterval(() => {
    if (performance.now() - last >= 15000 || !socket.write(Buffer.from([0]))) destroy();
  }, 5000);
  const acknowledge = () => {
    if (!socket.destroyed && !socket.write(Buffer.from([1]))) destroy();
  };
  stderr.once(SANDBOX_CHECK_RECEIVED, acknowledge);
  socket.once("close", () => {
    stderr.off(SANDBOX_CHECK_RECEIVED, acknowledge);
    clearInterval(ping);
  });
  let remaining = 0;
  socket.on("readable", () => {
    while (!socket.destroyed) {
      if (!remaining) {
        const header: Buffer | null = socket.read(2);
        if (!header) return;
        // At EOF read(n) can return fewer than n bytes.
        if (header.length !== 2) return destroy();
        remaining = header.readUInt16BE();
        if (!remaining) {
          last = performance.now();
          continue;
        }
      }
      const chunk: Buffer | null = socket.read(remaining);
      if (!chunk) return;
      if (chunk.length !== remaining) return destroy();
      remaining = 0;
      for (let offset = 0; offset < chunk.length; offset += STDERR_CHUNK) {
        if (!stderr.write(chunk.subarray(offset, offset + STDERR_CHUNK))) return destroy();
      }
    }
  });
}

export function createLane(
  authority: LinkAuthority,
  { archive, postgres, ...identity }: LinkRegistration,
  remove: () => void,
) {
  if (
    !identity.lane ||
    !identity.podName ||
    !identity.podUid ||
    archive.length > MAX_STAGED_ARCHIVE
  )
    throw Error("Invalid sandbox link registration");
  const sockets = new Set<TLSSocket>();
  const stderr = new PassThrough({
    readableObjectMode: true,
    readableHighWaterMark: 256,
    writableHighWaterMark: STDERR_CHUNK,
  });
  let connected!: (transport: Transport | null) => void;
  let exit!: () => void;
  const ready = new Promise<Transport | null>((resolve) => {
    connected = resolve;
  });
  const exited = new Promise<void>((resolve) => {
    exit = resolve;
  });
  let phase: "package" | "sending" | "rpc" | "active" | "closed" = "package";
  let reviewing = false;
  let secret: Buffer | undefined;
  let rpc: TLSSocket | undefined;
  let diag = false;
  let clients = 0;
  function destroy() {
    if (phase === "closed") return;
    phase = "closed";
    remove();
    secret?.fill(0);
    archive = Buffer.alloc(0);
    for (const socket of sockets) socket.destroy();
    stderr.destroy();
    connected(null);
    exit();
  }
  function track(socket: TLSSocket) {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  }
  async function accept(socket: TLSSocket, hello: Hello, signal: AbortSignal) {
    if ("token" in hello) {
      if (reviewing || phase !== hello.stream) return false;
      track(socket);
      reviewing = true;
      try {
        if (
          !(await authenticate(authority, identity, hello.token, signal)) ||
          socket.destroyed ||
          phase !== hello.stream
        )
          return false;
      } finally {
        reviewing = false;
      }
      if (hello.stream === "package") {
        phase = "sending";
        socket.setTimeout(30000, destroy);
        socket.once("close", () => {
          if (phase === "sending") destroy();
        });
        socket.end(archive, (error?: Error | null) => {
          if (error || !socket.writableFinished || socket.destroyed) return destroy();
          if (phase === "sending") phase = "rpc";
          socket.destroy();
        });
        archive = Buffer.alloc(0);
        return true;
      }
      phase = "active";
      rpc = socket;
      socket.once("close", destroy);
      socket.once("end", destroy);
      secret = randomBytes(32);
      socket.write(`${JSON.stringify({ secret: secret.toString("hex") })}\n`);
      return true;
    }
    if (phase !== "active" || !rpc || rpc.destroyed || !matches(secret, hello.secret)) return false;
    if (hello.stream === "diag") {
      if (diag) return false;
      diag = true;
      track(socket);
      socket.once("close", destroy);
      socket.once("end", destroy);
      socket.write("OK\n");
      diagnostics(socket, stderr, destroy);
      connected({ rpc, stderr });
      return true;
    }
    if (!postgres || clients >= MAX_LANE_CLIENTS) return false;
    clients++;
    track(socket);
    socket.once("close", () => clients--);
    postgres.accept(socket);
    if (!socket.destroyed) socket.write("OK\n");
    return true;
  }
  return { ready, exited, destroy, accept };
}
