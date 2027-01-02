import { DEVICE_PROVIDER_EXTENSION_POINT, type ExtensionContext } from "@capybara-hq/plugin-sdk";
import type { Redis } from "ioredis";
import { type Kysely, sql } from "kysely";
import type { KernelAppOptions } from "../app.js";
import type { MarketplacesService } from "../catalog/marketplaces.service.js";
import type { PlatformComponents } from "../catalog/platform-components.js";
import type { KernelConfig } from "../config/schema.js";
import type { ExtensionDbIdentity } from "../db/extension-db.js";
import type { ExtensionBlobs } from "../extensions/blobs.js";
import type { BootstrapService } from "../extensions/bootstrap.js";
import type { BootstrapDefaultsService } from "../extensions/bootstrap-defaults.js";
import {
  hasExtraManifestTraces,
  type LoadedBootstrapManifest,
  missingExtraManifestMessage,
  syncExtraMarketplaces,
} from "../extensions/bootstrap-extra.js";
import { recordedBootstrapPins } from "../extensions/bootstrap-recorded-pins.js";
import type { BootstrapReviewService } from "../extensions/bootstrap-review.js";
import type { DeploymentProfileLease } from "../extensions/deployment-profile.js";
import { ExtensionHost } from "../extensions/host.js";
import type { ExtensionInstalls } from "../extensions/installs.js";
import {
  installedExtensionTier,
  type PinOnlyAdmission,
  type ReviewedGrants,
} from "../extensions/isolated/tier.js";
import type { ExtensionLifecycle } from "../extensions/lifecycle.js";
import { ensureMigrated, migrationHostServices } from "../extensions/migrate-lock.js";
import { reviewedPackageFiles } from "../extensions/package-files.js";
import {
  profileKey,
  STORAGE_PLUGIN,
  verifyStorageArchive,
} from "../extensions/personal-storage.js";
import type { ExtensionRegistry } from "../extensions/registry.js";
import type { ExtensionRevocations } from "../extensions/revocation.js";
import type { ReplicaStatusStore } from "../extensions/sources.js";
import { syncPackage } from "../extensions/sync.js";
import type { KernelHttpApp } from "../http/app.js";
import type { KernelConfigService } from "../infra/config/kernel-config.service.js";
import type { KernelDb } from "../infra/database/kernel-db.js";
import { rlsEnforceProblem } from "../infra/database/rls-role.js";
import type { GracefulShutdown } from "../infra/lifecycle/graceful-shutdown.service.js";
import type { ReplicaPresence } from "../infra/presence/replica-presence.js";
import { prepareKernelDatabase } from "../kernel.js";
import type { KernelLogger } from "../log.js";
import { packagePath } from "../packages/tgz.js";
import type { GatewayRole } from "../roles/gateway-role.js";
import type { WorkerRole } from "../roles/worker-role.js";
import type { PermissionConfigPublication } from "../sandbox/permission-config-publication.js";
import { sandboxConfigWarnings } from "../sandbox/sandbox.service.js";
import { KERNEL_FIXTURE_TRUST } from "./tokens.js";

export interface KernelStartContext {
  readonly config: KernelConfig;
  readonly options: KernelAppOptions;
  readonly configService: KernelConfigService;
  readonly log: KernelLogger;
  // biome-ignore lint/suspicious/noExplicitAny: the pool carries no schema types
  readonly pool: Kysely<any>;
  readonly redis: Redis;
  readonly kdb: KernelDb;
  readonly shutdown: GracefulShutdown;
  readonly host: ExtensionHost;
  readonly extensionDbIdentity: ExtensionDbIdentity;
  readonly registry: ExtensionRegistry;
  readonly installs: ExtensionInstalls;
  readonly blobs: ExtensionBlobs;
  readonly profile: DeploymentProfileLease;
  readonly extensionLifecycle: ExtensionLifecycle;
  readonly revocations: ExtensionRevocations;
  readonly replicaStatus: ReplicaStatusStore;
  readonly bootstrap: BootstrapService;
  readonly bootstrapDefaults: BootstrapDefaultsService;
  readonly bootstrapReview: BootstrapReviewService;
  readonly marketplaces: MarketplacesService;
  readonly platformComponents: PlatformComponents;
  readonly permissionConfig: PermissionConfigPublication;
  readonly bus: Pick<ExtensionContext["bus"], "publish" | "subscribe">;
  readonly presence: ReplicaPresence;
  readonly worker: WorkerRole | undefined;
  readonly gateway: GatewayRole | undefined;
  readonly reviewedGrants: ReviewedGrants | undefined;
  readonly getHttp: () => KernelHttpApp;
  checkpoint: () => void;
  manifest: () => Promise<LoadedBootstrapManifest>;
  pinOnlyAdmission: () => PinOnlyAdmission | undefined;
  runBootstrap: (dir: string | undefined, final?: boolean) => Promise<boolean>;
  watchProfile: () => void;
  setUnwatchConfig: (unwatch: () => void) => void;
  markStartupComplete: () => void;
}

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

function deploymentProfileMode(
  config: KernelConfig,
): "personal_storage" | "available" | "not_configured" {
  if (config.extensionHost.personalStorage) return "personal_storage";
  if (config.extensionHost.isolation) return "available";
  return "not_configured";
}

function validateStartConfig(
  config: KernelConfig,
  opts: KernelAppOptions,
  worker: WorkerRole | undefined,
  gateway: GatewayRole | undefined,
): void {
  if (
    config.extensionHost.personalStorage &&
    (config.roles.length !== 1 ||
      config.extensionHost.isolation ||
      config.extensionPermissions.autoApprove ||
      !opts.bootstrap)
  ) {
    throw new Error(
      "Personal storage requires one serving role, bootstrap and no general isolation or automatic approval",
    );
  }
  if (config.roles.includes("worker") !== (worker !== undefined)) {
    throw new Error("the worker role's module does not match the roles");
  }
  if (config.roles.includes("gateway") !== (gateway !== undefined)) {
    throw new Error("the gateway role's module does not match the roles");
  }
}

async function prepareDatabaseAndPermissions(ctx: KernelStartContext): Promise<void> {
  const { config, options: opts } = ctx;
  const cfg = () => ctx.configService.get();
  await ctx.redis.connect();
  ctx.checkpoint();
  await sql`select 1`.execute(ctx.pool);
  ctx.checkpoint();
  if (cfg().db.rls === "enforce") {
    const problem = await rlsEnforceProblem(ctx.pool, cfg().db.rlsOwnerRole);
    if (problem !== undefined) {
      throw new Error(
        `Cannot start with db.rls=enforce: ${problem}. Set db.url to a restricted runtime login and use a separate schema owner for db.migrationUrl only when running capybara migrate.`,
      );
    }
  }
  // In flight for the stop: aborted when the shutdown begins, which then waits for its session to end
  await ctx.shutdown.trackInFlight(
    prepareKernelDatabase(config.db, { pool: ctx.pool, signal: ctx.shutdown.signal }),
  );
  ctx.checkpoint();
  await ctx.shutdown.trackInFlight(ctx.platformComponents.initializeDependencyEdges());
  ctx.checkpoint();
  const publication = await ctx.shutdown.trackInFlight(
    ctx.permissionConfig.initialize({
      ...(opts.permissionConfigActivation !== undefined && {
        activation: opts.permissionConfigActivation,
      }),
      startup: { signal: ctx.shutdown.signal, remainingMs: () => ctx.shutdown.remainingMs() },
    }),
  );
  if (publication.outcome === "activated" || publication.outcome === "already-active") {
    ctx.log.info("permission configuration activation committed", {
      outcome: publication.outcome,
      activeHash: publication.activeHash,
    });
  } else if (publication.outcome === "mismatch") {
    ctx.log.warn("Permission configuration differs from the active deployment configuration", {
      activeHash: publication.activeHash,
      candidateHash: publication.candidateHash,
      command: `capybara start --activate-permission-config ${publication.activeHash}`,
    });
  }
  ctx.checkpoint();
}

async function syncStartupMarketplaces(ctx: KernelStartContext): Promise<boolean> {
  const { options: opts } = ctx;
  // Sync official marketplace sources from config (idempotent; runs on every replica at startup)
  await ctx.marketplaces.syncOfficialFromConfig();
  // No extra manifest here while one left traces (config-managed marketplaces, or entries the
  // last bootstrap run took from one): this service is configured differently from the one
  // that wrote them. Syncing would demote them, and the bootstrap step
  // would clear the extra entries' required / builtin under the built-in manifest's sha, which
  // the correctly configured services then find done and never repair. So both are skipped
  // (decided from the database before either runs); the start goes on with the state as it is
  const traces =
    opts.bootstrap?.extraManifest === undefined
      ? await ctx.bootstrap.extraManifestTraces()
      : { marketplaces: [], plugins: [] };
  const mismatch = hasExtraManifestTraces(traces);
  if (mismatch) {
    ctx.log.error(
      `${missingExtraManifestMessage(traces)}. The bootstrap step and the marketplace sync are skipped in this start`,
      { ...traces },
    );
  } else {
    // The extra manifest's marketplaces (an empty list demotes the config-managed rows). Without
    // an extra manifest nothing is synced or demoted: the check above may have run before
    // another replica's sync committed (ruling R16)
    await syncExtraMarketplaces(
      (m) => ctx.marketplaces.syncExtraFromConfig(m),
      opts.bootstrap !== undefined ? (await ctx.manifest()).extra?.marketplaces : undefined,
      ctx.log,
    );
  }
  return mismatch;
}

async function loadExtensionsForStart(ctx: KernelStartContext): Promise<void> {
  const { config } = ctx;
  const cfg = () => ctx.configService.get();
  // Config declarations -> install records (C15 / C13). Installed packages are synced into
  // extensionHost.dir on this replica before import, sharing the same path as runtime reconcile;
  // migrations run under a single-replica lock (ensureMigrated, C16).
  const packageFiles = async (d: { name: string; sha256: string }) =>
    reviewedPackageFiles(
      d.name,
      await ctx.blobs.get(d.sha256),
      { sha256: d.sha256 },
      { maxBytes: cfg().packages.maxBytes },
    );
  // abort-any(rare): once per extension migration at startup
  await ctx.host.load({
    config: config.extensions,
    installs: {
      desired: async () => {
        const desired = await ctx.installs.desired();
        if (config.extensionHost.personalStorage) {
          ctx.profile.assertFresh();
          const store = desired.find((d) => d.name === STORAGE_PLUGIN);
          if (store?.blobStore !== "pg") {
            throw new Error("Missing required personal storage installation");
          }
          store.personalStorage = await verifyStorageArchive(
            store,
            await ctx.blobs.get(store.sha256),
            config.packages.maxBytes,
          );
          ctx.profile.assertFresh();
        }
        return desired;
      },
      tier: (d, verifyBytes) =>
        installedExtensionTier(
          d,
          () => ctx.manifest(),
          ctx.blobs,
          verifyBytes,
          ctx.pinOnlyAdmission(),
          // #1371: the extra pin's own grant, from the same reviewed-grant lookup as pin-only
          // admission (extraPinTier still rechecks a live human-made grant covering the server)
          ctx.reviewedGrants,
          // a pin an earlier (or a newer) kernel's bootstrap step recorded: a rolling upgrade
          // keeps serving the install on either pin
          recordedBootstrapPins(() => ctx.kdb.db),
        ),
      sync: (d) =>
        syncPackage(cfg().extensionHost.dir, d.name, d.sha256, ctx.blobs, {
          maxBytes: cfg().packages.maxBytes,
        }),
      packageFiles,
      migrate: async (d, dir, signal) =>
        d.migratedSha === d.sha256
          ? "migrated"
          : ensureMigrated(
              {
                db: ctx.kdb.db,
                dbUrl: config.db.url,
                extensionDb: () => ctx.extensionDbIdentity.resolve(d.name),
                extensionCandidates: () => ctx.extensionDbIdentity.candidates(d.name),
                extensionRecovery: ctx.host.credentialRecovery(d.name),
                connectTimeoutMs: config.db.connectTimeoutMs,
                bus: ctx.bus,
                log: ctx.log,
                // Abort when the host closes (runtime reconcile migration) or as soon as shutdown
                // begins (startup load migrations do not wait for host close)
                signal: AbortSignal.any([signal, ctx.shutdown.signal]),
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
}

async function startRolesAndWatchers(ctx: KernelStartContext): Promise<void> {
  const { options: opts, worker, gateway } = ctx;
  // the extension queue workers the load defined start only now
  await worker?.prepareQueues();
  ctx.checkpoint();
  ctx.host.assertStorageReady();
  ctx.profile.assertFresh();
  ctx.shutdown.openStartupGate();
  ctx.host.openWorkers();
  // The role parts (nest kernel spec §4): the worker role's queue consumers and schedules (the
  // start gate: their timers are armed at application bootstrap, but no tick runs before the
  // worker role opens the start gate here; the runOnStart jobs run then), the gateway role's
  // supervisor and webhook inbound
  worker?.start();
  if (gateway) await gateway.start(() => ctx.checkpoint());
  // The extra manifest's defaults (the platform default theme), at every start whether or not
  // the step ran in it (compose's `init` usually ran it): its themes exist only once the second
  // pass imported them. A no-op once applied or once a super admin chose; never fails the start
  if (opts.bootstrap !== undefined) {
    await ctx.bootstrapDefaults.apply((await ctx.manifest()).extra?.defaultTheme);
    ctx.checkpoint();
  }
  if (opts.source?.watch) {
    ctx.setUnwatchConfig(
      opts.source.watch(
        (raw) => {
          void ctx.configService
            .apply(raw, (before, next) => ctx.permissionConfig.publish(before, next))
            .catch((error: unknown) =>
              ctx.log.error("config reload failed", { error: errMsg(error) }),
            );
        },
        (err) => ctx.log.error("config watch error", { error: err.message }),
      ),
    );
  }
  ctx.checkpoint();
  // Last: the process says it is alive (in its roles) only once its start went through
  ctx.presence.start({
    replicaId: ctx.replicaStatus.replicaId,
    channelsHeld: () => gateway?.channelsHeld() ?? 0,
    devicesConnected: () => gateway?.devicesConnected() ?? 0,
  });
  ctx.markStartupComplete();
}

export async function runKernelStartSequence(ctx: KernelStartContext): Promise<void> {
  if (ctx.shutdown.isShuttingDown()) throw new Error("kernel is stopped");
  const { config, options: opts } = ctx;
  validateStartConfig(config, opts, ctx.worker, ctx.gateway);
  await prepareDatabaseAndPermissions(ctx);

  const mismatch = await syncStartupMarketplaces(ctx);
  // The bootstrap plugins (spec §7), once per manifest across replicas (the Redis lock
  // `lock:bootstrap`); a bootstrap entry named like a config-declared extension is kept
  if (opts.bootstrap !== undefined) {
    ctx.registry.declare(
      await ExtensionHost.declaredNames(config.extensions, {
        maxPackageBytes: config.packages.maxBytes,
        ...(opts[KERNEL_FIXTURE_TRUST] && { [KERNEL_FIXTURE_TRUST]: true }),
        ...(opts.resolveFrom !== undefined && { resolveFrom: opts.resolveFrom }),
      }),
    );
  }
  const bootstrapAgain =
    opts.bootstrap !== undefined && !mismatch && (await ctx.runBootstrap(opts.bootstrap.dir));
  ctx.checkpoint();

  // The bootstrap review's grants before the host loads (plan task 1.5a): a matching
  // `bootstrap.approvedReviews` preseed or `autoApprove` grants the batch now, so the
  // config-declared extensions and required pins it covers are admitted in this start. The gate
  // itself is enforced at the end of the start, after the second bootstrap pass
  const reviewInput = async () => ({
    manifest: opts.bootstrap !== undefined && !mismatch ? await ctx.manifest() : undefined,
    dir: opts.bootstrap?.dir,
    declared: !opts[KERNEL_FIXTURE_TRUST],
    resolveFrom: opts.resolveFrom,
  });
  await ctx.bootstrapReview.atStart(await reviewInput());
  await ctx.profile.start(await profileKey(deploymentProfileMode(config)));
  ctx.watchProfile();
  ctx.checkpoint();
  // no extension job runs on this replica before its enforcing start gate below
  ctx.host.holdWorkers();
  await loadExtensionsForStart(ctx);
  ctx.checkpoint();

  const deviceProviders = ctx.host
    .list("device-provider")
    .filter((x) => x.capability === DEVICE_PROVIDER_EXTENSION_POINT)
    .map((x) => x.plugin);
  if (deviceProviders.length > 0) {
    for (const w of sandboxConfigWarnings(ctx.configService.get(), deviceProviders)) {
      ctx.log[w.level](w.message);
    }
  }
  // The bootstrap review's start gate, enforcing, before any role part runs: a replica that
  // will not serve consumes no queue (kernel or extension), runs no schedule and holds no
  // channel connection. An extension's `ctx.bus` subscription made during the load already
  // receives messages (the bus has no gate). The required pins and config-declared extensions are
  // all known here; the pass after the bootstrap step's second pass checks again what that pass
  // added (optional and builtin plugins) before opening the role gates.
  await ctx.bootstrapReview.atStart({ ...(await reviewInput()), enforce: true });
  ctx.checkpoint();
  await ctx.shutdown.trackInFlight(ctx.host.warmBeforeServing(ctx.shutdown.signal));
  ctx.checkpoint();
  // Routes stay mounted and are resolved live: 503 extension.unavailable after an extension is revoked, back after it reloads (C17)
  ctx.getHttp().mountPlugins(ctx.host.routeTable());
  // Run a catch-up reconcile after subscribing to the plugin lifecycle topic (covers messages
  // missed during startup loading and writes the first heartbeat)
  await ctx.extensionLifecycle.start();
  await ctx.revocations.start();
  ctx.checkpoint();
  await ctx.extensionLifecycle.reconcile("startup");
  ctx.host.assertStorageReady();
  ctx.checkpoint();

  if (bootstrapAgain && opts.bootstrap !== undefined) {
    await ctx.runBootstrap(opts.bootstrap.dir, true);
    ctx.checkpoint();
    // The second pass installs its extensions through the lifecycle ops, which only publish
    // `kernel.plugins.changed`: this replica would load them whenever the message arrives. The
    // start loads them itself before it goes on (the template connectors plan against them) and
    // serves (an org's first request sees the builtin plugin's tools)
    await ctx.extensionLifecycle.reconcile("bootstrap");
    ctx.host.assertStorageReady();
    ctx.checkpoint();
  }
  // The bootstrap review's start gate (plan task 1.5a): a matching `bootstrap.approvedReviews`
  // preseed and `autoApprove` grant what the second pass added; a required revision without a
  // serving grant refuses the start with the batch hash and the command, before it serves
  const reviewed = await ctx.bootstrapReview.atStart({
    ...(await reviewInput()),
    enforce: true,
  });
  ctx.checkpoint();
  if (reviewed !== undefined && reviewed.granted > 0) {
    // Grants made now (a preseed, autoApprove) reach admission in this start: an extra-manifest
    // pin's tier reads them (#1371)
    await ctx.extensionLifecycle.reconcile("bootstrap-review");
    ctx.host.assertStorageReady();
    ctx.checkpoint();
  }
  // Include revisions added or approved by the second pass before claiming work.
  await ctx.shutdown.trackInFlight(ctx.host.warmBeforeServing(ctx.shutdown.signal));
  ctx.checkpoint();

  await startRolesAndWatchers(ctx);
}
