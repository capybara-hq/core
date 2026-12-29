import { randomUUID } from "node:crypto";
import {
  CHANNEL_EXTENSION_POINT,
  type ExtensionContext,
  type Logger,
} from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import type { Redis } from "ioredis";
import { secretValues } from "../config/fields.js";
import { ApiError } from "../errors.js";
import { enabledExtensionsQuery } from "../extensions/enabled.js";
import { ExtensionRegistry } from "../extensions/registry.js";
import { ReplicaStatusStore } from "../extensions/sources.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform, withOrgScope } from "../infra/database/org-scope.js";
import { type LeaseHandle, LockService } from "../infra/lock/lock.service.js";
import { recordChannelFailure } from "../infra/metrics/kernel-metrics.js";
import { KERNEL_BUS, KERNEL_LOGGER, REDIS } from "../infra/tokens.js";
import { createRedactor } from "../log.js";
import {
  CHANNEL_CHANGED_TOPIC,
  ChannelConnections,
  channelBackoffKey,
  channelFailsKey,
} from "./connections.service.js";
import { ChannelInbound } from "./inbound.js";
import { DELIVERY_ERROR_PREFIX } from "./outbound.js";
import {
  checkGatewayPresence,
  GATEWAY_CHECK_EVERY_MS,
  GATEWAY_CHECK_JOB,
  GatewayCheckJob,
} from "./supervisor/gateway-check.js";
import {
  CHANNEL_HANDOFF_TOPIC,
  channelHandoffKey,
  channelLeaseKey,
  errMsg,
  FAILS_TTL_SECONDS,
  gatewayMissingWarnedKey,
  gatewayReplicasKey,
  HEARTBEAT,
  type Held,
  liveGateways,
  MAX_BACKOFF_MS,
  MAX_ERROR_CHARS,
  pausedChannelProvider,
  SETTLE_MS,
  shareTarget,
} from "./supervisor/keys.js";

export {
  CHANNEL_HANDOFF_TOPIC,
  channelHandoffKey,
  channelLeaseKey,
  checkGatewayPresence,
  GATEWAY_CHECK_EVERY_MS,
  GATEWAY_CHECK_JOB,
  GatewayCheckJob,
  gatewayMissingWarnedKey,
  gatewayReplicasKey,
  liveGateways,
  shareTarget,
};

/**
 * Channel long-connection leader election (runs only on the gateway role: a provider of
 * `GatewayModule`, started and stopped by `KernelLifecycle` through `GatewayRole` after extension
 * loading). Each replica runs two independent loops on `channels.scanIntervalMs` (default 10 s):
 * - Heartbeat loop: writes this replica's gateway heartbeat and renews leases held by this process.
 *   It avoids slow work (no release waits, no DB queries) so a slow-exiting plugin cannot stall
 *   renewals for other connections.
 * - Scan loop: rechecks that held connections are still active, non-deleted, and enabled for their
 *   org (releasing in the background otherwise), then scans unheld connections and calls plugin
 *   `connect` (with `signal`) after acquiring the lease (`LockService.hold`).
 * The lease `capk:channel-lease:<id>` (value: this replica's random token, TTL
 * `channels.leaseTtlMs`, default 30 s) is renewed by `LockService` (every TTL/3, plus once in the
 * heartbeat loop). A lost lease (overwritten or expired, or no successful renewal by the renewal
 * deadline) aborts at once and is not released (it is no longer ours).
 * When a connection is disabled, deleted, or reconfigured (kernel bus `channel.changed` or scan
 * recheck), abort, wait for `connect` to return, and release the lease so any replica reconnects
 * with the new config. Reconnect broadcasts arriving between lease acquisition and `connect` start
 * are recorded and trigger an immediate release once started.
 * If `connect` throws or returns early, record `last_error`, set an exponential backoff key in
 * Redis (capped at 5 minutes), and release the lease for any replica to retry.
 * Fair share (E11-B): the heartbeat loop writes this replica's heartbeat into `capk:gateway-replicas`;
 * each scan computes this replica's target from the runnable count and the live replicas
 * (`shareTarget`), stops claiming at the target and, when above it, gives back one connection per
 * round (the most recently connected) with a handoff marker. Exactly one holder per connection is
 * still guaranteed by the lease alone; the share only decides who claims.
 * On shutdown, abort all long connections, release leases, and wait for in-flight `onEvent`
 * enqueues to finish. Held connections, leases, and timers are process-local resources; cross-replica
 * state (leases, backoff, failure counts) lives in Redis.
 */
@Injectable()
export class ChannelSupervisor {
  private readonly held = new Map<string, Held>();
  /** Connections whose lease was acquired and config is loading; tracks reconnect broadcasts during load. */
  private readonly connecting = new Map<string, { reconnect: boolean }>();
  /** In-progress releases (`stop()` waits for all of them to settle). */
  private readonly releasing = new Set<Promise<void>>();
  /** In-flight `onEvent` calls (dedupe + enqueue, fast): `stop()` waits so queues stay open until acked. */
  private readonly inflight = new Set<Promise<void>>();
  private readonly loops: {
    timer?: NodeJS.Timeout | undefined;
    running?: Promise<void> | undefined;
  }[] = [];
  private stopped = false;
  private unsubscribe: (() => Promise<void>) | undefined;
  private unsubscribeHandoff: (() => Promise<void>) | undefined;
  /** Scans run one at a time (periodic and nudged), so share counts are never raced. */
  private scanChain: Promise<void> = Promise.resolve();
  /** Plugins this replica heartbeats for (to ZREM when a plugin goes away and on stop). */
  private heartbeated = new Set<string>();
  /** A claim-only scan is queued and has not started yet: further nudges until then are dropped. */
  private claimQueued = false;
  /**
   * This process's replica id (`ReplicaStatusStore.replicaId`), the member of the gateway heartbeat
   * ZSET. Not `http.replicaId`, which is optional and may repeat across replicas.
   */
  readonly replicaId: string;
  /** Called at the start of every scan round (`claimOnly` for handoff nudges); for tests / metrics. */
  onScan: ((claimOnly: boolean) => void) | undefined;

  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(REDIS) private readonly redis: Redis,
    @Inject(KERNEL_BUS) private readonly bus: ExtensionContext["bus"],
    @Inject(LockService) private readonly locks: Pick<LockService, "hold">,
    @Inject(ChannelConnections)
    private readonly connections: Pick<ChannelConnections, "runtime" | "assertProviderAvailable">,
    /** The channel extensions loaded in this process (`channel@1` providers). */
    @Inject(ExtensionRegistry) private readonly registry: Pick<ExtensionRegistry, "list">,
    /** Events from a plugin's `connect` (dedupe and enqueue; ack after it resolves). */
    @Inject(ChannelInbound) private readonly inbound: Pick<ChannelInbound, "onEvent">,
    @Inject(KernelConfigService) private readonly config: Pick<KernelConfigService, "get">,
    @Inject(KERNEL_LOGGER) private readonly log: Pick<Logger, "warn" | "error">,
    @Inject(ReplicaStatusStore) replicaStatus: Pick<ReplicaStatusStore, "replicaId">,
  ) {
    this.replicaId = replicaStatus.replicaId;
  }

  /** Names of `channel@1` plugins loaded in this process. */
  private localPlugins(): string[] {
    return this.registry
      .list("channel")
      .filter((e) => e.capability === CHANNEL_EXTENSION_POINT)
      .map((e) => e.plugin);
  }

  async start(): Promise<void> {
    this.unsubscribe = await this.bus.subscribe(CHANNEL_CHANGED_TOPIC, (payload) => {
      const m = payload as { connectionId?: unknown; reconnect?: unknown } | null;
      const id = m?.connectionId;
      if (m?.reconnect !== true || typeof id !== "string") return;
      if (this.held.has(id)) this.releaseInBackground(id);
      else {
        const c = this.connecting.get(id);
        if (c) c.reconnect = true;
      }
    });
    // Another replica handed a connection back: claim right away instead of waiting for the next
    // round. Claim only (no hand-back), so hand-backs stay at one per plugin per scan round.
    // Nudges coalesce: at most one claim-only scan waits behind the one running; nudges for a
    // plugin not loaded here are ignored.
    this.unsubscribeHandoff = await this.bus.subscribe(CHANNEL_HANDOFF_TOPIC, (payload) => {
      const m = payload as { replicaId?: unknown; plugin?: unknown } | null;
      if (this.stopped || m?.replicaId === this.replicaId || this.claimQueued) return;
      if (typeof m?.plugin !== "string" || !this.localPlugins().includes(m.plugin)) return;
      this.claimQueued = true;
      const run = this.exclusive(() => {
        this.claimQueued = false;
        return this.scan(true);
      });
      this.track(run).catch((err: unknown) =>
        this.log.error("channel supervisor scan failed", { err }),
      );
    });
    this.loop("heartbeat", () => this.heartbeatRound());
    this.loop("scan", () =>
      this.exclusive(async () => {
        await this.recheckHeld();
        if (!this.stopped) await this.scan(false);
      }),
    );
  }

  /** Runs `fn` after any scan in progress. */
  private exclusive(fn: () => Promise<void>): Promise<void> {
    const p = this.scanChain.then(fn);
    this.scanChain = p.catch(() => {});
    return p;
  }

  /** Periodic loop: schedules the next round `scanIntervalMs` after the previous completes; first round runs immediately. */
  private loop(name: string, fn: () => Promise<void>): void {
    const st: { timer?: NodeJS.Timeout | undefined; running?: Promise<void> | undefined } = {};
    this.loops.push(st);
    const run = (ms: number) => {
      if (this.stopped) return;
      st.timer = setTimeout(() => {
        st.running = fn()
          .catch((err) => this.log.error(`channel supervisor ${name} failed`, { err }))
          .finally(() => {
            st.running = undefined;
            run(this.config.get().channels.scanIntervalMs);
          });
      }, ms);
      st.timer.unref?.();
    };
    run(0);
  }

  /**
   * One heartbeat round: the heartbeat first, then one renewal of every lease held (on top of
   * `LockService`'s own), so a crashed replica's heartbeat goes stale no later than its leases
   * expire and the survivors' share already excludes it when those connections free up.
   */
  private async heartbeatRound(): Promise<void> {
    const ttl = this.config.get().channels.leaseTtlMs;
    await this.heartbeat(ttl);
    await Promise.all(
      [...this.held].map(async ([id, h]) => {
        // false marks the lease lost (`lost` aborts, the connection drops); a Redis error is the
        // watchdog's to log and judge (lost at the renewal deadline)
        const ok = await h.lease.renew().catch(() => undefined);
        if (ok === true) await withOrgScope(h.orgId, () => this.afterRenew(id, h, ttl));
        // false: the key is gone or taken, or the lease was already lost (`drop` is idempotent)
        else if (ok === false) this.drop(id, h);
      }),
    );
  }

  /**
   * Writes this replica's heartbeat into the ZSET of every channel plugin loaded here (trimming
   * members older than one TTL; the keys expire too) and leaves the ZSETs of plugins no longer
   * loaded. Uses the Redis server clock.
   */
  private async heartbeat(ttl: number): Promise<void> {
    if (this.stopped) return;
    const plugins = [...new Set(this.localPlugins())];
    const gone = [...this.heartbeated].filter((p) => !plugins.includes(p));
    if (plugins.length === 0 && gone.length === 0) return;
    try {
      await this.redis.eval(
        HEARTBEAT,
        plugins.length,
        ...plugins.map(gatewayReplicasKey),
        this.replicaId,
        ttl,
        ...gone.map(gatewayReplicasKey),
      );
      this.heartbeated = new Set(plugins);
    } catch (err) {
      this.log.warn("gateway heartbeat failed", { err });
    }
  }

  /**
   * This replica's share target per plugin for the round. Live replicas of a plugin are its
   * heartbeat members newer than one TTL plus this replica itself (its own heartbeat may not be
   * written yet on the first round).
   */
  private async targets(runnable: Map<string, number>): Promise<Map<string, number>> {
    const { leaseTtlMs: ttl, shareSlack } = this.config.get().channels;
    const plugins = [...runnable.keys()];
    const live = await liveGateways(this.redis, plugins, ttl);
    const out = new Map<string, number>();
    for (const p of plugins) {
      const members = [...new Set([...(live.get(p) ?? []), this.replicaId])].sort();
      const rank = members.indexOf(this.replicaId);
      out.set(p, shareTarget(runnable.get(p) ?? 0, members.length, shareSlack, rank));
    }
    return out;
  }

  /** How many long connections this process holds now (replica presence reports it). */
  heldCount(): number {
    return this.held.size;
  }

  private heldOf(plugin: string): number {
    let n = 0;
    for (const h of this.held.values()) if (h.plugin === plugin) n++;
    return n;
  }

  /**
   * Gives back the most recently connected connection of `plugin`, leaving a handoff marker first;
   * once its lease is released, nudges the other replicas to claim it.
   */
  private async handOff(plugin: string): Promise<void> {
    let latest: [string, Held] | undefined;
    for (const e of this.held) {
      if (e[1].plugin !== plugin) continue;
      if (!latest || e[1].startedAt > latest[1].startedAt) latest = e;
    }
    if (!latest) return;
    const [id] = latest;
    const px = this.config.get().channels.scanIntervalMs * 2;
    await this.redis.set(channelHandoffKey(id), this.replicaId, "PX", px);
    this.releaseInBackground(id, this.nudge(plugin));
  }

  /** After-release callback: tells the other replicas a connection of `plugin` is free to claim. */
  private nudge(plugin: string): () => Promise<void> {
    return () =>
      this.bus
        .publish(CHANNEL_HANDOFF_TOPIC, { plugin, replicaId: this.replicaId })
        .catch((err: unknown) => this.log.warn("cannot publish channel handoff", { err }));
  }

  /**
   * A renewal succeeded: one lease period connected in a row clears the failure count and the
   * connection's `last_error`, so a failure the connection has recovered from does not stay on its
   * page next to "running".
   */
  private async afterRenew(id: string, h: Held, ttl: number): Promise<void> {
    h.renewedAt = Date.now();
    if (!h.stable && Date.now() - h.startedAt >= ttl) {
      h.stable = true;
      await this.redis.del(channelFailsKey(id)).catch(() => {});
      try {
        // org-filter: id is a connection this gateway supervisor holds the lease of, not caller input
        await this.db
          .updateTable("channel_connections")
          .set({ last_error: null })
          .where("id", "=", id)
          .where("last_error", "is not", null)
          // a delivery failure is not a connect failure the connection recovered from
          .where("last_error", "not like", `${DELIVERY_ERROR_PREFIX}%`)
          .execute();
      } catch (e) {
        this.log.warn("cannot clear channel error", { connectionId: id, err: e });
      }
    }
  }

  /**
   * Connections eligible to be held: active, not deleted, owning org not deleted, plugin enabled
   * for the org (so holders disconnect when an org disables the plugin or is deleted), and plugin
   * loaded in this process (replicas without the plugin during a rolling upgrade ignore it).
   */
  private runnable(plugins: string[], ids?: string[]) {
    const db = this.db.db;
    // org-filter: deployment-wide scan for active long connections served by this gateway
    return asPlatform("list runnable channel connections across orgs", () => {
      let query = db
        .selectFrom("channel_connections")
        .innerJoin("orgs", "orgs.id", "channel_connections.org_id")
        .where(({ exists, ref }) =>
          exists(
            enabledExtensionsQuery(
              db,
              ref("channel_connections.org_id"),
              ref("channel_connections.plugin"),
            ),
          ),
        )
        .where(({ exists, not, ref }) =>
          not(exists(pausedChannelProvider(db, ref("channel_connections.plugin")))),
        )
        .select([
          "channel_connections.id",
          "channel_connections.org_id",
          "channel_connections.plugin",
        ])
        .where("channel_connections.status", "=", "active")
        // Webhook-mode connections get callbacks on the gateway route instead (F9)
        .where("channel_connections.inbound_mode", "=", "long_connection")
        .where("channel_connections.deleted_at", "is", null)
        .where("orgs.deleted_at", "is", null)
        .where("channel_connections.plugin", "in", plugins);
      if (ids) query = query.where("channel_connections.id", "in", ids);
      return query.execute();
    });
  }

  /**
   * Rechecks that held connections are still eligible (backstop for best-effort bus broadcasts).
   * Releases run in the background so a slow-exiting plugin `connect` (up to SETTLE_MS) cannot
   * block the scan loop.
   */
  private async recheckHeld(): Promise<void> {
    const ids = [...this.held.keys()];
    if (ids.length === 0) return;
    const plugins = this.localPlugins();
    const live = new Set(
      plugins.length === 0 ? [] : (await this.runnable(plugins, ids)).map((r) => r.id),
    );
    for (const id of ids) {
      const h = this.held.get(id);
      if (h && !live.has(id)) this.releaseInBackground(id, this.nudge(h.plugin));
    }
  }

  private async tryClaim(id: string, orgId: string): Promise<void> {
    if (this.held.has(id)) return;
    if ((await this.redis.exists(channelBackoffKey(id))) === 1) return;
    if ((await this.redis.get(channelHandoffKey(id))) === this.replicaId) return;
    const ttl = this.config.get().channels.leaseTtlMs;
    const lease = await this.locks.hold(channelLeaseKey(id), randomUUID(), ttl);
    if (!lease) return;
    if (this.stopped) {
      await lease.release();
      return;
    }
    await withOrgScope(orgId, () => this.connect(id, lease));
  }

  /**
   * One scan round, per channel plugin (Ruling R3): above that plugin's share, give back one of its
   * connections (never more, so this replica does not drop below its target) and claim none of it;
   * otherwise claim unheld ones up to the target. `claimOnly` (a handoff nudge) never gives back.
   */
  private async scan(claimOnly: boolean): Promise<void> {
    if (this.stopped) return;
    this.onScan?.(claimOnly);
    const plugins = this.localPlugins();
    if (plugins.length === 0) return;
    const rows = await this.runnable(plugins);
    const runnable = new Map<string, number>();
    for (const r of rows) runnable.set(r.plugin, (runnable.get(r.plugin) ?? 0) + 1);
    const targets = await this.targets(runnable);
    const full = new Set<string>();
    for (const [p, target] of targets) {
      const held = this.heldOf(p);
      if (held > target && !claimOnly) await this.handOff(p);
      if (held >= target) full.add(p);
    }
    for (const { id, plugin, org_id: orgId } of rows) {
      if (this.stopped) return;
      if (full.has(plugin)) continue;
      if (this.heldOf(plugin) >= (targets.get(plugin) ?? 0)) {
        full.add(plugin);
        continue;
      }
      await this.tryClaim(id, orgId);
    }
  }

  /** Lease acquired: load config and run the plugin's `connect` in the background. */
  private async connect(id: string, lease: LeaseHandle): Promise<void> {
    const pending = { reconnect: false };
    this.connecting.set(id, pending);
    let rt: Awaited<ReturnType<ChannelConnections["runtime"]>>;
    try {
      rt = await this.connections.runtime(id);
    } catch (err) {
      this.connecting.delete(id);
      await this.failed(id, err);
      await lease.release();
      return;
    }
    // The lease was lost while the config was read (an aborted signal never fires a listener
    // added later): not ours any more, so no connect and no release
    if (lease.lost.aborted) {
      this.connecting.delete(id);
      lease.abandon();
      return;
    }
    // Plugin error messages may include credentials; redact this connection's secrets before logging or saving `last_error`.
    const redact = createRedactor(secretValues(rt.channel.connectionSchema, rt.config), 4);
    const abort = new AbortController();
    const now = Date.now();
    const h: Held = {
      orgId: rt.row.orgId,
      plugin: rt.row.plugin,
      lease,
      abort,
      done: Promise.resolve(),
      startedAt: now,
      renewedAt: now,
      stable: false,
    };
    this.held.set(id, h);
    this.connecting.delete(id);
    // Lease lost (`LockService` logs `lock lost`): abort without releasing (no longer ours).
    lease.lost.addEventListener("abort", () => this.drop(id, h), { once: true });
    h.done = (async () => {
      let entry: import("../extensions/inflight.js").InflightEntry | undefined;
      try {
        entry = rt.inflight?.enter(abort.signal);
        const live = entry?.signal ?? abort.signal;
        const assertHeld = () => {
          live.throwIfAborted();
          if (lease.lost.aborted || this.held.get(id) !== h) throw new Error("Channel lease lost");
        };
        assertHeld();
        await rt.channel.connect({
          connectionId: id,
          config: rt.config,
          onEvent: (e) =>
            this.track(
              (async () => {
                assertHeld();
                await this.connections.assertProviderAvailable(rt.row.plugin);
                assertHeld();
                await this.inbound.onEvent(id, e);
                assertHeld();
              })(),
            ),
          signal: live,
        });
        if (!abort.signal.aborted) throw new Error("connect returned before it was aborted");
      } catch (err) {
        if (abort.signal.aborted) return;
        await this.failed(id, err, redact);
      } finally {
        entry?.leave();
        // Self-terminated (error or early return): release lease so any replica retries after backoff.
        if (!abort.signal.aborted && this.held.get(id) === h) {
          this.held.delete(id);
          await lease.release();
        }
      }
    })();
    // A reconnect broadcast arrived while reading config (config may have changed): release immediately.
    if (pending.reconnect) this.releaseInBackground(id);
  }

  /** Tracks an in-flight `onEvent` and returns the original promise (result and errors go to the plugin). */
  private track(p: Promise<void>): Promise<void> {
    const t: Promise<void> = p.then(
      () => {},
      () => {},
    );
    this.inflight.add(t);
    void t.then(() => this.inflight.delete(t));
    return p;
  }

  /** Records a failure: `last_error`, consecutive failure count, and backoff marker (all cross-replica). */
  private async failed(id: string, err: unknown, redact?: (s: string) => string): Promise<void> {
    if (err instanceof ApiError && err.code === "channel.provider_paused") return;
    const raw = errMsg(err);
    const message = (redact ? redact(raw) : raw).slice(0, MAX_ERROR_CHARS);
    recordChannelFailure(message);
    this.log.warn("channel connection failed", { connectionId: id, error: message });
    try {
      const fails = await this.redis.incr(channelFailsKey(id));
      await this.redis.expire(channelFailsKey(id), FAILS_TTL_SECONDS);
      const delay = Math.min(
        MAX_BACKOFF_MS,
        this.config.get().channels.retryBaseMs * 2 ** Math.min(fails - 1, 20),
      );
      await this.redis.set(channelBackoffKey(id), "1", "PX", delay);
      // org-filter: id is a connection this gateway supervisor holds the lease of, not caller input
      await this.db
        .updateTable("channel_connections")
        .set({ last_error: message })
        .where("id", "=", id)
        .execute();
    } catch (e) {
      this.log.warn("cannot record channel failure", { connectionId: id, err: e });
    }
  }

  /** Lease already lost: abort without releasing (no longer ours; renewal already stopped). */
  private drop(id: string, h: Held): void {
    if (this.held.get(id) !== h) return;
    this.held.delete(id);
    h.lease.abandon();
    h.abort.abort();
  }

  /** Releases in the background and tracks in `releasing` for `stop()`; `after` runs once the lease is released. */
  private releaseInBackground(id: string, after?: () => Promise<void>): void {
    const p = this.release(id)
      .then(async (released) => {
        if (released && after) await after();
      })
      .finally(() => this.releasing.delete(p));
    this.releasing.add(p);
  }

  /**
   * Voluntary release: abort, wait for `connect` to return (up to SETTLE_MS, renewing the lease
   * meanwhile so another replica does not see it expire early), then release the lease. On timeout,
   * stop renewing and let the lease expire naturally to avoid dual active connections.
   */
  private async release(id: string): Promise<boolean> {
    const h = this.held.get(id);
    if (!h) return false;
    this.held.delete(id);
    h.abort.abort();
    let timer: NodeJS.Timeout | undefined;
    const settled = await Promise.race([
      h.done.then(() => true),
      new Promise<boolean>((r) => {
        timer = setTimeout(() => r(false), SETTLE_MS);
        timer.unref?.();
      }),
    ]);
    clearTimeout(timer);
    if (settled) await h.lease.release();
    else {
      h.lease.abandon();
      this.log.warn("channel connect did not stop in time; lease left to expire", {
        connectionId: id,
      });
    }
    return settled;
  }

  /**
   * Called when a plugin instance in this process changes (revoked or replaced; wired to
   * `host.onChange`, C17): releases all long connections held for that plugin (aborts the old
   * instance's `connect` and releases the lease once returned). If the plugin is still loaded
   * (new instance), any replica re-elects it on the next scan; if revoked, `localPlugins` omits it.
   */
  pluginChanged(plugin: string): void {
    if (this.stopped) return;
    for (const [id, h] of this.held) {
      if (h.plugin === plugin) this.releaseInBackground(id, this.nudge(plugin));
    }
  }

  /** Shutdown: stop scanning, abort all long connections, and release leases. Idempotent. */
  async stop(): Promise<void> {
    this.stopped = true;
    for (const st of this.loops) clearTimeout(st.timer);
    await Promise.all(this.loops.map((st) => st.running?.catch(() => {})));
    await this.unsubscribe?.().catch(() => {});
    this.unsubscribe = undefined;
    await this.unsubscribeHandoff?.().catch(() => {});
    this.unsubscribeHandoff = undefined;
    // A nudged scan may still be claiming: let it finish so its leases are released below
    await this.scanChain;
    // Leave the share first so the other gateways count one replica fewer right away
    await Promise.all(
      [...this.heartbeated].map((p) =>
        this.redis.zrem(gatewayReplicasKey(p), this.replicaId).catch((err: unknown) => {
          this.log.warn("cannot remove gateway heartbeat", { plugin: p, err });
        }),
      ),
    );
    this.heartbeated.clear();
    await Promise.all([...this.held.keys()].map((id) => this.release(id)));
    // Wait for releases initiated elsewhere (bus broadcasts, recheck) so all leases are released.
    await Promise.all([...this.releasing]);
    // Wait for in-flight plugin events being enqueued before the kernel closes the queues.
    await Promise.all([...this.inflight]);
  }
}
