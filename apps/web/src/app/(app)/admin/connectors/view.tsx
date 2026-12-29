"use client";

import {
  type Column,
  DataTable,
  DateTime,
  ListPage,
  PersonName,
  Select,
  StatusMark,
  Text,
} from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { adminItemTabs } from "../../../../components/admin-item-tabs";
import { ErrorFrame } from "../../../../components/ErrorFrame";
import { NoAccess } from "../../../../components/NoAccess";
import { ClearFilters, usePagedCount, usePagedSearch } from "../../../../components/paged-table";
import { usePagePath, usePathWord } from "../../../../components/shell/path";
import { useRouter } from "../../../../i18n/navigation";
import {
  ADMIN_CONNECTOR_BLANK,
  type AdminConnectorFilters,
  type AdminConnectorRow,
  connectorStatusOf,
} from "../../../../lib/admin-items";
import type { PagedUrl } from "../../../../lib/paged-url";
import { adminOrgsQuery } from "../../../../lib/query/admin";
import { adminConnectorsQuery } from "../../../../lib/query/admin-items";
import { retryOnMountOf } from "../../../../lib/query/client";
import { usePagedQuery } from "../../../../lib/query/paged";
import { useAdmin } from "../../../../lib/query/workspace";
import NotFound from "../../not-found";

/**
 * `/admin/connectors` (super admins; spec 2026-11-10-admin-agents-connectors §3.4): every org's
 * live connectors, under the header tabs 连接器 / 模板. Columns: the name, the org, the kind (its
 * connector extension), the template it came from, the status, the tool count, the last tool sync
 * and who created it. Read page by page (table pagination spec §2.3, no snapshot): Pagination from
 * 600, the rows' end below. The org and status filters sit in the filter row (unlabelled selects
 * whose values name themselves, with Clear filters; maintainer decision #41), the name search in
 * the page head; the page, size and filters live in the address (`?page=&size=&orgId=&status=&q=`;
 * the layout prefetched that page and the orgs on a first load), and a filter change goes back to
 * page 1. A row opens the connector's detail.
 */
export default function AdminConnectorsView({
  initial,
}: {
  initial: PagedUrl<AdminConnectorFilters>;
}) {
  const gate = useAdmin();
  if (gate.kind === "pending") return null;
  if (gate.kind === "noAccess") return <NoAccess need={gate.need} />;
  return <AdminConnectors initial={initial} />;
}

type T = ReturnType<typeof useTranslations<"adminItems.connectors">>;

/** The table's columns (the loading table draws the same header). */
const connectorColumns = (t: T): Column<AdminConnectorRow>[] => [
  { key: "name", header: t("columns.name"), cell: (c) => <Text truncate>{c.name}</Text> },
  { key: "org", header: t("columns.org"), cell: (c) => c.orgName },
  { key: "kind", header: t("columns.kind"), tone: "muted", cell: (c) => c.connector },
  {
    key: "from",
    header: t("columns.from"),
    tone: "muted",
    cell: (c) => {
      if (c.platformTemplateId !== null) return c.templateName ?? t("fromPlatform");
      if (c.catalogItemId !== null) return t("fromCatalog");
      return "—";
    },
  },
  {
    key: "status",
    header: t("columns.status"),
    fit: true,
    cell: (c) => (
      <StatusMark
        status={c.status === "active" ? "success" : "cancelled"}
        label={t(`status.${c.status}`)}
      />
    ),
  },
  { key: "tools", header: t("columns.tools"), tone: "muted", fit: true, cell: (c) => c.toolCount },
  {
    key: "synced",
    header: t("columns.synced"),
    tone: "muted",
    fit: true,
    cell: (c) => (c.toolsSyncedAt === null ? t("never") : <DateTime value={c.toolsSyncedAt} />),
  },
  {
    key: "createdBy",
    header: t("columns.createdBy"),
    tone: "muted",
    cell: (c) =>
      c.createdByName === null ? (
        t("system")
      ) : (
        <PersonName name={c.createdByName} avatarUrl={c.createdByAvatarUrl} size={16} />
      ),
  },
];

function AdminConnectors({ initial }: { initial: PagedUrl<AdminConnectorFilters> }) {
  const scope = usePagePath("admin");
  const pw = usePathWord("admin");
  const t = useTranslations("adminItems.connectors");
  const ti = useTranslations("adminItems.tabs");
  const router = useRouter();
  const countOf = usePagedCount();
  const p = usePagedQuery(adminConnectorsQuery, initial);
  const f = usePagedSearch(p, ADMIN_CONNECTOR_BLANK, t("search"));
  const oq = adminOrgsQuery();
  const orgs = useQuery({ ...oq, retryOnMount: retryOnMountOf(oq.queryKey) }).data?.orgs ?? [];
  if (p.state === "notFound") return <NotFound />;
  if (p.state === "error") return <ErrorFrame reset={p.retry} />;

  const orgOptions = [
    { value: "", label: t("filters.allOrgs") },
    ...orgs.map((o) => ({ value: o.id, label: o.name })),
  ];
  // An org in the address missing from the list keeps an option, so the filter and the select agree
  const { orgId } = p.filters;
  if (orgId !== "" && !orgOptions.some((o) => o.value === orgId)) {
    orgOptions.push({ value: orgId, label: orgId });
  }
  const status = connectorStatusOf(p.filters.status);
  const count = countOf(p.answer);
  const header = {
    path: [...scope, pw("connectors")],
    title: t("title"),
    description: t("description"),
    ...adminItemTabs("connectors", "items", {
      items: ti("connectors"),
      templates: ti("templates"),
    }),
    search: f.search,
    ...(count !== undefined ? { count } : {}),
  };
  const filters = (
    <>
      <Select
        aria-label={t("filters.org")}
        value={orgId}
        onChange={(e) => f.set({ orgId: e.target.value })}
        options={orgOptions}
      />
      <Select
        aria-label={t("filters.status")}
        value={status}
        onChange={(e) => f.set({ status: connectorStatusOf(e.target.value) })}
        options={[
          { value: "", label: t("filters.allStatuses") },
          { value: "active", label: t("status.active") },
          { value: "disabled", label: t("status.disabled") },
        ]}
      />
      <ClearFilters show={f.any} onClear={f.clear} />
    </>
  );
  const filterCount = (orgId !== "" ? 1 : 0) + (status !== "" ? 1 : 0);
  const columns = connectorColumns(t);
  if (p.state === "loading") {
    return (
      <ListPage
        header={header}
        filters={filters}
        filterCount={filterCount}
        loading={{ table: { label: t("listLabel"), columns } }}
      />
    );
  }
  const nothingYet = !p.filtered && p.rows.length === 0 && p.paging.page === 1;
  return (
    <ListPage
      header={header}
      filters={filters}
      filterCount={filterCount}
      {...(nothingYet ? { empty: { text: t("empty") } } : {})}
    >
      {!nothingYet && (
        <DataTable<AdminConnectorRow>
          label={t("listLabel")}
          columns={columns}
          rows={p.rows}
          rowKey={(c) => c.id}
          rowLabel={(c) => c.name}
          state="ready"
          empty={{ title: t("empty"), hint: t("emptyHint") }}
          {...(p.filtered && { noResults: { description: t("noMatch"), onClear: f.clear } })}
          paging={p.paging}
          onOpen={(c) => router.push(`/admin/connectors/${encodeURIComponent(c.id)}`)}
        />
      )}
    </ListPage>
  );
}
