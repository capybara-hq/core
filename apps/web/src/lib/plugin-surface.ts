import type { OrgExtension } from "./extensions";

/**
 * The org admin's one Plugins surface (org usability spec "One Plugins management surface"): an
 * extension is managed on the Extension tab of the one plugin it ships in, or, without a single
 * canonical plugin, on its own Plugins-family page (`/plugins/extensions/<name>`).
 */
type Placed = Pick<OrgExtension, "plugin" | "canonicalItemId">;

/**
 * The catalog item whose detail owns the extension's tab, or null for a deployment extension: the
 * kernel's `canonicalItemId` (its one live source item the org can see; none or several give null).
 */
export const canonicalItemOf = (e: Pick<OrgExtension, "canonicalItemId">): string | null =>
  e.canonicalItemId ?? null;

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

/**
 * The super admin's Plugins surface (org usability spec "Super admin"): an extension's deployment
 * state, permissions and configuration live on the Extension tab of its canonical plugin
 * (`/admin/plugins/<item>?tab=extension`), or, without one, on its own page in the Plugins family
 * (`/admin/plugins/extensions/<name>`), which forwards to the tab when the extension has one.
 */
export const adminDeploymentExtensionHref = (name: string) =>
  `/admin/plugins/extensions/${encodeURIComponent(name)}`;

/** Where the super admin manages this extension: its plugin's Extension tab, or its own page. */
export function adminExtensionHref(e: { name: string; canonicalItemId?: string | null }): string {
  const item = e.canonicalItemId ?? null;
  return item === null
    ? adminDeploymentExtensionHref(e.name)
    : `/admin/plugins/${encodeURIComponent(item)}?tab=${EXTENSION_TAB}`;
}

/** The super admin's plugin detail tabs (`?tab=`; none for the components). */
export const ADMIN_PLUGIN_TABS = ["components", EXTENSION_TAB, "orgs", "versions"] as const;
export type AdminPluginTab = (typeof ADMIN_PLUGIN_TABS)[number];

export const parseAdminPluginTab = (raw: string | null | undefined): AdminPluginTab =>
  ADMIN_PLUGIN_TABS.find((x) => x === raw) ?? "components";
