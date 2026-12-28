import { createHash } from "node:crypto";
import { extensionPointRefs, SDK_VERSION } from "@capybara-hq/plugin-sdk";
import { marketplaceGitSource, repoOwner } from "../../catalog/catalog.service.js";
import { gitTreeOidOf } from "../../catalog/git-source.js";
import { catalogPackageError, type PluginImportSource } from "../../catalog/plugin-import.js";
import { PluginPackageError, readPluginPackage } from "../../catalog/plugin-package.js";
import { ApiError, type ErrorCode } from "../../errors.js";
import { PackageTgzError, unpackPackageTgz } from "../../packages/tgz.js";
import type {
  BootstrapGitRunEntry,
  MergedBootstrapEntry,
  MergedBootstrapManifest,
} from "../bootstrap-extra.js";
import { bootstrapGitMarketplace, readBootstrapGitPlugin } from "../bootstrap-packages.js";
import { isLive } from "../revision-grants.js";
import type { SingleProviderNote } from "../single-provider.js";
import type { BootstrapContext } from "./context.js";
import { readPlatformVersion } from "./state.js";
import {
  type BootstrapImports,
  type BootstrapLeftDisabled,
  type BootstrapUpdater,
  BootstrapUpgradeHeldError,
  type GitEntryImport,
  managedMarketplaceId,
  type ResolvedEntryPlugin,
  raisable,
} from "./types.js";

/**
 * The files of a git entry's verified pack (exactly the tree read at its commit). A tree the tgz
 * rules refuse is `catalog.invalid_manifest`.
 */
async function unpackGitArchive(
  ctx: BootstrapContext,
  e: BootstrapGitRunEntry,
  bytes: Uint8Array,
): Promise<Map<string, Uint8Array>> {
  try {
    const unpacked = await unpackPackageTgz(bytes, {
      maxBytes: ctx.config().packages.maxBytes,
    });
    return new Map<string, Uint8Array>(unpacked.map((f) => [f.path, f.data]));
  } catch (err) {
    if (!(err instanceof PackageTgzError)) throw err;
    throw new ApiError(
      "catalog.invalid_manifest",
      `The tree of bootstrap entry ${e.name} ${e.version}: ${err.issues.join("; ")}`,
    );
  }
}

/**
 * Name, version and extension of a git entry's tree ({@link readBootstrapGitPlugin}, which
 * `capybara-plugin bootstrap --write` pins with): its `plugin.json`, a Claude Code plugin's
 * manifest or the entry; its import's review is checked against the entry again
 * ({@link prepareGitEntry}).
 */
function readGitEntryPlugin(
  ctx: BootstrapContext,
  e: BootstrapGitRunEntry,
  git: GitEntryImport,
): ResolvedEntryPlugin {
  try {
    return readBootstrapGitPlugin(git.files, e, {
      publisher: git.publisher,
      allowInsecureLoopback: ctx.config().marketplaces.allowInsecureLoopback,
    });
  } catch (err) {
    throw err instanceof PluginPackageError ? catalogPackageError(err) : err;
  }
}

async function resolveGitEntrySource(
  ctx: BootstrapContext,
  e: BootstrapGitRunEntry,
  bytes: Uint8Array,
  at: { manifest: MergedBootstrapManifest; tree: string | undefined },
): Promise<{
  plugin: ResolvedEntryPlugin;
  source: PluginImportSource;
  git: GitEntryImport;
}> {
  const m = bootstrapGitMarketplace(at.manifest, e, ctx.config());
  const git: GitEntryImport = {
    files: await unpackGitArchive(ctx, e, bytes),
    publisher: repoOwner(m.url),
  };
  const plugin = readGitEntryPlugin(ctx, e, git);
  // The source an admin import of the managed marketplace's `path` entry records (same
  // arguments), so its later versions add to this item
  const where = marketplaceGitSource(
    {
      url: m.url,
      commit: e.commit,
      path: e.path,
      ...(m.ref !== undefined && { ref: m.ref }),
    },
    // From the offline directory git was not read: the verified pack holds exactly the tree's
    // files, so their oid is the tree's (a later commit elsewhere is then no content change)
    { commit: e.commit, tree: at.tree ?? gitTreeOidOf(git.files) },
    false,
  );
  const marketplaceId = managedMarketplaceId(m.name);
  // The managed row is created by the kernel start before its bootstrap step; `capybara
  // bootstrap` may run before any start, when the item cannot name it yet (a foreign key).
  // The git location alone makes it the same source; an import from the marketplace names it
  const managed = await ctx.db
    .selectFrom("marketplaces")
    .select("id")
    .where("id", "=", marketplaceId)
    .executeTakeFirst();
  const source: PluginImportSource = {
    kind: "bootstrap",
    ref: `${marketplaceId}:${where.ref}`,
    integrity: e.integrity,
    ...(managed !== undefined && { marketplaceId }),
    detail: where.detail,
  };
  return { plugin, source, git };
}

async function resolvePackageEntrySource(
  ctx: BootstrapContext,
  e: MergedBootstrapEntry,
  bytes: Uint8Array,
): Promise<{ plugin: ResolvedEntryPlugin; source: PluginImportSource }> {
  const pkg = await readPluginPackage(bytes, {
    maxBytes: ctx.config().packages.maxBytes,
    hostSdkVersion: SDK_VERSION,
  }).catch((err: unknown) => {
    throw err instanceof PluginPackageError ? catalogPackageError(err) : err;
  });
  const plugin: ResolvedEntryPlugin = {
    name: pkg.manifest.name,
    version: pkg.manifest.version,
    extension: pkg.manifest.extension !== undefined,
    ...(pkg.manifest.extension && {
      provides: extensionPointRefs(pkg.manifest.extension.manifest.provides),
    }),
  };
  const source: PluginImportSource = {
    kind: "bootstrap",
    ref: `bootstrap:${e.name}@${e.version}`,
    integrity: e.integrity,
  };
  return { plugin, source };
}

/** Reads a bootstrap entry's package or git tree and builds its catalog import source. */
export async function resolveEntrySource(
  ctx: BootstrapContext,
  e: MergedBootstrapEntry,
  bytes: Uint8Array,
  at: { manifest: MergedBootstrapManifest; tree: string | undefined },
): Promise<{
  plugin: ResolvedEntryPlugin;
  source: PluginImportSource;
  git: GitEntryImport | undefined;
}> {
  if (e.source === "git") {
    return resolveGitEntrySource(ctx, e, bytes, at);
  }
  const resolved = await resolvePackageEntrySource(ctx, e, bytes);
  return { ...resolved, git: undefined };
}

/** Stages a git entry from its files as an admin git import would (translation included). */
async function prepareGitEntry(
  e: MergedBootstrapEntry,
  git: GitEntryImport,
  source: PluginImportSource,
  imports: BootstrapImports,
): Promise<Awaited<ReturnType<BootstrapImports["prepare"]>>> {
  const staged = await imports.prepareGit(null, git.files, source, {
    fallback: {
      name: e.name,
      version: e.version,
      publisher: git.publisher,
      entryVersion: e.version,
    },
  });
  const { name, version, pluginVersion } = staged.review;
  if (name !== e.name || (pluginVersion ?? version) !== e.version) {
    throw new ApiError(
      "catalog.invalid_manifest",
      `The tree of bootstrap entry ${e.name} ${e.version} is plugin ${name} ${pluginVersion ?? version}`,
    );
  }
  return staged;
}

/**
 * A declarative plugin: catalog only. Returns false when that version is already imported.
 * `updateFollows`: a platform update to this version follows (it owes the scope sync).
 */
export async function importDeclarativeOnly(
  e: MergedBootstrapEntry,
  bytes: Uint8Array,
  source: PluginImportSource,
  imports: BootstrapImports,
  git: GitEntryImport | undefined,
  updateFollows = false,
): Promise<boolean> {
  try {
    const { stagingId, review } =
      git !== undefined
        ? await prepareGitEntry(e, git, source, imports)
        : await imports.prepare(null, bytes, source);
    await imports.confirmBootstrap(stagingId, {
      reviewHash: review.reviewHash,
      scope: e.scope ?? "optional",
      ...(updateFollows && { updateFollows: true }),
    });
    return true;
  } catch (err) {
    if (err instanceof ApiError && err.code === "catalog.version_exists") return false;
    throw err;
  }
}

/**
 * A bootstrap extension left disabled because another enabled extension holds a single-provider
 * extension point it provides. An optional preinstall (a sandbox while the super admin runs
 * another one) stays disabled with a warning, and the entry's result says so. A required entry
 * fails (thrown, so the run is not recorded done, `capybara bootstrap` exits 1 and
 * `capybara start` refuses to serve): the deployment cannot run without it, and only the super
 * admin can free the point, by disabling the other provider and running the bootstrap again.
 */
export function handleLeftDisabled(
  ctx: BootstrapContext,
  e: MergedBootstrapEntry,
  note: SingleProviderNote,
): SingleProviderNote {
  const block = note.singleProvider;
  if (e.required) {
    const other = block.enabled.name;
    throw new ApiError(
      note.code as ErrorCode,
      `Required plugin ${e.name} provides ${block.extensionPoint}, which ${other} already provides; disable ${other} and run the bootstrap again`,
      [block],
    );
  }
  ctx.log.warn(`bootstrap: the plugin is installed disabled; ${note.message}`, {
    plugin: e.name,
    required: e.required,
  });
  return note;
}

/**
 * Enables a bootstrap extension unless another enabled extension provides one of its
 * single-provider extension points (see {@link handleLeftDisabled}) or trust admission refuses the
 * installed revision (reported via `leftDisabled` without aborting startup; the start gate
 * decides how to handle required plugins).
 */
export async function enableExtensionOrWarn(
  ctx: BootstrapContext,
  e: MergedBootstrapEntry,
  manifest: MergedBootstrapManifest,
): Promise<BootstrapLeftDisabled | undefined> {
  try {
    const r = await ctx.ops.enableUnlessOccupied(e.name, null, undefined, undefined, {
      bootstrapManifest: manifest,
    });
    return r.enabled ? undefined : handleLeftDisabled(ctx, e, r.note);
  } catch (err) {
    if (err instanceof ApiError && err.code === "extension.admission_refused") {
      ctx.log.warn(`bootstrap: the plugin is installed disabled; ${err.message}`, {
        plugin: e.name,
        required: e.required,
      });
      return { code: "extension.admission_refused", message: err.message };
    }
    throw err;
  }
}

/** The extension of a catalog version already imported: ingest, install, and optionally enable. */
async function deployExtensionFromStore(
  ctx: BootstrapContext,
  e: MergedBootstrapEntry,
  bytes: Uint8Array,
  ref: string,
  enable: boolean,
  manifest: MergedBootstrapManifest,
): Promise<BootstrapLeftDisabled | undefined> {
  const review = await ctx.installs.ingest(
    null,
    bytes,
    { source: "bootstrap", ref },
    { store: "pg" },
  );
  const item = await ctx.db
    .selectFrom("catalog_items")
    .select("id")
    .where("name", "=", e.name)
    .where("owner_org_id", "is", null)
    .where("deleted_at", "is", null)
    .executeTakeFirst();
  const installed = await ctx.ops.install(e.name, review.sha256, null, undefined, {
    bootstrap: true,
    bootstrapManifest: manifest,
    ...(item && { catalogItemId: item.id }),
  });
  // An upgrade newly providing a held single-provider point is left disabled by the install
  if (installed.leftDisabled !== undefined) {
    return handleLeftDisabled(ctx, e, installed.leftDisabled);
  }
  return enable ? enableExtensionOrWarn(ctx, e, manifest) : undefined;
}

/**
 * Imports, approves, installs and enables (one review; its confirm deploys the extension). When
 * the catalog already has this version (an earlier run stopped after importing, or the same
 * package came from a marketplace), the extension is deployed from the package store instead.
 */
export async function deployExtensionEntry(
  ctx: BootstrapContext,
  e: MergedBootstrapEntry,
  bytes: Uint8Array,
  source: PluginImportSource,
  enable: boolean,
  imports: BootstrapImports,
  git: GitEntryImport | undefined,
  manifest: MergedBootstrapManifest,
): Promise<BootstrapLeftDisabled | undefined> {
  let staged: Awaited<ReturnType<BootstrapImports["prepare"]>>;
  try {
    // A git plugin with an extension is packed again from these files: the verified bytes
    staged =
      git !== undefined
        ? await prepareGitEntry(e, git, source, imports)
        : await imports.prepare(null, bytes, source);
  } catch (err) {
    if (err instanceof ApiError && err.code === "catalog.version_exists") {
      return await deployExtensionFromStore(ctx, e, bytes, source.ref, enable, manifest);
    }
    throw err;
  }
  const r = await imports.confirmBootstrap(staged.stagingId, {
    reviewHash: staged.review.reviewHash,
    enable,
    scope: e.scope ?? "optional",
    bootstrapManifest: manifest,
  });
  if (r.deploy?.result === "failed") {
    throw new ApiError(
      (r.deploy.code ?? "internal") as ErrorCode,
      r.deploy.message ?? `installing extension ${e.name} failed`,
    );
  }
  if (r.deploy?.singleProvider !== undefined) {
    return handleLeftDisabled(ctx, e, {
      code: r.deploy.code as string,
      message: r.deploy.message as string,
      singleProvider: r.deploy.singleProvider,
    });
  }
  return undefined;
}

/**
 * An enabled install moves to its new pin only when that revision has a live grant, or when the
 * revision it runs has none either (nothing that serves is lost): otherwise its package is
 * stored for the review and {@link BootstrapUpgradeHeldError} is thrown. The batch's grants (a
 * matching preseed, autoApprove outside production) are applied after a held first pass, and
 * the second pass of the same start or `capybara bootstrap` then moves it; otherwise
 * `capybara bootstrap approve` does, followed by the next bootstrap or start.
 */
export async function assertUpgradeGranted(
  ctx: BootstrapContext,
  e: MergedBootstrapEntry,
  bytes: Uint8Array,
  serving: { version: string; sha256: string },
  ref: string,
): Promise<void> {
  const sha512 = createHash("sha512").update(bytes).digest("hex");
  const from = serving.version;
  // the serving revision is the installed package's: matched by its sha512, not by version
  const servingSha512 = (
    await ctx.db
      .selectFrom("extension_packages")
      .select("sha512")
      .where("sha256", "=", serving.sha256)
      .executeTakeFirst()
  )?.sha512;
  const grants = await ctx.db
    .selectFrom("extension_revision_grants")
    .select(["version", "sha512", "state"])
    .where("plugin", "=", e.name)
    .where("version", "in", [from, e.version])
    .execute();
  const live = (g: (typeof grants)[number]) => isLive(g.state);
  if (grants.some((g) => live(g) && g.version === e.version && g.sha512 === sha512)) return;
  if (!grants.some((g) => live(g) && g.version === from && g.sha512 === servingSha512)) return;
  // the verified package goes to the store (not installed), so the batch's review reads it
  // offline and a preseed, autoApprove or the operator can grant it before the next pass
  await ctx.installs.ingest(null, bytes, { source: "bootstrap", ref }, { store: "pg" });
  throw new BootstrapUpgradeHeldError(e.name, from, e.version);
}

/**
 * The platform update to the pin, acting as the kernel (actor `null`). The update recomputes its
 * preview under the item's lock; a scope sync the extension step owed may run between the two
 * and change the orgs the preview covers (409 `plugin.upgrade_stale`): previewed again, a few
 * times.
 */
export async function applyPlatformUpdate(
  updater: BootstrapUpdater,
  itemId: string,
  version: string,
  manifest: MergedBootstrapManifest,
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    const preview = await updater.preview(itemId, version);
    try {
      await updater.updateBootstrap(itemId, { version, diffHash: preview.diffHash }, manifest);
      return;
    } catch (err) {
      if (attempt >= 3 || !(err instanceof ApiError) || err.code !== "plugin.upgrade_stale") {
        throw err;
      }
    }
  }
}

export function logDisabledPlugin(
  ctx: BootstrapContext,
  e: MergedBootstrapEntry,
  current: string,
): void {
  ctx.log.info(
    "bootstrap: the plugin is disabled on the deployment; the pinned version is imported, not applied",
    { plugin: e.name, version: e.version, current },
  );
}

/**
 * After the extension step: when the install record runs the pin from `bootstrap` and the
 * plugin's platform version came from `bootstrap` at a lower version (raised just now, or by a
 * run before core#727 that moved only the extension), the platform update moves the platform to
 * the pin, acting as the kernel. A version the super admin moved to stays; a disabled item gets
 * none (the update refuses it; the super admin applies the version once they enable it).
 * Returns whether the platform moved.
 */
export async function raisePlatformVersion(
  ctx: BootstrapContext,
  e: MergedBootstrapEntry,
  updater: BootstrapUpdater,
  manifest: MergedBootstrapManifest,
): Promise<boolean> {
  const row = await ctx.db
    .selectFrom("extension_installs")
    .select(["version", "source"])
    .where("name", "=", e.name)
    .executeTakeFirst();
  if (row?.source !== "bootstrap" || row.version !== e.version) return false;
  const live = await readPlatformVersion(ctx, e.name);
  if (live === undefined || !raisable(live, e.version)) return false;
  if (live.disabled) {
    logDisabledPlugin(ctx, e, live.version);
    return false;
  }
  await applyPlatformUpdate(updater, live.itemId, e.version, manifest);
  return true;
}
