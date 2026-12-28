import {
  EXTENSION_POINTS,
  type ExtensionManifest,
  parseExtensionPoint,
} from "@capybara-hq/plugin-sdk";
import { itemsSeenBy } from "../../catalog/scope-state.js";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { ApiError } from "../../errors.js";
import { requiredExtensions } from "../enabled.js";
import { type ExtensionPluginItem, pluginItemsOf } from "../plugin-items.js";
import { type OrgExtensionView, scopeFields } from "./types.js";

/** Whether the extension point reference is enabled per org. */
export function isOrgScopedPoint(ref: string): boolean {
  return EXTENSION_POINTS[parseExtensionPoint(ref).name]?.orgScoped === true;
}

/** Loaded, enabled plugins (other than `except`) providing the exact extension point ref. */
export function enabledProvidersOf(
  manifests: readonly ExtensionManifest[],
  enabled: ReadonlySet<string>,
  ref: string,
  except: string,
): string[] {
  return manifests
    .filter((m) => m.name !== except && enabled.has(m.name) && m.provides.includes(ref as never))
    .map((m) => m.name);
}

/** Finds enabled dependents whose required org-scoped extension point would lose its last provider. */
export function findEnabledDependents(
  manifests: readonly ExtensionManifest[],
  enabled: ReadonlySet<string>,
  manifest: ExtensionManifest,
): { plugin: string; extensionPoint: string }[] {
  const provided = manifest.provides.filter((r) => isOrgScopedPoint(r));
  if (provided.length === 0 || !enabled.has(manifest.name)) return [];
  const dependents = new Map<string, { plugin: string; extensionPoint: string }>();
  for (const ref of provided) {
    if (enabledProvidersOf(manifests, enabled, ref, manifest.name).length > 0) continue;
    for (const m of manifests) {
      if (m.name === manifest.name || !enabled.has(m.name)) continue;
      if ((m.requires ?? []).includes(ref as never)) {
        dependents.set(`${m.name}\0${ref}`, { plugin: m.name, extensionPoint: ref });
      }
    }
  }
  return [...dependents.values()];
}

/** Builds an unavailable org extension view placeholder (status/reason filled from replicas). */
export function buildUnavailableView(
  install: { name: string; version: string },
  enabled: boolean,
  required: boolean,
  items: readonly ExtensionPluginItem[] | undefined,
  bundleUsable: boolean | null,
  shown: ReadonlySet<string>,
): OrgExtensionView {
  return {
    plugin: install.name,
    version: install.version,
    enabled,
    configurable: false,
    permissions: [],
    available: false,
    // filled in by `list` from the replicas' reports
    status: "converging",
    reason: "loading",
    required,
    ...scopeFields(items, required, shown),
    pluginUsable: bundleUsable,
    overrideState: "none",
    needsConfig: false,
  };
}

/**
 * Whether the org may see `plugin` (a required bootstrap plugin always; else under its catalog
 * items' visibility).
 * `db` may be a transaction.
 */
export async function extensionVisibleTo(
  db: KernelSchemaDb,
  orgId: string,
  plugin: string,
): Promise<boolean> {
  if ((await requiredExtensions(db)).has(plugin)) return true;
  const items = (await pluginItemsOf(db, [plugin])).get(plugin);
  if (!items) return true;
  const visible = await itemsSeenBy(
    db,
    orgId,
    items.map((item) => item.id),
    "offered",
  );
  return visible.size > 0;
}

export const scopeLockedError = () =>
  new ApiError(
    "plugin.scope_locked",
    "This plugin is built in: it is on for every organization and cannot be switched off here",
  );

/**
 * `extension.plugin_not_installed`: switching on an extension whose plugin is off in the
 * org. Names the plugin (details `[{ itemId, plugin }]`). `db` may be a transaction.
 */
export async function pluginNotInstalledError(
  db: KernelSchemaDb,
  extension: string,
  itemId: string,
): Promise<ApiError> {
  const item = await db
    .selectFrom("catalog_items")
    .select("name")
    .where("id", "=", itemId)
    .executeTakeFirst();
  const name = item?.name ?? extension;
  return new ApiError(
    "extension.plugin_not_installed",
    `Extension ${extension} comes with the plugin ${name}, which is off in this organization. Turn on ${name} on the Plugins page first`,
    [{ itemId, plugin: name }],
  );
}

export const requiredError = (plugin: string) =>
  new ApiError(
    "extension.required",
    `Extension ${plugin} is required by this deployment (a bootstrap plugin): it is enabled in every organization and cannot be disabled`,
  );
