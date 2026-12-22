import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import {
  asPlatform,
  BootstrapReviewService,
  bootstrapRevisionDisplay,
  closeKernelApp,
  createLogger,
  ExtensionHost,
  ExtensionRegistry,
  ExtensionRevisionGrants,
  type IsolationTestAdmission,
  KERNEL_ISOLATION_TEST_SEAMS,
  type KernelAppOptions,
  type KernelConfig,
  KernelConfigSchema,
  type KernelLogger,
  kernelAppHttp,
  kernelAppPort,
  type LogLevel,
  loadBootstrapManifest,
  openExtensionCli,
  readExtensionPackage,
  revisionReviewHash,
  startKernelApp,
} from "@capybara-hq/kernel";
import {
  type BootstrapManifest,
  bootstrapFileName,
  DEVICE_HOST_KEY_PREFIX,
  DEVICE_SERVICE_NAME_RE,
  extensionPointRefs,
  SDK_VERSION,
} from "@capybara-hq/plugin-sdk";
import { createFreshDatabase, startTestRedis, type TestS3 } from "../containers.js";
import { packFixture } from "../fixtures.js";
import {
  assertOfflineOfficialMarketplace,
  type TestKernel,
  testKernelConfig,
  testKernelConfigInput,
} from "../kernel-helpers.js";
import { prepareRlsTestDb, registerTestExtensionNames } from "../rls-test-db.js";
import type { IsolationConfig, IsolationStack } from "./stack.js";

export type { IsolationTestAdmission };

/** What a test may ask of the kernel's isolation test seams ({@link isolationTestSeams}). */
export interface IsolationSeamsInput {
  /**
   * Per plugin name, the fixture admissions the isolated tier grants a config-declared archive:
   * `identitySourceFixture` and `pushProviderFixture` change nothing since the catalog marks
   * `identity-source@1` (catalog 11) and `push-provider@1` (catalog 10) isolatable, and so does
   * `objectStoreFixture` since catalog 15 marks `object-store@1`; they stay accepted until callers
   * stop passing them. `browserFullAccess` lets a plugin's client run in the page beside its
   * isolated server. `deviceProviderFixture` substitutes test archive provenance or enables the device-local test gateway. It never changes placement.
   */
  admission?: Record<string, IsolationTestAdmission>;
  /**
   * Reviewed destinations the kernel's extension egress sends to local fakes, with the PEM CA their
   * TLS certificates chain to (`ca`). A `hostname` key maps every port of that hostname to IP
   * literals; a `hostname:port` key maps that origin only to one `{ address, port }`, e.g.
   * `{ "push.vendor.example:443": { address: "127.0.0.1", port: fake.port } }` for a fake on a
   * random port. The URL, the Host header and TLS SNI keep the reviewed hostname. Every other
   * destination follows the ordinary checks.
   */
  net?: { hosts: Record<string, string[] | IsolationNetTarget>; ca?: string };
}

/** A `hostname:port` entry of {@link IsolationSeamsInput.net}: where that origin connects. */
export interface IsolationNetTarget {
  address: string;
  port: number;
}

type Seams = NonNullable<KernelAppOptions[typeof KERNEL_ISOLATION_TEST_SEAMS]>;

const ADMISSION_FLAGS = new Set([
  "browserFullAccess",
  "identitySourceFixture",
  "pushProviderFixture",
  "objectStoreFixture",
  "deviceProviderFixture",
  "httpRoutesFixture",
  "connectorFixture",
  "webFetchFixture",
  "embedsFixture",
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
    const hosts: Record<string, string[] | IsolationNetTarget> = {};
    const validPort = (n: unknown) =>
      typeof n === "number" && Number.isInteger(n) && n >= 1 && n <= 65_535;
    for (const [key, target] of Object.entries(input.net.hosts)) {
      const byPort = /^(.+):([0-9]{1,5})$/.exec(key);
      const host = byPort?.[1] ?? key;
      if (!HOSTNAME.test(host) || isIP(host) !== 0) {
        throw new Error(`isolation net host ${key} must be a hostname (not an IP literal)`);
      }
      if (Array.isArray(target)) {
        if (byPort !== null) {
          throw new Error(
            `isolation net host ${key}: a port-specific key maps to { address, port }`,
          );
        }
        if (target.length === 0 || target.some((ip) => isIP(ip) === 0)) {
          throw new Error(`isolation net host ${key} must map to one or more IP literals`);
        }
        hosts[key] = [...target];
        continue;
      }
      if (byPort === null || !validPort(Number(byPort[2]))) {
        throw new Error(
          `isolation net host ${key}: an { address, port } target needs a hostname:port key`,
        );
      }
      if (isIP(target.address) === 0 || !validPort(target.port)) {
        throw new Error(`isolation net host ${key} must map to an IP literal and a port 1-65535`);
      }
      hosts[key] = { address: target.address, port: target.port };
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
 * The kernel config of an isolated test kernel: {@link testKernelConfig}'s defaults (fixed master
 * key, the official marketplace off) with the prepared split-mode `db`, the archives as
 * config-declared extensions and `extensionHost.isolation` from the stack, and two of its test
 * defaults turned off: `extensionPermissions.autoApprove` (it would grant full access too:
 * {@link startIsolatedTestKernel} records only isolated grants) and `net.allowInsecureLoopback`
 * (plain http to loopback; reach fakes through the `net` seam's hostnames and CA instead).
 * `overrides` are top-level config keys and win, except that `extensionHost.isolation`,
 * `extensions` and those two switches always come from here (turning a switch on throws).
 */
export function isolatedKernelConfig(input: IsolatedKernelConfigOptions): KernelConfig {
  return testKernelConfig(...isolatedConfigArgs(input));
}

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

/**
 * The isolation test seam's fixture points of an admission, in the order of the kernel's
 * `testIsolatedPointsFor` (extensions/isolation-test-seam.ts): keep the two in step.
 */
export function admissionPoints(flags: IsolationTestAdmission | undefined): string[] | undefined {
  const points: string[] = [];
  if (flags?.identitySourceFixture === true) points.push("identity-source@1");
  if (flags?.pushProviderFixture === true) points.push("push-provider@1");
  return points.length > 0 ? points : undefined;
}

/** Return the realms the test operator has not explicitly acknowledged. */
export function ungrantedRealms(
  realms: Readonly<Record<string, unknown>>,
  flags: IsolationTestAdmission | undefined,
  services?: readonly string[],
): string[] {
  if (services !== undefined) {
    if (!Array.isArray(services) || !services.length)
      throw new Error("deviceHostServices requires a non-empty array of service names");
    const expected = new Set<string>();
    for (const name of services) {
      if (typeof name !== "string" || !DEVICE_SERVICE_NAME_RE.test(name))
        throw new Error("deviceHostServices requires valid service names");
      const key = DEVICE_HOST_KEY_PREFIX + name;
      if (expected.has(key)) throw new Error(`deviceHostServices: duplicate service ${name}`);
      expected.add(key);
    }
    const actual = realms.device;
    if (
      !Array.isArray(actual) ||
      actual.length !== expected.size ||
      !Array.from(actual).every((key) => expected.delete(key))
    )
      throw new Error(
        `deviceHostServices (${services.join(", ")}) must match the reviewed device keys exactly (${JSON.stringify(actual ?? [])})`,
      );
  }
  return Object.keys(realms)
    .filter((realm) => !(realm === "browser" && flags?.browserFullAccess === true))
    .filter((realm) => !(realm === "device" && services !== undefined))
    .sort();
}

/** One archive the harness did not grant, and the full-access realms that kept it out. */
export interface UngrantedRevision {
  plugin: string;
  realms: string[];
}

/**
 * Records the operator grant (`operator_cli`, as `capybara bootstrap approve` would) of each
 * config-declared archive whose review, on this isolation-configured host and with the test seam's
 * fixture points, asks for no full access beyond what its admission allows. An archive that needs
 * more gets no grant: like an unapproved revision in production, the kernel's start gate refuses
 * to serve it. Returns those archives.
 */
export async function grantIsolatedRevisions(
  config: KernelConfig,
  archives: readonly string[],
  admission: Readonly<Record<string, IsolationTestAdmission>>,
  logger: KernelLogger,
  deviceHostServices: IsolatedTestKernelInput["deviceHostServices"] = {},
): Promise<UngrantedRevision[]> {
  const ungranted: UngrantedRevision[] = [];
  const cli = await openExtensionCli(config, logger, {
    [KERNEL_ISOLATION_TEST_SEAMS]: { admission },
  });
  try {
    const grants = cli.app.get(ExtensionRevisionGrants);
    for (const file of archives) {
      const bytes = new Uint8Array(await readFile(file));
      const pkg = await readExtensionPackage(bytes, {
        maxBytes: config.packages.maxBytes,
        hostSdkVersion: SDK_VERSION,
      });
      const name = pkg.section.name;
      const sha512 = createHash("sha512").update(bytes).digest("hex");
      const flags = admission[name];
      const points = admissionPoints(flags);
      const display = bootstrapRevisionDisplay(
        {
          name,
          version: pkg.section.version,
          origin: "config",
          required: true,
          builtin: true,
          scope: "all",
          sha512,
          artifact: { kind: "extension", pkg },
        },
        {
          host: "available",
          authority: "operator",
          previous: undefined,
          ...(points !== undefined && { testIsolatedPoints: points }),
        },
      );
      const refused = ungrantedRealms(
        display.execution.realms,
        flags,
        Object.hasOwn(deviceHostServices, name) ? deviceHostServices[name] : undefined,
      );
      if (refused.length > 0) {
        ungranted.push({ plugin: name, realms: refused });
        continue;
      }
      // as the CLI refuses: a review with keys the catalog does not know can never be confirmed
      if (!display.execution.confirmable) {
        throw new Error(
          `${name} cannot be approved: permission keys the catalog does not know (${display.unknownKeys.join(", ")})`,
        );
      }
      if (display.missingPurposes.length > 0) {
        throw new Error(
          `${name} lacks purposes for ${display.missingPurposes.join(", ")}: it cannot be approved`,
        );
      }
      await asPlatform("isolated test harness records an isolated revision grant", () =>
        grants.record({
          revision: { plugin: name, version: pkg.section.version, sha512 },
          purposes: display.rows.map(({ key, zh, en }) => ({ key, zh, en })),
          realms: display.execution.realms,
          reviewHash: revisionReviewHash(display),
          approvalScope: { mode: "all" },
          source: "operator_cli",
          publisher: { evidence: "none" },
          approvedBy: null,
        }),
      );
    }
  } finally {
    await cli.close();
  }
  return ungranted;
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

/** The plugin name of the object store the `storage` option installs (isolated, brokered). */
export const ISOLATION_STORAGE_PLUGIN = "isolation-object-store";

export interface RequiredStoreArchive {
  file: string;
  name: string;
  packageName: string;
  version: string;
  integrity: string;
}

type SuppliedStore = Readonly<
  RequiredStoreArchive & {
    mode: "supplied";
    s3: Omit<TestS3, "stop">;
  }
>;

const archiveLimit = 64 * 1024 * 1024;

/** Read a single open file, allowing one extra byte to detect growth after stat. */
async function readSnapshot(path: string, maxBytes: number) {
  const file = await open(path, "r");
  try {
    const { size } = await file.stat();
    if (size > maxBytes) throw new Error(`Archive exceeds ${maxBytes} bytes`);
    const buffer = Buffer.alloc(size + 1);
    let length = 0;
    while (length <= size) {
      const { bytesRead } = await file.read(buffer, length, buffer.length - length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length !== size) throw new Error("Archive changed during read");
    return buffer.subarray(0, length);
  } finally {
    await file.close();
  }
}

async function readStoreSnapshot(pin: SuppliedStore, maxBytes: number) {
  const bytes = await readSnapshot(pin.file, maxBytes);
  const integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
  if (integrity !== pin.integrity) throw new Error("Required store integrity mismatch");
  const pkg = await readExtensionPackage(bytes, { maxBytes, hostSdkVersion: SDK_VERSION });
  if (pkg.packageJson.name !== pin.packageName)
    throw new Error("Required store packageName mismatch");
  if (pkg.section.name !== pin.name) throw new Error("Required store extension name mismatch");
  if (pkg.section.version !== pin.version) throw new Error("Required store version mismatch");
  if (!extensionPointRefs(pkg.section.manifest.provides).includes("object-store@1")) {
    throw new Error("Required store must provide object-store@1");
  }
  return { bytes, version: pin.version, sha256: pkg.sha256, integrity };
}

async function generatedStore(name: typeof ISOLATION_STORAGE_PLUGIN, work: string) {
  const { bytes } = await packFixture(name, work);
  const pkg = await readExtensionPackage(bytes, {
    maxBytes: archiveLimit,
    hostSdkVersion: SDK_VERSION,
  });
  return {
    bytes,
    sha256: pkg.sha256,
    version: pkg.section.version,
    integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}`,
  };
}

/** What the `storage` option prepared: the bootstrap pin, its offline directory and its config. */
interface PreparedStorage {
  name: string;
  mode: "supplied" | "generated";
  revision: { version: string; sha512: string; sha256: string };
  dir: string;
  manifest: BootstrapManifest;
  config: Record<string, unknown>;
}

/**
 * The `storage` option's object store: the packed fixture archive in an offline
 * bootstrap directory, a manifest pinning it (required) and its deployment config on the given or
 * a started S3. Undefined without the option.
 */
async function prepareStorage(
  input: IsolatedTestKernelInput,
  supplied: SuppliedStore | undefined,
  cleanups: (() => Promise<unknown>)[],
): Promise<PreparedStorage | undefined> {
  const storage = supplied ? { isolated: true, s3: supplied.s3 } : input.storage;
  if (storage === undefined) return undefined;
  if (storage === true || storage.isolated !== true) {
    throw new Error(
      "Object storage runs only isolated: pass storage: { isolated: true, s3 } with an https endpoint reached through net",
    );
  }
  const { s3 } = storage;
  const work = await mkdtemp(join(tmpdir(), "capybara-isolated-storage-"));
  cleanups.push(() => rm(work, { recursive: true, force: true }));
  const mode = supplied?.mode ?? "generated";
  const name = supplied?.name ?? ISOLATION_STORAGE_PLUGIN;
  const packed = supplied
    ? await readStoreSnapshot(
        supplied,
        Math.min(
          archiveLimit,
          KernelConfigSchema.shape.packages.parse(input.config?.packages ?? {}).maxBytes,
        ),
      )
    : await generatedStore(ISOLATION_STORAGE_PLUGIN, work);
  const entry = {
    name,
    source: "workspace" as const,
    // only check:bootstrap reads `path`; the kernel installs from the offline directory
    path: `plugins/${name}`,
    version: packed.version,
    integrity: packed.integrity,
    required: true,
  };
  const dir = join(work, "bootstrap");
  await mkdir(dir);
  await writeFile(join(dir, bootstrapFileName(entry)), packed.bytes);
  return {
    name,
    mode,
    revision: {
      version: entry.version,
      sha256: packed.sha256,
      sha512: createHash("sha512").update(packed.bytes).digest("hex"),
    },
    dir,
    manifest: { schemaVersion: 1, plugins: [entry] },
    config: {
      endpoint: s3.endpoint,
      region: s3.region,
      bucket: s3.bucket,
      accessKeyId: s3.accessKey,
      secretAccessKey: s3.secretKey,
      forcePathStyle: true,
      ...("publicEndpoint" in storage &&
        storage.publicEndpoint !== undefined && { publicEndpoint: storage.publicEndpoint }),
    },
  };
}

/**
 * Approves the storage pin as `capybara bootstrap approve --review-hash` does (source
 * `operator_cli`): reviews the manifest's pin from the offline directory, then exchanges the
 * review's hash for its grant, with the full access the review asks for.
 */
async function approveStoragePin(
  config: KernelConfig,
  storage: PreparedStorage,
  seams: Seams | undefined,
  logger: KernelLogger,
): Promise<void> {
  const manifest = await loadBootstrapManifest({ builtin: storage.manifest });
  const cli = await openExtensionCli(
    config,
    logger,
    seams ? { [KERNEL_ISOLATION_TEST_SEAMS]: seams } : {},
  );
  try {
    const service = cli.app.get(BootstrapReviewService);
    await asPlatform("isolated test harness approves its storage bootstrap pin", async () => {
      const inputs = await service.collect({
        manifest,
        dir: storage.dir,
        network: false,
        declared: false,
      });
      const review = await service.review(inputs);
      const [entry] = review.entries;
      if (
        !review.complete ||
        review.entries.length !== 1 ||
        !entry ||
        entry.origin !== "manifest" ||
        !entry.required ||
        entry.status !== "approvable" ||
        entry.name !== storage.name ||
        entry.version !== storage.revision.version ||
        entry.sha512 !== storage.revision.sha512 ||
        !entry.display ||
        Object.keys(entry.display.execution.realms).length !== 0
      ) {
        throw new Error(
          `Expected a complete isolated bootstrap review for ${storage.name} without full access`,
        );
      }
      await service.approve(inputs, review.hash, "cli");
    });
  } finally {
    await cli.close();
  }
}

/** Grants, config and revision reporting must use the exact declared bytes checked here. */
async function stageDeclarations(paths: readonly string[], cleanups: (() => Promise<unknown>)[]) {
  const dir = await mkdtemp(join(tmpdir(), "capybara-isolated-declared-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const staged: string[] = [];
  // Finish each write before starting the next so cleanup never races a pending write.
  for (const path of paths) {
    const target = join(dir, `${staged.length}.tgz`);
    await writeFile(target, await readSnapshot(path, archiveLimit));
    staged.push(target);
  }
  return staged;
}

/** The plugin name in a packed archive's manifest. */
async function declaredPlugin(file: string) {
  const pkg = await readExtensionPackage(new Uint8Array(await readFile(file)), {
    maxBytes: 64 * 1024 * 1024,
    hostSdkVersion: SDK_VERSION,
  });
  return pkg.section;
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
  const storage = await prepareStorage(input, supplied, cleanups);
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
  let overrides = input.config;
  if (storage !== undefined) {
    // the installed store's deployment config, merged with the stored one as for any install
    const extensionConfig = (overrides?.extensionConfig ?? {}) as Record<string, unknown>;
    overrides = {
      ...overrides,
      extensionConfig: { ...extensionConfig, [storage.name]: storage.config },
    };
  }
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
 *
 * Nothing is auto-approved: before the start the harness records an operator grant for each
 * archive with isolated server placement and only explicitly acknowledged browser or device keys.
 * An archive that needs additional full access gets no grant, so the kernel's start gate refuses to serve it
 * and this function throws, naming the realms. After the start it asserts {@link expectIsolated}
 * for every archive and, if one does not run isolated, closes the kernel and throws. `close()`
 * stops the kernel, drops the database and stops what it started.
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
