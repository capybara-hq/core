import { createHash } from "node:crypto";
import { type PluginExtensionSection, staticPermissionDeclarations } from "@capybara-hq/plugin-sdk";
import { type QueryExecutorProvider, sql } from "kysely";
import pg from "pg";
import { type ExtensionDbConnection, extensionDbPool } from "../db/extension-db.js";
import {
  type ExtensionCredentialRecovery,
  withExtensionCredential,
} from "../db/extension-db-pool.js";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { migrate, type ReviewedMigrationFiles } from "../db/migrator.js";
import { pluginSchemaName } from "../db/plugin-schema-name.js";
import { pgConnectOptions } from "../db/pool.js";
import { type InstallWarmPermit, warmInstallQuery } from "./approved-permissions.js";
import { grantHostServices } from "./revision-grants.js";
import { readGrantSurfacesByLeaseKey } from "./revocation-leases.js";

/** Expand purpose annotations and grouped declarations before comparing service names. */
export function migrationHostServices(section: PluginExtensionSection): readonly string[] {
  if (!section.manifest.permissions?.deviceAccess?.hostServices?.length) return [];
  return (
    staticPermissionDeclarations(section.manifest).permissions.deviceAccess?.hostServices ?? []
  );
}

/** Ordinary migrations can contract a schema, so a preflight decision cannot authorize SQL. */
export async function assertHostMigrationGrant(
  db: KernelSchemaDb,
  name: string,
  key: string,
  services: readonly string[],
): Promise<void> {
  if (!services.length) return;
  const live = (await readGrantSurfacesByLeaseKey(db, [key])).get(key);
  const covered = new Set(live && grantHostServices(live));
  if (!services.every((service) => covered.has(service)))
    throw new Error(`plugin ${name}: migrating host services requires device full access`);
}

/** An extension connection, or a function resolving it when it is first needed. */
export type ExtensionDbSource = ExtensionDbConnection | (() => Promise<ExtensionDbConnection>);

function connectionOf(source: ExtensionDbSource): Promise<ExtensionDbConnection> {
  return typeof source === "function" ? source() : Promise.resolve(source);
}

/** An unpacked package's migrations directory and the reviewed digests its files must match. */
export interface ReviewedMigrationSource {
  dir: string;
  reviewed: ReviewedMigrationFiles;
  /** From the package's reviewed manifest, never the unpacked files. */
  hostServices: readonly string[];
}

/** 插件迁移完成（kernel bus 主题，频道 `cap:kernel:plugins.migrated`，payload `{ plugin, sha256 }`）。 */
export const PLUGINS_MIGRATED_TOPIC = "plugins.migrated";

/** 插件迁移咨询锁的键前缀（`hashtext(<前缀><插件名>)`）。 */
export const MIGRATE_LOCK_PREFIX = "capybara.plugin-migrate:";

/** {@link ensureMigrated} 的依赖。 */
export interface MigrateLockDeps {
  db: KernelSchemaDb;
  /** The kernel login of the migration lock's own session (not from the pool). */
  dbUrl: string;
  /**
   * The extension's own login, which runs its schema migrations, independently of the install
   * record lock. A function is called only when a migration runs (the extension's password is
   * unsealed then).
   */
  extensionDb: ExtensionDbSource;
  /**
   * The extension's current and pending credentials, re-read when PostgreSQL refuses
   * the password (`28P01`), so the migration retries once with the one that authenticates.
   */
  extensionCandidates?: () => Promise<ExtensionDbConnection[]>;
  /** The per-replica bound of that `28P01` path and its owed reconcile. */
  extensionRecovery?: ExtensionCredentialRecovery;
  connectTimeoutMs?: number | undefined;
  /** 发布 `plugins.migrated`（kernel bus）。 */
  bus: { publish(topic: string, payload: unknown): Promise<void> };
  log?: { warn(msg: string, fields?: Record<string, unknown>): void };
  /** 中止进行中的迁移（宿主关闭）。 */
  signal?: AbortSignal | undefined;
  /**
   * 迁移的总时限（毫秒，`extensionHost.migrationTimeoutSeconds`）：到时终止迁移会话并抛错（调用方记 migration_failed），
   * 咨询锁随会话结束释放；迁移会话另设同值的 `statement_timeout` 与不超过 {@link MIGRATION_LOCK_TIMEOUT_MS} 的
   * `lock_timeout`。不给不限时。
   */
  timeoutMs?: number | undefined;
}

/** 插件迁移等锁（表锁、按 schema 的咨询锁）的上限：排在它后面的业务查询不被长时间堵住。 */
export const MIGRATION_LOCK_TIMEOUT_MS = 30_000;

/**
 * 某插件某个包的迁移由一个副本持锁执行（C16，F-P）：
 * 1. 独立 `pg.Client`（不走连接池）上 `pg_try_advisory_lock(hashtext('capybara.plugin-migrate:' || name))`，
 *    拿不到 → `busy`（别的副本正在迁移；调用方记 `pending_migration`，等 `plugins.migrated` 或下一个周期）；
 * 2. 拿到后复核安装记录：已换成别的包 → `busy`（不迁移过期目标，下一轮按新目标处理）；`migrated_sha` 已是它 → `migrated`；
 * 3. 执行迁移（迁移器另开会话，持按 schema 的锁；只做扩展，见 .agents/skills/writing-migrations；`timeoutMs` 限时），
 *    写 `migrated_sha`；
 * 4. 结束会话（锁随之释放，进程崩溃时同样释放），发布 `plugins.migrated {plugin, sha256}`（失败只告警）。
 * `migrations` is the absolute migrations directory of the unpacked package (only the reviewed
 * `capybara.migrations`) with the package's reviewed file digests: the migrator reads each SQL file
 * once, checks it against them and runs those bytes ({@link ReviewedMigrationFiles}); without
 * migrations it records `migrated_sha` directly. Throws on a migration error (no `migrated_sha`).
 */
async function checkMigrationTarget(
  d: MigrateLockDeps,
  client: pg.Client,
  name: string,
  sha256: string,
  staged?: InstallWarmPermit,
): Promise<"run" | "migrated" | "busy"> {
  if (staged) {
    if (staged.plugin !== name || staged.sha256 !== sha256) return "busy";
    const target = await warmInstallQuery(d.db, staged)
      .where("a.phase", "=", "warming")
      .select("a.migrated_at")
      .executeTakeFirst();
    if (!target) return "busy";
    return target.migrated_at !== null ? "migrated" : "run";
  }
  const row = (
    await client.query<{ sha256: string; migrated_sha: string | null }>(
      "SELECT sha256, migrated_sha FROM capybara.extension_installs WHERE name = $1",
      [name],
    )
  ).rows[0];
  if (row?.sha256 !== sha256) return "busy";
  return row.migrated_sha === sha256 ? "migrated" : "run";
}

async function runExtensionMigrations(
  d: MigrateLockDeps,
  name: string,
  sha256: string,
  migrations: ReviewedMigrationSource,
  staged?: InstallWarmPermit,
): Promise<void> {
  const timeout = d.timeoutMs === undefined ? undefined : AbortSignal.timeout(d.timeoutMs);
  const signals = [d.signal, timeout].filter((x): x is AbortSignal => x !== undefined);
  const extensionDb = await connectionOf(d.extensionDb);
  const run = async (connection: ExtensionDbConnection) => {
    // Staged review intents authorize only expansion. They cannot start a host service.
    if (!staged) await assertHostMigrationGrant(d.db, name, sha256, migrations.hostServices);
    // abort-any(rare): once per extension migration
    return migrate(
      connection.url,
      { schema: pluginSchemaName(name), dir: migrations.dir, reviewed: migrations.reviewed },
      {
        connectTimeoutMs: d.connectTimeoutMs,
        signal: signals.length > 0 ? AbortSignal.any(signals) : undefined,
        extensionLogin: connection.login,
        expandOnly: staged !== undefined,
        ...(d.timeoutMs !== undefined && {
          statementTimeoutMs: d.timeoutMs,
          lockTimeoutMs: Math.min(d.timeoutMs, MIGRATION_LOCK_TIMEOUT_MS),
        }),
      },
    );
  };
  try {
    await withExtensionCredential(extensionDb, d.extensionCandidates, run, {
      connectTimeoutMs: d.connectTimeoutMs,
      ...(d.extensionRecovery && { recovery: d.extensionRecovery }),
    });
  } catch (e) {
    if (timeout?.aborted && !d.signal?.aborted) {
      throw new Error(
        `plugin ${name}: migrations did not finish within ${Math.round((d.timeoutMs as number) / 1000)}s (extensionHost.migrationTimeoutSeconds); the migration session was terminated`,
        { cause: e },
      );
    }
    throw e;
  }
}

export async function ensureMigrated(
  d: MigrateLockDeps,
  name: string,
  sha256: string,
  migrations: ReviewedMigrationSource | undefined,
  staged?: InstallWarmPermit,
): Promise<"migrated" | "busy"> {
  const client = new pg.Client({
    connectionString: d.dbUrl,
    ...pgConnectOptions({ connectTimeoutMs: d.connectTimeoutMs }),
  });
  client.on("error", () => {});
  let ran = false;
  try {
    await client.connect();
    const lock = await client.query<{ ok: boolean }>(
      "SELECT pg_try_advisory_lock(hashtext($1)) AS ok",
      [`${MIGRATE_LOCK_PREFIX}${name}`],
    );
    if (lock.rows[0]?.ok !== true) return "busy";
    const targetState = await checkMigrationTarget(d, client, name, sha256, staged);
    if (targetState !== "run") return targetState;
    if (migrations !== undefined) {
      await runExtensionMigrations(d, name, sha256, migrations, staged);
    }
    if (staged) {
      // The install still serves A. Mark only the exact attempt under the migration lock.
      const mark = d.db
        .updateTable("extension_install_attempts")
        .set({ migrated_at: sql<Date>`clock_timestamp()` })
        .where(
          "id",
          "in",
          warmInstallQuery(d.db, staged).where("a.phase", "=", "warming").select("a.id"),
        )
        .compile();
      const result = await client.query(mark.sql, [...mark.parameters]);
      return result.rowCount === 1 ? "migrated" : "busy";
    }
    await client.query(
      "UPDATE capybara.extension_installs SET migrated_sha = $2 WHERE name = $1 AND sha256 = $2",
      [name, sha256],
    );
    ran = true;
  } finally {
    // Closing the session releases the advisory lock (never return a locked connection to a pool).
    await client.end().catch(() => {});
  }
  if (ran) {
    try {
      await d.bus.publish(PLUGINS_MIGRATED_TOPIC, { plugin: name, sha256 });
    } catch (err) {
      d.log?.warn(
        "cannot publish plugins.migrated; other replicas pick it up on the next reconcile",
        {
          plugin: name,
          err,
        },
      );
    }
  }
  return "migrated";
}

/**
 * 目标包里尚未执行过的迁移文件（降级判断，C16：降级仅当目标版本的迁移文件都已执行过）：
 * 按插件 schema 的 `_migrations` 表比对文件名与 checksum（与迁移器相同的 sha256）；改过内容的也算未执行。
 * 插件从没迁移过时返回全部文件。
 */
export async function unrunMigrations(
  name: string,
  files: { file: string; sql: string }[],
  source: ExtensionDbSource,
  connectTimeoutMs?: number,
): Promise<string[]> {
  if (files.length === 0) return [];
  const identity = await connectionOf(source);
  const pool = extensionDbPool(identity, name, {
    rls: "off",
    connectTimeoutMs,
    extensionPoolMax: 1,
  });
  try {
    return await readUnrunMigrations(pool, name, files);
  } finally {
    await pool.destroy();
  }
}

async function readUnrunMigrations(
  db: QueryExecutorProvider,
  name: string,
  files: { file: string; sql: string }[],
): Promise<string[]> {
  const schema = pluginSchemaName(name);
  const exists = await sql<{
    t: string | null;
  }>`SELECT to_regclass(${`"${schema}"._migrations`})::text AS t`.execute(db);
  const done = new Map<string, string>();
  if (exists.rows[0]?.t) {
    const rows = await sql<{
      name: string;
      checksum: string;
    }>`SELECT name, checksum FROM ${sql.table(`${schema}._migrations`)}`.execute(db);
    for (const r of rows.rows) done.set(r.name, r.checksum);
  }
  return files
    .filter((f) => done.get(f.file) !== createHash("sha256").update(f.sql).digest("hex"))
    .map((f) => f.file);
}
