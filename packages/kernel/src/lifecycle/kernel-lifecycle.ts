import type { ExtensionContext } from "@capybara-hq/plugin-sdk";
import {
  type BeforeApplicationShutdown,
  Inject,
  Injectable,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
  Optional,
} from "@nestjs/common";
import type { Redis } from "ioredis";
import type { Kysely } from "kysely";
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
import { ExtensionBlobs } from "../extensions/blobs.js";
import {
  type BootstrapEntryResult,
  BootstrapFailedError,
  BootstrapService,
} from "../extensions/bootstrap.js";
import { BootstrapDefaultsService } from "../extensions/bootstrap-defaults.js";
import {
  BootstrapExtraMismatchError,
  type LoadedBootstrapManifest,
  loadBootstrapManifest,
} from "../extensions/bootstrap-extra.js";
import { BootstrapReviewService } from "../extensions/bootstrap-review.js";
import { DeploymentProfileLease } from "../extensions/deployment-profile.js";
import { ExtensionHost } from "../extensions/host.js";
import { ExtensionInstalls } from "../extensions/installs.js";
import { ReplicaIsolationStore } from "../extensions/isolated/status.js";
import {
  type PinOnlyAdmission,
  REVIEWED_GRANTS,
  type ReviewedGrants,
} from "../extensions/isolated/tier.js";
import { ExtensionLifecycle } from "../extensions/lifecycle.js";
import { ExtensionRegistry } from "../extensions/registry.js";
import { ExtensionRevocations } from "../extensions/revocation.js";
import { ReplicaStatusStore } from "../extensions/sources.js";
import type { KernelHttpApp } from "../http/app.js";
import type { GatewayRoutes } from "../http/gateway-routes.js";
import { AccountsService } from "../identity/accounts.js";
import { insecurePublicUrlWarning } from "../identity/cookies.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform } from "../infra/database/org-scope.js";
import { GracefulShutdown } from "../infra/lifecycle/graceful-shutdown.service.js";
import { ReplicaPresence } from "../infra/presence/replica-presence.js";
import { KERNEL_BUS, KERNEL_LOGGER, KERNEL_POOL, REDIS } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import { GatewayRole } from "../roles/gateway-role.js";
import { WorkerRole } from "../roles/worker-role.js";
import { UsageReporter } from "../runtime/usage-report.js";
import { PermissionConfigPublication } from "../sandbox/permission-config-publication.js";
import { runKernelStartSequence } from "./kernel-start.js";
import { runKernelStopPhases, STOP_BUDGET_MS } from "./kernel-stop.js";
import { KERNEL_APP_OPTIONS } from "./tokens.js";

export { STOP_BUDGET_MS };

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * The kernel's start order and stop phases on Nest's hooks (nest kernel spec §4).
 *
 * Start (`onApplicationBootstrap`, run by `app.init()`): Redis ready -> kernel migrations ->
 * official marketplace sync -> bootstrap -> extension host load -> role parts (workers, schedules,
 * gateway) -> mount extension routes -> extension lifecycle reconcile -> (second bootstrap pass)
 * -> config watch. {@link listen} runs only after that resolved, so nothing is served before the
 * extensions are loaded. A stop requested meanwhile makes the sequence throw at its next
 * checkpoint.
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
  private unwatchProfile: (() => void) | undefined;
  /** What the first bootstrap pass did, carried into the second one. */
  private bootstrapCarry: BootstrapEntryResult[] | undefined;
  /** The packages the first bootstrap pass obtained, so the second downloads nothing again. */
  private bootstrapPackages: ReadonlyMap<string, Uint8Array> | undefined;
  /** The merged bootstrap manifest, read once per start. */
  private mergedManifest: Promise<LoadedBootstrapManifest> | undefined;
  private startupComplete = false;
  private closeApp?: () => Promise<void>;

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
    await runKernelStartSequence({
      config: this.config,
      options: this.options,
      configService: this.configService,
      log: this.log,
      pool: this.pool,
      redis: this.redis,
      kdb: this.kdb,
      shutdown: this.shutdown,
      host: this.host,
      extensionDbIdentity: this.extensionDbIdentity,
      registry: this.registry,
      installs: this.installs,
      blobs: this.blobs,
      profile: this.profile,
      extensionLifecycle: this.extensionLifecycle,
      revocations: this.revocations,
      replicaStatus: this.replicaStatus,
      bootstrap: this.bootstrap,
      bootstrapDefaults: this.bootstrapDefaults,
      bootstrapReview: this.bootstrapReview,
      marketplaces: this.marketplaces,
      platformComponents: this.platformComponents,
      permissionConfig: this.permissionConfig,
      bus: this.bus,
      presence: this.presence,
      worker: this.worker,
      gateway: this.gateway,
      reviewedGrants: this.reviewedGrants,
      getHttp: () => this.http,
      checkpoint: () => this.checkpoint(),
      manifest: () => this.manifest(),
      pinOnlyAdmission: () => this.pinOnlyAdmission(),
      runBootstrap: (dir, final) => this.runBootstrap(dir, final),
      watchProfile: () => this.watchProfile(),
      setUnwatchConfig: (unwatch) => {
        this.unwatchConfig = unwatch;
      },
      markStartupComplete: () => {
        this.startupComplete = true;
      },
    });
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
            { deferred: e.deferred },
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

  /** Warn when the deployment has no active super admin yet; query failures only log and never block startup. */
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

  private runStopPhases(): Promise<void> {
    return runKernelStopPhases({
      log: this.log,
      shutdown: this.shutdown,
      startupComplete: this.startupComplete,
      listenStarted: this.listenStarted,
      httpApp: this.httpApp,
      host: this.host,
      profile: this.profile,
      extensionLifecycle: this.extensionLifecycle,
      revocations: this.revocations,
      replicaStatus: this.replicaStatus,
      usageReport: this.usageReport,
      titles: this.titles,
      suggestions: this.suggestions,
      channelJobs: this.channelJobs,
      channelOutbound: this.channelOutbound,
      presence: this.presence,
      worker: this.worker,
      gateway: this.gateway,
      isolationStatus: this.isolationStatus,
      clearListening: () => {
        this.listening = undefined;
      },
      clearConfigWatch: () => {
        this.unwatchConfig?.();
        this.unwatchConfig = undefined;
      },
      clearProfileWatch: () => {
        this.unwatchProfile?.();
      },
    });
  }
}
