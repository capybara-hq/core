import type { OrgExtension } from "./extensions";
import { routeWithLocation } from "./routes";

/**
 * The Plugins surface's two objects (plugin package and extension spec §1, §6): a plugin page
 * shows the package (`/plugins/<item>`, `/admin/plugins/<item>`), and every extension is
 * configured on its own page (`/plugins/extensions/<name>`, `/admin/plugins/extensions/<name>`),
 * whatever plugin ships it. The plugin pages have no extension tab: their old `?tab=extension`
 * links go to the extension page ({@link RETIRED_EXTENSION_TAB}).
 */

/**
 * The catalog item whose package ships the extension, or null for a deployment extension: the
 * kernel's `canonicalItemId` (its one live source item the org can see; none or several give null).
 */
export const canonicalItemOf = (e: Pick<OrgExtension, "canonicalItemId">): string | null =>
  e.canonicalItemId ?? null;

/** Where the org manages (or, as a member, reads) an extension: its own page. */
export function extensionHref(e: Pick<OrgExtension, "plugin">): string {
  return `/plugins/extensions/${encodeURIComponent(e.plugin)}`;
}

/** Where the super admin manages an extension: its own page. */
export function adminExtensionHref(e: { name: string }): string {
  return `/admin/plugins/extensions/${encodeURIComponent(e.name)}`;
}

/**
 * The `?tab=` value the plugin pages' retired extension tab had: such a link goes on to the
 * extension page, its other query parameters and hash kept ({@link retiredTabTarget}).
 */
export const RETIRED_EXTENSION_TAB = "extension";

/**
 * Where an old `?tab=extension` link of a plugin page lands: the extension page with the
 * incoming query (without `tab`) and hash.
 */
export function retiredTabTarget(extensionPage: string, search: string, hash: string): string {
  const params = new URLSearchParams(search);
  params.delete("tab");
  return routeWithLocation(extensionPage, params.toString(), hash);
}

/** The org plugin page's tabs (`?tab=`; none for the overview). */
export const ORG_PLUGIN_TABS = ["overview", "components", "permissions", "versions"] as const;
export type PluginDetailTab = (typeof ORG_PLUGIN_TABS)[number];

export const parsePluginDetailTab = (raw: string | null | undefined): PluginDetailTab =>
  ORG_PLUGIN_TABS.find((x) => x === raw) ?? "overview";

/** The super admin's plugin page tabs (`?tab=`; none for the components). */
export const ADMIN_PLUGIN_TABS = ["components", "permissions", "versions", "scope"] as const;
export type AdminPluginTab = (typeof ADMIN_PLUGIN_TABS)[number];

/** `?tab=orgs` (the tab's old name) reads as `scope`. */
export const parseAdminPluginTab = (raw: string | null | undefined): AdminPluginTab =>
  raw === "orgs" ? "scope" : (ADMIN_PLUGIN_TABS.find((x) => x === raw) ?? "components");
