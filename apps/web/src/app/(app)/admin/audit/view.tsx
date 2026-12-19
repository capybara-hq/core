"use client";

import {
  Button,
  DateTime,
  ItemList,
  ItemListItem,
  KeyValue,
  ListPage,
  Sheet,
  Stack,
  Text,
} from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useState } from "react";
import {
  AuditTable,
  useAuditColumns,
  useAuditCount,
  useAuditFilterBar,
} from "../../../../components/audit-log";
import { ErrorFrame } from "../../../../components/ErrorFrame";
import { NoAccess } from "../../../../components/NoAccess";
import { usePagePath, usePathWord } from "../../../../components/shell/path";
import { PLATFORM_AUDIT_BLANK, type PlatformAuditFilters } from "../../../../lib/audit-filters";
import type { PagedUrl } from "../../../../lib/paged-url";
import {
  adminOrgsQuery,
  orphanCandidatesQuery,
  platformAuditActorsQuery,
  platformAuditQuery,
} from "../../../../lib/query/admin";
import { retryOnMountOf } from "../../../../lib/query/client";
import { usePagedQuery } from "../../../../lib/query/paged";
import { useAdmin } from "../../../../lib/query/workspace";
import NotFound from "../../not-found";

/**
 * `/admin/audit`: the platform's audit log (super admins, ListPage; admin overview spec §6.4,
 * decision D2), or with the Org filter an org's, newest first, read page by page on a snapshot
 * with the filter bar (table pagination spec §2, §3). The page, size, snapshot and filters live in
 * the address (`initial` is what the server props read), so a reload or a shared link lands on
 * the same page; the layout prefetched that page, the log's actors and the orgs on a first load.
 */
export default function AdminAuditView({ initial }: { initial: PagedUrl<PlatformAuditFilters> }) {
  const gate = useAdmin();
  if (gate.kind === "pending") return null;
  if (gate.kind === "noAccess") return <NoAccess need={gate.need} />;
  return <AdminAudit initial={initial} />;
}

function AdminAudit({ initial }: { initial: PagedUrl<PlatformAuditFilters> }) {
  const scope = usePagePath("admin");
  const pw = usePathWord("admin");
  const t = useTranslations("admin.audit");
  const [showCandidates, setShowCandidates] = useState(false);
  const columns = useAuditColumns();
  const countOf = useAuditCount();
  const p = usePagedQuery(platformAuditQuery, initial);
  const aq = platformAuditActorsQuery(p.filters.orgId);
  const actors = useQuery({ ...aq, retryOnMount: retryOnMountOf(aq.queryKey) }).data;
  const oq = adminOrgsQuery();
  const orgs = useQuery({ ...oq, retryOnMount: retryOnMountOf(oq.queryKey) }).data?.orgs ?? [];
  const bar = useAuditFilterBar({
    filters: p.filters,
    setFilters: p.setFilters,
    blank: PLATFORM_AUDIT_BLANK,
    actors,
    orgs,
  });
  const count = countOf(p.answer);
  const header = {
    path: [...scope, pw("audit")],
    title: t("title"),
    description: t("description"),
    search: bar.search,
    actions: [
      {
        variant: "secondary" as const,
        label: t("orphans.title"),
        onSelect: () => setShowCandidates(true),
      },
    ],
    ...(count !== undefined ? { count } : {}),
  };
  if (p.state === "notFound") return <NotFound />;
  if (p.state === "error") return <ErrorFrame reset={p.retry} />;
  if (p.state === "loading") {
    return (
      <ListPage
        header={header}
        filters={bar.controls}
        filterCount={bar.count}
        loading={{ table: { label: t("listLabel"), columns } }}
      />
    );
  }
  // Nothing logged at all (no filter set): the page's empty state instead of an empty table
  const nothingYet = !p.filtered && p.rows.length === 0 && p.paging.page === 1;
  return (
    <>
      <ListPage
        header={header}
        filters={bar.controls}
        filterCount={bar.count}
        {...(nothingYet ? { empty: { text: t("empty") } } : {})}
      >
        <AuditTable
          label={t("listLabel")}
          query={p}
          columns={columns}
          bar={bar}
          empty={{ title: t("empty") }}
        />
      </ListPage>
      {showCandidates && <Candidates onClose={() => setShowCandidates(false)} />}
    </>
  );
}

function Candidates({ onClose }: { onClose: () => void }) {
  const [page, setPage] = useState(1);
  const t = useTranslations("admin.audit.orphans");
  const common = useTranslations("common");
  const query = useQuery({ ...orphanCandidatesQuery(page), gcTime: 0 });
  const data = query.isFetchedAfterMount && query.isSuccess ? query.data : undefined;
  return (
    <Sheet
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={t("title")}
      width={720}
      footer={
        <>
          {page > 1 && <Button onClick={() => setPage(page - 1)}>{t("previous")}</Button>}
          {data?.more && <Button onClick={() => setPage(page + 1)}>{t("next")}</Button>}
        </>
      }
    >
      <Stack gap={12}>
        <Text variant="prose">{t("hint")}</Text>
        {query.isError ? (
          <Button onClick={() => void query.refetch()}>{common("retry")}</Button>
        ) : !data ? (
          <Text>{common("loading")}</Text>
        ) : (
          <ItemList label={t("title")} empty={t("empty")}>
            {data.items.map((item) => (
              <ItemListItem
                key={item.orphanId}
                title={item.provider}
                meta={<DateTime value={item.abandonedAt} />}
              >
                <KeyValue
                  keyWidth="14ch"
                  rows={[
                    { k: t("reason"), v: t(`reasons.${item.reason}`) },
                    item.allocationId !== null
                      ? {
                          k: t("marker"),
                          v:
                            item.provider === "device-e2b"
                              ? `cap-alloc-${item.allocationId}`
                              : item.allocationId,
                          mono: true,
                        }
                      : { k: t("resource"), v: item.resourceId ?? "", mono: true },
                    { k: t("deployment"), v: item.deploymentId, mono: true },
                    { k: t("engine"), v: item.engineId, mono: true },
                    ...(item.generation !== null
                      ? [{ k: t("generation"), v: item.generation, mono: true }]
                      : []),
                    ...(item.role !== null ? [{ k: t("role"), v: item.role }] : []),
                  ]}
                />
              </ItemListItem>
            ))}
          </ItemList>
        )}
      </Stack>
    </Sheet>
  );
}
