"use client";

import {
  type Column,
  DataTable,
  formatCompact,
  formatDateTime,
  ItemList,
  ItemListItem,
  OverviewSection,
  Stack,
  Subsection,
  Text,
  TextLink,
  TrendChart,
  useTimeZone,
} from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useSyncExternalStore } from "react";
import type { AdminUsageDay, AdminUsageOrg, AdminUsageWeek } from "../../../../lib/admin";
import { adminUsageQuery } from "../../../../lib/query/admin";
import { retryOnMountOf } from "../../../../lib/query/client";
import { formatUsageCosts, formatUsageCoverage, type UsageCost } from "../../../../lib/usage-cost";
import { useErrorMessage } from "../../../../lib/use-error-message";

type T = ReturnType<typeof useTranslations<"admin.overview.usage">>;

/** Counts as the overview formats them (grouped digits in both locales, spec §8.2). */
const count = (n: number) => n.toLocaleString("en-US");

let browserZone: string | undefined;
/** The browser's zone (read once). */
const localZone = (): string => {
  browserZone ??= new Intl.DateTimeFormat().resolvedOptions().timeZone;
  return browserZone;
};
const never = () => () => {};

/**
 * The reader's zone the usage week is read in (spec §8.3): the browser's, null in the server
 * render and the hydration. Unlike `useTimeZone()` it never gives the server's zone, so a reader
 * in another zone than the server reads the week once, in their own zone. The key holds it, so
 * the header and the section share one read.
 */
export function useUsageZone(): string | null {
  return useSyncExternalStore(never, localZone, () => null);
}

/**
 * The overview's 用量 read in the reader's zone (the section and the header's 近 7 天运行): not
 * read until the browser's zone is known (the skeleton and a dash until then).
 */
export function useAdminUsage() {
  const zone = useUsageZone();
  const q = adminUsageQuery(zone ?? "");
  return useQuery({ ...q, enabled: zone !== null, retryOnMount: retryOnMountOf(q.queryKey) });
}

/** A day's tokens: the five kinds summed (the chart's one Token measure, spec §6.3). */
const dayTokens = (d: AdminUsageDay) =>
  d.tokens.input + d.tokens.output + d.tokens.cacheRead + d.tokens.cacheWrite + d.tokens.embedding;

/** The week's runs (the header's 近 7 天运行). */
export const weekRuns = (week: AdminUsageWeek) => week.days.reduce((n, d) => n + d.runs, 0);

/** One row of the ranking: an org, or the sum of the orgs outside the top 10. */
type RankRow =
  | (AdminUsageOrg & { kind: "org" })
  | (AdminUsageWeek["otherOrgs"] & { kind: "others" });

/**
 * 用量 · 近 7 天 (spec §6.3): a `TrendChart` with two panels sharing the dates, 运行 and Token (the
 * five kinds summed), today the current point and the estimated cost in each day's tooltip and
 * in the chart's table. The total and org ranking show the recorded currency subtotals and
 * indicate incomplete pricing. The section reads in the browser's time zone.
 */
export function UsageSection({ showSources = false }: { showSources?: boolean } = {}) {
  const t = useTranslations("admin.overview.usage");
  const errorMessage = useErrorMessage();
  const read = useAdminUsage();
  const columns = rankColumns(t, null);
  const title = t("title");
  const actions = <Text tone="muted">{t("estimated")}</Text>;
  if (read.data === undefined) {
    return read.error ? (
      <OverviewSection
        title={title}
        actions={actions}
        state="error"
        error={{
          summary: t("failed"),
          detail: errorMessage(read.error),
          onRetry: () => void read.refetch(),
        }}
      />
    ) : (
      <OverviewSection
        title={title}
        actions={actions}
        state="loading"
        loading={[
          { kind: "lines", lines: 4 },
          { kind: "table", label: t("ranking.title"), columns },
        ]}
      />
    );
  }
  return (
    <OverviewSection title={title} actions={actions} state="ready">
      <UsageWeek week={read.data} t={t} showSources={showSources} />
    </OverviewSection>
  );
}

function UsageWeek({ week, t, showSources }: { week: AdminUsageWeek; t: T; showSources: boolean }) {
  const locale = useLocale();
  const zone = useTimeZone();
  const compact = (n: number) => formatCompact(n, locale);
  const coverageText = (cost: UsageCost) =>
    formatUsageCoverage(cost, (key, count) => t(key, { count }));
  const amountText = (cost: UsageCost, coverage: string) =>
    formatUsageCosts(cost.amounts, locale, 2) || (coverage ? t("unpriced") : "0");
  const costText = (cost: UsageCost) => {
    const coverage = coverageText(cost);
    const amount = amountText(cost, coverage);
    return coverage ? t("costWithCoverage", { amount, coverage }) : amount;
  };
  const coverage = coverageText(week.cost);
  const columns = rankColumns(t, { compact, costText });
  const { usageIncompleteSince, runsIncompleteSince } = week.retentionCoverage ?? {};
  const days = week.days;
  const tokens = days.map(dayTokens);
  const images = days.reduce((n, day) => n + day.images, 0);
  const total = t("total", {
    runs: count(weekRuns(week)),
    tokens: compact(tokens.reduce((n, v) => n + v, 0)),
    cost: amountText(week.cost, coverage),
  });
  const rows: RankRow[] = [
    ...week.orgs.map((o) => ({ ...o, kind: "org" as const })),
    ...(week.otherOrgs.count > 0 ? [{ ...week.otherOrgs, kind: "others" as const }] : []),
  ];
  return (
    <Stack gap={16}>
      {usageIncompleteSince && (
        <Text variant="prose" tone="warn" icon="circle-alert">
          {t("usageIncomplete", { date: formatDateTime(usageIncompleteSince, "full", zone) })}
        </Text>
      )}
      {runsIncompleteSince && (
        <Text variant="prose" tone="warn" icon="circle-alert">
          {t("runsIncomplete", { date: formatDateTime(runsIncompleteSince, "full", zone) })}
        </Text>
      )}
      <Stack gap={8}>
        <TrendChart
          label={t("chart")}
          x={days.map((d) => ({ key: d.date, label: d.date.slice(5) }))}
          panels={[
            { id: "runs", label: t("runs"), values: days.map((d) => d.runs), format: count },
            { id: "tokens", label: t("tokens"), values: tokens, format: compact },
          ]}
          current={days.length - 1}
          extra={(i) => {
            const day = days[i];
            if (day === undefined) return "";
            const display = costText(day.cost);
            return Object.keys(day.cost.amounts).length > 0
              ? t("estimate", { cost: display })
              : display;
          }}
          extraLabel={t("cost")}
          empty={t("empty")}
        />
        <Text variant="prose" tone="muted">
          {coverage
            ? t.rich("totalPartial", {
                total,
                coverage,
                link: (text) => <TextLink href="/admin/models">{text}</TextLink>,
              })
            : total}
        </Text>
        {images > 0 && (
          <Text variant="prose" tone="muted">
            {t("images", { count: images })}
          </Text>
        )}
      </Stack>
      {rows.length > 0 ? (
        <Subsection title={t("ranking.title")} variant="divided">
          <DataTable<RankRow>
            label={t("ranking.title")}
            rowHeight="dense"
            framed={false}
            columns={columns}
            rows={rows}
            rowKey={(r) => (r.kind === "org" ? r.orgId : "others")}
            state="ready"
          />
        </Subsection>
      ) : null}
      {showSources && (
        <Subsection title={t("page.sources")} variant="divided">
          <Stack gap={8}>
            <Text variant="prose" tone="muted">
              {t("page.window", {
                from: formatDateTime(week.from, "full", week.tz),
                to: formatDateTime(week.to, "full", week.tz),
                zone: week.tz,
              })}
            </Text>
            {week.computedAt && (
              <Text variant="prose" tone="muted">
                {t("page.computedAt", {
                  date: formatDateTime(week.computedAt, "full", week.tz),
                })}
              </Text>
            )}
            <ItemList label={t("page.sources")} inset="flush">
              <ItemListItem title={t("page.platformSource")} meta={t("page.platformSources")} />
              <ItemListItem title={t("page.extensionCounters")} meta={t("page.noCounterSources")} />
            </ItemList>
          </Stack>
        </Subsection>
      )}
    </Stack>
  );
}

/** The ranking's columns; `fmt` null draws the headers only (the skeleton). */
function rankColumns(
  t: T,
  fmt: { compact(n: number): string; costText(cost: UsageCost): string } | null,
): Column<RankRow>[] {
  return [
    {
      key: "org",
      header: t("ranking.org"),
      cell: (r) =>
        r.kind === "org" ? (
          <TextLink href="/admin/orgs">{r.name}</TextLink>
        ) : (
          <Text variant="prose" tone="muted">
            {t("ranking.others", { n: r.count })}
          </Text>
        ),
    },
    {
      key: "runs",
      header: t("ranking.runs"),
      align: "right",
      fit: true,
      cell: (r) => count(r.runs),
    },
    {
      key: "tokens",
      header: t("ranking.tokens"),
      align: "right",
      fit: true,
      cell: (r) => fmt?.compact(r.tokens) ?? "",
    },
    {
      key: "cost",
      header: t("ranking.cost"),
      align: "right",
      fit: true,
      cell: (r) => fmt?.costText(r.cost) ?? "",
    },
  ];
}
