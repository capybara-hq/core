import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { promisify } from "node:util";
import { PostgreSqlContainer } from "@testcontainers/postgresql";
import { Redis } from "ioredis";
import pg from "pg";
import { GenericContainer, Network, Wait } from "testcontainers";
import { closePublicConnect, TEST_PG_IMAGE, TEST_VALKEY_IMAGE } from "../containers.js";
import {
  publishedBeyondLoopback,
  referenceDaemonsProblem,
  referenceHostProblem,
} from "./environment.js";
import { privateServiceAddress, scalePorts, scaleSecret, serviceAddress } from "./scale-agent.js";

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
export async function certificates(dir: string, address: string) {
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
    `subjectAltName=DNS:localhost,IP:127.0.0.1,IP:${privateServiceAddress(address)}\nextendedKeyUsage=serverAuth\n`,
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
  /** Host 1's private address, where the secondaries reach both services. */
  address: string;
  pgPort: number;
  redisPort: number;
  password: string;
  redisPassword: string;
  nonce: string;
  ca: string;
}
export interface ScaleServices {
  pgAdminUrl: string;
  /** `rediss://`: Valkey speaks TLS only, verified against the run's CA. */
  redisUrl: string;
  /** The run's CA, for the replica processes' `NODE_EXTRA_CA_CERTS` (never host-wide). */
  caFile: string;
  /**
   * The exact `ADDRESS:PORT` bindings beyond loopback that this host's own test containers may
   * publish: host 1's two services on its private address; none on a secondary.
   */
  published: string[];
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
// Loopback for host 1 itself and the private address for the secondaries, nothing else. The
// default bridge binding of a user-created Docker network can differ from dockerd's.
const bindings = (address: string, port: number) =>
  ["127.0.0.1", address].map((HostIp) => ({ HostIp, HostPort: String(port) }));
class LocalPostgres extends PostgreSqlContainer {
  constructor(address: string) {
    super(TEST_PG_IMAGE);
    this.hostConfig.PortBindings = { "5432/tcp": bindings(address, scalePorts.postgres) };
  }
}
class LocalValkey extends GenericContainer {
  constructor(address: string) {
    super(TEST_VALKEY_IMAGE);
    this.withExposedPorts(6379);
    this.hostConfig.PortBindings = { "6379/tcp": bindings(address, scalePorts.valkey) };
  }
}
/** Only the service agent mints endpoints. The controller never accepts URLs or mounts. */
export async function startServices(stack: Cleanup) {
  const address = serviceAddress();
  const dir = await privateDir(stack);
  const ca = await certificates(dir, address);
  const network = await new Network().start();
  stack.push(() => network.stop());
  const password = scaleSecret(),
    redisPassword = scaleSecret();
  const postgres = await new LocalPostgres(address)
    .withNetwork(network)
    .withUsername("scale")
    .withDatabase("scale")
    .withPassword(password)
    .withSSL(join(dir, "server.crt"), join(dir, "server.key"))
    .withCommand(["postgres", "-c", "max_connections=2000"])
    .start();
  stack.push(() => postgres.stop({ remove: true, removeVolumes: true }));
  // TLS only (no plain port), the same certificate; clients are not asked for one.
  const tls = (name: string) => ({
    content: Buffer.from(readFileSync(join(dir, name))),
    target: `/tls/${name}`,
    mode: 0o644,
  });
  const redis = await new LocalValkey(address)
    .withNetwork(network)
    .withCopyContentToContainer([
      {
        content: [
          "databases 64",
          `requirepass ${redisPassword}`,
          "port 0",
          "tls-port 6379",
          "tls-cert-file /tls/server.crt",
          "tls-key-file /tls/server.key",
          "tls-ca-cert-file /tls/ca.crt",
          "tls-auth-clients no",
          "",
        ].join("\n"),
        target: "/tmp/scale.conf",
      },
      tls("server.crt"),
      tls("server.key"),
      tls("ca.crt"),
    ])
    .withCommand(["valkey-server", "/tmp/scale.conf"])
    .withWaitStrategy(Wait.forLogMessage("Ready to accept connections"))
    .start();
  stack.push(() => redis.stop({ remove: true, removeVolumes: true }));
  await rm(join(dir, "server.key"));
  if (publishedBeyondLoopback(servicePublished(address)).length)
    throw new Error("Service binding was not private");
  const ticket = {
    address,
    pgPort: postgres.getMappedPort(5432),
    redisPort: redis.getMappedPort(6379),
    password,
    redisPassword,
    nonce: scaleSecret(),
    ca,
  };
  checkPorts(ticket);
  await verifyCache("127.0.0.1", ticket.redisPort, ticket, true);
  const local = await attachServices(stack, ticket, false);
  await closePublicConnect(local.pgAdminUrl);
  return { ticket, containers: { postgres: postgres.getId(), valkey: redis.getId() } };
}

function servicePublished(address: string) {
  return [scalePorts.postgres, scalePorts.valkey].map((port) => `${address}:${port}`);
}

function checkPorts(ticket: ServiceTicket) {
  if (ticket.pgPort !== scalePorts.postgres || ticket.redisPort !== scalePorts.valkey)
    throw new Error("Invalid service port");
}

// Probe, authenticate and check identity on one verified TLS connection. Only host 1 seeds.
async function verifyCache(host: string, port: number, ticket: ServiceTicket, seed = false) {
  if (typeof ticket.nonce !== "string" || !/^[a-f0-9]{64}$/.test(ticket.nonce))
    throw new Error("Invalid scale nonce");
  const redis = new Redis({
    host,
    port,
    // an IP literal: verified against the certificate's IP SANs
    tls: { ca: ticket.ca },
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

function trustInProcess(ca: string) {
  const trusted = getCACertificates("default");
  if (!trusted.includes(ca)) setDefaultCACertificates([...trusted, ca]);
}

/**
 * This host's view of host 1's services: host 1 on loopback, a secondary on the ticket's private
 * address, directly (no tunnel; see {@link privateServiceAddress}). Both with full verification.
 */
export async function attachServices(
  stack: Cleanup,
  ticket: ServiceTicket,
  remote: boolean,
): Promise<ScaleServices> {
  checkPorts(ticket);
  const host = remote ? privateServiceAddress(ticket.address) : "127.0.0.1";
  const dir = await privateDir(stack);
  const caFile = join(dir, "ca.crt");
  await writeFile(caFile, ticket.ca, { mode: 0o600 });
  const admin = new URL(`postgresql://scale@${host}:${ticket.pgPort}/scale`);
  admin.password = ticket.password;
  admin.searchParams.set("sslmode", "verify-full");
  admin.searchParams.set("sslrootcert", caFile);
  const redisUrl = `rediss://:${ticket.redisPassword}@${host}:${ticket.redisPort}`;
  const client = new pg.Client({ connectionString: admin.href, connectionTimeoutMillis: 5000 });
  try {
    await client.connect();
    await verifyCache(host, ticket.redisPort, ticket);
    const start = performance.now();
    for (let i = 0; i < 10; i++) await client.query("SELECT 1");
    // The agent process serves one session (one socket-activated instance) and exits with it, so
    // its own service clients (probes, preparation) trust the run's CA in-process; the replica
    // processes get it through their own NODE_EXTRA_CA_CERTS. Nothing host-wide trusts it.
    trustInProcess(ticket.ca);
    return {
      pgAdminUrl: admin.href,
      redisUrl,
      caFile,
      published: remote ? [] : servicePublished(privateServiceAddress(ticket.address)),
      pgRttMs: (performance.now() - start) / 10,
    };
  } finally {
    await client.end();
  }
}
