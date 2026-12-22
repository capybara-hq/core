import { DEVICE_PROVIDER_EXTENSION_POINT, type ExtensionContext } from "@capybara-hq/plugin-sdk";
import {
  type BeforeApplicationShutdown,
  Inject,
  Injectable,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
  Optional,
} from "@nestjs/common";
import type { Redis } from "ioredis";
import { type Kysely, sql } from "kysely";
import type { KernelAppOptions } from "../app.js";
import { MarketplacesService } from "../catalog/marketplaces.service.js";
import { PlatformComponents } from "../catalog/platform-components.js";
import { PluginImport } from "../catalog/plugin-import.js";
import { PlatformPluginUpdater } from "../catalog/plugin-upgrade.js";
import { officialPublisherProofMode } from "../catalog/publisher-policy.js";
import { ChannelJobs } from "../channels/jobs.js";
import { ChannelOutbound } from "../channels/outbound.js";
import type { KernelConfig } from "../config/schema.js";
import { PromptSuggestionQueue } from "../conversations/prompt-suggestions.js";
import { TitleQueue } from "../conversations/titles.js";
import { ConfiguredExtensionDbIdentity, type ExtensionDbIdentity } from "../db/extension-db.js";
import { DEVICES_STOP_MS } from "../dial-in/stop-budget.js";
import { ExtensionBlobs } from "../extensions/blobs.js";
import {
  type BootstrapEntryResult,
  BootstrapFailedError,
  BootstrapService,
} from "../extensions/bootstrap.js";
import { BootstrapDefaultsService } from "../extensions/bootstrap-defaults.js";
import {
  BootstrapExtraMismatchError,
  hasExtraManifestTraces,
  type LoadedBootstrapManifest,
  loadBootstrapManifest,
  missingExtraManifestMessage,
  syncExtraMarketplaces,
} from "../extensions/bootstrap-extra.js";
import { recordedBootstrapPins } from "../extensions/bootstrap-recorded-pins.js";
import { BootstrapReviewService } from "../extensions/bootstrap-review.js";
import { DeploymentProfileLease } from "../extensions/deployment-profile.js";
import { ExtensionHost } from "../extensions/host.js";
import { ExtensionInstalls } from "../extensions/installs.js";
import { ReplicaIsolationStore } from "../extensions/isolated/status.js";
import {
  installedExtensionTier,
  type PinOnlyAdmission,
  REVIEWED_GRANTS,
  type ReviewedGrants,
} from "../extensions/isolated/tier.js";
import { ExtensionLifecycle } from "../extensions/lifecycle.js";
import { ensureMigrated, migrationHostServices } from "../extensions/migrate-lock.js";
import { reviewedPackageFiles } from "../extensions/package-files.js";
import {
  profileKey,
  STORAGE_PLUGIN,
  verifyStorageArchive,
} from "../extensions/personal-storage.js";
import { ExtensionRegistry } from "../extensions/registry.js";
import { ExtensionRevocations } from "../extensions/revocation.js";
import { ReplicaStatusStore } from "../extensions/sources.js";
import { syncPackage } from "../extensions/sync.js";
import type { KernelHttpApp } from "../http/app.js";
import type { GatewayRoutes } from "../http/gateway-routes.js";
import { AccountsService } from "../identity/accounts.js";
import { insecurePublicUrlWarning } from "../identity/cookies.js";
import { waitWithin } from "../infra/close-within.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform } from "../infra/database/org-scope.js";
import { rlsEnforceProblem } from "../infra/database/rls-role.js";
import { GracefulShutdown } from "../infra/lifecycle/graceful-shutdown.service.js";
import { ReplicaPresence } from "../infra/presence/replica-presence.js";
import { KERNEL_BUS, KERNEL_LOGGER, KERNEL_POOL, REDIS } from "../infra/tokens.js";
import { prepareKernelDatabase } from "../kernel.js";
import type { KernelLogger } from "../log.js";
import { packagePath } from "../packages/tgz.js";
import { GatewayRole } from "../roles/gateway-role.js";
import { WorkerRole } from "../roles/worker-role.js";
import { UsageReporter } from "../runtime/usage-report.js";
import { PermissionConfigPublication } from "../sandbox/permission-config-publication.js";
import { sandboxConfigWarnings } from "../sandbox/sandbox.service.js";
import { KERNEL_APP_OPTIONS, KERNEL_FIXTURE_TRUST } from "./tokens.js";

/**
 * The stop phase budgets. Each phase waits `min(its budget, what is left of the total)`, where the
 * total is `STOP_TIMEOUT_MS` (30 s, `GracefulShutdown`) counted from the moment the shutdown
 * began. The isolated drain overlaps the first phases and reserves 2 s for teardown.
 * Other phase caps are migrate 2 s (the start's in-flight kernel migration, aborted, until its
 * session ended) → http 10 s → runs 10 s → plugins 5 s, 27 s in all. The bus subscriber, Redis and
 * the pool are closed after the phases by the infra modules (`onApplicationShutdown`) within what
 * is left of the same 30 s, so the whole stop never takes longer than 30 s.
 * The http phase is one deadline: first the listen in progress finishes (closing while listening
 * would leave the port open), then HTTP closes, both within these 10 s; whatever is still open at
 * the deadline is disconnected.
 * The runs phase: this process's runs get the stop signal, stop at their next step boundary and
 * their jobs go back to the queue; runs over the budget are left to BullMQ's stalled-job handling
 * on another worker (spec 8.5).
 */
export const STOP_BUDGET_MS = {
  migrate: 2_000,
  http: 10_000,
  runs: 10_000,
  plugins: 5_000,
} as const;

/** 停机时留给渠道长连接交还租约的最少时间（与 runs 阶段并行开始，runs 用尽预算时仍保底）。 */
const CHANNELS_STOP_MIN_MS = 2_000;

/** runs 阶段里留给强制关闭 worker 的余量（预算的其余部分用于等运行到达步骤边界）。 */
const RUNS_FORCE_CLOSE_MS = 500;

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * The kernel's start order and stop phases on Nest's hooks (nest kernel spec §4).
 *
 * Start (`onApplicationBootstrap`, run by `app.init()`): Redis ready → kernel migrations → official
 * marketplace sync → bootstrap → extension host load → role parts (workers, schedules, gateway) →
 * mount extension routes → extension lifecycle reconcile → (second bootstrap pass) → config watch.
 * {@link listen} runs only after that resolved, so nothing is served before the extensions are
 * loaded. A stop requested meanwhile makes the sequence throw at its next checkpoint.
 *
 * Stop (`beforeApplicationShutdown`, or {@link stop} directly): readiness answers 503, the start is
 * aborted, then today's phases with {@link STOP_BUDGET_MS} (HTTP, runs, channels, queues, the
 * extension host). Redis and the pool are closed after this by the infra modules
 * (`onApplicationShutdown`, global modules run last).
 */
@Injectable()
export class KernelLifecycle
  implements OnApplicationBootstrap, BeforeApplicationShutdown, OnApplicationShutdown
{
  /** The startup config (hot fields are read through the config service). */
  private readonly config: KernelConfig;
  /** Set when the application was never set up completely: shutdown only releases connections. */
  private onlyRelease = false;
  private stopPromise: Promise<void> | undefined;
  /** {@link listen} was called: the start work in flight is the listen, not the start sequence. */
  private listenStarted = false;
  private listening: number | undefined;
  private httpApp: KernelHttpApp | undefined;
  private unwatchConfig: (() => void) | undefined;
  /** What the first bootstrap pass did, carried into the second one. */
  private bootstrapCarry: BootstrapEntryResult[] | undefined;
  /** The packages the first bootstrap pass obtained, so the second downloads nothing again. */
  private bootstrapPackages: ReadonlyMap<string, Uint8Array> | undefined;
  /** The merged bootstrap manifest, read once per start. */
  private mergedManifest: Promise<LoadedBootstrapManifest> | undefined;

  constructor(
    @Inject(PermissionConfigPublication)
    private readonly permissionConfig: PermissionConfigPublication,
    @Inject(AccountsService) private readonly accounts: AccountsService,
    @Inject(KernelConfigService) private readonly configService: KernelConfigService,
    @Inject(KERNEL_LOGGER) readonly log: KernelLogger,
    @Inject(KERNEL_APP_OPTIONS) private readonly options: KernelAppOptions,
    // biome-ignore lint/suspicious/noExplicitAny: the pool carries no schema types
    @Inject(KERNEL_POOL) private readonly pool: Kysely<any>,
    @Inject(REDIS) private readonly redis: Redis,
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(GracefulShutdown) private readonly shutdown: GracefulShutdown,
    @Inject(ExtensionHost) private readonly host: ExtensionHost,
    @Inject(ConfiguredExtensionDbIdentity)
    private readonly extensionDbIdentity: ExtensionDbIdentity,
    @Inject(ExtensionRegistry) private readonly registry: ExtensionRegistry,
    @Inject(ExtensionInstalls) private readonly installs: ExtensionInstalls,
    @Inject(ExtensionBlobs) private readonly blobs: ExtensionBlobs,
    @Inject(DeploymentProfileLease) private readonly profile: DeploymentProfileLease,
    @Inject(ExtensionLifecycle) private readonly extensionLifecycle: ExtensionLifecycle,
    @Inject(ExtensionRevocations) private readonly revocations: ExtensionRevocations,
    @Inject(ReplicaStatusStore) private readonly replicaStatus: ReplicaStatusStore,
    @Inject(BootstrapService) private readonly bootstrap: BootstrapService,
    @Inject(BootstrapDefaultsService) private readonly bootstrapDefaults: BootstrapDefaultsService,
    @Inject(BootstrapReviewService) private readonly bootstrapReview: BootstrapReviewService,
    @Inject(MarketplacesService) private readonly marketplaces: MarketplacesService,
    @Inject(PluginImport) private readonly pluginImport: PluginImport,
    @Inject(PlatformPluginUpdater) private readonly pluginUpdater: PlatformPluginUpdater,
    @Inject(PlatformComponents) private readonly platformComponents: PlatformComponents,
    @Inject(KERNEL_BUS)
    private readonly bus: Pick<ExtensionContext["bus"], "publish" | "subscribe">,
    // the producers closed on every role (their consumers are the worker role's)
    @Inject(UsageReporter) private readonly usageReport: UsageReporter,
    @Inject(TitleQueue) private readonly titles: TitleQueue,
    @Inject(PromptSuggestionQueue) private readonly suggestions: PromptSuggestionQueue,
    @Inject(ChannelJobs) private readonly channelJobs: ChannelJobs,
    @Inject(ChannelOutbound) private readonly channelOutbound: ChannelOutbound,
    // this process's presence beat, on every role (admin overview spec §5.1)
    @Inject(ReplicaPresence) private readonly presence: ReplicaPresence,
    // The role modules' parts: a role module is imported only when `roles` names it, so each is
    // present exactly when its role is (checked at the start)
    @Optional() @Inject(WorkerRole) private readonly worker?: WorkerRole,
    @Optional() @Inject(GatewayRole) private readonly gateway?: GatewayRole,
    /**
     * The human-reviewed grant of an exact revision (`ExtensionRevisionApprovals`, plan task 1.3a):
     * admits a proofless official revision under pin-only (#1368) and places an extra-manifest
     * pin under its reviewed full-access grant (#1371). Absent where the extension state module is
     * not loaded, which keeps the pin-only refusal and leaves an extra pin isolated.
     */
    @Optional() @Inject(REVIEWED_GRANTS) private readonly reviewedGrants?: ReviewedGrants,
    /** This replica's isolation row, removed on a clean stop (plan task 1.4j). */
    @Optional()
    @Inject(ReplicaIsolationStore)
    private readonly isolationStatus?: Pick<ReplicaIsolationStore, "remove">,
  ) {
    this.config = configService.get();
  }

  /** Pin-only admission of proofless official revisions, once the reviewed-grant lookup exists. */
  private pinOnlyAdmission(): PinOnlyAdmission | undefined {
    const grants = this.reviewedGrants;
    if (!grants) return undefined;
    return {
      mode: () => officialPublisherProofMode(this.kdb.db),
      reviewedGrant: (revision) => grants.reviewedGrant(revision),
    };
  }

  /** The kernel HTTP application (set up by `buildKernelApp` before `init()`). */
  get http(): KernelHttpApp {
    if (!this.httpApp) throw new Error("kernel HTTP application is not set up");
    return this.httpApp;
  }

  private startupComplete = false;
  private closeApp?: () => Promise<void>;

  attachHttp(http: KernelHttpApp, closeApp: () => Promise<void>): void {
    this.httpApp = http;
    this.closeApp = closeApp;
  }

  /** The gateway role's HTTP routes (the channel webhook), when the roles include `gateway`. */
  gatewayRoutes(): GatewayRoutes | undefined {
    return this.gateway?.routes();
  }

  /** The port listened on; undefined before {@link listen} resolves and after the stop. */
  get port(): number | undefined {
    return this.listening;
  }

  /** The application was not set up completely: its shutdown only releases connections. */
  releaseOnly(): void {
    this.onlyRelease = true;
    this.shutdown.begin();
  }

  private checkpoint(): void {
    if (this.shutdown.isShuttingDown()) throw new Error("kernel stopped during start");
  }

  onApplicationBootstrap(): Promise<void> {
    // the start sequence (migrations, bootstrap, extension load, the gateway's connections) is
    // deployment-wide work (RLS spec §5.1); what it starts keeps this scope until an entry point
    // (a request, a job, a run, an event) enters its own
    return asPlatform("kernel start sequence", () => this.startSequence());
  }

  private async startSequence(): Promise<void> {
    if (this.shutdown.isShuttingDown()) throw new Error("kernel is stopped");
    const { config, options: opts } = this;
    const { worker, gateway } = this;
    if (
      config.extensionHost.personalStorage &&
      (config.roles.length !== 1 ||
        config.extensionHost.isolation ||
        config.extensionPermissions.autoApprove ||
        !opts.bootstrap)
    )
      throw new Error(
        "Personal storage requires one serving role, bootstrap and no general isolation or automatic approval",
      );
    if (config.roles.includes("worker") !== (worker !== undefined)) {
      throw new Error("the worker role's module does not match the roles");
    }
    if (config.roles.includes("gateway") !== (gateway !== undefined)) {
      throw new Error("the gateway role's module does not match the roles");
    }
    const cfg = () => this.configService.get();
    await this.redis.connect();
    this.checkpoint();
    await sql`select 1`.execute(this.pool);
    this.checkpoint();
    if (cfg().db.rls === "enforce") {
      const problem = await rlsEnforceProblem(this.pool, cfg().db.rlsOwnerRole);
      if (problem !== undefined) {
        throw new Error(
          `Cannot start with db.rls=enforce: ${problem}. Set db.url to a restricted runtime login and use a separate schema owner for db.migrationUrl only when running capybara migrate.`,
        );
      }
    }
    // In flight for the stop: aborted when the shutdown begins, which then waits for its session to end
    await this.shutdown.trackInFlight(
      prepareKernelDatabase(config.db, { pool: this.pool, signal: this.shutdown.signal }),
    );
    this.checkpoint();
    await this.shutdown.trackInFlight(this.platformComponents.initializeDependencyEdges());
    this.checkpoint();
    const publication = await this.shutdown.trackInFlight(
      this.permissionConfig.initialize({
        ...(opts.permissionConfigActivation !== undefined && {
          activation: opts.permissionConfigActivation,
        }),
        startup: { signal: this.shutdown.signal, remainingMs: () => this.shutdown.remainingMs() },
      }),
    );
    if (publication.outcome === "activated" || publication.outcome === "already-active")
      this.log.info("permission configuration activation committed", {
        outcome: publication.outcome,
        activeHash: publication.activeHash,
      });
    else if (publication.outcome === "mismatch")
      this.log.warn("Permission configuration differs from the active deployment configuration", {
        activeHash: publication.activeHash,
        candidateHash: publication.candidateHash,
        command: `capybara start --activate-permission-config ${publication.activeHash}`,
      });
    this.checkpoint();
    // official 清单来源按配置同步（幂等；每个副本启动时都做）
    await this.marketplaces.syncOfficialFromConfig();
    // No extra manifest here while one left traces (config-managed marketplaces, or entries the
    // last bootstrap run took from one): this service is configured differently from the one
    // that wrote them. Syncing would demote them, and the bootstrap step
    // would clear the extra entries' required / builtin under the built-in manifest's sha, which
    // the correctly configured services then find done and never repair. So both are skipped
    // (decided from the database before either runs); the start goes on with the state as it is
    const traces =
      opts.bootstrap?.extraManifest === undefined
        ? await this.bootstrap.extraManifestTraces()
        : { marketplaces: [], plugins: [] };
    const mismatch = hasExtraManifestTraces(traces);
    if (mismatch) {
      this.log.error(
        `${missingExtraManifestMessage(traces)}. The bootstrap step and the marketplace sync are skipped in this start`,
        { ...traces },
      );
    } else {
      // The extra manifest's marketplaces (an empty list demotes the config-managed rows). Without
      // an extra manifest nothing is synced or demoted: the check above may have run before
      // another replica's sync committed (ruling R16)
      await syncExtraMarketplaces(
        (m) => this.marketplaces.syncExtraFromConfig(m),
        opts.bootstrap !== undefined ? (await this.manifest()).extra?.marketplaces : undefined,
        this.log,
      );
    }
    // The bootstrap plugins (spec §7), once per manifest across replicas (the Redis lock
    // `lock:bootstrap`); a bootstrap entry named like a config-declared extension is kept
    if (opts.bootstrap !== undefined) {
      this.registry.declare(
        await ExtensionHost.declaredNames(config.extensions, {
          maxPackageBytes: config.packages.maxBytes,
          ...(opts[KERNEL_FIXTURE_TRUST] && { [KERNEL_FIXTURE_TRUST]: true }),
          ...(opts.resolveFrom !== undefined && { resolveFrom: opts.resolveFrom }),
        }),
      );
    }
    const bootstrapAgain =
      opts.bootstrap !== undefined && !mismatch && (await this.runBootstrap(opts.bootstrap.dir));
    this.checkpoint();
    // The bootstrap review's grants before the host loads (plan task 1.5a): a matching
    // `bootstrap.approvedReviews` preseed or `autoApprove` grants the batch now, so the
    // config-declared extensions and required pins it covers are admitted in this start. The gate
    // itself is enforced at the end of the start, after the second bootstrap pass
    const reviewInput = async () => ({
      manifest: opts.bootstrap !== undefined && !mismatch ? await this.manifest() : undefined,
      dir: opts.bootstrap?.dir,
      declared: !opts[KERNEL_FIXTURE_TRUST],
      resolveFrom: opts.resolveFrom,
    });
    await this.bootstrapReview.atStart(await reviewInput());
    const mode = config.extensionHost.personalStorage
      ? "personal_storage"
      : config.extensionHost.isolation
        ? "available"
        : "not_configured";
    await this.profile.start(await profileKey(mode));
    this.watchProfile();
    this.checkpoint();
    // no extension job runs on this replica before its enforcing start gate below
    this.host.holdWorkers();
    // 配置声明 → 安装记录（C15 / C13）。安装记录的包在本副本同步到 extensionHost.dir 后导入，
    // 与运行中的 reconcile 走同一条路径；迁移由一个副本持锁执行（ensureMigrated，C16）
    const packageFiles = async (d: { name: string; sha256: string }) =>
      reviewedPackageFiles(
        d.name,
        await this.blobs.get(d.sha256),
        { sha256: d.sha256 },
        { maxBytes: cfg().packages.maxBytes },
      );
    // abort-any(rare): once per extension migration at startup
    await this.host.load({
      config: config.extensions,
      installs: {
        desired: async () => {
          const desired = await this.installs.desired();
          if (config.extensionHost.personalStorage) {
            this.profile.assertFresh();
            const store = desired.find((d) => d.name === STORAGE_PLUGIN);
            if (store?.blobStore !== "pg")
              throw new Error("Missing required personal storage installation");
            store.personalStorage = await verifyStorageArchive(
              store,
              await this.blobs.get(store.sha256),
              config.packages.maxBytes,
            );
            this.profile.assertFresh();
          }
          return desired;
        },
        tier: (d, verifyBytes) =>
          installedExtensionTier(
            d,
            () => this.manifest(),
            this.blobs,
            verifyBytes,
            this.pinOnlyAdmission(),
            // #1371: the extra pin's own grant, from the same reviewed-grant lookup as pin-only
            // admission (extraPinTier still rechecks a live human-made grant covering the server)
            this.reviewedGrants,
            // a pin an earlier (or a newer) kernel's bootstrap step recorded: a rolling upgrade
            // keeps serving the install on either pin
            recordedBootstrapPins(() => this.kdb.db),
          ),
        sync: (d) =>
          syncPackage(cfg().extensionHost.dir, d.name, d.sha256, this.blobs, {
            maxBytes: cfg().packages.maxBytes,
          }),
        packageFiles,
        migrate: async (d, dir, signal) =>
          d.migratedSha === d.sha256
            ? "migrated"
            : ensureMigrated(
                {
                  db: this.kdb.db,
                  dbUrl: config.db.url,
                  extensionDb: () => this.extensionDbIdentity.resolve(d.name),
                  extensionCandidates: () => this.extensionDbIdentity.candidates(d.name),
                  extensionRecovery: this.host.credentialRecovery(d.name),
                  connectTimeoutMs: config.db.connectTimeoutMs,
                  bus: this.bus,
                  log: this.log,
                  // 宿主关闭时中止（运行中 reconcile 的迁移）；停机一开始就中止（启动加载中的迁移不等宿主关闭）
                  signal: AbortSignal.any([signal, this.shutdown.signal]),
                  timeoutMs: cfg().extensionHost.migrationTimeoutSeconds * 1000,
                },
                d.name,
                d.sha256,
                // the SQL run is checked against digests from the verified package bytes
                dir === undefined
                  ? undefined
                  : {
                      dir,
                      hostServices: migrationHostServices(d.section),
                      reviewed: {
                        path: packagePath(d.section.migrations ?? ""),
                        files: await packageFiles(d),
                      },
                    },
              ),
      },
    });
    this.checkpoint();
    const deviceProviders = this.host
      .list("device-provider")
      .filter((x) => x.capability === DEVICE_PROVIDER_EXTENSION_POINT)
      .map((x) => x.plugin);
    if (deviceProviders.length > 0) {
      for (const w of sandboxConfigWarnings(cfg(), deviceProviders)) {
        this.log[w.level](w.message);
      }
    }
    // The bootstrap review's start gate, enforcing, before any role part runs: a replica that
    // will not serve consumes no queue (kernel or extension), runs no schedule and holds no
    // channel connection. An extension's `ctx.bus` subscription made during the load already
    // receives messages (the bus has no gate). The required pins and config-declared extensions are
    // all known here; the pass after the bootstrap step's second pass checks again what that pass
    // added (optional and builtin plugins) before opening the role gates.
    await this.bootstrapReview.atStart({ ...(await reviewInput()), enforce: true });
    this.checkpoint();
    await this.shutdown.trackInFlight(this.host.warmBeforeServing(this.shutdown.signal));
    this.checkpoint();
    // Routes stay mounted and are resolved live: 503 extension.unavailable after an extension is revoked, back after it reloads (C17)
    this.http.mountPlugins(this.host.routeTable());
    // 订阅插件生命周期主题后补一次 reconcile（启动加载期间错过的消息，并写下第一轮心跳）
    await this.extensionLifecycle.start();
    await this.revocations.start();
    this.checkpoint();
    await this.extensionLifecycle.reconcile("startup");
    this.host.assertStorageReady();
    this.checkpoint();
    if (bootstrapAgain && opts.bootstrap !== undefined) {
      await this.runBootstrap(opts.bootstrap.dir, true);
      this.checkpoint();
      // The second pass installs its extensions through the lifecycle ops, which only publish
      // `kernel.plugins.changed`: this replica would load them whenever the message arrives. The
      // start loads them itself before it goes on (the template connectors plan against them) and
      // serves (an org's first request sees the builtin plugin's tools)
      await this.extensionLifecycle.reconcile("bootstrap");
      this.host.assertStorageReady();
      this.checkpoint();
    }
    // The bootstrap review's start gate (plan task 1.5a): a matching `bootstrap.approvedReviews`
    // preseed and `autoApprove` grant what the second pass added; a required revision without a
    // serving grant refuses the start with the batch hash and the command, before it serves
    const reviewed = await this.bootstrapReview.atStart({
      ...(await reviewInput()),
      enforce: true,
    });
    this.checkpoint();
    if (reviewed !== undefined && reviewed.granted > 0) {
      // Grants made now (a preseed, autoApprove) reach admission in this start: an extra-manifest
      // pin's tier reads them (#1371)
      await this.extensionLifecycle.reconcile("bootstrap-review");
      this.host.assertStorageReady();
      this.checkpoint();
    }
    // Include revisions added or approved by the second pass before claiming work.
    await this.shutdown.trackInFlight(this.host.warmBeforeServing(this.shutdown.signal));
    this.checkpoint();
    // the extension queue workers the load defined start only now
    this.host.assertStorageReady();
    this.profile.assertFresh();
    this.shutdown.openStartupGate();
    this.host.openWorkers();
    // The role parts (nest kernel spec §4): the worker role's queue consumers and schedules (the
    // start gate: their timers are armed at application bootstrap, but no tick runs before the
    // worker role opens the start gate here; the runOnStart jobs run then), the gateway role's
    // supervisor and webhook inbound
    worker?.start();
    if (gateway) await gateway.start(() => this.checkpoint());
    // The extra manifest's defaults (the platform default theme), at every start whether or not
    // the step ran in it (compose's `init` usually ran it): its themes exist only once the second
    // pass imported them. A no-op once applied or once a super admin chose; never fails the start
    if (opts.bootstrap !== undefined) {
      await this.bootstrapDefaults.apply((await this.manifest()).extra?.defaultTheme);
      this.checkpoint();
    }
    if (opts.source?.watch) {
      this.unwatchConfig = opts.source.watch(
        (raw) => {
          void this.configService
            .apply(raw, (before, next) => this.permissionConfig.publish(before, next))
            .catch((error: unknown) =>
              this.log.error("config reload failed", { error: errMsg(error) }),
            );
        },
        (err) => this.log.error("config watch error", { error: err.message }),
      );
    }
    this.checkpoint();
    // Last: the process says it is alive (in its roles) only once its start went through
    this.presence.start({
      replicaId: this.replicaStatus.replicaId,
      channelsHeld: () => gateway?.channelsHeld() ?? 0,
      devicesConnected: () => gateway?.devicesConnected() ?? 0,
    });
    this.startupComplete = true;
  }

  private watchProfile(): void {
    const lost = () => {
      this.shutdown.begin();
      // A fenced replica has no grace period for already dispatched calls.
      this.httpApp?.finishPluginDrain();
      for (const instance of this.registry.all()) instance.inflight.abort();
      this.host.revokeIsolatedInvocations({});
      // During init the failed checkpoint owns app.close(). Never wait for Nest
      // from inside its own bootstrap hook. Stop the role phases immediately.
      const stopping = this.startupComplete && this.closeApp ? this.closeApp() : this.stop();
      void stopping.catch((err) => this.log.error("profile loss shutdown failed", { err }));
    };
    if (this.profile.signal.aborted) lost();
    else this.profile.signal.addEventListener("abort", lost, { once: true });
    this.unwatchProfile = () => this.profile.signal.removeEventListener("abort", lost);
  }
  private unwatchProfile?: () => void;

  /**
   * Listens on `port` at `http.host` (0.0.0.0 by default; every role listens: worker-only serves
   * only `/healthz` and `/readyz`) after the start sequence; returns the actual port.
   */
  async listen(port: number): Promise<number> {
    // A shutdown already past the http phase must never open the port afterwards
    this.checkpoint();
    this.listenStarted = true;
    // In flight for the stop: closing HTTP while it listens would leave the port open
    this.listening = await this.shutdown.trackInFlight(
      this.http.listen(port, this.config.http.host),
    );
    this.checkpoint();
    this.log.info("kernel started", { roles: this.config.roles, port: this.listening });
    const insecure = insecurePublicUrlWarning(this.config);
    if (insecure !== null) this.log.warn(insecure);
    await this.warnIfSetupPending();
    return this.listening;
  }

  /** The built-in manifest (or `options.bootstrapManifest`) merged with the extra manifest, if any. */
  private manifest(): Promise<LoadedBootstrapManifest> {
    this.mergedManifest ??= loadBootstrapManifest({
      ...(this.options.bootstrapManifest !== undefined && {
        builtin: this.options.bootstrapManifest,
      }),
      ...(this.options.bootstrap?.extraManifest !== undefined && {
        extraManifest: this.options.bootstrap.extraManifest,
      }),
    });
    return this.mergedManifest;
  }

  /**
   * Runs the bootstrap step unless it is done for the manifest. A required entry that cannot be
   * completed (or a missing / tampered package: then nothing was installed) stops the start, so the
   * kernel never serves without a required plugin. A failed optional entry is logged and returns
   * true: the start runs the step once more after the extensions loaded (a declarative entry's
   * catalog files need the object store, which on a fresh deployment is itself a bootstrap plugin),
   * and the next start tries again while it stays incomplete. The first pass skips the `builtin`
   * entries (they may ship skills and templates, which need the object store) and returns true for
   * them too; the final pass imports them, and one that fails is logged like an optional entry.
   */
  private async runBootstrap(dir: string | undefined, final = false): Promise<boolean> {
    const manifest = await this.manifest();
    const bootstrap = this.bootstrap;
    if (await bootstrap.isDone(manifest)) return false;
    try {
      // The second pass records what the first one did (not `kept` for what it installed)
      await bootstrap.run({
        manifest,
        imports: this.pluginImport,
        updater: this.pluginUpdater,
        ...(dir !== undefined && { dir }),
        signal: this.shutdown.signal,
        ...(this.bootstrapCarry !== undefined && { carry: this.bootstrapCarry }),
        ...(this.bootstrapPackages !== undefined && { packages: this.bootstrapPackages }),
        deferBuiltin: !final,
      });
      return false;
    } catch (e) {
      // The step's own check under the lock (ruling R16): another replica's sync committed after
      // this start's check. Nothing was written; the start goes on like an R14 mismatch
      if (e instanceof BootstrapExtraMismatchError) {
        this.log.error(`${e.message}. The bootstrap step is skipped in this start`, {
          ...e.traces,
        });
        return false;
      }
      if (e instanceof BootstrapFailedError && !e.requiredFailed) {
        this.bootstrapCarry = e.results;
        this.bootstrapPackages = e.packages;
        if (e.failures.length === 0) {
          this.log.info(
            "bootstrap: builtin plugins are installed once the extensions have loaded",
            {
              deferred: e.deferred,
            },
          );
        } else if (final) {
          this.log.error(
            "bootstrap: optional or builtin plugins could not be installed; retried on the next start",
            { failures: e.failures },
          );
        } else {
          this.log.warn(
            "bootstrap: optional or builtin plugins could not be installed yet; retried once the extensions have loaded",
            { failures: e.failures },
          );
        }
        return true;
      }
      throw e;
    }
  }

  /** 部署尚无活跃超级管理员时提示去初始化；查询失败只记日志，不影响启动。 */
  private async warnIfSetupPending(): Promise<void> {
    try {
      if ((await this.accounts.countSuperAdmins()) === 0) {
        this.log.warn(
          "deployment is not set up; open the setup wizard or run `capybara admin create`",
        );
      }
    } catch (e) {
      this.log.warn("cannot check whether the deployment is set up", { error: errMsg(e) });
    }
  }

  async beforeApplicationShutdown(): Promise<void> {
    await this.stop();
  }

  /** Logs the end of the stop phases (Redis and the pool close right after, in the infra modules). */
  onApplicationShutdown(): void {
    if (!this.onlyRelease) this.log.info("kernel stopped");
  }

  /**
   * Runs the stop phases once (idempotent): the shutdown begins at once (`GracefulShutdown.begin`:
   * readiness answers 503, the start is aborted, the SSE streams close). Closing the application
   * calls this from `beforeApplicationShutdown`; `closeKernelApp` (the tests, the signal handlers
   * of `startKernelApp`) calls it directly next to `app.close()`, so the shutdown
   * begins before any module's `onModuleDestroy` runs (Nest runs those first).
   */
  stop(): Promise<void> {
    this.shutdown.begin();
    this.stopPromise ??= this.onlyRelease
      ? Promise.resolve()
      : this.runStopPhases().catch(async (err) => {
          this.unwatchProfile?.();
          await this.profile.stop(false);
          throw err;
        });
    return this.stopPromise;
  }

  private async runStopPhases(): Promise<void> {
    const log = this.log;
    const shutdown = this.shutdown;
    let drained = this.startupComplete;
    /** Waits for p within `min(budgetMs, what is left of the total)`; a timeout warns and returns false. */
    const within = async (
      label: string,
      p: Promise<unknown>,
      budgetMs = Number.POSITIVE_INFINITY,
    ): Promise<boolean> => {
      try {
        const remaining = Math.max(0, shutdown.remainingMs() - 2000);
        if (!remaining) {
          drained = false;
          void p.catch((err) => log.error("shutdown step failed", { step: label, err }));
          return false;
        }
        const done = await waitWithin(p, Math.min(budgetMs, remaining));
        if (!done) {
          drained = false;
          log.warn("shutdown step timed out", { step: label });
        }
        return done;
      } catch (e) {
        drained = false;
        log.error("shutdown step failed", { step: label, err: e });
        return false;
      }
    };

    // The start is not waited for (an extension setup can be arbitrarily slow): `begin()` aborted
    // the start's kernel migration, whose session the migrate phase waits for (the in-flight work
    // of the start sequence); the host close aborts extension migrations and closes the ctx of a
    // setup in progress; the other start steps exit at their checkpoints. A listen in progress is
    // waited for in the http phase (closing while listening would leave the port open).
    // Preserve dispatched isolated requests while revocation hints and the broker remain live.
    const storageDrain = this.profile.drainStorage(Math.max(0, shutdown.remainingMs() - 1000));
    const isolatedDrain = within(
      "isolated-drain",
      this.host.drainReplica(this.profile.signal.aborted ? 0 : shutdown.remainingMs()),
    );
    this.httpApp?.abortPluginRequests();
    // Leave the replica presence first: the admin console stops counting this process at once
    await within("presence", this.presence.stop(), 1_000);
    // Scheduled jobs (worker role): no new tick, the runs in progress get the stop signal; awaited
    // in the runs phase (before the extension host closes: a job may call an extension)
    const { worker, gateway } = this;
    const scheduledStopped = worker?.stopSchedules(STOP_BUDGET_MS.http + STOP_BUDGET_MS.runs);
    if (!this.listenStarted)
      drained =
        (await shutdown.drain(
          Math.min(STOP_BUDGET_MS.migrate, Math.max(0, shutdown.remainingMs() - 2000)),
        )) && drained;
    this.unwatchConfig?.();
    this.unwatchConfig = undefined;
    gateway?.unwatch();
    await within("webhooks-unsubscribe", gateway?.unsubscribe() ?? Promise.resolve(), 1_000);
    // Device connections: closed (1001) and their leases handed back before the HTTP server
    // closes, so the machines reconnect to another gateway replica at once
    await within("devices", gateway?.stopDevices() ?? Promise.resolve(), DEVICES_STOP_MS);
    // The host finishes any reconcile already in progress.
    await within("plugin-lifecycle", this.extensionLifecycle.stop(), 1_000);

    // Listen and ordinary HTTP close share a deadline. Preserve only draining transports.
    const httpDeadline = Date.now() + STOP_BUDGET_MS.http;
    if (this.listenStarted)
      drained =
        (await shutdown.drain(
          Math.min(STOP_BUDGET_MS.http, Math.max(0, shutdown.remainingMs() - 2000)),
        )) && drained;
    const http = this.httpApp;
    if (
      http &&
      !(await within("http", http.close(isolatedDrain), Math.max(0, httpDeadline - Date.now())))
    ) {
      http.closeAllConnections(true);
    }
    this.listening = undefined;
    // runs 阶段：停止领取运行、让本进程的运行在步骤边界停下并回到队列；再关闭运行队列的生产方连接。
    // 渠道长连接与之并行停止（中止 connect、释放租约），必须在插件关闭之前。
    const runsDeadline = Date.now() + STOP_BUDGET_MS.runs;
    const channelsStopped = gateway?.stopSupervisor();
    const runsBudget =
      Math.min(STOP_BUDGET_MS.runs, shutdown.remainingMs() - 2000) - RUNS_FORCE_CLOSE_MS;
    const runsDrained = worker?.drainRuns(Math.max(0, runsBudget));
    if (runsDrained) await within("runs", runsDrained, STOP_BUDGET_MS.runs);
    const evalsDrained = worker?.drainEvals(
      Math.max(0, runsDeadline - Date.now() - RUNS_FORCE_CLOSE_MS),
    );
    if (evalsDrained) {
      await within("evals", evalsDrained, Math.max(0, runsDeadline - Date.now()));
    }
    if (channelsStopped) {
      // 至少留 2s 交还租约：否则其他副本要等租约过期（默认 30s）才能接管
      await within(
        "channels",
        channelsStopped,
        Math.max(CHANNELS_STOP_MIN_MS, runsDeadline - Date.now()),
      );
    }
    await within(
      "scheduled-jobs",
      scheduledStopped ?? Promise.resolve(),
      Math.max(0, runsDeadline - Date.now()),
    );
    await within(
      "maintenance",
      worker?.closeMaintenance() ?? Promise.resolve(),
      Math.max(0, runsDeadline - Date.now()),
    );
    // titles before usage.report: a finishing title call enqueues its usage report
    await within("titles", this.titles.stop(), Math.max(0, runsDeadline - Date.now()));
    // prompt suggestions likewise: the call in flight is aborted and its job dropped
    await within(
      "prompt-suggestions",
      this.suggestions.stop(),
      Math.max(0, runsDeadline - Date.now()),
    );
    // usage.report: in-flight deliveries are aborted and retried by any replica; before the plugins close
    await within("usage-report", this.usageReport.stop(), Math.max(0, runsDeadline - Date.now()));
    // 出站投递：进行中的任务交还队列（由其他副本从 last_seq 续投），必须在插件关闭之前
    this.channelJobs.close();
    await within(
      "channel-outbound",
      this.channelOutbound.close(),
      Math.max(CHANNELS_STOP_MIN_MS, runsDeadline - Date.now()),
    );
    await isolatedDrain;
    http?.finishPluginDrain();
    await within("grant-revocation-hints", this.revocations.stop(), 1_000);
    await within(
      "plugins",
      Promise.resolve().then(() => this.host.close()),
      STOP_BUDGET_MS.plugins,
    );
    // 删掉本副本的加载状态行（尽力而为；崩溃副本心跳过期的行由 reconcile 清理）
    await within("plugin-status", this.replicaStatus.removeAll(), 1_000);
    if (this.isolationStatus) {
      await within(
        "isolation-status",
        this.isolationStatus.remove(this.replicaStatus.replicaId),
        1_000,
      );
    }
    if (!(await storageDrain)) drained = false;
    this.unwatchProfile?.();
    await within("profile", this.profile.stop(drained && shutdown.remainingMs() > 2000), 1000);
  }
}
