import type { QueryClient } from "@tanstack/react-query";
import type { AdminExtension } from "../../admin-extensions";
import {
  type CatalogItem,
  ownerOrgOf,
  type PlatformUpdatePreview,
  type PluginPrepared,
} from "../../catalog";
import { PLATFORM_COMPONENT_KINDS } from "../../components";
import { pointsOf } from "../../extension-capabilities";
import { labelLocale } from "../../extension-label";
import { targetApprovalScope } from "../../permission-review";
import { missingExtensionSources } from "../../platform-extension-sources";
import {
  adminExtensionOrgCountsQuery,
  adminExtensionQuery,
  adminExtensionsQuery,
  adminOrgsQuery,
  browserKillsQuery,
  catalogItemQuery,
  catalogItemsQuery,
  channelSummaryQuery,
  deploymentRequestsQuery,
  deploymentSettingsQuery,
  e2bTemplateQuery,
  extensionConfigQuery,
  extensionPermissionReviewQuery,
  loginSourcesQuery,
  marketplacesQuery,
  pendingPluginsQuery,
  permissionInventoryQuery,
  stagedImportQuery,
  stagedUpdatePreviewQuery,
} from "../admin";
import { adminComponentsQuery } from "../components";
import { platformDirectoryOrgsQuery } from "../directory";
import { deploymentGuidesQuery } from "../setup";
import { deploymentCheckStatesQuery } from "../setup-checks";
import { q, type RouteHandlers, superAdmin } from "./types";

/** The admin plugin head's counts: pending plugins, requests and revision reviews. */
const pluginsHead = () => [
  q(pendingPluginsQuery()),
  q(deploymentRequestsQuery()),
  q(permissionInventoryQuery()),
];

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
  const tasks: Promise<unknown>[] = [
    qc.prefetchQuery({ ...adminExtensionOrgCountsQuery([name]), retry: false }),
    qc.prefetchQuery({ ...browserKillsQuery(name), retry: false }),
    // the revision's grant state: the callout leading to the confirm page (#1512)
    qc.prefetchQuery({ ...permissionInventoryQuery(), retry: false }),
    qc
      .prefetchQuery({ ...guidesQuery, retry: false })
      .then(() =>
        Promise.all(
          (qc.getQueryData<{ id: string }[]>(guidesQuery.queryKey) ?? []).map((g) =>
            qc.prefetchQuery({ ...deploymentCheckStatesQuery(name, g.id), retry: false }),
          ),
        ),
      ),
  ];
  if (name === "device-e2b") {
    tasks.push(qc.prefetchQuery({ ...e2bTemplateQuery(), retry: false }));
  }
  if (pointsOf(ext.permissions).includes("identity-source")) {
    tasks.push(qc.prefetchQuery({ ...loginSourcesQuery(), retry: false }));
  }
  // the capability sections' state: channel connections across orgs, every org's directory sync
  if (ext.provides.some((p) => p.startsWith("channel@"))) {
    tasks.push(qc.prefetchQuery({ ...channelSummaryQuery(name), retry: false }));
  }
  if (ext.provides.some((p) => p.startsWith("directory@"))) {
    tasks.push(qc.prefetchQuery({ ...platformDirectoryOrgsQuery(name), retry: false }));
  }
  if (ext.client != null) {
    tasks.push(qc.prefetchQuery({ ...deploymentSettingsQuery(), retry: false }));
    if ((ext.clientReports ?? []).some((r) => r.orgId !== null)) {
      tasks.push(qc.prefetchQuery({ ...adminOrgsQuery(), retry: false }));
    }
  }
  await Promise.all(tasks);
}

export const adminPluginRoutes = {
  list: {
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
  extensions: {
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
  extensionPermissions: {
    queries: ({ me, params, search }) =>
      superAdmin(me) && params.name !== undefined
        ? [
            q(extensionPermissionReviewQuery(params.name, targetApprovalScope(search))),
            q(adminExtensionQuery(params.name)),
          ]
        : [],
  },
  extensionDetail: {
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
  detail: {
    // The item, the marketplaces (its source), the catalog (its dependencies, the head's count),
    // the orgs (its named scope, the scope dialog), the platform components (the contents'
    // names, descriptions, scopes and links) and the deployment's extensions (the extension row's
    // state and link, the shared-extension link); `?tab=permissions` also the permission
    // inventory (each revision's grant). The extension's own reads belong to its page.
    queries: ({ me, params, search }) => {
      if (!superAdmin(me) || params.itemId === undefined) return [];
      const out = [
        q(catalogItemQuery(params.itemId)),
        q(marketplacesQuery()),
        q(catalogItemsQuery()),
        q(adminOrgsQuery()),
        ...PLATFORM_COMPONENT_KINDS.map((kind) => q(adminComponentsQuery(kind))),
        q(adminExtensionsQuery()),
      ];
      if (search.get("tab") === "permissions") out.push(q(permissionInventoryQuery()));
      return out;
    },
  },
  import: {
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
  pending: {
    // The plugins waiting for a confirmation and the requests (the page and the head's counts),
    // the items, revision inventory and installed extensions for review links.
    queries: ({ me }) =>
      superAdmin(me) ? [...pluginsHead(), q(catalogItemsQuery()), q(adminExtensionsQuery())] : [],
  },
  inventory: {
    queries: ({ me }) => (superAdmin(me) ? [...pluginsHead(), q(catalogItemsQuery())] : []),
  },
} satisfies Record<string, RouteHandlers>;
