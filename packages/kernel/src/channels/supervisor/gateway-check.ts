import type { Logger } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import type { Redis } from "ioredis";
import type { KernelConfig } from "../../config/schema.js";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { enabledExtensionsQuery } from "../../extensions/enabled.js";
import { KernelConfigService } from "../../infra/config/kernel-config.service.js";
import { KernelDb } from "../../infra/database/kernel-db.js";
import { asPlatform } from "../../infra/database/org-scope.js";
import { LockService } from "../../infra/lock/lock.service.js";
import { LockedCron } from "../../infra/schedule/locked-cron.decorator.js";
import { KERNEL_LOGGER, REDIS } from "../../infra/tokens.js";
import type { KernelLogger } from "../../log.js";
import { GATEWAY_CHECK_JOB } from "../job-ids.js";
import { gatewayMissingWarnedKey, liveGateways, pausedChannelProvider } from "./keys.js";

export { GATEWAY_CHECK_JOB } from "../job-ids.js";

/** The period of the gateway check (`@LockedCron` every minute). */
export const GATEWAY_CHECK_EVERY_MS = 60_000;

/**
 * Warns when channel connections need a gateway and none is live (Ruling R1 / R3 / R4):
 * {@link checkGatewayPresence}, every minute, once across replicas; a worker-role job
 * (`WorkerModule`), as the maintenance job it replaces was. Silent for one lease TTL after this
 * worker process built its providers (the gateways' first heartbeats; the old handler's grace also
 * started at the worker's kernel construction).
 */
@Injectable()
export class GatewayCheckJob {
  /** The start of the grace period: when this process built its providers. */
  private readonly graceFrom = Date.now();

  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(REDIS) private readonly redis: Redis,
    @Inject(KernelConfigService) private readonly config: Pick<KernelConfigService, "get">,
    @Inject(LockService) readonly lockService: LockService,
    @Inject(KERNEL_LOGGER) readonly log: KernelLogger,
  ) {}

  @LockedCron("* * * * *", { name: GATEWAY_CHECK_JOB })
  async run(): Promise<void> {
    await checkGatewayPresence({
      db: this.db.db,
      redis: this.redis,
      locks: this.lockService,
      config: this.config,
      log: this.log,
      graceUntil: this.graceFrom + this.config.get().channels.leaseTtlMs,
    });
  }
}

/**
 * Runs once a minute across replicas ({@link GatewayCheckJob}), per channel plugin (Ruling R3): when a plugin has
 * active connections (not deleted, org not deleted, plugin enabled for the org; long connection or
 * webhook mode, Ruling R4) but no gateway replica with that plugin loaded has a heartbeat newer than
 * one lease TTL (Redis server clock), nobody holds those long connections or answers their webhooks.
 * - Logs one `warn` (naming the plugins) per interval at most across the cluster: a Redis
 *   marker (`LockService.lease`, a `SET NX PX`) a little shorter than the job period, so a
 *   duplicated job or several replicas do not repeat it while each period still gets its line.
 * - Silent before `graceUntil` (this process's start + one lease TTL), so a fresh cluster does not
 *   warn before the gateways' first heartbeat.
 * Returns whether it warned.
 */
export async function checkGatewayPresence(deps: {
  db: KernelSchemaDb;
  redis: Redis;
  locks: Pick<LockService, "lease">;
  config: { get(): Pick<KernelConfig, "channels"> };
  log: Pick<Logger, "warn">;
  everyMs?: number;
  graceUntil?: number;
}): Promise<boolean> {
  if (deps.graceUntil !== undefined && Date.now() < deps.graceUntil) return false;
  // Webhook-mode connections count too (Ruling R4): the webhook route is served only by gateway
  // replicas, so without one their callbacks get no answer either
  // org-filter: deployment-wide count of active connections requiring a gateway
  const rows = await asPlatform("count connections needing a gateway across orgs", () =>
    deps.db
      .selectFrom("channel_connections")
      .innerJoin("orgs", "orgs.id", "channel_connections.org_id")
      .where(({ exists, ref }) =>
        exists(
          enabledExtensionsQuery(
            deps.db,
            ref("channel_connections.org_id"),
            ref("channel_connections.plugin"),
          ),
        ),
      )
      .where(({ exists, not, ref }) =>
        not(exists(pausedChannelProvider(deps.db, ref("channel_connections.plugin")))),
      )
      .select(["channel_connections.plugin", (eb) => eb.fn.countAll<string>().as("n")])
      .where("channel_connections.status", "=", "active")
      .where("channel_connections.deleted_at", "is", null)
      .where("orgs.deleted_at", "is", null)
      .groupBy("channel_connections.plugin")
      .execute(),
  );
  const counts = new Map(rows.map((r) => [r.plugin, Number(r.n)] as const));
  const plugins = [...counts.keys()].filter((p) => (counts.get(p) ?? 0) > 0).sort();
  if (plugins.length === 0) return false;
  const live = await liveGateways(deps.redis, plugins, deps.config.get().channels.leaseTtlMs);
  const missing = plugins.filter((p) => (live.get(p) ?? []).length === 0);
  if (missing.length === 0) return false;
  const everyMs = deps.everyMs ?? GATEWAY_CHECK_EVERY_MS;
  const first = await deps.locks.lease(
    gatewayMissingWarnedKey,
    "1",
    Math.max(Math.ceil(everyMs / 2), everyMs - 5_000),
  );
  if (!first) return false;
  deps.log.warn(
    "active channel connections have no live gateway replica with their plugin loaded; add the gateway role to a process (CAPYBARA_ROLES) that can load the plugin, or they receive no messages",
    {
      plugins: missing,
      connections: missing.reduce((n, p) => n + (counts.get(p) ?? 0), 0),
    },
  );
  return true;
}
