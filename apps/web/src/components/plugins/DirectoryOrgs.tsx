"use client";

import {
  Button,
  type Column,
  DataTable,
  DateTime,
  FormSection,
  Stack,
  Text,
} from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import type { ReactNode } from "react";
import { useClientPaging } from "../../lib/client-paging";
import type { DirectorySyncOrgRow } from "../../lib/directory";
import { retryOnMountOf } from "../../lib/query/client";
import { platformDirectoryOrgsQuery } from "../../lib/query/directory";
import { FormError } from "../form-error";

/**
 * Every org's directory sync of one extension (multi-capability extension pages spec §1, §2):
 * the columns 通讯录配置 (follows the platform or its own copy since when), 人数, 上次同步 and 结果
 * (with the reason). The plugin's 组织 tab joins them into its org table; a deployment extension's
 * page, which has no 组织 tab, draws them as the flush section 各组织的同步. Read only: the super
 * admin never starts an org's sync (decision 2).
 * english-comments-ok: quotes the zh UI labels the spec names.
 */

/**
 * The directory columns for rows of another table, joined by org id (none without a directory),
 * and the line over that table: the read failed (with 重试), or only the first orgs were read
 * (the others read 未知, never 未启用).
 * english-comments-ok: quotes the zh UI labels the spec names.
 */
export function useDirectoryColumns<T>(
  plugin: string | null,
  orgIdOf: (row: T) => string,
): { columns: Column<T>[]; notice: ReactNode } {
  const t = useTranslations("extensionCapability.directory");
  const q = platformDirectoryOrgsQuery(plugin ?? "");
  const read = useQuery({
    ...q,
    enabled: plugin !== null,
    retryOnMount: retryOnMountOf(q.queryKey),
  });
  const cells = useDirectoryCells();
  if (plugin === null) return { columns: [], notice: null };
  const data = read.data;
  const byOrg = new Map((data?.items ?? []).map((r) => [r.orgId, r]));
  const rowOf = (row: T) => byOrg.get(orgIdOf(row));
  // An org missing from a complete list does not use the extension; from a cut-off list (or
  // before / without the list) nothing is known about it.
  const blank =
    data === undefined
      ? read.isError
        ? "—"
        : "…"
      : data.truncated
        ? t("unknown")
        : t("notEnabled");
  const notice: ReactNode =
    data === undefined && read.isError ? (
      <Stack gap={8}>
        <FormError message={t("loadFailed")} />
        <Stack direction="row">
          <Button density="dense" onClick={() => void read.refetch()}>
            {t("retry")}
          </Button>
        </Stack>
      </Stack>
    ) : data?.truncated === true ? (
      <Text variant="small" tone="muted">
        {t("truncatedRows", { n: data.items.length })}
      </Text>
    ) : null;
  const columns = cells.map((c) => ({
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
  return { columns, notice };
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
