import type { PluginManifest } from "@capybara-hq/plugin-sdk";
import { ApiError } from "../../errors.js";
import { assertNotPlatformDefault } from "../../themes/theme-usage.js";
import { versionUsable } from "../catalog-items.js";
import { assertDeclarativeUpload } from "../plugin-package.js";
import { compareVersions } from "../versions.js";
import {
  annotatePinsAndKept,
  assertNoAddedSkillConflicts,
  assertNoAddedThemeConflicts,
  diffAgentTemplates,
  diffConnectorTemplates,
  diffSkills,
  diffThemes,
} from "./diff-components.js";
import { planOrgConnectors } from "./diff-connectors.js";
import {
  computeDiffHash,
  itemNotFound,
  KIND_ORDER,
  notApplied,
  stale,
  targetInvalid,
  UUID_RE,
} from "./helpers.js";
import type { PlatformUpgradeHost } from "./host.js";
import type {
  ExtensionStep,
  OwnerMode,
  Pre,
  UpdateChange,
  UpdateDiff,
  UpdateTarget,
  VersionRow,
} from "./types.js";

async function loadAndValidateTarget(
  host: PlatformUpgradeHost,
  itemId: string,
  version: string,
  o: { pre?: Pre; target?: UpdateTarget; owner?: OwnerMode },
) {
  const db = host.db;
  if (!UUID_RE.test(itemId)) throw itemNotFound();
  const item = await db
    .selectFrom("catalog_items")
    .select([
      "id",
      "name",
      "scope",
      "disabled",
      "builtin",
      "deleted_at",
      "platform_synced_version",
      "owner_org_id",
      "latest_version",
    ])
    .where("id", "=", itemId)
    .executeTakeFirst();
  if (!item || item.deleted_at !== null) throw itemNotFound();
  // A super admin can update an org's plugin only to its currently applied version.
  if (o.owner === undefined && item.owner_org_id !== null && version !== item.latest_version) {
    throw notApplied(item.name, version);
  }
  if (o.owner !== undefined && item.owner_org_id !== o.owner.orgId) throw itemNotFound();
  if (item.disabled) {
    throw new ApiError(
      "catalog.item_disabled",
      "This plugin is disabled on the deployment; enable it before updating",
    );
  }
  const versions = (await db
    .selectFrom("catalog_item_versions")
    .select([
      "version",
      "manifest",
      "object_prefix",
      "files",
      "extension_sha256",
      "applied_at",
      "source",
      "source_ref",
      "source_detail",
      "integrity",
    ])
    .where("item_id", "=", itemId)
    .execute()) as (VersionRow & { applied_at: Date | null })[];
  const to = o.target ?? versions.find((v) => v.version === version);
  if (!to) {
    throw new ApiError("catalog.item_not_found", `Version ${version} of this item not found`);
  }
  // Whoever owns the item now (a transfer keeps the version rows), the generic update never
  // reaches a version that was never applied (ruling P3-52)
  const row = versions.find((v) => v.version === version);
  if (o.owner === undefined && row && !versionUsable(row)) {
    throw notApplied(item.name, version);
  }
  if (o.owner !== undefined) assertDeclarativeUpload(to.manifest);
  const from = item.platform_synced_version;
  const fromRow = versions.find((v) => v.version === from);
  if (from === to.version) {
    // Confirming a preview whose update already ran (a concurrent confirm won): stale
    if (o.pre) throw stale();
    throw targetInvalid(`The platform already runs version ${from} of plugin ${item.name}`, [
      { reason: "same_version", version: from },
    ]);
  }
  return { item, from, fromRow, to };
}

async function resolveDiffExtension(
  host: PlatformUpgradeHost,
  name: string,
  fromRow: VersionRow | undefined,
  to: VersionRow,
  o: { pre?: Pre; owner?: OwnerMode },
): Promise<ExtensionStep | null> {
  const target = await host.extensionTarget(name, fromRow, to, o.owner !== undefined);
  if (!o.pre) {
    return (
      target && {
        ...target,
        needsApproval: false,
        orgs: [],
      }
    );
  }
  // The confirm's transaction: the extension this update moved is expected in place (a
  // removed one gone)
  if (o.pre.extension) {
    const row = await host.db
      .selectFrom("extension_installs")
      .select("sha256")
      .where("name", "=", name)
      .executeTakeFirst();
    if ((row?.sha256 ?? null) !== o.pre.extension.sha256) throw stale();
    return o.pre.extension;
  }
  if (target !== null) throw stale();
  return null;
}

/**
 * Computes an update diff. `target`: the target read from an org's staging instead of
 * `catalog_item_versions` (pre-flight F3). `owner`: an owner update (P3-12): the item must be
 * the org's, an extension-bearing target is refused, and a target dropping the extension removes
 * it.
 */
export async function computeUpdateDiff(
  host: PlatformUpgradeHost,
  itemId: string,
  version: string,
  o: { pre?: Pre; target?: UpdateTarget; owner?: OwnerMode } = {},
): Promise<UpdateDiff> {
  const { item, from, fromRow, to } = await loadAndValidateTarget(host, itemId, version, o);
  const name = item.name;
  let extension = await resolveDiffExtension(host, name, fromRow, to, o);
  const contents = o.pre?.contents ?? (await host.readContents(to));
  const dependencies = await host.checkDependents(name, to);

  // The platform's components of the plugin and the target's
  const live = await host.liveComponents(itemId);
  const direction = (fromVersion: string | null): UpdateChange =>
    fromVersion === null || compareVersions(to.version, fromVersion) >= 0 ? "upgrade" : "downgrade";

  const connectorDiff = await diffConnectorTemplates(host, to, contents, live, direction);
  const components = [
    ...diffSkills(to, contents, live, direction),
    ...diffAgentTemplates(to, contents, live, direction),
    ...connectorDiff.components,
    ...diffThemes(to, contents, live, direction),
  ];

  const onOrgs = await host.pluginOrgs(itemId);
  const appliedOrgs = item.builtin ? onOrgs : await host.appliedPluginOrgs(itemId);
  if (extension) extension = { ...extension, orgs: onOrgs };

  await assertNoAddedSkillConflicts(host.db, itemId, components, onOrgs);

  // Themes spec §7: an update never removes the platform default theme; rule 10 (§6): an added
  // theme must not take an id already on where the plugin is on
  const removedThemes = components
    .filter((c) => c.kind === "theme" && c.change === "removed" && c.id !== null)
    .map((c) => c.id as string);
  await assertNotPlatformDefault(host.db, removedThemes, () => "gone");
  await assertNoAddedThemeConflicts(host.db, components, onOrgs);
  const themes = await host.themesLost(removedThemes);

  await annotatePinsAndKept(host, itemId, components, live);

  const { creates, deferredOrgs, connectorOrgs } = await planOrgConnectors(
    host,
    item,
    to,
    components,
    contents.templates,
    connectorDiff.connectors,
    connectorDiff.flipped,
    connectorDiff.flippedIds,
    appliedOrgs,
  );

  const toManifest = to.manifest as PluginManifest;
  const expectsSetup =
    toManifest.extension !== undefined ||
    (toManifest.connectorTemplates?.length ?? 0) > 0 ||
    (toManifest.dependencies?.length ?? 0) > 0;
  const scopeInstalls = expectsSetup ? await host.scopeInstallsOf(item, appliedOrgs) : [];

  components.sort(
    (a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || a.name.localeCompare(b.name),
  );
  const diffHash = computeDiffHash({
    itemId,
    from,
    to,
    extension,
    components,
    connectors: connectorDiff.connectors,
    connectorOrgs,
    scopeInstalls,
    themes,
  });

  return {
    itemId,
    name,
    from,
    to,
    components,
    extension,
    connectors: connectorDiff.connectors,
    creates,
    deferredOrgs,
    connectorOrgs,
    scopeInstalls,
    ...(themes !== undefined && { themes }),
    contents,
    dependencies,
    diffHash,
  };
}
