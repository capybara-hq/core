"use client";

import {
  type Column,
  DataTable,
  DateTime,
  FormSection,
  Stack,
  Text,
  TextLink,
} from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useClientPaging } from "../../lib/client-paging";
import type { DirectorySyncOrgRow } from "../../lib/directory";
import { retryOnMountOf } from "../../lib/query/client";
import { platformDirectoryOrgsQuery } from "../../lib/query/directory";

/**
 * Every org's directory sync of one extension (multi-capability extension pages spec §1, §2; plugin
 * package and extension spec §3): the columns 通讯录配置 (follows the platform or its own copy since
 * when), 人数, 上次同步 and 结果 (with the reason), drawn on the extension page as the flush section
 * 各组织的同步 right after 通讯录 (the package's 范围 tab carries no run state). Read only: the super
 * admin never starts an org's sync (decision 2).
 * english-comments-ok: quotes the zh UI labels the spec names.
 */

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
          <Text tone={outcomeTone(r.lastOutcome)}>{t(`outcome.${r.lastOutcome ?? "none"}`)}</Text>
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

function outcomeTone(outcome: DirectorySyncOrgRow["lastOutcome"]): "fail" | "warn" | "ink" {
  if (outcome === "failed") return "fail";
  if (outcome === "partial" || outcome === "removal_blocked") return "warn";
  return "ink";
}

function tableState(hasData: boolean, isError: boolean): "ready" | "error" | "loading" {
  if (hasData) return "ready";
  return isError ? "error" : "loading";
}
const PREFIX = "dirOrgs";

/**
 * 各组织的同步 on the extension page: a flush section right after 通讯录, its paged table running to
 * the card's edges, page and size in the address. A list cut off at its page cap says how many
 * orgs it counted.
 * english-comments-ok: quotes the zh UI labels the spec names.
 */
export function DirectoryOrgsSection({
  plugin,
  label,
  hub,
}: {
  plugin: string;
  label: string;
  hub?: { orgForMembers: string | null };
}) {
  const t = useTranslations("extensionCapability.directory");
  const q = platformDirectoryOrgsQuery(plugin);
  const read = useQuery({ ...q, retryOnMount: retryOnMountOf(q.queryKey) });
  const cells = useDirectoryCells();
  const columns: Column<DirectorySyncOrgRow>[] = [
    {
      key: "org",
      header: t("columns.org"),
      cell: (r) =>
        hub?.orgForMembers === r.orgId ? (
          <TextLink href="/settings/members?tab=directory">{r.orgName}</TextLink>
        ) : (
          r.orgName
        ),
    },
    ...cells,
  ];
  const paged = useClientPaging(read.data?.items ?? [], {
    prefix: hub === undefined ? PREFIX : `${PREFIX}-${plugin}`,
  });
  return (
    <FormSection
      id={hub === undefined ? "capability-directory-orgs" : `capability-directory-orgs-${plugin}`}
      title={t("flushTitle")}
      description={`${t("flushDescription", { name: label })}${
        read.data?.truncated === true ? ` ${t("truncated", { n: read.data.items.length })}` : ""
      }`}
      flush
    >
      <DataTable
        label={t("flushTitle")}
        columns={columns}
        rows={paged.rows}
        paging={paged.paging}
        rowKey={(r) => r.orgId}
        state={tableState(read.data !== undefined, read.isError)}
        error={{ code: "unknown", onRetry: () => void read.refetch() }}
        empty={{ title: t("flushEmpty") }}
      />
    </FormSection>
  );
}
