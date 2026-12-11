import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { isIP } from "node:net";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import {
  closeKernelApp,
  createLogger,
  ExtensionHost,
  ExtensionRegistry,
  type IsolationTestAdmission,
  KERNEL_ISOLATION_TEST_SEAMS,
  type KernelAppOptions,
  type KernelConfig,
  KernelConfigSchema,
  kernelAppHttp,
  kernelAppPort,
  type LogLevel,
  readExtensionPackage,
  startKernelApp,
} from "@capybara-hq/kernel";
import { SDK_VERSION } from "@capybara-hq/plugin-sdk";
import { createFreshDatabase, startTestRedis } from "../containers.js";
import {
  assertOfflineOfficialMarketplace,
  type TestKernel,
  testKernelConfig,
} from "../kernel-helpers.js";
import { prepareRlsTestDb, registerTestExtensionNames } from "../rls-test-db.js";
import type { IsolationConfig, IsolationStack } from "./stack.js";

export type { IsolationTestAdmission };

/** What a test may ask of the kernel's isolation test seams ({@link isolationTestSeams}). */
export interface IsolationSeamsInput {
  /**
   * Per plugin name, the fixture admissions the isolated tier grants a config-declared archive:
   * `pushProviderFixture` / `identitySourceFixture` admit `push-provider@1` / `identity-source@1`
   * isolated before the catalog marks them isolatable; `browserFullAccess` lets a plugin's client
   * run in the page beside its isolated server. Nothing here widens the server realm.
   */
  admission?: Record<string, IsolationTestAdmission>;
  /**
   * Reviewed hostnames the kernel's extension egress resolves to local fakes (`hosts`: hostname to
   * IP literals), with the PEM CA their TLS certificates chain to (`ca`). Every other destination
   * follows the ordinary checks.
   */
  net?: { hosts: Record<string, string[]>; ca?: string };
}

type Seams = NonNullable<KernelAppOptions[typeof KERNEL_ISOLATION_TEST_SEAMS]>;

const ADMISSION_FLAGS = new Set([
  "browserFullAccess",
  "identitySourceFixture",
  "pushProviderFixture",
]);
const HOSTNAME =
  /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/i;

/**
 * The value of `KERNEL_ISOLATION_TEST_SEAMS` for `input`, checked against the plugins the kernel
 * loads: an admission must name one of `plugins` and set only known flags to `true`, and every
 * `net` host must be a hostname mapped to at least one IP literal. Undefined when `input` asks for
 * nothing (the kernel then decides exactly as in production).
 */
export function isolationTestSeams(
  input: IsolationSeamsInput,
  plugins: readonly string[],
): Seams | undefined {
  const admission: Record<string, IsolationTestAdmission> = {};
  for (const [plugin, flags] of Object.entries(input.admission ?? {})) {
    if (!plugins.includes(plugin)) {
      throw new Error(
        `isolation admission names ${plugin}, which is not among the kernel's extensions (${plugins.join(", ") || "none"})`,
      );
    }
    for (const [flag, value] of Object.entries(flags)) {
      if (!ADMISSION_FLAGS.has(flag) || value !== true) {
        throw new Error(
          `isolation admission of ${plugin}: ${flag} must be a known flag set to true`,
        );
      }
    }
    if (Object.keys(flags).length > 0) admission[plugin] = { ...flags };
  }
  let net: Seams["net"];
  if (input.net !== undefined) {
    const hosts: Record<string, string[]> = {};
    for (const [host, ips] of Object.entries(input.net.hosts)) {
      if (!HOSTNAME.test(host) || isIP(host) !== 0) {
        throw new Error(`isolation net host ${host} must be a hostname (not an IP literal)`);
      }
      if (ips.length === 0 || ips.some((ip) => isIP(ip) === 0)) {
        throw new Error(`isolation net host ${host} must map to one or more IP literals`);
      }
      hosts[host] = [...ips];
    }
    if (Object.keys(hosts).length === 0) throw new Error("isolation net needs at least one host");
    net = { hosts, ...(input.net.ca !== undefined && { ca: input.net.ca }) };
  }
  if (Object.keys(admission).length === 0 && net === undefined) return undefined;
  return {
    ...(Object.keys(admission).length > 0 && { admission }),
    ...(net !== undefined && { net }),
  };
}

/** Throws unless every entry is an absolute path to a packed plugin archive. */
export function assertArchivePaths(extensions: readonly string[]): void {
  if (extensions.length === 0)
    throw new Error("an isolated test kernel needs at least one archive");
  for (const entry of extensions) {
    if (!isAbsolute(entry) || !entry.endsWith(".tgz")) {
      throw new Error(
        `isolated extensions are packed plugin archives (an absolute .tgz path), not ${entry}: pack the plugin with packPluginArchive`,
      );
    }
  }
}

/**
 * The kernel config of an isolated test kernel: {@link testKernelConfig}'s defaults (auto-approved
 * permissions, loopback fakes, the official marketplace off) with the prepared split-mode `db`,
 * the archives as config-declared extensions and `extensionHost.isolation` from the stack.
 * `overrides` are top-level config keys and win, except that `extensionHost.isolation` and
 * `extensions` always come from the stack and the archives.
 */
export function isolatedKernelConfig(input: {
  redisUrl: string;
  db: KernelConfig["db"];
  isolation: Required<IsolationConfig>;
  extensions: readonly string[];
  cacheDir: string;
  overrides?: Record<string, unknown>;
}): KernelConfig {
  assertArchivePaths(input.extensions);
  const { extensionHost, extensions: _, ...rest } = input.overrides ?? {};
  const host = (extensionHost ?? {}) as Record<string, unknown>;
  return testKernelConfig(
    { pg: input.db.url, redis: input.redisUrl },
    {
      db: input.db,
      ...rest,
      extensions: [...input.extensions],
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
  );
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
}

/** The plugin name in a packed archive's manifest. */
async function pluginNameOf(file: string): Promise<string> {
  const pkg = await readExtensionPackage(new Uint8Array(await readFile(file)), {
    maxBytes: 64 * 1024 * 1024,
    hostSdkVersion: SDK_VERSION,
  });
  return pkg.section.name;
}

/**
 * Starts an in-process kernel that runs the given plugin archives on the real isolated extension
 * tier: no fixture trust (`KERNEL_FIXTURE_TRUST` is never set), `extensionHost.isolation` from the
 * stack, a fresh database prepared for split roles with row-level security enforced and each
 * plugin's own dedicated login (as `CAPYBARA_TEST_RLS=enforce`), and the isolation test seams built
 * from `admission` and `net` ({@link isolationTestSeams}). A plugin the kernel would refuse to
 * isolate fails the start, as it would in production. `close()` stops the kernel, drops the
 * database and stops what it started.
 */
export async function startIsolatedTestKernel(
  input: IsolatedTestKernelInput,
): Promise<IsolatedTestKernel> {
  assertArchivePaths(input.extensions);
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
  const plugins = await Promise.all(input.extensions.map(pluginNameOf));
  const seams = isolationTestSeams(input, plugins);
  const cleanups: (() => Promise<unknown>)[] = [];
  const cleanup = async () => {
    for (const fn of cleanups.reverse()) await fn().catch(() => {});
  };
  try {
    const cacheDir = await mkdtemp(join(tmpdir(), "capybara-isolated-kernel-"));
    cleanups.push(() => rm(cacheDir, { recursive: true, force: true }));
    let redisUrl = input.redisUrl;
    if (redisUrl === undefined) {
      // a kernel subscribes to the bus: never a shared Redis
      const redis = await startTestRedis();
      cleanups.push(() => redis.stop());
      redisUrl = redis.url;
    }
    const fresh = await createFreshDatabase(postgres.adminUrl);
    cleanups.push(() => fresh.drop());
    await registerTestExtensionNames(plugins);
    const db = await prepareRlsTestDb({
      ...KernelConfigSchema.shape.db.parse({ url: fresh.url }),
      rls: "enforce",
    });
    const config = isolatedKernelConfig({
      redisUrl,
      db,
      isolation: { ...input.stack.isolation, postgresSocket: postgres.socket },
      extensions: input.extensions,
      cacheDir,
      ...(input.config !== undefined && { overrides: input.config }),
    });
    assertOfflineOfficialMarketplace(config);
    const app = await startKernelApp(
      config,
      {
        env: {},
        ...(seams !== undefined && { [KERNEL_ISOLATION_TEST_SEAMS]: seams }),
        logger: createLogger(input.log?.level ?? "error", {
          write: input.log?.write ?? (() => {}),
        }),
      },
      // a test kernel never handles the process's SIGTERM / SIGINT
      { signals: new EventEmitter() },
    );
    let closed: Promise<void> | undefined;
    const finalRedis = redisUrl;
    return {
      app,
      http: kernelAppHttp(app),
      get port() {
        return kernelAppPort(app);
      },
      plugins,
      db: { adminUrl: fresh.url, config: db },
      redisUrl: finalRedis,
      close: () => {
        closed ??= closeKernelApp(app).finally(cleanup);
        return closed;
      },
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
 * with full access, `not_loaded` when no instance serves it. This is the runtime fact for both
 * config-declared archives and installs; the replica placement record is not used because it
 * records config-declared archives from the install tier map, which reports them in process.
 */
export function executionTierOf(kernel: Pick<TestKernel, "app">, plugin: string): ExecutionTier {
  const instance = kernel.app.get(ExtensionRegistry).current(plugin);
  if (!instance) return "not_loaded";
  return instance.isolated ? "isolated" : "in_process";
}

/**
 * Fails unless `plugin` runs on the real isolated tier of this kernel: the kernel has
 * `extensionHost.isolation` and its last supervisor probe passed (the checks behind `GET
 * /api/v1/admin/extension-isolation`: guard, Engine runtime, image, PostgreSQL socket), and the
 * instance serving `plugin` is isolated ({@link executionTierOf}). A plugin in the kernel process
 * (full access) or not loaded fails with the reason.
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
