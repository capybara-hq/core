"use client";

import {
  CellTitle,
  type Column,
  DataTable,
  ListPage,
  Text,
  versionLabel,
} from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import { useState } from "react";
import { ErrorFrame } from "../../../../components/ErrorFrame";
import { NoAccess } from "../../../../components/NoAccess";
import { useOrgCapabilityNav } from "../../../../components/org-capabilities/navigation";
import { usePagePath } from "../../../../components/shell/path";
import {
  type OrgExtensionRow,
  useOrgExtensionActions,
} from "../../../../components/useOrgExtensionActions";
import { useRouter } from "../../../../i18n/navigation";
import { useClientPaging } from "../../../../lib/client-paging";
import { capabilityOfPoint, matchesSearch } from "../../../../lib/extension-capabilities";
import { listedInOrg } from "../../../../lib/extensions";
import { roleAtLeast } from "../../../../lib/members";
import { extensionHref } from "../../../../lib/plugin-surface";
import { orgExtensionsQuery } from "../../../../lib/query/channels";
import { usePageQuery } from "../../../../lib/query/page-query";
import { useWorkspace } from "../../../../lib/query/workspace";

export default function OrgExtensionsView() {
  const ws = useWorkspace({ min: "member" });
  if (ws.kind === "pending" || ws.kind === "noOrg") return null;
  if (ws.kind === "noAccess") return <NoAccess need={ws.need} />;
  return <Extensions orgId={ws.orgId} manage={roleAtLeast(ws.role, "admin")} />;
}

function Extensions({ orgId, manage }: { orgId: string; manage: boolean }) {
  const t = useTranslations("orgCapability.extensions");
  const te = useTranslations("extensions.capability");
  const path = usePagePath("org");
  const router = useRouter();
  const nav = useOrgCapabilityNav();
  const [search, setSearch] = useState("");
  const read = usePageQuery(orgExtensionsQuery(orgId));
  const extensions =
    read.kind === "ready"
      ? read.data.extensions.filter(listedInOrg).map((extension) => {
          if (manage) return extension;
          const { reason: _reason, ...summary } = extension;
          return summary;
        })
      : [];
  const { rows } = useOrgExtensionActions({ orgId, canEdit: manage, extensions, onOpen: () => {} });
  const labelOf = (point: string) => {
    const capability = capabilityOfPoint(point);
    return capability.startsWith("point:") ? capability.slice("point:".length) : te(capability);
  };
  const labelsOf = (row: OrgExtensionRow) => row.ext.provides.map(labelOf);
  const shown = rows
    .filter((row) =>
      matchesSearch(search, row.label, row.ext.plugin, ...row.ext.provides, ...labelsOf(row)),
    )
    .sort((a, b) => a.rank - b.rank || a.label.localeCompare(b.label));
  const paged = useClientPaging(shown, { resetKey: search });
  const columns: Column<OrgExtensionRow>[] = [
    {
      key: "extension",
      header: t("title"),
      compact: "title",
      cell: ({ ext, label }) => (
        <CellTitle title={label} image={ext.icon ?? null} description={versionLabel(ext.version)} />
      ),
    },
    {
      key: "capabilities",
      header: t("capabilities"),
      compact: "subtitle",
      cell: (row) => labelsOf(row).join(" · "),
    },
    {
      key: "status",
      header: t("status"),
      compact: "trailing",
      cell: ({ state }) => <Text tone={state.tone}>{state.label}</Text>,
    },
  ];
  if (read.kind === "error") return <ErrorFrame reset={read.retry} />;
  return (
    <ListPage
      header={{
        path: [...path, { label: t("title") }],
        title: t("title"),
        description: t(manage ? "description" : "readOnly"),
        search: { label: t("search"), value: search, onChange: setSearch },
      }}
      sectionNav={{ nav, active: "extensions" }}
      {...(read.kind === "loading" ? { loading: { table: { label: t("title"), columns } } } : {})}
    >
      {read.kind !== "loading" && (
        <DataTable
          label={t("title")}
          columns={columns}
          rows={paged.rows}
          paging={paged.paging}
          rowKey={(row) => row.ext.plugin}
          rowLabel={(row) => row.label}
          onOpen={(row) => router.push(extensionHref(row.ext))}
          empty={{ title: t("empty") }}
          {...(search.trim() !== "" && rows.length > 0
            ? {
                noResults: { description: t("noMatches"), onClear: () => setSearch("") },
              }
            : {})}
        />
      )}
    </ListPage>
  );
}
