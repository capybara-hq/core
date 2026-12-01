import { Kysely } from "kysely";
import pg from "pg";
import { unscopedQueryCheck } from "../infra/database/org-scope.js";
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
     * `db.rls`: whether every connection carries the org scope of its caller (RLS spec §5.2;
     * `scoped-dialect.ts`). Unset = `off`, a plain pool.
     */
    rls?: RlsMode | undefined;
  } = {},
  // biome-ignore lint/suspicious/noExplicitAny: 内核不持有表结构类型，由调用方自行收窄
): Kysely<any> {
  const pool = new pg.Pool({
    connectionString: url,
    max: poolMax,
    ...pgConnectOptions(opts),
    ...(opts.idleTimeoutMs !== undefined && { idleTimeoutMillis: opts.idleTimeoutMs }),
    // a client kept idle longer must notice a dead peer (a dropped VPN, a NAT timeout) by itself
    keepAlive: true,
  });
  pool.on("error", onError);
  pool.on("connect", (client) => client.on("error", opts.onClientError ?? onError));
  const rls = opts.rls ?? "off";
  return new Kysely({
    dialect: new ScopedPostgresDialect({ pool }, rls),
    plugins: rls !== "off" && unscopedQueryCheck() ? [captureUnscopedQueryOrigins] : [],
  });
}
