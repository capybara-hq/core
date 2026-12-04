"use client";

import {
  type Column,
  DataTable,
  DateTime,
  EmptyState,
  ListPage,
  Select,
  StatusMark,
  Text,
} from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { ErrorFrame } from "../../../components/ErrorFrame";
import { NoAccess } from "../../../components/NoAccess";
import { ClearFilters, NewerRows } from "../../../components/paged-table";
import { usePagePath, usePathWord } from "../../../components/shell/path";
import { useRouter } from "../../../i18n/navigation";
import { evalsTabs } from "../../../lib/evals-tabs";
import { roleAtLeast } from "../../../lib/members";
import type { PagedArgs, PagedUrl } from "../../../lib/paged-url";
import { agentsQuery } from "../../../lib/query/agents";
import { retryOnMountOf } from "../../../lib/query/client";
import { usePagedQuery } from "../../../lib/query/paged";
import { trajectoriesQuery } from "../../../lib/query/trajectories";
import { useWorkspace } from "../../../lib/query/workspace";
import {
  RUN_STATUSES,
  runStatusMark,
  TRAJECTORY_BLANK,
  type TrajectoryFilters,
  type TrajectoryListItem,
} from "../../../lib/trajectories";
import NotFound from "../not-found";

/**
 * `/trajectories`: the runs (the trajectory viewer's list, ListPage). Org admins see every
 * conversation, an agent owner only their agents' (the kernel decides). The header tabs link to the
 * eval sets. Read page by page on a time snapshot (table pagination spec §2.3): Pagination from
 * 600, the rows' end below, and the line "N new · Refresh" while conversations moved since the
 * snapshot. The agent and status filters sit in the filter row (unlabelled selects whose values
 * name themselves, with Clear filters; maintainer decision #41); the page, size, snapshot and
 * filters live in the address (`?page=&size=&asOf=&agentId=&status=`; `?agentId=` presets the
 * agent: the agent page's "Runs" link), the layout prefetched that page and the agents on a first
 * load, and a filter change goes back to page 1 of a new snapshot. The list is metadata only (no
 * audit); a row opens the trajectory.
 *
 * Org admins see both views of evals and runs (eval sets are evals.manage); a member who owns
 * agents sees only their runs, titled "Runs", with no tabs (R1). The agents are a section (the
 * filter then offers only what the query names).
 */
export default function TrajectoriesView({ initial }: { initial: PagedUrl<TrajectoryFilters> }) {
  const ws = useWorkspace({ min: "member" });
  if (ws.kind === "pending" || ws.kind === "noOrg") return null;
  if (ws.kind === "noAccess") return <NoAccess need={ws.need} />;
  return <Trajectories orgId={ws.orgId} admin={roleAtLeast(ws.role, "admin")} initial={initial} />;
}

function Trajectories({
  orgId,
  admin,
  initial,
}: {
  orgId: string;
  admin: boolean;
  initial: PagedUrl<TrajectoryFilters>;
}) {
  const scope = usePagePath("org");
  const pw = usePathWord("org");
  const t = useTranslations("trajectories");
  const router = useRouter();
  const agentsQ = agentsQuery(orgId);
  const agents = useQuery({ ...agentsQ, retryOnMount: retryOnMountOf(agentsQ.queryKey) }).data;
  const p = usePagedQuery(
    (args: PagedArgs<TrajectoryFilters>) => trajectoriesQuery(orgId, args),
    initial,
  );
  if (p.state === "notFound") return <NotFound />;
  if (p.state === "error") return <ErrorFrame reset={p.retry} />;
  const { agentId } = p.filters;
  const status = (RUN_STATUSES as readonly string[]).includes(p.filters.status)
    ? p.filters.status
    : "";
  const set = (patch: Partial<TrajectoryFilters>) => p.setFilters({ ...p.filters, ...patch });
  const clear = () => p.setFilters(TRAJECTORY_BLANK);
  const agentOptions = [
    { value: "", label: t("filters.allAgents") },
    ...(agents?.agents ?? []).map((a) => ({ value: a.id, label: a.definition.name || a.id })),
  ];
  // A preset agent missing from the list (deleted, or the agents could not be read) keeps an
  // option, so the filter and the select agree
  if (agentId !== "" && !agentOptions.some((o) => o.value === agentId)) {
    agentOptions.push({ value: agentId, label: agentId });
  }
  const filterCount = (agentId !== "" ? 1 : 0) + (status !== "" ? 1 : 0);
  const filterFields = (
    <>
      <Select
        aria-label={t("filters.agent")}
        value={agentId}
        onChange={(e) => set({ agentId: e.target.value })}
        options={agentOptions}
      />
      <Select
        aria-label={t("filters.status")}
        value={status}
        onChange={(e) => set({ status: e.target.value })}
        options={[
          { value: "", label: t("filters.allStatuses") },
          ...RUN_STATUSES.map((s) => ({ value: s, label: t(`status.${s}`) })),
        ]}
      />
      <ClearFilters show={filterCount > 0} onClear={clear} />
    </>
  );

  const columns: Column<TrajectoryListItem>[] = [
    {
      key: "title",
      header: t("columns.title"),
      compact: "title",
      cell: (r) => (
        <Text truncate tone={r.title === null ? "muted" : "ink"}>
          {r.title ?? t("untitled")}
        </Text>
      ),
    },
    {
      key: "agent",
      header: t("columns.agent"),
      compact: "subtitle",
      cell: (r) => r.agentName || r.agentId,
    },
    {
      key: "status",
      header: t("columns.status"),
      compact: "trailing",
      cell: (r) =>
        r.lastRun === null ? (
          <Text tone="muted">{t("noRun")}</Text>
        ) : (
          <StatusMark
            status={runStatusMark(r.lastRun.status)}
            label={t(`status.${r.lastRun.status}`)}
          />
        ),
    },
    {
      key: "updated",
      header: t("columns.updated"),
      compact: "meta",
      tone: "muted",
      cell: (r) => <DateTime value={r.updatedAt} />,
    },
  ];

  const loading = p.state === "loading";
  const nothingYet = !loading && !p.filtered && p.rows.length === 0 && p.paging.page === 1;
  return (
    <ListPage
      header={{
        path: [...scope, pw("trajectories")],
        ...(admin
          ? { title: t("title"), tabs: evalsTabs(t), activeTab: "runs" }
          : { title: t("tabs.runs") }),
      }}
      filters={filterFields}
      filterCount={filterCount}
    >
      {nothingYet ? (
        <EmptyState text={t("empty")} />
      ) : (
        <NewerRows newer={p.newer} onRefresh={p.refreshNewer}>
          <DataTable<TrajectoryListItem>
            label={t("title")}
            columns={columns}
            rows={p.rows}
            rowKey={(r) => r.conversationId}
            rowLabel={(r) => r.title ?? t("untitled")}
            state={loading ? "loading" : "ready"}
            empty={{ title: t("empty"), hint: t("emptyHint") }}
            {...(p.filtered && { noResults: { description: t("noMatch"), onClear: clear } })}
            onOpen={(r) => router.push(`/trajectories/${encodeURIComponent(r.conversationId)}`)}
            {...(loading ? {} : { paging: p.paging })}
          />
        </NewerRows>
      )}
    </ListPage>
  );
}
