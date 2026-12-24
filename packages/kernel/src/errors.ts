/**
 * API 错误码与对应的 HTTP 状态码。错误响应统一为 `{ error: { code, message, details? } }`：
 * `message` 为英文，界面文案以 `code` 为 key 走 i18n。后续任务往这里追加错误码。
 */
export const ERROR_CODES = {
  internal: 500,
  not_found: 404,
  validation_failed: 400,
  forbidden: 403,
  conflict: 409,
  "lock.acquire_failed": 409,
  payload_too_large: 413,
  unsupported_media_type: 415,
  rate_limited: 429,
  "account.login_taken": 409,
  "account.not_found": 404,
  "account.last_super_admin": 409,
  "account.initial_password_unavailable": 404,
  "account.create_needs_approval": 409,
  "account.display_name_too_long": 400,
  "auth.account_disabled": 403,
  "auth.required": 401,
  "auth.embed_ticket": 401,
  "auth.token_expired": 401,
  "auth.session_revoked": 401,
  "auth.refresh_invalid": 401,
  "auth.refresh_race": 401,
  "auth.invalid_credentials": 401,
  "auth.reauth_required": 403,
  "auth.reauth_browser_required": 403,
  "auth.reauth_password_unavailable": 400,
  "auth.csrf": 403,
  "auth.rate_limited": 429,
  "auth.session_required": 403,
  "auth.password_change_required": 403,
  /** Native-app sign-in: the redirect URI is not one of `auth.appRedirectUris` (exact match). */
  "app_auth.redirect_uri_invalid": 400,
  /**
   * Native-app sign-in: the code is unknown, used, expired, for another redirect URI or verifier,
   * or its account or browser session is no longer valid; start the sign-in again.
   */
  "app_auth.code_invalid": 400,
  /** Native-app sign-in needs `http.publicUrl` (the issuer the app checks). */
  "app_auth.unavailable": 503,
  /**
   * A browser handoff start names a return scheme whose `<scheme>://auth/callback` is not in
   * `auth.appRedirectUris` (exact match), or `http.publicUrl` is not set.
   */
  "handoff.scheme_not_allowed": 400,
  /** The browser handoff ticket is unknown, expired or already used; start again in the app. */
  "handoff.invalid": 410,
  /**
   * The browser is signed in as another account than the one that started the handoff (the
   * ticket is spent); details `[{ login, displayName, email }]` of the ticket's account (`login`
   * its local login, null without one; `email` null when unset).
   */
  "handoff.account_mismatch": 403,
  "token.not_found": 404,
  "org.not_found": 404,
  "org.creation_disabled": 403,
  "org.deletion_preview_changed": 409,
  "org.slug_taken": 409,
  "org.last_owner": 409,
  "org.owner_required": 403,
  "org.sandbox_egress_not_allowed": 400,
  /** An organization policy change would widen access without interactive authorization. */
  "org.network_not_allowed": 400,
  "org.security_ceiling_not_allowed": 400,
  "org.security_widening_not_allowed": 403,
  "org.security_revision_conflict": 409,
  "retention.confirmation_required": 409,
  "org.security_confirmation_required": 409,
  "org.permission_profile_not_allowed": 400,
  /** The org's default device provider names an extension that is not a `device-provider@2` provider on in the org. */
  "org.device_provider_not_available": 400,
  /** An org network allowance entry that is malformed, names a link-local address, or is over the cap. */
  "org.network_allowance_invalid": 400,
  "org.network_allowance_not_found": 404,
  /** Adding an org network allowance through an API token or the Platform tool (a person widens). */
  "org.network_allowance_widen_not_allowed": 400,
  /**
   * The org turned external sharing on where the platform denies it, or through an API token or
   * the Platform tool (only a person turns it on).
   */
  "org.external_sharing_not_allowed": 400,
  /** Members' channel connections turned on through an API token or the Platform tool. */
  "org.member_channels_not_allowed": 400,
  /** An org's navigation setting puts more than 3 plugin pages in the primary navigation. */
  "org_settings.nav_primary_limit": 400,
  /** A deployment setting set in the startup config (file, Nacos or env): read-only in the admin console. */
  "deployment.setting_readonly": 409,
  /** Only an interactive super admin may widen platform public access. */
  "deployment.network_not_allowed": 400,
  "deployment.security_widen_not_allowed": 400,
  /** An org's sandbox size override above the platform maxima (`sandbox.limits.maxCpu`, `maxMemoryMb`). */
  "deployment.sandbox_limit_above_maximum": 400,
  /** Allowing external sharing at the platform level through an API token or the Platform tool. */
  "deployment.external_sharing_not_allowed": 400,
  /**
   * Raising the share expiry maximum or adding a CDN allowlist origin through an API token or the
   * Platform tool (only lowering and removing).
   */
  "deployment.sharing_widen_not_allowed": 400,
  "deployment.publisher_policy_requires_session": 403,
  /** No live share with this code (unknown, revoked, expired, or its creator lost access). */
  "share.not_found": 404,
  /** An internal share opened without a session: sign in as a member of its org. */
  "share.sign_in_required": 401,
  /** An external share where external sharing is not allowed for the org now. */
  "share.external_not_allowed": 403,
  /** A share expiry beyond the platform's maximum (or no expiry on an external share). */
  "share.expiry_too_long": 400,
  /** The file to share is gone (removed) or its snapshot cannot be made (upload mismatch). */
  "share.file_unavailable": 410,
  "member.not_found": 404,
  "member.already_exists": 409,
  "member.anonymous_guest": 409,
  /** A Platform member operation aimed at the actor's own membership (spec §7.2: never offered). */
  "member.self": 403,
  /** A Platform member operation touching an owner or granting owner (spec §7.2). */
  "member.owner_untouchable": 403,
  /** A Platform member operation raising someone above the actor's own role (spec §7.2). */
  "member.role_above_actor": 403,
  "invitation.invalid": 404,
  "invitation.expired": 410,
  "invitation.used": 409,
  /** `orgs.invite` outside an approved Platform call: its link could never be shown. */
  "invitation.create_needs_approval": 409,
  /** No invitation link to show: read already, expired, or not a call the reader approved. */
  "invitation.link_unavailable": 404,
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
  "agent.not_found": 404,
  "agent.version_conflict": 409,
  /** The profile was changed since the client read it (`expectedUpdatedAt` is stale). */
  "agent.profile_conflict": 409,
  /**
   * An avatar input's theme preset key is not a preset of the writing org's effective default
   * theme (theme brand coverage spec §4): choose one of the presets the picker shows.
   */
  "agent.avatar_unavailable": 400,
  "agent.model_unavailable": 400,
  /** A save gave `instructionFiles` and an `instructions` that is not their join. */
  "agent.instructions_mismatch": 400,
  /** `subagents` of an agent definition is refused (details: `{ reason, path, value? }`). */
  "agent.subagents_invalid": 400,
  /** Creating from a template with a visibility other than `private` without `agents.manage`. */
  "agent.visibility_forbidden": 403,
  /** Creating from a template: the template or the org changed since the preview (P4-3). */
  "agent.template_preview_stale": 409,
  /** The agent has no pending connector with that key (ruling P4-6). */
  "agent.pending_connector_not_found": 404,
  /**
   * The connector does not fit the pending entry (ruling P4-T6-1; details `[{ reason }]`:
   * `template` another or no connector template, `protocol` another kind, `tools` none of the
   * entry's tools, `not_synced` no tool snapshot yet: an OAuth connector to authorize first).
   */
  "agent.pending_connector_mismatch": 400,
  /** Requesting connector setup for an agent with no pending connectors (ruling P4-T6-7). */
  "agent.no_pending_connectors": 409,
  /**
   * An org template's bare name is a type the org can already use (spec §5 rule 10, ruling
   * P4-9; details `[{ owner, templateId }]`, `owner` as `plugin.name_taken`'s).
   */
  "agent_template.name_taken": 409,
  /** An org template was saved since the editor read it (`expectedVersion` is stale, P4-12). */
  "agent_template.version_conflict": 409,
  "conversation.not_found": 404,
  /** A manual compaction asked for while an ordinary run is active (context compaction §4.7). */
  "conversation.busy": 409,
  "conversation.output_not_found": 404,
  "conversation.artifact_not_found": 404,
  "conversation.artifact_not_previewable": 400,
  /** A file output whose stored object is gone (UI refresh B, decision 8). */
  "conversation.artifact_removed": 410,
  /** The conversation already holds `QUEUE_MAX_ITEMS` queued messages (UI refresh B). */
  "conversation.queue_full": 409,
  "conversation.queue_item_not_found": 404,
  /** A sub-agent's conversation takes no messages from people (sub-agents spec §6.1). */
  "conversation.read_only": 409,
  /**
   * The conversation is with a local agent (an external conversation, local agents spec Part 2): it
   * does not run here, so Capybara's run controls (queue, compaction, model switch, extension UI
   * actions) do not apply to it.
   */
  "conversation.external_read_only": 409,
  /**
   * A referenced project file is not there to reference (composer menus §5): the conversation has
   * no device project, the path leaves it, or the device reports no file there;
   * `details: [{ path?, reason? }]`.
   */
  "conversation.project_file_unavailable": 422,
  /**
   * A referenced conversation cannot be referenced (@ conversations spec §1): missing, deleted,
   * another person's or org's, a sub-agent's or eval conversation, or its agent no longer visible,
   * all alike; or it has no messages yet (`reason: "empty"`); `details: [{ id, reason? }]`.
   */
  "conversation.reference_unavailable": 422,
  /** A message references the conversation it is written in; `details: [{ id }]`. */
  "conversation.reference_self": 422,
  /**
   * A connector a message names cannot be used by the conversation's agent now (composer inline
   * tokens spec §3.4); `details: [{ connectorId, reason: "not_found" | "needs_config" |
   * "not_offered" }]`.
   */
  "conversation.connector_unavailable": 422,
  /**
   * The conversation target cannot be used now (local agents spec Part 2): its extension does not
   * serve `conversation-target@1` in the org, it does not list the target (or the chosen device),
   * or it did not answer.
   */
  "conversation.target_unavailable": 409,
  /**
   * A first message mixes the fields of the two kinds: `permission` (or a message model, effort,
   * skill, tokens or files) with a `target`, or a target's `model` / `effort` / `mode` with an
   * `agentId`.
   */
  "conversation.target_fields": 400,
  /**
   * No device for an external conversation: the chosen one is not among the target's devices, or
   * without a choice neither the default device nor any ready device the target lists fits.
   */
  "conversation.target_device": 409,
  /** The local agent never started this external conversation (its `start` was dropped). */
  "conversation.external_ended": 409,
  /**
   * A message to an external conversation carries more than its text (tokens, files, a model or
   * effort switch, a skill, a retry); `interrupt` is for external conversations only.
   */
  "conversation.external_fields": 400,
  /** The external conversation has no request of that id (`external_request`). */
  "conversation.request_not_found": 404,
  /** The request was already answered; the first answer stands. */
  "conversation.request_answered": 409,
  /** The target closed the request without an answer (`external_request_closed`). */
  "conversation.request_closed": 409,
  "run.not_active": 409,
  /** A run that is not one of the conversation's (the live draft route, spec 2026-11-07 §3.2). */
  "run.not_found": 404,
  /** A background task that is not in this conversation (or its sub-agents), or does not exist. */
  "background_task.not_found": 404,
  /** The task's output cannot be read now (its sandbox is not running and no finish recorded it). */
  "background_task.output_unavailable": 409,
  "connector.not_found": 404,
  "connector.slug_taken": 409,
  /** The connector template's setup guide moved on since the person was shown it (guide-ack). */
  "connector.guide_changed": 409,
  "connector.kind_unavailable": 409,
  "connector.connect_failed": 502,
  "connector.tool_not_found": 404,
  "connector.tool_not_pending": 409,
  "connector.resources_disabled": 409,
  /**
   * A resource a message references has nothing to read: an MCP Apps UI template or an empty body
   * (composer inline tokens spec §3.4); `details: [{ connectorId, uri, reason: "ui_template" |
   * "empty" }]`.
   */
  "connector.resource_unreadable": 422,
  /** Per-member tool policies on a connector with one org credential (decision 2026-11-09). */
  "connector.not_personal": 409,
  /**
   * Loosening a connector's default git push policy through the Platform tool or an API token:
   * only a person in a session widens it.
   */
  "connector.git_push_widen_not_allowed": 400,
  /**
   * `connectors.preview` through the Platform tool while the org or the agent does not let the agent
   * use WebFetch without asking: an agent's preview is outbound web access (#1519); the web route
   * is unaffected.
   */
  "connector.preview_web_fetch_off": 403,
  /**
   * Creating a custom connector, or moving a connector's endpoint to another destination, through
   * the Platform tool or an API token: the endpoint decides the org's egress, only a person on the
   * web widens it (#1519).
   */
  "connector.destination_widening_not_allowed": 403,
  "approval.not_found": 404,
  "approval.already_decided": 409,
  "approval.scope_not_allowed": 409,
  "approval.not_yours": 403,
  /**
   * An approval with person fields (platform web parity spec §4.2): a value missing or not valid
   * against its schema node (`details: [{ fields: { path, problem }[] }]`, never a value).
   */
  "approval.inputs_invalid": 422,
  /** An entered value appeared in the conversation (§4.5; `details: [{ fields: path[] }]`). */
  "approval.input_leaked": 422,
  /** Inputs for an approval that asks for none, or for a path it does not ask for. */
  "approval.inputs_not_expected": 400,
  /**
   * A loopback port ask approved while the device can no longer open a local port to the browser
   * (its outside-sandbox setting, its runtime or its provider), or the service already has the
   * most local ports open: the ask stays pending.
   */
  "approval.loopback_unavailable": 409,
  "question.not_found": 404,
  "question.already_answered": 409,
  "tool_output.not_found": 404,
  "credential.missing": 409,
  "credential.reconnect_required": 409,
  "oauth.audience_mismatch": 403,
  "oauth.reconnect_required": 409,
  "identity.taken": 409,
  "identity.not_found": 404,
  "identity.last_login_method": 409,
  /** A login source update names an extension that is neither a loaded identity source nor stored. */
  "login_sources.unknown_plugin": 404,
  /** A trusted tenant is blank or refused by the source's tenant declaration. */
  "login_sources.invalid_tenant": 400,
  /** Turning a login source on while its extension's deployment config is not complete. */
  "login_sources.needs_config": 409,
  "bind.invalid": 404,
  /** The link page's ticket is unknown, expired, used, burned, or its login source is off. */
  "sso.link_expired": 410,
  /** The link page's browser binding cookie does not match the sign-in that made the ticket. */
  "sso.session_mismatch": 403,
  "channel.not_found": 404,
  "channel.provider_paused": 409,
  "channel.verify_failed": 502,
  "channel.webhook_not_found": 404,
  "channel.webhook_unavailable": 409,
  "channel.webhook_retry": 503,
  "channel.guide_changed": 409,
  /** A member changed a connection they did not make, or named an agent they do not own. */
  "channel.not_owner": 403,
  /** The org turned members' channel connections off (`channelsMemberConnect`). */
  "channel.member_connect_off": 403,
  /** A member set a field only org admins set (the unbound policy, webhook inbound). */
  "channel.admin_only_field": 403,
  "ui.not_found": 404,
  "ui.render_failed": 502,
  "ui.action_failed": 502,
  "ui.invalid_view": 502,
  "ui.timeout": 504,
  /** A component query's params are over `UI_LIMITS.componentQueryParamsBytes` as JSON. */
  "ui.query_params_too_large": 413,
  /** A component query's result is over `UI_LIMITS.componentQueryBytes` as JSON, or not JSON. */
  "ui.query_result_too_large": 502,
  /** A component query did not answer within 10 seconds (its signal aborted). */
  "ui.query_timeout": 504,
  /** A component query handler threw. */
  "ui.query_failed": 502,
  /** No query handler for that component, or the component is not offered to the caller. */
  "ui.query_not_found": 404,
  "storage.unavailable": 503,
  "attachment.not_found": 404,
  "attachment.not_ready": 409,
  "attachment.too_large": 413,
  "attachment.type_not_allowed": 415,
  "attachment.too_many_pending": 429,
  "file.not_found": 404,
  "file.not_ready": 409,
  "file.hash_mismatch": 422,
  "file.deleted": 410,
  "file.too_large": 413,
  "file.type_not_allowed": 415,
  "file.too_many_pending": 429,
  "sandbox.unavailable": 503,
  /** Provisioning is paused for every device provider admitted in the org. */
  "sandbox.provider_paused": 503,
  "sandbox.busy": 409,
  /** A cloud sandbox provider refused an instance with the open public network. */
  "sandbox.open_network_refused": 409,
  /** A cloud sandbox provider failed to create a device's sandbox for another reason. */
  "sandbox.create_failed": 502,
  /** A sandbox file path the kernel reads is not absolute or not under the sandbox roots. */
  "sandbox.file_invalid_path": 422,
  /** No file at the sandbox path the kernel reads. */
  "sandbox.file_not_found": 422,
  /** The sandbox path the kernel reads is a directory, not one file. */
  "sandbox.file_is_directory": 422,
  /** The sandbox file the kernel reads is over the caller's size limit. */
  "sandbox.file_too_large": 422,
  /** The device is missing, deleted, or not the caller's (never 403, so ids cannot be probed). */
  "device.not_found": 404,
  delegation_required: 409,
  outside_grant_conflict: 409,
  /** The cloud device's file system is gone at the provider; reset its files to start empty. */
  "device.files_lost": 409,
  /**
   * The cloud engine key that created the device no longer works (an E2B-format 401, or a super
   * admin retired it as dead): delete the device. Its work and creates are refused.
   */
  "device.engine_unauthorized": 409,
  /** No retained cloud credential version has this id. */
  "device.credential_not_found": 404,
  /**
   * The retained cloud credential version is still pinned by live devices, create requests or
   * erasure work, and its key was not proven dead: delete those devices first, or revoke the key
   * at the vendor and retire again with its endpoint.
   */
  "device.credential_in_use": 409,
  /** The caller may see the device but not use it (shared devices, later phases). */
  "device.forbidden": 403,
  /** The device's provider is off in its org or not loaded, or it has none. */
  "device.unavailable": 503,
  "device.provider_no_allowlist": 503,
  /**
   * A new device names no provider and its org has no default device provider serving it; the
   * message lists the providers on in the org.
   */
  "device.provider_required": 400,
  /**
   * A new device is created on a dial-in provider (or the default is one): its devices are made
   * by the machine signing in, following the provider's guide in the new-device dialog.
   */
  "device.provider_dial_in": 409,
  /** The person already has a live device with this name (case-insensitive). */
  "device.name_taken": 409,
  /**
   * A pending replacement decision of a device being retired cannot be tied to its owner
   * (corrupt row): the retirement or offboarding is refused whole until it is reconciled.
   */
  "device.relogin_unverifiable": 409,
  /** The person already has `devices.maxPersonal` live personal devices. */
  "device.limit_reached": 409,
  /**
   * The device's provider offers no file reset (its report's `reset` is false): its files are
   * kept where the provider keeps them; the message carries the provider's description.
   */
  "device.files_on_device": 409,
  /** A dial-in device's machine is not connected now (no replica holds its lease). */
  "device.offline": 503,
  /** The device's machine speaks another dial-in protocol than its provider declares. */
  "device.program_outdated": 426,
  /**
   * A machine connected for a device whose provider is off in the org, not loaded, or serves no
   * dial-in channel (`GET /device/connect`).
   */
  "device.provider_unavailable": 403,
  /**
   * B1: a cloud device's snapshot found applied limits it could not establish exactly; no operation
   * is admitted until a lifecycle action (a file reset) establishes them.
   */
  /** A cloud device's earlier instance may run legacy work no evidence can cover (8.5). */
  /**
   * A cloud device's network above its org's or the platform's ceiling, a host outside its org's
   * list, or a widening through an API token or the Platform tool (narrow only); any network
   * change on a device with an owner, which has no network setting.
   */
  "device.network_not_allowed": 400,
  /**
   * A setting the device does not have: keep awake on a device without an owner (only a computer
   * connected with capybara-device keeps itself awake).
   */
  "device.setting_not_allowed": 400,
  /** The device remembers no live private host with this id (never remembered, or revoked). */
  "device.private_host_not_found": 404,
  /** Running outside the sandbox where the device, its org, the platform or its provider forbids it. */
  "device.outside_sandbox_not_allowed": 409,
  /** The device offers no projects (project root §4.1): its provider has no `list` / `scan`. */
  "device.projects_unsupported": 409,
  /** The pending device work has no safe owner retirement snapshot. */
  "device.retirement_unsupported": 409,
  /** The device could not be asked about its directories now; the message says why. */
  "device.projects_unavailable": 503,
  /**
   * An owner browse found the device's instance not running (it stopped after being started for
   * the owner, or could not be started): retrying starts it first.
   */
  "device.not_running": 409,
  /** Not a valid project name (1-64 characters, no `/`, no control characters, not `.` / `..`). */
  "device.project_name_invalid": 422,
  /** The device already has a project with this name. */
  "device.project_name_taken": 409,
  /** The device already has the most projects allowed (100). */
  "device.project_limit_reached": 409,
  /** The device has no project with this name. */
  "device.project_not_found": 404,
  /**
   * The project's path is outside what the device lets a project reach: its browse scope refused
   * it (no reason given), or the resolved path is not one a device can hold.
   */
  "device.project_outside_mode": 422,
  /**
   * The project's path lies above the owner's home (`/`, `/home`, `/Users`, an ancestor of the
   * reported home): too broad to be a project.
   */
  "device.project_path_too_broad": 422,
  /** The project's directory does not exist on the device. */
  "device.project_path_missing": 422,
  /** The project's path is a file or a directory the device cannot read. */
  "device.project_path_unreadable": 422,
  /** The device provider refused the project's directory (its reason is the message and details). */
  "device.project_refused": 422,
  /**
   * A path relative to a device project that leaves it (composer menus §5): absolute, `..` above
   * the root, a backslash or a control character; `details: [{ path }]`.
   */
  "device.path_outside_project": 422,
  /** The device's provider cannot list its directories for its owner (no `list` / owner browse). */
  "device.list_unsupported": 409,
  /** Device sign-in (RFC 8628 style): the person has not approved the code yet; keep polling. */
  "device_sign_in.authorization_pending": 400,
  /** Device sign-in: the program polls faster than the interval; add 5 seconds and keep polling. */
  "device_sign_in.slow_down": 400,
  /** Device sign-in: the code expired before it was approved; start over. */
  "device_sign_in.expired": 400,
  /** Device sign-in: the person denied the code. */
  "device_sign_in.denied": 400,
  /** Device sign-in: no pending code matches the one given. */
  "device_sign_in.code_invalid": 404,
  /** Device sign-in: the confirmation could not hand the credential to the program; start over. */
  "device_sign_in.unavailable": 503,
  /** The machine credential is unknown or revoked. */
  "device.credential_invalid": 401,
  /** A device stream hop from another gateway replica without a valid MAC (or replayed). */
  "device.stream_hop_refused": 401,
  /** The automation is missing, deleted, in another org or not the caller's to see. */
  "automation.not_found": 404,
  /** Not a 5-field cron expression (no seconds field). */
  "automation.invalid_cron": 400,
  /** Not an IANA time zone. */
  "automation.invalid_time_zone": 400,
  /** A `once` time that is not a local date-time `YYYY-MM-DDTHH:mm[:ss]`. */
  "automation.invalid_once_time": 400,
  /** A `once` time that is not in the future. */
  "automation.once_in_past": 400,
  /** Two fire times closer than the org's `minIntervalMinutes`. */
  "automation.interval_too_short": 400,
  /** The creator or the org has as many active and paused tasks as the org allows. */
  "automation.limit_reached": 409,
  /** The org turned automations off. */
  "automation.disabled": 409,
  /** Where the task runs is inconsistent or not the creator's to use (conversation, chat, device). */
  "automation.target_invalid": 400,
  /** A tool the creator cannot pre-approve for the task (spec §7). */
  "automation.grant_not_allowed": 400,
  /** An event trigger names a source that is not an enabled trigger source of the org. */
  "automation.event_source_unavailable": 400,
  /** An event trigger names an event type its source does not declare (or a directed one). */
  "automation.event_type_unknown": 400,
  /** An event trigger's filter names a missing or unfilterable fact, or mistypes a value. */
  "automation.filter_invalid": 400,
  /** An org admin may pause, resume and delete another person's task, never edit it. */
  "automation.forbidden": 403,
  /** "Run now" and trial runs: an event automation runs only on its events (no run now, no trial). */
  "automation.run_now_unsupported": 409,
  /** An acceptance automation's trigger, agent and target are the kernel's (collaboration §4.4). */
  "automation.acceptance_fixed": 400,
  /** A work offer that is not the caller's, or does not exist. */
  "automation.offer_not_found": 404,
  /** A work offer already accepted, declined or expired. */
  "automation.offer_closed": 409,
  /**
   * A work offer that cannot be accepted now: the source no longer serves the org or shows the
   * item, the agent cannot be used, automations are off, or the acceptance automation is paused.
   */
  "automation.offer_unavailable": 409,
  /** No such automation template, or its plugin is not usable in the org. */
  "automation.template_not_found": 404,
  /** The template or its agent changed since the activation preview. */
  "automation.template_preview_stale": 409,
  /** The member already has a live automation from the template (details: `automationId`). */
  "automation.template_active": 409,
  /** A template update was offered for another hash than the template's current one. */
  "automation.template_update_stale": 409,
  "skill.not_found": 404,
  /** The skill's file routes: no such version of the skill, or no such path in that version. */
  "skill.file_not_found": 404,
  /** A skill file's stored object is missing or no longer matches its manifest (size, sha256). */
  "skill.file_changed": 409,
  /** Also a skill neither the model nor a person could use (phase D: both invocation flags off). */
  "skill.invalid_package": 400,
  /** An agent already has `AGENT_SKILLS_MAX` own skills. */
  "skill.agent_cap": 409,
  /** Sharing this agent skill with the org is already waiting for an org admin. */
  "skill.share_pending": 409,
  /** Another conversation's proposed version of this shared skill is waiting for an org admin. */
  "skill.proposal_pending_elsewhere": 409,
  /** A sub-agent conversation tried to register a skill on its agent (only the root registers). */
  "skill.subagent_register": 403,
  /**
   * A person invoked a skill (`/name`, phase D) that is not one of the agent's effective skills
   * (`details: [{ reason: "not_found" }]`) or is hidden from the menu (`not_user_invocable`).
   */
  "skill.not_invocable": 400,
  /**
   * A person's `/project:<name>`: the conversation's project lists the skill but it cannot be used
   * now (project root spec §4.6, §4.7). `details: [{ reason }]`: `gone` (the project or its
   * SKILL.md is no longer on the device), `outside_mode` (the device's current mode cannot read
   * it), `unreadable` (the read failed), `unparsable` (not a valid SKILL.md), `unsupported` (the
   * device offers no projects). Never sent as text instead: the person is told.
   */
  "skill.project_unavailable": 422,
  /**
   * Uploading or sharing a skill: an org-level skill with this name already exists in the org
   * (P3-24, F18).
   */
  "skill.name_exists": 409,
  "skill_change.not_found": 404,
  "skill_change.already_decided": 409,
  "trajectory.not_found": 404,
  "eval.run_not_finished": 409,
  "eval.case_too_large": 413,
  "eval.call_not_found": 404,
  "eval.set_not_found": 404,
  "eval.case_not_found": 404,
  "eval.case_exists": 409,
  "eval.too_many_cases": 409,
  "eval.agent_mismatch": 409,
  "eval.compact_not_replayable": 422,
  /**
   * The case snapshot holds a recorded record replay cannot read (a permission context with an
   * unsupported version or invalid payload, an invalid tool-result review, model calls out of
   * step / attempt order): the case cannot be replayed, and the failure is the snapshot's, never
   * the provider's.
   */
  "eval.snapshot_invalid": 422,
  "eval.run_not_found": 404,
  "eval.token_cap_invalid": 400,
  "eval.run_finished": 409,
  "eval.nothing_to_replay": 409,
  "eval.candidate_invalid": 400,
  "model.unconfigured": 409,
  "model.purpose_unknown": 404,
  "model.provider_not_found": 404,
  /** No such model the org sees (unknown, not listed by its provider, or disabled by the platform). */
  "model.not_found": 404,
  /** An extension's `ctx.models.embed` call was denied by a `model.request` policy hook. */
  "model.hook_denied": 403,
  "model.budget_exceeded": 429,
  "model.budget_currency_mismatch": 409,
  "model.budget_unavailable": 503,
  "eval.result_not_found": 404,
  /**
   * A push registration names a provider that is not loaded or whose credentials do not cover
   * its app id (mobile app spec §9.2).
   */
  "push.provider_unavailable": 422,
  /** No push registration of that id belongs to the caller. */
  "push.registration_not_found": 404,
} as const satisfies Record<string, number>;

export type ErrorCode = keyof typeof ERROR_CODES;

/** 业务代码抛出的 API 错误；由 HTTP 层的错误过滤器转成错误信封。 */
export class ApiError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly details?: unknown[],
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "ApiError";
  }

  get status(): number {
    return ERROR_CODES[this.code];
  }
}

/** 错误信封的 body。 */
export function errorBody(
  code: ErrorCode,
  message: string,
  details?: unknown[],
): { error: { code: ErrorCode; message: string; details?: unknown[] } } {
  return { error: { code, message, ...(details !== undefined && { details }) } };
}
