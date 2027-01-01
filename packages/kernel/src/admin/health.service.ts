import { getQueueToken } from "@nestjs/bullmq";
import { Inject, Injectable } from "@nestjs/common";
import type { Queue } from "bullmq";
import type { Redis } from "ioredis";
import { sql } from "kysely";
import { PLUGIN_EFFECT_QUEUE } from "../catalog/scope-sync.js";
import { TEMPLATE_CONNECTORS_QUEUE } from "../catalog/template-connector-jobs.js";
import { CHANNEL_QUEUE_NAME } from "../channels/jobs.js";
import { CLIENT_KILL_EXPOSURE_QUEUE } from "../client/kill-exposure-queue.js";
import {
  EXTERNAL_CALLS_QUEUE,
  LOCAL_SEND_QUEUE,
} from "../conversations/external/external-calls.js";
import { PROMPT_SUGGESTION_QUEUE } from "../conversations/prompt-suggestions.js";
import { TITLE_QUEUE } from "../conversations/titles.js";
import { SERVICE_EVENTS_QUEUE } from "../device-access/service-events.js";
import { EVAL_QUEUE_NAME } from "../evals/jobs.js";
import { EXTENSION_DB_RECONCILE_QUEUE } from "../extensions/db-login-jobs.js";
import { LIFECYCLE_QUEUE } from "../extensions/lifecycle-hooks.js";
import { ExtensionRegistry } from "../extensions/registry.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform } from "../infra/database/org-scope.js";
import { type LiveReplica, ReplicaPresence } from "../infra/presence/replica-presence.js";
import { KERNEL_LOGGER, REDIS } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import { readDeploymentPrivateEndpointGaps } from "../net/private-endpoint-preflight.js";
import { PUSH_QUEUE } from "../push/jobs.js";
import { MAINTENANCE_QUEUE_NAME } from "../runtime/maintenance-queue.js";
import { RUN_QUEUE_NAME, SUBAGENT_RUN_QUEUE_NAME } from "../runtime/run-jobs.js";
import { USAGE_REPORT_QUEUE } from "../runtime/usage-report-jobs.js";
import { DeviceProviders, servesDialIn } from "../sandbox/providers.js";
import { CONNECTOR_TOOLS_QUEUE } from "../tools/connector-tools-jobs.js";
import { TOOL_WATCH_QUEUE } from "../tools/tool-watch-queue.js";
import { KERNEL_VERSION } from "../version.js";

/** The kernel's own queues, in the order the overview lists them (extension queues are not read). */
export const KERNEL_QUEUE_NAMES = [
  RUN_QUEUE_NAME,
  SUBAGENT_RUN_QUEUE_NAME,
  CHANNEL_QUEUE_NAME,
  MAINTENANCE_QUEUE_NAME,
  TOOL_WATCH_QUEUE,
  PLUGIN_EFFECT_QUEUE,
  TITLE_QUEUE,
  PROMPT_SUGGESTION_QUEUE,
  USAGE_REPORT_QUEUE,
  EVAL_QUEUE_NAME,
  LIFECYCLE_QUEUE,
  PUSH_QUEUE,
  CONNECTOR_TOOLS_QUEUE,
  TEMPLATE_CONNECTORS_QUEUE,
  SERVICE_EVENTS_QUEUE,
  LOCAL_SEND_QUEUE,
  EXTERNAL_CALLS_QUEUE,
  EXTENSION_DB_RECONCILE_QUEUE,
  CLIENT_KILL_EXPOSURE_QUEUE,
] as const;

/** How long each source's reads may take before the answer marks it unavailable. */
export const HEALTH_READ_TIMEOUT_MS = 3_000;

const DAY_MS = 24 * 60 * 60 * 1000;

/** A live replica as the overview shows it. */
export interface AdminHealthReplica {
  /** The process id (the one extension status rows and the gateway heartbeat use). */
  id: string;
  roles: LiveReplica["roles"];
  version: string;
  startedAt: string;
  httpReplicaId: string | null;
}

/** One kernel queue: counts only, never job data or a failure text (spec §9). */
export interface AdminHealthQueue {
  name: (typeof KERNEL_QUEUE_NAMES)[number];
  /** Waiting to be picked up (a paused queue keeps them here too), prioritized ones included. */
  waiting: number;
  active: number;
  /** Delayed: scheduled for later, or waiting out a retry backoff. */
  delayed: number;
  /** Failed jobs still kept (each queue keeps the last 5000). */
  failed: number;
  /** Of those, the ones that failed in the last 24 hours (by `finishedOn`). */
  failedLastDay: number;
}

/** A source the answer could not read right now (its numbers are null). */
export type AdminHealthSource = "redis" | "database";

/**
 * The admin overview's 运行状况 (`GET /api/v1/admin/overview/health`, admin overview spec §5.2,
 * §6.2). Each source degrades on its own: when Redis does not answer, `replicas`, `roles`,
 * `queues`, `channels.online` / `.offline` and `devices.online` are null; when PostgreSQL does
 * not, the channel, device and sandbox numbers read from it are null; `unavailable` names them.
 */
export interface AdminHealth {
  kernel: { version: string };
  /** Live replicas (presence beat within its window), oldest start first. */
  replicas: AdminHealthReplica[] | null;
  /** Live replicas per role (a replica with several roles counts in each). */
  roles: { api: number; worker: number; gateway: number } | null;
  queues: AdminHealthQueue[] | null;
  /**
   * Channel connections of orgs not deleted (deleted connections are not counted):
   * - `online`: long connections held by a live gateway replica now (the replicas' own counts);
   * - `offline`: active long-connection connections no replica holds (`max(0, active − online)`):
   *   waiting for a gateway, backing off after a failure, or their plugin is off in the org;
   * - `webhook`: active connections in webhook mode (callbacks, nothing to hold);
   * - `disabled` / `error`: connections in that status, whatever their mode.
   */
  channels: {
    online: number | null;
    offline: number | null;
    webhook: number | null;
    disabled: number | null;
    error: number | null;
  };
  /**
   * Live devices (not deleted, org not deleted) per provider (most first); `dialIn`: those of the
   * providers loaded here that serve their devices over the dial-in channel; `online`: the devices
   * whose connection a live replica holds (lease held), at most `dialIn`.
   */
  devices: {
    online: number | null;
    dialIn: number | null;
    byProvider: { provider: string; devices: number }[] | null;
  };
  /** Sandbox instances by status, and running ones per provider (most first). */
  sandboxes: {
    running: number;
    suspended: number;
    byProvider: { provider: string; running: number }[];
  } | null;
  /** Up to ten recent retention blockers, oldest due first. Recovery holds are expected. */
  retentionBlockers: { workId: string; orgId: string | null; reason: string }[] | null;
  /**
   * Installed bootstrap plugins whose private platform endpoint no `net.privateEndpoints` alias
   * grants to them (`net/private-endpoint-preflight.ts`); `blocking`: the installed version
   * reaches it through `ctx.net`, so it is unreachable now. `message` names the config to add.
   */
  privateEndpointGaps:
    | {
        plugin: string;
        kind: "missing" | "narrow" | "address" | "unresolved" | "undeclared";
        origin: string;
        alias: string;
        ctxNet: boolean | null;
        field?: string;
        blocking: boolean;
        message: string;
        env: string;
      }[]
    | null;
  /**
   * The dotted config paths of this replica whose invalid value fell back to the preset or the
   * default, and unknown capacity keys that were dropped, sorted (#1466): the kernel runs, but not
   * with what was written. Empty when the config is clean.
   */
  configFallbacks: string[];
  unavailable: AdminHealthSource[];
}

interface RedisFacts {
  replicas: LiveReplica[];
  queues: AdminHealthQueue[];
}

interface DbFacts {
  retentionBlockers: NonNullable<AdminHealth["retentionBlockers"]>;
  channels: { status: string; mode: string; n: number }[];
  devices: { provider: string | null; n: number }[];
  instances: { provider: string | null; status: string; n: number }[];
}

/** Rejects when `p` does not settle within `ms` (a down Redis makes commands wait, not fail). */
function within<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer within ${ms} ms`)), ms);
    timer.unref?.();
  });
  p.catch(() => {}); // a late rejection after the timeout is not unhandled
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Reads the platform's health for the admin overview: the live replicas (replica presence), the
 * kernel queues (BullMQ counts plus a ZCOUNT of each failed set over the last 24 hours, the set's
 * score being `finishedOn`), and channel, device and sandbox counts (grouped PostgreSQL counts,
 * plus the connections the live replicas report holding). Not cached: it is cheap, and stale health
 * misleads. Reads the shared queue instances (no connection per request).
 */
@Injectable()
export class AdminHealthService {
  private readonly queues: Queue[];

  constructor(
    @Inject(ReplicaPresence) private readonly presence: Pick<ReplicaPresence, "live">,
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(REDIS) private readonly redis: Pick<Redis, "zcount" | "status">,
    @Inject(KERNEL_LOGGER) private readonly log: Pick<KernelLogger, "warn">,
    @Inject(DeviceProviders) private readonly providers: Pick<DeviceProviders, "forDevice">,
    @Inject(KernelConfigService)
    private readonly config: Pick<KernelConfigService, "get" | "configFallbacks">,
    @Inject(getQueueToken(RUN_QUEUE_NAME)) runs: Queue,
    @Inject(getQueueToken(SUBAGENT_RUN_QUEUE_NAME)) subagentRuns: Queue,
    @Inject(getQueueToken(CHANNEL_QUEUE_NAME)) channels: Queue,
    @Inject(getQueueToken(MAINTENANCE_QUEUE_NAME)) maintenance: Queue,
    @Inject(getQueueToken(TOOL_WATCH_QUEUE)) toolWatch: Queue,
    @Inject(getQueueToken(PLUGIN_EFFECT_QUEUE)) pluginScope: Queue,
    @Inject(getQueueToken(TITLE_QUEUE)) titles: Queue,
    @Inject(getQueueToken(PROMPT_SUGGESTION_QUEUE)) suggestions: Queue,
    @Inject(getQueueToken(USAGE_REPORT_QUEUE)) usageReport: Queue,
    @Inject(getQueueToken(EVAL_QUEUE_NAME)) evals: Queue,
    @Inject(getQueueToken(LIFECYCLE_QUEUE)) lifecycle: Queue,
    @Inject(getQueueToken(PUSH_QUEUE)) push: Queue,
    @Inject(getQueueToken(CONNECTOR_TOOLS_QUEUE)) connectorTools: Queue,
    @Inject(getQueueToken(TEMPLATE_CONNECTORS_QUEUE)) templateConnectors: Queue,
    @Inject(getQueueToken(SERVICE_EVENTS_QUEUE)) serviceEvents: Queue,
    @Inject(getQueueToken(LOCAL_SEND_QUEUE)) localSends: Queue,
    @Inject(getQueueToken(EXTERNAL_CALLS_QUEUE)) externalCalls: Queue,
    @Inject(getQueueToken(EXTENSION_DB_RECONCILE_QUEUE)) extensionDbReconcile: Queue,
    @Inject(getQueueToken(CLIENT_KILL_EXPOSURE_QUEUE)) clientKillExposure: Queue,
    /** Whether an extension runs in-process here (the private endpoint diagnosis). */
    @Inject(ExtensionRegistry) private readonly registry: Pick<ExtensionRegistry, "current">,
  ) {
    // the order of KERNEL_QUEUE_NAMES
    this.queues = [
      runs,
      subagentRuns,
      channels,
      maintenance,
      toolWatch,
      pluginScope,
      titles,
      suggestions,
      usageReport,
      evals,
      lifecycle,
      push,
      connectorTools,
      templateConnectors,
      serviceEvents,
      localSends,
      externalCalls,
      extensionDbReconcile,
      clientKillExposure,
    ];
  }

  async read(): Promise<AdminHealth> {
    const redisRead = within(this.readRedis(), HEALTH_READ_TIMEOUT_MS);
    // org-filter: deployment-wide counts of live channels, devices and sandbox instances
    const dbRead = asPlatform("read deployment health counts", () => this.readDb());
    const [r, d, g] = await Promise.allSettled([
      redisRead,
      within(dbRead, HEALTH_READ_TIMEOUT_MS),
      within(this.readPrivateEndpointGaps(), HEALTH_READ_TIMEOUT_MS),
    ]);
    if (g.status === "rejected") {
      this.log.warn("admin health: cannot check private endpoints", { err: g.reason });
    }
    const unavailable: AdminHealthSource[] = [];
    const redis = r.status === "fulfilled" ? r.value : null;
    if (r.status === "rejected") {
      unavailable.push("redis");
      this.log.warn("admin health: cannot read Redis", { err: r.reason });
    }
    const db = d.status === "fulfilled" ? d.value : null;
    if (d.status === "rejected") {
      unavailable.push("database");
      this.log.warn("admin health: cannot read the database", { err: d.reason });
    }

    const replicas = redis?.replicas ?? null;
    const sum = (k: "channelsHeld" | "devicesConnected") =>
      replicas === null ? null : replicas.reduce((n, x) => n + x[k], 0);
    const online = sum("channelsHeld");
    const channelCount = (f: (c: DbFacts["channels"][number]) => boolean) =>
      db === null ? null : db.channels.filter(f).reduce((n, c) => n + c.n, 0);
    const longActive = channelCount((c) => c.status === "active" && c.mode === "long_connection");

    const devices = this.buildDevices(sum("devicesConnected"), db);
    const sandboxes = buildSandboxes(db);

    return {
      kernel: { version: KERNEL_VERSION },
      replicas:
        replicas?.map((x) => ({
          id: x.id,
          roles: x.roles,
          version: x.version,
          startedAt: x.startedAt,
          httpReplicaId: x.httpReplicaId,
        })) ?? null,
      roles:
        replicas === null
          ? null
          : {
              api: replicas.filter((x) => x.roles.includes("api")).length,
              worker: replicas.filter((x) => x.roles.includes("worker")).length,
              gateway: replicas.filter((x) => x.roles.includes("gateway")).length,
            },
      queues: redis?.queues ?? null,
      channels: {
        online,
        offline: online === null || longActive === null ? null : Math.max(0, longActive - online),
        webhook: channelCount((c) => c.status === "active" && c.mode === "webhook"),
        disabled: channelCount((c) => c.status === "disabled"),
        error: channelCount((c) => c.status === "error"),
      },
      devices,
      sandboxes,
      retentionBlockers: db?.retentionBlockers ?? null,
      privateEndpointGaps: g.status === "fulfilled" ? g.value : null,
      configFallbacks: [...this.config.configFallbacks()],
      unavailable,
    };
  }

  private buildDevices(connected: number | null, db: DbFacts | null): AdminHealth["devices"] {
    // Each replica counts only the devices whose lease it holds, so a device is online on at most
    // one; the clamp covers a lease handover in flight and devices deleted while still connected
    const dialIn =
      db === null
        ? null
        : db.devices.reduce((n, d) => {
            const p = this.providers.forDevice(d.provider);
            return p !== undefined && servesDialIn(p) ? n + d.n : n;
          }, 0);
    const online = connected === null || dialIn === null ? connected : Math.min(connected, dialIn);
    const byProvider =
      db === null
        ? null
        : db.devices
            .flatMap((d) => (d.provider === null ? [] : [{ provider: d.provider, devices: d.n }]))
            .sort((a, b) => b.devices - a.devices || a.provider.localeCompare(b.provider));
    return { online, dialIn, byProvider };
  }

  private async readRedis(): Promise<RedisFacts> {
    // Fail fast while a connection is down: ioredis queues commands until it reconnects (the
    // BullMQ connections retry forever, maxRetriesPerRequest null), so with the page polling every
    // 30 s the reads would pile up in the offline queues instead of reporting Redis unavailable
    if (this.redis.status !== "ready") throw new Error(`redis is ${this.redis.status}`);
    for (const q of this.queues) {
      const status = (await q.getBackend().client).status;
      if (status !== "ready") throw new Error(`queue ${q.name} connection is ${status}`);
    }
    const since = Date.now() - DAY_MS;
    const [replicas, queues] = await Promise.all([
      this.presence.live(),
      Promise.all(
        this.queues.map(async (q, i): Promise<AdminHealthQueue> => {
          const [c, failedLastDay] = await Promise.all([
            q.getJobCounts("wait", "prioritized", "active", "delayed", "failed"),
            // the failed set is scored by finishedOn (pinned by the health test)
            this.redis.zcount(q.toKey("failed"), since, "+inf"),
          ]);
          return {
            name: KERNEL_QUEUE_NAMES[i] as AdminHealthQueue["name"],
            waiting: (c.wait ?? 0) + (c.prioritized ?? 0),
            active: c.active ?? 0,
            delayed: c.delayed ?? 0,
            failed: c.failed ?? 0,
            failedLastDay,
          };
        }),
      ),
    ]);
    return { replicas, queues };
  }

  /** The installed brokered pins' private endpoint gaps (resolves their hosts). */
  /**
   * The private endpoint gaps: the installed brokered pins (`privateEndpointGaps`) and every URL
   * field of an enabled extension (`platformUrlGaps`). Resolves their hosts.
   */
  private async readPrivateEndpointGaps(): Promise<
    NonNullable<AdminHealth["privateEndpointGaps"]>
  > {
    const gaps = await readDeploymentPrivateEndpointGaps(
      this.db.db,
      this.config.get(),
      (plugin) => this.registry.current(plugin)?.isolated === false,
    );
    return gaps.map(({ plugin, kind, origin, alias, ctxNet, field, blocking, message, env }) => ({
      plugin,
      kind,
      origin,
      alias,
      ctxNet,
      ...(field !== undefined && { field }),
      blocking,
      message,
      env,
    }));
  }

  private async readDb(): Promise<DbFacts> {
    const db = this.db.db;
    const [channels, devices, instances, retentionBlockers] = await Promise.all([
      db
        .selectFrom("channel_connections as c")
        .innerJoin("orgs as o", "o.id", "c.org_id")
        .select(["c.status as status", "c.inbound_mode as mode"])
        .select(sql<string>`count(*)`.as("n"))
        .where("c.deleted_at", "is", null)
        .where("o.deleted_at", "is", null)
        .groupBy(["c.status", "c.inbound_mode"])
        .execute(),
      db
        .selectFrom("devices as d")
        .innerJoin("orgs as o", "o.id", "d.org_id")
        .select(["d.provider as provider"])
        .select(sql<string>`count(*)`.as("n"))
        .where("d.deleted_at", "is", null)
        .where("o.deleted_at", "is", null)
        .groupBy("d.provider")
        .execute(),
      // the partial indexes on device_instances (running / live) serve these statuses; an
      // instance of a deleted org is left out like its channels and devices
      db
        .selectFrom("device_instances as i")
        .innerJoin("orgs as o", "o.id", "i.org_id")
        .select(["i.provider as provider", "i.status as status"])
        .select(sql<string>`count(*)`.as("n"))
        .where("i.status", "in", ["running", "suspended"])
        .where("o.deleted_at", "is", null)
        .groupBy(["i.provider", "i.status"])
        .execute(),
      asPlatform("read retention blockers across organizations", () => {
        // org-filter: deployment-wide retention blockers for the super admin health overview
        return db
          .selectFrom(
            db
              .selectFrom("retention_work")
              .select(["id as workId", "org_id as orgId", "blocked_reason as reason", "due_at"])
              .where("state", "=", "blocked")
              .where("blocked_reason", "!=", "recovery_hold")
              .unionAll(
                db
                  .selectFrom("data_erasure_requests")
                  .select(["id as workId", "org_id as orgId", "blocked_reason as reason", "due_at"])
                  .where("stage", "!=", "done")
                  .where("blocked_reason", "is not", null)
                  .where("blocked_reason", "!=", "recovery-hold"),
              )
              .as("blocked"),
          )
          .select(["workId", "orgId", "reason"])
          .orderBy("due_at")
          .orderBy("workId")
          .limit(10)
          .execute();
      }),
    ]);
    return {
      retentionBlockers: retentionBlockers.map((row) => ({
        ...row,
        reason: row.reason ?? "processing_failed",
      })),
      channels: channels.map((c) => ({ status: c.status, mode: c.mode, n: Number(c.n) })),
      devices: devices.map((d) => ({ provider: d.provider, n: Number(d.n) })),
      instances: instances.map((i) => ({
        provider: i.provider,
        status: i.status,
        n: Number(i.n),
      })),
    };
  }
}

function buildSandboxes(db: DbFacts | null): AdminHealth["sandboxes"] {
  if (db === null) return null;
  const byProvider = new Map<string, number>();
  let running = 0;
  let suspended = 0;
  for (const i of db.instances) {
    if (i.status === "suspended") suspended += i.n;
    if (i.status !== "running") continue;
    running += i.n;
    if (i.provider !== null) {
      byProvider.set(i.provider, (byProvider.get(i.provider) ?? 0) + i.n);
    }
  }
  return {
    running,
    suspended,
    byProvider: [...byProvider]
      .map(([provider, n]) => ({ provider, running: n }))
      .sort((a, b) => b.running - a.running || a.provider.localeCompare(b.provider)),
  };
}
