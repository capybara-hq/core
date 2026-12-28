import type { PluginScope } from "../../catalog/scope.js";
import type { DeploymentExtensionStatus, PermissionGroup } from "../permission-view.js";
import { type ExtensionPluginItem, itemLocked, sourceFields } from "../plugin-items.js";
import type { ExtensionUnavailableReason } from "../unavailable.js";

/**
 * An org's view of one extension: its state in the org, never a config value (an org's config is
 * its copy of the overridable deployment fields, read through the overrides route).
 */
export interface OrgExtensionView {
  plugin: string;
  version: string;
  enabled: boolean;
  /**
   * The org can configure it: its deployment schema has at least one org-overridable field (spec
   * §5.4). False when unavailable.
   */
  configurable: boolean;
  /** Permissions required by the plugin, grouped by category with sensitive items flagged. */
  permissions: PermissionGroup[];
  /** Reviewed defaults of the active extension tools, visible to org admins. */
  toolDefaults?: Record<string, "allow" | "ask">;
  /**
   * Whether the plugin is currently available (loaded) on the deployment. When false (installed
   * but disabled on the deployment or not yet loaded), the org page shows it as unavailable, keeps
   * the org's enable switch unchanged (non-editable), and leaves the remaining fields empty.
   */
  available: boolean;
  /**
   * The extension's status on the deployment, as the admin console derives it
   * (`deriveExtensionStatus`): `enabled` when it is loaded here; otherwise why not.
   */
  status: DeploymentExtensionStatus;
  /**
   * Only when unavailable: why it cannot be used (spec §14.5 item 4), e.g.
   * `needs_deployment_config`. State only, never a config value or field name.
   */
  reason?: ExtensionUnavailableReason;
  /**
   * A required bootstrap plugin: enabled in every org (`enabled` is always true) and cannot be
   * disabled here (`extension.required`); its overridable fields can still be copied. An
   * extension of a builtin plugin is enabled in every org as well (`enabled.ts`) without being
   * required: it is locked by its plugin (`switchable` false, `plugin.scope_locked`).
   */
  required: boolean;
  /** The catalog plugin the extension ships in and its scope (builtin counts as `all`); null without one. */
  catalogItem: { itemId: string; scope: PluginScope } | null;
  /** The org admin can switch it: never for a required one or a builtin plugin's. */
  switchable: boolean;
  /** Effective intent of the plugin whose switch this extension follows, or null without one. */
  pluginUsable: boolean | null;
  /**
   * The catalog item whose detail owns the extension's tab on the org's Plugins surface: its one
   * live source item the org can see (builtin included). Null without one (declared in the startup
   * config) or with several (the extension then has its own page, which each source links to).
   */
  canonicalItemId: string | null;
  /** The live source items of the extension the org can see (`extension_catalog_sources`), by id. */
  sourceItemIds: string[];
  /**
   * The two-level deployment config (spec A §5.3, §5.4): `following` the platform, a `copy` of the
   * overridable fields, or `none` (the extension has no overridable field, or is unavailable).
   */
  overrideState: "following" | "copy" | "none";
  /**
   * The org must configure the extension before it works here (spec A §6): its effective config
   * for the org is not valid. Always false when unavailable.
   */
  needsConfig: boolean;
}

/** The management list shows extensions whose bundle is usable or that are independently enabled. */
export function listedInOrg(view: Pick<OrgExtensionView, "pluginUsable" | "enabled">): boolean {
  return view.pluginUsable !== false || view.enabled;
}

/** The extension points an extension provides, from its permission list's `provides` group. */
export function providesOf(view: Pick<OrgExtensionView, "permissions">): string[] {
  return view.permissions.filter((g) => g.category === "provides").flatMap((g) => g.items);
}

/** The input of `put`: enablement only. */
export interface OrgExtensionInput {
  enabled?: boolean | undefined;
  /** Disable even when enabled dependents remain (default `extension.has_dependents`). */
  force?: boolean | undefined;
}

/** Internal options for `put` (not exposed over HTTP). */
export interface OrgExtensionPutOptions {
  /**
   * Enable through this platform catalog item (the extension's own item, or an app item: plugins
   * in an app follow the app item's policy, C22). When omitted, judged by every source item in
   * `extension_catalog_sources` (the strictest wins); an extension not installed through the catalog
   * is not bound by catalog policy.
   */
  viaItem?: string;
  /**
   * With `viaItem`: the item whose policy approves the enabling (a dependency's extension: the
   * plugin the org is installing; default `viaItem`).
   */
  approvedBy?: string;
  /**
   * For a plugin install: when the extension is already enabled under the org row lock, nothing is
   * written (no audit) and `skipped` is set to true. "Enabled before" and
   * "enabled now" are decided under the lock, so a concurrent enable cannot race it. A caller that
   * records the extension in the same transaction (the catalog install, `put` joins its
   * transaction) reads `skipped` after `put` returns: no concurrent uninstall fits in between.
   */
  ifDisabled?: { skipped: boolean };
  /** Merged into the audit detail (a Platform operation's `via: "agent"`). */
  auditDetail?: Record<string, unknown>;
}

/**
 * The scope part of an org view: the extension's primary plugin and whether the org can switch it.
 * With several source items, a builtin one locks the extension on (scope `all`); an `all` one does
 * not (layering spec §4).
 */
export function scopeFields(
  items: readonly ExtensionPluginItem[] | undefined,
  required: boolean,
  seen?: ReadonlySet<string>,
): Pick<OrgExtensionView, "catalogItem" | "switchable" | "canonicalItemId" | "sourceItemIds"> {
  const visible = (items ?? []).filter((item) => seen === undefined || seen.has(item.id));
  const primary = visible[0];
  const locked = required || items?.some(itemLocked) === true;
  const sources = sourceFields(visible);
  if (!primary) return { catalogItem: null, switchable: !locked, ...sources };
  return {
    catalogItem: { itemId: primary.id, scope: locked ? "all" : primary.scope },
    switchable: !locked,
    ...sources,
  };
}
