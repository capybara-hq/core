import type { QueryClient, UseQueryOptions } from "@tanstack/react-query";
import { ADMIN_ORG_BLANK } from "../admin";
import type { AdminExtension } from "../admin-extensions";
import { ADMIN_AGENT_BLANK, ADMIN_CONNECTOR_BLANK } from "../admin-items";
import { type Agent, type AgentTemplateView, setupReady } from "../agents";
import type { ApiClientError } from "../api";
import { AUDIT_BLANK, PLATFORM_AUDIT_BLANK } from "../audit-filters";
import {
  AUTOMATIONS_VIEW_COOKIE,
  automationsUrlOf,
  dayIn,
  rangeBounds,
} from "../automation-calendar";
import type { CapabilityProviderView } from "../capability-policy";
import { canReadOrgSurface } from "../capability-routes";
import {
  type CatalogItem,
  ownerOrgOf,
  type PlatformUpdatePreview,
  type PluginPrepared,
} from "../catalog";
import type { ChannelConnection } from "../channels";
import {
  maybeOwnTemplate,
  type OrgComponent,
  PLATFORM_COMPONENT_KINDS,
  type PlatformComponent,
  usableRows,
} from "../components";
import { type ConnectorSummary, canManageConnectors, personalConnectors } from "../connectors";
import type { Conversation } from "../conversations";
import { codeParam, defaultDeviceOrg } from "../device-sign-in";
import { chosenDeviceId, type Device, type DeviceList, deviceHasOwner } from "../devices";
import { EVAL_RUNS_PREFIX, type EvalSetDetail } from "../evals";
import { pointsOf } from "../extension-capabilities";
import { labelLocale } from "../extension-label";
import { usageUrl } from "../extension-usage";
import type { OrgExtension } from "../extensions";
import { filesUrlOf, libraryFilterOf } from "../files-url";
import type { InboxItem } from "../inbox";
import { INVITES_PREFIX, MEMBER_BLANK, myRole, type OrgRole, roleAtLeast } from "../members";
import { parseMembersTab } from "../org-capability-tabs";
import { canEditAgent } from "../org-settings";
import { NO_FILTERS, pagedArgsOf, pagedUrlOf } from "../paged-url";
import { targetApprovalScope } from "../permission-review";
import {
  firstPlatformParam,
  PLATFORM_PROVIDER_POINTS,
  platformCapabilitySection,
  platformMarketplaceFilters,
  platformWebTab,
} from "../platform-capability-sections";
import { missingExtensionSources } from "../platform-extension-sources";
import { libraryDraftFileIds } from "../routes";
import type { Me } from "../session";
import {
  parseSkillAddress,
  SKILL_MAIN_FILE,
  type SkillFileList,
  skillFileSourceOnly,
} from "../skills";
import { parseTimeZone, TIME_ZONE_COOKIE } from "../time";
import { TRAJECTORY_BLANK } from "../trajectories";
import type { UiContributionItem, UiLocale } from "../ui";
import { identitiesQuery, preferencesQuery, toolGrantsQuery } from "./account";
import {
  accountErasureQuery,
  adminAccountsQuery,
  adminExtensionOrgCountsQuery,
  adminExtensionQuery,
  adminExtensionsQuery,
  adminInboxQuery,
  adminModelsQuery,
  adminOrgsPageQuery,
  adminOrgsQuery,
  adminOverviewQuery,
  adminPurposesQuery,
  browserKillsQuery,
  catalogItemQuery,
  catalogItemsQuery,
  channelSummaryQuery,
  deploymentRequestsQuery,
  deploymentSettingsQuery,
  e2bTemplateQuery,
  erasureRequestQuery,
  extensionConfigQuery,
  extensionPermissionReviewQuery,
  loginSourcesQuery,
  marketplaceEntriesQuery,
  marketplacesQuery,
  pendingPluginsQuery,
  permissionInventoryQuery,
  platformAuditActorsQuery,
  platformAuditFirstPage,
  platformAuditQuery,
  platformIconsQuery,
  stagedImportQuery,
  stagedUpdatePreviewQuery,
} from "./admin";
import {
  adminAgentQuery,
  adminAgentsQuery,
  adminConnectorQuery,
  adminConnectorsQuery,
} from "./admin-items";
import {
  agentConnectorQueries,
  agentFormQueries,
  agentQuery,
  agentsQuery,
  agentTemplateQuery,
  agentTemplatesQuery,
  agentVersionsQuery,
  availableExtensionPointsQuery,
  extensionToolsQuery,
} from "./agents";
import { platformMetaQuery } from "./app-auth";
import { authSourcesQuery, invitationQuery, pendingBindingQuery } from "./auth";
import {
  acceptanceRulesQuery,
  automationCalendarQuery,
  automationGrantsQuery,
  automationQuery,
  automationRunsQuery,
  automationsPageQuery,
  automationsQuery,
  automationTargetsQuery,
  chatTargetsQuery,
  conversationAutomationsQuery,
  grantableToolsQuery,
} from "./automations";
import {
  platformCapabilityQuery,
  platformPointDefaultsQuery,
  platformStorageQuery,
} from "./capability-admin";
import {
  orgContextProvidersQuery,
  orgDirectories,
  orgTriggerSourceSettingsQuery,
} from "./capability-org";
import { orgCatalogItemQuery, orgCatalogQuery, orgMarketplaceEntriesQuery } from "./catalog";
import {
  channelQuery,
  channelSchemaQuery,
  channelsQuery,
  orgExtensionOverridesQuery,
  orgExtensionsQuery,
} from "./channels";
import { adminComponentsQuery, componentVersionsQuery, orgComponentsQuery } from "./components";
import {
  allModelsQuery,
  attachmentLimitsQuery,
  connectorKindsQuery,
  connectorQuery,
  connectorsQuery,
  contributionsQuery,
  conversationDeviceQuery,
  conversationFollowUps,
  conversationQuery,
  type EventWindow,
  eventsQuery,
  filesQuery,
  modelsQuery,
  queueQuery,
} from "./conversation";
import { deviceProvidersQuery, pendingDeviceQuery } from "./device-sign-in";
import { devicePrivateHostsQuery, deviceProjectsQuery, deviceQuery, devicesQuery } from "./devices";
import { directoryStateQuery, platformDirectoryOrgsQuery } from "./directory";
import {
  type EvalRunState,
  evalCaseQuery,
  evalResultsQuery,
  evalRunQuery,
  evalRunsQuery,
  evalSetQuery,
  evalSetsQuery,
} from "./evals";
import { extensionUsageQuery } from "./extension-usage";
import { setupRequestQuery } from "./from-template";
import { inboxQuery, skillChangeQuery } from "./inbox";
import { libraryFileQuery, libraryFilesQuery, libraryUsageQuery } from "./library";
import { membersPageQuery, membersQuery } from "./members";
import {
  activeGrant,
  delegationsQuery,
  type Grant,
  hostDecisionsQuery,
  type Machine,
  machineQuery,
} from "./owner";
import { permissionPreviewQuery } from "./permissions";
import { pushPreferencesQuery, pushRegistrationsQuery } from "./push";
import {
  extensionPointDefaultsQuery,
  invitationsQuery,
  modelsCatalogQuery,
  orgAuditActorsQuery,
  orgAuditQuery,
  orgFilePreviewersQuery,
  orgNetworkAllowancesQuery,
  orgPurposesQuery,
  orgSecurityQuery,
  orgSettingsQuery,
  pluginInstallsQuery,
  serviceTokensQuery,
} from "./settings";
import { deploymentGuidesQuery, memberGuideQuery, setupGuideQuery } from "./setup";
import { deploymentCheckStatesQuery, setupCheckStatesQuery } from "./setup-checks";
import { orgSharesQuery, shareMetaQuery } from "./shares";
import {
  conversationGroupsQuery,
  conversationListQuery,
  extensionPagesQuery,
  maybeMeQuery,
  readinessQuery,
} from "./shell";
import { skillFilePreviewersQuery, skillFilesQuery, skillQuery, skillsQuery } from "./skills";
import { conversationTargetsQuery } from "./targets";
import { orgThemesQuery, platformThemeQuery } from "./themes";
import { trajectoriesQuery, trajectoryQuery } from "./trajectories";
import {
  adminUiArrangementQuery,
  adminUiContributionsQuery,
  uiArrangementQuery,
  uiViewQuery,
} from "./ui";

/** What a route's queries are built from. */
export interface RouteCtx {
  /** The dynamic segments, decoded (`[...rest]` joined with `/`). */
  params: Record<string, string>;
  search: URLSearchParams;
  /** `null` on the public (auth) pages, which read no session first. */
  me: Me | null;
  /** The current org; `null` without one. */
  orgId: string | null;
  /** The page's UI locale (reads that render text in it, such as an extension view). */
  locale: UiLocale;
  /** A cookie of the document request (the viewer's zone `cb-tz`, a remembered view). */
  cookie: (name: string) => string | undefined;
  /** The request's time (ms): what "today" is for a read keyed by days. */
  now: number;
}

/**
 * One page of the app: the queries its first paint needs (web query cache spec §3.1). The layout
 * prefetches them on a document request; the page's view reads them by the same options.
 */
export interface RouteEntry {
  /** The app-dir form without the route group: `/chat/[conversationId]`, `/[...rest]`. */
  pattern: string;
  queries(ctx: RouteCtx): UseQueryOptions<unknown, ApiClientError>[];
  /**
   * Reads that need the first wave's answers; run after it. It only prefetches (through `qc`) and
   * must not rely on throwing: `prefetchRoute` swallows a rejection, and what it started stays in
   * the cache as it is.
   */
  then?(ctx: RouteCtx, qc: QueryClient): Promise<void>;
  /** Why the entry prefetches nothing. */
  none?: string;
  /**
   * A management page that is handed off in the native touch shell (mobile touch plan Task 29): the shell shows
   * "Manage this on a computer" in its place. Set from {@link DESKTOP_ONLY_PREFIXES}; presentation only, the
   * kernel still decides access. `"orgAdmins"`: only for an org admin, who manages there; a member
   * reads the page on touch ({@link MEMBER_READABLE_ON_TOUCH}, decided by {@link desktopOnlyFor}).
   */
  desktopOnly?: boolean | "orgAdmins";
}

/**
 * A query of any data type as a route entry lists it (the options are not assignable to
 * `UseQueryOptions<unknown>` as they are: their callbacks take `T`).
 */
const q = <T>(o: UseQueryOptions<T, ApiClientError>) =>
  o as unknown as UseQueryOptions<unknown, ApiClientError>;

/** Whether the session's role in its current org reaches `min` (a page gated below it reads nothing). */
const atLeast = (me: Me | null, min: OrgRole): boolean =>
  me !== null && roleAtLeast(myRole(me), min);

/** Whether the session is a super admin's (the admin console reads nothing for anyone else). */
const superAdmin = (me: Me | null): boolean => me?.account.isSuperAdmin === true;

/** The admin plugin head's counts: pending plugins, requests and revision reviews. */
const pluginsHead = () => [
  q(pendingPluginsQuery()),
  q(deploymentRequestsQuery()),
  q(permissionInventoryQuery()),
];

// The sidebar's groups name the agent most recently talked to (the shell reads them too).
const newConversationQueries: RouteEntry["queries"] = ({ orgId }) =>
  orgId === null ? [] : [q(conversationGroupsQuery(orgId))];

// The composer reads wait for the shell's readiness and are made only for a ready org.
async function prefetchNewConversation(
  qc: QueryClient,
  orgId: string | null,
  fileIds: readonly string[],
): Promise<void> {
  if (orgId === null) return;
  const readiness = await qc.fetchQuery({ ...readinessQuery(orgId), retry: false });
  if (!setupReady(readiness)) return;
  await Promise.all(
    [
      q(agentsQuery(orgId)),
      q(modelsQuery(orgId)),
      q(attachmentLimitsQuery(orgId)),
      q(devicesQuery(orgId)),
      q(conversationTargetsQuery(orgId)),
      ...fileIds.map((id) => q(libraryFileQuery(orgId, id))),
    ].map((o) => qc.prefetchQuery({ ...o, retry: false })),
  );
  // the projects of the device the composer starts on (its device picker binds one)
  const devices = qc.getQueryData<DeviceList>(devicesQuery(orgId).queryKey);
  const deviceId = devices === undefined ? undefined : chosenDeviceId(devices);
  if (deviceId === undefined) {
    await qc.prefetchQuery({ ...q(orgSettingsQuery(orgId)), retry: false });
    return;
  }
  await qc.prefetchQuery({ ...q(deviceProjectsQuery(orgId, deviceId)), retry: false });
  // The initial project is free mode, exactly as the composer starts; no device is provisioned.
  await qc.prefetchQuery({ ...q(permissionPreviewQuery(orgId, deviceId)), retry: false });
}

/**
 * What an extension's org extension page reads: the org configuration (only an available extension
 * with overridable fields has one) and its capability sections' state: this org's channel
 * connections and agents (a channel), the login page's sources (an identity source) and the
 * directory sync state of a running directory.
 */
async function prefetchOrgExtensionTab(qc: QueryClient, orgId: string, ext: OrgExtension) {
  const has = (point: string) => ext.provides.some((p) => p.split("@")[0] === point);
  const running = ext.available !== false && ext.enabled;
  await Promise.all(
    [
      ...(ext.available === false || ext.overrideState === undefined || ext.overrideState === "none"
        ? []
        : [q(orgExtensionOverridesQuery(orgId, ext.plugin))]),
      ...(has("channel") ? [q(channelsQuery(orgId)), q(agentsQuery(orgId))] : []),
      ...(has("identity-source") ? [q(authSourcesQuery())] : []),
      ...(has("directory") && running ? [q(directoryStateQuery(orgId, ext.plugin))] : []),
    ].map((o) => qc.prefetchQuery({ ...o, retry: false })),
  );
}

/**
 * What a member's extension page reads (plugin package and extension spec §1 "Members"): only
 * member routes. A channel: this org's connections (`channels.connect`), the agents' names
 * (`agents.use`) and the org's settings (`org.read`: whether members may connect channels); an
 * identity source: the sign-in page's sources (public). Never the org configuration
 * (`org.extensions.manage`) or the directory sync state (`org.members.manage`).
 */
async function prefetchMemberExtensionTab(qc: QueryClient, orgId: string, ext: OrgExtension) {
  const has = (point: string) => ext.provides.some((p) => p.split("@")[0] === point);
  await Promise.all(
    [
      ...(has("channel")
        ? [q(channelsQuery(orgId)), q(agentsQuery(orgId)), q(orgSettingsQuery(orgId))]
        : []),
      ...(has("identity-source") ? [q(authSourcesQuery())] : []),
    ].map((o) => qc.prefetchQuery({ ...o, retry: false })),
  );
}

/**
 * What the platform extension page reads besides the extensions and the configuration: the
 * extension's org counts (its running state), browser kills, the login methods for an identity
 * source, its platform setup guides with cached check states, and for client code the settings
 * (whether it is stopped) and the orgs its reports name.
 */
async function prefetchPlatformExtensionTab(
  qc: QueryClient,
  ext: AdminExtension,
  locale: string,
): Promise<void> {
  const name = ext.name;
  const guidesQuery = deploymentGuidesQuery(name, labelLocale(locale));
  await Promise.all([
    qc.prefetchQuery({ ...adminExtensionOrgCountsQuery([name]), retry: false }),
    ...(name === "device-e2b" ? [qc.prefetchQuery({ ...e2bTemplateQuery(), retry: false })] : []),
    qc.prefetchQuery({ ...browserKillsQuery(name), retry: false }),
    // the revision's grant state: the callout leading to the confirm page (#1512)
    qc.prefetchQuery({ ...permissionInventoryQuery(), retry: false }),
    ...(pointsOf(ext.permissions).includes("identity-source")
      ? [qc.prefetchQuery({ ...loginSourcesQuery(), retry: false })]
      : []),
    // the capability sections' state: channel connections across orgs, every org's directory sync
    ...(ext.provides.some((p) => p.startsWith("channel@"))
      ? [qc.prefetchQuery({ ...channelSummaryQuery(name), retry: false })]
      : []),
    ...(ext.provides.some((p) => p.startsWith("directory@"))
      ? [qc.prefetchQuery({ ...platformDirectoryOrgsQuery(name), retry: false })]
      : []),
    qc
      .prefetchQuery({ ...guidesQuery, retry: false })
      .then(() =>
        Promise.all(
          (qc.getQueryData<{ id: string }[]>(guidesQuery.queryKey) ?? []).map((g) =>
            qc.prefetchQuery({ ...deploymentCheckStatesQuery(name, g.id), retry: false }),
          ),
        ),
      ),
    ...(ext.client == null
      ? []
      : [
          qc.prefetchQuery({ ...deploymentSettingsQuery(), retry: false }),
          ...((ext.clientReports ?? []).some((r) => r.orgId !== null)
            ? [qc.prefetchQuery({ ...adminOrgsQuery(), retry: false })]
            : []),
        ]),
  ]);
}

/**
 * Every `page.tsx` under `app/(app)` and `app/(auth)`, one entry each (a test walks the app dir).
 * Patterns are string literals: the query checks read them statically.
 */
function platformModelCapabilityQueries(search: URLSearchParams) {
  return [
    q(adminModelsQuery()),
    q(adminPurposesQuery()),
    q(adminExtensionsQuery()),
    ...(search.get("tab") === "purposes"
      ? []
      : [q(platformCapabilityQuery("model-provider")), q(marketplaceEntriesQuery("", ""))]),
  ];
}

const ROUTE_TABLE: readonly RouteEntry[] = [
  {
    pattern: "/account/connections",
    queries: ({ orgId }) => (orgId === null ? [] : [q(connectorsQuery(orgId))]),
    // The list names the personal connectors: their details (this person's credential status).
    // biome-ignore lint/suspicious/noThenProperty: RouteEntry's `then` step (controller ruling)
    then: async ({ orgId, locale }, qc) => {
      if (orgId === null) return;
      const list = qc.getQueryData<{ connectors: ConnectorSummary[] }>(
        connectorsQuery(orgId).queryKey,
      );
      if (list === undefined) return;
      const personal = personalConnectors(list.connectors);
      await Promise.all([
        ...personal.map((a) => qc.prefetchQuery({ ...connectorQuery(orgId, a.id), retry: false })),
        // and their templates' member guides (whether 如何连接 shows)
        ...personal
          .filter((a) => a.setupGuide)
          .map((a) =>
            qc.prefetchQuery({
              ...memberGuideQuery(orgId, a, labelLocale(locale)),
              retry: false,
            }),
          ),
      ]);
    },
  },
  {
    pattern: "/account/grants",
    queries: ({ orgId }) => (orgId === null ? [] : [q(toolGrantsQuery(orgId))]),
  },
  {
    pattern: "/account/identities",
    // No org needed: my identities with their capabilities and the methods I can link.
    queries: ({ me }) => (me === null ? [] : [q(identitiesQuery(me.account.id))]),
  },
  {
    pattern: "/account/notifications",
    // No org needed: my registrations and the four switches.
    queries: ({ me }) =>
      me === null
        ? []
        : [q(pushRegistrationsQuery(me.account.id)), q(pushPreferencesQuery(me.account.id))],
  },
  {
    pattern: "/account/shares",
    // Every role, guests too (sharing needs `agents.use`, which guests hold): the person's own
    // shares; the nav offers the page to everyone.
    queries: ({ orgId, me }) =>
      orgId === null || !atLeast(me, "guest") ? [] : [q(orgSharesQuery(orgId, "mine"))],
  },
  {
    // Nothing to read: `me` (the layout's) holds the name and the avatar.
    pattern: "/account/profile",
    // No org needed: me (the shell's), and the sign-in sources that name an SSO avatar's origin.
    queries: ({ me }) => (me === null ? [] : [q(authSourcesQuery())]),
  },
  {
    pattern: "/account/preferences",
    // No org needed: my preferences; with an org, its themes (appearance: the cards or the lock) and,
    // for a member, its settings (the idle compaction switch reads the org's own).
    queries: ({ me, orgId }) =>
      me === null
        ? []
        : [
            q(preferencesQuery(me.account.id)),
            ...(orgId === null ? [] : [q(orgThemesQuery(orgId)), q(platformThemeQuery())]),
            ...(orgId === null || !atLeast(me, "member") ? [] : [q(orgSettingsQuery(orgId))]),
          ],
  },
  {
    pattern: "/admin",
    // Super admins (no org needed): the numbers, the inbox (待处理's counts by type) and the
    // newest platform audit events, all PG reads. The other 待处理 lists are not prefetched: they
    // may wait on a provider's model list; nor is 运行状况 (Redis and PG counts, polled): each
    // section draws its own skeleton.
    queries: ({ me }) =>
      superAdmin(me)
        ? [
            q(adminOverviewQuery()),
            q(adminInboxQuery()),
            q(platformAuditQuery(platformAuditFirstPage())),
          ]
        : [],
  },
  {
    pattern: "/admin/capacity",
    queries: ({ me, search, now }) => {
      if (!superAdmin(me)) return [];
      const url = usageUrl(search, now);
      return [
        q(adminOrgsQuery()),
        ...(url.filters.orgId && url.filters.to ? [q(extensionUsageQuery(pagedArgsOf(url)))] : []),
      ];
    },
  },
  {
    pattern: "/admin/usage",
    none: "Usage is requested in the browser's time zone after hydration.",
    queries: () => [],
  },
  {
    pattern: "/admin/audit",
    // Super admins: the address's page of the platform log (or an org's) under its filters, the
    // actors of that log and the orgs (the Actor and Org filters' options), so the filter bar
    // names its values on the first paint.
    queries: ({ me, search }) => {
      if (!superAdmin(me)) return [];
      const u = pagedUrlOf(search, PLATFORM_AUDIT_BLANK);
      return [
        q(platformAuditQuery(pagedArgsOf(u))),
        q(platformAuditActorsQuery(u.filters.orgId)),
        q(adminOrgsQuery()),
      ];
    },
  },
  {
    pattern: "/admin/accounts",
    queries: ({ me, search }) => {
      if (!superAdmin(me)) return [];
      const receipt = search.get("erasure");
      // the address's page of the accounts (`?page=&size=`)
      return [
        q(adminAccountsQuery(pagedArgsOf(pagedUrlOf(search, NO_FILTERS)))),
        ...(receipt ? [q(accountErasureQuery(receipt))] : []),
      ];
    },
  },
  {
    pattern: "/admin/erasure-requests/[workId]",
    queries: ({ me, params }) =>
      superAdmin(me) && params.workId !== undefined ? [q(erasureRequestQuery(params.workId))] : [],
  },
  {
    pattern: "/admin/p/[plugin]/[id]",
    // Super admins: the platform's UI contributions, then the page's view when it is a schema view
    // (an embed's token handshake stays in the browser).
    queries: ({ me }) => (superAdmin(me) ? [q(adminUiContributionsQuery())] : []),
    // biome-ignore lint/suspicious/noThenProperty: RouteEntry's `then` step (controller ruling)
    then: async ({ me, params, locale }, qc) => {
      const { plugin, id } = params;
      if (!superAdmin(me) || plugin === undefined || id === undefined) return;
      const items = qc.getQueryData<UiContributionItem[]>(adminUiContributionsQuery().queryKey);
      const page = items?.find(
        (c) => c.plugin === plugin && c.id === id && c.slot === "platform.page",
      );
      // not listed: the platform arrangement may hide it (the direct URL still renders)
      if (items !== undefined && page === undefined) {
        await qc.prefetchQuery({ ...adminUiArrangementQuery(), retry: false });
        return;
      }
      if (page?.kind !== "view") return;
      await qc.prefetchQuery({ ...uiViewQuery(null, { plugin, id }, { locale }), retry: false });
    },
  },
  {
    pattern: "/admin/inbox",
    // Super admins (no org needed): what waits on the platform.
    queries: ({ me }) => (superAdmin(me) ? [q(adminInboxQuery())] : []),
  },
  {
    pattern: "/admin/capabilities",
    queries: ({ me, search }) => (superAdmin(me) ? platformModelCapabilityQueries(search) : []),
  },
  {
    pattern: "/admin/capabilities/models/[plugin]",
    queries: ({ me }) =>
      superAdmin(me)
        ? [q(adminModelsQuery()), q(adminExtensionsQuery()), q(adminPurposesQuery())]
        : [],
  },
  {
    pattern: "/admin/capabilities/[section]",
    queries: ({ me, params, search }) => {
      const section = platformCapabilitySection(params.section);
      if (!superAdmin(me) || section === undefined) return [];
      if (section === "models") return platformModelCapabilityQueries(search);
      if (section === "loginMethods") return [q(loginSourcesQuery())];
      if (section === "webTools")
        return [
          q(
            platformCapabilityQuery(
              platformWebTab(firstPlatformParam(search, "tab")) === "fetch"
                ? "web-fetch"
                : "web-search",
            ),
          ),
          q(platformPointDefaultsQuery()),
          q(adminExtensionsQuery()),
        ];
      return [
        q(platformCapabilityQuery(PLATFORM_PROVIDER_POINTS[section])),
        q(adminExtensionsQuery()),
      ];
    },
    // biome-ignore lint/suspicious/noThenProperty: RouteEntry's dependent prefetch step
    then: async ({ me, params }, qc) => {
      if (!superAdmin(me)) return;
      const section = platformCapabilitySection(params.section);
      if (section !== "channels" && section !== "directory") return;
      const point = PLATFORM_PROVIDER_POINTS[section];
      const read = (extension: string) =>
        section === "channels"
          ? q(channelSummaryQuery(extension))
          : q(platformDirectoryOrgsQuery(extension));
      const providers =
        qc.getQueryData<{ providers: CapabilityProviderView[] }>(
          platformCapabilityQuery(point).queryKey,
        )?.providers ?? [];
      await Promise.all(
        providers.map(({ extension }) => qc.prefetchQuery({ ...read(extension), retry: false })),
      );
    },
  },
  {
    pattern: "/admin/marketplace",
    queries: ({ me, search }) => {
      if (!superAdmin(me)) return [];
      const { sourceId, q: searchText } = platformMarketplaceFilters(search);
      return [q(marketplaceEntriesQuery(sourceId, searchText)), q(marketplacesQuery())];
    },
  },
  {
    pattern: "/admin/marketplace/sources",
    queries: ({ me }) => (superAdmin(me) ? [q(marketplacesQuery())] : []),
  },
  {
    pattern: "/admin/plugins/extensions",
    queries: ({ me }) =>
      superAdmin(me) ? [q(adminExtensionsQuery()), q(catalogItemsQuery())] : [],
    // biome-ignore lint/suspicious/noThenProperty: The package IDs come from the extension result.
    then: async ({ me }, qc) => {
      if (!superAdmin(me)) return;
      const extensions =
        qc.getQueryData<{ extensions: AdminExtension[] }>(adminExtensionsQuery().queryKey)
          ?.extensions ?? [];
      const items =
        qc.getQueryData<{ items: CatalogItem[] }>(catalogItemsQuery().queryKey)?.items ?? [];
      const missing = missingExtensionSources(extensions, items);
      for (let at = 0; at < missing.length; at += 8) {
        await Promise.all(
          missing
            .slice(at, at + 8)
            .map((id) => qc.prefetchQuery({ ...catalogItemQuery(id), retry: false })),
        );
      }
    },
  },
  {
    pattern: "/admin/push",
    queries: ({ me }) =>
      superAdmin(me)
        ? [q(platformCapabilityQuery("push-provider")), q(adminExtensionsQuery())]
        : [],
  },
  {
    pattern: "/admin/storage",
    queries: ({ me }) =>
      superAdmin(me) ? [q(platformStorageQuery()), q(adminExtensionsQuery())] : [],
  },
  {
    pattern: "/admin/orgs",
    // The address's page of the orgs under its search (`?page=&size=&q=`) and the deployment
    // settings (their overrides).
    queries: ({ me, search }) =>
      superAdmin(me)
        ? [
            q(adminOrgsPageQuery(pagedArgsOf(pagedUrlOf(search, ADMIN_ORG_BLANK)))),
            q(deploymentSettingsQuery()),
          ]
        : [],
  },
  {
    pattern: "/admin/skills",
    // The platform skills and the orgs that name their named scopes (a section).
    queries: ({ me }) =>
      superAdmin(me) ? [q(adminComponentsQuery("skill")), q(adminOrgsQuery())] : [],
  },
  {
    pattern: "/admin/skills/[id]",
    // The skills (the component is one of them), its versions and the orgs (its scope, the dialog).
    queries: ({ me, params }) =>
      superAdmin(me) && params.id !== undefined
        ? [
            q(adminComponentsQuery("skill")),
            q(componentVersionsQuery("skill", params.id)),
            q(adminOrgsQuery()),
          ]
        : [],
  },
  {
    pattern: "/admin/themes",
    // The themes, the orgs (named scopes) and the settings (which one is the platform default).
    queries: ({ me }) =>
      superAdmin(me)
        ? [q(adminComponentsQuery("theme")), q(adminOrgsQuery()), q(deploymentSettingsQuery())]
        : [],
  },
  {
    pattern: "/admin/themes/[id]",
    queries: ({ me, params }) =>
      superAdmin(me) && params.id !== undefined
        ? [
            q(adminComponentsQuery("theme")),
            q(componentVersionsQuery("theme", params.id)),
            q(adminOrgsQuery()),
            q(deploymentSettingsQuery()),
          ]
        : [],
  },
  {
    pattern: "/admin/connectors",
    // Super admins: the address's page of every org's connectors under its filters
    // (`?page=&size=&orgId=&status=&q=`), and the orgs (the org filter).
    queries: ({ me, search }) =>
      superAdmin(me)
        ? [
            q(adminConnectorsQuery(pagedArgsOf(pagedUrlOf(search, ADMIN_CONNECTOR_BLANK)))),
            q(adminOrgsQuery()),
          ]
        : [],
  },
  {
    pattern: "/admin/connectors/[id]",
    queries: ({ me, params }) =>
      superAdmin(me) && params.id !== undefined ? [q(adminConnectorQuery(params.id))] : [],
  },
  {
    pattern: "/admin/connectors/templates",
    queries: ({ me }) =>
      superAdmin(me) ? [q(adminComponentsQuery("connector_template")), q(adminOrgsQuery())] : [],
  },
  {
    pattern: "/admin/connectors/templates/[id]",
    queries: ({ me, params }) =>
      superAdmin(me) && params.id !== undefined
        ? [
            q(adminComponentsQuery("connector_template")),
            q(componentVersionsQuery("connector_template", params.id)),
            q(adminOrgsQuery()),
          ]
        : [],
    // Its item names the template's setup guide (the 接入指南 tab).
    // biome-ignore lint/suspicious/noThenProperty: RouteEntry's `then` step (controller ruling)
    then: async ({ me, params }, qc) => {
      if (!superAdmin(me) || params.id === undefined) return;
      const list = qc.getQueryData<{ components: PlatformComponent[] }>(
        adminComponentsQuery("connector_template").queryKey,
      );
      const itemId = list?.components.find((c) => c.id === params.id)?.itemId;
      if (itemId == null) return;
      await qc.prefetchQuery({ ...catalogItemQuery(itemId), retry: false });
    },
  },
  {
    pattern: "/admin/agents",
    // Super admins: the address's page of every org's agents under its filters
    // (`?page=&size=&orgId=&q=`), and the orgs (the org filter).
    queries: ({ me, search }) =>
      superAdmin(me)
        ? [
            q(adminAgentsQuery(pagedArgsOf(pagedUrlOf(search, ADMIN_AGENT_BLANK)))),
            q(adminOrgsQuery()),
          ]
        : [],
  },
  {
    pattern: "/admin/agents/[id]",
    queries: ({ me, params }) =>
      superAdmin(me) && params.id !== undefined ? [q(adminAgentQuery(params.id))] : [],
  },
  {
    pattern: "/admin/agents/templates",
    queries: ({ me }) =>
      superAdmin(me) ? [q(adminComponentsQuery("agent_template")), q(adminOrgsQuery())] : [],
  },
  {
    pattern: "/admin/agents/templates/[id]",
    queries: ({ me, params }) =>
      superAdmin(me) && params.id !== undefined
        ? [
            q(adminComponentsQuery("agent_template")),
            q(componentVersionsQuery("agent_template", params.id)),
            q(adminOrgsQuery()),
          ]
        : [],
  },
  {
    pattern: "/admin/plugins",
    // The items, the head's counts, the deployment's extensions (each
    // plugin's extension state, the Deployment extensions block), and the marketplaces and orgs
    // that name the rows' sources and named scopes (sections).
    queries: ({ me }) =>
      superAdmin(me)
        ? [
            q(catalogItemsQuery()),
            ...pluginsHead(),
            q(adminExtensionsQuery()),
            q(marketplacesQuery()),
            q(adminOrgsQuery()),
          ]
        : [],
  },
  {
    pattern: "/admin/plugins/extensions/[name]/permissions",
    queries: ({ me, params, search }) =>
      superAdmin(me) && params.name !== undefined
        ? [
            q(extensionPermissionReviewQuery(params.name, targetApprovalScope(search))),
            q(adminExtensionQuery(params.name)),
          ]
        : [],
  },
  {
    pattern: "/admin/plugins/extensions/[name]",
    // An extension's page (every extension, whatever plugin ships it): the deployment's extensions
    // (it is found in them) and its deployment configuration, then what its sections show.
    queries: ({ me, params }) =>
      superAdmin(me) && params.name !== undefined
        ? [q(adminExtensionsQuery()), q(extensionConfigQuery(params.name))]
        : [],
    // biome-ignore lint/suspicious/noThenProperty: RouteEntry's `then` step (controller ruling)
    then: async ({ me, params, locale }, qc) => {
      if (!superAdmin(me) || params.name === undefined) return;
      const name = params.name;
      const ext = qc
        .getQueryData<{ extensions: AdminExtension[] }>(adminExtensionsQuery().queryKey)
        ?.extensions.find((e) => e.name === name);
      if (ext === undefined) return;
      await Promise.all([
        prefetchPlatformExtensionTab(qc, ext, locale),
        // the package it ships in: the nameplate's line
        ...(ext.canonicalItemId == null
          ? []
          : [qc.prefetchQuery({ ...catalogItemQuery(ext.canonicalItemId), retry: false })]),
      ]);
    },
  },
  {
    pattern: "/admin/plugins/[itemId]",
    // The item, the marketplaces (its source), the catalog (its dependencies, the head's count),
    // the orgs (its named scope, the scope dialog), the platform components (the contents'
    // names, descriptions, scopes and links) and the deployment's extensions (the extension row's
    // state and link, the shared-extension link); `?tab=permissions` also the permission
    // inventory (each revision's grant). The extension's own reads belong to its page.
    queries: ({ me, params, search }) =>
      superAdmin(me) && params.itemId !== undefined
        ? [
            q(catalogItemQuery(params.itemId)),
            q(marketplacesQuery()),
            q(catalogItemsQuery()),
            q(adminOrgsQuery()),
            ...PLATFORM_COMPONENT_KINDS.map((kind) => q(adminComponentsQuery(kind))),
            q(adminExtensionsQuery()),
            ...(search.get("tab") === "permissions" ? [q(permissionInventoryQuery())] : []),
          ]
        : [],
  },
  {
    pattern: "/admin/plugins/import",
    // `?staging=<id>`: the staged import's review, the pending requests (a staging prepared for
    // an org's request defaults to that org), the orgs (the scope) and the catalog (an installed
    // plugin is updated, not installed); no staging: the source step reads nothing.
    queries: ({ me, search }) => {
      const staging = search.get("staging") ?? "";
      return superAdmin(me) && staging !== ""
        ? [
            q(stagedImportQuery(staging)),
            q(deploymentRequestsQuery()),
            q(adminOrgsQuery()),
            q(catalogItemsQuery()),
          ]
        : [];
    },
    // An installed plugin's review is the update's: its preview marks the rows and fills the
    // impact section.
    // biome-ignore lint/suspicious/noThenProperty: RouteEntry's `then` step (controller ruling)
    then: async ({ me, search }, qc) => {
      const staging = search.get("staging") ?? "";
      if (!superAdmin(me) || staging === "") return;
      const name = qc.getQueryData<PluginPrepared>(stagedImportQuery(staging).queryKey)?.review
        .name;
      const items = qc.getQueryData<{ items: CatalogItem[] }>(catalogItemsQuery().queryKey)?.items;
      if (name === undefined || !items?.some((i) => i.name === name && ownerOrgOf(i) === null))
        return;
      await qc.prefetchQuery({ ...stagedUpdatePreviewQuery(staging), retry: false });
      // the themes it removes are named from the platform's themes
      const preview = qc.getQueryData<PlatformUpdatePreview>(
        stagedUpdatePreviewQuery(staging).queryKey,
      );
      if (preview?.themes !== undefined && preview.themes.length > 0)
        await qc.prefetchQuery({ ...adminComponentsQuery("theme"), retry: false });
    },
  },
  {
    pattern: "/admin/plugins/pending",
    // The plugins waiting for a confirmation and the requests (the page and the head's counts),
    // the items, revision inventory and installed extensions for review links.
    queries: ({ me }) =>
      superAdmin(me) ? [...pluginsHead(), q(catalogItemsQuery()), q(adminExtensionsQuery())] : [],
  },
  {
    pattern: "/admin/plugins/inventory",
    queries: ({ me }) => (superAdmin(me) ? [...pluginsHead(), q(catalogItemsQuery())] : []),
  },
  {
    pattern: "/admin/settings",
    // The settings, the themes (the appearance section's eligible ones, with their names and
    // swatches), the uploaded platform icons and the platform default theme (the app icon section
    // previews its app icons), the platform arrangement, and the extensions with client code.
    queries: ({ me }) =>
      superAdmin(me)
        ? [
            q(deploymentSettingsQuery()),
            q(adminComponentsQuery("theme")),
            q(platformIconsQuery()),
            q(platformThemeQuery()),
            q(adminUiArrangementQuery()),
            q(adminExtensionsQuery()),
          ]
        : [],
  },
  {
    pattern: "/agents",
    // Both tabs paint at once (ruling P4-14; the head counts both): the agents, and for members up
    // the members (the cards' owner names), the usable templates and the platform ones offered to
    // the org (a section). Guests get the agents only (no tabs).
    queries: ({ orgId, me }) =>
      orgId === null
        ? []
        : [
            q(agentsQuery(orgId)),
            ...(atLeast(me, "member")
              ? [
                  q(membersQuery(orgId)),
                  q(agentTemplatesQuery(orgId)),
                  q(orgComponentsQuery(orgId, { kind: "agent_template" })),
                ]
              : []),
          ],
    // Org admins: the detail of each template that may be the org's own (its 编辑 / 可共享 /
    // 删除 depend on `owned` and `shareable`), so the cards' menus paint complete
    // biome-ignore lint/suspicious/noThenProperty: RouteEntry's `then` step (controller ruling)
    then: async ({ orgId, me }, qc) => {
      if (orgId === null || !atLeast(me, "admin")) return;
      const templates = qc.getQueryData<{ templates: AgentTemplateView[] }>(
        agentTemplatesQuery(orgId).queryKey,
      );
      if (templates === undefined) return;
      const offered = qc.getQueryData<{ components: OrgComponent[] }>(
        orgComponentsQuery(orgId, { kind: "agent_template" }).queryKey,
      );
      const ids = usableRows(templates.templates, offered?.components)
        .filter((r) => maybeOwnTemplate(r, orgId))
        .flatMap((r) => (r.item !== undefined ? [r.item.id] : []));
      await Promise.all(ids.map((id) => qc.prefetchQuery(agentTemplateQuery(orgId, id))));
    },
  },
  {
    pattern: "/agents/[id]",
    queries: ({ orgId, params }) =>
      orgId === null || params.id === undefined
        ? []
        : [q(agentQuery(orgId, params.id)), q(contributionsQuery(orgId))],
    // A viewer who may change the agent also gets every section's reads (whichever `?s=` opens,
    // so a section switch paints at once): the form's reads, the tools of the connectors it uses,
    // the channel connections and the attachment limits (Basics: whether uploads are on); anyone
    // else the read-only sections (the agent only).
    // biome-ignore lint/suspicious/noThenProperty: RouteEntry's `then` step (controller ruling)
    then: async ({ orgId, params, me }, qc) => {
      const id = params.id;
      if (orgId === null || id === undefined || me === null) return;
      const agent = qc.getQueryData<Agent>(agentQuery(orgId, id).queryKey);
      if (agent === undefined || !canEditAgent(me, agent)) return;
      // the owner who may not configure connectors sees the setup request's state (ruling P4-7)
      const asksAdmins =
        (agent.definition.pendingConnectors ?? []).length > 0 && !canManageConnectors(me);
      await Promise.all(
        [
          ...agentFormQueries(orgId, id),
          ...agentConnectorQueries(orgId, agent),
          q(channelsQuery(orgId)),
          // whether the agent's owner may connect it to a channel (the channels section)
          q(orgSettingsQuery(orgId)),
          q(attachmentLimitsQuery(orgId)),
          // the avatar choices (the shell's read too; Basics' picker)
          q(orgThemesQuery(orgId)),
          ...(asksAdmins ? [q(setupRequestQuery(orgId, id))] : []),
        ].map((o) => qc.prefetchQuery({ ...o, retry: false })),
      );
    },
  },
  {
    pattern: "/agents/new",
    // Members up (a guest gets no access and nothing is read); the org's themes are the avatar
    // choices (the shell's read too).
    queries: ({ orgId, me }) =>
      orgId === null || !atLeast(me, "member")
        ? []
        : [...agentFormQueries(orgId), q(attachmentLimitsQuery(orgId)), q(orgThemesQuery(orgId))],
  },
  {
    pattern: "/agents/templates/[id]",
    // Members up (guests get no access): the template (a 404 when the org cannot use it) and the
    // components offered to the org (a platform template off here, the connector templates'
    // names; a section).
    queries: ({ orgId, me, params }) =>
      orgId === null || params.id === undefined || !atLeast(me, "member")
        ? []
        : [q(agentTemplateQuery(orgId, params.id)), q(orgComponentsQuery(orgId, {}))],
    // An owner-org admin edits it: every section's reads (the models, the org skills, the
    // enabled extensions' tools, which web tools the org can serve, the usable templates)
    // biome-ignore lint/suspicious/noThenProperty: RouteEntry's `then` step (controller ruling)
    then: async ({ orgId, params, me }, qc) => {
      const id = params.id;
      if (orgId === null || id === undefined || !atLeast(me, "admin")) return;
      const t = qc.getQueryData<{ owned: boolean }>(agentTemplateQuery(orgId, id).queryKey);
      if (t?.owned !== true) return;
      await Promise.all(
        [
          q(modelsQuery(orgId)),
          q(skillsQuery(orgId)),
          q(extensionToolsQuery(orgId)),
          q(availableExtensionPointsQuery(orgId)),
          q(agentTemplatesQuery(orgId)),
        ].map((o) => qc.prefetchQuery({ ...o, retry: false })),
      );
    },
  },
  {
    pattern: "/bind/[token]",
    // The pending binding (signed out, the bind layout sends the visitor to sign-in first).
    queries: ({ params }) =>
      params.token === undefined ? [] : [q(pendingBindingQuery(params.token))],
  },
  {
    pattern: "/change-password",
    // The session: signed out goes to sign-in, an account with nothing to change goes home.
    queries: () => [q(maybeMeQuery())],
  },
  {
    pattern: "/apps/authorize",
    // The session (the layout sends a signed-out visitor to sign-in first) and the platform's name.
    queries: () => [q(maybeMeQuery()), q(platformMetaQuery())],
  },
  {
    pattern: "/devices/link",
    // The session (the device-link layout sends a signed-out visitor to sign-in first) and the machine
    // behind `?code=`; then the org's dial-in providers for the code, with the person's devices.
    queries: ({ search }) => {
      const code = codeParam(search.get("code"));
      return code === "" ? [q(maybeMeQuery())] : [q(maybeMeQuery()), q(pendingDeviceQuery(code))];
    },
    // biome-ignore lint/suspicious/noThenProperty: RouteEntry's `then` step (controller ruling)
    then: async ({ search }, qc) => {
      const me = qc.getQueryData<Me | null>(maybeMeQuery().queryKey);
      const orgId = me ? defaultDeviceOrg(me) : undefined;
      const code = codeParam(search.get("code"));
      if (orgId === undefined || code === "") return;
      await Promise.all([qc.prefetchQuery({ ...deviceProvidersQuery(orgId, code), retry: false })]);
    },
  },
  {
    pattern: "/channels",
    // Members up (workspace nav spec §4.1); the agents name the connections' agents and the org
    // settings say whether members may connect channels (sections).
    queries: ({ orgId, me }) =>
      !canReadOrgSurface(me, orgId, "member")
        ? []
        : [q(channelsQuery(orgId)), q(agentsQuery(orgId)), q(orgSettingsQuery(orgId))],
  },
  {
    pattern: "/channels/[id]",
    queries: ({ orgId, me, params }) =>
      orgId === null || params.id === undefined || !atLeast(me, "member")
        ? []
        : [q(channelQuery(orgId, params.id)), q(agentsQuery(orgId))],
    // The connection's plugin names its schema.
    // biome-ignore lint/suspicious/noThenProperty: RouteEntry's `then` step (controller ruling)
    then: async ({ orgId, params }, qc) => {
      const id = params.id;
      if (orgId === null || id === undefined) return;
      const channel = qc.getQueryData<ChannelConnection>(channelQuery(orgId, id).queryKey);
      if (channel === undefined) return;
      await qc.prefetchQuery({ ...channelSchemaQuery(orgId, channel.plugin), retry: false });
    },
  },
  {
    pattern: "/channels/new",
    queries: ({ orgId, me }) =>
      orgId === null || !atLeast(me, "member")
        ? []
        : [q(orgExtensionsQuery(orgId)), q(agentsQuery(orgId))],
  },
  {
    // The new conversation, the workspace home (`/chat` redirects here, maintainer decision
    // 2026-11-07).
    pattern: "/",
    queries: newConversationQueries,
    // biome-ignore lint/suspicious/noThenProperty: RouteEntry's `then` step (controller ruling)
    then: ({ orgId, search }, qc) =>
      prefetchNewConversation(qc, orgId, libraryDraftFileIds(search.getAll("files"))),
  },
  {
    pattern: "/onboarding/[step]",
    queries: newConversationQueries,
    // biome-ignore lint/suspicious/noThenProperty: RouteEntry's `then` step (controller ruling)
    then: ({ orgId }, qc) => prefetchNewConversation(qc, orgId, []),
  },
  {
    pattern: "/chat/[conversationId]",
    queries: ({ orgId, params, me }) => {
      const id = params.conversationId;
      if (orgId === null || id === undefined) return [];
      return [
        // members up: my tasks posting into it (the properties panel's Automations section)
        ...(atLeast(me, "member") ? [q(conversationAutomationsQuery(orgId, id))] : []),
        q(conversationQuery(orgId, id)),
        q(eventsQuery(orgId, id)),
        q(agentsQuery(orgId)),
        q(modelsQuery(orgId)),
        q(queueQuery(orgId, id)),
        q(contributionsQuery(orgId)),
        q(filesQuery(orgId, id)),
        q(conversationDeviceQuery(orgId, id)),
        q(connectorsQuery(orgId)),
        q(attachmentLimitsQuery(orgId)),
      ];
    },
    // biome-ignore lint/suspicious/noThenProperty: RouteEntry's `then` step (controller ruling)
    then: async ({ orgId, params, me }, qc) => {
      const id = params.conversationId;
      if (orgId === null || id === undefined) return;
      const events = qc.getQueryData<EventWindow>(eventsQuery(orgId, id).queryKey)?.events;
      const row = qc.getQueryData<Conversation>(conversationQuery(orgId, id).queryKey);
      if (events === undefined || row === undefined) return;
      await Promise.all(
        [
          ...conversationFollowUps(orgId, id, events, row, me?.account.id),
          // the task that started it, named above the thread
          ...(row.automationId != null && atLeast(me, "member")
            ? [q(automationQuery(orgId, row.automationId))]
            : []),
        ].map((o) => qc.prefetchQuery({ ...o, retry: false })),
      );
    },
  },
  {
    pattern: "/connectors",
    // Guests read the list too; members up also the connector templates offered to the org (a
    // section: the cards of the ones without a connector here, with the admins' switches)
    queries: ({ orgId, me }) =>
      orgId === null
        ? []
        : [
            q(connectorsQuery(orgId)),
            ...(atLeast(me, "member")
              ? [q(orgComponentsQuery(orgId, { kind: "connector_template" }))]
              : []),
          ],
    // The personal connectors' cards show the viewer's own connection: their details
    // biome-ignore lint/suspicious/noThenProperty: RouteEntry's `then` step (controller ruling)
    then: async ({ orgId, locale }, qc) => {
      if (orgId === null) return;
      const list = qc.getQueryData<{ connectors: ConnectorSummary[] }>(
        connectorsQuery(orgId).queryKey,
      );
      if (list === undefined) return;
      const personal = personalConnectors(list.connectors);
      await Promise.all([
        ...personal.map((a) => qc.prefetchQuery({ ...connectorQuery(orgId, a.id), retry: false })),
        // and their templates' member guides (whether 如何连接 shows)
        ...personal
          .filter((a) => a.setupGuide)
          .map((a) =>
            qc.prefetchQuery({
              ...memberGuideQuery(orgId, a, labelLocale(locale)),
              retry: false,
            }),
          ),
      ]);
    },
  },
  {
    pattern: "/connectors/[connectorId]",
    queries: ({ orgId, params }) =>
      orgId === null || params.connectorId === undefined
        ? []
        : [q(connectorQuery(orgId, params.connectorId))],
    // Those who manage connectors: the drift notice names the plugin (its catalog item), and
    // `?tab=guide` opens on the template's admin guide for this connector.
    // biome-ignore lint/suspicious/noThenProperty: RouteEntry's `then` step (controller ruling)
    then: async ({ orgId, me, params, search, locale }, qc) => {
      const id = params.connectorId;
      if (orgId === null || id === undefined || me === null || !canManageConnectors(me)) return;
      const app = qc.getQueryData<ConnectorSummary>(connectorQuery(orgId, id).queryKey);
      const guide = app?.setupGuide;
      if (!guide) return;
      const onGuide = search.get("tab") === "guide";
      await Promise.all([
        ...(onGuide || app.guideDrift
          ? [qc.prefetchQuery({ ...orgCatalogItemQuery(orgId, guide.itemId), retry: false })]
          : []),
        ...(onGuide
          ? [
              qc.prefetchQuery({
                ...setupGuideQuery(orgId, guide, {
                  connectorId: id,
                  audience: "admin",
                  locale: labelLocale(locale),
                }),
                retry: false,
              }),
              // and its checks' cached states (the live rows; reading them runs nothing)
              qc.prefetchQuery({
                ...setupCheckStatesQuery(orgId, guide, { connectorId: id, audience: "admin" }),
                retry: false,
              }),
            ]
          : []),
      ]);
    },
  },
  {
    pattern: "/conversations",
    // My conversations by time (the first page with its total) and the
    // sidebar's groups, whose agents name the rows and the chips (the layout prefetches them too).
    queries: ({ orgId }) =>
      orgId === null ? [] : [q(conversationListQuery(orgId)), q(conversationGroupsQuery(orgId))],
  },
  {
    pattern: "/devices",
    queries: ({ orgId }) => (orgId === null ? [] : [q(devicesQuery(orgId))]),
  },
  {
    pattern: "/devices/[id]",
    queries: ({ orgId, params }) =>
      orgId === null || params.id === undefined
        ? []
        : // the projects are read from the database only; their suggestions ask the device and
          // wait for the add form
          [q(deviceQuery(orgId, params.id)), q(deviceProjectsQuery(orgId, params.id))],
    // a device with an owner shows its remembered private hosts on the overview
    // biome-ignore lint/suspicious/noThenProperty: RouteEntry's dependent prefetch step
    then: async ({ orgId, params }, qc) => {
      if (orgId === null || params.id === undefined) return;
      const read = qc.getQueryData<{ device: Device }>(deviceQuery(orgId, params.id).queryKey);
      if (!read) return;
      const id = params.id;
      const owner = deviceHasOwner(read.device);
      const machine = machineQuery(orgId, id);
      const grants = delegationsQuery(orgId, id);
      await Promise.all([
        qc.prefetchQuery({ ...machine, retry: false }),
        ...(owner
          ? [
              qc.prefetchQuery({ ...q(devicePrivateHostsQuery(orgId, id)), retry: false }),
              qc.prefetchQuery({ ...grants, retry: false }),
            ]
          : []),
      ]);
      if (!owner) return;
      const state = qc.getQueryState<Machine>(machine.queryKey);
      const m = state?.status === "success" ? state.data : undefined;
      const hosts = hostDecisionsQuery(orgId, id, m);
      if (hosts.enabled) await qc.prefetchQuery({ ...hosts, retry: false });
      // OwnerSections and GrantSummary resolve service labels on the first paint.
      if (
        (hosts.enabled &&
          qc.getQueryData<{ pending: unknown[] }>(hosts.queryKey)?.pending.length) ||
        m?.consents.some((c) => c.kind === "service" && !c.revokedAt) ||
        qc
          .getQueryData<{ delegations: Grant[] }>(grants.queryKey)
          ?.delegations.some((g) => activeGrant(g) && g.scope.services.length > 0)
      ) {
        await qc.prefetchQuery({ ...orgExtensionsQuery(orgId), retry: false });
      }
    },
  },
  {
    pattern: "/connectors/install",
    // Org admins: the connector kinds the wizard offers; `?template=<item id>` installs a catalog
    // template instead: its item and the org's extensions (the wizard's extension step).
    queries: ({ orgId, me, search }) => {
      const itemId = search.get("template") ?? "";
      if (orgId === null || !atLeast(me, "admin")) return [];
      return itemId === ""
        ? [q(connectorKindsQuery(orgId))]
        : [
            q(orgCatalogItemQuery(orgId, itemId)),
            q(orgExtensionsQuery(orgId)),
            q(orgComponentsQuery(orgId, { itemId })),
          ];
    },
  },
  {
    pattern: "/evals",
    // Org admins: the sets, and the agents for their names (a section).
    queries: ({ orgId, me }) =>
      orgId === null || !atLeast(me, "admin")
        ? []
        : [q(evalSetsQuery(orgId)), q(agentsQuery(orgId))],
  },
  {
    pattern: "/evals/[setId]",
    // Org admins: the set and the address's page of its runs (a section;
    // `?runsPage=&runsSize=&runsAsOf=`), then the set's agent (a section).
    queries: ({ orgId, me, params, search }) =>
      orgId === null || params.setId === undefined || !atLeast(me, "admin")
        ? []
        : [
            q(evalSetQuery(orgId, params.setId)),
            q(
              evalRunsQuery(
                orgId,
                params.setId,
                pagedArgsOf(pagedUrlOf(search, NO_FILTERS, EVAL_RUNS_PREFIX)),
              ),
            ),
          ],
    // biome-ignore lint/suspicious/noThenProperty: RouteEntry's `then` step (controller ruling)
    then: async ({ orgId, me, params }, qc) => {
      const setId = params.setId;
      if (orgId === null || setId === undefined || !atLeast(me, "admin")) return;
      const set = qc.getQueryData<EvalSetDetail>(evalSetQuery(orgId, setId).queryKey);
      if (set === undefined) return;
      await qc.prefetchQuery({ ...agentQuery(orgId, set.agentId), retry: false });
    },
  },
  {
    pattern: "/evals/[setId]/cases/[caseId]",
    // Org admins: the case, the set's name (a section) and the members (the starter's name).
    queries: ({ orgId, me, params }) =>
      orgId === null ||
      params.setId === undefined ||
      params.caseId === undefined ||
      !atLeast(me, "admin")
        ? []
        : [
            q(evalCaseQuery(orgId, params.setId, params.caseId)),
            q(evalSetQuery(orgId, params.setId)),
            q(membersQuery(orgId)),
          ],
  },
  {
    pattern: "/evals/[setId]/run",
    // Org admins: the set, the models and the purposes (a section), then the set's agent and its
    // versions (a section: the version options' saved times).
    queries: ({ orgId, me, params }) =>
      orgId === null || params.setId === undefined || !atLeast(me, "admin")
        ? []
        : [q(evalSetQuery(orgId, params.setId)), q(modelsQuery(orgId)), q(orgPurposesQuery(orgId))],
    // biome-ignore lint/suspicious/noThenProperty: RouteEntry's `then` step (controller ruling)
    then: async ({ orgId, me, params }, qc) => {
      const setId = params.setId;
      if (orgId === null || setId === undefined || !atLeast(me, "admin")) return;
      const set = qc.getQueryData<EvalSetDetail>(evalSetQuery(orgId, setId).queryKey);
      if (set === undefined) return;
      await Promise.all([
        qc.prefetchQuery({ ...agentQuery(orgId, set.agentId), retry: false }),
        qc.prefetchQuery({ ...agentVersionsQuery(orgId, set.agentId), retry: false }),
      ]);
    },
  },
  {
    pattern: "/evals/new",
    queries: ({ orgId, me }) =>
      orgId === null || !atLeast(me, "admin") ? [] : [q(agentsQuery(orgId))],
  },
  {
    pattern: "/evals/runs/[runId]",
    // Org admins: the run and the address's page of its results (`?page=&size=`), then its set
    // (a section: case titles).
    queries: ({ orgId, me, params, search }) =>
      orgId === null || params.runId === undefined || !atLeast(me, "admin")
        ? []
        : [
            q(evalRunQuery(orgId, params.runId)),
            q(evalResultsQuery(orgId, params.runId, pagedArgsOf(pagedUrlOf(search, NO_FILTERS)))),
          ],
    // biome-ignore lint/suspicious/noThenProperty: RouteEntry's `then` step (controller ruling)
    then: async ({ orgId, me, params }, qc) => {
      const runId = params.runId;
      if (orgId === null || runId === undefined || !atLeast(me, "admin")) return;
      const state = qc.getQueryData<EvalRunState>(evalRunQuery(orgId, runId).queryKey);
      if (state === undefined) return;
      await qc.prefetchQuery({ ...evalSetQuery(orgId, state.run.setId), retry: false });
    },
  },
  {
    pattern: "/files",
    // Members up (guests have no library): the list for the address's filters, the usage and the
    // agents (the agent filter, the rows' agent names). The open file is the hash, which the
    // server never sees: its details are read after mount.
    queries: ({ orgId, me, search }) =>
      orgId === null || !atLeast(me, "member")
        ? []
        : [
            q(libraryFilesQuery(orgId, libraryFilterOf(filesUrlOf(search)))),
            q(libraryUsageQuery(orgId)),
            q(agentsQuery(orgId)),
          ],
  },
  {
    pattern: "/inbox",
    queries: ({ orgId }) => (orgId === null ? [] : [q(inboxQuery(orgId))]),
    // The first item is selected at once: its skill change's detail when it is one.
    // biome-ignore lint/suspicious/noThenProperty: RouteEntry's `then` step (controller ruling)
    then: async ({ orgId }, qc) => {
      if (orgId === null) return;
      const first = qc.getQueryData<{ items: InboxItem[] }>(inboxQuery(orgId).queryKey)?.items[0];
      if (first?.type !== "skill_change") return;
      await qc.prefetchQuery({ ...skillChangeQuery(orgId, first.skillChange.id), retry: false });
    },
  },
  {
    pattern: "/handoff/[ticket]",
    // The session (the handoff layout sends a signed-out visitor to sign-in first); the ticket is
    // redeemed in the browser, once.
    queries: () => [q(maybeMeQuery())],
  },
  {
    pattern: "/handoff/done",
    // The platform's app schemes (the back link), the session and what names the result: the
    // login methods for a link; then the connector for a signed-in connector result.
    queries: ({ search }) => [
      q(platformMetaQuery()),
      q(maybeMeQuery()),
      ...(search.get("kind") === "identity-link" ? [q(authSourcesQuery())] : []),
    ],
    // biome-ignore lint/suspicious/noThenProperty: RouteEntry's `then` step (controller ruling)
    then: async ({ search }, qc) => {
      const me = qc.getQueryData<Me | null>(maybeMeQuery().queryKey);
      const orgId = search.get("org");
      const connectorId = search.get("connector");
      if (!me || search.get("kind") !== "connector" || !orgId || !connectorId) return;
      await qc.prefetchQuery({ ...connectorQuery(orgId, connectorId), retry: false });
    },
  },
  {
    pattern: "/invite/[token]",
    // The invitation's public preview, and the session (`null` signed out: sign in or sign up).
    queries: ({ params }) =>
      params.token === undefined
        ? [q(maybeMeQuery())]
        : [q(invitationQuery(params.token)), q(maybeMeQuery())],
  },
  {
    pattern: "/login",
    // The sign-in sources, and the session (`null` signed out) the login layout redirects on.
    queries: () => [q(authSourcesQuery()), q(maybeMeQuery())],
  },
  {
    pattern: "/login/link",
    // The session the login layout reads; the pending link is read in the browser only (it needs
    // the `cap_sso` cookie, which the page request does not carry).
    queries: () => [q(maybeMeQuery())],
  },
  {
    pattern: "/p/[plugin]/[id]",
    // Anyone in the org: the UI contributions, then the page's view when it is a schema view (an
    // embed's token handshake stays in the browser).
    queries: ({ orgId }) => (orgId === null ? [] : [q(contributionsQuery(orgId))]),
    // biome-ignore lint/suspicious/noThenProperty: RouteEntry's `then` step (controller ruling)
    then: async ({ orgId, params, locale }, qc) => {
      const { plugin, id } = params;
      if (orgId === null || plugin === undefined || id === undefined) return;
      const items = qc.getQueryData<UiContributionItem[]>(contributionsQuery(orgId).queryKey);
      const page = items?.find((c) => c.plugin === plugin && c.id === id && c.slot === "org.page");
      // not listed: an arrangement may hide it (the direct URL still renders), which the view reads
      if (items !== undefined && page === undefined) {
        await qc.prefetchQuery({ ...uiArrangementQuery(orgId), retry: false });
        return;
      }
      if (page?.kind !== "view") return;
      await qc.prefetchQuery({ ...uiViewQuery(orgId, { plugin, id }, { locale }), retry: false });
    },
  },
  {
    pattern: "/capabilities",
    none: "The role-aware landing view sends the reader to the first permitted section.",
    queries: () => [],
  },
  {
    pattern: "/capabilities/models",
    queries: ({ orgId, me }) =>
      canReadOrgSurface(me, orgId, "admin")
        ? [
            q(orgPurposesQuery(orgId)),
            q(allModelsQuery(orgId)),
            q(modelsCatalogQuery(orgId)),
            q(orgExtensionsQuery(orgId)),
          ]
        : [],
  },
  {
    pattern: "/capabilities/models/[plugin]",
    queries: ({ orgId, me }) =>
      canReadOrgSurface(me, orgId, "admin")
        ? [q(modelsCatalogQuery(orgId)), q(orgExtensionsQuery(orgId)), q(orgPurposesQuery(orgId))]
        : [],
  },
  {
    pattern: "/capabilities/web-tools",
    queries: ({ orgId, me }) =>
      canReadOrgSurface(me, orgId, "admin")
        ? [q(extensionPointDefaultsQuery(orgId)), q(orgExtensionsQuery(orgId))]
        : [],
  },
  {
    pattern: "/capabilities/file-previews",
    queries: ({ orgId, me }) =>
      canReadOrgSurface(me, orgId, "member")
        ? [q(orgFilePreviewersQuery(orgId)), q(orgExtensionsQuery(orgId))]
        : [],
  },
  {
    pattern: "/capabilities/context",
    queries: ({ orgId, me }) =>
      canReadOrgSurface(me, orgId, "admin")
        ? [q(orgContextProvidersQuery(orgId)), q(orgExtensionsQuery(orgId))]
        : [],
  },
  {
    pattern: "/capabilities/trigger-sources",
    queries: ({ orgId, me }) =>
      canReadOrgSurface(me, orgId, "admin") ? [q(orgTriggerSourceSettingsQuery(orgId))] : [],
  },
  {
    pattern: "/marketplace",
    queries: ({ orgId, me }) =>
      canReadOrgSurface(me, orgId, "admin") ? [q(orgMarketplaceEntriesQuery(orgId, "", ""))] : [],
  },
  {
    pattern: "/plugins",
    queries: ({ orgId, me }) =>
      canReadOrgSurface(me, orgId, "member")
        ? [q(orgCatalogQuery(orgId)), q(orgExtensionsQuery(orgId))]
        : [],
  },
  {
    pattern: "/plugins/extensions",
    queries: ({ orgId, me }) =>
      canReadOrgSurface(me, orgId, "member")
        ? [q(orgExtensionsQuery(orgId)), q(orgCatalogQuery(orgId))]
        : [],
  },
  {
    pattern: "/plugins/[itemId]",
    // Members up (members read it; plugin package and extension spec §1): the item, its components,
    // the org's connectors (the connectors made from its templates) and the extensions (the
    // extension's state and link; a member's list is the kernel's projection). Org admins also the
    // installs (the installed section; `org.extensions.manage`). The extension's own reads belong
    // to its page; Permissions reads the extensions, Versions the item.
    queries: ({ orgId, me, params }) =>
      params.itemId === undefined || !canReadOrgSurface(me, orgId, "member")
        ? []
        : [
            q(orgCatalogItemQuery(orgId, params.itemId)),
            q(orgComponentsQuery(orgId, { itemId: params.itemId })),
            q(connectorsQuery(orgId)),
            q(orgExtensionsQuery(orgId)),
            ...(atLeast(me, "admin") ? [q(pluginInstallsQuery(orgId))] : []),
          ],
    // The personal connectors made from its templates show the viewer's own connection: their
    // details (this person's credential status; `connectors.use`)
    // biome-ignore lint/suspicious/noThenProperty: RouteEntry's `then` step (controller ruling)
    then: async ({ orgId, me, params }, qc) => {
      if (params.itemId === undefined || !canReadOrgSurface(me, orgId, "member")) return;
      const list = qc.getQueryData<{ connectors: ConnectorSummary[] }>(
        connectorsQuery(orgId).queryKey,
      );
      const components = qc.getQueryData<{ components: OrgComponent[] }>(
        orgComponentsQuery(orgId, { itemId: params.itemId }).queryKey,
      );
      if (list === undefined || components === undefined) return;
      const templates = new Set(
        components.components.filter((c) => c.kind === "connector_template").map((c) => c.id),
      );
      await Promise.all(
        personalConnectors(list.connectors)
          .filter((a) => a.platformTemplateId != null && templates.has(a.platformTemplateId))
          .map((a) => qc.prefetchQuery({ ...connectorQuery(orgId, a.id), retry: false })),
      );
    },
  },
  {
    pattern: "/plugins/[itemId]/enable",
    // Org admins: the item, the org's extensions (an extension that needs config goes on to its
    // page after the review) and the item's components (the descriptions of its skills and agent
    // templates).
    queries: ({ orgId, me, params }) =>
      params.itemId === undefined || !canReadOrgSurface(me, orgId, "admin")
        ? []
        : [
            q(orgCatalogItemQuery(orgId, params.itemId)),
            q(orgExtensionsQuery(orgId)),
            q(orgComponentsQuery(orgId, { itemId: params.itemId })),
          ],
  },
  {
    pattern: "/plugins/extensions/[name]",
    // Members up: an extension's page (every extension, whatever plugin ships it) reads its one
    // entry of the org's extensions (a member's list is the kernel's projection), then its package
    // and its capability sections' state; an org admin also its org configuration and the
    // directory sync state, which a member never reads (org admins' routes).
    queries: ({ orgId, me, params }) =>
      params.name === undefined || !canReadOrgSurface(me, orgId, "member")
        ? []
        : [q(orgExtensionsQuery(orgId))],
    // biome-ignore lint/suspicious/noThenProperty: RouteEntry's `then` step (controller ruling)
    then: async ({ orgId, me, params }, qc) => {
      if (params.name === undefined || !canReadOrgSurface(me, orgId, "member")) return;
      const ext = qc
        .getQueryData<{ extensions: OrgExtension[] }>(orgExtensionsQuery(orgId).queryKey)
        ?.extensions.find((e) => e.plugin === params.name);
      if (ext === undefined) return;
      await Promise.all([
        atLeast(me, "admin")
          ? prefetchOrgExtensionTab(qc, orgId, ext)
          : prefetchMemberExtensionTab(qc, orgId, ext),
        // the package it ships in: its name (the extension's when it has none) and a failed install
        ...(ext.canonicalItemId == null
          ? []
          : [
              qc.prefetchQuery({
                ...orgCatalogItemQuery(orgId, ext.canonicalItemId),
                retry: false,
              }),
            ]),
      ]);
    },
  },
  {
    pattern: "/s/[code]",
    // A share link (public, file sharing design §6): its metadata only, never workspace data. An
    // internal link without a session answers 401 and the page sends the visitor to sign in.
    queries: ({ params }) => (params.code === undefined ? [] : [q(shareMetaQuery(params.code))]),
  },
  {
    pattern: "/settings/members",
    // Directory sync state and invitations both require org management access.
    queries: ({ orgId, me, search }) => {
      if (parseMembersTab(search.get("tab")) === "directory") {
        return canReadOrgSurface(me, orgId, "admin") ? [q(orgExtensionsQuery(orgId))] : [];
      }
      return !canReadOrgSurface(me, orgId, "member")
        ? []
        : [
            q(membersPageQuery(orgId, pagedArgsOf(pagedUrlOf(search, MEMBER_BLANK)))),
            ...(atLeast(me, "admin")
              ? [
                  q(
                    invitationsQuery(
                      orgId,
                      pagedArgsOf(pagedUrlOf(search, NO_FILTERS, INVITES_PREFIX)),
                    ),
                  ),
                ]
              : []),
          ];
    },
    // biome-ignore lint/suspicious/noThenProperty: RouteEntry's then step.
    then: async ({ orgId, me, search }, qc) => {
      if (
        parseMembersTab(search.get("tab")) !== "directory" ||
        !canReadOrgSurface(me, orgId, "admin")
      )
        return;
      const extensions = qc.getQueryData<{ extensions: OrgExtension[] }>(
        orgExtensionsQuery(orgId).queryKey,
      );
      await Promise.all(
        orgDirectories(extensions?.extensions ?? []).map(({ plugin }) =>
          qc.prefetchQuery({ ...directoryStateQuery(orgId, plugin), retry: false }),
        ),
      );
    },
  },
  {
    pattern: "/settings/organization",
    queries: ({ orgId, me }) =>
      orgId === null || !atLeast(me, "member")
        ? []
        : [
            q(orgSettingsQuery(orgId)),
            ...(atLeast(me, "admin")
              ? [q(contributionsQuery(orgId)), q(orgNetworkAllowancesQuery(orgId))]
              : []),
          ],
  },
  {
    pattern: "/automations",
    // Members up (guests get no access): my tasks (the list view: the address's page; the calendar:
    // every task's status and next run), the agents that name them, the org's settings
    // (turned off; sections) and my acceptance rules (the head's Acceptance rules action and its sheet). The calendar view (the address, else the remembered view)
    // also needs the range it shows, keyed by the viewer's zone: only when the server knows it
    // (the `cb-tz` cookie), else the view reads it on mount (calendar spec §9).
    queries: ({ orgId, me, search, cookie, now }) => {
      if (orgId === null || !atLeast(me, "member")) return [];
      const url = automationsUrlOf(search, cookie(AUTOMATIONS_VIEW_COOKIE));
      const base = [
        url.view === "list"
          ? q(automationsPageQuery(orgId, "mine", pagedArgsOf(pagedUrlOf(search, NO_FILTERS))))
          : q(automationsQuery(orgId)),
        q(agentsQuery(orgId)),
        q(orgSettingsQuery(orgId)),
        q(acceptanceRulesQuery(orgId)),
      ];
      const timeZone = parseTimeZone(cookie(TIME_ZONE_COOKIE));
      if (url.view !== "calendar" || timeZone === undefined) return base;
      const all = url.scope === "all" && atLeast(me, "admin");
      const date = url.date ?? dayIn(now, timeZone);
      return [
        ...base,
        q(
          automationCalendarQuery(orgId, {
            ...rangeBounds(url.range, date, timeZone),
            timeZone,
            all,
          }),
        ),
        ...(all ? [q(automationsQuery(orgId, "all")), q(membersQuery(orgId))] : []),
      ];
    },
  },
  {
    pattern: "/automations/new",
    // Members up: the agents to pick, the models, my chats (the chat picker), the org's settings
    // (turned off, the shortest interval) and my preferences (the zone the task takes, which the
    // end date is read in); then the first agent's grantable tools.
    queries: ({ orgId, me }) =>
      orgId === null || me === null || !atLeast(me, "member")
        ? []
        : [
            q(agentsQuery(orgId)),
            q(modelsQuery(orgId)),
            q(chatTargetsQuery(orgId)),
            q(devicesQuery(orgId)),
            q(orgSettingsQuery(orgId)),
            q(preferencesQuery(me.account.id)),
          ],
    // biome-ignore lint/suspicious/noThenProperty: RouteEntry's `then` step (controller ruling)
    then: async ({ orgId, me }, qc) => {
      if (orgId === null || !atLeast(me, "member")) return;
      const first = qc.getQueryData<{ agents: Agent[] }>(agentsQuery(orgId).queryKey)?.agents[0];
      if (first === undefined) return;
      await qc.prefetchQuery({ ...grantableToolsQuery(orgId, first.id), retry: false });
    },
  },
  {
    pattern: "/automations/[id]",
    // Members up: the task (an org admin may open another member's, read-only), its runs and
    // approved tools, the agents, the models and the members (the creator's name; sections).
    queries: ({ orgId, me, params }) =>
      orgId === null || params.id === undefined || !atLeast(me, "member")
        ? []
        : [
            q(automationQuery(orgId, params.id)),
            q(automationRunsQuery(orgId, params.id)),
            q(automationGrantsQuery(orgId, params.id)),
            q(agentsQuery(orgId)),
            q(modelsQuery(orgId)),
            q(membersQuery(orgId)),
            q(orgSettingsQuery(orgId)),
          ],
    // Mine: the agent's grantable tools, my chats, and for a conversation task the target
    // picker's conversations (my conversations with the task's agent).
    // biome-ignore lint/suspicious/noThenProperty: RouteEntry's `then` step (controller ruling)
    then: async ({ orgId, me, params }, qc) => {
      if (orgId === null || params.id === undefined || !atLeast(me, "member") || me === null) {
        return;
      }
      const task = qc.getQueryData<{
        task: { agentId: string; mode: string; accountId: string };
      }>(automationQuery(orgId, params.id).queryKey)?.task;
      if (task === undefined || task.accountId !== me.account.id) return;
      await Promise.all(
        [
          q(grantableToolsQuery(orgId, task.agentId)),
          q(devicesQuery(orgId)),
          q(chatTargetsQuery(orgId)),
          ...(task.mode === "conversation" ? [q(automationTargetsQuery(orgId, task.agentId))] : []),
        ].map((o) => qc.prefetchQuery({ ...o, retry: false })),
      );
    },
  },
  {
    pattern: "/settings/appearance",
    // Members read it: the org's themes and setting, the theme components with their switches,
    // the arrangement of extension UI (replacements, placement).
    queries: ({ orgId, me }) =>
      orgId === null || !atLeast(me, "member")
        ? []
        : [
            q(orgThemesQuery(orgId)),
            q(orgComponentsQuery(orgId, { kind: "theme" })),
            // 跟随平台's swatches
            q(platformThemeQuery()),
            q(uiArrangementQuery(orgId)),
          ],
  },
  {
    pattern: "/settings/navigation",
    // Org admins: the settings (the saved placements) and the org's plugin pages.
    queries: ({ orgId, me }) =>
      orgId === null || !atLeast(me, "admin")
        ? []
        : [q(orgSettingsQuery(orgId)), q(extensionPagesQuery(orgId))],
  },
  {
    pattern: "/settings/automations",
    // Org admins (automations.manage): the settings, the address's page of every task of the org
    // (`?page=&size=`), and the agents and members that name them (sections).
    queries: ({ orgId, me, search }) =>
      orgId === null || !atLeast(me, "admin")
        ? []
        : [
            q(orgSettingsQuery(orgId)),
            q(automationsPageQuery(orgId, "all", pagedArgsOf(pagedUrlOf(search, NO_FILTERS)))),
            q(agentsQuery(orgId)),
            q(membersQuery(orgId)),
          ],
  },
  {
    pattern: "/settings/security",
    // Org admins: the settings with the address's page of the tool policies (`?page=&size=`).
    queries: ({ orgId, me, search }) =>
      orgId === null || !atLeast(me, "admin")
        ? []
        : [q(orgSecurityQuery(orgId, pagedArgsOf(pagedUrlOf(search, NO_FILTERS))))],
  },
  {
    pattern: "/settings/sandbox",
    queries: ({ orgId, me }) =>
      orgId === null || !atLeast(me, "member") ? [] : [q(orgSettingsQuery(orgId))],
  },
  {
    pattern: "/settings/audit",
    // Org admins (org.update): the address's page of the org's audit log under its filters, and
    // the log's actors (the Actor filter's options).
    queries: ({ orgId, me, search }) =>
      orgId === null || !atLeast(me, "admin")
        ? []
        : [
            q(orgAuditQuery(orgId, pagedArgsOf(pagedUrlOf(search, AUDIT_BLANK)))),
            q(orgAuditActorsQuery(orgId)),
          ],
  },
  {
    pattern: "/settings/shares",
    // Org admins: every share of the org.
    queries: ({ orgId, me }) =>
      orgId === null || !atLeast(me, "admin") ? [] : [q(orgSharesQuery(orgId, "all"))],
  },
  {
    pattern: "/settings/tokens",
    queries: ({ orgId, me }) =>
      orgId === null || !atLeast(me, "admin") ? [] : [q(serviceTokensQuery(orgId))],
  },
  {
    pattern: "/setup",
    queries: () => [],
    none: "no kernel read before the form: the setup layout asks the kernel itself",
  },
  {
    pattern: "/skills",
    // Members up: the library, offered skills and plugin names for the source filter.
    queries: ({ orgId, me }) =>
      orgId === null || !atLeast(me, "member")
        ? []
        : [
            q(skillsQuery(orgId)),
            q(orgComponentsQuery(orgId, { kind: "skill" })),
            q(orgCatalogQuery(orgId)),
          ],
  },
  {
    pattern: "/skills/[id]",
    // Members up: the skill; when the address opens the Files tab (`?tab=files`, `?file=`,
    // `?version=`), that version's files, then the previewers of the file shown (SKILL.md unless
    // `?file=` names another; none for an HTML or SVG file, shown as source only).
    queries: ({ orgId, me, params, search }) => {
      if (orgId === null || params.id === undefined || !atLeast(me, "member")) return [];
      const at = parseSkillAddress((n) => search.get(n));
      return [
        q(skillQuery(orgId, params.id)),
        ...(at.tab === "files" ? [q(skillFilesQuery(orgId, params.id, at.version))] : []),
      ];
    },
    // biome-ignore lint/suspicious/noThenProperty: RouteEntry's `then` step (controller ruling)
    then: async ({ orgId, me, params, search }, qc) => {
      if (orgId === null || params.id === undefined || !atLeast(me, "member")) return;
      const at = parseSkillAddress((n) => search.get(n));
      if (at.tab !== "files") return;
      const list = qc.getQueryData<SkillFileList>(
        skillFilesQuery(orgId, params.id, at.version).queryKey,
      );
      const path = at.file ?? SKILL_MAIN_FILE;
      const file = list?.files.find((f) => f.path === path);
      if (list === undefined || file === undefined || skillFileSourceOnly(file)) return;
      await qc.prefetchQuery({
        ...skillFilePreviewersQuery(orgId, params.id, list.version, path),
        retry: false,
      });
    },
  },
  {
    pattern: "/trajectories",
    // Members up: the agents (the filter; a section) and the address's page under its filters
    // (`?page=&size=&asOf=&agentId=&status=`).
    queries: ({ orgId, me, search }) =>
      orgId === null || !atLeast(me, "member")
        ? []
        : [
            q(agentsQuery(orgId)),
            q(trajectoriesQuery(orgId, pagedArgsOf(pagedUrlOf(search, TRAJECTORY_BLANK)))),
          ],
  },
  {
    pattern: "/trajectories/[conversationId]",
    // Members up (the kernel decides who may see it): the latest runs (audited); the response
    // names the people.
    queries: ({ orgId, me, params }) =>
      orgId === null || params.conversationId === undefined || !atLeast(me, "member")
        ? []
        : [q(trajectoryQuery(orgId, params.conversationId))],
  },
  // Any other path under (app): its page throws `notFound()` (HTTP 404 inside the App Shell).
  { pattern: "/[...rest]", queries: () => [], none: "unknown route: 404" },
];

/**
 * The route prefixes that are handed off in the native touch shell: a plugin's detail, enabling and extension
 * pages (management), organization settings, evals and runs, and the admin console (mobile layout
 * spec §15, decision 4). The plugins list and the channel pages are readable on touch (workspace
 * nav spec §5, decision 5); so are a plugin's package and extension pages for members, who read
 * them without configuration ({@link MEMBER_READABLE_ON_TOUCH}).
 */
export const DESKTOP_ONLY_PREFIXES = [
  "/plugins/[itemId]",
  "/plugins/extensions",
  "/capabilities/models",
  "/capabilities/web-tools",
  "/capabilities/context",
  "/capabilities/trigger-sources",
  "/capabilities/file-previews",
  "/settings",
  "/evals",
  "/trajectories",
  "/admin",
] as const;

const underPrefix = (pattern: string, prefix: string) =>
  pattern === prefix || pattern.startsWith(`${prefix}/`);

/**
 * The pages under {@link DESKTOP_ONLY_PREFIXES} a member reads (plugin package and extension spec §1
 * "Members": read-only, no configuration): handed off in the native touch shell for org admins alone. Enabling a
 * plugin (`/plugins/[itemId]/enable`) uses the native handoff for every role.
 */
export const MEMBER_READABLE_ON_TOUCH = [
  "/plugins/[itemId]",
  "/plugins/extensions",
  "/plugins/extensions/[name]",
  "/capabilities/file-previews",
] as const;

/** The route table: every entry, the ones under {@link DESKTOP_ONLY_PREFIXES} flagged. */
export const ROUTES: readonly RouteEntry[] = ROUTE_TABLE.map((entry) =>
  DESKTOP_ONLY_PREFIXES.some((p) => underPrefix(entry.pattern, p))
    ? {
        ...entry,
        desktopOnly: (MEMBER_READABLE_ON_TOUCH as readonly string[]).includes(entry.pattern)
          ? ("orgAdmins" as const)
          : true,
      }
    : entry,
);

/** Whether the route is handed off in the native touch shell for this session (the shell's notice). */
export const desktopOnlyFor = (entry: RouteEntry, me: Me | null): boolean =>
  entry.desktopOnly === true || (entry.desktopOnly === "orgAdmins" && atLeast(me, "admin"));

/** The catch-all entry: a path no page serves. */
export const UNKNOWN_ROUTE = "/[...rest]";

type Seg = { kind: "static"; name: string } | { kind: "param" | "rest"; name: string };

const segsOf = (pattern: string): Seg[] =>
  pattern
    .split("/")
    .filter((s) => s !== "")
    .map((s): Seg => {
      const rest = /^\[\.\.\.(.+)\]$/.exec(s);
      if (rest?.[1] !== undefined) return { kind: "rest", name: rest[1] };
      const param = /^\[(.+)\]$/.exec(s);
      if (param?.[1] !== undefined) return { kind: "param", name: param[1] };
      return { kind: "static", name: s };
    });

const RANK = { static: 0, param: 1, rest: 2 } as const;

/** Static before dynamic before catch-all, segment by segment from the left. */
function moreSpecific(a: Seg[], b: Seg[]): boolean {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i];
    const y = b[i];
    if (x === undefined || y === undefined) return x !== undefined;
    if (RANK[x.kind] !== RANK[y.kind]) return RANK[x.kind] < RANK[y.kind];
  }
  return false;
}

function decode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function paramsOf(segs: Seg[], parts: string[]): Record<string, string> | null {
  const params: Record<string, string> = {};
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i] as Seg;
    if (seg.kind === "rest") {
      if (i >= parts.length) return null;
      params[seg.name] = parts.slice(i).map(decode).join("/");
      return params;
    }
    const part = parts[i];
    if (part === undefined) return null;
    if (seg.kind === "static" && seg.name !== part) return null;
    if (seg.kind === "param") params[seg.name] = decode(part);
  }
  return segs.length === parts.length ? params : null;
}

/**
 * The entry that serves `path` (with or without its query), as Next picks it: static segments win
 * over dynamic ones, and `[...rest]` matches last. `null` when no page serves it.
 */
export function matchRoute(
  path: string,
  routes: readonly RouteEntry[] = ROUTES,
): { entry: RouteEntry; params: Record<string, string>; search: URLSearchParams } | null {
  const url = path.split("#")[0] ?? "";
  const q = url.indexOf("?");
  const pathname = q === -1 ? url : url.slice(0, q);
  const query = q === -1 ? "" : url.slice(q + 1);
  const parts = pathname.split("/").filter((s) => s !== "");
  let best: { entry: RouteEntry; segs: Seg[]; params: Record<string, string> } | null = null;
  for (const entry of routes) {
    const segs = segsOf(entry.pattern);
    const params = paramsOf(segs, parts);
    if (params === null) continue;
    if (best === null || moreSpecific(segs, best.segs)) best = { entry, segs, params };
  }
  return best === null
    ? null
    : { entry: best.entry, params: best.params, search: new URLSearchParams(query) };
}
