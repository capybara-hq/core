"use client";

import {
  type DrawerRecent,
  type SidebarConversations,
  type SidebarFilter,
  type SidebarGroup,
  useSizeClass,
} from "@capybara-hq/design";
import { hashKey, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useRouter } from "../../i18n/navigation";
import { avatarValue } from "../../lib/agents";
import { targetAvatar } from "../../lib/conversation-targets";
import {
  archiveConversation,
  type ConversationGroup,
  type ConversationGroupsPage,
  type ConversationListRow,
  type ConversationSearch,
  deleteConversation,
} from "../../lib/conversations";
import { ObservationClock } from "../../lib/observation-clock";
import { invalidateLive, retryOnMountOf } from "../../lib/query/client";
import { renameWithRow } from "../../lib/query/conversation";
import { keys } from "../../lib/query/keys";
import { useAppMutation } from "../../lib/query/mutation";
import {
  conversationGroupsQuery,
  drawerRecentQuery,
  groupsViewKey,
  observeGroups,
} from "../../lib/query/shell";
import { useWarm } from "../../lib/query/warm";
import { HOME_PATH, locationConversationPath } from "../../lib/routes";
import { useMobileShell } from "../../lib/shell";
import { isVisibleReturn, onForeground } from "../../lib/sse";
import {
  activeIdFrom,
  displayActivity,
  useConversationRowActions,
  useConversationRows,
} from "../conversation-rows";
import { useDeviceName } from "../use-device-name";
import { useLocationPages } from "./location-pages";
import { useLocalActivity, useLocalStartReviews } from "./use-local-activity";

/** The conversation id of a `/chat/<id>` route. */
export { activeIdFrom };

/** The view the list shows: the live or the archived list, narrowed by the kernel's search. */
type View = {
  entry?: ConversationSearch["entry"];
  archived: boolean;
  q: string;
  state: SidebarFilter["state"];
};
const searchOf = (v: View): ConversationSearch => ({
  ...(v.entry && { entry: v.entry }),
  q: v.q,
  state: v.state,
  ...(v.archived ? { archived: true } : {}),
});
const viewKey = (v: View) => groupsViewKey(searchOf(v));

/** The sidebar's defaults: the view the `(app)` layout reads on the server. */
const DEFAULT_VIEW: { filter: SidebarFilter; archivedOpen: boolean; settledQ: string } = {
  filter: { q: "", state: "all" },
  archivedOpen: false,
  settledQ: "",
};

/** Typing in the filter asks the kernel once the input settles (the rows narrow at once). */
const QUERY_SETTLE_MS = 200;

/** Keep typed search text out of localStorage keys. */
function collapseScope(owner: string, v: View) {
  const prefix = `${owner}.${v.archived ? "archive" : "live"}.${v.state}`;
  const text = v.q.trim();
  if (!text) return prefix;
  let hash = 0;
  for (let i = 0; i < text.length; i++) hash = (Math.imul(hash, 31) + text.charCodeAt(i)) | 0;
  return `${prefix}.${hash}`;
}

function useLocationTitles(groups: ConversationGroup[]) {
  const t = useTranslations("chat");
  const nameOf = useDeviceName();
  const names = new Map<string, Set<string>>();
  const titles = new Map<string, number>();
  const labels = groups.map(({ location }) => {
    if (location.kind === "unbound") return { title: t("locationUnbound") };
    const device = location.deviceAvailable
      ? nameOf({ name: location.deviceName })
      : t("locationUnavailable");
    const folderLabel =
      location.kind === "project" ? { device, directory: location.project.name } : undefined;
    const label = folderLabel ? `${device} · ${folderLabel.directory}` : device;
    const ids = names.get(label) ?? new Set<string>();
    ids.add(location.deviceId);
    names.set(label, ids);
    titles.set(label, (titles.get(label) ?? 0) + 1);
    return { title: label, ...(folderLabel && { folderLabel }) };
  });
  return groups.map(({ location }, i) => {
    const entry = labels[i];
    if (!entry || location.kind === "unbound") return entry;
    const label = entry.title;
    if (titles.get(label) === 1) return entry;
    const devices = [...(names.get(label) ?? [])].sort();
    const suffix = devices.length > 1 ? ` (${devices.indexOf(location.deviceId) + 1})` : "";
    const path = location.kind === "project" ? ` · ${location.project.path}` : "";
    const qualifier = suffix + path;
    return {
      title: label + qualifier,
      ...(entry.folderLabel && { folderLabel: { ...entry.folderLabel, qualifier } }),
    };
  });
}

export type ConversationGroupsOptions = {
  filter?: SidebarFilter;
  entry?: ConversationSearch["entry"];
  /** The shared sidebar is on screen, including an open compact drawer. */
  visible?: boolean;
  /**
   * A failed action the viewer started (group ＋, More, More groups, rename, archive, delete):
   * AppFrame shows a toast.
   */
  onError?(e: unknown): void;
};

/** The periodic reload of the groups (state dots of background conversations). */
const GROUPS_POLL_MS = 30_000;

/** Only a page seen fresh in this uninterrupted view may retain stops as it ages
 * through a poll. Reopening a stale cached filter must wait for its own answer. */
function useObservedStops(version: string | undefined, stale: boolean) {
  const [observed, setObserved] = useState<string>();
  const current = stale && observed !== version ? undefined : version;
  if (current !== observed) setObserved(current);
  return current !== undefined;
}

function localAt(row: ConversationListRow, location: ConversationGroup["location"]) {
  return (
    row.kind === "external" &&
    row.external?.extension === "local-agents" &&
    location.kind !== "unbound" &&
    location.deviceAvailable &&
    row.deviceId === location.deviceId
  );
}

function pendingActions(actions: ConversationListRow["pendingActions"], review: boolean) {
  if (!review) return actions;
  return ["approval" as const, ...(actions ?? []).filter((action) => action !== "approval")];
}

function observableRows(groups: ConversationGroup[]) {
  return groups.flatMap(({ conversations, location }) =>
    conversations.filter(
      (row) =>
        localAt(row, location) &&
        !row.pendingActions?.length &&
        row.activity !== "waiting" &&
        row.localProcess &&
        row.localProcess.state !== "stopped",
    ),
  );
}

/** The archived flag of a view key (`groupsViewKey`). */
const archivedOfKey = (k: unknown): boolean =>
  typeof k === "string" && k !== "default" && (JSON.parse(k) as [boolean])[0] === true;

/** The sidebar of an account without a current org: an empty list, nothing to read. */
export function noOrgConversations(pathname: string): SidebarConversations {
  const activeId = activeIdFrom(pathname);
  const noop = () => {};
  return {
    state: "ready",
    groups: [],
    moreGroups: false,
    onMoreGroups: noop,
    onRetry: noop,
    filter: { q: "", state: "all", onChange: noop },
    archived: { count: 0, open: false, onOpenChange: noop },
    onRename: async () => {},
    onArchive: async () => {},
    onDelete: async () => {},
    ...(activeId ? { activeId } : {}),
  };
}

/**
 * The sidebar's conversation section for the current user (web order §2.1): my conversations
 * grouped by location, read through the query cache (web query cache spec §6). The first page of each
 * view is a query (`conversationGroupsQuery`, the layout prefetches the default one); it is read
 * again every 30 s, on a path change while stale (AppFrame) and when a write invalidates it. State
 * lives in this browser only.
 *
 * What the viewer opened with More / More groups past the first page is rechecked
 * on each fresh first page; an org or view change starts over.
 *
 * The filter (`q`, `state`) is sent to the kernel; the archived list loads `…/groups?archived=1`
 * and swaps the list in place. The archived count is the `archivedCount` of the shown answer (the
 * kernel counts it whatever the view). Rename, archive and delete call the kernel and invalidate
 * every view; deleting the open conversation goes to the new conversation (`/`).
 *
 * Paging is by cursor (`next` → `after`): a group that gets new activity between two pages can
 * come back on a later page, so pages are merged by location and row id.
 */
export function useConversationGroups(
  orgId: string,
  pathname: string,
  accountId: string,
  options: ConversationGroupsOptions = {},
): SidebarConversations {
  const router = useRouter();
  const owner = `${orgId}.${accountId}`;
  const t = useTranslations("chat");
  const qc = useQueryClient();
  const warm = useWarm(router);
  const warmOnTouch = (href: string) => {
    if (window.matchMedia("(pointer: coarse)").matches) warm(href);
  };
  const [viewState, setViewState] = useState(DEFAULT_VIEW);
  const [scope, setScope] = useState(owner);
  if (scope !== owner) {
    setScope(owner);
    setViewState(DEFAULT_VIEW);
  }
  const { archivedOpen, settledQ } = viewState;
  const filter = options.filter ?? viewState.filter;
  const setView = (patch: Partial<typeof DEFAULT_VIEW>) =>
    setViewState((v) => ({ ...v, ...patch }));
  const setFilter = (f: SidebarFilter) => setView({ filter: f });
  const setArchivedOpen = (open: boolean) => setView({ archivedOpen: open });
  // The q sent to the kernel: the filter's once typing settles.
  useEffect(() => {
    if (filter.q === settledQ) return;
    const timer = setTimeout(
      () => setViewState((v) => ({ ...v, settledQ: filter.q })),
      QUERY_SETTLE_MS,
    );
    return () => clearTimeout(timer);
  }, [filter.q, settledQ]);
  const view = useMemo<View>(
    () => ({ entry: options.entry, archived: archivedOpen, q: settledQ, state: filter.state }),
    [options.entry, archivedOpen, settledQ, filter.state],
  );
  const key = viewKey(view);
  const search = useMemo(() => searchOf(view), [view]);
  const query = conversationGroupsQuery(orgId, search);
  const hash = hashKey(query.queryKey);
  const { clock, viewId } = useMemo(
    () => ({ clock: new ObservationClock(), viewId: `${owner}.${key}` }),
    [owner, key],
  );
  useLayoutEffect(() => observeGroups(qc, hash, clock), [qc, hash, clock]);
  const q = useQuery({
    ...query,
    retryOnMount: retryOnMountOf(query.queryKey),
    refetchInterval: GROUPS_POLL_MS,
    // While a new filter of the same list loads, the previous filter's rows stay shown (the
    // design narrows them locally); the live and the archived list never stand in for each other.
    placeholderData: (prev, prevQuery) =>
      prevQuery !== undefined &&
      prevQuery.queryKey[1] === orgId &&
      archivedOfKey(prevQuery.queryKey.at(-1)) === view.archived
        ? prev
        : undefined,
  });
  // A suspended tab can miss a hint even if the account stream stays open.
  useEffect(() => {
    const recheck = (event: Event) => {
      if (event.type === "online" || event.type === "resume") {
        if (document.visibilityState === "visible")
          invalidateLive(qc, keys.org(orgId).conversationGroups(key));
        return;
      }
      if (
        !isVisibleReturn(event) ||
        (event.type === "pageshow" && !(event as PageTransitionEvent).persisted)
      )
        return;
      invalidateLive(qc, keys.org(orgId).conversationGroupsAll());
    };
    const disconnect = onForeground(recheck);
    document.addEventListener("resume", recheck);
    return () => {
      disconnect();
      document.removeEventListener("resume", recheck);
    };
  }, [qc, orgId, key]);
  // A routine poll leaves confirmed stops intact. Invalidation can arrive mid-poll,
  // when neither isStale nor isFetching changes, so observe that flag directly.
  const subscribe = useCallback((notify: () => void) => qc.getQueryCache().subscribe(notify), [qc]);
  const invalidated = useSyncExternalStore(
    subscribe,
    () => qc.getQueryState(query.queryKey)?.isInvalidated ?? false,
    () => false,
  );
  const first = q.isError ? undefined : q.data;
  const { page, more, rechecking } = useLocationPages(
    clock,
    orgId,
    viewId,
    search,
    first,
    `${q.dataUpdatedAt}.${qc.getQueryState(query.queryKey)?.dataUpdateCount}`,
    !q.isPlaceholderData && filter.q === settledQ,
    options.visible !== false && !invalidated && !q.isPaused && !q.failureCount,
    () => void q.refetch(),
    options.onError,
  );
  const pathnameRef = useRef(pathname);
  pathnameRef.current = pathname;
  const onError = useRef(options.onError);
  onError.current = options.onError;

  // Remove the row immediately. The next read supplies a fresh representative and cursor.
  const dropRow = (id: string) => {
    qc.setQueryData<ConversationGroupsPage>(query.queryKey, (first) => {
      if (!first) return first;
      const groups = first.groups.flatMap((g) => {
        const conversations = g.conversations.filter((c) => c.id !== id);
        if (!conversations.length) return [];
        if (conversations.length === g.conversations.length) return [g];
        return [
          {
            ...g,
            conversations,
            total: g.total - 1,
            // A removed row may have been the only one waiting for the viewer.
            pendingActions: [],
            canNew: g.canNew && g.conversations[0]?.id !== id,
          },
        ];
      });
      return { ...first, groups };
    });
  };
  const invalidates = () => [keys.org(orgId).conversationGroupsAll()];
  // An open conversation's row takes the title first: its stream's `changed: title` for this
  // rename then finds it unchanged and reads the groups no second time.
  const rename = useAppMutation({
    fn: (v: { id: string; title: string }) => renameWithRow(qc, orgId, v.id, v.title),
    invalidates,
  });
  // The row goes as soon as the kernel answers, before the views are read again.
  const archive = useAppMutation({
    fn: async (v: { id: string; archived: boolean }) => {
      await archiveConversation(orgId, v.id, v.archived);
      dropRow(v.id);
    },
    invalidates: ({ id }) => [...invalidates(), keys.org(orgId).conversation(id).row()],
  });
  const remove = useAppMutation({
    fn: async (id: string) => {
      await deleteConversation(orgId, id);
      dropRow(id);
      // The open conversation is gone: back to a new one.
      if (activeIdFrom(pathnameRef.current) === id) router.push(HOME_PATH);
    },
    invalidates,
  });
  // A failure is reported; rename and delete reject so the row stays as it was.
  const report = async (p: Promise<unknown>, rethrow: boolean) => {
    try {
      await p;
    } catch (e) {
      onError.current?.(e);
      if (rethrow) throw e;
    }
  };

  const activeId = activeIdFrom(pathname);
  // Loading shows the skeleton: the first answer of this list (live or archived) is on its way.
  const pending = q.error !== null ? ("error" as const) : ("loading" as const);
  const state = first ? "ready" : pending;
  // A previous filter can supply placeholder titles, never current actions or process state.
  const currentView = !q.isPlaceholderData && filter.q === settledQ && !view.archived;
  const confirmed = currentView && first && !invalidated && !q.isPaused;
  const showStops = useObservedStops(
    confirmed ? `${viewId}.${q.dataUpdatedAt}` : undefined,
    q.isStale,
  );
  const activity = useLocalActivity(
    clock,
    confirmed ? observableRows(page.groups) : [],
    () => q.refetch({ cancelRefetch: false }),
    options.visible,
  );
  const reviewing = useLocalStartReviews(
    clock,
    confirmed && !q.failureCount ? page.groups : [],
    q.refetch,
    options.visible,
    pathname,
  );
  const toRow = (c: ConversationListRow, location: ConversationGroup["location"]) => {
    const actions = pendingActions(c.pendingActions, localAt(c, location) && reviewing(c));
    const stop = showStops && c.localProcess?.state === "stopped";
    const process = stop ? c.localProcess : activity(c);
    return {
      ...(confirmed && process && localAt(c, location) && { localProcess: process }),
      ...(!q.isPlaceholderData && filter.q === settledQ && c.unread && { unread: true }),
      ...(currentView && actions && { pendingActions: actions }),
      agentName:
        c.entry === "direct" ? t("directChat") : (c.agent?.name ?? c.external?.label ?? ""),
      agentAvatar: c.agent ? avatarValue(c.agent, orgId) : targetAvatar(c.external?.icon ?? null),
      updatedAt: new Date(c.updatedAt),
      id: c.id,
      title: c.title,
      startedAt: new Date(c.createdAt),
      href: `/chat/${encodeURIComponent(c.id)}`,
      activity: displayActivity(c),
      ...(c.external?.extension === "local-agents" && { localTarget: c.external.targetKey }),
      suppressRunning: c.kind === "external" && c.external?.extension === "local-agents",
      // a touch device's row warms its conversation when it first scrolls into view (mobile spec
      // §7.3); a pointer device warms on hover and press only, so a desktop reload reads nothing
      onVisible: warmOnTouch,
    };
  };
  const titles = useLocationTitles(page.groups);
  const folders = new Map<string, number>();
  for (const { location } of page.groups) {
    if (location.kind === "project")
      folders.set(location.project.name, (folders.get(location.project.name) ?? 0) + 1);
  }
  const groups: SidebarGroup[] = page.groups.map((g, i) => {
    const actions = pendingActions(
      g.pendingActions,
      g.location.kind !== "unbound" && g.location.deviceAvailable && reviewing(g),
    );
    const representative = g.conversations[0]?.id;
    const canNew =
      g.canNew && g.location.kind !== "unbound" && g.location.deviceAvailable && !view.archived;
    return {
      key: g.key,
      ...(options.entry === "bot" && { botId: g.conversations[0]?.agentId ?? undefined }),
      ...(titles[i] ?? { title: "" }),
      ...(g.location.kind === "project" &&
        g.location.deviceAvailable &&
        folders.get(g.location.project.name) === 1 && { shortTitle: g.location.project.name }),
      kind: g.location.kind === "project" ? "folder" : g.location.kind,
      count: g.total,
      ...(currentView && actions && { pendingActions: actions }),
      conversations: g.conversations.map((c) => toRow(c, g.location)),
      more: g.next !== null,
      moreCount: Math.max(0, g.total - g.conversations.length),
      onMore: () => more(g.key),
      ...(canNew && representative
        ? { onNew: () => router.push(locationConversationPath(g.key, representative)) }
        : {}),
    };
  });
  return {
    state,
    groups,
    scope: collapseScope(owner, view),
    rechecking,
    moreGroups: page.next !== null,
    onMoreGroups: () => more(),
    allHref: "/conversations",
    onRefresh: () => q.refetch({ cancelRefetch: false }),
    refreshing: q.isFetching || rechecking || filter.q !== settledQ,
    onRetry: () => void q.refetch(),
    filter: { ...filter, onChange: setFilter },
    archived: {
      count: first?.archivedCount ?? 0,
      open: archivedOpen,
      onOpenChange: setArchivedOpen,
    },
    onRename: (id: string, title: string) => report(rename.mutateAsync({ id, title }), true),
    onArchive: (id: string, archived: boolean) =>
      report(archive.mutateAsync({ id, archived }), false),
    onDelete: (id: string) => report(remove.mutateAsync(id), true),
    ...(activeId ? { activeId } : {}),
  };
}

/**
 * The compact drawer's recent conversations (design spec §6.54, maintainer decision 2026-11-22):
 * my newest conversations by time (`GET …/conversations`, without the count the conversations
 * page asks for), each row carrying its agent. Read only on a compact
 * window, where the drawer exists, and then again every 30 s for the state dots; a row's actions
 * invalidate every view of my conversations.
 */
export function useDrawerRecent(
  orgId: string,
  pathname: string,
  options: ConversationGroupsOptions = {},
): DrawerRecent {
  const mobile = useMobileShell();
  const compact = useSizeClass() === "compact" && mobile;
  const query = drawerRecentQuery(orgId);
  const q = useQuery({
    ...query,
    enabled: compact,
    retryOnMount: retryOnMountOf(query.queryKey),
    refetchInterval: compact ? GROUPS_POLL_MS : false,
  });
  const pending = q.error !== null ? ("error" as const) : ("loading" as const);
  const rows = q.data?.conversations ?? [];
  const groupsQ = conversationGroupsQuery(orgId);
  const groups = useQuery({ ...groupsQ, enabled: false }).data;
  const items = useConversationRows(compact ? rows : [], orgId, groups?.groups);
  const actions = useConversationRowActions(orgId, pathname, options.onError);
  const activeId = activeIdFrom(pathname);
  return {
    state: q.data !== undefined ? "ready" : pending,
    items,
    onRetry: () => void q.refetch(),
    onRefresh: () => q.refetch(),
    actions,
    ...(activeId ? { activeId } : {}),
  };
}
