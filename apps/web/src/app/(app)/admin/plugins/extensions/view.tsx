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
import { useQueries } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { ExtensionStatusMark } from "../../../../../components/AdminExtensionParts";
import { useCapabilityLabel } from "../../../../../components/ExtensionTabs";
import { NoAccess } from "../../../../../components/NoAccess";
import { ClearFilters, restoreFilterFocus } from "../../../../../components/paged-table";
import { usePagePath } from "../../../../../components/shell/path";
import { useSearchParams } from "../../../../../i18n/navigation";
import { replaceAddress } from "../../../../../lib/address";
import { EXTENSION_STATUSES } from "../../../../../lib/admin-extensions";
import { useClientPaging } from "../../../../../lib/client-paging";
import type { Capability } from "../../../../../lib/extension-capabilities";
import { labelLocale } from "../../../../../lib/extension-label";
import { missingExtensionSources } from "../../../../../lib/platform-extension-sources";
import { adminExtensionHref } from "../../../../../lib/plugin-surface";
import {
  adminExtensionsQuery,
  catalogItemQuery,
  catalogItemsQuery,
} from "../../../../../lib/query/admin";
import { retryOnMountOf } from "../../../../../lib/query/client";
import { usePageQuery } from "../../../../../lib/query/page-query";
import { useAdmin } from "../../../../../lib/query/workspace";
import { extensionInventory, filterExtensionInventory, type InventoryRow } from "./inventory";

export default function PlatformExtensions() {
  const gate = useAdmin();
  if (gate.kind === "pending") return null;
  if (gate.kind === "noAccess") return <NoAccess need={gate.need} />;
  return <ExtensionRecords />;
}

function changeFilter(key: string, value: string) {
  const url = new URL(window.location.href);
  if (value === "") url.searchParams.delete(key);
  else url.searchParams.set(key, value);
  url.searchParams.delete("page");
  replaceAddress(url.pathname + url.search + url.hash);
}

function ExtensionRecords() {
  const entry = useTranslations("capabilityEntry");
  const t = useTranslations("platformCapability.inventory");
  const status = useTranslations("admin.extensions.status");
  const locale = labelLocale(useLocale());
  const standardLabel = useCapabilityLabel();
  const label = (point: Capability) => {
    switch (point) {
      case "point:context":
        return entry("context");
      case "point:conversation-target":
        return entry("localAgents");
      case "point:push-provider":
        return entry("push");
      case "point:trigger-source":
        return entry("triggerSources");
      case "point:counter":
        return t("usageCounter");
      default:
        return standardLabel(point);
    }
  };
  const path = usePagePath("admin", { label: entry("extensions") });
  const params = useSearchParams();
  const search = params.get("q") ?? "";
  const state = EXTENSION_STATUSES.find((value) => value === params.get("state")) ?? null;
  const capability = params.get("capability");
  const extensions = usePageQuery(adminExtensionsQuery());
  const catalog = usePageQuery(catalogItemsQuery());
  const extensionRows = extensions.kind === "ready" ? extensions.data.extensions : [];
  const catalogRows = catalog.kind === "ready" ? catalog.data.items : [];
  const missing =
    catalog.kind === "loading" ? [] : missingExtensionSources(extensionRows, catalogRows);
  const resolved = useQueries({
    queries: missing.map((id) => {
      const query = catalogItemQuery(id);
      return { ...query, retryOnMount: retryOnMountOf(query.queryKey) };
    }),
  });
  const packages = [
    ...catalogRows,
    ...resolved.flatMap(({ data, error }) =>
      data !== undefined && error?.status !== 404 ? [data.item] : [],
    ),
  ];
  const rows = extensionInventory(extensionRows, packages, locale);
  const filtered = filterExtensionInventory(rows, { q: search, state, capability }, label);
  const paged = useClientPaging(filtered);
  const filtering = search.trim() !== "" || state !== null || capability !== null;
  const clear = () => {
    restoreFilterFocus(t("search"));
    const url = new URL(window.location.href);
    for (const key of ["q", "state", "capability", "page"]) url.searchParams.delete(key);
    replaceAddress(url.pathname + url.search + url.hash);
  };
  const capabilities = [...new Set(rows.flatMap((row) => row.capabilities))].sort((a, b) =>
    label(a).localeCompare(label(b), locale),
  );
  const attention = rows.filter((row) => row.rank < 2).length;
  const retry = extensions.kind === "error" ? extensions.retry : undefined;
  let tableState: "ready" | "loading" | "error";
  if (extensions.kind === "ready") tableState = "ready";
  else if (extensions.kind === "loading") tableState = "loading";
  else tableState = "error";
  const columns: Column<InventoryRow>[] = [
    {
      key: "name",
      header: entry("extensions"),
      compact: "title",
      // As wide as the longest name: beside the wrap columns an ellipsis column shrank to a few
      // characters, cutting the display and package names (#1770).
      fit: true,
      cell: (row) => (
        <TextLink href={adminExtensionHref(row)}>
          <CellTitle
            title={row.label}
            {...(row.label === row.name ? {} : { description: row.name })}
            initial={initialOf(row.label)}
            image={row.icon}
          />
        </TextLink>
      ),
    },
    {
      key: "state",
      header: t("state"),
      compact: "trailing",
      fit: true,
      cell: (row) => <ExtensionStatusMark status={row.status} />,
    },
    {
      key: "capabilities",
      header: entry("hub"),
      compact: "subtitle",
      wrap: true,
      cell: (row) => row.capabilities.map(label).join(", ") || "—",
    },
    {
      key: "diagnostic",
      header: t("diagnostic"),
      compact: "meta",
      wrap: true,
      cell: (row) => (row.diagnostic === null ? "—" : t(`reason.${row.diagnostic}`)),
    },
    {
      key: "packages",
      header: entry("plugins"),
      compact: "meta",
      wrap: true,
      cell: (row) =>
        row.packages.length === 0 ? (
          "—"
        ) : (
          <Stack gap={4}>
            {row.packages.map((item) => (
              <TextLink key={item.id} href={`/admin/plugins/${encodeURIComponent(item.id)}`}>
                {item.label ?? t("packageUnknown")}
              </TextLink>
            ))}
          </Stack>
        ),
    },
    {
      key: "version",
      header: t("runningVersion"),
      compact: "meta",
      fit: true,
      cell: (row) => (
        <Text variant="small">{row.runningVersions.map(versionLabel).join(", ") || "—"}</Text>
      ),
    },
  ];
  return (
    <ListPage
      header={{
        path,
        title: entry("extensions"),
        description: t("description"),
        search: {
          label: t("search"),
          value: search,
          onChange: (value) => changeFilter("q", value),
        },
        actions: [{ label: entry("marketplace"), href: "/admin/marketplace", variant: "default" }],
      }}
      {...(attention > 0
        ? { callout: { tone: "warn", children: t("attention", { count: attention }) } }
        : {})}
      filters={
        <>
          <Select
            aria-label={t("state")}
            options={[
              { value: "", label: t("allStates") },
              ...EXTENSION_STATUSES.map((value) => ({ value, label: status(value) })),
            ]}
            value={state ?? ""}
            onChange={(event) => changeFilter("state", event.target.value)}
          />
          <Select
            aria-label={entry("hub")}
            options={[
              { value: "", label: t("allCapabilities") },
              ...capabilities.map((value) => ({ value, label: label(value) })),
            ]}
            value={capability ?? ""}
            onChange={(event) => changeFilter("capability", event.target.value)}
          />
          <ClearFilters show={filtering} onClear={clear} />
        </>
      }
      filterCount={Number(state !== null) + Number(capability !== null)}
    >
      <DataTable
        columns={columns}
        rows={paged.rows}
        rowKey={(row) => row.name}
        label={entry("extensions")}
        paging={paged.paging}
        state={tableState}
        {...(retry === undefined ? {} : { error: { code: "unknown", onRetry: retry } })}
        empty={{ title: t("empty") }}
        {...(filtering && { noResults: { description: t("noResults"), onClear: clear } })}
      />
    </ListPage>
  );
}
