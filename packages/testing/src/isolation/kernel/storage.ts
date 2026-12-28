import { createHash } from "node:crypto";
import { mkdir, mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  asPlatform,
  BootstrapReviewService,
  KERNEL_ISOLATION_TEST_SEAMS,
  type KernelConfig,
  KernelConfigSchema,
  type KernelLogger,
  loadBootstrapManifest,
  openExtensionCli,
  readExtensionPackage,
} from "@capybara-hq/kernel";
import {
  type BootstrapManifest,
  bootstrapFileName,
  extensionPointRefs,
  SDK_VERSION,
} from "@capybara-hq/plugin-sdk";
import type { TestS3 } from "../../containers.js";
import { packFixture } from "../../fixtures.js";
import type { Seams } from "./seams.js";

/** The plugin name of the object store the `storage` option installs (isolated, brokered). */
export const ISOLATION_STORAGE_PLUGIN = "isolation-object-store";

export interface RequiredStoreArchive {
  file: string;
  name: string;
  packageName: string;
  version: string;
  integrity: string;
}

export type SuppliedStore = Readonly<
  RequiredStoreArchive & {
    mode: "supplied";
    s3: Omit<TestS3, "stop">;
  }
>;

export type StorageInput =
  | true
  | { s3: Omit<TestS3, "stop">; isolated?: true; publicEndpoint?: string }
  | undefined;

export const archiveLimit = 64 * 1024 * 1024;

/** Read a single open file, allowing one extra byte to detect growth after stat. */
export async function readSnapshot(path: string, maxBytes: number): Promise<Buffer> {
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
  if (pkg.packageJson.name !== pin.packageName) {
    throw new Error("Required store packageName mismatch");
  }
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
export interface PreparedStorage {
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
export async function prepareStorage(
  storageOption: StorageInput,
  configOverrides: Record<string, unknown> | undefined,
  supplied: SuppliedStore | undefined,
  cleanups: (() => Promise<unknown>)[],
): Promise<PreparedStorage | undefined> {
  const storage = supplied ? { isolated: true, s3: supplied.s3 } : storageOption;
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
          KernelConfigSchema.shape.packages.parse(configOverrides?.packages ?? {}).maxBytes,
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
export async function approveStoragePin(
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
export async function stageDeclarations(
  paths: readonly string[],
  cleanups: (() => Promise<unknown>)[],
): Promise<string[]> {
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

/** The plugin name and manifest in a packed archive. */
export async function declaredPlugin(file: string) {
  const pkg = await readExtensionPackage(new Uint8Array(await readFile(file)), {
    maxBytes: 64 * 1024 * 1024,
    hostSdkVersion: SDK_VERSION,
  });
  return pkg.section;
}
