"use client";

import {
  CellTitle,
  type Column,
  DataTable,
  DesktopOnly,
  initialOf,
  ListPage,
  Stack,
  Text,
  versionLabel,
} from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useEffect, useState } from "react";
import { ErrorFrame } from "../../../components/ErrorFrame";
import { NoAccess } from "../../../components/NoAccess";
import { OrgPluginUploadDialog } from "../../../components/OrgPluginUploadDialog";
import { useOrgCapabilityNav } from "../../../components/org-capabilities/navigation";
import { useComponentsLabel } from "../../../components/PluginsHead";
import { PluginStatusText, usePluginStatus } from "../../../components/plugins/PluginStatus";
import { navLevelOf } from "../../../components/shell/nav";
import { usePagePath, usePathWord } from "../../../components/shell/path";
import { useRouter } from "../../../i18n/navigation";
import { displayNameOf, type OrgCatalogItem, ownedBy } from "../../../lib/catalog";
import { useClientPaging } from "../../../lib/client-paging";
import { matchesSearch } from "../../../lib/extension-capabilities";
import type { OrgExtension } from "../../../lib/extensions";
import { useHashItem } from "../../../lib/hash-item";
import { canonicalItemOf, extensionHref } from "../../../lib/plugin-surface";
import { orgCatalogQuery } from "../../../lib/query/catalog";
import { orgExtensionsQuery } from "../../../lib/query/channels";
import { retryOnMountOf } from "../../../lib/query/client";
import { usePageQuery } from "../../../lib/query/page-query";
import { useWorkspace } from "../../../lib/query/workspace";
import type { Me } from "../../../lib/session";
import NotFound from "../not-found";

/** The org's package inventory, with read-only access for members. */
export default function PluginsView({ staging }: { staging: string | null }) {
  // members read the list (workspace nav spec §4.2); management stays the org admins'
  const ws = useWorkspace({ min: "member", setup: "step" });
  if (ws.kind === "pending" || ws.kind === "noOrg") return null;
  if (ws.kind === "noAccess") return <NoAccess need={ws.need} />;
  return <Plugins orgId={ws.orgId} me={ws.me} staging={staging} />;
}

function Plugins({ orgId, me, staging }: { orgId: string; me: Me; staging: string | null }) {
  const scope = usePagePath("org");
  const pw = usePathWord("org");
  const t = useTranslations("plugins");
  const manage = navLevelOf(me) === "admin";
  const personalize = useOrgCapabilityNav();
  const sectionNav = { nav: personalize, active: "plugins" };
  const [search, setSearch] = useState("");
  const [uploading, setUploading] = useState(staging !== null);
  const list = usePageQuery(orgCatalogQuery(orgId));
  const eq = orgExtensionsQuery(orgId);
  const extensions = useQuery({ ...eq, retryOnMount: retryOnMountOf(eq.queryKey) });
  useExtensionHashRedirect(extensions.data?.extensions);
  const columns = useColumnHeaders();
  if (list.kind === "notFound") return <NotFound />;
  if (list.kind === "error") return <ErrorFrame reset={list.retry} />;
  const items = list.kind === "ready" ? list.data.items : [];
  const header = {
    path: [...scope, pw("plugins")],
    title: t("title"),
    description: t("description"),
    // Upload (spec §14): a .tgz plugin package, or a skill .zip (org admins)
    ...(manage
      ? {
          actions: [
            {
              label: t("upload.action"),
              variant: "primary" as const,
              // configuration: absent on a touch device (design §6.72)
              desktopOnly: true,
              onSelect: () => setUploading(true),
            },
          ],
        }
      : {}),
    search: { label: t("search"), value: search, onChange: setSearch },
  };
  if (list.kind === "loading")
    return (
      <ListPage
        header={header}
        sectionNav={sectionNav}
        loading={{ table: { label: t("title"), columns } }}
      />
    );
  const upload = manage && uploading && (
    <OrgPluginUploadDialog
      orgId={orgId}
      me={me}
      {...(staging !== null ? { stagingId: staging } : {})}
      onClose={() => setUploading(false)}
    />
  );
  return (
    <>
      <PluginList
        orgId={orgId}
        header={header}
        sectionNav={sectionNav}
        manage={manage}
        items={items}
        extensions={extensions.data?.extensions}
        search={search}
        clearSearch={() => setSearch("")}
      />
      {upload}
    </>
  );
}

/** The plugin table's column headers (the loading shape draws the same ones). */
function useColumnHeaders(): Column<never>[] {
  const t = useTranslations("plugins.columns");
  return [
    { key: "package", header: t("package"), width: 320, cell: () => null },
    { key: "availability", header: t("availability"), cell: () => null },
    { key: "status", header: t("status"), cell: () => null },
  ];
}

/**
 * An old link to an extension (the `#plugin=<name>` of the retired `/extensions` page's Sheet,
 * kept by the redirect) goes on to the extension's page once the extensions are read.
 */
function useExtensionHashRedirect(extensions: readonly OrgExtension[] | undefined) {
  const hash = useHashItem("plugin");
  const router = useRouter();
  const target = hash.id === null ? undefined : extensions?.find((e) => e.plugin === hash.id);
  const href = target === undefined ? null : extensionHref(target);
  useEffect(() => {
    if (href !== null) router.replace(href);
  }, [href, router]);
}

function PluginList({
  orgId,
  header,
  sectionNav,
  manage,
  items,
  extensions,
  search,
  clearSearch,
}: {
  orgId: string;
  header: Parameters<typeof ListPage>[0]["header"];
  sectionNav: NonNullable<Parameters<typeof ListPage>[0]["sectionNav"]>;
  /** An org admin: the status links and the management sections show. */
  manage: boolean;
  items: OrgCatalogItem[];
  extensions: OrgExtension[] | undefined;
  search: string;
  clearSearch(): void;
}) {
  const t = useTranslations("plugins");
  const tc = useTranslations("plugins.columns");
  const locale = useLocale();
  const router = useRouter();
  const componentsLabel = useComponentsLabel();
  const query = search.trim();
  const availability = (i: OrgCatalogItem) =>
    i.builtin
      ? t("availability.builtin")
      : ownedBy(i, orgId)
        ? t("availability.ownUpload")
        : i.scope === "all"
          ? t("availability.all")
          : t("availability.choice");
  const statusOf = usePluginStatus();
  // The plugin's own extension (the one it ships as its canonical source), by item
  const own = new Map(
    (extensions ?? []).flatMap((e) => {
      const item = canonicalItemOf(e);
      return item === null ? [] : [[item, e] as const];
    }),
  );
  const status = (i: OrgCatalogItem) => statusOf(i, own.get(i.id));
  // What needs the org admin first (a failed setup, needs configuration, an extension turned off),
  // then the rest in the kernel's order
  const shown = items
    .filter((i) => matchesSearch(query, displayNameOf(i, locale), i.name))
    .map((i, at) => ({ i, at, rank: status(i).rank === 0 ? 0 : 1 }))
    .sort((a, b) => a.rank - b.rank || a.at - b.at)
    .map((r) => r.i);
  // loads whole and pages on the client; a search goes back to page 1
  const paged = useClientPaging(shown, { resetKey: query });
  const columns: Column<OrgCatalogItem>[] = [
    {
      key: "package",
      header: tc("package"),
      width: 320,
      cell: (i) => {
        const name = displayNameOf(i, locale);
        const upgrade = i.installed?.upgradeAvailable ?? null;
        return (
          <CellTitle
            title={name}
            initial={initialOf(name)}
            image={i.icon ?? null}
            description={[
              componentsLabel(i.componentCounts),
              ...(upgrade !== null ? [t("chips.upgrade", { version: versionLabel(upgrade) })] : []),
            ].join(" · ")}
          />
        );
      },
    },
    { key: "availability", header: tc("availability"), cell: availability },
    {
      key: "status",
      header: tc("status"),
      // its links (setup failed, needs configuration, extension off) go to their own place
      interactive: true,
      cell: (i) => {
        const s = status(i);
        // a member reads the state; its links lead to the admins' pages (desktop only, design
        // §6.72: a touch device reads the state as a member does)
        const plain = <Text tone={s.tone}>{s.label}</Text>;
        return manage ? (
          <DesktopOnly fallback={plain}>
            <PluginStatusText status={s} name={displayNameOf(i, locale)} />
          </DesktopOnly>
        ) : (
          plain
        );
      },
    },
  ];
  return (
    <ListPage header={header} sectionNav={sectionNav}>
      <Stack gap={24}>
        <DataTable<OrgCatalogItem>
          label={t("title")}
          columns={columns}
          rows={paged.rows}
          paging={paged.paging}
          rowKey={(i) => i.id}
          rowLabel={(i) => displayNameOf(i, locale)}
          rowHeight="roomy"
          // a member opens it too: the plugin page is read-only for members (spec §1 "Members")
          onOpen={(i: OrgCatalogItem) => router.push(`/plugins/${encodeURIComponent(i.id)}`)}
          empty={{ title: t("empty") }}
          {...(query !== "" && items.length > 0
            ? { noResults: { description: t("noResults", { query }), onClear: clearSearch } }
            : {})}
        />
      </Stack>
    </ListPage>
  );
}
