"use client";

import {
  type Column,
  DataTable,
  DateTime,
  formatBytes,
  Stack,
  Text,
  versionLabel,
} from "@capybara-hq/design";
import { useQueries, useQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useComponentScopeText } from "../../../../../components/AdminComponents";
import { useOrigin } from "../../../../../components/CatalogParts";
import { fromManifest } from "../../../../../components/plugin-contents/from-manifest";
import { PluginContents } from "../../../../../components/plugin-contents/PluginContents";
import { ExtensionRowLink } from "../../../../../components/plugin-contents/rows";
import { Link, useSearchParams } from "../../../../../i18n/navigation";
import { ADMIN_ORG_BLANK, type AdminOrgRef } from "../../../../../lib/admin";
import type { AdminExtension } from "../../../../../lib/admin-extensions";
import {
  type CatalogItem,
  type CatalogItemDetail,
  type CatalogItemVersion,
  compareSemver,
} from "../../../../../lib/catalog";
import { useClientPaging } from "../../../../../lib/client-paging";
import {
  COMPONENT_ROUTES,
  PLATFORM_COMPONENT_KINDS,
  type PlatformComponent,
  type PlatformComponentKind,
} from "../../../../../lib/components";
import { pagedUrlOf } from "../../../../../lib/paged-url";
import { adminExtensionHref } from "../../../../../lib/plugin-surface";
import { adminOrgsPageQuery, adminOrgsQuery } from "../../../../../lib/query/admin";
import { retryOnMountOf } from "../../../../../lib/query/client";
import { adminComponentsQuery } from "../../../../../lib/query/components";
import { usePagedQuery } from "../../../../../lib/query/paged";

/** Resolve scope only from successful platform component reads. */
function usePluginComponents() {
  const reads = useQueries({
    queries: PLATFORM_COMPONENT_KINDS.map((kind) => {
      const query = adminComponentsQuery(kind);
      return { ...query, retryOnMount: retryOnMountOf(query.queryKey) };
    }),
  });
  return {
    components: reads.flatMap((read) => (read.isSuccess ? read.data.components : [])),
    loading: new Set(PLATFORM_COMPONENT_KINDS.filter((_, index) => reads[index]?.isPending)),
  };
}

function componentStateText(
  component: PlatformComponent,
  tcs: ReturnType<typeof useTranslations<"adminComponents">>,
): string {
  if (component.disabled) return tcs("state.disabled");
  if (component.pluginStopped) return tcs("state.pluginStopped");
  return tcs("orgsUsing", { n: component.onIn.length });
}

function renderScopeSlot(
  kind: PlatformComponentKind,
  component: PlatformComponent | undefined,
  loading: ReadonlySet<PlatformComponentKind>,
  tcs: ReturnType<typeof useTranslations<"adminComponents">>,
  scopeText: (c: PlatformComponent) => string,
) {
  if (loading.has(kind)) return null;
  if (component === undefined) {
    return (
      <Text variant="small" tone="muted">
        {tcs("scopeUnavailable")}
      </Text>
    );
  }
  return (
    <Stack direction="row" gap={8} align="center" wrap>
      <Text variant="small" tone={component.disabled || component.pluginStopped ? "warn" : "muted"}>
        {componentStateText(component, tcs)}
      </Text>
      <Link href={`${COMPONENT_ROUTES[component.kind]}/${encodeURIComponent(component.id)}`}>
        {component.scopeMode === "follow" ? tcs("follow") : scopeText(component)}
      </Link>
    </Stack>
  );
}

function renderDependencySlot(
  found: CatalogItem | undefined,
  catalogRead: boolean,
  t: ReturnType<typeof useTranslations<"catalog.admin.detail">>,
) {
  if (found !== undefined) {
    return (
      <Text variant="small" tone="muted">
        {t("dependencyVersions", { versions: found.versions.join(", ") })}
      </Text>
    );
  }
  if (catalogRead) {
    return (
      <Text variant="small" tone="warn">
        {t("dependencyMissing")}
      </Text>
    );
  }
  return null;
}

/**
 * Components: the contents of the version the platform runs (the one plugin contents view): the
 * extension with its client code and client components under it, skills, connector templates,
 * agent templates and themes, each with its scope (follow the plugin, or its own, linking to the
 * component), the dependencies and the translation report. The license is the page's fact.
 */
export function ComponentsTab({
  detail,
  catalog,
  extension,
}: {
  detail: CatalogItemDetail;
  /** The deployment catalog; `null` when it could not be read (dependencies are then unchecked). */
  catalog: CatalogItem[] | null;
  /** Its extension on the deployment (its state): the one it ships or shares; none off it. */
  extension: AdminExtension | undefined;
}) {
  const t = useTranslations("catalog.admin.detail");
  const tx = useTranslations("admin.extensions.status");
  const tcs = useTranslations("adminComponents");
  const locale = useLocale();
  const { components, loading } = usePluginComponents();
  const scopeText = useComponentScopeText();
  const model = fromManifest(detail, components, locale, {
    catalog,
    slots: {
      scope: (kind, c) => renderScopeSlot(kind, c, loading, tcs, scopeText),
      extensionLines: (client, ui) => (
        <Stack gap={4}>
          {client !== null && (
            <Text variant="small" tone="muted">
              {t("clientFiles", { files: client.files })}
            </Text>
          )}
          {ui.length > 0 && (
            <Text variant="small" tone="muted">
              {t("uiComponents", { ids: ui.join(", ") })}
            </Text>
          )}
        </Stack>
      ),
      dependency: (found, catalogRead) => renderDependencySlot(found, catalogRead, t),
      // The extension is configured on its own page: its deployment state and the link there,
      // only while it is on the deployment (an extension page exists for it).
      extension: (name) =>
        extension?.name === name ? (
          <ExtensionRowLink href={adminExtensionHref({ name })} state={tx(extension.status)} />
        ) : null,
    },
  });
  return <PluginContents model={model} audience="platform" stage="detail" />;
}

/**
 * The Scope tab: who the scope gives the plugin to. Scope "all": every org, read page by page
 * (table pagination spec §2.3) under its own names in the address (`orgsPage`, `orgsSize`); scope
 * "named": the named orgs, named from the org list and paged on the client. Run state (each org's
 * directory sync) is the extension page's (plugin package and extension spec §1, §3).
 */
export function OrgsTab({ item }: { item: CatalogItem }) {
  const t = useTranslations("catalog.admin.detail");
  let table = null;
  if (item.scope === "all") {
    table = <AllOrgsTable />;
  } else if (item.scope === "named") {
    table = <NamedOrgsTable ids={item.scopeOrgs} />;
  }
  return (
    <Stack gap={12}>
      <Text variant="prose" tone="muted">
        {t(`orgsHint.${item.scope}`, { n: item.enabledOrgs })}
      </Text>
      {table}
    </Stack>
  );
}

/** The address prefix of the Scope tab's table. */
const ORGS_PREFIX = "orgs";

function useOrgColumns(): Column<AdminOrgRef>[] {
  const t = useTranslations("catalog.admin.detail");
  return [
    { key: "name", header: t("orgColumns.name"), cell: (o) => o.name },
    { key: "slug", header: t("orgColumns.slug"), tone: "muted", cell: (o) => o.slug },
  ];
}

function tableStateOf(state: string): "ready" | "loading" | "error" {
  if (state === "ready") return "ready";
  if (state === "loading") return "loading";
  return "error";
}

/** Every org, read page by page (the tab opens after the first paint: its first page is read then). */
function AllOrgsTable() {
  const t = useTranslations("catalog.admin.detail");
  const columns = useOrgColumns();
  const initial = pagedUrlOf(useSearchParams(), ADMIN_ORG_BLANK, ORGS_PREFIX);
  const p = usePagedQuery(adminOrgsPageQuery, initial, { prefix: ORGS_PREFIX });
  return (
    <DataTable
      label={t("tabs.scope")}
      columns={columns}
      rows={p.rows}
      {...(p.state === "ready" ? { paging: p.paging } : {})}
      rowKey={(o) => o.id}
      state={tableStateOf(p.state)}
      error={{ code: p.code || "unknown", onRetry: p.retry }}
      empty={{ title: t("orgsEmpty") }}
    />
  );
}

/** The named orgs, their names from the org list (an org it does not hold shows its id). */
function NamedOrgsTable({ ids }: { ids: string[] }) {
  const t = useTranslations("catalog.admin.detail");
  const columns = useOrgColumns();
  const oq = adminOrgsQuery();
  const orgs = useQuery({ ...oq, retryOnMount: retryOnMountOf(oq.queryKey) });
  const all = orgs.data?.orgs ?? [];
  const rows = ids.map((id) => all.find((o) => o.id === id) ?? { id, slug: "—", name: id });
  const paged = useClientPaging(rows, { prefix: ORGS_PREFIX });
  return (
    <DataTable
      label={t("tabs.scope")}
      columns={columns}
      rows={paged.rows}
      paging={paged.paging}
      rowKey={(o) => o.id}
      state={orgs.data === undefined && orgs.isPending ? "loading" : "ready"}
      empty={{ title: t("orgsEmpty") }}
    />
  );
}

function versionRowMenu(
  v: CatalogItemVersion,
  platformVersion: string,
  ta: ReturnType<typeof useTranslations<"catalog.admin.detail.actions">>,
  onMove: (version: string) => void,
) {
  if (v.version === platformVersion) return [];
  const isNewer = (compareSemver(v.version, platformVersion) ?? 0) > 0;
  return [
    {
      label: ta(isNewer ? "update" : "rollback", { version: versionLabel(v.version) }),
      onSelect: () => onMove(v.version),
    },
  ];
}

/**
 * Versions tab: each imported version. With `onMove` (a platform plugin that can move) a row other
 * than the platform's version has a menu moving the platform to it: update to a newer one, roll
 * back to an older one (the platform update preview, spec §7.1; rollback stays here, maintainer
 * decision 2026-11-13).
 */
export function Versions({
  versions,
  platformVersion,
  onMove,
}: {
  versions: CatalogItemVersion[];
  platformVersion: string;
  onMove?: (version: string) => void;
}) {
  const t = useTranslations("catalog.admin.detail.versionColumns");
  const ta = useTranslations("catalog.admin.detail.actions");
  const tv = useTranslations("catalog.versionSource");
  const tf = useTranslations("catalog.admin.detail.format");
  const origin = useOrigin();
  const columns: Column<CatalogItemVersion>[] = [
    { key: "version", header: t("version"), cell: (v) => versionLabel(v.version) },
    { key: "source", header: t("source"), cell: (v) => tv(v.source) },
    {
      key: "format",
      header: t("format"),
      cell: (v) => (v.sourceFormat === "claude-code" ? tf("claudeCode") : tf("capybara")),
    },
    { key: "ref", header: t("ref"), tone: "muted", cell: (v) => v.sourceRef },
    {
      key: "origin",
      header: t("origin"),
      tone: "muted",
      cell: (v) => (v.sourceDetail === null ? "—" : origin(v.sourceDetail)),
    },
    { key: "size", header: t("size"), tone: "muted", cell: (v) => formatBytes(v.size) },
    {
      key: "imported",
      header: t("imported"),
      tone: "muted",
      cell: (v) => <DateTime value={v.importedAt} />,
    },
  ];
  return (
    <DataTable
      label={t("version")}
      columns={columns}
      rows={versions}
      rowKey={(v) => v.version}
      state="ready"
      empty={{ title: "—" }}
      {...(onMove !== undefined
        ? { rowMenu: (v: CatalogItemVersion) => versionRowMenu(v, platformVersion, ta, onMove) }
        : {})}
    />
  );
}
