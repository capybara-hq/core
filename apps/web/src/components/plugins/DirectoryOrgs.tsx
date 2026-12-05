"use client";

import { type Column, DataTable, DateTime, FormSection, Stack, Text } from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useClientPaging } from "../../lib/client-paging";
import type { DirectorySyncOrgRow } from "../../lib/directory";
import { retryOnMountOf } from "../../lib/query/client";
import { platformDirectoryOrgsQuery } from "../../lib/query/directory";

/**
 * Every org's directory sync of one extension (multi-capability extension pages spec §1, §2):
 * the columns 通讯录配置 (follows the platform or its own copy since when), 人数, 上次同步 and 结果
 * (with the reason). The plugin's 组织 tab joins them into its org table; a deployment extension's
 * page, which has no 组织 tab, draws them as the flush section 各组织的同步. Read only: the super
 * admin never starts an org's sync (decision 2).
 * english-comments-ok: quotes the zh UI labels the spec names.
 */

/** The directory columns for rows of another table, joined by org id; none without a directory. */
export function useDirectoryColumns<T>(
  plugin: string | null,
  orgIdOf: (row: T) => string,
): Column<T>[] {
  const t = useTranslations("extensionCapability.directory");
  const q = platformDirectoryOrgsQuery(plugin ?? "");
  const read = useQuery({
    ...q,
    enabled: plugin !== null,
    retryOnMount: retryOnMountOf(q.queryKey),
  });
  const cells = useDirectoryCells();
  if (plugin === null) return [];
  const byOrg = new Map((read.data?.items ?? []).map((r) => [r.orgId, r]));
  const rowOf = (row: T) => byOrg.get(orgIdOf(row));
  const blank = read.data === undefined ? "…" : t("notEnabled");
  return cells.map((c) => ({
    ...c,
    cell: (row: T) => {
      const r = rowOf(row);
      return r === undefined ? (
        <Text variant="small" tone="muted">
          {c.key === "dirConfig" ? blank : "—"}
        </Text>
      ) : (
        c.cell(r)
      );
    },
  }));
}

/** The four directory columns over a directory row. */
function useDirectoryCells(): Column<DirectorySyncOrgRow>[] {
  const t = useTranslations("extensionCapability.directory");
  return [
    {
      key: "dirConfig",
      header: t("columns.config"),
      tone: "muted",
      cell: (r) =>
        r.config.kind === "platform" ? (
          t("config.platform")
        ) : (
          <Text variant="small" tone="muted">
            {t("config.ownShort")} <DateTime value={r.config.since} />
          </Text>
        ),
    },
    {
      key: "dirPeople",
      header: t("columns.people"),
      fit: true,
      cell: (r) => String(r.people),
    },
    {
      key: "dirLast",
      header: t("columns.last"),
      tone: "muted",
      fit: true,
      cell: (r) => (r.lastFinishedAt === null ? "—" : <DateTime value={r.lastFinishedAt} />),
    },
    {
      key: "dirResult",
      header: t("columns.result"),
      wrap: true,
      cell: (r) => (
        <Stack gap={4}>
          <Text
            tone={
              r.lastOutcome === "failed"
                ? "fail"
                : r.lastOutcome === "partial" || r.lastOutcome === "removal_blocked"
                  ? "warn"
                  : "ink"
            }
          >
            {t(`outcome.${r.lastOutcome ?? "none"}`)}
          </Text>
          {r.lastErrorCode !== null && (
            <Text variant="small" tone="muted">
              {t(`code.${r.lastErrorCode}`)}
            </Text>
          )}
        </Stack>
      ),
    },
  ];
}

/** The address prefix of the section's table. */
const PREFIX = "dirOrgs";

/**
 * 各组织的同步 on a deployment extension's page (no 组织 tab there): a flush section right after
 * 通讯录, its paged table running to the card's edges, page and size in the address.
 * english-comments-ok: quotes the zh UI labels the spec names.
 */
export function DirectoryOrgsSection({ plugin, label }: { plugin: string; label: string }) {
  const t = useTranslations("extensionCapability.directory");
  const q = platformDirectoryOrgsQuery(plugin);
  const read = useQuery({ ...q, retryOnMount: retryOnMountOf(q.queryKey) });
  const cells = useDirectoryCells();
  const columns: Column<DirectorySyncOrgRow>[] = [
    { key: "org", header: t("columns.org"), cell: (r) => r.orgName },
    ...cells,
  ];
  const paged = useClientPaging(read.data?.items ?? [], { prefix: PREFIX });
  return (
    <FormSection
      id="capability-directory-orgs"
      title={t("flushTitle")}
      description={t("flushDescription", { name: label })}
      flush
    >
      <DataTable
        label={t("flushTitle")}
        columns={columns}
        rows={paged.rows}
        paging={paged.paging}
        rowKey={(r) => r.orgId}
        state={read.data !== undefined ? "ready" : read.isError ? "error" : "loading"}
        error={{ code: "unknown", onRetry: () => void read.refetch() }}
        empty={{ title: t("flushEmpty") }}
      />
    </FormSection>
  );
}
