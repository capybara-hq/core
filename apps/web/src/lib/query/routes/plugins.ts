import type { QueryClient } from "@tanstack/react-query";
import { canReadOrgSurface } from "../../capability-routes";
import type { OrgComponent } from "../../components";
import { type ConnectorSummary, personalConnectors } from "../../connectors";
import type { OrgExtension } from "../../extensions";
import type { UiContributionItem } from "../../ui";
import { agentsQuery } from "../agents";
import { authSourcesQuery } from "../auth";
import { orgContextProvidersQuery, orgTriggerSourceSettingsQuery } from "../capability-org";
import { orgCatalogItemQuery, orgCatalogQuery, orgMarketplaceEntriesQuery } from "../catalog";
import { channelsQuery, orgExtensionOverridesQuery, orgExtensionsQuery } from "../channels";
import { orgComponentsQuery } from "../components";
import {
  allModelsQuery,
  connectorQuery,
  connectorsQuery,
  contributionsQuery,
} from "../conversation";
import { directoryStateQuery } from "../directory";
import {
  extensionPointDefaultsQuery,
  modelsCatalogQuery,
  orgFilePreviewersQuery,
  orgPurposesQuery,
  orgSettingsQuery,
  pluginInstallsQuery,
} from "../settings";
import { uiArrangementQuery, uiViewQuery } from "../ui";
import { atLeast, q, type RouteHandlers } from "./types";

/**
 * What an extension's org extension page reads: the org configuration (only an available extension
 * with overridable fields has one) and its capability sections' state: this org's channel
 * connections and agents (a channel), the login page's sources (an identity source) and the
 * directory sync state of a running directory.
 */
async function prefetchOrgExtensionTab(qc: QueryClient, orgId: string, ext: OrgExtension) {
  const has = (point: string) => ext.provides.some((p) => p.split("@")[0] === point);
  const running = ext.available !== false && ext.enabled;
  const queries = [];
  if (ext.available !== false && ext.overrideState !== undefined && ext.overrideState !== "none") {
    queries.push(q(orgExtensionOverridesQuery(orgId, ext.plugin)));
  }
  if (has("channel")) queries.push(q(channelsQuery(orgId)), q(agentsQuery(orgId)));
  if (has("identity-source")) queries.push(q(authSourcesQuery()));
  if (has("directory") && running) queries.push(q(directoryStateQuery(orgId, ext.plugin)));
  await Promise.all(queries.map((o) => qc.prefetchQuery({ ...o, retry: false })));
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
  const queries = [];
  if (has("channel")) {
    queries.push(q(channelsQuery(orgId)), q(agentsQuery(orgId)), q(orgSettingsQuery(orgId)));
  }
  if (has("identity-source")) queries.push(q(authSourcesQuery()));
  await Promise.all(queries.map((o) => qc.prefetchQuery({ ...o, retry: false })));
}

export const pluginRoutes = {
  pluginPage: {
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
  capabilityModels: {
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
  capabilityModelPlugin: {
    queries: ({ orgId, me }) =>
      canReadOrgSurface(me, orgId, "admin")
        ? [q(modelsCatalogQuery(orgId)), q(orgExtensionsQuery(orgId)), q(orgPurposesQuery(orgId))]
        : [],
  },
  capabilityWebTools: {
    queries: ({ orgId, me }) =>
      canReadOrgSurface(me, orgId, "admin")
        ? [q(extensionPointDefaultsQuery(orgId)), q(orgExtensionsQuery(orgId))]
        : [],
  },
  capabilityFilePreviews: {
    queries: ({ orgId, me }) =>
      canReadOrgSurface(me, orgId, "member")
        ? [q(orgFilePreviewersQuery(orgId)), q(orgExtensionsQuery(orgId))]
        : [],
  },
  capabilityContext: {
    queries: ({ orgId, me }) =>
      canReadOrgSurface(me, orgId, "admin")
        ? [q(orgContextProvidersQuery(orgId)), q(orgExtensionsQuery(orgId))]
        : [],
  },
  capabilityTriggerSources: {
    queries: ({ orgId, me }) =>
      canReadOrgSurface(me, orgId, "admin") ? [q(orgTriggerSourceSettingsQuery(orgId))] : [],
  },
  marketplace: {
    queries: ({ orgId, me }) =>
      canReadOrgSurface(me, orgId, "admin") ? [q(orgMarketplaceEntriesQuery(orgId, "", ""))] : [],
  },
  list: {
    queries: ({ orgId, me }) =>
      canReadOrgSurface(me, orgId, "member")
        ? [q(orgCatalogQuery(orgId)), q(orgExtensionsQuery(orgId))]
        : [],
  },
  extensions: {
    queries: ({ orgId, me }) =>
      canReadOrgSurface(me, orgId, "member")
        ? [q(orgExtensionsQuery(orgId)), q(orgCatalogQuery(orgId))]
        : [],
  },
  detail: {
    // Members up (members read it; plugin package and extension spec §1): the item, its components,
    // the org's connectors (the connectors made from its templates) and the extensions (the
    // extension's state and link; a member's list is the kernel's projection). Org admins also the
    // installs (the installed section; `org.extensions.manage`). The extension's own reads belong
    // to its page; Permissions reads the extensions, Versions the item.
    queries: ({ orgId, me, params }) => {
      if (params.itemId === undefined || !canReadOrgSurface(me, orgId, "member")) return [];
      const out = [
        q(orgCatalogItemQuery(orgId, params.itemId)),
        q(orgComponentsQuery(orgId, { itemId: params.itemId })),
        q(connectorsQuery(orgId)),
        q(orgExtensionsQuery(orgId)),
      ];
      if (atLeast(me, "admin")) out.push(q(pluginInstallsQuery(orgId)));
      return out;
    },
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
  enable: {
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
  extensionDetail: {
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
} satisfies Record<string, RouteHandlers>;
