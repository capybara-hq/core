import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  closeKernelApp,
  createLogger,
  ExtensionHost,
  ExtensionRegistry,
  KERNEL_ISOLATION_TEST_SEAMS,
  type KernelAppOptions,
  type KernelConfig,
  KernelConfigSchema,
  type KernelLogger,
  kernelAppHttp,
  kernelAppPort,
  type LogLevel,
  startKernelApp,
} from "@capybara-hq/kernel";
import { extensionPointRefs } from "@capybara-hq/plugin-sdk";
import { createFreshDatabase, startTestRedis, type TestS3 } from "../containers.js";
import {
  assertOfflineOfficialMarketplace,
  type TestKernel,
  testKernelConfig,
  testKernelConfigInput,
} from "../kernel-helpers.js";
import { prepareRlsTestDb, registerTestExtensionNames } from "../rls-test-db.js";
import { grantIsolatedRevisions } from "./kernel/grants.js";
import {
  assertArchivePaths,
  type IsolationSeamsInput,
  isolationTestSeams,
} from "./kernel/seams.js";
import {
  approveStoragePin,
  declaredPlugin,
  type PreparedStorage,
  prepareStorage,
  type SuppliedStore,
  stageDeclarations,
} from "./kernel/storage.js";
import type { IsolationConfig, IsolationStack } from "./stack.js";

export {
  admissionPoints,
  grantIsolatedRevisions,
  type UngrantedRevision,
  ungrantedRealms,
} from "./kernel/grants.js";
export {
  assertArchivePaths,
  type IsolationNetTarget,
  type IsolationSeamsInput,
  type IsolationTestAdmission,
  isolationTestSeams,
} from "./kernel/seams.js";
export { ISOLATION_STORAGE_PLUGIN, type RequiredStoreArchive } from "./kernel/storage.js";

/** What {@link isolatedKernelConfig} builds a config from. */
export interface IsolatedKernelConfigOptions {
  redisUrl: string;
  db: KernelConfig["db"];
  isolation: Required<IsolationConfig>;
  extensions: readonly string[];
  cacheDir: string;
  overrides?: Record<string, unknown>;
}

/**
 * The kernel config of an isolated test kernel: {@link testKernelConfig}'s defaults (fixed master
 * key, the official marketplace off) with the prepared split-mode `db`, the archives as
 * config-declared extensions and `extensionHost.isolation` from the stack, and two of its test
 * defaults turned off: `extensionPermissions.autoApprove` and `net.allowInsecureLoopback`.
 */
export function isolatedKernelConfig(input: IsolatedKernelConfigOptions): KernelConfig {
  return testKernelConfig(...isolatedConfigArgs(input));
}

/**
 * The raw (unparsed, JSON-safe) input of {@link isolatedKernelConfig}, for an isolated replica
 * child that parses it itself.
 */
export function isolatedKernelConfigInput(
  input: IsolatedKernelConfigOptions,
): Record<string, unknown> {
  return testKernelConfigInput(...isolatedConfigArgs(input));
}

/** The arguments of `testKernelConfig` / `testKernelConfigInput` for an isolated test kernel. */
function isolatedConfigArgs(
  input: IsolatedKernelConfigOptions,
): Parameters<typeof testKernelConfigInput> {
  assertArchivePaths(input.extensions);
  const {
    extensionHost,
    extensions: _,
    extensionPermissions,
    net,
    ...rest
  } = input.overrides ?? {};
  const host = (extensionHost ?? {}) as Record<string, unknown>;
  const permissions = (extensionPermissions ?? {}) as Record<string, unknown>;
  const netOverrides = (net ?? {}) as Record<string, unknown>;
  if (permissions.autoApprove === true) {
    throw new Error(
      "an isolated test kernel never auto-approves (it would grant full access): the harness records the isolated grants itself",
    );
  }
  if (netOverrides.allowInsecureLoopback === true) {
    throw new Error(
      "an isolated test kernel keeps net.allowInsecureLoopback off: map the fake's hostname with the net seam (hosts and ca) instead",
    );
  }
  return [
    { pg: input.db.url, redis: input.redisUrl },
    {
      db: input.db,
      ...rest,
      extensions: [...input.extensions],
      extensionPermissions: { ...permissions, autoApprove: false },
      net: { ...netOverrides, allowInsecureLoopback: false },
      extensionHost: {
        dir: input.cacheDir,
        ...host,
        isolation: {
          engineUrl: input.isolation.engineUrl,
          image: input.isolation.image,
          socketDir: input.isolation.socketDir,
          postgresSocket: input.isolation.postgresSocket,
        },
      },
    },
  ];
}

/** A running isolated test kernel ({@link startIsolatedTestKernel}). */
export interface IsolatedTestKernel extends TestKernel {
  /** The plugin names of the archives, in order. */
  readonly plugins: readonly string[];
  /** The kernel's database: its admin URL (seeding and inspecting) and runtime config. */
  readonly db: { adminUrl: string; config: KernelConfig["db"] };
  /** The Redis the kernel uses. */
  readonly redisUrl: string;
}

export interface IsolatedTestKernelInput extends IsolationSeamsInput {
  /**
   * Exact host service names acknowledged for device full access per caller archive.
   * Omit a plugin to refuse device full access. Never grants server or browser access.
   */
  deviceHostServices?: Readonly<Record<string, readonly string[]>>;
  /** The running stack ({@link startIsolationStack}). */
  stack: Pick<IsolationStack, "isolation" | "postgresAdminUrl">;
  /** Absolute paths of packed plugin archives (`packPluginArchive`), loaded as config entries. */
  extensions: string[];
  /**
   * The PostgreSQL server the kernel gets a fresh database on and its Unix socket; default the
   * stack's. A server of your own must listen on a host socket that asks for passwords.
   */
  postgres?: { adminUrl: string; socket: string };
  /** A Redis of your own; default a dedicated container, stopped by `close()`. */
  redisUrl?: string;
  /** Top-level config keys ({@link isolatedKernelConfig}). */
  config?: Record<string, unknown>;
  /** JSON log lines at `log.level` and above (discarded by default). */
  log?: { level: LogLevel; write: (line: string) => void };
  /**
   * Install a required offline fixture with an operator grant: the brokered store archive, which
   * runs isolated and joins the asserted plugins on every replica. Only `{ isolated: true, s3 }` is
   * accepted (object storage never runs in the kernel process): the S3 endpoint is https, reached
   * through `net`; `publicEndpoint` is where browsers (and `uploadLibraryFile`) send presigned
   * requests. Requires the optional peer @capybara-hq/plugin-tools to pack the fixture.
   */
  storage?: true | { s3: Omit<TestS3, "stop">; isolated?: true; publicEndpoint?: string };
}

/** The PostgreSQL an isolated kernel uses: the caller's, else the stack's (with its socket). */
export function isolatedPostgresOf(input: {
  stack: Pick<IsolationStack, "isolation" | "postgresAdminUrl">;
  postgres?: { adminUrl: string; socket: string };
}): { adminUrl: string; socket: string } {
  const postgres =
    input.postgres ??
    (input.stack.postgresAdminUrl !== undefined && input.stack.isolation.postgresSocket
      ? { adminUrl: input.stack.postgresAdminUrl, socket: input.stack.isolation.postgresSocket }
      : undefined);
  if (postgres === undefined) {
    throw new Error(
      "an isolated test kernel needs a PostgreSQL with a host socket: start the stack with postgres (the default) or pass postgres",
    );
  }
  return postgres;
}

/** What {@link prepareIsolatedKernel} set up for one or more isolated kernels on one database. */
export interface PreparedIsolatedKernel {
  plugins: string[];
  /** The `KERNEL_ISOLATION_TEST_SEAMS` value, undefined when nothing was asked. */
  seams: ReturnType<typeof isolationTestSeams>;
  /** The raw config input (JSON-safe) and its parsed config. */
  configInput: Record<string, unknown>;
  config: KernelConfig;
  db: KernelConfig["db"];
  adminUrl: string;
  redisUrl: string;
  logger: KernelLogger;
  /** Why archives got no grant (`plugin needs full access (realms)`), or "". */
  refusal: string;
  installedRevision?: PreparedStorage["revision"] & {
    name: string;
    mode: "supplied" | "generated";
  };
  /** The `storage` option's bootstrap step (`startKernelApp` options), undefined without it. */
  bootstrap?: Pick<KernelAppOptions, "bootstrap" | "bootstrapManifest">;
}

function validateDeclaredPlugins(
  declared: Awaited<ReturnType<typeof declaredPlugin>>[],
  deviceHostServices: Record<string, readonly string[]>,
  supplied: SuppliedStore | undefined,
): string[] {
  const plugins = declared.map((section) => section.name);
  for (const plugin of Object.keys(deviceHostServices)) {
    if (!plugins.includes(plugin)) throw new Error(`deviceHostServices: unknown plugin ${plugin}`);
  }
  if (supplied) {
    const names = new Set([supplied.name]);
    for (const { name, manifest } of declared) {
      if (names.has(name)) throw new Error(`Duplicate isolated plugin ${name}`);
      names.add(name);
      if (extensionPointRefs(manifest.provides).includes("object-store@1")) {
        throw new Error(`Second object-store@1 provider: ${name}`);
      }
    }
  }
  return plugins;
}

async function resolveRedisUrl(
  redisUrl: string | undefined,
  cleanups: (() => Promise<unknown>)[],
): Promise<string> {
  if (redisUrl !== undefined) return redisUrl;
  // a kernel subscribes to the bus: never a shared Redis
  const redis = await startTestRedis();
  cleanups.push(() => redis.stop());
  return redis.url;
}

function mergeStorageOverrides(
  overrides: Record<string, unknown> | undefined,
  storage: PreparedStorage | undefined,
): Record<string, unknown> | undefined {
  if (storage === undefined) return overrides;
  // the installed store's deployment config, merged with the stored one as for any install
  const extensionConfig = (overrides?.extensionConfig ?? {}) as Record<string, unknown>;
  return {
    ...overrides,
    extensionConfig: { ...extensionConfig, [storage.name]: storage.config },
  };
}

/**
 * Everything before an isolated kernel starts, shared by {@link startIsolatedTestKernel} and the
 * isolated dual-replica harness: the plugin names and seams, a Redis (dedicated unless given), a
 * fresh split-role RLS-enforced database with each plugin's login, the config (no auto-approval,
 * no insecure loopback) and the isolated-only operator grants. Pushes its cleanups to `cleanups`.
 */
export async function prepareIsolatedKernel(
  input: IsolatedTestKernelInput,
  postgres: { adminUrl: string; socket: string },
  cleanups: (() => Promise<unknown>)[],
  supplied?: SuppliedStore,
): Promise<PreparedIsolatedKernel> {
  const deviceHostServices = structuredClone(input.deviceHostServices ?? {});
  assertArchivePaths(input.extensions);
  const extensions = supplied
    ? await stageDeclarations(input.extensions, cleanups)
    : input.extensions;
  const declared = await Promise.all(extensions.map(declaredPlugin));
  const plugins = validateDeclaredPlugins(declared, deviceHostServices, supplied);
  const storage = await prepareStorage(input.storage, input.config, supplied, cleanups);
  if (storage && plugins.includes(storage.name)) {
    throw new Error(
      `the storage option installs ${storage.name} itself: do not pass it among the isolated archives`,
    );
  }
  const admission = { ...input.admission };
  if (storage) {
    plugins.push(storage.name);
    admission[storage.name] = { objectStoreFixture: true };
  }
  const seams = isolationTestSeams({ admission, ...(input.net && { net: input.net }) }, plugins);
  const cacheDir = await mkdtemp(join(tmpdir(), "capybara-isolated-kernel-"));
  cleanups.push(() => rm(cacheDir, { recursive: true, force: true }));
  const redisUrl = await resolveRedisUrl(input.redisUrl, cleanups);
  const fresh = await createFreshDatabase(postgres.adminUrl);
  cleanups.push(() => fresh.drop());
  await registerTestExtensionNames(plugins);
  const db = await prepareRlsTestDb({
    ...KernelConfigSchema.shape.db.parse({ url: fresh.url }),
    rls: "enforce",
  });
  const overrides = mergeStorageOverrides(input.config, storage);
  const options: IsolatedKernelConfigOptions = {
    redisUrl,
    db,
    isolation: { ...input.stack.isolation, postgresSocket: postgres.socket },
    extensions,
    cacheDir,
    ...(overrides !== undefined && { overrides }),
  };
  // the replicas' children parse the same input themselves
  const configInput = isolatedKernelConfigInput(options);
  const config = isolatedKernelConfig(options);
  assertOfflineOfficialMarketplace(config);
  const logger = createLogger(input.log?.level ?? "error", {
    write: input.log?.write ?? (() => {}),
  });
  const ungranted = await grantIsolatedRevisions(
    config,
    extensions,
    input.admission ?? {},
    logger,
    deviceHostServices,
  );
  if (storage !== undefined) await approveStoragePin(config, storage, seams, logger);
  return {
    plugins,
    seams,
    configInput,
    config,
    db,
    adminUrl: fresh.url,
    redisUrl,
    logger,
    refusal: ungranted
      .map((u) => `${u.plugin} needs full access (${u.realms.join(", ")})`)
      .join("; "),
    ...(storage !== undefined && {
      installedRevision: { name: storage.name, mode: storage.mode, ...storage.revision },
      bootstrap: { bootstrap: { dir: storage.dir }, bootstrapManifest: storage.manifest },
    }),
  };
}

/** The start error when archives got no grant: the kernel's refusal, with the realms. */
export function refusedStart(refusal: string, error: unknown): Error {
  if (refusal === "") return error instanceof Error ? error : new Error(String(error));
  return new Error(
    `isolated test kernel refused: ${refusal}, so it was not approved and the kernel did not start: ${
      error instanceof Error ? error.message : String(error)
    }`,
    { cause: error },
  );
}

/** A kernel that started although archives got no grant (never expected). */
export function startedDespiteRefusal(refusal: string): Error {
  return new Error(`isolated test kernel refused: ${refusal}, but the kernel started anyway`);
}

/**
 * Starts an in-process kernel that runs the given plugin archives on the real isolated extension
 * tier: no fixture trust (`KERNEL_FIXTURE_TRUST` is never set), `extensionHost.isolation` from the
 * stack, a fresh database prepared for split roles with row-level security enforced and each
 * plugin's own dedicated login (as `CAPYBARA_TEST_RLS=enforce`), and the isolation test seams built
 * from `admission` and `net` ({@link isolationTestSeams}).
 */
export async function startIsolatedTestKernel(
  input: IsolatedTestKernelInput,
): Promise<IsolatedTestKernel> {
  assertArchivePaths(input.extensions);
  const postgres = isolatedPostgresOf(input);
  const cleanups: (() => Promise<unknown>)[] = [];
  let cleaned: Promise<void> | undefined;
  const cleanup = () => {
    cleaned ??= (async () => {
      for (const fn of cleanups.reverse()) await fn().catch(() => {});
    })();
    return cleaned;
  };
  try {
    const prepared = await prepareIsolatedKernel(input, postgres, cleanups);
    const { plugins, seams, config, logger, refusal, db, adminUrl, bootstrap } = prepared;
    const redisUrl = prepared.redisUrl;
    let app: Awaited<ReturnType<typeof startKernelApp>>;
    try {
      app = await startKernelApp(
        config,
        {
          env: {},
          ...(seams !== undefined && { [KERNEL_ISOLATION_TEST_SEAMS]: seams }),
          ...bootstrap,
          logger,
        },
        // a test kernel never handles the process's SIGTERM / SIGINT
        { signals: new EventEmitter() },
      );
    } catch (error) {
      throw refusedStart(refusal, error);
    }
    let closed: Promise<void> | undefined;
    const closeKernel = () => {
      closed ??= closeKernelApp(app).finally(cleanup);
      return closed;
    };
    if (refusal !== "") {
      await closeKernel();
      throw startedDespiteRefusal(refusal);
    }
    try {
      for (const plugin of plugins) await expectIsolated({ app }, plugin);
    } catch (error) {
      await closeKernel();
      throw error;
    }
    return {
      app,
      http: kernelAppHttp(app),
      get port() {
        return kernelAppPort(app);
      },
      plugins,
      db: { adminUrl, config: db },
      redisUrl,
      close: closeKernel,
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

/** Where a plugin's server code runs in a kernel. */
export type ExecutionTier = "isolated" | "in_process" | "not_loaded";

/**
 * Where `plugin` runs in this kernel process now, read from the instance the kernel serves
 * (`ExtensionRegistry.current(plugin).isolated`): `isolated` when its code runs in isolated lanes
 * (its registrations came from a sandboxed child), `in_process` when it runs in the kernel process
 * with full access, `not_loaded` when no instance serves it.
 */
export function executionTierOf(kernel: Pick<TestKernel, "app">, plugin: string): ExecutionTier {
  const instance = kernel.app.get(ExtensionRegistry).current(plugin);
  if (!instance) return "not_loaded";
  return instance.isolated ? "isolated" : "in_process";
}

/**
 * Fails unless `plugin` runs on the real isolated tier of this kernel: the kernel has
 * `extensionHost.isolation` and its last supervisor probe passed, and the instance serving
 * `plugin` is isolated ({@link executionTierOf}).
 */
export async function expectIsolated(
  kernel: Pick<TestKernel, "app">,
  plugin: string,
): Promise<void> {
  const probe = kernel.app.get(ExtensionHost).isolationRecord().probe;
  if (probe === undefined) {
    throw new Error(
      `expected ${plugin} to run isolated, but the kernel has no extensionHost.isolation (nothing can run isolated)`,
    );
  }
  if (!probe.result.ok) {
    throw new Error(
      `expected ${plugin} to run isolated, but the isolation supervisor fails its ${probe.result.check} check: ${probe.result.message}`,
    );
  }
  const tier = executionTierOf(kernel, plugin);
  if (tier === "not_loaded") {
    throw new Error(`expected ${plugin} to run isolated, but the kernel serves no instance of it`);
  }
  if (tier !== "isolated") {
    throw new Error(
      `expected ${plugin} to run isolated, but it runs in the kernel process with full access`,
    );
  }
}
