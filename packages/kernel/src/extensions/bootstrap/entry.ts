import { createHash } from "node:crypto";
import type { PluginImportSource } from "../../catalog/plugin-import.js";
import { ApiError } from "../../errors.js";
import type { MergedBootstrapEntry, MergedBootstrapManifest } from "../bootstrap-extra.js";
import { incompatibleExtensionPoint } from "../incompatible-extension-point.js";
import type { BootstrapContext } from "./context.js";
import {
  applyPlatformUpdate,
  assertUpgradeGranted,
  deployExtensionEntry,
  enableExtensionOrWarn,
  importDeclarativeOnly,
  logDisabledPlugin,
  raisePlatformVersion,
  resolveEntrySource,
} from "./deploy.js";
import { readPlatformVersion } from "./state.js";
import {
  type BootstrapEntryResult,
  type BootstrapImports,
  type BootstrapLeftDisabled,
  type BootstrapUpdater,
  type GitEntryImport,
  isLower,
  type ResolvedEntryPlugin,
  raisable,
} from "./types.js";

interface InstallRow {
  version: string;
  source: string;
  required: boolean;
  desired_state: string;
  sha256: string;
}

async function processDeclarativeEntry(
  ctx: BootstrapContext,
  e: MergedBootstrapEntry,
  bytes: Uint8Array,
  source: PluginImportSource,
  git: GitEntryImport | undefined,
  isNew: boolean,
  builtin: boolean,
  deps: { imports: BootstrapImports; updater: BootstrapUpdater },
  manifest: MergedBootstrapManifest,
): Promise<BootstrapEntryResult> {
  await ctx.markBuiltin(e.name, builtin);
  const live = await readPlatformVersion(ctx, e.name);
  if (live !== undefined) {
    // As the extension path does: a version the bootstrap put there is raised to the pin; one
    // the super admin moved to (another source, or a higher version) stays
    if (!raisable(live, e.version)) {
      return { name: e.name, action: "kept", version: live.version };
    }
    if (live.disabled) {
      // The update refuses a disabled item: the version waits in the catalog, and the super
      // admin applies it once they enable the plugin
      await importDeclarativeOnly(e, bytes, source, deps.imports, git);
      logDisabledPlugin(ctx, e, live.version);
      return { name: e.name, action: "kept", version: live.version };
    }
    await importDeclarativeOnly(e, bytes, source, deps.imports, git, true);
    await applyPlatformUpdate(deps.updater, live.itemId, e.version, manifest);
    return { name: e.name, action: "upgraded", version: e.version };
  }
  // A builtin entry a super admin removed is put back; an optional one stays out (Ruling 5)
  if (!isNew && !builtin) return { name: e.name, action: "kept", version: e.version };
  const imported = await importDeclarativeOnly(e, bytes, source, deps.imports, git);
  await ctx.markBuiltin(e.name, builtin);
  return { name: e.name, action: imported ? "imported" : "kept", version: e.version };
}

async function applyExtensionInstallState(
  ctx: BootstrapContext,
  e: MergedBootstrapEntry,
  row: InstallRow | undefined,
  bytes: Uint8Array,
  source: PluginImportSource,
  git: GitEntryImport | undefined,
  imports: BootstrapImports,
  manifest: MergedBootstrapManifest,
): Promise<{ result: BootstrapEntryResult; leftDisabled: BootstrapLeftDisabled | undefined }> {
  if (!row) {
    const leftDisabled = await deployExtensionEntry(
      ctx,
      e,
      bytes,
      source,
      true,
      imports,
      git,
      manifest,
    );
    return { result: { name: e.name, action: "installed", version: e.version }, leftDisabled };
  }
  if (row.source === "bootstrap" && isLower(row.version, e.version)) {
    if (row.desired_state === "enabled") {
      await assertUpgradeGranted(ctx, e, bytes, row, source.ref);
    }
    // The desired state the admin chose is kept; a required plugin is enabled below anyway
    const leftDisabled = await deployExtensionEntry(
      ctx,
      e,
      bytes,
      source,
      row.desired_state === "enabled",
      imports,
      git,
      manifest,
    );
    return { result: { name: e.name, action: "upgraded", version: e.version }, leftDisabled };
  }
  if (
    row.source === "bootstrap" &&
    row.version === e.version &&
    row.sha256 !== createHash("sha256").update(bytes).digest("hex")
  ) {
    // The pin changed bytes without a version bump (an image built from main between
    // releases): the installed package stays, so say so instead of keeping it silently
    ctx.log.warn(
      "bootstrap: the image's package differs from the installed one at the same version; the installed package is kept (bump the version to roll it out)",
      { plugin: e.name, version: e.version },
    );
  }
  return {
    result: { name: e.name, action: "kept", version: row.version },
    leftDisabled: undefined,
  };
}

async function processExtensionEntry(
  ctx: BootstrapContext,
  e: MergedBootstrapEntry,
  plugin: ResolvedEntryPlugin,
  bytes: Uint8Array,
  source: PluginImportSource,
  git: GitEntryImport | undefined,
  isNew: boolean,
  builtin: boolean,
  deps: { imports: BootstrapImports; updater: BootstrapUpdater },
  manifest: MergedBootstrapManifest,
): Promise<BootstrapEntryResult> {
  if (ctx.registry.declared().has(e.name)) {
    ctx.log.warn(
      "bootstrap: the plugin is declared in the extensions config list; the config plugin is used",
      { plugin: e.name },
    );
    return { name: e.name, action: "kept", version: e.version };
  }
  const row = await ctx.db
    .selectFrom("extension_installs")
    .select(["version", "source", "required", "desired_state", "sha256"])
    .where("name", "=", e.name)
    .executeTakeFirst();
  if (!row && !isNew && !builtin) {
    ctx.log.info("bootstrap: an optional plugin that is not installed stays uninstalled", {
      plugin: e.name,
    });
    return { name: e.name, action: "kept", version: e.version };
  }
  // A refused pin never enters the install pipeline. Leave any admin-selected revision intact.
  const refusal = incompatibleExtensionPoint(plugin.provides ?? []);
  if (refusal && (!row || raisable(row, e.version) || row.version === e.version)) {
    // Validate the complete archive, including a Git entry's module graph. The offline
    // approval batch still needs these exact bytes even though no install is created.
    await ctx.installs.ingest(
      null,
      bytes,
      { source: "bootstrap", ref: source.ref },
      { store: "pg" },
    );
    return { name: e.name, version: e.version, action: "refused", leftDisabled: refusal };
  }
  let { result, leftDisabled } = await applyExtensionInstallState(
    ctx,
    e,
    row,
    bytes,
    source,
    git,
    deps.imports,
    manifest,
  );
  if (row?.required !== e.required) {
    await ctx.db
      .updateTable("extension_installs")
      .set({ required: e.required })
      .where("name", "=", e.name)
      .execute();
  }
  // A required install must run on the deployment (an org cannot use it otherwise)
  if (e.required && row?.desired_state === "disabled") {
    leftDisabled = await enableExtensionOrWarn(ctx, e, manifest);
  }
  await ctx.markBuiltin(e.name, builtin);
  // The catalog version of the pin is imported now; the platform (its skills, templates, themes
  // and org installs) follows the extension the same way a declarative entry does (core#727)
  if (await raisePlatformVersion(ctx, e, deps.updater, manifest)) {
    result = { name: e.name, action: "upgraded", version: e.version };
  }
  return leftDisabled === undefined ? result : { ...result, leftDisabled };
}

/** Processes one bootstrap manifest entry (declarative or extension). */
export async function processBootstrapEntry(
  ctx: BootstrapContext,
  e: MergedBootstrapEntry,
  bytes: Uint8Array,
  handled: ReadonlySet<string> | undefined,
  deps: { imports: BootstrapImports; updater: BootstrapUpdater },
  /** For a git entry: the manifest (its marketplaces) and the tree oid when read from git now. */
  at: { manifest: MergedBootstrapManifest; tree: string | undefined },
): Promise<BootstrapEntryResult> {
  const { plugin, source, git } = await resolveEntrySource(ctx, e, bytes, at);
  if (plugin.name !== e.name || plugin.version !== e.version) {
    throw new ApiError(
      "catalog.invalid_manifest",
      `The package for bootstrap entry ${e.name} ${e.version} contains plugin ${plugin.name} ${plugin.version}`,
    );
  }
  // Not new to the manifest: an optional entry left out on purpose stays out (Ruling 5)
  const isNew = handled === undefined || !handled.has(e.name);
  // Required and builtin entries are builtin in the catalog and put back when missing
  const builtin = e.required || e.builtin === true;
  if (!plugin.extension) {
    return processDeclarativeEntry(ctx, e, bytes, source, git, isNew, builtin, deps, at.manifest);
  }
  return processExtensionEntry(
    ctx,
    e,
    plugin,
    bytes,
    source,
    git,
    isNew,
    builtin,
    deps,
    at.manifest,
  );
}
