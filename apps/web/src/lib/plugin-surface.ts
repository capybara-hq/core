import type { OrgExtension } from "./extensions";

/**
 * The org admin's one Plugins surface (org usability spec "One Plugins management surface"): an
 * extension is managed on the Extension tab of the one plugin it ships in, or, without a single
 * canonical plugin, on its own Plugins-family page (`/plugins/extensions/<name>`).
 */
type Placed = Pick<OrgExtension, "plugin" | "catalogItem" | "pluginUsable" | "switchable">;

/**
 * The catalog item whose detail owns the extension's tab, or null for a deployment extension.
 * The kernel gives `pluginUsable` only when one non-builtin plugin is the extension's path; a
 * builtin source locks it on (`switchable` false, scope `all`) and it ships in that plugin. No
 * catalog item (config-declared), or several non-builtin sources, makes it a deployment extension.
 */
export function canonicalItemOf(e: Omit<Placed, "plugin">): string | null {
  const item = e.catalogItem ?? null;
  if (item === null) return null;
  if (e.pluginUsable === true || e.pluginUsable === false) return item.itemId;
  if (e.switchable === false && item.scope === "all") return item.itemId;
  return null;
}

/** The value of `?tab=` that opens a plugin detail's Extension tab. */
export const EXTENSION_TAB = "extension";

/** A plugin detail's tabs. */
export type PluginDetailTab = "overview" | typeof EXTENSION_TAB;

export const parsePluginDetailTab = (raw: string | null | undefined): PluginDetailTab =>
  raw === EXTENSION_TAB ? EXTENSION_TAB : "overview";

/** The page of a deployment extension (no canonical plugin). */
export const deploymentExtensionHref = (name: string) =>
  `/plugins/extensions/${encodeURIComponent(name)}`;

/** Where the org admin manages this extension: its plugin's Extension tab, or its own page. */
export function extensionHref(e: Placed): string {
  const item = canonicalItemOf(e);
  return item === null
    ? deploymentExtensionHref(e.plugin)
    : `/plugins/${encodeURIComponent(item)}?tab=${EXTENSION_TAB}`;
}
