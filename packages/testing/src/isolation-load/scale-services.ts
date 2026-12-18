import { execFile, spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { PostgreSqlContainer } from "@testcontainers/postgresql";
import { Redis } from "ioredis";
import pg from "pg";
import { GenericContainer, Network, Wait } from "testcontainers";
import { closePublicConnect, TEST_PG_IMAGE, TEST_VALKEY_IMAGE } from "../containers.js";
import { freeLoopbackPort } from "../isolation/stack.js";
import {
  publishedBeyondLoopback,
  referenceDaemonsProblem,
  referenceHostProblem,
} from "./environment.js";
import { alias, scalePorts, scaleSecret, sshOptions } from "./scale-agent.js";

export function rejectExternalServices(env: NodeJS.ProcessEnv) {
  if (
    Object.keys(env).some((key) =>
      /^(?:CAPYBARA_(?:DB|REDIS|VALKEY)(?:__|_|$)|CAPYBARA_TEST_.*_URL$|PG(?:HOST|DATABASE|PORT|USER|PASSWORD|SERVICE|SSLMODE|SSLROOTCERT)|(?:DATABASE|REDIS|VALKEY|POSTGRES|PG)_URL$|TESTCONTAINERS_HOST_OVERRIDE$)/i.test(
        key,
      ),
    )
  )
    throw new Error("Scale refuses external database or cache configuration");
}
export async function preflight() {
  rejectExternalServices(process.env);
  process.env.CAPYBARA_TEST_NO_SHARED = "1";
  const socket = process.env.CAPYBARA_ISOLATION_LOAD_ENGINE_SOCKET;
  if (
    (await referenceHostProblem(process.env, socket)) ||
    (await referenceDaemonsProblem(process.env, socket))
  )
    throw new Error("Scale requires a dedicated test daemon");
}
export async function certificates(dir: string) {
  const openssl = (...args: string[]) => promisify(execFile)("openssl", args, { cwd: dir });
  await openssl(
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-days",
    "1",
    "-subj",
    "/CN=scale-run",
    "-keyout",
    "ca.key",
    "-out",
    "ca.crt",
  );
  await openssl(
    "req",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-subj",
    "/CN=localhost",
    "-keyout",
    "server.key",
    "-out",
    "server.csr",
  );
  await writeFile(
    join(dir, "ext"),
    "subjectAltName=DNS:localhost,IP:127.0.0.1\nextendedKeyUsage=serverAuth\n",
  );
  await openssl(
    "x509",
    "-req",
    "-in",
    "server.csr",
    "-CA",
    "ca.crt",
    "-CAkey",
    "ca.key",
    "-CAcreateserial",
    "-days",
    "1",
    "-extfile",
    "ext",
    "-out",
    "server.crt",
  );
  await rm(join(dir, "ca.key"));
  return readFile(join(dir, "ca.crt"), "utf8");
}
export interface ServiceTicket {
  pgPort: number;
  redisPort: number;
  password: string;
  redisPassword: string;
  nonce: string;
  ca: string;
}
export interface ScaleServices {
  pgAdminUrl: string;
  redisUrl: string;
  pgRttMs: number;
}
export type Cleanup = Array<() => Promise<unknown>>;
export async function cleanup(stack: Cleanup) {
  let failed = false;
  for (const stop of stack.splice(0).reverse())
    try {
      await stop();
    } catch {
      failed = true;
    }
  if (failed) throw new Error("Scale cleanup failed");
}
async function privateDir(stack: Cleanup) {
  const dir = await mkdtemp(join(tmpdir(), "scale-"));
  stack.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
// The default bridge binding of a user-created Docker network can differ from dockerd's.
class LocalPostgres extends PostgreSqlContainer {
  constructor() {
    super(TEST_PG_IMAGE);
    this.hostConfig.PortBindings = {
      "5432/tcp": [{ HostIp: "127.0.0.1", HostPort: String(scalePorts.postgres) }],
    };
  }
}
class LocalValkey extends GenericContainer {
  constructor() {
    super(TEST_VALKEY_IMAGE);
    this.withExposedPorts(6379);
    this.hostConfig.PortBindings = {
      "6379/tcp": [{ HostIp: "127.0.0.1", HostPort: String(scalePorts.valkey) }],
    };
  }
}
/** Only the service agent mints endpoints. The controller never accepts URLs or mounts. */
export async function startServices(stack: Cleanup) {
  const dir = await privateDir(stack);
  const ca = await certificates(dir);
  const network = await new Network().start();
  stack.push(() => network.stop());
  const password = scaleSecret(),
    redisPassword = scaleSecret();
  const postgres = await new LocalPostgres()
    .withNetwork(network)
    .withUsername("scale")
    .withDatabase("scale")
    .withPassword(password)
    .withSSL(join(dir, "server.crt"), join(dir, "server.key"))
    .withCommand(["postgres", "-c", "max_connections=2000"])
    .start();
  stack.push(() => postgres.stop({ remove: true, removeVolumes: true }));
  await rm(join(dir, "server.key"));
  const redis = await new LocalValkey()
    .withNetwork(network)
    .withCopyContentToContainer([
      { content: `databases 64\nrequirepass ${redisPassword}\n`, target: "/tmp/scale.conf" },
    ])
    .withCommand(["valkey-server", "/tmp/scale.conf"])
    .withWaitStrategy(Wait.forLogMessage("Ready to accept connections"))
    .start();
  stack.push(() => redis.stop({ remove: true, removeVolumes: true }));
  if (publishedBeyondLoopback().length) throw new Error("Service binding was not private");
  const ticket = {
    pgPort: postgres.getMappedPort(5432),
    redisPort: redis.getMappedPort(6379),
    password,
    redisPassword,
    nonce: scaleSecret(),
    ca,
  };
  checkPorts(ticket);
  await verifyCache(ticket.redisPort, ticket, true);
  const local = await attachServices(stack, ticket);
  await closePublicConnect(local.pgAdminUrl);
  return { ticket, containers: { postgres: postgres.getId(), valkey: redis.getId() } };
}

function checkPorts(ticket: ServiceTicket) {
  if (ticket.pgPort !== scalePorts.postgres || ticket.redisPort !== scalePorts.valkey)
    throw new Error("Invalid service port");
}

// Probe, authenticate and check identity on one connection. Never seed through a tunnel.
async function verifyCache(port: number, ticket: ServiceTicket, seed = false) {
  if (typeof ticket.nonce !== "string" || !/^[a-f0-9]{64}$/.test(ticket.nonce))
    throw new Error("Invalid scale nonce");
  const redis = new Redis({
    host: "127.0.0.1",
    port,
    lazyConnect: true,
    // RESP3 sends HELLO before PING and can close a password-protected connection.
    protocol: 2,
    enableReadyCheck: false,
    disableClientInfo: true,
    retryStrategy: () => null,
    connectTimeout: 5000,
    commandTimeout: 5000,
  });
  redis.on("error", () => {});
  try {
    await redis.connect();
    const protectedCache = await redis.ping().then(
      () => false,
      (error: unknown) => error instanceof Error && /^NOAUTH(?: |$)/.test(error.message),
    );
    if (!protectedCache) throw new Error("Scale cache requires NOAUTH on unauthenticated PING");
    if ((await redis.auth(ticket.redisPassword)) !== "OK")
      throw new Error("Scale cache authentication failed");
    if (seed && (await redis.set("scale:run", ticket.nonce, "NX")) !== "OK")
      throw new Error("Scale cache already initialized");
    if ((await redis.get("scale:run")) !== ticket.nonce)
      throw new Error("Scale cache nonce mismatch");
  } finally {
    redis.disconnect();
  }
}

export async function attachServices(
  stack: Cleanup,
  ticket: ServiceTicket,
  serviceAlias?: string,
): Promise<ScaleServices> {
  checkPorts(ticket);
  const dir = await privateDir(stack);
  const root = join(dir, "ca.crt");
  await writeFile(root, ticket.ca, { mode: 0o600 });
  let pgPort: number = ticket.pgPort;
  let redisPort: number = ticket.redisPort;
  if (serviceAlias !== undefined) {
    pgPort = await freeLoopbackPort();
    redisPort = await freeLoopbackPort();
    const forward = (local: number, remote: number) => `127.0.0.1:${local}:127.0.0.1:${remote}`;
    const ssh = spawn(
      "ssh",
      [
        ...sshOptions,
        "-o",
        "ExitOnForwardFailure=yes",
        // Signal readiness locally after binding both listeners. No remote session or shell.
        "-N",
        "-o",
        "PermitLocalCommand=yes",
        "-o",
        "LocalCommand=printf ready",
        "-L",
        forward(pgPort, scalePorts.postgres),
        "-L",
        forward(redisPort, scalePorts.valkey),
        alias(serviceAlias),
      ],
      { stdio: ["pipe", "pipe", "ignore"] },
    );
    const done = new Promise<void>((resolve) => ssh.once("close", () => resolve()));
    stack.push(async () => {
      ssh.kill();
      await done;
    });
    await new Promise<void>((resolve, reject) => {
      ssh.once("error", reject);
      ssh.once("close", () => reject(new Error("Service tunnel unavailable")));
      ssh.stdout.once("data", (data) =>
        data.toString().trim() === "ready"
          ? resolve()
          : reject(new Error("Unexpected tunnel output")),
      );
    });
  }
  const admin = new URL(`postgresql://scale@127.0.0.1:${pgPort}/scale`);
  admin.password = ticket.password;
  admin.searchParams.set("sslmode", "verify-full");
  admin.searchParams.set("sslrootcert", root);
  const redisUrl = `redis://:${ticket.redisPassword}@127.0.0.1:${redisPort}`;
  const client = new pg.Client({ connectionString: admin.href, connectionTimeoutMillis: 5000 });
  try {
    await client.connect();
    await verifyCache(redisPort, ticket);
    const start = performance.now();
    for (let i = 0; i < 10; i++) await client.query("SELECT 1");
    return { pgAdminUrl: admin.href, redisUrl, pgRttMs: (performance.now() - start) / 10 };
  } finally {
    await client.end();
  }
}
