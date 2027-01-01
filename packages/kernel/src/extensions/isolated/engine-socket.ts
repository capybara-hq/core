import { lstat, readdir } from "node:fs/promises";
import { type IncomingMessage, request } from "node:http";
import { basename, dirname, isAbsolute } from "node:path";
import type { Duplex } from "node:stream";
import { EXTENSION_ENGINE_API, EXTENSION_ENGINE_REQUEST_TIMEOUT_MS } from "./engine-policy.js";

/** Shared system runtime roots that must never be mounted as a dedicated Engine socket directory. */
const FORBIDDEN_SOCKET_DIRS = new Set([
  "/",
  "/run",
  "/var/run",
  "/tmp",
  "/var/tmp",
  "/dev",
  "/private/tmp",
  "/private/var/run",
]);

export interface EngineSocketPolicy {
  /** Expected group ID owning the Engine Unix socket (non-zero in production). */
  gid: number;
  /** Expected owner UID of the Engine Unix socket (default: 0, root; overridable in tests). */
  ownerUid?: number;
}

export type EngineSocketErrorReason = "engine_socket_missing" | "engine_socket_unsafe";

export class EngineSocketError extends Error {
  constructor(
    readonly reason: EngineSocketErrorReason,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "EngineSocketError";
  }
}

/**
 * Verifies at startup that the Engine socket lives in a dedicated, trusted directory owned by the
 * expected UID (root in production), not group- or world-writable, not a shared runtime root or
 * symlink, and containing only the Engine socket.
 */
export async function assertEngineSocketDirectory(
  socketPath: string,
  policy: EngineSocketPolicy,
): Promise<void> {
  if (!isAbsolute(socketPath) || socketPath === "/") {
    throw new EngineSocketError(
      "engine_socket_unsafe",
      "The extension Engine socket path must be absolute",
    );
  }
  const dir = dirname(socketPath);
  const expectedName = basename(socketPath);
  if (FORBIDDEN_SOCKET_DIRS.has(dir)) {
    throw new EngineSocketError(
      "engine_socket_unsafe",
      `The extension Engine socket directory must be dedicated, never ${dir}`,
    );
  }
  const dirInfo = await lstat(dir).catch((cause: unknown) => {
    throw new EngineSocketError(
      "engine_socket_missing",
      "The extension Engine socket directory is missing",
      { cause },
    );
  });
  const expectedUid = policy.ownerUid ?? 0;
  if (!dirInfo.isDirectory()) {
    throw new EngineSocketError(
      "engine_socket_unsafe",
      "The extension Engine socket directory must be a real directory, not a symlink",
    );
  }
  if (dirInfo.uid !== expectedUid || (dirInfo.mode & 0o022) !== 0) {
    throw new EngineSocketError(
      "engine_socket_unsafe",
      "The extension Engine socket directory must be owned by root (UID 0) and not group- or world-writable",
    );
  }
  const entries = await readdir(dir);
  if (entries.length !== 1 || entries[0] !== expectedName) {
    throw new EngineSocketError(
      "engine_socket_unsafe",
      "The extension Engine socket directory must contain only the Engine socket",
    );
  }
}

/**
 * Verifies before every Engine connection that `socketPath` is a real Unix socket (never a
 * symlink or regular file), owned by the expected UID (default root) and GID, and not writable
 * by others (`mode & 0o002 === 0`). Fails closed on every mismatch.
 */
export async function assertEngineSocket(
  socketPath: string,
  policy: EngineSocketPolicy,
): Promise<void> {
  const info = await lstat(socketPath).catch((cause: unknown) => {
    const code = (cause as NodeJS.ErrnoException | undefined)?.code;
    throw new EngineSocketError(
      code === "ENOENT" ? "engine_socket_missing" : "engine_socket_unsafe",
      "The extension Engine socket is missing or inaccessible",
      { cause },
    );
  });
  const expectedUid = policy.ownerUid ?? 0;
  if (
    !info.isSocket() ||
    info.uid !== expectedUid ||
    info.gid !== policy.gid ||
    (info.mode & 0o002) !== 0
  ) {
    throw new EngineSocketError(
      "engine_socket_unsafe",
      "The extension Engine socket failed type, ownership or permission verification",
    );
  }
}

const SAFE_ERRNO = /^[A-Z0-9_]{1,32}$/;
/** Errno codes that prove the Unix Engine socket itself could not be connected to. */
const ENGINE_CONNECT_ERRNO = new Set([
  "ECONNREFUSED",
  "ENOENT",
  "ENOTDIR",
  "EACCES",
  "EPERM",
  "ENOTSOCK",
]);

/**
 * True only when `error` proves the guard could not open a verified connection to the Engine
 * socket (socket check failure or explicit Unix connect failure). Single-request timeouts,
 * client-initiated cancellations and HTTP error responses return false.
 */
export function isEngineConnectError(error: unknown): boolean {
  if (error instanceof EngineSocketError) return true;
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" && ENGINE_CONNECT_ERRNO.has(code);
}

/**
 * Tracks Engine reachability transitions for troubleshooting logs only (never triggers cleanup),
 * emitting at most one structured log entry on disconnect and one on recovery.
 */
export class EngineConnectivity {
  private connected = true;
  private generation = 0;

  constructor(
    private readonly log: (entry: Record<string, unknown>) => void,
    private readonly eventPrefix = "engine",
  ) {}

  /** Captures the current connectivity generation before starting a new Engine request. */
  beginAttempt(): number {
    return this.generation;
  }

  markDisconnected(error: unknown): void {
    if (!isEngineConnectError(error) || !this.connected) return;
    this.connected = false;
    this.generation += 1;
    if (error instanceof EngineSocketError) {
      this.log({ event: `${this.eventPrefix}_disconnected`, reason: error.reason });
      return;
    }
    const rawCode = (error as NodeJS.ErrnoException | undefined)?.code;
    const code = typeof rawCode === "string" && SAFE_ERRNO.test(rawCode) ? rawCode : undefined;
    this.log({
      event: `${this.eventPrefix}_disconnected`,
      reason: "engine_unreachable",
      ...(code && { code }),
    });
  }

  /**
   * Logs recovery only when a request initiated at or after the latest disconnect succeeds
   * (preventing a stale pre-disconnect in-flight response from flipping state back to connected).
   */
  markConnected(attemptGeneration?: number): void {
    if (this.connected) return;
    if (attemptGeneration !== undefined && attemptGeneration !== this.generation) return;
    this.connected = true;
    this.log({ event: `${this.eventPrefix}_reconnected` });
  }
}

export function writeGuardLog(entry: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(entry)}\n`);
}

/** The guard's runtime socket policy and reachability tracker. */
export interface EngineTransport {
  socket: string;
  policy: EngineSocketPolicy;
  connectivity: EngineConnectivity;
}

export async function readBodyBytes(
  stream: IncomingMessage,
  limit: number,
  onOverflow: () => never,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > limit) onOverflow();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/**
 * Sends one Engine API HTTP request over the verified Unix socket, re-checking socket type,
 * owner UID, GID and non-world-writable mode before opening the connection.
 */
export async function engineRequest(
  transport: EngineTransport,
  method: string,
  path: string,
  onOverflow: () => never,
  json?: object,
  responseLimit = 256 * 1024,
  timeoutMs = EXTENSION_ENGINE_REQUEST_TIMEOUT_MS,
): Promise<{ status: number; data: Buffer }> {
  const attempt = transport.connectivity.beginAttempt();
  try {
    await assertEngineSocket(transport.socket, transport.policy);
  } catch (error) {
    transport.connectivity.markDisconnected(error);
    throw error;
  }
  const body = json === undefined ? undefined : Buffer.from(JSON.stringify(json));
  return new Promise<{ status: number; data: Buffer }>((resolve, reject) => {
    const req = request(
      {
        socketPath: transport.socket,
        path: `${EXTENSION_ENGINE_API}${path}`,
        method,
        agent: false,
        signal: AbortSignal.timeout(timeoutMs),
        ...(body && {
          headers: { "Content-Type": "application/json", "Content-Length": body.length },
        }),
      },
      async (res) => {
        transport.connectivity.markConnected(attempt);
        try {
          const status = res.statusCode ?? 502;
          resolve({ status, data: await readBodyBytes(res, responseLimit, onOverflow) });
        } catch (error) {
          reject(error);
        }
      },
    );
    req.on("error", (error) => {
      transport.connectivity.markDisconnected(error);
      reject(error);
    });
    req.end(body);
  });
}

/**
 * Opens an HTTP TCP upgrade tunnel (container attach) to the Engine after re-verifying the Unix
 * socket's type, owner UID, GID and permissions.
 */
export async function engineUpgrade(
  transport: EngineTransport,
  path: string,
  client: Duplex,
  head: Buffer,
): Promise<void> {
  const attempt = transport.connectivity.beginAttempt();
  try {
    await assertEngineSocket(transport.socket, transport.policy);
  } catch (error) {
    transport.connectivity.markDisconnected(error);
    throw error;
  }
  const upstream = request({
    socketPath: transport.socket,
    path: `${EXTENSION_ENGINE_API}${path}`,
    method: "POST",
    agent: false,
    headers: { Connection: "Upgrade", Upgrade: "tcp" },
  });
  const fail = () =>
    client.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
  let clientClosed = false;
  client.once("close", () => {
    clientClosed = true;
    upstream.destroy();
  });
  upstream.on("error", (error) => {
    if (!clientClosed) transport.connectivity.markDisconnected(error);
    fail();
  });
  upstream.setTimeout(EXTENSION_ENGINE_REQUEST_TIMEOUT_MS, () =>
    upstream.destroy(new Error("Engine attach timed out")),
  );
  upstream.once("response", (res) => {
    transport.connectivity.markConnected(attempt);
    res.destroy();
    fail();
  });
  upstream.once("upgrade", (res, stream, initial) => {
    transport.connectivity.markConnected(attempt);
    if (
      client.destroyed ||
      res.statusCode !== 101 ||
      res.headers.upgrade?.toLowerCase() !== "tcp"
    ) {
      stream.destroy();
      fail();
      return;
    }
    stream.setTimeout(0);
    stream.on("error", () => client.destroy());
    stream.once("close", () => client.end());
    client.once("close", () => stream.destroy());
    client.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n");
    if (initial.length) client.write(initial);
    if (head.length) stream.write(head);
    client.pipe(stream).pipe(client);
  });
  upstream.end();
}
