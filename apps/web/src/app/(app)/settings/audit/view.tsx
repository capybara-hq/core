"use client";

import { DataTable, SettingsPage } from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import {
  AuditTable,
  useAuditColumns,
  useAuditCount,
  useAuditFilterBar,
} from "../../../../components/audit-log";
import { ErrorFrame } from "../../../../components/ErrorFrame";
import { NoAccess } from "../../../../components/NoAccess";
import { useOrgSettingsNav } from "../../../../components/settings-nav";
import { usePagePath, usePathWord } from "../../../../components/shell/path";
import type { AuditEvent } from "../../../../lib/admin";
import { AUDIT_BLANK, type AuditFilters } from "../../../../lib/audit-filters";
import type { PagedArgs, PagedUrl } from "../../../../lib/paged-url";
import { retryOnMountOf } from "../../../../lib/query/client";
import { usePagedQuery } from "../../../../lib/query/paged";
import { orgAuditActorsQuery, orgAuditQuery } from "../../../../lib/query/settings";
import { useWorkspace } from "../../../../lib/query/workspace";
import NotFound from "../../not-found";

/**
 * `/settings/audit`: the org's audit log (SettingsPage, group Organization; `org.update`, org
 * admins): the org's own events, newest first, read page by page on a snapshot with the audit
 * filter bar (table pagination spec §2, §3): Pagination from 600, the rows' end below. The page,
 * size, snapshot and filters live in the address (`initial` is what the server props read); the
 * layout prefetched that page and the log's actors on a first load. The filters are the
 * template's `filters` (a row above the table from 600, the Filter sheet below); the Target search is
 * the head's.
 */
export default function OrgAuditView({ initial }: { initial: PagedUrl<AuditFilters> }) {
  const t = useTranslations("orgAudit");
  const ws = useWorkspace({ min: "admin", setup: "step" });
  if (ws.kind === "pending" || ws.kind === "noOrg") return null;
  if (ws.kind === "noAccess") return <NoAccess need={ws.need} resource={t("title")} />;
  return <OrgAudit key={ws.orgId} orgId={ws.orgId} initial={initial} />;
}

function OrgAudit({ orgId, initial }: { orgId: string; initial: PagedUrl<AuditFilters> }) {
  const scope = usePagePath("org");
  const pw = usePathWord("org");
  const t = useTranslations("orgAudit");
  const nav = useOrgSettingsNav();
  const columns = useAuditColumns();
  const countOf = useAuditCount();
  const p = usePagedQuery((args: PagedArgs<AuditFilters>) => orgAuditQuery(orgId, args), initial);
  const aq = orgAuditActorsQuery(orgId);
  const actors = useQuery({ ...aq, retryOnMount: retryOnMountOf(aq.queryKey) }).data;
  const bar = useAuditFilterBar({
    filters: p.filters,
    setFilters: p.setFilters,
    blank: AUDIT_BLANK,
    actors,
  });
  if (p.state === "notFound") return <NotFound />;
  if (p.state === "error") return <ErrorFrame reset={p.retry} />;
  const count = countOf(p.answer);
  return (
    <SettingsPage
      header={{
        path: [...scope, pw("settings", "/settings/organization"), pw("audit")],
        title: t("title"),
        description: t("description"),
        search: bar.search,
        ...(count !== undefined ? { count } : {}),
      }}
      nav={nav}
      activeNav="audit"
      filters={bar.controls}
      filterCount={bar.count}
    >
      {p.state === "ready" ? (
        <AuditTable
          label={t("title")}
          query={p}
          columns={columns}
          bar={bar}
          empty={{ title: t("empty"), hint: t("emptyHint") }}
        />
      ) : (
        <DataTable<AuditEvent>
          label={t("title")}
          columns={columns}
          rows={[]}
          rowKey={(e) => e.id}
          state="loading"
        />
      )}
    </SettingsPage>
  );
}
