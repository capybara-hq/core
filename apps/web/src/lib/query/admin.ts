import type { QueryClient } from "@tanstack/react-query";
import {
  type AdminOrgFilters,
  type DeploymentSettingsPatch,
  getAccountErasure,
  getAdminAttention,
  getAdminHealth,
  getAdminOverview,
  getAdminUsage,
  getDeploymentSettings,
  getErasureRequest,
  listAdminAccounts,
  listAdminOrgDirectory,
  listAdminOrgs,
  listOrphanCandidates,
  listOutboxDead,
  listPlatformAudit,
  listPlatformAuditActors,
} from "../admin";
import {
  extensionOrgCounts,
  getAdminExtension,
  getChannelSummary,
  getDeleteDataPreflight,
  getE2bTemplate,
  getExtensionConfig,
  getExtensionPermissionReview,
  listAdminExtensions,
  listExtensionOrgOverrides,
} from "../admin-extensions";
import { getPlatformInbox, getPlatformInboxCount } from "../admin-inbox";
import { getAdminIsolation } from "../admin-isolation";
import { getPermissionInventory } from "../admin-permission-inventory";
import { PLATFORM_AUDIT_BLANK, type PlatformAuditFilters } from "../audit-filters";
import { getBrowserKill, listBrowserKills } from "../browser-kill";
import {
  getCatalogItem,
  getCatalogPermissionReview,
  getStagedImport,
  getStagedUpdatePreview,
  type ImportScopeTarget,
  listCatalogItems,
  listDeploymentRequests,
  listMarketplaceEntries,
  listMarketplaces,
  listPendingPlugins,
} from "../catalog";
import { listLoginSources } from "../login-sources";
import { getAdminModels, listAdminPurposes } from "../models";
import { listAdminOrgNetworkAllowances } from "../org-network";
import { type NoFilters, type PagedArgs, pagedArgsOf, pagedUrlOf } from "../paged-url";
import { scopeReviewSearch, type TargetApprovalScope } from "../permission-review";
import { listPlatformIcons } from "../platform-icons";
import { defineQuery } from "./define";
import { keys } from "./keys";

// The admin console's reads (super admins): deployment data, so their keys start with
// `"deployment"` and they are fresh for `deployment` (web query cache spec §5).

const d = () => keys.deployment();

export const e2bTemplateQuery = () =>
  defineQuery({ key: d().e2bTemplate(), fn: getE2bTemplate, freshness: "live" });

export const browserKillsQuery = (plugin: string) =>
  defineQuery({
    key: d().browserKills(plugin),
    fn: () => listBrowserKills(plugin),
    freshness: "live",
  });

export const browserKillQuery = (plugin: string, id: string) =>
  defineQuery({
    key: d().browserKill(plugin, id),
    fn: () => getBrowserKill(plugin, id),
    freshness: "live",
  });

export const permissionInventoryQuery = () =>
  defineQuery({
    key: d().permissionInventory(),
    fn: () => getPermissionInventory(),
    freshness: "live",
  });

/** The overview's numbers (`{ orgs, accounts, attentionTotal }`). */
export const adminOverviewQuery = () =>
  defineQuery({ key: d().adminOverview(), fn: () => getAdminOverview(), freshness: "deployment" });

/**
 * The overview's 待处理 lists (extensions, plugin updates, model providers). Not prefetched: it
 * may wait on a provider's model list, so its section draws its own skeleton.
 */
export const adminAttentionQuery = () =>
  defineQuery({
    key: d().adminAttention(),
    fn: () => getAdminAttention(),
    freshness: "deployment",
  });

/**
 * The dead outbox rows the overview's 待处理 lists with 重试 / 丢弃: under `adminOverview`, so a
 * retry or discard (which invalidates the overview) reads them again. Read only when the attention
 * lists name dead rows.
 */
export const adminOutboxDeadQuery = (after?: string) =>
  defineQuery({
    key: d().adminOutboxDead(after),
    fn: () => listOutboxDead(after),
    freshness: "deployment",
  });

export const adminIsolationQuery = () =>
  defineQuery({ key: d().adminIsolation(), fn: () => getAdminIsolation(), freshness: "live" });

/**
 * The overview's 运行状况 (replicas by role, queues, connections). Moves on its own, so `live`;
 * the section polls it every 30 s while the page shows. Not prefetched: its section draws its
 * own skeleton.
 */
export const adminHealthQuery = () =>
  defineQuery({ key: d().adminHealth(), fn: () => getAdminHealth(), freshness: "live" });

/**
 * The overview's 用量 (runs, tokens and estimated cost per day, the org ranking) in the reader's
 * zone `tz`, which the key holds. Not prefetched: the kernel may take seconds on a cold cache, so
 * its section draws its own skeleton; the header's 近 7 天运行 reads the same query.
 */
export const adminUsageQuery = (tz: string) =>
  defineQuery({ key: d().adminUsage(tz), fn: () => getAdminUsage(tz), freshness: "deployment" });

/**
 * A page of the platform audit log under its filters (table pagination spec §2.3; `usePagedQuery`
 * reads it). Its class is `deployment`; the platform writes the console makes (settings, accounts,
 * marketplaces, plugins and components, extensions, models) list
 * `keys.deployment().platformAuditAll()` in their invalidations, so the log shows the action at
 * once; writes made elsewhere show within 30 s (or as the new-rows line).
 */
export const platformAuditQuery = (args: PagedArgs<PlatformAuditFilters>) =>
  defineQuery({
    key: d().platformAudit(args),
    fn: () => listPlatformAudit(args),
    freshness: "deployment",
  });

/** The first page of the platform's own log, unfiltered (the admin overview's Recent platform operations). */
export const platformAuditFirstPage = (): PagedArgs<PlatformAuditFilters> =>
  pagedArgsOf(pagedUrlOf({}, PLATFORM_AUDIT_BLANK));

export const orphanCandidatesQuery = (page: number) =>
  defineQuery({
    key: d().orphanCandidates(page),
    fn: ({ signal }) => listOrphanCandidates(page, signal),
    freshness: "unclassified",
  });

/** Who acted in the platform's log (`orgId` "") or an org's: the Actor filter's options. */
export const platformAuditActorsQuery = (orgId: string) =>
  defineQuery({
    key: d().platformAuditActors(orgId),
    fn: () => listPlatformAuditActors(orgId),
    freshness: "deployment",
  });

/**
 * The super admin's inbox (`{ items, truncated }`): requests, permission confirmations, failed
 * scope syncs and a migration run that needs a look. Moves on its own (orgs ask, syncs fail).
 */
export const adminInboxQuery = () =>
  defineQuery({ key: d().adminInbox(), fn: () => getPlatformInbox(), freshness: "live" });

/** How many items wait in the super admin's inbox (`{ total }`; the admin sidebar polls it). */
export const adminInboxCountQuery = () =>
  defineQuery({
    key: d().adminInboxCount(),
    fn: () => getPlatformInboxCount(),
    freshness: "live",
  });

/** A page of the accounts by number (`usePagedQuery`; table pagination spec §2.3). */
export const adminAccountsQuery = (args: PagedArgs<NoFilters>) =>
  defineQuery({
    key: d().adminAccounts(args),
    fn: () => listAdminAccounts(args),
    freshness: "deployment",
  });

export const accountErasureQuery = (id: string) =>
  defineQuery({ key: d().accountErasure(id), fn: () => getAccountErasure(id), freshness: "live" });

export const erasureRequestQuery = (id: string) =>
  defineQuery({ key: d().erasureRequest(id), fn: () => getErasureRequest(id), freshness: "live" });

/**
 * The org directory, every live org at once and compact (`{ orgs }`): the org filters, pickers and
 * names outside the orgs table (`listAdminOrgDirectory`).
 */
export const adminOrgsQuery = () =>
  defineQuery({ key: d().adminOrgs(), fn: () => listAdminOrgDirectory(), freshness: "deployment" });

/** A page of the orgs table under its search (`/admin/orgs`, `usePagedQuery`). */
export const adminOrgsPageQuery = (args: PagedArgs<AdminOrgFilters>) =>
  defineQuery({
    key: d().adminOrgsPage(args),
    fn: () => listAdminOrgs(args),
    freshness: "deployment",
  });

/** The uploaded platform icons (`{ icons }`, the app icon section of `/admin/settings`). */
export const platformIconsQuery = () =>
  defineQuery({ key: d().platformIcons(), fn: () => listPlatformIcons(), freshness: "deployment" });

/** The deployment settings (`/admin/settings` and `/admin/orgs` share it). */
export const deploymentSettingsQuery = () =>
  defineQuery({
    key: d().settings(),
    fn: () => getDeploymentSettings(),
    freshness: "deployment",
  });

/**
 * What a deployment settings save changes besides the settings (written from the answer): the
 * models page (its price currency is the deployment's), `/me` when `orgCreation` changes (whether
 * the account may create an org), and the org settings of every org whose overrides it touches
 * (they carry the org's effective sandbox limits). `customConnectors` / `customSkills` reach no
 * cached read: the kernel applies them when a connector or skill is created.
 */
export const settingsChangeKeys = (patch: DeploymentSettingsPatch): (readonly unknown[])[] => {
  const orgIds = new Set([
    ...Object.keys(patch.runConcurrencyOverrides ?? {}),
    ...Object.keys(patch.sandboxLimitOverrides ?? {}),
    ...Object.keys(patch.subagentLimitOverrides ?? {}),
  ]);
  return [
    keys.deployment().adminModels(),
    keys.deployment().platformAuditAll(),
    ...(patch.orgCreation !== undefined ? [keys.account("self").me()] : []),
    // the platform default theme: the themes list marks it (every org's reads: `invalidatePlatformTheme`)
    ...(patch.uiTheme !== undefined ? [keys.deployment().components("theme")] : []),
    ...[...orgIds].map((id) => keys.org(id).orgSettings()),
  ];
};

/** Whether a query key starts with `prefix`. */
const under = (k: readonly unknown[], prefix: readonly unknown[]) =>
  prefix.every((p, i) => k[i] === p);

/** Organization PATCH supplies its own updated settings. Platform changes affect every org. */
export function invalidateDeviceModes(qc: QueryClient, orgId?: string): Promise<void> {
  return qc.invalidateQueries({
    predicate: ({ queryKey: k }) =>
      k[0] === "org" &&
      typeof k[1] === "string" &&
      (orgId === undefined || k[1] === orgId) &&
      ((orgId === undefined && under(k, keys.org(k[1]).orgSettings())) ||
        under(k, keys.org(k[1]).devices()) ||
        under(k, keys.org(k[1]).device(String(k[3]))) ||
        under(k, keys.org(k[1]).orgSecurity()) ||
        under(k, keys.org(k[1]).conversation(String(k[3])).device()) ||
        under(k, keys.org(k[1]).conversation(String(k[3])).permissions())),
  });
}

/** Mark all organizations' settings and their dependent member budget reads stale. */
export function invalidateOrgSettings(qc: QueryClient): Promise<void> {
  return qc.invalidateQueries({
    predicate: ({ queryKey: k }) =>
      k[0] === "org" && typeof k[1] === "string" && under(k, keys.org(k[1]).orgSettings()),
  });
}

/** The providers with their models and the price table. */
export const adminModelsQuery = () =>
  defineQuery({ key: d().adminModels(), fn: () => getAdminModels(), freshness: "deployment" });

/** The purposes' deployment defaults (`{ purposes }`). */
export const adminPurposesQuery = () =>
  defineQuery({
    key: d().adminPurposes(),
    fn: () => listAdminPurposes(),
    freshness: "deployment",
  });

/**
 * What "uninstall and delete data" of `name` would do and what blocks it (the confirmation reads
 * it when it opens; a plugin's delete invalidates the extensions prefix it lives under).
 */
export const adminDeleteDataPreflightQuery = (name: string) =>
  defineQuery({
    key: d().extensionDeleteData(name),
    fn: () => getDeleteDataPreflight(name),
    freshness: "live",
  });

/** The deployment's extensions (`{ extensions, drainSeconds }`). */
export const adminExtensionsQuery = () =>
  defineQuery({
    key: d().extensions(),
    fn: () => listAdminExtensions(),
    freshness: "deployment",
  });

export const adminExtensionOrgCountsQuery = (names: string[]) =>
  defineQuery({
    key: d().extensionOrgCounts(names),
    fn: ({ signal }) => extensionOrgCounts(names, signal),
    freshness: "deployment",
  });

/**
 * The platform's login methods (`identity-source@1` extensions) with their settings: the login
 * methods of `/admin/settings` and an identity source's sign-in section on its extension page.
 */
export const loginSourcesQuery = () =>
  defineQuery({
    key: d().loginSources(),
    fn: () => listLoginSources(),
    freshness: "deployment",
  });

/**
 * What a login method write changes: the methods, the login page's sources (`GET
 * /api/v1/auth/sources`) and the platform audit log.
 */
export const loginSourceChangeKeys = (): (readonly unknown[])[] => [
  d().loginSources(),
  d().authSources(),
  d().platformAuditAll(),
];

/** One extension (the detail page polls it while it converges). */
export const adminExtensionQuery = (name: string) =>
  defineQuery({
    key: d().extension(name),
    fn: () => getAdminExtension(name),
    freshness: "deployment",
  });

/** The revision-bound permission review displayed to a super administrator. */
export const extensionPermissionReviewQuery = (name: string, scope?: TargetApprovalScope) =>
  defineQuery({
    key: d().extensionPermissionReview(name, scopeReviewSearch(scope)),
    fn: () => getExtensionPermissionReview(name, scope),
    freshness: "deployment",
  });

/**
 * What an extension changing in an org (enabled, disabled, configured, installed or upgraded, on
 * the deployment or in the org) changes there besides the org's extensions list: its readiness (a
 * model provider enabled or configured), what the extensions bring (UI, pages, file previewers),
 * the models they provide and the purposes that map to them, the connector kinds, and the default
 * providers of the `org-default` points (their candidates and whether a point has a provider now),
 * the extension tools an agent can select, their defaults in org security settings and the client
 * code the org's pages load.
 */
export const orgExtensionChangeKeys = (orgId: string): (readonly unknown[])[] => {
  const k = keys.org(orgId);
  return [
    k.readiness(),
    k.contributions(),
    k.uiArrangement(),
    k.connectorKinds(),
    k.extensionPages(),
    k.capabilityProviders(),
    k.directoryState(),
    k.automationEventSourceSettings(),
    k.automationEventSources(),
    k.orgFilePreviewers(),
    k.extensionPointDefaults(),
    k.extensionPointsAvailable(),
    k.extensionTools(),
    k.orgSecurity(),
    k.models(),
    k.modelsCatalog(),
    k.orgPurposes(),
    k.purposeAvailability(),
    // the client code the org's pages load (client extensions spec §11)
    k.clientExtensions(),
  ];
};

/**
 * What a change to an extension on the deployment changes besides the extension itself: the
 * overview's count, the permission inventory, the super admin's inbox and its count, and in
 * the current org (the only one cached) its extensions and {@link orgExtensionChangeKeys}.
 */
export const extensionChangeKeys = (orgId: string | null): (readonly unknown[])[] => [
  keys.deployment().capabilityProviders(),
  keys.deployment().permissionInventory(),
  keys.deployment().adminOverview(),
  keys.deployment().adminInbox(),
  keys.deployment().adminInboxCount(),
  keys.deployment().platformAuditAll(),
  ...(orgId === null ? [] : [keys.org(orgId).orgExtensions(), ...orgExtensionChangeKeys(orgId)]),
];

/** One extension's deployment config (the detail page's Config tab). */
export const extensionConfigQuery = (name: string) =>
  defineQuery({
    key: d().extensionConfig(name),
    fn: () => getExtensionConfig(name),
    freshness: "deployment",
  });

/** The orgs holding a copy of one extension's overridable config (the Config tab's list). */
export const extensionOrgOverridesQuery = (name: string) =>
  defineQuery({
    key: d().extensionOrgOverrides(name),
    fn: () => listExtensionOrgOverrides(name).then((r) => r.overrides),
    freshness: "deployment",
  });

/** One extension's channel connections across orgs (the platform tab's 渠道 section). (english-comments-ok: zh UI label) */
export const channelSummaryQuery = (name: string) =>
  defineQuery({
    key: d().channelSummary(name),
    fn: () => getChannelSummary(name),
    freshness: "deployment",
  });

/** The catalog's items (`{ items, nextOffset }`). */
export const catalogItemsQuery = () =>
  defineQuery({ key: d().catalog(), fn: () => listCatalogItems(), freshness: "deployment" });

/** One catalog item with its versions (a 404 is the page's not-found). */
export const catalogItemQuery = (itemId: string) =>
  defineQuery({
    key: d().catalogItem(itemId),
    fn: () => getCatalogItem(itemId),
    freshness: "deployment",
  });

export const catalogPermissionReviewQuery = (itemId: string) =>
  defineQuery({
    key: d().catalogPermissionReview(itemId),
    fn: () => getCatalogPermissionReview(itemId),
    freshness: "deployment",
  });

/** A staged import's review (`plugin.staging_not_found` once expired or confirmed). */
export const stagedImportQuery = (stagingId: string, target?: ImportScopeTarget) =>
  defineQuery({
    key: d().stagedImport(stagingId, target),
    fn: () => getStagedImport(stagingId, target),
    freshness: "deployment",
  });

/**
 * The platform update a staged new version of an installed plugin applies (the 更新到 wizard's
 * update preview; `plugin.upgrade_target_invalid` when it is not installed).
 */
export const stagedUpdatePreviewQuery = (stagingId: string) =>
  defineQuery({
    key: d().stagedUpdatePreview(stagingId),
    fn: () => getStagedUpdatePreview(stagingId),
    freshness: "deployment",
  });

/** The plugins waiting for a permission confirmation (`{ items }`). */
export const pendingPluginsQuery = () =>
  defineQuery({
    key: d().catalogPending(),
    fn: () => listPendingPlugins(),
    freshness: "deployment",
  });

/** The pending catalog requests at the deployment stage (`{ requests }`). */
export const deploymentRequestsQuery = () =>
  defineQuery({
    key: d().catalogRequests(),
    fn: () => listDeploymentRequests(),
    freshness: "deployment",
  });

/** The marketplaces (`{ items, offline }`). */
export const marketplacesQuery = () =>
  defineQuery({ key: d().marketplaces(), fn: () => listMarketplaces(), freshness: "deployment" });

/** The marketplace entries of one source and search (empty: all sources, no search). */
export const marketplaceEntriesQuery = (sourceId: string, q: string) =>
  defineQuery({
    key: d().marketplaceEntries(sourceId, q),
    fn: () =>
      listMarketplaceEntries({
        ...(sourceId !== "" && { sourceId }),
        ...(q !== "" && { q }),
      }),
    freshness: "deployment",
  });

/** One org's internal endpoints for the super admin (the Internal endpoints Sheet on `/admin/orgs`). */
export const adminOrgNetworkAllowancesQuery = (orgId: string) =>
  defineQuery({
    key: d().adminOrgNetworkAllowances(orgId),
    fn: () => listAdminOrgNetworkAllowances(orgId),
    freshness: "deployment",
  });
