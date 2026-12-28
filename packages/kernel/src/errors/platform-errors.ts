/**
 * Platform, extension, catalog, marketplace, theme, client, and admin API error codes.
 */
export const PLATFORM_ERROR_CODES = {
  "extension.containment_outside_report": 400,
  "extension.not_found": 404,
  /** The extension registers no tool of that name (org tool switches, layering spec A §7). */
  "extension.tool_not_found": 404,
  "extension.unavailable": 503,
  /** A route `permissions.http` declares that the extension bound no handler to (plan task 3.2a). */
  "extension.route_unbound": 501,
  "extension.upgrade_required": 426,
  /** An extension route's response broke the kernel's response policy (size, redirect). */
  "extension.bad_response": 502,
  "extension.config_invalid": 400,
  "extension.config_readonly": 409,
  "extension.e2b_template_unavailable": 409,
  "extension.field_not_overridable": 400,
  "extension.no_org_override": 404,
  "extension.needs_config": 409,
  "extension.dependency_missing": 409,
  "extension.has_dependents": 409,
  "extension.not_enabled": 409,
  "extension.package_invalid": 400,
  "extension.no_extension": 400,
  "extension.package_too_large": 413,
  "extension.config_declared": 409,
  "extension.required": 409,
  /**
   * Switching on an extension whose plugin is not installed in the org (details
   * `[{ itemId, plugin }]`): the plugin's switch on the Plugins page installs it first.
   */
  "extension.plugin_not_installed": 409,
  "extension.name_conflict": 409,
  "extension.approval_stale": 409,
  "extension.cutover_blocked": 409,
  "extension.permission_review_stale": 409,
  "extension.permission_review_unavailable": 409,
  "extension.permission_keys_unknown": 409,
  "extension.permission_grant_not_found": 404,
  "extension.not_pending": 409,
  "extension.package_unavailable": 409,
  "extension.package_not_found": 404,
  "extension.name_mismatch": 409,
  "extension.downgrade_unsupported": 409,
  /**
   * Moving an extension install to a revision that `installedExtensionTier` refuses (e.g., an
   * official-marketplace revision without verified publisher proof, or a mismatched bootstrap pin).
   */
  "extension.admission_refused": 409,
  "extension.not_disabled": 409,
  /**
   * The extension's login row (`extension_db_logins`) is not `ready`, so the
   * kernel has no password to connect as it. Never falls back to another login.
   */
  "extension.db_login_not_ready": 409,
  /** No login row (`extension_db_logins`) exists for the extension: nothing to retry. */
  "extension.db_login_not_found": 404,
  /**
   * "Uninstall and delete data" while the extension is declared in the startup config, required,
   * still installed (the purge request) or offered by a live catalog item (details `[{ reason,
   * … }]`, one `catalog` entry per item): remove it there first.
   */
  "extension.purge_blocked": 409,
  /**
   * "Uninstall and delete data" turned the extension off, then failed before its uninstall and
   * purge confirmation committed (details `[{ done, cause }]`): running it again resumes.
   */
  "extension.purge_incomplete": 409,
  /**
   * Another enabled extension provides a single-provider extension point this one provides
   * (details `[{ extensionPoint, enabled: { name, displayName } }]`): disable it first.
   */
  "extension.single_provider_enabled": 409,
  /**
   * A required bootstrap plugin provides a single-provider extension point this one provides
   * (details as above, `required: true`): it cannot be disabled, so it cannot be replaced.
   */
  "extension.single_provider_required": 409,
  "packages.npm_failed": 502,
  "bootstrap.integrity_mismatch": 500,
  "bootstrap.download_failed": 502,
  "bootstrap.missing_file": 500,
  /** The extra bootstrap manifest cannot be read, is invalid, or a git entry's marketplace is not git form. */
  "bootstrap.extra_invalid": 500,
  /** The extra bootstrap manifest names a plugin the built-in manifest already pins. */
  "bootstrap.extra_conflict": 500,
  /** A git entry's tree cannot be read from its marketplace (the git error, never the token). */
  "bootstrap.git_read_failed": 502,
  "catalog.invalid_manifest": 422,
  "catalog.no_extension": 409,
  "catalog.dependency_unresolved": 409,
  "catalog.dependency_disabled": 409,
  "catalog.dependency_cycle": 409,
  "catalog.version_exists": 409,
  "catalog.item_not_found": 404,
  /** An org-owned item its owner has not made shareable cannot be shown or associated (P3-16). */
  "catalog.not_shareable": 409,
  /** The owner org cannot be removed from its own item's list (P3-17). */
  "catalog.owner_required": 409,
  /**
   * Only the org's own rows can be made shareable: not an agent's skill, not a copy linked to a
   * platform item another owner has (P3-6).
   */
  "catalog.not_owned": 409,
  /** Deleting a platform plugin whose extension is still enabled on the deployment. */
  "catalog.extension_enabled": 409,
  /** A super admin confirmation raced the item's removal (P3-21). */
  "catalog.item_removed": 409,
  /** What deleting an org's own plugin does changed since its preview (P3-19). */
  "catalog.preview_stale": 409,
  "catalog.name_conflict": 409,
  /**
   * A direct npm / file / git import (or an import from another marketplace) targeting a catalog
   * item owned by a marketplace: import the new version from that marketplace instead.
   */
  "catalog.marketplace_item": 409,
  /** A theme of an imported plugin fails its file or asset checks (themes spec §4, §5). */
  "theme.invalid": 400,
  /** A theme of an imported plugin fails the readability checks of its merged schemes (§5). */
  "theme.unreadable": 400,
  /**
   * A settings write names a theme that is not available where it is set (§7, §9): an org default
   * off in the org, a platform default that is not a platform theme with scope `all`, or a
   * person's pick on in none of their orgs; details `[{ theme }]`.
   */
  "theme.not_available": 400,
  /**
   * The change would take the platform default theme (`uiTheme`) away from an org: narrowing,
   * disabling, removing it or its plugin (§7); details `[{ theme, setting: "uiTheme" }]`.
   */
  "theme.platform_default": 409,
  /**
   * Another theme with the same id is already on in an org the change would turn this one on in
   * (§6, rule 10); details `[{ theme, orgId, themes, plugins }]`.
   */
  "theme.id_taken": 409,
  /**
   * A theme delivery URL names no stored theme version, or a file that version does not name (§8);
   * a removed theme's versions are still served.
   */
  "theme.not_found": 404,
  /** A platform icon upload of the wrong type for its purpose (mobile layout spec §10.2.1). */
  "platform_icon.invalid_type": 400,
  /** A PNG platform icon that is not exactly 512 × 512 (§10.2.1). */
  "platform_icon.invalid_size": 400,
  /** A platform icon file over 1 MiB (§10.2.1). */
  "platform_icon.too_large": 413,
  /** No object store to keep or serve the platform icon in (§10.2.1). */
  "platform_icon.storage_unavailable": 503,
  /** No platform icon of that purpose is uploaded, or the URL's hash is not the current one. */
  "platform_icon.not_found": 404,
  /**
   * An `extension.client` section whose extension manifest lacks `permissions.client: true`
   * (client extensions spec §5.4: client code is always declared and reviewed).
   */
  "client.undeclared": 400,
  /**
   * A client file's sha384 is not the integrity its plugin.json records (spec §9.1); details
   * `[{ file }]` (the manifest key).
   */
  "client.integrity_mismatch": 400,
  /**
   * The client section or a client file fails the import checks (spec §4.1, §9.1: a listed file
   * missing, a file not listed, a key that cannot be looked up exactly, a size limit, a stylesheet
   * not wrapped in `@layer extensions` or with `@import` / an absolute `url()`); details
   * `[{ file, reason }]`.
   */
  "client.invalid": 400,
  /**
   * The client section's `apiVersion` is newer than the deployment's `CLIENT_API_VERSION` (spec
   * §4.2): the web host could not run the bundle; details `[{ apiVersion, supported }]`.
   */
  "client.api_unsupported": 400,
  /**
   * A client file URL (`/api/v1/client/<plugin>/<build>/<file>`, spec §9.3) the caller may not
   * fetch: an unknown or old build, a file the build does not list (by its exact key), an extension
   * not running or not approved, not enabled in any live org the caller belongs to, or stopped by
   * the kill switch. One code for all, so nothing tells them apart.
   */
  "client.not_found": 404,
  "directory.not_configured": 409,
  /** A manual sync named a directory provider the platform has paused. */
  "directory.paused": 409,
  /** A manual directory sync could not read the extension's state for the org (transient). */
  "directory.unavailable": 503,
  "catalog.item_disabled": 403,
  "plugin.disabled": 409,
  "plugin.scope_locked": 409,
  "plugin.switch_stale": 409,
  "plugin.builtin": 409,
  "plugin.scope_stale": 409,
  "plugin.scope_review_required": 409,
  "plugin.scope_widening_not_allowed": 403,
  "component.not_found": 404,
  "component.version_stale": 409,
  /** A platform component offered to the org but off there (one more connector from a template). */
  "component.off": 409,
  "catalog.approval_required": 403,
  "catalog.request_not_found": 404,
  /** No open org notice with that id for an admin of the org (inbox). */
  "inbox.notice_not_found": 404,
  /**
   * No open, unexpired personal inbox item of the caller in this org with that id (another
   * person's item, an org admin's included, is not found either).
   */
  "inbox.item_not_found": 404,
  /** The inbox item has no action with that id. */
  "inbox.action_not_found": 404,
  "catalog.request_decided": 409,
  /** A pending request of the same kind for the same item or entry exists (spec §5.1 rule 5). */
  "catalog.request_pending": 409,
  /** The item is not in the state the request kind asks to change (already offered, on, ...). */
  "catalog.request_invalid": 409,
  /**
   * An enable request's switch is no longer what its subject needs (on by another path, hidden,
   * or another switch comes first): approving it cancelled it; the member asks again.
   */
  "catalog.request_stale": 409,
  /** The deployment setting `orgMarketplaceBrowse` is off: no marketplace requests. */
  "catalog.marketplace_browse_disabled": 409,
  "catalog.custom_disabled": 403,
  "catalog.org_upload_code": 403,
  "catalog.not_deployed": 409,
  /**
   * The connector an install planned to reuse (a template it asked no input for) was removed before
   * the install ran: retry it, so the new plan asks for the input.
   */
  "catalog.connector_removed": 409,
  "catalog.icon_not_found": 404,
  "catalog.guide_not_found": 404,
  /** The check is not in the setup guide rendered for that mode and audience (setup guides v2 §10.3). */
  "catalog.check_not_found": 404,
  "marketplace.not_found": 404,
  "marketplace.entry_not_found": 404,
  "marketplace.fetch_failed": 502,
  "marketplace.invalid": 502,
  "marketplace.integrity_mismatch": 502,
  "marketplace.publisher_unverified": 502,
  "marketplace.private_address": 422,
  "marketplace.redirect": 422,
  "marketplace.incompatible": 409,
  "marketplace.entry_deprecated": 409,
  "marketplace.package_mismatch": 409,
  "marketplace.builtin": 409,
  "marketplace.config_managed": 409,
  "marketplace.git_failed": 502,
  "marketplace.git_too_large": 422,
  "marketplace.git_unsupported_entry": 422,
  "marketplace.host_not_allowed": 403,
  "marketplace.path_unsupported": 422,
  "plugin.review_stale": 409,
  "plugin.full_access_ack_invalid": 409,
  "extension.full_access_ack_token_refused": 403,
  "extension.permission_review_blocked": 409,
  "plugin.name_taken": 409,
  "plugin.name_reserved": 409,
  "plugin.dependency_unavailable": 409,
  "plugin.staging_not_found": 404,
  "plugin.install_failed": 502,
  "plugin.install_not_found": 404,
  "plugin.already_installed": 409,
  "plugin.install_in_progress": 409,
  "plugin.skill_conflict": 409,
  "plugin.upgrade_stale": 409,
  "plugin.upgrade_target_invalid": 409,
  "plugin.upgrade_failed": 502,
  /**
   * The platform's import and update imported the version but the update failed: the platform
   * stays on its version, the imported version is in the catalog (retry with the plain update).
   */
  "plugin.imported_not_updated": 409,
  "setup.already_completed": 409,
  "setup.token_invalid": 403,
  /** The admin overview's seven-day usage aggregate ran past its statement timeout (spec §5.5). */
  "admin.usage_unavailable": 503,
  /** No dead outbox row has this id (delivered, discarded, retried, or never dead). */
  "outbox.not_found": 404,
} as const satisfies Record<string, number>;
