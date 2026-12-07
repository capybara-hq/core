"use client";

import {
  ListPage,
  type MenuItem,
  ObjectCard,
  Stack,
  Text,
  versionLabel,
} from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useState } from "react";
import { useCatalogErrorLines } from "../../../components/CatalogParts";
import { ErrorFrame } from "../../../components/ErrorFrame";
import { NoAccess } from "../../../components/NoAccess";
import { useOrgCapabilityNav } from "../../../components/org-capabilities/navigation";
import { usePagePath } from "../../../components/shell/path";
import { issueLines } from "../../../lib/api";
import {
  descriptionOf,
  displayNameOf,
  entryDeprecated,
  groupMarketplaceEntries,
  type MarketplaceEntry,
  type MarketplacePlugin,
  ownedBy,
  requestMarketplaceEntry,
} from "../../../lib/catalog";
import { parseOrgMarketplaceTab } from "../../../lib/org-capability-tabs";
import { orgCatalogQuery, orgMarketplaceEntriesQuery } from "../../../lib/query/catalog";
import { retryOnMountOf } from "../../../lib/query/client";
import { useAppMutation } from "../../../lib/query/mutation";
import { usePageQuery } from "../../../lib/query/page-query";
import { useWorkspace } from "../../../lib/query/workspace";
import { useUrlTab } from "../../../lib/url-tab";
import { useErrorMessage } from "../../../lib/use-error-message";

type Tab = ReturnType<typeof parseOrgMarketplaceTab>;
type Header = Parameters<typeof ListPage>[0]["header"];
type Sections = NonNullable<Parameters<typeof ListPage>[0]["sectionNav"]>;

export default function MarketplaceView({ initial }: { initial: Tab }) {
  const ws = useWorkspace({ min: "admin" });
  if (ws.kind === "pending" || ws.kind === "noOrg") return null;
  if (ws.kind === "noAccess") return <NoAccess need={ws.need} />;
  return <Marketplace orgId={ws.orgId} initial={initial} />;
}

function Marketplace({ orgId, initial }: { orgId: string; initial: Tab }) {
  const t = useTranslations("orgCapability.market");
  const path = usePagePath("org");
  const nav = useOrgCapabilityNav();
  const [tab, selectTab] = useUrlTab(initial, parseOrgMarketplaceTab, "imported");
  const header: Header = {
    title: t("title"),
    path: [...path, { label: t("title") }],
    description: t(tab === "imported" ? "description" : "discoverDescription"),
    tabs: (["imported", "discover"] as const).map((id) => ({
      id,
      label: t(id),
      onSelect: () => selectTab(id),
    })),
    activeTab: tab,
  };
  const sectionNav = { nav, active: "marketplace" };
  return tab === "imported" ? (
    <ImportedPackages key={orgId} orgId={orgId} header={header} sectionNav={sectionNav} />
  ) : (
    <DiscoverPackages key={orgId} orgId={orgId} header={header} sectionNav={sectionNav} />
  );
}

function ImportedPackages({
  orgId,
  header,
  sectionNav,
}: {
  orgId: string;
  header: Header;
  sectionNav: Sections;
}) {
  const t = useTranslations("orgCapability.market");
  const locale = useLocale();
  const read = usePageQuery(orgCatalogQuery(orgId));
  if (read.kind === "error") return <ErrorFrame reset={read.retry} />;
  const items =
    read.kind === "ready"
      ? read.data.items.filter(
          (item) => !item.builtin && !ownedBy(item, orgId) && item.state !== "not_offered",
        )
      : [];
  return (
    <ListPage
      header={header}
      sectionNav={sectionNav}
      variant="cards"
      listLabel={t("imported")}
      {...(read.kind === "loading" ? { loading: true as const } : {})}
      {...(read.kind !== "loading" && items.length === 0 ? { empty: { text: t("empty") } } : {})}
    >
      {items.map((item) => {
        const href = `/plugins/${encodeURIComponent(item.id)}`;
        return (
          <ObjectCard
            key={item.id}
            title={displayNameOf(item, locale)}
            href={href}
            avatar={{ image: item.icon ?? null }}
            description={descriptionOf(item, locale)}
            state={{ label: t(`state.${item.state}`), tone: item.state === "on" ? "ok" : "muted" }}
            {...(item.state === "off" && item.switchable
              ? {
                  primary: { label: t("enable"), href: `${href}/enable`, desktopOnly: true },
                }
              : {})}
          />
        );
      })}
    </ListPage>
  );
}

function DiscoverPackages({
  orgId,
  header,
  sectionNav,
}: {
  orgId: string;
  header: Header;
  sectionNav: Sections;
}) {
  const t = useTranslations("orgCapability.market");
  const [source, setSource] = useState("");
  const base = orgMarketplaceEntriesQuery(orgId, "", "");
  const market = useQuery({ ...base, retry: false, retryOnMount: retryOnMountOf(base.queryKey) });
  const all = market.data?.items ?? [];
  const sources = sourcesOf(all);
  const chosen = sources.length > 1 && sources.some((option) => option.id === source) ? source : "";
  const filtered = useQuery({
    ...orgMarketplaceEntriesQuery(orgId, chosen, ""),
    enabled: chosen !== "",
    retry: false,
  });
  if (market.error?.status === 404) {
    return (
      <ListPage
        header={header}
        sectionNav={sectionNav}
        variant="cards"
        empty={{ text: t("discoveryUnavailable") }}
      />
    );
  }
  const read = chosen === "" ? market : filtered;
  return (
    <ExternalEntries
      orgId={orgId}
      header={header}
      sectionNav={sectionNav}
      entries={groupMarketplaceEntries(read.data?.items ?? [])}
      sources={sources}
      source={chosen}
      status={
        read.isPending ? "loading" : read.isError && read.data === undefined ? "error" : "ready"
      }
      loadError={read.error}
      onSource={setSource}
    />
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
function ExternalEntries({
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
