import { Kysely, type PostgresPool } from "kysely";
import pg from "pg";
import { unscopedQueryCheck } from "../infra/database/org-scope.js";
import { traceCheckout } from "../infra/database/query-trace.js";
import {
  captureUnscopedQueryOrigins,
  type RlsMode,
  ScopedPostgresDialect,
} from "../infra/database/scoped-dialect.js";

/** 内核连接池的 PG `application_name`（便于在 pg_stat_activity 中识别）。 */
export const KERNEL_APPLICATION_NAME = "capybara-kernel";

/**
 * 内核建立 PG 连接时的公共参数：`connectTimeoutMs` → pg 的 `connectionTimeoutMillis`（未设置则不传，pg 无限等待）。
 * 连接池与迁移器的独立连接共用。
 */
export function pgConnectOptions(cfg: { connectTimeoutMs?: number | undefined }): {
  application_name: string;
  connectionTimeoutMillis?: number;
} {
  return {
    application_name: KERNEL_APPLICATION_NAME,
    ...(cfg.connectTimeoutMs !== undefined && { connectionTimeoutMillis: cfg.connectTimeoutMs }),
  };
}

/**
 * 创建基于 pg 连接池的 Kysely 实例。
 * 池上必须挂 error 监听：空闲连接出错（PG 重启、网络抖动）否则会成为未捕获异常使进程退出。
 * `opts.connectTimeoutMs` 为建立连接的超时（不设则 pg 无限等待）。
 */
export function createDb(
  url: string,
  poolMax: number,
  onError: (err: Error) => void = (err) => console.error("[db] idle client error:", err),
  opts: {
    connectTimeoutMs?: number | undefined;
    /**
     * How long an idle client stays in the pool (pg's `idleTimeoutMillis`; unset = pg's 10 s).
     * Every new client costs a TCP + auth handshake, several round trips to a distant database.
     */
    idleTimeoutMs?: number | undefined;
    /**
     * Error of a client while it is checked out: pg-pool drops its own listener on checkout, so
     * without this a backend killed between two statements is an uncaught exception.
     */
    onClientError?: ((err: Error) => void) | undefined;
    /**
     * `db.rls` controls the scope carried by each PostgreSQL transaction (RLS spec §5.2).
     * Unset uses a plain pool.
     */
    rls?: RlsMode | undefined;
    /** Enforce run fences on precompiled standalone queries of the serving pool. */
    kernelPool?: boolean;
    onConnect?: (client: pg.ClientBase) => Promise<void>;
    /** The owner has already drained callers and may close any connection they still hold. */
    closeActiveOnDestroy?: boolean;
  } = {},
  // biome-ignore lint/suspicious/noExplicitAny: 内核不持有表结构类型，由调用方自行收窄
): Kysely<any> {
  const pool = createPgPool(url, poolMax, onError, opts);
  return createDbOnPool(
    opts.closeActiveOnDestroy ? disposablePool(pool) : pool,
    opts.rls,
    opts.kernelPool,
  );
}

/** Options of a node-postgres pool made by {@link createPgPool}. */
export type PgPoolOptions = {
  connectTimeoutMs?: number | undefined;
  idleTimeoutMs?: number | undefined;
  maxLifetimeSeconds?: number | undefined;
  onClientError?: ((err: Error) => void) | undefined;
  onConnect?: (client: pg.ClientBase) => Promise<void>;
  /**
   * Each new connection's password, asked for when the server requests it. The URL then names
   * only the login, database, port and socket directory (`?host=`), and carries no password.
   */
  password?: () => Promise<string>;
};

/** The target of a pool whose password is a function: node-postgres lets a URL's empty password win. */
function passwordFunctionTarget(url: string, password: () => Promise<string>): pg.PoolConfig {
  const parsed = new URL(url);
  const params = [...parsed.searchParams.keys()];
  if (
    !["postgres:", "postgresql:"].includes(parsed.protocol) ||
    parsed.password ||
    !parsed.username ||
    params.some((key) => key !== "host")
  ) {
    throw new Error("A pool with a password function needs a plain URL without a password");
  }
  return {
    user: decodeURIComponent(parsed.username),
    database: decodeURIComponent(parsed.pathname.slice(1)),
    host: parsed.searchParams.get("host") ?? parsed.hostname,
    ...(parsed.port && { port: Number(parsed.port) }),
    password,
  };
}

/** A node-postgres pool with the kernel's connect options and error listeners (see {@link createDb}). */
export function createPgPool(
  url: string,
  poolMax: number,
  onError: (err: Error) => void,
  opts: PgPoolOptions = {},
): pg.Pool {
  const pool = new pg.Pool({
    ...(opts.password ? passwordFunctionTarget(url, opts.password) : { connectionString: url }),
    max: poolMax,
    ...(opts.maxLifetimeSeconds !== undefined && { maxLifetimeSeconds: opts.maxLifetimeSeconds }),
    ...pgConnectOptions(opts),
    ...(opts.idleTimeoutMs !== undefined && { idleTimeoutMillis: opts.idleTimeoutMs }),
    // a client kept idle longer must notice a dead peer (a dropped VPN, a NAT timeout) by itself
    keepAlive: true,
    ...(opts.onConnect && { onConnect: opts.onConnect }),
  });
  pool.on("error", onError);
  pool.on("connect", (client) => client.on("error", opts.onClientError ?? onError));
  // Diagnostics only: a traced isolated preflight's round trips (#1519); a no-op without a
  // subscriber
  pool.on("acquire", traceCheckout);
  return pool;
}

/** A Kysely instance over a Kysely-compatible pool, carrying the `db.rls` scope like {@link createDb}. */
export function createDbOnPool(
  pool: PostgresPool,
  rls: RlsMode = "off",
  kernelPool = false,
  // biome-ignore lint/suspicious/noExplicitAny: the kernel holds no table types; callers narrow it
): Kysely<any> {
  return new Kysely({
    // the kernel's pools reuse read plans in every mode (#2316)
    dialect: new ScopedPostgresDialect({ pool }, rls, true, kernelPool),
    plugins: rls !== "off" && unscopedQueryCheck() ? [captureUnscopedQueryOrigins] : [],
  });
}

// pg.Pool.end waits for every checkout. After the host's drain, release remaining clients with
// an error so PostgreSQL closes their sessions. Late transaction cleanup can release safely.
function disposablePool(pool: pg.Pool) {
  const active = new Set<pg.PoolClient>();
  let closing: Promise<void> | undefined;
  return {
    Client: pg.Client,
    options: pool.options,
    async connect() {
      const client = await pool.connect();
      if (closing) {
        client.release(true);
        throw new Error("Extension database pool is closing");
      }
      const release = client.release.bind(client);
      client.release = (error) => {
        if (active.delete(client)) release(error);
      };
      active.add(client);
      return client;
    },
    end() {
      if (!closing) {
        closing = pool.end();
        for (const client of active) client.release(true);
      }
      return closing;
    },
  };
}
