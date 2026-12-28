import { ADMIN_ORG_BLANK } from "../../admin";
import { ADMIN_AGENT_BLANK, ADMIN_CONNECTOR_BLANK } from "../../admin-items";
import { PLATFORM_AUDIT_BLANK } from "../../audit-filters";
import type { CapabilityProviderView } from "../../capability-policy";
import type { PlatformComponent } from "../../components";
import { usageUrl } from "../../extension-usage";
import { NO_FILTERS, pagedArgsOf, pagedUrlOf } from "../../paged-url";
import {
  firstPlatformParam,
  PLATFORM_PROVIDER_POINTS,
  platformCapabilitySection,
  platformMarketplaceFilters,
  platformWebTab,
} from "../../platform-capability-sections";
import type { UiContributionItem } from "../../ui";
import {
  accountErasureQuery,
  adminAccountsQuery,
  adminExtensionsQuery,
  adminInboxQuery,
  adminModelsQuery,
  adminOrgsPageQuery,
  adminOrgsQuery,
  adminOverviewQuery,
  adminPurposesQuery,
  catalogItemQuery,
  channelSummaryQuery,
  deploymentSettingsQuery,
  erasureRequestQuery,
  loginSourcesQuery,
  marketplaceEntriesQuery,
  marketplacesQuery,
  platformAuditActorsQuery,
  platformAuditFirstPage,
  platformAuditQuery,
  platformIconsQuery,
} from "../admin";
import {
  adminAgentQuery,
  adminAgentsQuery,
  adminConnectorQuery,
  adminConnectorsQuery,
} from "../admin-items";
import {
  platformCapabilityQuery,
  platformPointDefaultsQuery,
  platformStorageQuery,
} from "../capability-admin";
import { adminComponentsQuery, componentVersionsQuery } from "../components";
import { platformDirectoryOrgsQuery } from "../directory";
import { extensionUsageQuery } from "../extension-usage";
import { platformThemeQuery } from "../themes";
import { adminUiArrangementQuery, adminUiContributionsQuery, uiViewQuery } from "../ui";
import { q, type RouteHandlers, superAdmin } from "./types";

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

export const adminRoutes = {
  overview: {
    // Super admins (no org needed): the numbers, the inbox (attention counts by type) and the
    // newest platform audit events, all PG reads. The other attention lists are not prefetched:
    // they may wait on a provider's model list; nor is health (Redis and PG counts, polled): each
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
  capacity: {
    queries: ({ me, search, now }) => {
      if (!superAdmin(me)) return [];
      const url = usageUrl(search, now);
      return [
        q(adminOrgsQuery()),
        ...(url.filters.orgId && url.filters.to ? [q(extensionUsageQuery(pagedArgsOf(url)))] : []),
      ];
    },
  },
  audit: {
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
  accounts: {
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
  erasureRequest: {
    queries: ({ me, params }) =>
      superAdmin(me) && params.workId !== undefined ? [q(erasureRequestQuery(params.workId))] : [],
  },
  pluginPage: {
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
  inbox: {
    // Super admins (no org needed): what waits on the platform.
    queries: ({ me }) => (superAdmin(me) ? [q(adminInboxQuery())] : []),
  },
  capabilities: {
    queries: ({ me, search }) => (superAdmin(me) ? platformModelCapabilityQueries(search) : []),
  },
  capabilityModelPlugin: {
    queries: ({ me }) =>
      superAdmin(me)
        ? [q(adminModelsQuery()), q(adminExtensionsQuery()), q(adminPurposesQuery())]
        : [],
  },
  capabilitySection: {
    queries: ({ me, params, search }) => {
      const section = platformCapabilitySection(params.section);
      if (!superAdmin(me) || section === undefined) return [];
      if (section === "models") return platformModelCapabilityQueries(search);
      if (section === "loginMethods") return [q(loginSourcesQuery())];
      if (section === "webTools") {
        const point =
          platformWebTab(firstPlatformParam(search, "tab")) === "fetch"
            ? "web-fetch"
            : "web-search";
        return [
          q(platformCapabilityQuery(point)),
          q(platformPointDefaultsQuery()),
          q(adminExtensionsQuery()),
        ];
      }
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
  marketplace: {
    queries: ({ me, search }) => {
      if (!superAdmin(me)) return [];
      const { sourceId, q: searchText } = platformMarketplaceFilters(search);
      return [q(marketplaceEntriesQuery(sourceId, searchText)), q(marketplacesQuery())];
    },
  },
  marketplaceSources: {
    queries: ({ me }) => (superAdmin(me) ? [q(marketplacesQuery())] : []),
  },
  push: {
    queries: ({ me }) =>
      superAdmin(me)
        ? [q(platformCapabilityQuery("push-provider")), q(adminExtensionsQuery())]
        : [],
  },
  storage: {
    queries: ({ me }) =>
      superAdmin(me) ? [q(platformStorageQuery()), q(adminExtensionsQuery())] : [],
  },
  orgs: {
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
  skills: {
    // The platform skills and the orgs that name their named scopes (a section).
    queries: ({ me }) =>
      superAdmin(me) ? [q(adminComponentsQuery("skill")), q(adminOrgsQuery())] : [],
  },
  skillDetail: {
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
  themes: {
    // The themes, the orgs (named scopes) and the settings (which one is the platform default).
    queries: ({ me }) =>
      superAdmin(me)
        ? [q(adminComponentsQuery("theme")), q(adminOrgsQuery()), q(deploymentSettingsQuery())]
        : [],
  },
  themeDetail: {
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
  connectors: {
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
  connectorDetail: {
    queries: ({ me, params }) =>
      superAdmin(me) && params.id !== undefined ? [q(adminConnectorQuery(params.id))] : [],
  },
  connectorTemplates: {
    queries: ({ me }) =>
      superAdmin(me) ? [q(adminComponentsQuery("connector_template")), q(adminOrgsQuery())] : [],
  },
  connectorTemplateDetail: {
    queries: ({ me, params }) =>
      superAdmin(me) && params.id !== undefined
        ? [
            q(adminComponentsQuery("connector_template")),
            q(componentVersionsQuery("connector_template", params.id)),
            q(adminOrgsQuery()),
          ]
        : [],
    // Its item names the template's setup guide (the Setup guide tab).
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
  agents: {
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
  agentDetail: {
    queries: ({ me, params }) =>
      superAdmin(me) && params.id !== undefined ? [q(adminAgentQuery(params.id))] : [],
  },
  agentTemplates: {
    queries: ({ me }) =>
      superAdmin(me) ? [q(adminComponentsQuery("agent_template")), q(adminOrgsQuery())] : [],
  },
  agentTemplateDetail: {
    queries: ({ me, params }) =>
      superAdmin(me) && params.id !== undefined
        ? [
            q(adminComponentsQuery("agent_template")),
            q(componentVersionsQuery("agent_template", params.id)),
            q(adminOrgsQuery()),
          ]
        : [],
  },
  settings: {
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
} satisfies Record<string, RouteHandlers>;
