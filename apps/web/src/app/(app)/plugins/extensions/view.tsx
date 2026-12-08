"use client";

import {
  CellTitle,
  type Column,
  DataTable,
  initialOf,
  ListPage,
  Select,
  Stack,
  Text,
  TextLink,
  versionLabel,
} from "@capybara-hq/design";
import { useLocale, useTranslations } from "next-intl";
import { ErrorFrame } from "../../../../components/ErrorFrame";
import { NoAccess } from "../../../../components/NoAccess";
import { useOrgCapabilityNav } from "../../../../components/org-capabilities/navigation";
import { usePagePath } from "../../../../components/shell/path";
import {
  type OrgExtensionRow,
  useOrgExtensionActions,
} from "../../../../components/useOrgExtensionActions";
import { useRouter, useSearchParams } from "../../../../i18n/navigation";
import { replaceAddress } from "../../../../lib/address";
import { displayNameOf } from "../../../../lib/catalog";
import { useClientPaging } from "../../../../lib/client-paging";
import { capabilityOfPoint, matchesSearch } from "../../../../lib/extension-capabilities";
import { labelLocale } from "../../../../lib/extension-label";
import { listedInOrg } from "../../../../lib/extensions";
import { roleAtLeast } from "../../../../lib/members";
import { extensionHref } from "../../../../lib/plugin-surface";
import { orgCatalogQuery } from "../../../../lib/query/catalog";
import { orgExtensionsQuery } from "../../../../lib/query/channels";
import { usePageQuery } from "../../../../lib/query/page-query";
import { useWorkspace } from "../../../../lib/query/workspace";

export default function OrgExtensionsView() {
  const ws = useWorkspace({ min: "member" });
  if (ws.kind === "pending" || ws.kind === "noOrg") return null;
  if (ws.kind === "noAccess") return <NoAccess need={ws.need} />;
  return <Extensions orgId={ws.orgId} manage={roleAtLeast(ws.role, "admin")} />;
}

const STATES = ["unavailable", "needsConfig", "on", "off"] as const;

const parseState = (value: string | null) => STATES.find((state) => state === value) ?? "";

function changeFilters(updates: Record<string, string>) {
  const url = new URL(window.location.href);
  for (const [key, value] of Object.entries(updates)) {
    if (value === "") url.searchParams.delete(key);
    else url.searchParams.set(key, value);
  }
  url.searchParams.delete("page");
  replaceAddress(url.pathname + url.search + url.hash);
}

function stateOf(row: OrgExtensionRow): (typeof STATES)[number] {
  if (row.unavailable) return "unavailable";
  if (row.needsConfig) return "needsConfig";
  return row.ext.enabled ? "on" : "off";
}

function packageIdsOf(row: OrgExtensionRow) {
  const itemId = row.ext.canonicalItemId ?? row.ext.catalogItem?.itemId;
  return row.ext.sourceItemIds ?? (itemId == null ? [] : [itemId]);
}

function Extensions({ orgId, manage }: { orgId: string; manage: boolean }) {
  const t = useTranslations("orgCapability.extensions");
  const te = useTranslations("extensions.capability");
  const path = usePagePath("org");
  const router = useRouter();
  const nav = useOrgCapabilityNav();
  const locale = labelLocale(useLocale());
  const params = useSearchParams();
  const search = params.get("q") ?? "";
  const state = parseState(params.get("state"));
  const capability = params.get("capability") ?? "";
  const catalog = usePageQuery(orgCatalogQuery(orgId));
  const read = usePageQuery(orgExtensionsQuery(orgId));
  const extensions = read.kind === "ready" ? read.data.extensions.filter(listedInOrg) : [];
  const { rows } = useOrgExtensionActions({ orgId, canEdit: manage, extensions, onOpen: () => {} });
  const labelOf = (point: string) => {
    const capability = capabilityOfPoint(point);
    return capability.startsWith("point:") ? capability.slice("point:".length) : te(capability);
  };
  const labelsOf = (row: OrgExtensionRow) => row.ext.provides.map(labelOf);
  /**
   * What the capabilities cell shows (#1725): the extension points it provides; for one that
   * provides none, its agent tools and UI from the permissions (only org admins read them), else a
   * dash, never a blank cell.
   */
  const shownOf = (row: OrgExtensionRow) => {
    const provided = labelsOf(row);
    if (provided.length > 0) return provided.join(" · ");
    const categories = new Set(row.ext.permissions.map((group) => group.category));
    const contributed = (["tools", "ui"] as const)
      .filter((c) => categories.has(c))
      .map((c) => te(c));
    return contributed.length > 0 ? contributed.join(" · ") : "—";
  };
  const catalogItems = new Map(
    (catalog.kind === "ready" ? catalog.data.items : []).map((item) => [item.id, item]),
  );
  const packagesOf = (row: OrgExtensionRow) =>
    packageIdsOf(row).flatMap((id) => {
      const item = catalogItems.get(id);
      return item === undefined ? [] : [{ id, name: displayNameOf(item, locale) }];
    });
  const capabilities = [...new Set(rows.flatMap(({ ext }) => ext.provides))].sort((a, b) =>
    labelOf(a).localeCompare(labelOf(b), locale),
  );
  const rank = (row: OrgExtensionRow) =>
    row.problem !== undefined ||
    row.ext.reason === "failed" ||
    row.ext.reason === "isolation_unavailable"
      ? 0
      : row.needsConfig
        ? 1
        : row.rank + 1;
  const shown = rows
    .filter(
      (row) =>
        (state === "" || stateOf(row) === state) &&
        (capability === "" || row.ext.provides.includes(capability)) &&
        matchesSearch(
          search,
          row.label,
          row.ext.plugin,
          ...row.ext.provides,
          ...labelsOf(row),
          ...packagesOf(row).map(({ name }) => name),
        ),
    )
    .sort(
      (a, b) =>
        rank(a) - rank(b) ||
        a.label.localeCompare(b.label) ||
        a.ext.plugin.localeCompare(b.ext.plugin),
    );
  const paged = useClientPaging(shown, { resetKey: JSON.stringify([search, state, capability]) });
  const columns: Column<OrgExtensionRow>[] = [
    {
      key: "extension",
      header: t("title"),
      compact: "title",
      cell: ({ ext, label }) => (
        <CellTitle
          title={label}
          initial={initialOf(label)}
          image={ext.icon ?? null}
          description={versionLabel(ext.version)}
        />
      ),
    },
    {
      key: "capabilities",
      header: t("capabilities"),
      compact: "subtitle",
      cell: shownOf,
    },
    {
      key: "packages",
      header: t("packages"),
      compact: "meta",
      cell: (row) => {
        const packages = packagesOf(row);
        return packages.length === 0 ? (
          "—"
        ) : (
          <Stack gap={4}>
            {packages.map(({ id, name }) => (
              <TextLink key={id} href={`/plugins/${encodeURIComponent(id)}`}>
                {name}
              </TextLink>
            ))}
          </Stack>
        );
      },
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
        search: { label: t("search"), value: search, onChange: (q) => changeFilters({ q }) },
      }}
      sectionNav={{ nav, active: "extensions" }}
      filterCount={Number(state !== "") + Number(capability !== "")}
      filters={
        <>
          <Select
            aria-label={t("status")}
            options={[
              { value: "", label: t("allStates") },
              ...STATES.map((value) => ({ value, label: t(`states.${value}`) })),
            ]}
            value={state}
            onChange={(event) => changeFilters({ state: event.target.value })}
          />
          <Select
            aria-label={t("capabilities")}
            options={[
              { value: "", label: t("allCapabilities") },
              ...capabilities.map((value) => ({ value, label: labelOf(value) })),
            ]}
            value={capability}
            onChange={(event) => changeFilters({ capability: event.target.value })}
          />
        </>
      }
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
          {...((search.trim() !== "" || state !== "" || capability !== "") && rows.length > 0
            ? {
                noResults: {
                  description: t("noMatches"),
                  onClear: () => changeFilters({ q: "", state: "", capability: "" }),
                },
              }
            : {})}
        />
      )}
    </ListPage>
  );
}
