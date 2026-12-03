import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmod, lstat, realpath, rm } from "node:fs/promises";
import { createConnection, createServer, type Socket } from "node:net";
import { basename, isAbsolute, join } from "node:path";

const STARTUP_BYTES = 1024;
const MAX_CONNECTIONS = 2;
const STARTUP_MS = 2_000;
const IDLE_MS = 15_000;
const MAX_AGE_MS = 60_000;
const CANCEL_MS = 1_000;
const POSTGRES_VERSION = 196608;
const CANCEL_REQUEST = 80877102;
const SOCKET_NAME = /^\.s\.PGSQL\.([1-9][0-9]{0,4})$/;
const decoder = new TextDecoder("utf-8", { fatal: true });

export interface PostgresGateOptions {
  /** A kernel-owned local directory at the same absolute path on the daemon host. */
  directory: string;
  upstreamSocket: string;
  sandboxId?: string;
  login: string;
  database: string;
  signal?: AbortSignal;
}

export interface PostgresGate {
  socket: string;
  close(): Promise<void>;
}

function isStartup(packet: Buffer, login: string, database: string): boolean {
  if (packet.readUInt32BE(4) !== POSTGRES_VERSION) return false;
  let fields: string[];
  try {
    fields = decoder.decode(packet.subarray(8)).split("\0");
  } catch {
    return false;
  }
  if (fields.pop() !== "" || fields.pop() !== "" || fields.length % 2 !== 0) return false;
  const settings = new Map<string, string>();
  for (let i = 0; i < fields.length; i += 2) {
    const name = fields[i];
    const value = fields[i + 1];
    if (
      name === undefined ||
      value === undefined ||
      settings.has(name) ||
      !["user", "database", "application_name", "client_encoding"].includes(name)
    )
      return false;
    settings.set(name, value);
  }
  return (
    settings.get("user") === login &&
    settings.get("database") === database &&
    (settings.get("client_encoding") ?? "UTF8") === "UTF8"
  );
}

function startupPacket(login: string, database: string): Buffer {
  const fields = Buffer.from(
    [
      "user",
      login,
      "database",
      database,
      "application_name",
      "capybara-extension",
      "client_encoding",
      "UTF8",
      "",
      "",
    ].join("\0"),
  );
  const packet = Buffer.allocUnsafe(8 + fields.length);
  packet.writeUInt32BE(packet.length);
  packet.writeUInt32BE(POSTGRES_VERSION, 4);
  fields.copy(packet, 8);
  return packet;
}

/** Reads even fragmented backend messages. It retains only the key for this exact connection. */
class BackendKey {
  private readonly header = Buffer.alloc(5);
  private complete = false;
  private used = 0;
  private remaining = 0;
  private keyBytes = 0;
  private readonly key = Buffer.alloc(8);
  captured?: Buffer;

  read(bytes: Buffer): boolean {
    let offset = 0;
    while (!this.complete && offset < bytes.length) {
      if (this.remaining === 0) {
        const n = Math.min(this.header.length - this.used, bytes.length - offset);
        bytes.copy(this.header, this.used, offset, offset + n);
        this.used += n;
        offset += n;
        if (this.used !== this.header.length) continue;
        this.remaining = this.header.readUInt32BE(1) - 4;
        this.used = 0;
        // ReadyForQuery or ErrorResponse ends the startup exchange without a cancellable key.
        if (this.remaining < 0 || this.header[0] === 90 || this.header[0] === 69)
          this.complete = true;
      }
      if (this.complete) break;
      const n = Math.min(this.remaining, bytes.length - offset);
      if (this.header[0] === 75 && this.keyBytes + this.remaining === this.key.length) {
        bytes.copy(this.key, this.keyBytes, offset, offset + n);
        this.keyBytes += n;
        if (this.keyBytes === this.key.length) {
          this.captured = this.key;
          this.complete = true;
        }
      }
      this.remaining -= n;
      offset += n;
    }
    return this.complete;
  }
}

async function cancelBackend(upstreamSocket: string, key: Buffer): Promise<void> {
  const request = Buffer.allocUnsafe(16);
  request.writeUInt32BE(request.length);
  request.writeUInt32BE(CANCEL_REQUEST, 4);
  key.copy(request, 8);
  await new Promise<void>((resolve) => {
    const cancel = createConnection(upstreamSocket);
    const deadline = setTimeout(() => cancel.destroy(), CANCEL_MS);
    deadline.unref();
    cancel.on("error", () => cancel.destroy());
    cancel.once("connect", () => cancel.end(request));
    cancel.once("close", () => {
      clearTimeout(deadline);
      resolve();
    });
  });
}

type CloseSession = () => Promise<void>;

function forwardSession(
  client: Socket,
  options: PostgresGateOptions,
  closed: () => void,
): CloseSession {
  let upstream: Socket | undefined;
  let closing: Promise<void> | undefined;
  const backendKey = new BackendKey();
  const stop = () => {
    void close().catch(() => undefined);
  };
  const age = setTimeout(stop, MAX_AGE_MS);
  const startup = setTimeout(stop, STARTUP_MS);
  age.unref();
  startup.unref();
  const close = () => {
    closing ??= Promise.resolve().then(async () => {
      clearTimeout(age);
      clearTimeout(startup);
      client.destroy();
      upstream?.destroy();
      try {
        if (backendKey.captured) await cancelBackend(options.upstreamSocket, backendKey.captured);
      } finally {
        closed();
      }
    });
    return closing;
  };
  client.once("close", stop);
  client.on("error", stop);
  const packet = Buffer.alloc(STARTUP_BYTES);
  let used = 0;
  let expected: number | undefined;
  const receive = (bytes: Buffer) => {
    if (used + bytes.length > packet.length) return stop();
    bytes.copy(packet, used);
    used += bytes.length;
    if (expected === undefined) {
      if (used < 4) return;
      expected = packet.readUInt32BE(0);
      if (expected < 10 || expected > packet.length) return stop();
    }
    if (used < expected) return;
    if (used !== expected || !isStartup(packet.subarray(0, used), options.login, options.database))
      return stop();
    client.pause();
    client.off("data", receive);
    const server = createConnection(options.upstreamSocket);
    upstream = server;
    server.once("close", stop);
    server.on("error", stop);
    server.once("connect", () => {
      if (closing) return;
      clearTimeout(startup);
      client.setTimeout(IDLE_MS, stop);
      server.setTimeout(IDLE_MS, stop);
      const inspect = (chunk: Buffer) => {
        if (backendKey.read(chunk)) server.off("data", inspect);
      };
      server.on("data", inspect);
      server.write(startupPacket(options.login, options.database));
      server.pipe(client);
      client.pipe(server);
    });
  };
  client.on("data", receive);
  return close;
}

/** The child gets a socket that permits only a single startup principal and database. */
export async function startPostgresGate(options: PostgresGateOptions): Promise<PostgresGate> {
  let socket: string | undefined;
  const sessions = new Set<CloseSession>();
  const server = createServer((client) => {
    if (options.signal?.aborted || sessions.size >= MAX_CONNECTIONS) {
      client.destroy();
      return;
    }
    const close = forwardSession(client, options, () => sessions.delete(close));
    sessions.add(close);
  });
  server.maxConnections = MAX_CONNECTIONS;
  let stopping: Promise<void> | undefined;
  const abort = () => {
    void close().catch(() => undefined);
  };
  const close = () => {
    stopping ??= (async () => {
      options.signal?.removeEventListener("abort", abort);
      const stopServer = new Promise<void>((resolve) => {
        if (server.listening) server.close(() => resolve());
        else resolve();
      });
      await Promise.all([stopServer, ...Array.from(sessions, (stop) => stop())]);
      if (socket) await rm(socket, { force: true });
    })();
    return stopping;
  };
  const name = basename(options.upstreamSocket);
  const port = Number(SOCKET_NAME.exec(name)?.[1]);
  try {
    if (
      options.signal?.aborted ||
      !isAbsolute(options.directory) ||
      !isAbsolute(options.upstreamSocket) ||
      !Number.isInteger(port) ||
      port > 65535 ||
      !options.login ||
      !options.database ||
      /\0/.test(options.login + options.database) ||
      Buffer.byteLength(options.login) > 63 ||
      Buffer.byteLength(options.database) > 63 ||
      !(await lstat(options.upstreamSocket)).isSocket()
    )
      throw new Error("invalid PostgreSQL gate configuration");
    socket = join(
      await realpath(options.directory),
      `.pg-${options.sandboxId ?? randomUUID()}.${port}`,
    );
    server.listen(socket);
    await once(server, "listening");
    server.on("error", abort);
    await chmod(socket, 0o666);
    options.signal?.addEventListener("abort", abort, { once: true });
    if (options.signal?.aborted) throw new Error("PostgreSQL gate admission cancelled");
    return { socket, close };
  } catch {
    await close().catch(() => undefined);
    throw new Error("The isolated PostgreSQL gate could not be prepared");
  }
}
