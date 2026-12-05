import {
  createDb,
  initProvisionerUrlProblem,
  KernelConfigSchema,
  type KernelLogger,
  loadConfig,
  MIN_SPLIT_PG_VERSION_NUM,
  migrateAll,
  secretValues,
  splitRolesVersionMessage,
} from "@capybara-hq/kernel";

/** Oldest supported PostgreSQL (`server_version_num`): migrations use `UNIQUE NULLS NOT DISTINCT`. */
export const MIN_PG_VERSION_NUM = 150_000;

/** The server's version: `server_version_num` (e.g. 170002) and `server_version` (e.g. "17.2"). */
export type ServerVersion = { num: number; text: string };

/** Reads the PostgreSQL server version over one short-lived connection. */
export async function queryServerVersion(
  url: string,
  connectTimeoutMs: number,
): Promise<ServerVersion> {
  const db = createDb(url, 1, undefined, { connectTimeoutMs });
  try {
    const row = await db
      .selectNoFrom((eb) => [
        eb.fn<string>("current_setting", [eb.val("server_version_num")]).as("num"),
        eb.fn<string>("current_setting", [eb.val("server_version")]).as("text"),
      ])
      .executeTakeFirstOrThrow();
    return { num: Number(row.num), text: String(row.text) };
  } finally {
    await db.destroy();
  }
}

export type MigrateDeps = {
  /** Injected in tests; defaults to querying the configured database. */
  serverVersion?: (url: string, connectTimeoutMs: number) => Promise<ServerVersion>;
};

/** `capybara migrate`：跑内核与所有已配置插件的迁移，返回退出码（0 成功 / 1 失败）。 */
export async function runMigrate(
  log: KernelLogger,
  env: NodeJS.ProcessEnv,
  deps: MigrateDeps = {},
): Promise<number> {
  try {
    const config = await loadConfig(env);
    log.addSecrets(secretValues(KernelConfigSchema, config));
    log.setLevel(config.log.level);
    const version = await (deps.serverVersion ?? queryServerVersion)(
      config.db.migrationUrl ?? config.db.url,
      config.db.connectTimeoutMs,
    );
    if (!(version.num >= MIN_PG_VERSION_NUM)) {
      log.error(`PostgreSQL 15 or newer is required (found ${version.text})`);
      return 1;
    }
    if (config.db.mode === "split" && !(version.num >= MIN_SPLIT_PG_VERSION_NUM)) {
      log.error(splitRolesVersionMessage(version.text));
      return 1;
    }
    const provisioner = initProvisionerUrlProblem(config.db);
    if (provisioner !== undefined) {
      log.error(provisioner);
      return 1;
    }
    const results = await migrateAll(config, {
      onSecrets: (values) => log.addSecrets(values),
      onConversion: (report) => {
        if (report.alreadySplit) {
          log.info("the database already uses split roles; the conversion did nothing");
          return;
        }
        log.info("converted the database to split roles", {
          created: report.extensions.filter((e) => !e.adopted).map((e) => e.name),
          adopted: report.extensions.filter((e) => e.adopted).map((e) => e.name),
          disabled: report.extensions.filter((e) => e.desired === "disabled").map((e) => e.name),
        });
        for (const { login, grantor } of report.revokedForeignGrants) {
          log.info("revoked database privileges another role had granted an adopted login", {
            login,
            grantor,
          });
        }
        for (const { login, member } of report.revokedMembers) {
          log.info("revoked another role's membership in an adopted login", { login, member });
        }
        for (const message of report.revokedSchemaGrants) log.info(message);
      },
      onLoginPending: (plugins) => {
        log.info(
          "extensions whose database login is not ready yet were not migrated; the kernel migrates each once its login is reconciled (init runs capybara extensions db-login reconcile)",
          { plugins },
        );
      },
      onPending: (pending) => {
        log.warn(
          "extensions awaiting permission approval were not migrated; run `capybara extensions review`",
          { plugins: pending.map((p) => p.plugin) },
        );
      },
    });
    for (const r of results) {
      log.info("migrations applied", { schema: r.schema, applied: r.applied });
    }
    log.info("migrate finished");
    return 0;
  } catch (e) {
    log.error("migrate failed", { err: e });
    return 1;
  }
}
