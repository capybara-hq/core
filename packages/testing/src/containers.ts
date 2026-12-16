import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CreateBucketCommand,
  DeleteObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { PostgreSqlContainer } from "@testcontainers/postgresql";
import { Redis } from "ioredis";
import pg from "pg";
import { GenericContainer, Wait } from "testcontainers";

/** 测试容器句柄：连接串与停止函数。 */
export interface TestContainer {
  url: string;
  stop(): Promise<void>;
}

/** Admin URL of the run-wide PostgreSQL started by the vitest globalSetup (see `global-setup.ts`). */
export const PG_ADMIN_URL_ENV = "CAPYBARA_TEST_PG_ADMIN_URL";
/** URL of the run-wide Valkey started by the vitest globalSetup. */
export const REDIS_URL_ENV = "CAPYBARA_TEST_REDIS_URL";
/** Set to `1` to turn sharing off: every caller starts its own containers (for debugging). */
export const NO_SHARED_ENV = "CAPYBARA_TEST_NO_SHARED";
/** Logical databases of the shared Valkey: DB 0 holds the allocation counter, callers get 1..1023. */
export const SHARED_REDIS_DATABASES = 1024;
/**
 * Number of logical databases of the shared Redis, set by the globalSetup (read with
 * `CONFIG GET databases` when the Redis was provided externally). Unset = {@link SHARED_REDIS_DATABASES}.
 */
export const REDIS_DATABASES_ENV = "CAPYBARA_TEST_REDIS_DATABASES";
/** Counter key (in DB 0 of the shared Valkey) that hands out database numbers. */
const REDIS_DB_COUNTER = "capybara-test:db";

/** True when `CAPYBARA_TEST_NO_SHARED=1`. */
export function sharingDisabled(): boolean {
  return process.env[NO_SHARED_ENV] === "1";
}

/** The shared PostgreSQL admin URL, or undefined when not running under the globalSetup / sharing is off. */
export function sharedPgAdminUrl(): string | undefined {
  return sharingDisabled() ? undefined : process.env[PG_ADMIN_URL_ENV] || undefined;
}

/** The shared Valkey URL, or undefined when not running under the globalSetup / sharing is off. */
export function sharedRedisUrl(): string | undefined {
  return sharingDisabled() ? undefined : process.env[REDIS_URL_ENV] || undefined;
}

/**
 * Concurrent container starts allowed across all workers of a run (env
 * `CAPYBARA_TEST_CONTAINER_STARTS`, default {@link DEFAULT_CONTAINER_STARTS}).
 */
export const CONTAINER_STARTS_ENV = "CAPYBARA_TEST_CONTAINER_STARTS";
export const DEFAULT_CONTAINER_STARTS = 4;
/** Sorted set (DB 0 of the shared Valkey) of the start slots in use, scored by acquisition time. */
const START_SLOTS_KEY = "capybara-test:container-starts";
/** A slot older than this is taken to belong to a crashed worker and is reclaimed. */
const START_SLOT_TTL_MS = 120_000;
const START_SLOT_POLL_MS = 100;

const ACQUIRE_SLOT = `
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', tonumber(ARGV[1]) - tonumber(ARGV[2]))
if redis.call('ZCARD', KEYS[1]) < tonumber(ARGV[3]) then
  redis.call('ZADD', KEYS[1], ARGV[1], ARGV[4])
  redis.call('PEXPIRE', KEYS[1], ARGV[2])
  return 1
end
return 0`;

/**
 * Run `start` (a container start) while holding one of the run-wide start slots. Under a full
 * parallel run every file starting its own Valkey at once overloads the Docker daemon, and
 * testcontainers' fixed 30 s wait for the port binding times out. Limiting how many containers start
 * at the same time keeps each start fast; the wait for a slot is plain queueing, not a retry. Without
 * the globalSetup's Valkey (sharing disabled, or the globalSetup's own starts) it starts directly.
 * `key` is the slot set (tests use their own).
 */
export async function withStartSlot<T>(
  start: () => Promise<T>,
  key: string = START_SLOTS_KEY,
): Promise<T> {
  const url = sharingDisabled() ? undefined : process.env[REDIS_URL_ENV] || undefined;
  if (url === undefined) return start();
  // Unset or not a number: the default. Otherwise at least one slot: 0, a negative or a fractional
  // value below 1 would wait forever.
  const raw = Number(process.env[CONTAINER_STARTS_ENV] || Number.NaN);
  const limit = Number.isFinite(raw) ? Math.max(1, Math.floor(raw)) : DEFAULT_CONTAINER_STARTS;
  const token = `${process.pid}-${randomBytes(6).toString("hex")}`;
  const r = new Redis(url, { lazyConnect: true, maxRetriesPerRequest: 1 });
  try {
    await r.connect();
    for (;;) {
      const got = await r.eval(ACQUIRE_SLOT, 1, key, Date.now(), START_SLOT_TTL_MS, limit, token);
      if (got === 1) break;
      await new Promise((resolve) => setTimeout(resolve, START_SLOT_POLL_MS));
    }
    try {
      return await start();
    } finally {
      // Releasing must not mask the start's result; an unreleased slot expires after the TTL.
      await r.zrem(key, token).catch((err: unknown) => {
        console.warn(`container start slot ${token} not released: ${String(err)}`);
      });
    }
  } finally {
    r.disconnect();
  }
}

/** The PostgreSQL image tests run on: PostgreSQL 17 with pgvector, as in the compose files. */
export const TEST_PG_IMAGE =
  "pgvector/pgvector:1.0.0-pg17@sha256:5b07d56d9dff59b4dcfa6bb385f1870c9c4a2f30389bab4444e8d361e0739061";
/** The Valkey image tests run on, as in the compose files. */
export const TEST_VALKEY_IMAGE =
  "valkey/valkey:8.1.13@sha256:d7fbb828d41b0d6859be1f33d53f65b5f7c3f07a4052e6b83b3b3664d2f147cd";

const disposableDatabases = new Set<string>();

/** Only provision login and policy fixtures on databases allocated by this process. */
export function isDisposableTestDatabase(url: string): boolean {
  return disposableDatabases.has(url);
}

/**
 * Revokes CONNECT from PUBLIC on every database of a fresh test server that accepts connections
 * (`postgres` and the default one): split-mode kernels refuse a cluster with a database open to
 * PUBLIC, since extension logins are cluster-wide roles. The superuser test login still connects.
 */
export async function closePublicConnect(adminUrl: string): Promise<void> {
  const client = new pg.Client({ connectionString: adminUrl });
  await client.connect();
  try {
    await client.query(`
      DO $revoke$
      DECLARE target name;
      BEGIN
        FOR target IN
          SELECT datname FROM pg_catalog.pg_database WHERE NOT datistemplate AND datallowconn
        LOOP
          EXECUTE format('REVOKE CONNECT ON DATABASE %I FROM PUBLIC', target);
        END LOOP;
      END
      $revoke$`);
  } finally {
    await client.end();
  }
}

/**
 * Start a throwaway PostgreSQL 17 container (`TEST_PG_IMAGE` unless `image` names another, e.g.
 * plain `postgres:17` to test a server without pgvector). `tuned` is for the run-wide shared
 * instance: many files connect at once (raise `max_connections`), and durability is irrelevant for
 * tests (no fsync). `socketDir` binds a host directory (writable by the container's postgres
 * user) as an extra Unix socket directory, so host processes can also reach it through
 * `<socketDir>/.s.PGSQL.5432` (Linux hosts); local logins then need a password (SCRAM-SHA-256).
 * `tls` turns on `ssl=on` with that server certificate and key (PEM); clients may still connect
 * without TLS.
 */
export async function startPostgresContainer(
  opts: { tuned?: boolean; image?: string; socketDir?: string; tls?: TestPostgresTls } = {},
): Promise<TestContainer> {
  const image = new PostgreSqlContainer(opts.image ?? TEST_PG_IMAGE);
  let tlsDir: string | undefined;
  if (opts.tls !== undefined) {
    if (opts.tuned) throw new Error("A tuned test PostgreSQL has no TLS option");
    // the module copies the files in and hands the key to the server's own user
    tlsDir = await mkdtemp(join(tmpdir(), "cap-test-pg-tls-"));
    await writeFile(join(tlsDir, "server.crt"), opts.tls.cert);
    await writeFile(join(tlsDir, "server.key"), opts.tls.key, { mode: 0o600 });
    image.withSSL(join(tlsDir, "server.crt"), join(tlsDir, "server.key"));
  }
  const command = ["postgres"];
  if (opts.socketDir !== undefined) {
    // The image entrypoint changes ownership and mode on /var/run/postgresql.
    // Keep that directory private so the runner can remove its own bind after stop.
    const target = "/tmp/capybara-postgres";
    image.withBindMounts([{ source: opts.socketDir, target }]);
    command.push("-c", `unix_socket_directories=/var/run/postgresql,${target}`);
    // A socket host processes reach asks for passwords, as the isolation host requires; the
    // isolated gate refuses an upstream that trusts local logins.
    image.withEnvironment({ POSTGRES_INITDB_ARGS: "--auth-local=scram-sha-256" });
  }
  if (opts.tuned) {
    command.push(
      "-c",
      "max_connections=2000",
      "-c",
      "fsync=off",
      "-c",
      "synchronous_commit=off",
      "-c",
      "full_page_writes=off",
    );
  }
  if (command.length > 1) image.withCommand(command);
  const container = await withStartSlot(() => image.start()).finally(async () => {
    if (tlsDir !== undefined) await rm(tlsDir, { recursive: true, force: true });
  });
  const url = container.getConnectionUri();
  await closePublicConnect(url);
  disposableDatabases.add(url);
  return {
    url,
    stop: async () => {
      disposableDatabases.delete(url);
      await container.stop();
    },
  };
}

/** A test PostgreSQL's server certificate and key (PEM), for `ssl=on`. */
export interface TestPostgresTls {
  cert: string;
  key: string;
}

/** Start a throwaway Valkey 8 container, returning `redis://host:port`. */
export async function startRedisContainer(
  opts: { databases?: number } = {},
): Promise<TestContainer> {
  const image = new GenericContainer(TEST_VALKEY_IMAGE)
    .withExposedPorts(6379)
    .withWaitStrategy(Wait.forLogMessage("Ready to accept connections"));
  if (opts.databases !== undefined) {
    image.withCommand(["valkey-server", "--databases", String(opts.databases)]);
  }
  const container = await withStartSlot(() => image.start());
  return {
    url: `redis://${container.getHost()}:${container.getMappedPort(6379)}`,
    stop: async () => {
      await container.stop();
    },
  };
}

/**
 * Create a randomly named database on the server behind `adminUrl` (a connection that may
 * `CREATE DATABASE`); `drop()` removes it with `DROP DATABASE … WITH (FORCE)`.
 */
export async function createFreshDatabase(
  adminUrl: string,
): Promise<{ url: string; drop(): Promise<void> }> {
  const name = `cap_${randomBytes(6).toString("hex")}`;
  const admin = async (sql: string) => {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      await client.query(sql);
    } finally {
      await client.end();
    }
  };
  // Split-mode kernels refuse a cluster with a database open to PUBLIC (extension logins are
  // cluster-wide); the superuser test login connects regardless. The database accepts no
  // connection until PUBLIC's CONNECT is gone, so a concurrent preflight never sees it open.
  await admin(`CREATE DATABASE ${name} WITH ALLOW_CONNECTIONS false`);
  await admin(`REVOKE CONNECT ON DATABASE ${name} FROM PUBLIC`);
  await admin(`ALTER DATABASE ${name} WITH ALLOW_CONNECTIONS true`);
  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  const databaseUrl = url.toString();
  disposableDatabases.add(databaseUrl);
  return {
    url: databaseUrl,
    drop: async () => {
      disposableDatabases.delete(databaseUrl);
      await admin(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    },
  };
}

/**
 * A PostgreSQL for one test file. Under the vitest globalSetup (shared mode) this is a fresh random
 * database on the run-wide server and `stop()` drops it; otherwise (no globalSetup, or
 * `CAPYBARA_TEST_NO_SHARED=1`) it starts a dedicated PostgreSQL 17 container and `stop()` stops it.
 * Either way the URL points at an empty database the caller owns. With `tls` it always starts a
 * dedicated container with `ssl=on` and that server certificate (the shared server has no TLS).
 */
export async function startTestPostgres(
  opts: { tls?: TestPostgresTls } = {},
): Promise<TestContainer> {
  if (opts.tls !== undefined) return startPostgresContainer({ tls: opts.tls });
  const adminUrl = sharedPgAdminUrl();
  if (adminUrl === undefined) return startPostgresContainer();
  const db = await createFreshDatabase(adminUrl);
  let stopped: Promise<void> | undefined;
  return {
    url: db.url,
    stop: () => {
      stopped ??= db.drop();
      return stopped;
    },
  };
}

/**
 * A Redis (Valkey 8) for one test file, `redis://host:port[/db]`.
 *
 * By default it starts a dedicated container: bus channels (`cap:<namespace>:<topic>`) ignore the
 * database number, so files that subscribe to the bus (anything that boots a kernel) must not share
 * an instance. `{ shared: true }` is opt-in for callers that never subscribe to pub/sub: under the
 * globalSetup it hands out a free logical database of the run-wide Valkey (`stop()` = `FLUSHDB`);
 * without one it falls back to a dedicated container.
 */
export async function startTestRedis(opts: { shared?: boolean } = {}): Promise<TestContainer> {
  const sharedUrl = opts.shared ? sharedRedisUrl() : undefined;
  if (sharedUrl === undefined) return startRedisContainer();
  const databases = Number(process.env[REDIS_DATABASES_ENV]) || SHARED_REDIS_DATABASES;
  const n = await withRedis(sharedUrl, (r) => r.incr(REDIS_DB_COUNTER));
  // Wrap around over 1..databases-1 (DB 0 holds the counter). The FLUSHDB below can only hit a file
  // that is still using the database after more than databases-1 allocations in one run (1023 with
  // the default container); a run makes about 15, so a reused database is long released.
  const db = 1 + ((n - 1) % (databases - 1));
  const url = new URL(sharedUrl);
  url.pathname = `/${db}`;
  const dbUrl = url.toString();
  // Start clean even if the counter wrapped around onto a database used earlier in the run.
  await withRedis(dbUrl, (r) => r.flushdb());
  let stopped: Promise<void> | undefined;
  return {
    url: dbUrl,
    stop: () => {
      stopped ??= withRedis(dbUrl, (r) => r.flushdb()).then(() => undefined);
      return stopped;
    },
  };
}

/** Run one command batch on a short-lived connection. */
export async function withRedis<T>(url: string, fn: (r: Redis) => Promise<T>): Promise<T> {
  const r = new Redis(url, { lazyConnect: true, maxRetriesPerRequest: 1 });
  try {
    await r.connect();
    return await fn(r);
  } finally {
    r.disconnect();
  }
}

/**
 * S3 兼容存储的测试镜像：官方 SeaweedFS（`chrislusf/seaweedfs`，Apache-2.0），按标签加摘要固定。
 * 它的 S3 网关会校验 POST 策略的 `content-length-range`、`eq $Content-Type` 与 `key` 条件。
 * 可用环境变量 `CAPYBARA_TEST_S3_IMAGE` 换成私有镜像源。
 */
export const TEST_S3_IMAGE =
  process.env.CAPYBARA_TEST_S3_IMAGE ||
  "chrislusf/seaweedfs:4.48@sha256:4e61d15fd35994cb1e43e1e553dff106794841fd9a99ade2fc8c8bfce4d7872d";

/** {@link startTestS3} 的句柄：S3 端点、凭据与已建好的桶。 */
export interface TestS3 {
  /** `http://host:port`（S3 API；用路径风格访问）。 */
  endpoint: string;
  accessKey: string;
  secretKey: string;
  bucket: string;
  region: string;
  stop(): Promise<void>;
}

/** Upper bound for creating the bucket and the first write (gateway, filer and volume server ready). */
const S3_READY_TIMEOUT_MS = 60_000;

/**
 * 启动一个临时 SeaweedFS（`weed server -s3`，单容器含 master / volume / filer / S3 网关），
 * 启用带凭据的 S3 鉴权，经 S3 API 建好桶 `capybara`，返回端点、凭据与停止函数。
 * Returns only after one object write succeeded (the volume server has joined the master).
 */
export async function startTestS3(): Promise<TestS3> {
  const accessKey = "capybara-test";
  const secretKey = "capybara-test-secret";
  const bucket = "capybara";
  const region = "us-east-1";
  const s3Config = JSON.stringify({
    identities: [
      {
        name: "admin",
        credentials: [{ accessKey, secretKey }],
        actions: ["Admin", "Read", "List", "Tagging", "Write"],
      },
    ],
  });
  const image = new GenericContainer(TEST_S3_IMAGE)
    .withCopyContentToContainer([{ content: s3Config, target: "/etc/seaweedfs/s3.json" }])
    .withCommand(["server", "-s3", "-s3.config=/etc/seaweedfs/s3.json", "-dir=/data"])
    .withExposedPorts(8333)
    .withWaitStrategy(Wait.forLogMessage(/Starting S3 API Server/));
  const container = await withStartSlot(() => image.start());
  const endpoint = `http://${container.getHost()}:${container.getMappedPort(8333)}`;
  const client = new S3Client({
    endpoint,
    region,
    forcePathStyle: true,
    credentials: { accessKeyId: accessKey, secretAccessKey: secretKey },
  });
  try {
    // 网关先于 filer 就绪：建桶失败时重试，直到超时
    const deadline = Date.now() + S3_READY_TIMEOUT_MS;
    for (;;) {
      try {
        await client.send(new CreateBucketCommand({ Bucket: bucket }));
        break;
      } catch (e) {
        if (Date.now() > deadline) throw e;
        await new Promise((r) => setTimeout(r, 250));
      }
    }
    // The gateway and the bucket can be ready before the volume server's first heartbeat reaches
    // the master: until then the master cannot grow volumes ("Not enough data nodes found") and the
    // first write blocks for ~5 s, longer than a local test's 5 s timeout. Write (and delete) one
    // object here, so the first write of a test never pays for that.
    const warmKey = "capybara-test-warmup";
    for (;;) {
      try {
        await client.send(
          new PutObjectCommand({ Bucket: bucket, Key: warmKey, Body: new Uint8Array([1]) }),
        );
        await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: warmKey }));
        break;
      } catch (e) {
        if (Date.now() > deadline) throw e;
        await new Promise((r) => setTimeout(r, 250));
      }
    }
  } catch (e) {
    await container.stop();
    throw e;
  } finally {
    client.destroy();
  }
  return {
    endpoint,
    accessKey,
    secretKey,
    bucket,
    region,
    stop: async () => {
      await container.stop();
    },
  };
}
