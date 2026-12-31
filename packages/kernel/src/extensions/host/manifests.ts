import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, resolve as resolvePath } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  EXTENSION_POINT_CARDINALITY,
  type ExtensionManifest,
  extensionPointRefs,
  MODEL_PROVIDER_EXTENSION_POINT_V2,
  OBJECT_STORE_EXTENSION_POINT,
  type PluginExtensionSection,
  parseExtensionPoint,
  type StaticExtensionManifest,
  staticPermissionDeclarations,
} from "@capybara-hq/plugin-sdk";
import { unreachableSecrets } from "../../config/fields.js";
import type { ExtensionDbConnection } from "../../db/extension-db.js";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { migrate } from "../../db/migrator.js";
import { pluginSchemaName } from "../../db/plugin-schema-name.js";
import type { KernelIsolationTestSeams } from "../../lifecycle/tokens.js";
import { packagePath } from "../../packages/tgz.js";
import { canonicalJson } from "../../tools/canonical-json.js";
import { arkDeploymentSchema } from "../ark-discovery.js";
import type { DesiredExtension } from "../installs.js";
import { importExtensionModule } from "../instance.js";
import { isolatedDeploymentSchema } from "../isolated/admission.js";
import {
  readConfiguredExtensionPackage,
  stageConfiguredExtensionPackage,
} from "../isolated/configured-package.js";
import { testModelLoadMemberFor } from "../isolation-test-seam.js";
import { assertHostMigrationGrant, migrationHostServices } from "../migrate-lock.js";
import {
  type ExtensionPackageSection,
  permissionSetOfSection,
  readMigrationSql,
} from "../package.js";
import { reviewedPackageFiles } from "../package-files.js";
import { computePermissionSet, type PermissionSet } from "../permission-set.js";
import { STORAGE_PLUGIN } from "../personal-storage.js";
import { ExtensionResolveError } from "../resolve.js";
import type { RevisionFacts } from "../revision-approvals.js";
import type { RevisionIdentity } from "../revision-grants.js";
import { sourceGrantPin } from "../source-fixture-grant.js";
import type { HostRuntime } from "./runtime-contract.js";
import {
  archiveKey,
  errMsg,
  hasHostServices,
  type ImportedEntry,
  type InstanceSpec,
  type IsolatedSource,
} from "./types.js";

/**
 * Separates config-declared plugins whose `requires` can only be satisfied by install records
 * so they can be resolved after install records load. Iterates to a fixed point (deferring a
 * plugin also removes what it provides). Only plugins in `deferrable` may be deferred.
 */
export function splitDeferred(
  manifests: ExtensionManifest[],
  deferrable: Set<string>,
): { ready: ExtensionManifest[]; deferred: ExtensionManifest[] } {
  const deferred = new Set<string>();
  for (let changed = true; changed; ) {
    changed = false;
    const provided = new Set(
      manifests.filter((m) => !deferred.has(m.name)).flatMap((m) => m.provides),
    );
    for (const m of manifests) {
      if (deferred.has(m.name) || !deferrable.has(m.name)) continue;
      if (
        (m.requires ?? []).some((c) => !provided.has(c)) ||
        (m.permissions?.storage && !provided.has(OBJECT_STORE_EXTENSION_POINT))
      ) {
        deferred.add(m.name);
        changed = true;
      }
    }
  }
  return {
    ready: manifests.filter((m) => !deferred.has(m.name)),
    deferred: manifests.filter((m) => deferred.has(m.name)),
  };
}

/** Resolves a module specifier to a file URL, naming specifier and resolveFrom on failure. */
export function toFileUrl(spec: string, resolveFrom: string): string {
  try {
    if (spec.startsWith("file:")) return spec;
    if (isAbsolute(spec)) return pathToFileURL(spec).href;
    const file = createRequire(join(resolveFrom, "noop.js")).resolve(spec);
    return pathToFileURL(file).href;
  } catch (e) {
    throw new Error(`cannot resolve plugin "${spec}" from "${resolveFrom}": ${errMsg(e)}`, {
      cause: e,
    });
  }
}

/** Read reviewed static packages. Only the test harness supplies executable fixtures directly. */
export async function importEntries(
  specifiers: string[],
  resolveFrom: string,
  fixtureTrust: boolean,
  maxBytes?: number,
  cacheDir?: string,
): Promise<ImportedEntry[]> {
  const entries: ImportedEntry[] = [];
  for (const spec of specifiers) {
    if (fixtureTrust) {
      const url = toFileUrl(spec, resolveFrom);
      entries.push({
        manifest: await importExtensionModule(url, spec, resolveFrom),
        dir: dirname(fileURLToPath(url)),
        url,
      });
      continue;
    }
    const snapshot = await readConfiguredExtensionPackage(spec, resolveFrom, maxBytes);
    const { section, sha256, migrationSql, displayName, packageJson } = snapshot.review;
    // the files the isolated child may run, from the reviewed snapshot (never the cache)
    const files = await reviewedPackageFiles(
      section.name,
      snapshot.bytes(),
      { sha256, sha512: snapshot.sha512 },
      { maxBytes: snapshot.maxBytes },
    );
    const staged =
      cacheDir === undefined
        ? undefined
        : await stageConfiguredExtensionPackage(snapshot, cacheDir);
    const root = staged?.root ?? dirname(fileURLToPath(snapshot.archiveUrl));
    entries.push({
      manifest: manifestOfSection(section.manifest),
      dir: root,
      url: staged?.entryUrl ?? snapshot.archiveUrl,
      isolated: {
        section,
        root,
        digest: sha256,
        sha512: snapshot.sha512,
        files,
        migrationSql,
        ...(displayName && { displayName }),
        ...(typeof packageJson.name === "string" && { npmName: packageJson.name }),
      },
    });
  }
  return entries;
}

/**
 * The `name` (npm package name) of the nearest `package.json` above the module's directory; undefined
 * when there is none. Config-declared extensions register their name ownership with it
 * (`extension_name_owners`, I4).
 */
export async function packageNameOf(dir: string): Promise<string | undefined> {
  for (let d = resolvePath(dir); ; ) {
    try {
      const pj = JSON.parse(await readFile(join(d, "package.json"), "utf8")) as { name?: unknown };
      if (typeof pj.name === "string" && pj.name !== "") return pj.name;
    } catch {
      // Missing or unreadable package.json; continue walking up.
    }
    const up = dirname(d);
    if (up === d) return undefined;
    d = up;
  }
}

/** Computes the normalized permission set for each extension, indexed by plugin name. */
export async function permissionSets(
  ordered: ExtensionManifest[],
  dirs: Map<string, string>,
  isolated: ReadonlyMap<string, IsolatedSource> = new Map(),
): Promise<Map<string, PermissionSet>> {
  const sets = new Map<string, PermissionSet>();
  for (const m of ordered) {
    const source = isolated.get(m.name);
    sets.set(
      m.name,
      source
        ? permissionSetOfSection(
            source.section,
            source.migrationSql ??
              (await readMigrationSql(source.root, source.section, source.files)),
          )
        : await computePermissionSet(m, dirs.get(m.name) as string),
    );
  }
  return sets;
}

/**
 * The revision of a config-declared extension as admission and its grant see it. A configured
 * archive is identified by its lowercase hex sha512 and reviewed by its section: the same identity
 * and inputs the bootstrap review grants (`BootstrapReviewService.collect` reads the archive with
 * the same `readConfiguredExtensionPackage`). A repository test fixture (`KERNEL_FIXTURE_TRUST`,
 * never reachable from config or the CLI) has no archive: its identity is the sha512 of its name,
 * version and canonical permission set, so a fixture whose permissions change needs a new grant
 * like an archive would, and its section is derived from its module manifest.
 */
export function declaredRevisionFacts(
  manifest: ExtensionManifest,
  set: PermissionSet,
  isolated: Pick<IsolatedSource, "section" | "sha512"> | undefined,
): RevisionFacts {
  if (isolated?.sha512 !== undefined) {
    return {
      revision: { plugin: manifest.name, version: manifest.version, sha512: isolated.sha512 },
      set,
      section: isolated.section,
      required: true,
    };
  }
  // Never reuse the pin's test grant for an ordinary source load against the same test DB.
  const pin = sourceGrantPin(manifest);
  const sha512 = createHash("sha512")
    .update(
      canonicalJson({
        fixture: manifest.name,
        version: manifest.version,
        set,
        ...(pin && { fixtureGrant: { entryUrl: pin.entryUrl, expectedKeys: pin.expectedKeys } }),
      }),
    )
    .digest("hex");
  return {
    revision: { plugin: manifest.name, version: manifest.version, sha512 },
    set,
    section: {
      ...((manifest as { client?: unknown }).client !== undefined && { client: {} }),
      manifest: { config: { deployment: set.config.deployment } },
    } as unknown as RevisionFacts["section"],
    required: true,
  };
}

/**
 * The reviewed revision an isolated start runs, as its grant is bound to, or undefined when there
 * is none (the caller refuses a model provider without it):
 * - an install: its `extension_packages` row (`readInstalled`, by the started package's sha256
 *   and the plugin's name; null while its sha512 is not recorded), whatever the activation carries;
 * - a config-declared archive: its own sha512, only when the started revision (`revision`, the
 *   archive's sha256 digest) is that archive. The binding is the snapshot itself: the sha256 and
 *   the sha512 are hashed from the same bytes read once (`readConfiguredExtensionPackage`), and the
 *   files the child runs are checked against digests derived from those bytes (`stagePackage`).
 */
export async function reviewedIsolatedRevisionOf(
  spec: Pick<InstanceSpec, "source" | "sha256" | "isolated"> & {
    manifest: { name: string; version: string };
  },
  revision: string,
  readInstalled: (plugin: string, sha256: string) => Promise<RevisionIdentity | null | undefined>,
): Promise<RevisionIdentity | undefined> {
  const plugin = spec.manifest.name;
  if (spec.source === "install") {
    if (!spec.sha256 || spec.sha256 !== revision) return undefined;
    const row = await readInstalled(plugin, spec.sha256);
    return row && row.plugin === plugin ? row : undefined;
  }
  const isolated = spec.isolated;
  if (!isolated?.sha512 || isolated.digest !== revision) return undefined;
  return { plugin, version: spec.manifest.version, sha512: isolated.sha512 };
}

/**
 * What an isolated start passes `isolatedRevision` for a model provider (`{}` for any other
 * section): the reviewed revision (`reviewedIsolatedRevisionOf`) and, from the isolation
 * test seam only, the load driver's member reader.
 */
export async function isolatedModelStart(
  spec: Parameters<typeof reviewedIsolatedRevisionOf>[0] & { isolated: IsolatedSource },
  revision: string,
  readInstalled: Parameters<typeof reviewedIsolatedRevisionOf>[2],
  seams: KernelIsolationTestSeams | undefined,
): Promise<{
  section?: ExtensionPackageSection;
  reviewed?: RevisionIdentity | undefined;
  testModelLoadMember?: ReturnType<typeof testModelLoadMemberFor>;
}> {
  const provides = extensionPointRefs(spec.isolated.section.manifest.provides);
  if (!provides.includes(MODEL_PROVIDER_EXTENSION_POINT_V2)) return {};
  const reviewed = await reviewedIsolatedRevisionOf(spec, revision, readInstalled);
  const { section } = spec.isolated;
  // ExtensionBlobs stores the two identity fields in the package row only. Restore them
  // from that grant-bound revision. Never overwrite conflicting copies or repair config.
  return {
    ...(spec.source === "install" &&
      reviewed &&
      !("name" in section) &&
      !("version" in section) && {
        section: { ...section, name: reviewed.plugin, version: reviewed.version },
      }),
    reviewed,
    testModelLoadMember: testModelLoadMemberFor(seams, spec.manifest.name),
  };
}

/**
 * The single-provider extension points `manifest` provides that `others` already provide, with
 * those providers (a `conflict` pending's `PendingExtension.conflicts`).
 */
export function conflictsOf(
  manifest: ExtensionManifest,
  others: ExtensionManifest[],
): { extensionPoint: string; providers: string[] }[] {
  return manifest.provides
    .filter((ref) => EXTENSION_POINT_CARDINALITY[parseExtensionPoint(ref).name] === "single")
    .map((extensionPoint) => ({
      extensionPoint,
      providers: others
        .filter((m) => m.name !== manifest.name && m.provides.includes(extensionPoint))
        .map((m) => m.name),
    }))
    .filter((c) => c.providers.length > 0);
}

/**
 * The reviewed migration files of a configured archive, whose migrations run from its unpacked
 * cache: the SQL is checked against the digests of its reviewed snapshot. Throws when they are
 * unknown; a module declared by path (no archive) has none.
 */
function reviewedMigrationsOf(archive: IsolatedSource | undefined) {
  if (archive === undefined) return undefined;
  if (archive.files === undefined)
    throw new Error("the reviewed package files of its migrations are unknown");
  return { path: packagePath(archive.section.migrations ?? ""), files: archive.files };
}

/**
 * Runs one extension's migrations (`migrationsDir` is the absolute migrations directory, undefined
 * when there are none) and returns the applied files, or undefined without migrations. The
 * migrator holds a per-schema advisory lock on its session: when several replicas start at once,
 * one runs them and the others then find them all applied.
 */
export async function migratePlugin(
  db: KernelSchemaDb,
  connection: ExtensionDbConnection,
  manifest: ExtensionManifest,
  migrationsDir: string | undefined,
  connectTimeoutMs: number | undefined,
  signal?: AbortSignal,
  archive?: IsolatedSource,
): Promise<{ schema: string; applied: string[] } | undefined> {
  if (!migrationsDir) return undefined;
  // The initial admission predates login resolution. Recheck the exact archive before SQL
  // on both the migration command and activation, including credential changes.
  if (archive && hasHostServices(archive)) {
    await assertHostMigrationGrant(
      db,
      manifest.name,
      archiveKey(manifest, archive),
      migrationHostServices(archive.section),
    );
  }
  const schema = pluginSchemaName(manifest.name);
  try {
    const { applied } = await migrate(
      connection.url,
      { schema, dir: migrationsDir, reviewed: reviewedMigrationsOf(archive) },
      {
        connectTimeoutMs,
        signal,
        extensionLogin: connection.login,
      },
    );
    return { schema, applied };
  } catch (e) {
    throw new Error(`plugin ${manifest.name}: migration failed: ${errMsg(e)}`, { cause: e });
  }
}

/**
 * Every `secret()` in an extension's deployment schema must sit on an object field path (see
 * `unreachableSecrets`); otherwise the kernel cannot store and mask it on its own and would keep
 * and echo it in clear, so the load is refused, naming the extension and the path.
 */
export function assertSecretsReachable(manifest: ExtensionManifest): void {
  const schema = manifest.config?.deployment;
  if (!schema) return;
  const bad = unreachableSecrets(schema);
  if (bad.length > 0) {
    throw new Error(
      `plugin ${manifest.name}: config.deployment: ${bad.map((p) => `secret() at "${p}"`).join(", ")} is not on an object field path; secret() inside union / intersection / transform / pipe / lazy / array / record / tuple is not supported — mark the whole enclosing object field secret instead`,
    );
  }
}

/** Migrations directory of a module-resolved (config-declared) plugin, relative to its module dir. */
export const migrationsDirOf = (m: ExtensionManifest, dir: string): string | undefined =>
  m.migrations ? resolvePath(dir, m.migrations) : undefined;

/** Whether a record's reviewed manifest provides object-store@1 (a malformed one does not). */
export function providesObjectStore(d: DesiredExtension): boolean {
  try {
    return extensionPointRefs(d.section.manifest.provides).includes(OBJECT_STORE_EXTENSION_POINT);
  } catch {
    return false;
  }
}

/**
 * The required install providing object-store@1 (the bootstrap pin), if any. No other provider,
 * config-declared or installed, runs beside it (P5.2): each is refused with
 * `competingStoreRefusal`, never elected instead.
 */
export function requiredStoreOf(
  desired: readonly DesiredExtension[],
): DesiredExtension | undefined {
  return (
    desired.find((d) => d.personalStorage && d.required && d.name === STORAGE_PLUGIN) ??
    desired.find((d) => d.required && providesObjectStore(d))
  );
}

/**
 * Election precedes per-install admission. Leave broken optional records to applyInstalls
 * so an unrelated rejected revision cannot block withdrawals or storage recovery.
 */
export function storageCandidates(desired: DesiredExtension[]) {
  const pinned = desired.find((d) => d.personalStorage && d.required && d.name === STORAGE_PLUGIN);
  return desired.filter((item) => {
    if (pinned && item !== pinned && providesObjectStore(item)) return false;
    try {
      const points = extensionPointRefs(item.section.manifest.provides);
      if (points.every((point) => typeof point === "string")) return true;
    } catch {
      // A missing manifest or non-declaration cannot participate in the election.
    }
    if (item.required !== false)
      throw new Error(
        `Cannot determine storage requirements for ${item.name}. Check the required plugin manifest.`,
      );
    return false;
  });
}

/** Only the elected provider and its storage-independent prerequisites may run in this pass. */
export function storagePrerequisites(
  provider: DesiredExtension,
  inventory: DesiredExtension[],
  declared: ExtensionManifest[],
) {
  const selected = new Set<string>();
  const visiting = new Set<string>();
  const visit = (item: DesiredExtension) => {
    if (selected.has(item.name)) return;
    const manifest = manifestOfSection(item.section.manifest);
    if (visiting.has(item.name) || item.blobStore !== "pg" || manifest.permissions?.storage)
      throw new Error("Object storage bootstrap dependency cycle");
    visiting.add(item.name);
    for (const ref of manifest.requires ?? []) {
      if (declared.some((m) => m.provides.includes(ref))) continue;
      for (const next of inventory)
        if (extensionPointRefs(next.section.manifest.provides).includes(ref)) visit(next);
    }
    visiting.delete(item.name);
    selected.add(item.name);
  };
  visit(provider);
  return inventory.filter((d) => selected.has(d.name));
}

/**
 * Builds a manifest for dependency resolution and permission gating from a reviewed static
 * manifest (without setup or config schema; cannot be loaded). The real module imported after
 * gating must match (`matchesSection`), so both are equivalent for dependency resolution.
 */
export function manifestOfSection(m: StaticExtensionManifest): ExtensionManifest {
  const declaration = staticPermissionDeclarations(m);
  return {
    name: m.name,
    version: m.version,
    sdk: m.sdk,
    provides: declaration.provides,
    requires: declaration.requires,
    optional: declaration.optional,
    permissions: declaration.permissions,
    ...(m.ui !== undefined && { ui: m.ui }),
    setup() {
      throw new Error(`plugin ${m.name}: static manifest cannot be set up`);
    },
  } as unknown as ExtensionManifest;
}

export function isolatedManifestOf(section: PluginExtensionSection): ExtensionManifest {
  const manifest = manifestOfSection(section.manifest);
  const schema = section.configSchemas?.deployment;
  const checked = {
    ...manifest,
    ...(schema && {
      config: {
        deployment: manifest.permissions?.arkDiscovery
          ? arkDeploymentSchema(manifest, schema)
          : isolatedDeploymentSchema(schema),
      },
    }),
    ...(section.migrations && { migrations: packagePath(section.migrations) }),
  };
  assertSecretsReachable(checked);
  return checked;
}

export function assertReloadDependencies(host: HostRuntime, spec: InstanceSpec): void {
  const plugin = spec.manifest.name;
  const available = new Set(
    host.registry
      .all()
      .filter((i) => i.name !== plugin)
      .flatMap((i) => [...i.provided.keys()]),
  );
  const missing = (spec.manifest.requires ?? []).filter((cap) => !available.has(cap));
  if (missing.length > 0) {
    throw new ExtensionResolveError(
      `plugin ${plugin}: required extension point ${missing.join(", ")} has no provider`,
    );
  }
}
