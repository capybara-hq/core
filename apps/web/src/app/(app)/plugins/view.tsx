"use client";

import {
  CellTitle,
  type Column,
  DataTable,
  DesktopOnly,
  initialOf,
  ListPage,
  type MenuItem,
  ObjectCard,
  Stack,
  Switch,
  Text,
  TextLink,
  versionLabel,
} from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useEffect, useState } from "react";
import { useCatalogErrorLines } from "../../../components/CatalogParts";
import { ErrorFrame } from "../../../components/ErrorFrame";
import { FilePreviewersSection } from "../../../components/FilePreviewersSection";
import { NoAccess } from "../../../components/NoAccess";
import { OrgPluginUploadDialog } from "../../../components/OrgPluginUploadDialog";
import { useComponentsLabel } from "../../../components/PluginsHead";
import { PointDefaultsSection } from "../../../components/PointDefaultsSection";
import { usePersonalizeNav } from "../../../components/personalize-nav";
import { useExtensionAvailability } from "../../../components/plugins/ExtensionTab";
import { PluginStatusText, usePluginStatus } from "../../../components/plugins/PluginStatus";
import { navLevelOf } from "../../../components/shell/nav";
import { usePagePath, usePathWord } from "../../../components/shell/path";
import {
  type OrgExtensionRow,
  useOrgExtensionActions,
} from "../../../components/useOrgExtensionActions";
import { useRouter } from "../../../i18n/navigation";
import { issueLines } from "../../../lib/api";
import {
  displayNameOf,
  entryDeprecated,
  groupMarketplaceEntries,
  type MarketplaceEntry,
  type MarketplacePlugin,
  type OrgCatalogItem,
  ownedBy,
  requestMarketplaceEntry,
} from "../../../lib/catalog";
import { useClientPaging } from "../../../lib/client-paging";
import { matchesSearch } from "../../../lib/extension-capabilities";
import { listedInOrg, type OrgExtension } from "../../../lib/extensions";
import { useHashItem } from "../../../lib/hash-item";
import {
  canonicalItemOf,
  deploymentExtensionHref,
  extensionHref,
} from "../../../lib/plugin-surface";
import { orgCatalogQuery, orgMarketplaceEntriesQuery } from "../../../lib/query/catalog";
import { orgExtensionsQuery } from "../../../lib/query/channels";
import { retryOnMountOf } from "../../../lib/query/client";
import { useAppMutation } from "../../../lib/query/mutation";
import { usePageQuery } from "../../../lib/query/page-query";
import { useWorkspace } from "../../../lib/query/workspace";
import type { Me } from "../../../lib/session";
import { useErrorMessage } from "../../../lib/use-error-message";
import NotFound from "../not-found";

/**
 * `/plugins`: the org admin's one Plugins surface (org usability spec "One Plugins management
 * surface"; members and guests get the no-access state, and the route table prefetches nothing for
 * them). A record list (ListPage + DataTable) of the plugins the platform offers this org: Package
 * (icon, name, what it brings), Availability (built in, all organizations, the organization's
 * choice, this organization's upload) and Status (a builtin row's disabled switch, "Built in · locked on";
 * Enabled / Off; Setup failed links to the detail with the error; a pending request). A row opens
 * the plugin's detail, where Overview owns the plugin's switch and the Extension tab the
 * extension's. Under it, Deployment extensions: the extensions without a single canonical plugin
 * (declared in the startup configuration, or shipped by several plugins), each opening its own page
 * (`/plugins/extensions/<name>`); then the org's default providers, its file previewers and a
 * pointer to the arrangement of extension UI (Org settings → Appearance). The head keeps Upload and the
 * Marketplace tab (spec §5.1; left out while the deployment keeps the entries from orgs). An old link to
 * an extension (`#plugin=<name>`, the retired `/extensions` page's Sheet, which redirects here)
 * goes on to that extension's tab. From the query cache (the layout prefetched the catalog, the
 * extensions and the entries on a first load).
 */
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
  const personalize = usePersonalizeNav();
  const sectionNav = { nav: personalize, active: "plugins" };
  const [tab, setTab] = useState<"plugins" | "market">("plugins");
  const [search, setSearch] = useState("");
  const [uploading, setUploading] = useState(staging !== null);
  const list = usePageQuery(orgCatalogQuery(orgId));
  const eq = orgExtensionsQuery(orgId);
  const extensions = useQuery({ ...eq, retryOnMount: retryOnMountOf(eq.queryKey) });
  useExtensionHashRedirect(extensions.data?.extensions);
  const [source, setSource] = useState("");
  // The entries (the Marketplace tab). The unfiltered read gives the count and the source options;
  // the grid reads the chosen source.
  const mq = orgMarketplaceEntriesQuery(orgId, "", "");
  // the Marketplace tab is the admins' (catalog.decide)
  const market = useQuery({
    ...mq,
    retry: false,
    retryOnMount: retryOnMountOf(mq.queryKey),
    enabled: manage,
  });
  // The sources the entries come from, by name; the filter shows with two or more. A chosen
  // source that is no longer among them reads as all.
  const sources = market.data === undefined ? [] : sourcesOf(market.data.items);
  const chosen = sources.length > 1 && sources.some((o) => o.id === source) ? source : "";
  const fq = orgMarketplaceEntriesQuery(orgId, chosen, "");
  const filtered = useQuery({ ...fq, enabled: chosen !== "", retry: false });
  const columns = useColumnHeaders();
  if (list.kind === "notFound") return <NotFound />;
  if (list.kind === "error") return <ErrorFrame reset={list.retry} />;
  const items = list.kind === "ready" ? list.data.items : [];
  // One row per plugin of a marketplace, at its latest version
  const entries =
    market.data === undefined ? undefined : groupMarketplaceEntries(market.data.items);
  // The grid of a chosen source is that source's read: loading or failed, never the unfiltered list
  const marketStatus: "ready" | "loading" | "error" =
    chosen === ""
      ? "ready"
      : filtered.isError
        ? "error"
        : filtered.data === undefined
          ? "loading"
          : "ready";
  const shown =
    chosen !== "" && filtered.data !== undefined
      ? groupMarketplaceEntries(filtered.data.items)
      : entries;
  const showMarket = manage && entries !== undefined;
  const active = showMarket && tab === "market" ? "market" : "plugins";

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
    ...(active === "plugins"
      ? { search: { label: t("search"), value: search, onChange: setSearch } }
      : {}),
    ...(showMarket
      ? {
          tabs: [
            {
              id: "plugins",
              label: t("tabs.plugins"),
              count: items.length,
              onSelect: () => setTab("plugins"),
            },
            {
              id: "market",
              label: t("tabs.market"),
              count: entries.length,
              onSelect: () => setTab("market"),
            },
          ],
          activeTab: active,
        }
      : {}),
  };
  if (list.kind === "loading")
    return (
      <ListPage
        header={header}
        sectionNav={sectionNav}
        loading={{ table: { label: t("title"), columns } }}
      />
    );
  const upload = uploading && (
    <OrgPluginUploadDialog
      orgId={orgId}
      me={me}
      {...(staging !== null ? { stagingId: staging } : {})}
      onClose={() => setUploading(false)}
    />
  );
  if (active === "market") {
    return (
      <>
        <Market
          orgId={orgId}
          header={header}
          sectionNav={sectionNav}
          entries={shown ?? []}
          sources={sources}
          source={chosen}
          status={marketStatus}
          loadError={filtered.error}
          onSource={setSource}
        />
        {upload}
      </>
    );
  }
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
 * kept by the redirect) goes on to the extension's tab once the extensions are read.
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
  /** An org admin: rows open the plugin's detail and the management sections show. */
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
  // The plugin's own extension (the one its detail's Extension tab manages), by item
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
  // Extensions without a single canonical plugin in this list
  const listed = new Set(items.map((i) => i.id));
  const deployment = (extensions ?? []).filter((e) => {
    if (!listedInOrg(e)) return false;
    const item = canonicalItemOf(e);
    return item === null || !listed.has(item);
  });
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
          {...(manage
            ? { onOpen: (i: OrgCatalogItem) => router.push(`/plugins/${encodeURIComponent(i.id)}`) }
            : {})}
          empty={{ title: t("empty") }}
          {...(query !== "" && items.length > 0
            ? { noResults: { description: t("noResults", { query }), onClear: clearSearch } }
            : {})}
        />
        {manage && deployment.length > 0 && (
          <DeploymentExtensions orgId={orgId} extensions={deployment} search={query} />
        )}
        {manage && query === "" && (
          // the org's defaults and previewers are configuration: absent on a touch device (§6.72)
          <DesktopOnly>
            <PointDefaultsSection orgId={orgId} />
            <FilePreviewersSection orgId={orgId} />
            <Stack direction="row" gap={12} align="center" wrap>
              <Text variant="prose" tone="muted">
                {t("arrangementPointer")}
              </Text>
              <TextLink href="/settings/appearance">{t("arrangementLink")}</TextLink>
            </Stack>
          </DesktopOnly>
        )}
      </Stack>
    </ListPage>
  );
}

/** The address prefix of the deployment extensions table (`extensionsPage`, `extensionsSize`). */
const DEPLOYMENT_PREFIX = "extensions";

/**
 * Deployment extensions (a subordinate block: its heading and one DataTable): the extensions
 * without a single canonical plugin, with where they come from and their state; a locked one says
 * it is managed in the deployment's settings. A row opens the extension's own page.
 */
function DeploymentExtensions({
  orgId,
  extensions,
  search,
}: {
  orgId: string;
  extensions: OrgExtension[];
  search: string;
}) {
  const t = useTranslations("plugins");
  const tc = useTranslations("plugins.columns");
  const router = useRouter();
  const availabilityOf = useExtensionAvailability();
  const { rows } = useOrgExtensionActions({ orgId, canEdit: true, extensions, onOpen: () => {} });
  const shown = rows.filter((r) => matchesSearch(search, r.label, r.ext.plugin));
  // its own address names beside the plugin table's
  const paged = useClientPaging(shown, { prefix: DEPLOYMENT_PREFIX, resetKey: search });
  if (shown.length === 0) return null;
  const columns: Column<OrgExtensionRow>[] = [
    {
      key: "package",
      header: tc("package"),
      width: 320,
      cell: (r) => (
        <CellTitle
          title={r.label}
          initial={initialOf(r.label)}
          image={r.ext.icon ?? null}
          description={`${r.ext.plugin} · ${versionLabel(r.ext.version)}`}
          mono
        />
      ),
    },
    { key: "availability", header: tc("availability"), cell: (r) => availabilityOf(r.ext) },
    {
      key: "status",
      header: tc("status"),
      // a locked one is managed by the deployment, unless the org has to configure it here
      cell: (r) =>
        r.locked && !r.unavailable && !r.needsConfig ? (
          <Text tone="muted">{t("status.managed")}</Text>
        ) : (
          <Text tone={r.state.tone}>{r.state.label}</Text>
        ),
    },
  ];
  return (
    <Stack gap={8}>
      <Text variant="h2" as="h2">
        {t("deployment.title")}
      </Text>
      <Text variant="prose" tone="muted">
        {t("deployment.description")}
      </Text>
      <DataTable<OrgExtensionRow>
        label={t("deployment.title")}
        columns={columns}
        rows={paged.rows}
        paging={paged.paging}
        rowKey={(r) => r.ext.plugin}
        rowLabel={(r) => r.label}
        rowHeight="roomy"
        onOpen={(r) => router.push(deploymentExtensionHref(r.ext.plugin))}
        empty={{ title: t("deployment.title") }}
      />
    </Stack>
  );
}

/** The distinct sources of the entries, sorted by name. */
const sourcesOf = (items: MarketplaceEntry[]) =>
  [...new Map(items.map((e) => [e.sourceId, e.sourceName])).entries()]
    .map(([id, name]) => ({ id, name }))
    .sort((a, b) => a.name.localeCompare(b.name));

/** One entry's key: an entry is one version of a plugin in one marketplace. */
const keyOf = (e: MarketplaceEntry) => `${e.sourceId}/${e.name}/${e.version ?? ""}`;

/**
 * The Marketplace tab (org admins, spec §5.1 rule 3): the marketplaces' plugins, one row per plugin of a
 * marketplace at its latest version, read-only; Request install asks the super admin to bring the
 * latest in (approving runs the import review with this org as the scope), and the row menu's
 * Other versions asks for another version (a deprecated one reads Deprecated and cannot be asked for;
 * prereleases sit there while a stable version can be asked for). A version asked for in this
 * visit reads Requested (the latest) or Requested <version>; a plugin the deployment
 * has imported reads Installed.
 */
function Market({
  orgId,
  header,
  sectionNav,
  entries,
  sources,
  source,
  status,
  loadError,
  onSource,
}: {
  orgId: string;
  header: Parameters<typeof ListPage>[0]["header"];
  sectionNav: NonNullable<Parameters<typeof ListPage>[0]["sectionNav"]>;
  entries: MarketplacePlugin[];
  sources: { id: string; name: string }[];
  source: string;
  /** The chosen source's read (`ready` without one). */
  status: "ready" | "loading" | "error";
  loadError: unknown;
  onSource(id: string): void;
}) {
  const t = useTranslations("plugins");
  const tc = useTranslations("catalog.admin.entries");
  const locale = useLocale();
  const errorMessage = useErrorMessage();
  const catalogLines = useCatalogErrorLines();
  const [asked, setAsked] = useState<Set<string>>(() => new Set());
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<{ message: string; extra: string[] }>();
  const ask = useAppMutation({
    fn: (e: MarketplaceEntry) =>
      requestMarketplaceEntry(
        orgId,
        { marketplaceId: e.sourceId, name: e.name, version: e.version ?? "" },
        "",
      ),
    invalidates: () => [],
  });
  const request = async (e: MarketplaceEntry) => {
    if (busy !== undefined) return;
    setBusy(keyOf(e));
    setError(undefined);
    try {
      await ask.mutateAsync(e);
      setAsked((s) => new Set(s).add(keyOf(e)));
    } catch (err) {
      setError({ message: errorMessage(err), extra: [...issueLines(err), ...catalogLines(err)] });
    } finally {
      setBusy(undefined);
    }
  };
  const summaryOf = (e: MarketplaceEntry) =>
    locale === "zh" && e.summary.zh !== undefined ? e.summary.zh : e.summary.en;
  /** 已废弃 with the marketplace's reason when it gives one. */
  const deprecatedLabel = (e: MarketplaceEntry) => {
    const version = e.version === null ? tc("noVersion") : versionLabel(e.version);
    const reason = e.deprecated?.reason ?? null;
    return reason !== null
      ? t("market.deprecatedReason", { version, reason })
      : t("market.deprecated", { version });
  };
  const stateOf = ({ latest: e, others }: MarketplacePlugin) => {
    if (asked.has(keyOf(e))) return { label: t("state.requested"), tone: "muted" as const };
    const other = others.find((o) => asked.has(keyOf(o)));
    if (other?.version != null) {
      return {
        label: t("market.requestedVersion", { version: versionLabel(other.version) }),
        tone: "muted" as const,
      };
    }
    return e.adopted !== null
      ? { label: t("market.adopted"), tone: "ok" as const }
      : entryDeprecated(e)
        ? { label: deprecatedLabel(e), tone: "warn" as const }
        : !e.compatible || !e.importable
          ? { label: t("market.unavailable"), tone: "muted" as const }
          : undefined;
  };
  const requestable = (e: MarketplaceEntry) =>
    !asked.has(keyOf(e)) &&
    e.adopted === null &&
    e.compatible &&
    e.importable &&
    !entryDeprecated(e) &&
    e.version !== null;
  /**
   * 其他版本: 申请安装 each other version that can be asked for (asked ones read 已申请); a
   * deprecated version reads 已废弃 (with the reason) and cannot be asked for.
   */
  const menuOf = ({ others }: MarketplacePlugin): MenuItem[] => {
    const items = others.flatMap((o): MenuItem[] => {
      if (o.version === null) return [];
      const version = versionLabel(o.version);
      if (entryDeprecated(o)) {
        return [{ label: deprecatedLabel(o), disabled: true, onSelect: () => {} }];
      }
      if (asked.has(keyOf(o))) {
        return [
          {
            label: t("market.requestedVersion", { version }),
            disabled: true,
            onSelect: () => {},
          },
        ];
      }
      return requestable(o)
        ? [
            {
              label: t("market.requestVersion", { version }),
              onSelect: () => void request(o),
              desktopOnly: true,
            },
          ]
        : [];
    });
    return items.length > 0 ? [{ label: t("market.otherVersions"), submenu: items }] : [];
  };
  const shownError =
    error ??
    (status === "error"
      ? { message: errorMessage(loadError), extra: catalogLines(loadError) }
      : undefined);
  return (
    <ListPage
      header={header}
      sectionNav={sectionNav}
      variant="cards"
      listLabel={t("market.title")}
      {...(status === "loading" ? { loading: true as const } : {})}
      {...(sources.length > 1
        ? {
            scope: {
              label: t("market.source"),
              value: source,
              options: [
                { value: "", label: t("market.allSources") },
                ...sources.map((o) => ({ value: o.id, label: o.name })),
              ],
              onChange: onSource,
            },
          }
        : {})}
      {...(shownError !== undefined
        ? {
            callout: {
              tone: "fail" as const,
              children: (
                <Stack gap={4}>
                  <Text tone="fail">{shownError.message}</Text>
                  {shownError.extra.map((m) => (
                    <Text key={m} variant="small" tone="fail">
                      {m}
                    </Text>
                  ))}
                </Stack>
              ),
            },
          }
        : {})}
      {...(status === "ready" && entries.length === 0
        ? { empty: { text: t("market.empty") } }
        : {})}
    >
      {(status === "error" ? [] : entries).map((plugin) => {
        const e = plugin.latest;
        const state = stateOf(plugin);
        const name = displayNameOf(e, locale);
        return (
          <ObjectCard
            key={plugin.key}
            // the imported plugin's icon (when this org sees it), else the marketplace's
            avatar={{ image: e.icon ?? null }}
            title={name}
            mono={e.displayName === null}
            description={summaryOf(e)}
            meta={[e.sourceName, ...(e.version !== null ? [versionLabel(e.version)] : [])]}
            {...(state !== undefined ? { state } : {})}
            menu={menuOf(plugin)}
            {...(requestable(e)
              ? {
                  primary: {
                    label: t("action.requestImport"),
                    onSelect: () => void request(e),
                    desktopOnly: true,
                  },
                }
              : {})}
          />
        );
      })}
    </ListPage>
  );
}
