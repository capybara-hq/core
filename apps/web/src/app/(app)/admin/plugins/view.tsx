"use client";

import {
  CellTitle,
  type Column,
  DataTable,
  initialOf,
  ListPage,
  Stack,
  Switch,
  Text,
  versionLabel,
} from "@capybara-hq/design";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useState } from "react";
import { ExtensionStatusMark } from "../../../../components/AdminExtensionParts";
import { useCatalogErrorLines, useSourceLabel } from "../../../../components/CatalogParts";
import { ErrorFrame } from "../../../../components/ErrorFrame";
import { useCapabilityLabel } from "../../../../components/ExtensionTabs";
import { NoAccess } from "../../../../components/NoAccess";
import {
  useComponentsLabel,
  usePluginsHead,
  useScopeLabel,
} from "../../../../components/PluginsHead";
import { KeptDataExtensions } from "../../../../components/plugins/ExtensionDbLogin";
import {
  PluginStatusText,
  usePlatformPluginStatus,
} from "../../../../components/plugins/PluginStatus";
import { usePagePath, usePathWord } from "../../../../components/shell/path";
import { useRouter } from "../../../../i18n/navigation";
import {
  type AdminExtension,
  adminExtensionNeedsAttention,
  displaySource,
  sortedAdminExtensions,
} from "../../../../lib/admin-extensions";
import { issueLines } from "../../../../lib/api";
import {
  type CatalogItem,
  displayNameOf,
  importMarketplaceEntry,
  importPageHref,
  ownerOrgOf,
  shareGated,
} from "../../../../lib/catalog";
import { useClientPaging } from "../../../../lib/client-paging";
import {
  CAPABILITY_TABS,
  capabilityOfPoint,
  type ExtensionTab,
  inTab,
  matchesSearch,
  parseExtensionTab,
} from "../../../../lib/extension-capabilities";
import { extensionLabel, labelLocale } from "../../../../lib/extension-label";
import { adminDeploymentExtensionHref, adminExtensionHref } from "../../../../lib/plugin-surface";
import {
  adminExtensionsQuery,
  catalogItemsQuery,
  marketplacesQuery,
  stagedImportQuery,
} from "../../../../lib/query/admin";
import { retryOnMountOf } from "../../../../lib/query/client";
import { useAppMutation } from "../../../../lib/query/mutation";
import { usePageQuery } from "../../../../lib/query/page-query";
import { useAdmin } from "../../../../lib/query/workspace";
import { useUrlTab } from "../../../../lib/url-tab";
import { useErrorMessage } from "../../../../lib/use-error-message";
import NotFound from "../../not-found";

/**
 * `/admin/plugins`: the deployment's plugins (super admins, the Installed tab of the one Plugins
 * surface; org usability spec "Super admin", layout A). A record list (ListPage + DataTable):
 * Package (icon, name, version, source, what it brings, the Claude Code and owner notes),
 * Availability (built in, the scope with its named orgs, an org's upload and whether it is shared,
 * how many orgs use it) and Status (a builtin row's disabled switch "Built in · locked on";
 * Permissions to confirm linking to the Pending tab; its extension waiting for approval or
 * configuration, failed or in conflict linking to the Extension tab; Off; Update available;
 * Running). The row menu holds Update to <version> (it stages the marketplace's newer version and
 * opens the one wizard; a refusal is the list's fail callout) and Confirm permissions. A warn
 * callout names the extensions that need attention (one: a link to it), and the capability filter
 * narrows both tables to the plugins whose extension provides it. Under the table, the Deployment
 * extensions (extensions without a single canonical plugin: declared in the startup config,
 * or shipped by several plugins), each opening its own page (`/admin/plugins/extensions/<name>`);
 * a locked one says why. The head (shared by the three tabs) holds Upload plugin package; the
 * search narrows by name. From the query cache (the layout prefetched the items, the extensions
 * and the head's counts on a first load); the marketplaces (source labels) and the orgs (named
 * scope) are sections.
 */
export default function AdminPluginsView({ capability = "all" }: { capability?: ExtensionTab }) {
  const gate = useAdmin();
  if (gate.kind === "pending") return null;
  if (gate.kind === "noAccess") return <NoAccess need={gate.need} />;
  return <AdminPluginsRead capability={capability} />;
}

function AdminPluginsRead({ capability }: { capability: ExtensionTab }) {
  const scope = usePagePath("admin");
  const pw = usePathWord("admin");
  const head = usePluginsHead("installed");
  const read = usePageQuery(catalogItemsQuery());
  const columns = useColumnHeaders();
  if (read.kind === "notFound") return <NotFound />;
  if (read.kind === "error") return <ErrorFrame reset={read.retry} />;
  if (read.kind === "loading") {
    return (
      <ListPage
        header={{ ...head, path: [...scope, pw("plugins")] }}
        loading={{ table: { label: head.title, columns: columns, rowHeight: "roomy" } }}
      />
    );
  }
  return <AdminPlugins all={read.data.items} initialCapability={capability} />;
}

/** The plugin table's column headers (the loading shape draws the same ones). */
function useColumnHeaders(): Column<never>[] {
  const t = useTranslations("plugins.columns");
  return [
    { key: "package", header: t("package"), width: 320, cell: () => null },
    { key: "availability", header: t("availability"), cell: () => null },
    { key: "status", header: t("status"), cell: () => null },
  ];
}

function AdminPlugins({
  all,
  initialCapability,
}: {
  all: CatalogItem[];
  initialCapability: ExtensionTab;
}) {
  const scope = usePagePath("admin");
  const pw = usePathWord("admin");
  const head = usePluginsHead("installed");
  const t = useTranslations("catalog.admin");
  const td = useTranslations("catalog");
  const tc = useTranslations("plugins.columns");
  const te = useTranslations("extensions");
  const tx = useTranslations("admin.extensions");
  const locale = useLocale();
  const lang = labelLocale(locale);
  const mq = marketplacesQuery();
  const marketplaces = useQuery({ ...mq, retryOnMount: retryOnMountOf(mq.queryKey) }).data?.items;
  const xq = adminExtensionsQuery();
  const extensionsRead = useQuery({ ...xq, retryOnMount: retryOnMountOf(xq.queryKey) }).data;
  const extensions = extensionsRead?.extensions;
  const sourceLabel = useSourceLabel(marketplaces ?? []);
  const scopeLabel = useScopeLabel();
  const componentsLabel = useComponentsLabel();
  const capabilityLabel = useCapabilityLabel();
  const statusOf = usePlatformPluginStatus();
  const [q, setQ] = useState("");
  // the capability filter stays in the address (`?tab=<capability>`, none for all)
  const [capability, setCapability] = useUrlTab<ExtensionTab>(
    initialCapability,
    parseExtensionTab,
    "all",
  );
  const router = useRouter();
  const qc = useQueryClient();
  const errorMessage = useErrorMessage();
  const catalogLines = useCatalogErrorLines();
  const [notice, setNotice] = useState<{ message: string; extra: string[] }>();
  const [busy, setBusy] = useState<string>();
  // Stages the marketplace's newer version for the wizard (nothing cached changes until confirmed)
  const stage = useAppMutation({
    fn: (v: { sourceId: string; name: string; version: string }) =>
      importMarketplaceEntry({ sourceId: v.sourceId, name: v.name }, v.version),
    invalidates: () => [],
    onSuccess: (p) => qc.setQueryData(stagedImportQuery(p.stagingId).queryKey, p),
  });
  /** The marketplace's newer version of a platform plugin that can move to it, else null. */
  const updatableTo = (i: CatalogItem) =>
    ownerOrgOf(i) === null &&
    !i.pending &&
    !i.disabled &&
    i.newerInMarketplace &&
    i.marketplaceId !== null &&
    i.latestMarketplaceVersion !== null
      ? { sourceId: i.marketplaceId, version: i.latestMarketplaceVersion }
      : null;
  const update = async (i: CatalogItem, to: { sourceId: string; version: string }) => {
    if (busy !== undefined) return;
    setBusy(i.id);
    setNotice(undefined);
    try {
      const p = await stage.mutateAsync({ ...to, name: i.name });
      router.push(importPageHref(p.stagingId));
    } catch (e) {
      setNotice({ message: errorMessage(e), extra: [...issueLines(e), ...catalogLines(e)] });
    } finally {
      setBusy(undefined);
    }
  };
  // The plugin's own extension (the one its detail's Extension tab manages), by item
  const own = new Map(
    (extensions ?? []).flatMap((e) =>
      (e.canonicalItemId ?? null) === null ? [] : [[e.canonicalItemId as string, e] as const],
    ),
  );
  const needle = q.trim();
  const status = (i: CatalogItem) => statusOf(i, own.get(i.id));
  // What needs the super admin first, then the rest in the kernel's order
  const rows = all
    .filter((i) => matchesSearch(needle, i.name, displayNameOf(i, locale)))
    .filter((i) => {
      if (capability === "all") return true;
      const e = own.get(i.id);
      return e !== undefined && inTab([e], capability, (x) => x.permissions).length > 0;
    })
    .map((i, at) => ({ i, at, rank: status(i).rank === 0 ? 0 : 1 }))
    .sort((a, b) => a.rank - b.rank || a.at - b.at)
    .map((r) => r.i);
  // Extensions without a single canonical plugin in this list
  const listed = new Set(all.map((i) => i.id));
  const deployment = inTab(
    sortedAdminExtensions(extensions ?? [], locale).filter((e) => {
      const item = e.canonicalItemId ?? null;
      return item === null || !listed.has(item);
    }),
    capability,
    (e) => e.permissions,
  ).filter((e) => matchesSearch(needle, extensionLabel(e, lang), e.name));
  // Uninstalled extensions whose data is kept (split database mode); they run nothing, so a
  // capability filter leaves them out
  const kept =
    capability === "all"
      ? (extensionsRead?.dataKept ?? []).filter((e) => matchesSearch(needle, e.name))
      : [];
  // both tables load whole and page on the client; the filters send them back to page 1
  const resetKey = `${capability}|${needle}`;
  const paged = useClientPaging(rows, { resetKey });
  // The extensions needing attention, said once above the tabs (one: a link to it)
  const attention = sortedAdminExtensions(extensions ?? [], locale).filter(
    adminExtensionNeedsAttention,
  );
  const unprovided = [
    ...new Set(
      attention.flatMap((p) =>
        p.conflict?.unprovided === true ? [capabilityOfPoint(p.conflict.extensionPoint)] : [],
      ),
    ),
  ];
  const first = attention[0];
  const callout =
    notice !== undefined
      ? {
          tone: "fail" as const,
          children: (
            <Stack gap={4}>
              <Text tone="fail">{notice.message}</Text>
              {notice.extra.map((m) => (
                <Text key={m} variant="small" tone="fail">
                  {m}
                </Text>
              ))}
            </Stack>
          ),
        }
      : first !== undefined
        ? {
            tone: "warn" as const,
            children: [
              tx("callout", {
                n: attention.length,
                names: attention.map((p) => extensionLabel(p, lang)).join(", "),
              }),
              ...unprovided.map((c) => tx("calloutNoProvider", { point: capabilityLabel(c) })),
            ].join(" "),
            ...(attention.length === 1
              ? { action: { label: tx("calloutFix"), href: adminExtensionHref(first) } }
              : {}),
          }
        : undefined;
  // An org's upload: its owner, and whether its org shares it (rulings P3-1, P3-16)
  const availability = (i: CatalogItem) => {
    if (i.builtin) return t("chips.builtin");
    const owner = ownerOrgOf(i);
    return [
      ...(owner !== null
        ? [
            t("chips.owner", { org: owner.name }),
            ...(shareGated(i) ? [t("chips.notShareable")] : []),
          ]
        : []),
      scopeLabel(i),
      t("meta.orgsUsing", { n: i.enabledOrgs }),
    ].join(" · ");
  };
  const columns: Column<CatalogItem>[] = [
    {
      key: "package",
      header: tc("package"),
      width: 320,
      cell: (i) => {
        const name = displayNameOf(i, locale);
        return (
          <CellTitle
            title={name}
            initial={initialOf(name)}
            image={i.icon ?? null}
            description={[
              versionLabel(i.latestVersion),
              sourceLabel(i),
              componentsLabel(i.componentCounts),
              ...(i.sourceFormat === "claude-code" ? [t("chips.claudeCode")] : []),
              ...(i.contentChanged ? [td("contentChanged")] : []),
            ]
              .filter((x) => x !== "")
              .join(" · ")}
          />
        );
      },
    },
    { key: "availability", header: tc("availability"), wrap: true, cell: availability },
    {
      key: "status",
      header: tc("status"),
      // its links (permissions to confirm, the extension's problem) go to their own place
      interactive: true,
      cell: (i) => <PluginStatusText status={status(i)} name={displayNameOf(i, locale)} />,
    },
  ];
  // Nothing installed and no deployment extension either: the page's empty state; a deployment
  // that only runs config-declared or bootstrap extensions still lists them
  const empty =
    all.length === 0 && (extensions ?? []).length === 0
      ? {
          text: t("empty"),
          action: {
            label: t("actions.upload"),
            variant: "primary" as const,
            href: "/admin/plugins/import",
          },
        }
      : undefined;
  return (
    <ListPage
      header={{
        ...head,
        path: [...scope, pw("plugins")],
        // An empty list has nothing to search.
        ...(empty === undefined
          ? { search: { label: t("search"), value: q, onChange: setQ } }
          : {}),
      }}
      {...(empty === undefined
        ? {
            scope: {
              label: te("capabilityFilter"),
              value: capability,
              options: (["all", ...CAPABILITY_TABS] as const).map((id) => ({
                value: id,
                label: te(`tabs.${id}`),
              })),
              onChange: (v: string) => setCapability(v as ExtensionTab),
            },
          }
        : {})}
      {...(empty ? { empty } : {})}
      {...(callout !== undefined ? { callout } : {})}
    >
      <Stack gap={24}>
        <DataTable<CatalogItem>
          label={t("title")}
          columns={columns}
          rows={paged.rows}
          paging={paged.paging}
          rowKey={(i) => i.id}
          rowLabel={(i) => displayNameOf(i, locale)}
          rowHeight="roomy"
          onOpen={(i) => router.push(`/admin/plugins/${encodeURIComponent(i.id)}`)}
          rowMenu={(i) => {
            const to = updatableTo(i);
            return i.pending
              ? [{ label: t("rowConfirm"), href: "/admin/plugins/pending" }]
              : to !== null
                ? [
                    {
                      label: t("detail.actions.update", { version: versionLabel(to.version) }),
                      onSelect: () => void update(i, to),
                    },
                  ]
                : [];
          }}
          empty={{ title: all.length === 0 ? t("empty") : t("noResults") }}
          {...(needle !== "" || capability !== "all"
            ? {
                noResults: {
                  description: t("noResults"),
                  onClear: () => {
                    setQ("");
                    setCapability("all");
                  },
                },
              }
            : {})}
        />
        {deployment.length > 0 && (
          <DeploymentExtensions extensions={deployment} resetKey={resetKey} />
        )}
        {kept.length > 0 && <KeptDataExtensions rows={kept} resetKey={resetKey} />}
      </Stack>
    </ListPage>
  );
}

/** The address prefix of the deployment extensions table (`extensionsPage`, `extensionsSize`). */
const DEPLOYMENT_PREFIX = "extensions";

/**
 * Deployment extensions (a subordinate block: its heading and one DataTable): the extensions
 * without a single canonical plugin, with where they come from and their state. A required or
 * config-declared one that runs shows its disabled switch with why it is locked; one
 * that needs the super admin shows its state. A row opens the extension's own page.
 */
function DeploymentExtensions({
  extensions,
  resetKey,
}: {
  extensions: AdminExtension[];
  /** The list's filters: a change goes back to page 1. */
  resetKey: string;
}) {
  const t = useTranslations("catalog.admin.deployment");
  const tc = useTranslations("plugins.columns");
  const tx = useTranslations("admin.extensions");
  const lang = labelLocale(useLocale());
  const router = useRouter();
  // its own address names beside the plugin table's
  const paged = useClientPaging(extensions, { prefix: DEPLOYMENT_PREFIX, resetKey });
  const columns: Column<AdminExtension>[] = [
    {
      key: "package",
      header: tc("package"),
      width: 320,
      cell: (e) => {
        const label = extensionLabel(e, lang);
        return (
          <CellTitle
            title={label}
            initial={initialOf(label)}
            image={e.icon ?? null}
            description={`${e.name} · ${versionLabel(e.version)}`}
            mono
          />
        );
      },
    },
    {
      key: "availability",
      header: tc("availability"),
      cell: (e) =>
        [
          e.builtin === true ? tx("builtin") : tx(`source.${displaySource(e)}`),
          e.required && e.builtin !== true ? tx("required") : null,
          (e.sourceItemIds ?? []).length > 1
            ? t("shared", { n: (e.sourceItemIds ?? []).length })
            : null,
        ]
          .filter((x): x is string => x !== null)
          .join(" · "),
    },
    {
      key: "status",
      header: tc("status"),
      cell: (e) => {
        const why = lockedWhy(e);
        return why !== null && e.status === "enabled" ? (
          <Stack direction="row" gap={8} align="center">
            <Switch
              label={t("lockedLabel", { name: extensionLabel(e, lang) })}
              checked
              disabled
              onChange={() => {}}
            />
            <Text variant="small" tone="muted">
              {t(`locked.${why}`)}
            </Text>
          </Stack>
        ) : (
          <ExtensionStatusMark status={e.status} orgsNeedingConfig={e.orgsNeedingConfig} />
        );
      },
    },
  ];
  return (
    <Stack gap={8}>
      <Text variant="h2" as="h2">
        {t("title")}
      </Text>
      <Text variant="prose" tone="muted">
        {t("description")}
      </Text>
      <DataTable<AdminExtension>
        label={t("title")}
        columns={columns}
        rows={paged.rows}
        paging={paged.paging}
        rowKey={(e) => e.name}
        rowLabel={(e) => extensionLabel(e, lang)}
        rowHeight="roomy"
        onOpen={(e) => router.push(adminDeploymentExtensionHref(e.name))}
        empty={{ title: t("title") }}
      />
    </Stack>
  );
}

/**
 * Why the platform cannot switch an extension: required by the deployment, or declared in the
 * startup config. A built-in extension that is not required can be turned off like any install.
 */
function lockedWhy(e: AdminExtension): "required" | "config" | null {
  if (e.required) return "required";
  if (e.source === "config") return "config";
  return null;
}
