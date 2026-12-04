"use client";

import {
  Avatar,
  Badge,
  type Column,
  DataTable,
  DateTime,
  ListPage,
  PersonName,
  Select,
  Stack,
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
  ADMIN_AGENT_BLANK,
  type AdminAgentFilters,
  type AdminAgentRow,
  adminAvatarValue,
} from "../../../../lib/admin-items";
import type { PagedUrl } from "../../../../lib/paged-url";
import { adminOrgsQuery } from "../../../../lib/query/admin";
import { adminAgentsQuery } from "../../../../lib/query/admin-items";
import { retryOnMountOf } from "../../../../lib/query/client";
import { usePagedQuery } from "../../../../lib/query/paged";
import { useAdmin } from "../../../../lib/query/workspace";
import NotFound from "../../not-found";

/**
 * `/admin/agents` (super admins; spec 2026-11-10-admin-agents-connectors §3.2): every org's live
 * agents, under the header tabs 智能体 / 模板. Columns: the avatar and name, the org, the owner (a
 * 待重新指派 chip while the agent waits for a new owner), the visibility, the template it was
 * created from, the update time. Read page by page (table pagination spec §2.3, no snapshot):
 * Pagination from 600, the rows' end below. The org filter sits in the filter row (an unlabelled
 * select whose values name themselves, with Clear filters; maintainer decision #41), the name
 * search in the page head; the page, size and filters live in the address
 * (`?page=&size=&orgId=&q=`; the layout prefetched that page and the orgs on a first load), and a
 * filter change goes back to page 1. A row opens the agent's detail.
 */
export default function AdminAgentsView({ initial }: { initial: PagedUrl<AdminAgentFilters> }) {
  const gate = useAdmin();
  if (gate.kind === "pending") return null;
  if (gate.kind === "noAccess") return <NoAccess need={gate.need} />;
  return <AdminAgents initial={initial} />;
}

type T = ReturnType<typeof useTranslations<"adminItems.agents">>;

/** The table's columns (the loading table draws the same header). */
const agentColumns = (t: T): Column<AdminAgentRow>[] => [
  {
    key: "name",
    header: t("columns.name"),
    cell: (a) => (
      <Stack direction="row" gap={8} align="center">
        <Avatar value={adminAvatarValue(a.avatar)} name={a.name} size={24} />
        <Text truncate>{a.name}</Text>
      </Stack>
    ),
  },
  { key: "org", header: t("columns.org"), cell: (a) => a.orgName },
  {
    key: "owner",
    header: t("columns.owner"),
    cell: (a) => (
      <Stack direction="row" gap={8} align="center">
        <PersonName name={a.ownerName} avatarUrl={a.ownerAvatarUrl} size={16} />
        {a.needsReassignment && <Badge tone="warn">{t("needsReassignment")}</Badge>}
      </Stack>
    ),
  },
  {
    key: "visibility",
    header: t("columns.visibility"),
    tone: "muted",
    cell: (a) => t(`visibility.${a.visibility}`),
  },
  {
    key: "from",
    header: t("columns.from"),
    tone: "muted",
    cell: (a) => a.createdFrom?.name ?? "—",
  },
  {
    key: "skillsOff",
    header: t("columns.skillsOff"),
    tone: "muted",
    fit: true,
    cell: (a) => String(a.skillsOff),
  },
  {
    key: "updated",
    header: t("columns.updated"),
    tone: "muted",
    fit: true,
    cell: (a) => <DateTime value={a.updatedAt} />,
  },
];

function AdminAgents({ initial }: { initial: PagedUrl<AdminAgentFilters> }) {
  const scope = usePagePath("admin");
  const pw = usePathWord("admin");
  const t = useTranslations("adminItems.agents");
  const ti = useTranslations("adminItems.tabs");
  const router = useRouter();
  const countOf = usePagedCount();
  const p = usePagedQuery(adminAgentsQuery, initial);
  const f = usePagedSearch(p, ADMIN_AGENT_BLANK, t("search"));
  const oq = adminOrgsQuery();
  const orgs = useQuery({ ...oq, retryOnMount: retryOnMountOf(oq.queryKey) }).data?.orgs ?? [];
  if (p.state === "notFound") return <NotFound />;
  if (p.state === "error") return <ErrorFrame reset={p.retry} />;

  const orgOptions = [
    { value: "", label: t("filters.allOrgs") },
    ...orgs.map((o) => ({ value: o.id, label: o.name })),
  ];
  // An org in the address missing from the list keeps an option, so the filter and the select agree
  const orgId = p.filters.orgId;
  if (orgId !== "" && !orgOptions.some((o) => o.value === orgId)) {
    orgOptions.push({ value: orgId, label: orgId });
  }
  const count = countOf(p.answer);
  const header = {
    path: [...scope, pw("agents")],
    title: t("title"),
    description: t("description"),
    ...adminItemTabs("agents", "items", { items: ti("agents"), templates: ti("templates") }),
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
      <ClearFilters show={f.any} onClear={f.clear} />
    </>
  );
  const filterCount = orgId !== "" ? 1 : 0;
  const columns = agentColumns(t);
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
        <DataTable<AdminAgentRow>
          label={t("listLabel")}
          columns={columns}
          rows={p.rows}
          rowKey={(a) => a.id}
          rowLabel={(a) => a.name}
          state="ready"
          empty={{ title: t("empty"), hint: t("emptyHint") }}
          {...(p.filtered && { noResults: { description: t("noMatch"), onClear: f.clear } })}
          paging={p.paging}
          onOpen={(a) => router.push(`/admin/agents/${encodeURIComponent(a.id)}`)}
        />
      )}
    </ListPage>
  );
}
