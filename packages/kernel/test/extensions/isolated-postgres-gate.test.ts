import { once } from "node:events";
import { lstat, mkdtemp, rm } from "node:fs/promises";
import { createConnection, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { startPostgresGate } from "../../src/extensions/isolated/postgres-gate.js";

let directory: string;
let upstream: ReturnType<typeof createServer>;
let gate: Awaited<ReturnType<typeof startPostgresGate>>;
let startupMessages: string[];
let activeUpstream: Set<Socket>;
let backendKey: Buffer | undefined;
let cancelled: Buffer[];

const LOGIN = "extension_alpha";
const DB = "capybara";
const startup = (pairs: readonly string[]) => {
  const parameters = Buffer.from(`${pairs.join("\0")}\0\0`);
  const packet = Buffer.alloc(8 + parameters.length);
  packet.writeUInt32BE(packet.length);
  packet.writeUInt32BE(196608, 4);
  parameters.copy(packet, 8);
  return packet;
};
const allowed = () => startup(["user", LOGIN, "database", DB, "client_encoding", "UTF8"]);

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "cap-pg-gate-"));
  const upstreamSocket = join(directory, ".s.PGSQL.5432");
  startupMessages = [];
  cancelled = [];
  backendKey = undefined;
  activeUpstream = new Set();
  upstream = createServer((socket) => {
    activeUpstream.add(socket);
    socket.once("close", () => activeUpstream.delete(socket));
    socket.once("data", (bytes) => {
      if (typeof bytes === "string") throw new Error("Expected a binary PostgreSQL packet");
      if (bytes.length === 16 && bytes.readUInt32BE(4) === 80877102) {
        cancelled.push(bytes.subarray(8));
        socket.end();
        return;
      }
      startupMessages.push(bytes.subarray(8).toString());
      if (backendKey) socket.write(backendKey);
      else socket.write("connected");
    });
  });
  upstream.listen(upstreamSocket);
  await once(upstream, "listening");
  gate = await startPostgresGate({ directory, upstreamSocket, login: LOGIN, database: DB });
});

afterEach(async () => {
  await gate?.close();
  for (const socket of activeUpstream) socket.destroy();
  await new Promise<void>((resolve) => upstream.close(() => resolve()));
  await rm(directory, { recursive: true, force: true });
});

const connect = async () => {
  const socket = createConnection(gate.socket);
  await once(socket, "connect");
  return socket;
};

it("forwards one expected role and database and normalizes connection metadata", async () => {
  const socket = await connect();
  const packet = startup([
    "user",
    LOGIN,
    "database",
    DB,
    "application_name",
    "extension supplied",
    "client_encoding",
    "UTF8",
  ]);
  const result = once(socket, "data");
  socket.write(packet.subarray(0, 5));
  socket.write(packet.subarray(5));
  expect(Buffer.from((await result)[0]).toString()).toBe("connected");
  expect(startupMessages).toEqual([
    "user\0extension_alpha\0database\0capybara\0application_name\0capybara-extension\0client_encoding\0UTF8\0\0",
  ]);
  const closed = once(socket, "close");
  await Promise.all([gate.close(), gate.close()]);
  await closed;
  await expect(lstat(gate.socket)).rejects.toMatchObject({ code: "ENOENT" });
});

it.each([
  ["a different login", startup(["user", "extension_beta", "database", DB])],
  ["a different database", startup(["user", LOGIN, "database", "postgres"])],
  ["a repeated identity parameter", startup(["user", LOGIN, "database", DB, "user", LOGIN])],
  ["startup connection options", startup(["user", LOGIN, "database", DB, "options", "extra"])],
  ["an oversized startup header", Buffer.from([0, 0, 8, 1, 0, 3, 0, 0])],
])("refuses %s before opening any upstream connection", async (_, packet) => {
  const socket = await connect();
  const closed = once(socket, "close");
  socket.write(packet);
  await closed;
  expect(startupMessages).toEqual([]);
  expect(activeUpstream.size).toBe(0);
});

it("bounds live connections to the child lane", async () => {
  const sockets = await Promise.all([connect(), connect()]);
  await Promise.all(
    sockets.map(async (socket) => {
      const ready = once(socket, "data");
      socket.write(allowed());
      await ready;
    }),
  );
  const third = createConnection(gate.socket);
  await once(third, "close");
  expect(activeUpstream.size).toBe(2);
});

it("cancels only the backend key captured on a child's already-approved connection", async () => {
  const key = Buffer.from([0, 0, 0, 42, 1, 2, 3, 4]);
  backendKey = Buffer.concat([Buffer.from([75, 0, 0, 0, 12]), key]);
  const socket = await connect();
  const ready = once(socket, "data");
  socket.write(allowed());
  expect(Buffer.from((await ready)[0])).toEqual(backendKey);
  expect(cancelled).toEqual([]);
  await gate.close();
  expect(cancelled).toEqual([key]);
});
