import { createHash } from "node:crypto";
import { resolve as resolvePath } from "node:path";
import { PLUGIN_MANIFEST_FILE, SDK_VERSION } from "@capybara-hq/plugin-sdk";
import type { KernelConfig } from "../../config/schema.js";
import type { ApiError } from "../../errors.js";
import type { KernelDb } from "../../infra/database/kernel-db.js";
import { asPlatform } from "../../infra/database/org-scope.js";
import type { KernelLogger } from "../../log.js";
import { unpackPackageTgz } from "../../packages/tgz.js";
import type { ExtensionBlobs } from "../blobs.js";
import type { MergedBootstrapEntry, MergedBootstrapManifest } from "../bootstrap-extra.js";
import { resolveBootstrapPackages, scanOfflineDir } from "../bootstrap-packages.js";
import { readConfiguredExtensionPackage } from "../isolated/configured-package.js";
import { ExtensionPackageError, readExtensionPackage } from "../package.js";
import { STORAGE_PLUGIN, verifyStorageArchive } from "../personal-storage.js";
import type { CollectBootstrapOptions } from "./context.js";
import { type BootstrapArtifact, type BootstrapRevisionInput, integrityHex } from "./types.js";

/** The batch inputs of the manifest's pins, from what was read of each (by name). */
function pinInputs(
  pins: readonly MergedBootstrapEntry[],
  extra: ReadonlySet<string>,
  read: ReadonlyMap<string, BootstrapArtifact>,
  missingProblem: string,
): BootstrapRevisionInput[] {
  return pins.map((e) => ({
    name: e.name,
    version: e.version,
    origin: extra.has(e.name) ? "extra" : "manifest",
    required: e.required,
    builtin: e.required || e.builtin === true,
    scope: e.required || e.builtin === true ? "all" : (e.scope ?? "optional"),
    sha512: integrityHex(e.integrity),
    artifact: read.get(e.name) ?? { kind: "unavailable", problem: missingProblem },
  }));
}

/**
 * The batch inputs of a manifest's pins from their archives (by entry name), without a database:
 * what a fresh deployment's review reads (plan task 1.3f, the release-time preseed). An archive
 * whose sha512 is not its pin's is refused like a missing one.
 */
export async function bootstrapPinInputs(
  manifest: MergedBootstrapManifest,
  archives: ReadonlyMap<string, Uint8Array>,
  maxBytes: number,
): Promise<BootstrapRevisionInput[]> {
  const read = new Map<string, BootstrapArtifact>();
  for (const e of manifest.plugins) {
    const bytes = archives.get(e.name);
    if (!bytes) continue;
    read.set(
      e.name,
      createHash("sha512").update(bytes).digest("hex") === integrityHex(e.integrity)
        ? await classifyBootstrapArchive(e, bytes, maxBytes)
        : { kind: "unavailable", problem: "the archive does not match its pinned sha512" },
    );
  }
  return pinInputs(
    manifest.plugins,
    new Set(manifest.extra?.plugins),
    read,
    "the archive was not given",
  );
}

/** The pin's archive read as an extension, a declarative plugin, or unavailable. */
export async function classifyBootstrapArchive(
  e: Pick<MergedBootstrapEntry, "source"> & Partial<MergedBootstrapEntry>,
  bytes: Uint8Array,
  maxBytes: number,
): Promise<BootstrapArtifact> {
  try {
    const pkg = await readExtensionPackage(bytes, { maxBytes, hostSdkVersion: SDK_VERSION });
    if (
      e.name === STORAGE_PLUGIN &&
      e.required &&
      e.source === "npm" &&
      e.version &&
      e.integrity &&
      e.npm === pkg.packageJson.name
    ) {
      const identity = await verifyStorageArchive(
        {
          name: e.name,
          version: e.version,
          source: "bootstrap",
          required: true,
          sha256: pkg.sha256,
          sha512: integrityHex(e.integrity),
          section: pkg.section,
        },
        bytes,
        maxBytes,
      ).catch(() => undefined);
      if (identity) return { kind: "extension", pkg, personalStorage: identity };
    }
    return { kind: "extension", pkg };
  } catch (err) {
    if (err instanceof ExtensionPackageError && err.code === "extension.no_extension") {
      return { kind: "declarative" };
    }
    // A git tree without plugin.json (a Claude Code plugin) is translated on import and carries
    // no extension: extension code needs a plugin.json. Any other problem (a malformed manifest,
    // an incompatible SDK) leaves the revision unreviewable, never declarative.
    if (e.source === "git" && err instanceof ExtensionPackageError) {
      const files = await unpackPackageTgz(bytes, { maxBytes }).catch(() => undefined);
      if (files && !files.some((f) => f.path === PLUGIN_MANIFEST_FILE)) {
        return { kind: "declarative" };
      }
    }
    return { kind: "unavailable", problem: err instanceof Error ? err.message : String(err) };
  }
}

async function collectDeclaredExtensions(
  specs: readonly string[],
  resolveFrom: string | undefined,
  maxBytes: number,
): Promise<BootstrapRevisionInput[]> {
  const declared: BootstrapRevisionInput[] = [];
  const from = resolvePath(resolveFrom ?? process.cwd());
  for (const spec of specs) {
    try {
      const snapshot = await readConfiguredExtensionPackage(spec, from, maxBytes);
      declared.push({
        name: snapshot.review.section.name,
        version: snapshot.review.section.version,
        origin: "config",
        required: true,
        builtin: true,
        scope: "all",
        sha512: snapshot.sha512,
        artifact: { kind: "extension", pkg: snapshot.review },
      });
    } catch (err) {
      // Without the archive there is no revision to name: it stays in the batch as
      // unavailable (named by its config entry), so the review is incomplete and the gate
      // names it
      declared.push({
        name: spec,
        version: "?",
        origin: "config",
        required: true,
        builtin: true,
        scope: "all",
        sha512: "",
        artifact: {
          kind: "unavailable",
          problem: `the config-declared archive cannot be read: ${err instanceof Error ? err.message : String(err)}`,
        },
      });
    }
  }
  return declared;
}

/**
 * A pin already in PostgreSQL: an extension package stored with this sha512 (its bytes from the
 * package store), or a declarative catalog version imported with this integrity.
 */
async function readStoredArtifact(
  kdb: KernelDb,
  blobs: Pick<ExtensionBlobs, "get">,
  e: MergedBootstrapEntry,
  maxBytes: number,
): Promise<BootstrapArtifact | undefined> {
  const db = kdb.db;
  const pkg = await db
    .selectFrom("extension_packages")
    .select("sha256")
    .where("sha512", "=", integrityHex(e.integrity))
    .executeTakeFirst();
  if (pkg) {
    try {
      const bytes = await blobs.get(pkg.sha256);
      // the column is not trusted: the bytes must hash to the pin
      if (createHash("sha512").update(bytes).digest("hex") !== integrityHex(e.integrity)) {
        return undefined;
      }
      return await classifyBootstrapArchive(e, bytes, maxBytes);
    } catch {
      return undefined;
    }
  }
  // org-filter: deployment-wide: bootstrap pins are platform catalog versions.
  const version = await asPlatform("read the catalog version of a bootstrap pin", () =>
    db
      .selectFrom("catalog_item_versions as v")
      .innerJoin("catalog_items as i", "i.id", "v.item_id")
      .select("v.extension_sha256")
      .where("i.name", "=", e.name)
      .where("i.owner_org_id", "is", null)
      .where("v.version", "=", e.version)
      .where("v.integrity", "=", e.integrity)
      .executeTakeFirst(),
  );
  return version && version.extension_sha256 === null ? { kind: "declarative" } : undefined;
}

async function fetchMissingBootstrapPins(
  missing: readonly MergedBootstrapEntry[],
  manifest: MergedBootstrapManifest,
  cfg: KernelConfig,
  log: KernelLogger,
  signal: AbortSignal | undefined,
  maxBytes: number,
  read: Map<string, BootstrapArtifact>,
): Promise<void> {
  const failed = new Map<string, ApiError>();
  const got = await resolveBootstrapPackages(
    { ...manifest, plugins: [...missing] },
    {
      config: cfg,
      log,
      ...(signal !== undefined && { signal }),
      soft: () => true,
      failed,
    },
  );
  for (const e of missing) {
    const bytes = got.get(e.name);
    if (bytes) {
      read.set(e.name, await classifyBootstrapArchive(e, bytes, maxBytes));
    } else {
      read.set(e.name, {
        kind: "unavailable",
        problem: failed.get(e.name)?.message ?? "the package could not be obtained",
      });
    }
  }
}

/**
 * Reads the batch's archives: the bootstrap pins (the package store, then the offline `dir`,
 * then npm or git when `network`) and the config-declared archives (`declared`; resolved against
 * `resolveFrom`). Nothing is written; an archive that cannot be read is `unavailable`.
 */
export async function collectBootstrapInputs(
  deps: {
    kdb: KernelDb;
    blobs: Pick<ExtensionBlobs, "get">;
    config: KernelConfig;
    log: KernelLogger;
  },
  o: CollectBootstrapOptions,
): Promise<BootstrapRevisionInput[]> {
  const cfg = deps.config;
  const maxBytes = cfg.packages.maxBytes;
  const declared = o.declared
    ? await collectDeclaredExtensions(cfg.extensions, o.resolveFrom, maxBytes)
    : [];
  const declaredNames = new Set(declared.map((d) => d.name));
  // A pin named like a config-declared extension is not installed: config wins
  const pins = (o.manifest?.plugins ?? []).filter((e) => !declaredNames.has(e.name));
  const extra = new Set(o.manifest?.extra?.plugins);
  const read = new Map<string, BootstrapArtifact>();
  const missing: MergedBootstrapEntry[] = [];
  const offline = o.dir !== undefined ? await scanOfflineDir(o.dir, maxBytes, deps.log) : new Map();
  for (const e of pins) {
    const stored = await readStoredArtifact(deps.kdb, deps.blobs, e, maxBytes);
    if (stored) {
      read.set(e.name, stored);
      continue;
    }
    const bytes = offline.get(e.integrity) as Uint8Array | undefined;
    if (bytes) read.set(e.name, await classifyBootstrapArchive(e, bytes, maxBytes));
    else missing.push(e);
  }
  if (missing.length > 0 && o.network && o.manifest) {
    await fetchMissingBootstrapPins(missing, o.manifest, cfg, deps.log, o.signal, maxBytes, read);
  }
  const out = pinInputs(
    pins,
    extra,
    read,
    `not in the package store or the bootstrap directory${o.network ? "" : " (run capybara bootstrap review)"}`,
  );
  return [...out, ...declared];
}
