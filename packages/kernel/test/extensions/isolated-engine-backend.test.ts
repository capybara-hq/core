import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rename, rm } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { createConnection, createServer as createSocket } from "node:net";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { ExtensionSandbox } from "../../src/extensions/isolated/backend.js";
import { EngineBackend } from "../../src/extensions/isolated/backends/engine.js";
import {
  endSandboxSession,
  probeExtensionSandboxChecks,
  readNodeBudget,
  startExtensionSandbox,
  sweepExtensionSandboxOrphans,
} from "../../src/extensions/isolated/sandbox.js";
import golden from "../fixtures/engine-backend-requests.json" with { type: "json" };

// The Engine backend is today's `sandbox.ts` behind `SandboxBackend` (Kubernetes isolation spec
// §3), byte-for-byte the same requests: the same scenario runs through the sandbox functions and
// through the backend against a fake guard, and both recordings must equal the checked-in one, so
// a change to the request shape fails here loudly. Random values are normalised: the owner secret
// (one per process) and the staged package digest.
const IMAGE = `sha256:${"a".repeat(64)}`;
const CONTAINER = "b".repeat(64);
const EXITED = "c".repeat(64);
const SANDBOX_ID = "11111111-1111-4111-8111-111111111111";
const SESSION = "22222222-2222-4222-8222-222222222222";
const OWNER = "33333333-3333-4333-8333-333333333333";
const NAME = `capybara-extension-${SANDBOX_ID}`;
const OWNER_HEADER = "x-capybara-extension-owner";
const RECORDED_HEADERS = ["content-type", "content-length", "connection", "upgrade"] as const;

interface Recorded {
  method: string;
  path: string;
  headers: Record<string, string>;
  body?: string;
}

let root: string;
let packageRoot: string;
let laneSocket: string;
let upstreamSocket: string;
let daemon: Server;
let postgres: ReturnType<typeof createSocket>;
let engineUrl: string;
let recorded: Recorded[];
let owners: Set<string>;
/** The fake worker connections and the attach streams, both outside the server's tracking. */
let workers: Duplex[];

function dockerFrame(type: number, value: string): Buffer {
  const bytes = Buffer.from(value);
  const header = Buffer.alloc(8);
  header[0] = type;
  header.writeUInt32BE(bytes.length, 4);
  return Buffer.concat([header, bytes]);
}

function record(method: string, path: string, headers: IncomingHttpHeaders, body?: string) {
  const owner = headers[OWNER_HEADER];
  if (typeof owner === "string") owners.add(owner);
  const kept: Record<string, string> = { [OWNER_HEADER]: owner === undefined ? "" : "<owner>" };
  for (const name of RECORDED_HEADERS) {
    const value = headers[name];
    if (typeof value === "string") kept[name] = value;
  }
  recorded.push({ method, path, headers: kept, ...(body !== undefined && { body }) });
}

beforeEach(async () => {
  root = await realpath(await mkdtemp("/tmp/cap-engine-golden-"));
  packageRoot = join(root, "package");
  await mkdir(packageRoot);
  laneSocket = join(root, `.pg-${SANDBOX_ID}.5432`);
  upstreamSocket = join(root, ".s.PGSQL.5432");
  recorded = [];
  owners = new Set();
  workers = [];
  postgres = createSocket();
  postgres.listen(upstreamSocket);
  const rpcSocket = join(root, "lane.sock");
  daemon = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const text = Buffer.concat(chunks).toString();
    const path = req.url ?? "";
    // the body as sent (its key order too), the staged package's digest normalised
    const body = text ? text.replace(/"digest":"[a-f0-9]{64}"/, '"digest":"<sha256>"') : undefined;
    record(req.method ?? "", path, req.headers, body);
    const route = path.replace(/^\/v\d+\.\d+/, "");
    if (route === "/info") {
      res.end(
        JSON.stringify({
          OSType: "linux",
          CgroupDriver: "systemd",
          CgroupVersion: "2",
          MemoryLimit: true,
          SwapLimit: true,
          CpuCfsPeriod: true,
          CpuCfsQuota: true,
          PidsLimit: true,
          SecurityOptions: ["name=userns", "name=seccomp,profile=builtin"],
        }),
      );
    } else if (route.startsWith("/images/")) {
      res.end(JSON.stringify({ Id: IMAGE, Os: "linux", Config: { Volumes: null } }));
    } else if (route.startsWith("/containers/json?")) {
      res.end(
        JSON.stringify([
          {
            Id: EXITED,
            State: "exited",
            Labels: {
              "com.capybara.extension-sandbox": "1",
              "com.capybara.extension-sandbox.owner": OWNER,
            },
          },
        ]),
      );
    } else if (route === "/capybara/budget") {
      res.end(
        JSON.stringify({
          budgetBytes: 1024,
          reservedBytes: 0,
          sandboxes: 0,
          maxSandboxes: 4,
          admits: { standard: true, stream: true, control: true },
        }),
      );
    } else if (route.startsWith("/containers/create?")) {
      // the guard moves the staged RPC socket into the lane's vault
      const owner = createHash("sha256").update(String(req.headers[OWNER_HEADER])).digest("hex");
      const staged = createHash("sha256").update(owner).update(NAME).digest("hex").slice(0, 32);
      await rename(join(root, `.rpc-${staged}`), rpcSocket);
      res.writeHead(201).end(JSON.stringify({ Id: CONTAINER }));
    } else if (req.method === "DELETE") {
      res.writeHead(204).end();
    } else {
      res.writeHead(404).end();
    }
  });
  daemon.on("upgrade", (req, socket: Duplex) => {
    record(req.method ?? "", req.url ?? "", req.headers);
    workers.push(socket);
    socket.once("data", (credential: Buffer) => {
      const worker = createConnection(rpcSocket);
      workers.push(worker);
      worker.on("error", () => {});
      worker.once("connect", () => worker.write(credential));
    });
    socket.write("HTTP/1.1 101 UPGRADED\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n");
    socket.write(dockerFrame(2, "diagnostic"));
  });
  daemon.listen(0, "127.0.0.1");
  await Promise.all([once(postgres, "listening"), once(daemon, "listening")]);
  const address = daemon.address();
  if (!address || typeof address === "string") throw new Error("Missing test daemon listener");
  engineUrl = `http://127.0.0.1:${address.port}`;
});

afterEach(async () => {
  for (const worker of workers) worker.destroy();
  await Promise.all([
    new Promise<void>((resolve) => daemon.close(() => resolve())),
    new Promise<void>((resolve) => postgres.close(() => resolve())),
  ]);
  await rm(root, { recursive: true, force: true });
});

/** Waits for the lane's RPC socket (the worker authenticated), then removes the sandbox. */
async function startAndClose(starting: Promise<ExtensionSandbox>): Promise<void> {
  const sandbox = await starting;
  await sandbox.close();
}

/** The recording, with the per-process owner secret checked to be one value on every request. */
function recording(): Recorded[] {
  expect(owners.size).toBe(1);
  return recorded;
}

it("sends the Engine requests the sandbox functions send, as recorded", async () => {
  const isolation = { engineUrl, image: IMAGE, socketDir: root, postgresSocket: upstreamSocket };
  const probe = { databaseUrl: "postgresql://unused@localhost/db", allowInsecureLoopback: false };
  const launch = {
    session: SESSION,
    engineUrl,
    image: IMAGE,
    packageRoot,
    packageFiles: new Map(),
    stagingDir: root,
    sandboxId: SANDBOX_ID,
    laneClass: "stream",
    priority: "demand",
  } as const;

  expect(await probeExtensionSandboxChecks({ ...isolation, ...probe })).toEqual({ ok: true });
  await sweepExtensionSandboxOrphans(engineUrl);
  await readNodeBudget(engineUrl);
  await startAndClose(startExtensionSandbox({ ...launch, postgresSocket: laneSocket }));
  await startAndClose(startExtensionSandbox({ ...launch, laneClass: "standard" }));
  await endSandboxSession(engineUrl, SESSION);
  const direct = recording();

  recorded = [];
  owners.clear();
  const capacityErrors: unknown[] = [];
  const backend = new EngineBackend({
    isolation,
    session: SESSION,
    ...probe,
    onCapacityError: (err) => capacityErrors.push(err),
  });
  const start = {
    sandboxId: SANDBOX_ID,
    session: SESSION,
    package: { root: packageRoot, files: new Map() },
    laneClass: "stream",
    priority: "demand",
  } as const;
  expect(await backend.probe()).toEqual({ ok: true });
  await backend.sweep();
  // the reader's first read, shared by this refresh
  await backend.capacity().refresh();
  backend.stop();
  await startAndClose(
    backend.start({
      ...start,
      postgres: { port: 5432, accept: () => {}, socketPath: laneSocket },
    }),
  );
  await startAndClose(backend.start({ ...start, laneClass: "standard" }));
  await backend.endSession();
  expect(capacityErrors).toEqual([]);

  expect(recording()).toEqual(direct);
  expect(direct).toEqual(golden);
});

it("refuses a PostgreSQL attachment without a lane socket before any Engine request", async () => {
  const backend = new EngineBackend({
    isolation: { engineUrl, image: IMAGE, socketDir: root },
    session: SESSION,
    databaseUrl: "postgresql://unused@localhost/db",
    allowInsecureLoopback: false,
  });
  await expect(
    backend.start({
      sandboxId: SANDBOX_ID,
      session: SESSION,
      package: { root: packageRoot, files: new Map() },
      postgres: { port: 5432, accept: () => {} },
      laneClass: "standard",
      priority: "demand",
    }),
  ).rejects.toThrow("The Engine backend requires the lane's PostgreSQL socket");
  expect(recorded).toEqual([]);
});

it("retires the session only when its capacity reading ran as shutdown began", async () => {
  const backend = new EngineBackend({
    isolation: { engineUrl, image: IMAGE, socketDir: root },
    session: SESSION,
    databaseUrl: "postgresql://unused@localhost/db",
    allowInsecureLoopback: false,
  });
  backend.stop();
  await backend.endSession();
  expect(recorded).toEqual([]);
  await backend.capacity().refresh();
  backend.stop();
  await backend.endSession();
  await backend.endSession();
  expect(recorded.map(({ method, path }) => `${method} ${path}`)).toEqual([
    "GET /v1.44/capybara/budget",
    `DELETE /v1.44/capybara/sessions/${SESSION}`,
  ]);
});

it("refuses a launch owned by another host session before any Engine request", async () => {
  const backend = new EngineBackend({
    isolation: { engineUrl, image: IMAGE, socketDir: root },
    session: SESSION,
    databaseUrl: "postgresql://unused@localhost/db",
    allowInsecureLoopback: false,
  });
  await expect(
    backend.start({
      sandboxId: SANDBOX_ID,
      session: "another-host",
      package: { root: packageRoot, files: new Map() },
      laneClass: "standard",
      priority: "demand",
    }),
  ).rejects.toThrow("session");
  expect(recorded).toEqual([]);
});
