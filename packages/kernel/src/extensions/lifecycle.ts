import { setTimeout as sleep } from "node:timers/promises";
import type { ExtensionContext } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable, Optional } from "@nestjs/common";
import {
  EXTENSION_DB_LOGIN_CHANGED_TOPIC,
  parseExtensionDbLoginChanged,
} from "../db/extension-db.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelEvents } from "../infra/events/kernel-events.js";
import { LockService } from "../infra/lock/lock.service.js";
import { LockedInterval } from "../infra/schedule/locked-interval.js";
import { KERNEL_BUS, KERNEL_LOGGER } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import type { InstallWarmPermit } from "./approved-permissions.js";
import type { HostIsolation } from "./execution-realm.js";
import { CutoverAuthorityError, CutoverCapacityError, ExtensionHost } from "./host.js";
import { type CutoverAbort, InstallAttempts } from "./install-attempts.js";
import { ExtensionInstalls } from "./installs.js";
import type { IsolatedRevocation } from "./isolated/authorization.js";
import { ReplicaIsolationStore } from "./isolated/status.js";
import {
  CUTOVER_TOPIC,
  ISOLATED_REVOKED_TOPIC,
  PLUGIN_DEPLOYMENT_CONFIG_TOPIC,
  PLUGINS_CHANGED_TOPIC,
  PLUGINS_RECONCILE_JOB,
  PLUGINS_RECONCILE_TOPIC,
  STALE_RECONCILE_PERIODS,
} from "./lifecycle-topics.js";
import { PLUGINS_MIGRATED_TOPIC } from "./migrate-lock.js";
import { ForcingKeyRetirement } from "./realm-retirement.js";
import { ReplicaStatusStore, replicaReportId } from "./sources.js";
import { UsageSubscribers } from "./usage-subscribers.js";

export {
  PLUGINS_CHANGED_TOPIC,
  PLUGINS_MIGRATED_TOPIC,
  PLUGINS_RECONCILE_JOB,
  PLUGINS_RECONCILE_TOPIC,
  STALE_RECONCILE_PERIODS,
};

/**
 * Consecutive `available` readiness probes (the first convergence, then one per periodic
 * reconcile) before this replica retires `host.no-isolation`: a stability window of at least two
 * reconcile intervals with no failing probe.
 */
export const RETIREMENT_STABLE_PROBES = 3;

/** 心跳超过这么多个周期的行直接删除（副本早已退出；读的一方本来就不计入）。 */
const PRUNE_RECONCILE_PERIODS = 10;

/**
 * 每副本一个：把本副本的插件加载状态收敛到 PG 期望状态（C16）。
 * 触发来源：bus `kernel.plugins.changed`（后台 / CLI 改了期望状态或快照）、`kernel.plugins.reconcile`（维护任务周期兜底，
 * 丢了消息也能收敛）、`kernel.plugins.migrated`（别的副本迁移完成），以及启动。
 * `reconcile` 在本副本内排队串行：进行中时再来的请求合并成「当前这次结束后再跑一次」。
 * 每次 reconcile 开始与结束时都刷新本副本状态行的心跳，并清理已卸载插件的行与早已退出的副本的行。
 * 进程内只有排队用的 Promise（不是跨副本状态）。
 */
@Injectable()
export class ExtensionLifecycle {
  private running: Promise<void> | undefined;
  private queued: Promise<void> | undefined;
  private unsubs: (() => Promise<void>)[] = [];
  /** {@link start} was called (the kernel's start sequence; never in the CLI, which loads nothing). */
  private started = false;
  private stopped = false;

  constructor(
    @Inject(ExtensionHost) private readonly host: ExtensionHost,
    @Inject(KERNEL_BUS)
    private readonly bus: Pick<ExtensionContext["bus"], "publish" | "subscribe">,
    @Inject(ReplicaStatusStore) private readonly status: ReplicaStatusStore,
    /** Every install record's name (any desired state): prunes status rows this replica no longer knows. */
    @Inject(ExtensionInstalls) private readonly installs: ExtensionInstalls,
    @Inject(KernelConfigService) private readonly config: KernelConfigService,
    @Inject(KERNEL_LOGGER) private readonly log: KernelLogger,
    /** "Does any plugin subscribe to usage.report": its cached answer is cleared on PLUGINS_CHANGED. */
    @Inject(UsageSubscribers)
    private readonly usageSubscribers: Pick<UsageSubscribers, "invalidate">,
    @Inject(KernelEvents) private readonly events: KernelEvents,
    /**
     * Retires `host.no-isolation` once the supervisor is ready (plan task 1.3b), and the forcing
     * keys of extension points the catalog marks isolatable once every live replica runs that
     * catalog (2.5b).
     */
    @Optional()
    @Inject(ForcingKeyRetirement)
    private readonly retirement?: Pick<
      ForcingKeyRetirement,
      "retireHostReason" | "retireIsolatedPoints"
    >,
    /** This replica's isolation probe and placements, read deployment-wide (1.4j). */
    @Optional()
    @Inject(ReplicaIsolationStore)
    private readonly isolation?: Pick<ReplicaIsolationStore, "write" | "prune"> & {
      incarnation?: string;
    },
    @Optional() @Inject(InstallAttempts) private readonly attempts?: InstallAttempts,
  ) {}

  /** Subscribes to the lifecycle topics (a failed subscription is only logged; the next start retries). */
  async start(): Promise<void> {
    this.started = true;
    const on = async (topic: string, handler: (payload: unknown) => void) => {
      try {
        this.unsubs.push(await this.bus.subscribe(topic, handler));
      } catch (err) {
        this.log.error("cannot subscribe to plugin lifecycle topic", { topic, err });
      }
    };
    await on(CUTOVER_TOPIC, () => {
      this.trigger("cutover");
    });
    await on(PLUGINS_CHANGED_TOPIC, (p) => {
      // 安装 / 卸载改变了「部署已知」的插件名：路由闸门不等 TTL
      this.host.invalidateKnownNames();
      this.usageSubscribers.invalidate();
      const plugin = pluginOf(p);
      if (plugin !== "?" && (p as { withdrawn?: unknown }).withdrawn === true)
        this.withdrawDisabledCutover(plugin);
      this.host.revokeIsolatedInvocations(plugin === "?" ? {} : { plugin });
      this.trigger(`changed:${plugin}`);
    });
    const refreshCatalogIntent = (orgId?: string) => {
      void this.host
        .refreshIsolatedOrgIntent(orgId)
        .catch((err: unknown) =>
          this.log.warn("isolated extension catalog grant refresh failed", { orgId, err }),
        );
    };
    await on(ISOLATED_REVOKED_TOPIC, (payload) => {
      const { catalog, orgId, plugin, origin } = (payload ?? {}) as IsolatedRevocation & {
        catalog?: true;
        origin?: string;
      };
      if (orgId !== undefined && typeof orgId !== "string") return;
      if (catalog === true && plugin === undefined) {
        if (origin !== this.status.replicaId) refreshCatalogIntent(orgId);
        return;
      }
      if (orgId === undefined || (plugin !== undefined && typeof plugin !== "string")) return;
      this.host.revokeIsolatedInvocations(plugin === undefined ? { orgId } : { orgId, plugin });
    });
    const announce = async (scope: IsolatedRevocation) => {
      this.host.revokeIsolatedInvocations(scope);
      await this.bus.publish(ISOLATED_REVOKED_TOPIC, scope);
    };
    const removeOrg = this.events.on("org.deleted", ({ orgId }) => announce({ orgId }));
    const removePlugin = this.events.on("extension.org-disabled", announce);
    const removeCatalog = this.events.on("catalog.org-intent-changed", ({ orgId }) => {
      refreshCatalogIntent(orgId);
      return this.bus.publish(ISOLATED_REVOKED_TOPIC, {
        catalog: true,
        orgId,
        origin: this.status.replicaId,
      });
    });
    this.unsubs.push(async () => {
      removeOrg();
      removePlugin();
      removeCatalog();
    });
    await on(PLUGINS_RECONCILE_TOPIC, () => {
      void this.host
        .revalidateIsolatedInvocations()
        .catch((err: unknown) =>
          this.log.warn("isolated extension grant revalidation failed", { err }),
        );
      this.trigger("periodic");
    });
    await on(PLUGINS_MIGRATED_TOPIC, (p) => this.trigger(`migrated:${pluginOf(p)}`));
    // a lost hint is covered by the 28P01 path of each pool
    await on(EXTENSION_DB_LOGIN_CHANGED_TOPIC, (p) => {
      const change = parseExtensionDbLoginChanged(p);
      if (change) this.host.refreshExtensionDbLogin(change.name, change.revision);
    });
    await on(PLUGIN_DEPLOYMENT_CONFIG_TOPIC, (p) => {
      this.applyConfig(pluginOf(p)).catch((err: unknown) =>
        this.log.error("applying a plugin deployment config change failed", {
          plugin: pluginOf(p),
          err,
        }),
      );
    });
  }

  /**
   * 部署配置保存后（C10，本副本的 HTTP 请求与 bus 消息都走这里）：生效的插件重读并校验（hot 就地替换、
   * 非 hot 重新加载）；没在本副本生效的（如待配置）跑一次 reconcile，配置合法了就加载。
   */
  async applyConfig(plugin: string): Promise<void> {
    if (this.stopped) return;
    const r = await this.host.applyDeploymentConfig(plugin);
    if (r === "not_loaded") await this.reconcile(`config:${plugin}`);
  }

  /** 取消订阅；之后的 reconcile 直接返回。进行中的那次由宿主关闭收尾。 */
  async stop(): Promise<void> {
    this.stopped = true;
    const unsubs = this.unsubs;
    this.unsubs = [];
    await Promise.allSettled(unsubs.map((u) => u()));
  }

  /**
   * 收敛一次（本副本内串行；进行中时合并为「结束后再跑一次」，返回那一次的 Promise）。
   * 宿主那一步失败只记 error（下一个周期再来）；之后照常刷新心跳。
   */
  reconcile(reason: string): Promise<void> {
    // Before start (the bootstrap step, the CLI) there is nothing loaded to converge: the host
    // loads the desired state as it is when it starts
    if (this.stopped || !this.started) return Promise.resolve();
    if (this.queued) return this.queued;
    if (!this.running) {
      this.running = this.run(reason).finally(() => {
        this.running = undefined;
      });
      return this.running;
    }
    const after = this.running;
    this.queued = after.then(() => {
      this.queued = undefined;
      return this.reconcile(reason);
    });
    return this.queued;
  }

  withdrawDisabledCutover(plugin: string): void {
    this.host.withdrawDisabledCutover(plugin);
  }

  /**
   * Runs setup again with the same package (a non-hot config change, a dependent following its
   * provider). The host serializes setup and publication.
   */
  async reload(name: string): Promise<void> {
    await this.host.reload(name);
  }

  /** The first convergence on this replica checked host-reason retirement. */
  private retirementChecked = false;
  /** The first run probed the isolation supervisor (later ones probe once per period). */
  private probed = false;
  /** The supervisor's state the last probe saw (what retirement and placement follow). */
  private probedIsolation: HostIsolation | undefined;
  /** Consecutive readiness probes this replica saw `available` (reset by any other result). */
  private readyStreak = 0;
  private lastEvidenceMs: number | undefined;

  /**
   * The generation swap when the isolation supervisor becomes available (plan task 1.3b; spec
   * "Purpose and boundary"). Only on a stable positive readiness signal: `extensionHost.isolation`
   * is configured and the supervisor's own Engine and image checks passed on
   * {@link RETIREMENT_STABLE_PROBES} consecutive probes, never on configuration alone. Then
   * `host.no-isolation` is retired from every live grant still carrying it (audited, epoch bump,
   * fence and hint). The leases see the lost server full access, and the next convergence places
   * the revision isolated: the in-process generation drains and an isolated one starts (1.3e's
   * path, enforced from task 1.5a; reported until then).
   */
  private async retireHostReasons(): Promise<void> {
    if (!this.retirement) return;
    // the first convergence and then every periodic one: a probe is a request to the Engine
    this.retirementChecked = true;
    try {
      // the state probed for this period's convergence ({@link run})
      if (this.probedIsolation !== "available") {
        this.readyStreak = 0;
        return;
      }
      // Retirement is final and deployment-wide, so one good probe is not enough: the supervisor
      // must stay ready across a stability window of consecutive periodic probes.
      if (this.config.get().extensionHost.isolation?.backend === "kubernetes") {
        // Placement may have taken longer than the remaining evidence lifetime.
        // Read the shared result again before counting it or retiring any grants.
        const latest = await this.host.probeIsolation().catch(() => "failing" as const);
        if (this.stopped || latest !== "available") {
          this.readyStreak = 0;
          return;
        }
        // Keep the high-water mark across failures so a replay cannot start a new streak.
        const next = this.host.isolationRecord().probe?.result.checkedAt?.getTime();
        if (
          next === undefined ||
          !Number.isFinite(next) ||
          (this.lastEvidenceMs !== undefined && next < this.lastEvidenceMs)
        ) {
          this.readyStreak = 0;
          return;
        }
        if (next !== this.lastEvidenceMs) {
          if (this.lastEvidenceMs !== undefined && next - this.lastEvidenceMs > 20 * 60000)
            this.readyStreak = 0;
          this.lastEvidenceMs = next;
          this.readyStreak++;
        }
      } else this.readyStreak += 1;
      if (this.readyStreak < RETIREMENT_STABLE_PROBES) return;
      const retired = await this.retirement.retireHostReason();
      if (retired.length === 0) return;
      this.log.info(
        "isolation supervisor available: retired host.no-isolation from revision grants",
        {
          revisions: retired.map((r) => ({
            plugin: `${r.revision.plugin}@${r.revision.version}`,
            generation: r.generation,
            realmRetired: r.realmRetired,
            remaining: r.remaining,
          })),
        },
      );
      // converge again on this replica: the placement report then shows the new placement
      this.trigger("host-reason-retired");
    } catch (err) {
      this.log.warn("retiring host.no-isolation failed; retrying on the next cycle", { err });
    }
  }

  /**
   * The drain to the isolated form when the catalog marks an extension point isolatable (plan task
   * 2.5b; spec "Purpose and boundary"): on the first convergence and every periodic one, the
   * point's forcing keys are retired from live grants once every live replica reports a catalog
   * that marks it (fail closed: a live replica without a version, or a failed read, retires
   * nothing). The next convergence places the revision isolated and the in-process generation
   * drains (1.3e's path).
   */
  private async retireIsolatedPoints(): Promise<void> {
    if (!this.retirement) return;
    try {
      const retired = await this.retirement.retireIsolatedPoints();
      if (retired.length === 0) return;
      this.log.info("extension points marked isolatable: retired their forcing keys", {
        revisions: retired.map((r) => ({
          plugin: `${r.revision.plugin}@${r.revision.version}`,
          generation: r.generation,
          retired: r.retired,
          realmRetired: r.realmRetired,
          remaining: r.remaining,
        })),
      });
      this.trigger("isolated-points-retired");
    } catch (err) {
      this.log.warn("retiring isolated extension point forcing keys failed; retrying later", {
        err,
      });
    }
  }

  private trigger(reason: string): void {
    this.reconcile(reason).catch((err: unknown) =>
      this.log.error("plugin reconcile failed", { reason, err }),
    );
  }

  /** The bus only shortens the wait. Reconcile discovers missed attempts. Once a
   * participant has warmed, follow that one durable decision through the short freeze. */
  private readonly following = new Map<string, Promise<void>>();

  private async joinCutovers() {
    const store = this.attempts;
    const incarnation = this.isolation?.incarnation;
    if (!store || !incarnation || !this.started || this.stopped) return;
    const replicaId = this.status.replicaId;
    for (const row of await store.participating(replicaId, incarnation)) {
      if (!row.migrated_at || this.following.has(row.id)) continue;
      const follow = async () => {
        const replica = replicaReportId(replicaId, this.config.get().masterKey);
        let failure: CutoverAbort = { reason: "timeout", replicaId: replica };
        let step: "config" | "stage" | "receipt" = "config";
        let frozen = false;
        let warmed = false;
        let permit: InstallWarmPermit | undefined;
        const until = performance.now() + Number(row.remaining) + 5000;
        try {
          while (!this.stopped && performance.now() < until) {
            const phase = await store.phase(row.id);
            if (phase === "published") {
              this.trigger("cutover-published");
              return;
            }
            if (phase === "aborted") break;
            if (!warmed || (phase === "freezing" && !frozen)) {
              step = "config";
              if (row.config_hash !== (await store.configHash(row.plugin)))
                throw new Error("Deployment config changed");
              step = "stage";
              const stage = await this.host.stageInstall(
                {
                  ...row,
                  remaining: Math.min(
                    phase === "freezing" ? 5000 : Infinity,
                    until - 5000 - performance.now(),
                  ),
                },
                phase === "freezing",
              );
              permit = stage.permit;
              step = "receipt";
              if (
                !(await store.acknowledge(
                  permit,
                  { replicaId, incarnation, targetsHash: stage.targetsHash },
                  phase,
                ))
              )
                throw new Error("Cutover acknowledgement no longer matches");
              warmed = true;
              frozen = phase === "freezing";
            }
            await sleep(frozen ? 25 : 100);
          }
        } catch (err) {
          failure =
            err instanceof CutoverCapacityError
              ? { replicaId: replica, missingWarmTargets: err.missingWarmTargets }
              : {
                  replicaId: replica,
                  step,
                  reason: err instanceof CutoverAuthorityError ? err.reason : "participant",
                };
          this.log.warn("Cannot stage extension install", {
            ...failure,
            plugin: row.plugin,
            attemptId: row.id,
            err,
          });
        }
        if (!this.stopped) await store.abort(row.plugin, row.id, failure);
        if ((await store.phase(row.id)) === "published") {
          this.trigger("cutover-committed");
          return;
        }
        const staged = permit ?? this.host.stagedAttempts().find((p) => p.attemptId === row.id);
        if (staged) await this.host.discardInstall(staged);
      };
      const task = follow()
        .catch((err: unknown) =>
          this.log.warn("Cannot resolve extension cutover", { plugin: row.plugin, err }),
        )
        .finally(() => this.following.delete(row.id));
      this.following.set(row.id, task);
    }
    for (const local of this.host.stagedAttempts()) {
      if (
        !this.following.has(local.attemptId) &&
        (await store.phase(local.attemptId)) === "aborted"
      )
        await this.host.discardInstall(local);
    }
  }

  async cutoverHint(plugin: string) {
    await this.bus
      .publish(CUTOVER_TOPIC, { plugin })
      .catch((err: unknown) => this.log.warn("Cutover hint unavailable", { plugin, err }));
    await this.joinCutovers();
  }

  private async run(reason: string): Promise<void> {
    // 开始时也刷新心跳：converge 可能很久（排空在途调用、迁移），不能因此被读状态的一方当成退出的副本
    await this.status.heartbeat().catch((err: unknown) => {
      this.log.warn("cannot refresh plugin replica status heartbeats", { err });
    });
    // the isolation row too: a long convergence must not let it go stale (1.4j)
    await this.recordIsolation();
    // the supervisor's state the placement follows (plan task 1.5a): probed once per period, before
    // the convergence places isolated revisions (the load probed it for the first one)
    if (reason === "periodic" || !this.probed) {
      this.probed = true;
      this.probedIsolation = await this.host.probeIsolation().catch((err: unknown) => {
        this.log.error("Could not probe the isolation supervisor", { err });
        return "failing" as const;
      });
    }
    try {
      await this.joinCutovers().catch((err: unknown) =>
        this.log.warn("Cannot read extension cutovers", { err }),
      );
      await this.host.converge(reason === "periodic");
    } catch (err) {
      if (this.stopped) return;
      this.log.error("plugin reconcile failed; retrying on the next cycle", { reason, err });
    }
    if (this.stopped) return;
    if (reason === "periodic" || !this.retirementChecked) {
      await this.retireHostReasons();
      if (this.stopped) return;
      await this.retireIsolatedPoints();
    }
    if (this.stopped) return;
    if (reason === "periodic") {
      // 丢了 plugin-deployment-config 消息时：周期兜底重读生效插件的部署配置（没变时什么都不做）
      for (const name of this.host.configurablePlugins()) {
        if (this.stopped) return;
        try {
          await this.host.applyDeploymentConfig(name);
        } catch (err) {
          if (this.stopped) return;
          this.log.error("applying a plugin deployment config change failed", {
            plugin: name,
            err,
          });
        }
      }
    }
    try {
      await this.status.heartbeat();
      const keep = [...this.host.declared().keys(), ...(await this.installs.installedNames())];
      const period = this.config.get().extensionHost.reconcileIntervalSeconds;
      await this.status.prune(keep, PRUNE_RECONCILE_PERIODS * period);
    } catch (err) {
      this.log.warn("cannot refresh plugin replica status heartbeats", { err });
    }
    // after the probe and the convergence: the isolation status and admission decisions read it
    await this.recordIsolation(true);
  }

  /**
   * Writes this replica's isolation row (its last probe and placements), and with `prune`
   * deletes stale replicas' rows. Never after the stop, which removes the row: a convergence still
   * running then must not bring it back.
   */
  private async recordIsolation(prune = false): Promise<void> {
    if (!this.isolation || this.stopped) return;
    try {
      await this.isolation.write(this.status.replicaId, this.host.isolationRecord());
      if (prune) {
        await this.isolation.prune(
          PRUNE_RECONCILE_PERIODS * this.config.get().extensionHost.reconcileIntervalSeconds,
        );
      }
    } catch (err) {
      this.log.warn("cannot record this replica's isolation status", { err });
    }
  }
}

const pluginOf = (p: unknown): string =>
  typeof p === "object" && p !== null && typeof (p as { plugin?: unknown }).plugin === "string"
    ? (p as { plugin: string }).plugin
    : "?";

/**
 * The periodic reconcile fallback (job `plugins-reconcile`, once per
 * `extensionHost.reconcileIntervalSeconds` across replicas): publishes `kernel.plugins.reconcile`,
 * so every replica converges even when it lost a message. A worker-role job (`WorkerModule`); every
 * replica's {@link ExtensionLifecycle} subscribes to the topic.
 */
@Injectable()
export class PluginsReconcileJob {
  constructor(
    @Inject(KERNEL_BUS) private readonly bus: Pick<ExtensionContext["bus"], "publish">,
    @Inject(KernelConfigService) readonly config: KernelConfigService,
    @Inject(LockService) readonly lockService: LockService,
    @Inject(KERNEL_LOGGER) readonly log: KernelLogger,
  ) {}

  @LockedInterval(PLUGINS_RECONCILE_JOB, (c) => c.extensionHost.reconcileIntervalSeconds * 1000)
  async run(): Promise<void> {
    await this.bus.publish(PLUGINS_RECONCILE_TOPIC, {});
  }
}
