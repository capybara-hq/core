import "reflect-metadata";
import type { BootstrapManifest } from "@capybara-hq/plugin-sdk";
import type { INestApplicationContext } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import type { ConfigSource } from "./config/load.js";
import type { KernelConfig } from "./config/schema.js";
import type { ConfigSourceKind } from "./config/sources.js";
import { provisionerUrlProblem } from "./db/database-roles.js";
import { GitGateway } from "./git/gateway.js";
import { createKernelAdapter } from "./http/adapter.js";
import { createHttpApp, type KernelHttp } from "./http/app.js";
import { NestLogAdapter } from "./http/nest-logger.js";
import { GracefulShutdown } from "./infra/lifecycle/graceful-shutdown.service.js";
import {
  handleShutdownSignals,
  type ShutdownSignalOptions,
} from "./infra/lifecycle/shutdown-signals.js";
import { setupSwagger } from "./infra/swagger/swagger.js";
import { KernelModule } from "./kernel.module.js";
import { KernelLifecycle } from "./lifecycle/kernel-lifecycle.js";
import {
  assertTestSwitchesExclusive,
  type KernelFixtureTrust,
  type KernelIsolationTestSeams,
} from "./lifecycle/tokens.js";
import type { KernelLogger } from "./log.js";
import { createConfiguredLogger } from "./log-config.js";
import type { KernelOverride } from "./overrides.js";
import { validatePermissionConfigActivation } from "./sandbox/permission-config-publication.js";

export {
  type IsolationTestAdmission,
  KERNEL_CHANNEL_FIXTURE,
  KERNEL_FIXTURE_TRUST,
  KERNEL_ISOLATION_TEST_SEAMS,
  KERNEL_KV_WRITE_FIXTURE,
  KERNEL_SOURCE_FIXTURE_GRANT,
} from "./lifecycle/tokens.js";

/** What {@link createKernelApp} takes besides the config. */
export interface KernelAppOptions extends KernelFixtureTrust, KernelIsolationTestSeams {
  /** Explicit startup CAS intent; never a reloadable configuration value. */
  permissionConfigActivation?: Readonly<{ expectedActiveHash: string }>;
  /** 配置来源；提供 `watch` 时启用热更新。 */
  source?: ConfigSource;
  /** 解析插件裸包名的目录，默认 `process.cwd()`；相对路径按当前 cwd 解析。 */
  resolveFrom?: string;
  /** Defaults to a logger built from `config.log` and `config.roles` (createConfiguredLogger). */
  logger?: KernelLogger;
  /** 热更新时与来源原始值合并的环境变量，默认 `process.env`。 */
  env?: NodeJS.ProcessEnv;
  /**
   * The bootstrap step (package ecosystem spec §7, startup bootstrap spec). When given, the start
   * runs it (see `extensions/bootstrap.ts`) before loading extensions unless it is already done for
   * the manifest, and refuses to start when it cannot complete a required entry. `dir`: the
   * optional offline directory whose `*.tgz` files are matched to the entries by sha512 (a missing
   * directory is an empty one); entries without a matching file are downloaded from
   * `packages.npmRegistry`. Omitted: no bootstrap step (tests, unless they ask for it).
   */
  bootstrap?: {
    dir?: string;
    /** Path of the extra bootstrap manifest merged into the built-in one (already resolved). */
    extraManifest?: string;
  };
  /** The bootstrap manifest; default the `bootstrap.json` shipped with the kernel package. */
  bootstrapManifest?: BootstrapManifest;
  /**
   * Where each extension deployment config field of the startup config comes from (the
   * `extensionConfigSources` returned by `loadConfigWithSources`); these fields are read-only in the
   * admin console (D8). When omitted it is derived from `config.extensionConfig`: fields present in
   * the environment are `env`, the rest take the `CAPYBARA_CONFIG_SOURCE` kind (file / nacos).
   */
  extensionConfigSources?: Record<string, Record<string, ConfigSourceKind>>;
  /**
   * The kernel's own tests' seams: values for the named seam tokens ({@link KernelOverride} lists
   * every one), registered in a global module so the domain modules that resolve these optional
   * tokens get them. Any other token is refused when the application is built.
   */
  overrides?: readonly KernelOverride[];
}

/**
 * Builds the kernel application (one Nest application, root module {@link KernelModule}) and sets
 * up its HTTP side, without initializing it: nothing connects and nothing starts. A failure
 * releases what was created (Redis connections, the pool) before it is thrown. Internal (not
 * exported from the package): {@link startKernelApp} and the kernel's own tests that need the
 * application before its start; everything else uses {@link createKernelApp}.
 */
export async function buildKernelApp(
  config: KernelConfig,
  options: KernelAppOptions = {},
): Promise<NestFastifyApplication> {
  validatePermissionConfigActivation(options.permissionConfigActivation);
  assertTestSwitchesExclusive(options);
  const provisioner = provisionerUrlProblem(config);
  if (provisioner !== undefined) throw new Error(provisioner);
  const logger = options.logger ?? createConfiguredLogger(config);
  const app = await NestFactory.create<NestFastifyApplication>(
    KernelModule.forRoot(config, { ...options, logger }),
    createKernelAdapter(config.http.trustProxy),
    { logger: new NestLogAdapter(logger), abortOnError: false },
  );
  const lifecycle = app.get(KernelLifecycle);
  const gateway = lifecycle.gatewayRoutes();
  try {
    lifecycle.attachHttp(
      await createHttpApp(
        {
          log: logger,
          servePlugins: config.roles.includes("api") || config.roles.includes("gateway"),
          ...(gateway !== undefined && { gateway }),
          ...(config.roles.includes("api") && { git: app.get(GitGateway, { strict: false }) }),
          replicaId:
            config.http.replicaId === undefined ? undefined : String(config.http.replicaId),
          packageMaxBytes: config.packages.maxBytes,
          routeMessageBytes: config.extensionHost.routes.messageBytes,
        },
        app,
      ),
      () => closeKernelApp(app),
    );
    setupSwagger(app, config.http.swagger);
  } catch (e) {
    // Nothing started: only release the connections (the stop phases are skipped)
    lifecycle.releaseOnly();
    await app.close();
    throw e;
  }
  return app;
}

const closing = new WeakMap<NestFastifyApplication, Promise<void>>();

/**
 * Closes a kernel application once (later calls get the same promise): the stop phases begin at
 * once (`KernelLifecycle.stop`: readiness 503, the start aborted at its next checkpoint), next to
 * `app.close()`, which runs the shutdown hooks (the stop phases are the same promise, then Redis
 * and the pool). Use it to stop an application from {@link createKernelApp} /
 * {@link startKernelApp} (tests, `@capybara-hq/testing`), so the stop begins before Nest's
 * `onModuleDestroy` hooks run.
 */
export function closeKernelApp(app: NestFastifyApplication): Promise<void> {
  let p = closing.get(app);
  if (p === undefined) {
    p = Promise.all([app.get(KernelLifecycle).stop(), app.close()]).then(() => {});
    closing.set(app, p);
  }
  return p;
}

/**
 * Initializes a built kernel application: `init()` runs the start sequence
 * (`KernelLifecycle.onApplicationBootstrap`). A failure (unless the shutdown began meanwhile) is
 * logged; either way the application is closed (the stop phases, then Redis and the pool) before
 * the error is thrown.
 */
async function initKernelApp(app: NestFastifyApplication): Promise<void> {
  try {
    await app.init();
  } catch (e) {
    if (!app.get(GracefulShutdown).isShuttingDown()) {
      app.get(KernelLifecycle).log.error("kernel start failed", { err: e });
    }
    await closeKernelApp(app);
    throw e;
  }
}

/**
 * Creates the kernel application and runs its start sequence (nest kernel spec §4): Redis,
 * migrations, the official marketplace, the bootstrap step, the extension load, the role parts,
 * extension routes, the lifecycle reconcile and the config watch. Does not listen and installs no
 * process-wide handler.
 */
export async function createKernelApp(
  config: KernelConfig,
  options: KernelAppOptions = {},
): Promise<NestFastifyApplication> {
  const app = await buildKernelApp(config, options);
  await initKernelApp(app);
  return app;
}

/**
 * Builds the kernel application, installs the SIGTERM / SIGINT handlers
 * ({@link handleShutdownSignals}), runs the start sequence and listens on `config.http.port`:
 * nothing is served before the start sequence finished. The handlers are installed before the
 * start, so a signal during it aborts the start at its next checkpoint and closes the application
 * cleanly; this function then rejects once the signal path has exited (with 0). A second signal
 * exits with 1 at once. A failed build or start is logged (`kernel start failed`) before it is
 * thrown.
 */
export async function startKernelApp(
  config: KernelConfig,
  options: KernelAppOptions = {},
  signalOptions: ShutdownSignalOptions = {},
): Promise<NestFastifyApplication> {
  const logger = options.logger ?? createConfiguredLogger(config);
  let app: NestFastifyApplication;
  try {
    app = await buildKernelApp(config, { ...options, logger });
  } catch (e) {
    // Nothing to stop (the build released what it created); the process entry only sees the error
    logger.error("kernel start failed", { err: e });
    throw e;
  }
  await startBuiltKernelApp(app, config, signalOptions);
  return app;
}

/**
 * The start half of {@link startKernelApp} for an application from {@link buildKernelApp}: installs
 * the signal handlers, runs the start sequence and listens on `config.http.port`. Internal (not
 * exported from the package): {@link startKernelApp} and the kernel's own tests that need the
 * application before its start.
 */
export async function startBuiltKernelApp(
  app: NestFastifyApplication,
  config: KernelConfig,
  signalOptions: ShutdownSignalOptions = {},
): Promise<void> {
  const lifecycle = app.get(KernelLifecycle);
  const signals = handleShutdownSignals(() => closeKernelApp(app), lifecycle.log, signalOptions);
  try {
    await initKernelApp(app);
    try {
      await lifecycle.listen(config.http.port);
    } catch (e) {
      if (!app.get(GracefulShutdown).isShuttingDown()) {
        lifecycle.log.error("kernel start failed", { err: e });
      }
      await closeKernelApp(app);
      throw e;
    }
  } catch (e) {
    // Stopped by a signal: the signal path closes and exits; otherwise nothing is left to stop
    const exiting = signals.exiting();
    if (exiting) await exiting;
    else signals.dispose();
    throw e;
  }
}

/** The in-process HTTP of a kernel application (`inject`, the route list). */
export function kernelAppHttp(app: INestApplicationContext): KernelHttp {
  return app.get(KernelLifecycle).http;
}

/** The port a kernel application listens on; undefined before it listens and after the stop. */
export function kernelAppPort(app: INestApplicationContext): number | undefined {
  return app.get(KernelLifecycle).port;
}
