"use client";

import {
  type Column,
  DataTable,
  Disclosure,
  EmptyState,
  formatDateTime,
  ItemList,
  ItemListItem,
  KeyValue,
  OverviewSection,
  Select,
  Sheet,
  Stack,
  Text,
} from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { useSearchParams } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { useState } from "react";
import { replaceAddress } from "../../../../lib/address";
import { adminExtensionHref } from "../../../../lib/plugin-surface";
import { adminOrgsQuery } from "../../../../lib/query/admin";
import { retryOnMountOf } from "../../../../lib/query/client";
import { adminUsageCountersQuery } from "../../../../lib/query/usage-counters";
import type { UsageCounterObservation } from "../../../../lib/usage-counters";
import { useErrorMessage } from "../../../../lib/use-error-message";
import { useUsageZone } from "../overview/UsageSection";

export function CounterSection() {
  const t = useTranslations("admin.counterUsage");
  const locale = useLocale();
  const errorMessage = useErrorMessage();
  const orgId = useSearchParams().get("orgId") ?? "";
  const zone = useUsageZone();
  const orgQuery = adminOrgsQuery();
  const orgs = useQuery({ ...orgQuery, retryOnMount: retryOnMountOf(orgQuery.queryKey) });
  const q = adminUsageCountersQuery(orgId, zone ?? "");
  const read = useQuery({
    ...q,
    enabled: orgId !== "" && zone !== null,
    retryOnMount: retryOnMountOf(q.queryKey),
  });

  const options = [
    { value: "", label: t("chooseOrg") },
    ...(orgs.data?.orgs.map((org) => ({ value: org.id, label: org.name })) ?? []),
  ];
  if (orgId !== "" && !options.some((o) => o.value === orgId)) {
    options.push({ value: orgId, label: orgId });
  }
  const selector = (
    <Select
      aria-label={t("organization")}
      disabled={orgs.data === undefined}
      value={orgId}
      options={options}
      onChange={(event) => {
        const url = new URL(window.location.href);
        const selected = event.target.value;
        if (selected === "") url.searchParams.delete("orgId");
        else url.searchParams.set("orgId", selected);
        replaceAddress(url.pathname + url.search + url.hash);
      }}
    />
  );

  const orgError = orgs.data === undefined ? orgs.error : null;
  const error = orgError ?? (read.data === undefined ? read.error : null);
  if (error) {
    return (
      <OverviewSection
        title={t("title")}
        actions={selector}
        state="error"
        error={{
          summary: t(orgError ? "orgsFailed" : "failed"),
          detail: errorMessage(error),
          onRetry: () => {
            if (orgs.data === undefined) void orgs.refetch();
            else void read.refetch();
          },
        }}
      />
    );
  }
  if (orgs.data === undefined || (orgId !== "" && read.data === undefined)) {
    return (
      <OverviewSection
        title={t("title")}
        actions={selector}
        state="loading"
        loading={[{ kind: "lines", lines: 3 }]}
      />
    );
  }

  const report = read.data;
  const columns: Column<UsageCounterObservation>[] = [
    { key: "day", header: t("day"), cell: (row) => row.day },
    { key: "metric", header: t("metric"), cell: (row) => row.metric },
    { key: "unit", header: t("unit"), cell: (row) => row.unit },
    {
      key: "count",
      align: "right",
      header: t("count"),
      cell: (row) => row.count.toLocaleString(locale),
    },
    {
      key: "observedAt",
      header: t("observedAt"),
      cell: (row) => formatDateTime(row.observedAt, "full", report?.tz ?? "UTC"),
    },
  ];

  return (
    <OverviewSection title={t("title")} actions={selector} state="ready">
      <Text variant="prose" tone="muted">
        {t("description")}
      </Text>
      {report === undefined || report.sources.length === 0 ? (
        <EmptyState size="panel" text={t(report === undefined ? "chooseOrg" : "noSources")} />
      ) : (
        <Stack gap={8}>
          {report.omittedSources.length > 0 && (
            <Text variant="prose" tone="warn">
              {t("omittedSources", {
                sources: new Intl.ListFormat(locale).format(report.omittedSources),
              })}
            </Text>
          )}
          <ItemList label={t("title")}>
            {report.sources.map((source) => (
              <ItemListItem
                key={source.extension}
                title={source.extension}
                href={adminExtensionHref({ name: source.extension })}
                meta={
                  source.latestObservationAt === null
                    ? t(`status.${source.status}`)
                    : t("latest", {
                        date: formatDateTime(source.latestObservationAt, "full", report.tz),
                      })
                }
              >
                {source.observations.length > 0 && (
                  <Disclosure summary={t("observations", { count: source.observations.length })}>
                    <ObservationTable
                      key={orgId}
                      label={t("sourceObservations", { source: source.extension })}
                      columns={columns}
                      rows={source.observations}
                    />
                  </Disclosure>
                )}
              </ItemListItem>
            ))}
          </ItemList>
        </Stack>
      )}
    </OverviewSection>
  );
}

const observationKey = (row: UsageCounterObservation) => JSON.stringify([row.day, row.metric]);

function ObservationTable({
  label,
  columns,
  rows,
}: {
  label: string;
  columns: Column<UsageCounterObservation>[];
  rows: UsageCounterObservation[];
}) {
  const [key, setKey] = useState<string | null>(null);
  const selected = key === null ? undefined : rows.find((row) => observationKey(row) === key);
  if (key !== null && !selected) setKey(null);
  return (
    <>
      <DataTable<UsageCounterObservation>
        label={label}
        framed={false}
        columns={columns}
        rows={rows}
        rowKey={observationKey}
        onOpen={(row) => setKey(observationKey(row))}
        state="ready"
      />
      {selected && (
        <Sheet
          open
          title={label}
          onOpenChange={(open) => {
            if (!open) setKey(null);
          }}
        >
          <KeyValue
            wrap
            rows={columns.map((column) => ({
              k: column.header,
              v: column.cell(selected),
              mono: column.key === "metric",
            }))}
          />
        </Sheet>
      )}
    </>
  );
}
