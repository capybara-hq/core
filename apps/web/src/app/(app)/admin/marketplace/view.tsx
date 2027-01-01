"use client";

import {
  ListPage,
  type MenuItem,
  ObjectCard,
  Stack,
  Text,
  versionLabel,
} from "@capybara-hq/design";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { type ReactNode, useEffect, useState } from "react";
import { useCatalogErrorLines } from "../../../../components/CatalogParts";
import { NoAccess } from "../../../../components/NoAccess";
import { restoreFilterFocus } from "../../../../components/paged-table";
import { useRouter } from "../../../../i18n/navigation";
import { replaceAddress } from "../../../../lib/address";
import { issueLines } from "../../../../lib/api";
import {
  compareSemver,
  displayNameOf,
  entryDeprecated,
  entryHost,
  groupMarketplaceEntries,
  importMarketplaceEntry,
  importPageHref,
  type MarketplaceEntry,
  type MarketplacePlugin,
  marketplaceSourceText,
  shortCommit,
} from "../../../../lib/catalog";
import {
  marketplaceEntriesQuery,
  marketplacesQuery,
  stagedImportQuery,
} from "../../../../lib/query/admin";
import { retryOnMountOf } from "../../../../lib/query/client";
import { useAppMutation } from "../../../../lib/query/mutation";
import { useAdmin } from "../../../../lib/query/workspace";
import { useErrorMessage } from "../../../../lib/use-error-message";
import { useMarketplaceHead } from "./market-head";

/** The search box debounce (a browser timer; no server state involved). */
const SEARCH_DEBOUNCE_MS = 300;

type Notice = { message: string; extra: string[] };

/** One entry's row key: an entry is one version of a plugin in one marketplace. */
const keyOf = (e: MarketplaceEntry) => `${e.sourceId}/${e.name}/${e.version ?? ""}`;

/**
 * Marketplace entries, grouped by source and plugin. Each row shows the latest version, the
 * source, the permission summary and the installation state. An install or update downloads,
 * verifies and stages the selected version, then opens the review wizard. Older installed
 * versions can be restored from the package's Versions tab.
 *
 * The current marketplace and search filter identify the query cache entry. Source choices
 * appear when there is more than one marketplace. A failed read offers a retry, and truncated
 * results or staging errors appear above the list.
 */
export default function PlatformMarketplaceView({ sourceId, q }: { sourceId: string; q: string }) {
  const gate = useAdmin();
  if (gate.kind === "pending") return null;
  if (gate.kind === "noAccess") return <NoAccess need={gate.need} />;
  return <Catalog initial={{ sourceId, q }} />;
}

function Catalog({ initial }: { initial: { sourceId: string; q: string } }) {
  const { path, ...marketHead } = useMarketplaceHead("browse");
  const t = useTranslations("catalog.admin.entries");
  const ta = useTranslations("catalog.admin");

  const paging = useTranslations("common.paging");
  const td = useTranslations("catalog");
  const locale = useLocale();
  const router = useRouter();
  const errorMessage = useErrorMessage();
  const catalogLines = useCatalogErrorLines();
  // The initial source and search come from the address, with their entries read on the server
  const [sourceId, setSourceId] = useState(initial.sourceId);
  const [q, setQ] = useState(initial.q);
  // Debounced search: request again 300 ms after typing stops
  const [query, setQuery] = useState(initial.q);
  useEffect(() => {
    const timer = setTimeout(() => setQuery(q.trim()), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [q]);
  const eq = marketplaceEntriesQuery(sourceId, query);
  const entries = useQuery({ ...eq, retryOnMount: retryOnMountOf(eq.queryKey) });
  const reload = () => void entries.refetch();
  let state:
    | { kind: "ready"; data: NonNullable<typeof entries.data> }
    | { kind: "error" }
    | { kind: "loading" };
  if (entries.data !== undefined) state = { kind: "ready", data: entries.data };
  else if (entries.error) state = { kind: "error" };
  else state = { kind: "loading" };
  const mq = marketplacesQuery();
  const sources = useQuery({ ...mq, retryOnMount: retryOnMountOf(mq.queryKey) }).data?.items;
  const [notice, setNotice] = useState<Notice>();
  const [busy, setBusy] = useState<string>();
  const rows = groupMarketplaceEntries(state.kind === "ready" ? state.data.items : []);
  const truncated = state.kind === "ready" && state.data.truncated === true;
  const sourceList = sources ?? [];
  const qc = useQueryClient();
  // Stages the entry for review: the answer is the staged import, which the review page reads.
  const stage = useAppMutation({
    fn: (e: MarketplaceEntry) => importMarketplaceEntry(e, e.version),
    invalidates: () => [],
    onSuccess: (p) => qc.setQueryData(stagedImportQuery(p.stagingId).queryKey, p),
  });

  const doImport = async (e: MarketplaceEntry) => {
    setBusy(keyOf(e));
    setNotice(undefined);
    try {
      const p = await stage.mutateAsync(e);
      router.push(importPageHref(p.stagingId));
    } catch (err) {
      setNotice({ message: errorMessage(err), extra: [...issueLines(err), ...catalogLines(err)] });
    } finally {
      setBusy(undefined);
    }
  };

  const summaryOf = (e: MarketplaceEntry) =>
    locale === "zh" && e.summary.zh !== undefined ? e.summary.zh : e.summary.en;
  const imported = (e: MarketplaceEntry) =>
    e.version !== null && (e.adopted?.versions.includes(e.version) ?? false);
  /** Why an entry cannot be imported, naming the host when it is outside allowedHosts. */
  const reasonOf = (e: MarketplaceEntry) =>
    e.reason === "host_not_allowed"
      ? t("reason.host_not_allowed", {
          host: entryHost(e.source) ?? marketplaceSourceText(e.source),
        })
      : t("reason.path_needs_git_marketplace");
  /** The second line of a source: a git commit or the branch it follows, a repository path. */
  const sourceNote = (e: MarketplaceEntry): string | null => {
    const s = e.source;
    if ("path" in s) return t("pathSource", { path: s.path });
    if (!("git" in s)) return null;
    if (s.git.commit !== undefined) return t("gitPinned", { commit: shortCommit(s.git.commit) });
    return s.git.ref !== undefined ? t("gitFollows", { ref: s.git.ref }) : t("gitFollowsDefault");
  };

  const versionText = (e: MarketplaceEntry) => {
    if (e.compatible) return e.version ?? t("noVersion");
    return t("incompatible", {
      version: e.version == null ? t("noVersion") : versionLabel(e.version),
    });
  };
  const metaOf = (e: MarketplaceEntry): (string | { label: string; tone: "warn" })[] => {
    const note = sourceNote(e);
    const permissionMeta: (string | { label: string; tone: "warn" })[] = [];
    if (e.permissions === null) {
      permissionMeta.push(t("permissionsNone"));
    } else {
      permissionMeta.push(t("permissionsCount", { n: e.permissions.keys.length }));
      if (e.permissions.sensitive.length > 0) {
        permissionMeta.push({
          label: t("permissionsSensitive", { n: e.permissions.sensitive.length }),
          tone: "warn" as const,
        });
      }
    }
    return [
      e.sourceName,
      ...("path" in e.source ? [] : [marketplaceSourceText(e.source)]),
      ...(note !== null ? [note] : []),
      // the version is in the state or the action, unless it is incompatible or unnamed
      ...(!e.compatible || e.version === null ? [versionText(e)] : []),
      ...permissionMeta,
    ];
  };
  const importLabel = (e: MarketplaceEntry) => {
    if (e.contentChanged) {
      return t("importChanged", {
        version: e.version == null ? t("noVersion") : versionLabel(e.version),
      });
    }
    if (e.version === null) return t("import");
    return t("importVersion", { version: versionLabel(e.version) });
  };
  /** Deprecation includes the marketplace’s reason when provided. */
  const deprecatedLabel = (e: MarketplaceEntry) => {
    const version = e.version === null ? t("noVersion") : versionLabel(e.version);
    const reason = e.deprecated?.reason ?? null;
    return reason !== null
      ? t("deprecatedReason", { version, reason })
      : t("deprecated", { version });
  };
  /** The newest imported version of the plugin (undefined when none is imported). */
  const importedTop = (e: MarketplaceEntry) => e.adopted?.versions[0] ?? undefined;
  /**
   * Another version than the row's latest is imported, and not a newer one: the row offers an update to
   * the latest (an imported version that is not semver counts as older). Returns that version.
   */
  const updatable = (e: MarketplaceEntry) => {
    const top = importedTop(e);
    if (top === undefined || e.version === null || imported(e)) return undefined;
    if (!e.compatible || !e.importable || entryDeprecated(e)) return undefined;
    return (compareSemver(top, e.version) ?? -1) < 0 ? top : undefined;
  };
  const canImport = (e: MarketplaceEntry) =>
    e.importable && e.compatible && !entryDeprecated(e) && (!imported(e) || e.contentChanged);
  const viewHref = (itemId: string) => `/admin/plugins/${encodeURIComponent(itemId)}`;
  /**
   * The row imports the latest version (updating an older version or staging it again when the
   * content changed), or open the imported item.
   */
  const actionOf = (e: MarketplaceEntry) => {
    if (canImport(e) && (e.adopted === null || imported(e) || updatable(e) !== undefined)) {
      return {
        label:
          updatable(e) !== undefined && e.version !== null
            ? t("update", { version: versionLabel(e.version) })
            : importLabel(e),
        onSelect: () => {
          if (busy === undefined) void doImport(e);
        },
      };
    }
    if (e.adopted !== null) return { label: t("view"), href: viewHref(e.adopted.itemId) };
    return undefined;
  };
  /**
   * One entry in the Other versions menu: import it, or show why it is unavailable (deprecated, with the reason; imported,
   * incompatible, unimportable).
   */
  const otherItem = (o: MarketplaceEntry): MenuItem => {
    const v = o.version === null ? t("noVersion") : versionLabel(o.version);
    if (entryDeprecated(o))
      return { label: deprecatedLabel(o), disabled: true, onSelect: () => {} };
    if (canImport(o)) {
      return {
        label:
          o.adopted !== null && o.version !== null && !o.contentChanged
            ? t("update", { version: v })
            : importLabel(o),
        onSelect: () => {
          if (busy === undefined) void doImport(o);
        },
      };
    }
    let label: string;
    if (imported(o)) label = t("adopted", { version: v });
    else if (!o.compatible) label = t("incompatible", { version: v });
    else label = t("importVersion", { version: v });
    return { label, disabled: true, onSelect: () => {} };
  };
  /**
   * The other versions the menu offers: all of a plugin not installed yet; of an installed one
   * only those newer than its newest version (an older one is a rollback on its Versions tab).
   */
  const othersOf = (e: MarketplaceEntry, others: MarketplaceEntry[]) => {
    const top = importedTop(e);
    if (top === undefined) return others;
    return others.filter((o) => o.version !== null && (compareSemver(o.version, top) ?? -1) > 0);
  };
  const menuOf = ({ latest: e, others: all }: MarketplacePlugin): MenuItem[] => {
    const action = actionOf(e);
    const others = othersOf(e, all);
    const items: MenuItem[] = [];
    if (!e.importable) items.push({ label: reasonOf(e), disabled: true, onSelect: () => {} });
    else if (!e.compatible) {
      items.push({ label: t("noCompatible"), disabled: true, onSelect: () => {} });
    }
    if (e.adopted !== null && action?.label !== t("view")) {
      items.push({ label: t("view"), href: viewHref(e.adopted.itemId) });
    }
    if (others.length > 0) {
      items.push({ label: t("otherVersions"), submenu: others.map(otherItem) });
    }
    if (e.homepage !== null) items.push({ label: t("homepage"), href: e.homepage });
    return items;
  };
  const stateOf = (e: MarketplaceEntry) => {
    if (!e.importable) return { label: reasonOf(e), tone: "warn" as const };
    // every version is deprecated: the row's state says so
    if (entryDeprecated(e)) return { label: deprecatedLabel(e), tone: "warn" as const };
    const top = importedTop(e);
    if (e.adopted === null) return { label: t("notAdopted"), tone: "muted" as const };
    // An update's target is on the card's update button: the state names the installed version only
    const older = updatable(e);
    const installed = older !== undefined && e.version !== null ? older : top;
    return {
      label: t("adopted", { version: installed === undefined ? "" : versionLabel(installed) }),
      tone: "ok" as const,
    };
  };

  const filtering = sourceId !== "" || query !== "";
  let callout:
    | { tone: "fail"; children: ReactNode }
    | { tone: "warn"; children: string }
    | undefined;
  if (notice !== undefined) {
    callout = {
      tone: "fail",
      children: (
        <Stack gap={4}>
          <Text tone="fail">{notice.message}</Text>
          {notice.extra.map((m) => (
            <Text key={m} variant="small" tone="fail">
              {m}
            </Text>
          ))}
        </Stack>
      ),
    };
  } else if (truncated) {
    callout = { tone: "warn", children: t("truncated") };
  }
  let empty:
    | { text: string; action?: { label: string; variant: "default"; onSelect(): void } }
    | undefined;
  if (state.kind === "error") {
    empty = {
      text: t("loadFailed"),
      action: { label: t("retry"), variant: "default", onSelect: reload },
    };
  } else if (state.kind === "ready" && rows.length === 0) {
    empty = filtering
      ? {
          text: t("noResults"),
          action: {
            label: paging("clearFilters"),
            variant: "default",
            onSelect: () => {
              restoreFilterFocus(t("search"));
              const url = new URL(window.location.href);
              if (url.searchParams.has("sourceId") || url.searchParams.has("q")) {
                url.searchParams.delete("sourceId");
                url.searchParams.delete("q");
                replaceAddress(url.pathname + url.search + url.hash);
              }
              setSourceId("");
              setQ("");
              setQuery("");
            },
          },
        }
      : { text: t("empty") };
  }

  return (
    <ListPage
      header={{
        ...marketHead,
        path,
        search: { label: t("search"), value: q, onChange: setQ },
      }}
      variant="cards"
      listLabel={t("title")}
      loading={state.kind === "loading"}
      {...(callout ? { callout } : {})}
      {...(empty ? { empty } : {})}
      {...(sourceList.length > 1
        ? {
            scope: {
              label: ta("filters.source"),
              value: sourceId === "" ? "all" : sourceId,
              onChange: (id: string) => setSourceId(id === "all" ? "" : id),
              options: [
                { value: "all", label: ta("filters.allSources") },
                ...sourceList.map((s) => ({ value: s.id, label: s.name })),
              ],
            },
          }
        : {})}
    >
      {rows.map((plugin) => {
        const e = plugin.latest;
        const action = actionOf(e);
        const name = displayNameOf(e, locale);
        return (
          <ObjectCard
            key={plugin.key}
            // the imported plugin's icon, else the marketplace's (the kernel picks it)
            avatar={{ image: e.icon ?? null }}
            title={name}
            mono={e.displayName === null}
            chips={[
              // The newer version is on the card's update button; the changed content is said only here
              ...(e.contentChanged ? [{ label: td("contentChanged"), tone: "warn" as const }] : []),
            ]}
            description={summaryOf(e)}
            meta={metaOf(e)}
            state={stateOf(e)}
            {...(action ? { primary: action } : {})}
            menu={menuOf(plugin)}
          />
        );
      })}
    </ListPage>
  );
}
