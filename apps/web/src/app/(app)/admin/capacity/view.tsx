"use client";

import {
  Button,
  ClassSwap,
  type Column,
  CompactFilters,
  DataTable,
  Dialog,
  EmptyState,
  Icon,
  IconButton,
  InlineFilterGroup,
  KeyValue,
  ListPage,
  Select,
  Stack,
  Text,
  useNow,
  WideFilters,
} from "@capybara-hq/design";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { type ReactNode, useEffect, useState } from "react";
import { NoAccess } from "../../../../components/NoAccess";
import { usePagePath, usePathWord } from "../../../../components/shell/path";
import { useSearchParams } from "../../../../i18n/navigation";
import { pushAddress, replaceAddress } from "../../../../lib/address";
import {
  DAY_MS,
  hourEnd,
  type UsageFilters,
  type UsageRow,
  usageUrl,
} from "../../../../lib/extension-usage";
import { type PagedUrl, pagedSearchOf } from "../../../../lib/paged-url";
import { adminOrgsQuery } from "../../../../lib/query/admin";
import { retryOnMountOf } from "../../../../lib/query/client";
import { extensionUsageQuery } from "../../../../lib/query/extension-usage";
import { keys } from "../../../../lib/query/keys";
import { usePagedQuery } from "../../../../lib/query/paged";
import { useAdmin } from "../../../../lib/query/workspace";

export default function AdminCapacity() {
  const gate = useAdmin();
  if (gate.kind === "pending") return null;
  if (gate.kind === "noAccess") return <NoAccess need={gate.need} />;
  return <Capacity />;
}

const utc = (iso: string) => iso.slice(0, 16).replace("T", " ");

function Capacity() {
  const t = useTranslations("admin.extensionUsage");
  const word = usePathWord("admin")("capacity");
  const path = usePagePath("admin", word);
  const qc = useQueryClient();
  const orgQuery = adminOrgsQuery();
  const orgs = useQuery({ ...orgQuery, retryOnMount: retryOnMountOf(orgQuery.queryKey) });
  const now = useNow();
  const latest = hourEnd(now);
  const search = useSearchParams().toString();
  const [seen, setSeen] = useState(search);
  const [address, setAddress] = useState(search);
  if (search !== seen) {
    setSeen(search);
    setAddress(search);
  }
  const initial = usageUrl(new URLSearchParams(address), now);
  const { orgId, to } = initial.filters;
  const end = Date.parse(to || latest);
  const move = (filters: UsageFilters) => {
    const next = pagedSearchOf(
      { page: 1, size: initial.size, filters },
      new URLSearchParams(window.location.search),
    );
    pushAddress(window.location.pathname + next + window.location.hash);
    setAddress(next.slice(1));
  };
  // A link without a window must acquire a stable UTC boundary before the first read.
  useEffect(() => {
    if (!orgId || to) return;
    const next = pagedSearchOf(
      { page: 1, size: initial.size, filters: { orgId, to: latest } },
      new URLSearchParams(window.location.search),
    );
    replaceAddress(window.location.pathname + next + window.location.hash);
    setAddress(next.slice(1));
  }, [orgId, to, latest, initial.size]);
  const options = [
    { value: "", label: t("choose") },
    ...(orgs.data?.orgs.map((o) => ({ value: o.id, label: o.name })) ?? []),
  ];
  const selected = options.find((o) => o.value === orgId);
  if (!selected) options.push({ value: orgId, label: orgId });
  const selector = (
    <Select
      aria-label={t("org")}
      disabled={!orgs.data}
      options={options}
      value={orgId}
      onChange={(e) => move({ orgId: e.target.value, to: to || latest })}
    />
  );
  const refresh = () =>
    void qc.invalidateQueries({ queryKey: keys.deployment().extensionUsageWindow(orgId, to) });
  let content: ReactNode = null;
  if (!orgs.data && orgs.error) {
    content = (
      <EmptyState
        text={t("orgError")}
        action={{ label: t("retry"), variant: "default", onSelect: () => void orgs.refetch() }}
      />
    );
  } else if (!orgId) {
    content = <EmptyState text={t("choose")} />;
  } else if (to) {
    content = (
      <UsageTable
        key={JSON.stringify([orgId, to])}
        initial={initial}
        org={selected?.label ?? orgId}
      />
    );
  }
  return (
    <ListPage
      header={{
        path,
        title: word.label,
        actions:
          orgId && to
            ? [{ label: t("refresh"), icon: "refresh", variant: "default", onSelect: refresh }]
            : [],
      }}
    >
      <Stack gap={12}>
        <Text tone="muted" variant="prose">
          {t("description")}
        </Text>
        <Stack direction="row" align="center" justify="between" wrap>
          <InlineFilterGroup>
            <WideFilters
              filters={
                <Stack direction="row" align="center">
                  <Text>{t("org")}</Text>
                  {selector}
                </Stack>
              }
            />
            <ClassSwap compact={<Text truncate>{selected?.label ?? orgId}</Text>} />
            <CompactFilters inline filters={selector} count={orgId ? 1 : 0} />
          </InlineFilterGroup>
          <Stack direction="row" align="center" wrap>
            <Text>{t(end === Date.parse(latest) ? "window" : "earlier")}</Text>
            <Stack direction="row" gap={4}>
              <IconButton
                variant="default"
                label={t("prev")}
                icon={<Icon name="chevron-left" />}
                onClick={() => move({ orgId, to: new Date(end - DAY_MS).toISOString() })}
              />
              <IconButton
                variant="default"
                label={t("next")}
                icon={<Icon name="chevron-right" />}
                disabled={end + DAY_MS > Date.parse(latest)}
                onClick={() => move({ orgId, to: new Date(end + DAY_MS).toISOString() })}
              />
            </Stack>
            <Text tone="muted" variant="small">
              {utc(new Date(end - DAY_MS).toISOString())} — {utc(to || latest)}
            </Text>
          </Stack>
        </Stack>
        {content}
      </Stack>
    </ListPage>
  );
}

const groupKey = (r: UsageRow) => JSON.stringify([r.hour, r.plugin]);

function useUsagePages(initial: PagedUrl<UsageFilters>) {
  const p = usePagedQuery(extensionUsageQuery, initial, { liveAddress: true });
  const reads = p.pageReads();
  const failed = reads.filter((read) => read.error);
  const fetching = reads.some((read) => read.isFetching);
  const complete = reads.every((read) => read.data && !read.isPlaceholderData);
  const pastEnd =
    complete && p.paging.total > 0 && (p.paging.page - 1) * p.paging.size >= p.paging.total;
  // Late inserts shift offset boundaries. Dropping duplicate rows would still lose the
  // inserted group, so replace the whole displayed range with a fresh set of pages.
  const shifted =
    reads.length > 1 &&
    (reads.some(
      (read) => read.data && !read.isPlaceholderData && read.data.total !== p.paging.total,
    ) ||
      new Set(p.rows.map(groupKey)).size !== p.rows.length);
  // DataTable keeps the pager or compact prefix when only the next uncached read failed.
  // A cached refresh failure or a conflicting prefix cannot safely show the old rows.
  const pageFailure =
    p.paging.error != null && failed.length === 1 && p.rows.length > 0 && !shifted;
  const [repairing, setRepairing] = useState(false);
  const reload = () => {
    for (const read of failed.length ? failed : reads) void read.refetch();
  };
  useEffect(() => {
    if (failed.length || fetching) return;
    if (pastEnd) p.paging.onPage(1);
    else if (!shifted && repairing) setRepairing(false);
    else if (shifted && !repairing) {
      // Bound automatic recovery if writes keep moving the boundary.
      setRepairing(true);
      reload();
    }
  });
  return {
    ...p,
    failed: (failed.length > 0 && !pageFailure) || (shifted && repairing && !fetching),
    retry: reload,
    recovering: pastEnd || shifted || (!complete && p.rows.length === 0),
  };
}

function UsageTable({ initial, org }: { org: string; initial: PagedUrl<UsageFilters> }) {
  const t = useTranslations("admin.extensionUsage");
  const label = usePathWord("admin")("capacity").label;
  const number = new Intl.NumberFormat(useLocale(), { maximumFractionDigits: 3 }).format;
  const p = useUsagePages(initial);
  const [detailKey, setDetailKey] = useState<string | null>(null);
  const detail =
    detailKey && !p.recovering ? p.rows.find((row) => groupKey(row) === detailKey) : null;
  const columns: Column<UsageRow>[] = [
    { key: "hour", fit: true, header: t("hour"), tone: "muted", cell: (r) => utc(r.hour) },
    { key: "plugin", width: 140, header: t("plugin"), compact: "title", cell: (r) => r.plugin },
    {
      key: "utc",
      header: t("hour"),
      compact: "subtitle",
      compactOnly: true,
      cell: (r) => `${utc(r.hour).slice(5)} UTC`,
    },
    { key: "busy", header: t("busy"), align: "right", cell: (r) => number(r.busyLaneSeconds) },
    {
      key: "seconds",
      header: t("busy"),
      compact: "trailing",
      compactOnly: true,
      cell: (r) => t("seconds", { value: number(r.busyLaneSeconds) }),
    },
    { key: "calls", header: t("calls"), align: "right", cell: (r) => number(r.invocations) },
    { key: "frames", header: t("frames"), align: "right", cell: (r) => number(r.streamFrames) },
    {
      key: "sent",
      header: t("sent"),
      align: "right",
      secondary: true,
      cell: (r) => number(r.netBytesOut),
    },
    {
      key: "received",
      header: t("received"),
      align: "right",
      secondary: true,
      cell: (r) => number(r.netBytesIn),
    },
    {
      key: "detail",
      header: t("detail"),
      align: "right",
      cell: () => <Icon name="chevron-right" />,
    },
  ];
  if (p.failed || p.state === "notFound" || p.state === "error")
    return (
      <EmptyState
        text={t("failed")}
        action={{ variant: "default", label: t("retry"), onSelect: p.retry }}
      />
    );
  const callbacks = Object.entries(detail?.brokerCallbacks ?? {}).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  return (
    <>
      <DataTable<UsageRow>
        label={label}
        columns={columns}
        rows={p.recovering ? [] : p.rows}
        paging={p.paging}
        state={p.recovering ? "loading" : p.state}
        rowKey={groupKey}
        rowLabel={(r) =>
          t("row", { plugin: r.plugin, hour: utc(r.hour), seconds: number(r.busyLaneSeconds) })
        }
        onOpen={(row) => setDetailKey(groupKey(row))}
        empty={{ title: t("empty") }}
      />
      {detail ? (
        <Dialog
          title={detail.plugin}
          open
          onOpenChange={(open) => {
            if (!open) setDetailKey(null);
          }}
          footer={<Button onClick={() => setDetailKey(null)}>{t("close")}</Button>}
        >
          <Stack gap={16}>
            <KeyValue
              wrap
              keyWidth="18ch"
              rows={[
                { k: t("org"), v: org },
                { k: t("hour"), v: utc(detail.hour) },
                { k: t("busy"), v: number(detail.busyLaneSeconds) },
                { k: t("calls"), v: number(detail.invocations) },
                { k: t("frames"), v: number(detail.streamFrames) },
                { k: t("sent"), v: number(detail.netBytesOut) },
                { k: t("received"), v: number(detail.netBytesIn) },
              ]}
            />
            <Text variant="h3">{t("callbacks")}</Text>
            {callbacks.length ? (
              <KeyValue
                wrap
                keyWidth="18ch"
                rows={callbacks.map(([k, v]) => ({ k, v: number(v) }))}
              />
            ) : (
              <Text variant="prose">{t("noCallbacks")}</Text>
            )}
          </Stack>
        </Dialog>
      ) : null}
    </>
  );
}
