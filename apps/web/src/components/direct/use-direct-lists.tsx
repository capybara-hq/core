"use client";

import {
  ConversationsFilterBar,
  type SidebarConversation,
  type SidebarConversations,
  SidebarDeleteConfirm,
  type SidebarGroup,
  untitledLabel,
  useDesignLocale,
  useDesignT,
  useNow,
  useTimeZone,
  useToast,
  type WorkspaceBotItem,
  type WorkspaceConversationGroup,
  type WorkspaceConversationItem,
  WorkspaceListControl,
  type WorkspaceMenuEntry,
  WorkspaceRenameDialog,
  workspaceTimeFormatter,
} from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useLayoutEffect, useState } from "react";
import { usePathname } from "../../i18n/navigation";
import { avatarValue } from "../../lib/agents";
import { canEditAgent } from "../../lib/org-settings";
import { agentsQuery } from "../../lib/query/agents";
import { entryTotalQuery } from "../../lib/query/shell";
import { newConversationPath } from "../../lib/routes";
import { useErrorMessage } from "../../lib/use-error-message";
import { useConversationGroups } from "../shell/conversations";
import { useSession } from "../shell/session";

export type ListActions = {
  visit(path: string): void;
  newChat(): void;
  leave(action: () => void): void;
};
type Translate = ReturnType<typeof useDesignT>;

export function localTool(key?: string) {
  if (key === "codex") return "codex" as const;
  if (key === "claude-code") return "cc" as const;
  return undefined;
}

function status(row: SidebarConversation) {
  if (row.pendingActions?.length || row.activity === "waiting") return "wait";
  if (row.localProcess?.state === "running" || (!row.suppressRunning && row.activity === "running"))
    return "run";
  return undefined;
}

function More({ list, t }: { list: SidebarConversations; t: Translate }) {
  const c = useTranslations("common");
  if (list.state === "loading" || list.rechecking)
    return <WorkspaceListControl label={c("loading")} />;
  if (list.state === "error")
    return <WorkspaceListControl label={c("retry")} onClick={list.onRetry} />;
  if (list.moreGroups)
    return <WorkspaceListControl label={t("sidebar.moreGroups")} onClick={list.onMoreGroups} />;
  return null;
}

function moreRows(group: SidebarGroup, t: Translate) {
  return group.more && <WorkspaceListControl label={t("sidebar.more")} onClick={group.onMore} />;
}

export function useRows(all: SidebarConversations, actions: ListActions) {
  const [deleting, setDeleting] = useState<{ id: string; title: string } | null>(null);
  const [rename, setRename] = useState<{ id: string; title: string }>();
  const t = useDesignT();
  const locale = useDesignLocale();
  const zone = useTimeZone();
  const formatTime = workspaceTimeFormatter(locale, useNow(), zone);
  const archived = all.archived.open;
  function menu(id: string, title: string, inArchive: boolean): WorkspaceMenuEntry[] {
    const archive = {
      kind: "item" as const,
      id: "archive",
      label: inArchive ? t("sidebar.unarchive") : t("ws.row.archive"),
      onSelect: () => void all.onArchive(id, !inArchive),
    };
    const remove: WorkspaceMenuEntry = {
      kind: "item",
      id: "delete",
      label: t("sidebar.delete"),
      danger: true,
      onSelect: () => actions.leave(() => setDeleting({ id, title })),
    };
    if (inArchive) return [archive, remove];
    return [
      {
        kind: "item",
        id: "rename",
        label: t("ws.row.rename"),
        onSelect: () => {
          actions.leave(() => setRename({ id, title }));
        },
      },
      archive,
      remove,
    ];
  }
  function row(item: SidebarConversation, inArchive = false): WorkspaceConversationItem {
    const title = item.title || untitledLabel(item.startedAt, locale, zone);
    return {
      id: item.id,
      title,
      tool: localTool(item.localTarget),
      active: item.id === all.activeId,
      unread: item.unread,
      status: status(item),
      time: formatTime(item.updatedAt),
      onSelect: () => actions.visit(item.href),
      menuItems: menu(item.id, title, inArchive),
      onArchive: inArchive ? undefined : () => void all.onArchive(item.id, true),
    };
  }
  function group(
    g: SidebarGroup,
    entry: "target" | "direct" | "archived",
    list: SidebarConversations,
  ): WorkspaceConversationGroup {
    const direct = entry === "direct";
    const launch = g.onNew;
    const onNewSession = launch
      ? () => {
          actions.leave(launch);
        }
      : undefined;
    return {
      id: entry + g.key,
      label: direct ? t("ws.directChat") : (g.shortTitle ?? g.title),
      icon: g.kind === "folder" ? "folder-git-2" : "folder-dashed",
      onNewSession: direct ? actions.newChat : onNewSession,
      menuItems: list.onRefresh
        ? [
            {
              kind: "item",
              id: "refresh",
              label: t("sidebar.refresh"),
              onSelect: () => void list.onRefresh?.(),
            },
          ]
        : undefined,
      items: g.conversations.map((i) => row(i, entry === "archived")),
      afterItems: moreRows(g, t),
    };
  }
  return {
    menu,
    row,
    group,
    archived,
    dialog: (
      <>
        {deleting && (
          <SidebarDeleteConfirm
            target={deleting}
            text={deleting.title}
            onClose={() => setDeleting(null)}
            onDelete={all.onDelete}
          />
        )}
        {rename && (
          <WorkspaceRenameDialog
            key={rename.id}
            open
            initialTitle={rename.title}
            onOpenChange={(open) => {
              if (!open) setRename(undefined);
            }}
            onSave={(title) => void all.onRename(rename.id, title).catch(() => setRename(rename))}
          />
        )}
      </>
    ),
  };
}

function useBots(
  orgId: string,
  list: SidebarConversations,
  row: ReturnType<typeof useRows>["row"],
  actions: ListActions,
) {
  const { me } = useSession();
  const t = useDesignT();
  const labels = useTranslations();
  const [expanded, setExpanded] = useState<string[]>([]);
  const query = useQuery(agentsQuery(orgId));
  const agents = query.data?.agents;
  const byId = new Map(list.groups.map((g) => [g.botId, g]));
  const active = list.groups.find((g) =>
    g.conversations.some((c) => c.id === list.activeId),
  )?.botId;
  useLayoutEffect(() => {
    if (active) setExpanded((prev) => (prev.includes(active) ? prev : [...prev, active]));
  }, [active]);
  const bots: WorkspaceBotItem[] = (agents ?? []).map((a) => {
    const g = byId.get(a.id);
    const start = () => actions.visit(newConversationPath(a.id));
    const sessions = g?.conversations.map((i) => row(i));
    return {
      id: a.id,
      name: a.definition.name,
      avatar: avatarValue(a, orgId),
      summary: a.profile.description,
      sessions,
      sessionTotal: g?.count,
      time: sessions?.[0]?.time,
      afterSessions: g && moreRows(g, t),
      expanded: expanded.includes(a.id),
      onSelect: start,
      onNewChat: start,
      onToggleExpand: () =>
        setExpanded((prev) =>
          prev.includes(a.id) ? prev.filter((id) => id !== a.id) : [...prev, a.id],
        ),
      menuItems: canEditAgent(me, a)
        ? [
            {
              kind: "item",
              id: "edit",
              label: t("ws.row.edit"),
              onSelect: () => actions.visit(`/agents/${encodeURIComponent(a.id)}`),
            },
          ]
        : undefined,
    };
  });
  const canCreate = me.memberships.some((m) => m.orgId === orgId && m.role !== "guest");
  return {
    bots,
    botTotal: agents?.length ?? null,
    botsEmpty: agents?.length === 0,
    onCreateBot: canCreate ? () => actions.visit("/agents/new") : undefined,
    afterBots: (
      <>
        {query.isPending && <WorkspaceListControl label={labels("common.loading")} />}
        {query.isError && (
          <WorkspaceListControl
            label={labels("common.retry")}
            onClick={() => void query.refetch()}
          />
        )}
        {!canCreate && agents?.length === 0 && (
          <WorkspaceListControl label={labels("direct.noBots")} />
        )}
        <More list={list} t={t} />
      </>
    ),
  };
}

function useTotal(orgId: string) {
  const direct = useQuery({ ...entryTotalQuery(orgId, "direct"), refetchInterval: 30000 });
  const target = useQuery({ ...entryTotalQuery(orgId, "target"), refetchInterval: 30000 });
  const a = direct.data?.total,
    b = target.data?.total;
  const failed = direct.isError || target.isError;
  const total = !failed && a !== undefined && b !== undefined ? a + b : undefined;
  return {
    total,
    failed,
    retry: () => {
      void direct.refetch();
      void target.refetch();
    },
  };
}

export function useDirectLists(
  orgId: string,
  all: SidebarConversations,
  actions: ListActions,
  rows: ReturnType<typeof useRows>,
) {
  const { me } = useSession();
  const path = usePathname();
  const toast = useToast();
  const message = useErrorMessage();
  const [showFilter, setShowFilter] = useState(false);
  const register = all.onListMount;
  useLayoutEffect(() => register?.(), [register]);
  const options = {
    filter: all.filter,
    onError: (e: unknown) => toast.error(message(e)),
  };
  const t = useDesignT();
  const labels = useTranslations();
  const direct = useConversationGroups(orgId, path, me.account.id, { ...options, entry: "direct" });
  const targets = useConversationGroups(orgId, path, me.account.id, {
    ...options,
    entry: "target",
  });
  const botList = useConversationGroups(orgId, path, me.account.id, { ...options, entry: "bot" });
  const { total, failed, retry } = useTotal(orgId);
  const { group, row, archived } = rows;
  const bots = useBots(orgId, botList, row, actions);
  const groups = archived
    ? all.groups.map((g) => group(g, "archived", all))
    : [
        ...direct.groups.map((g) => group(g, "direct", direct)),
        ...targets.groups.map((g) => group(g, "target", targets)),
      ];
  const ready = direct.state === "ready" && targets.state === "ready" && all.state === "ready";
  const afterGroups = archived ? (
    <>
      <More list={all} t={t} />
      <WorkspaceListControl
        label={labels("direct.back")}
        onClick={() => all.archived.onOpenChange(false)}
      />
    </>
  ) : (
    <>
      <More list={direct} t={t} />
      <More list={targets} t={t} />
      {all.state === "error" && <More list={all} t={t} />}
      {failed && <WorkspaceListControl label={labels("common.retry")} onClick={retry} />}
    </>
  );
  const count = archived ? all.archived.count : total;
  const filtering = !!all.filter.q || all.filter.state !== "all";
  const clear = () => {
    setShowFilter(false);
    all.filter.onChange({ q: "", state: "all" });
  };
  const controls: WorkspaceMenuEntry[] = [
    {
      kind: "item",
      id: "filter",
      label: t(showFilter || filtering ? "sidebar.clearFilter" : "sidebar.filter"),
      onSelect: showFilter || filtering ? clear : () => setShowFilter(true),
    },
    {
      kind: "item",
      id: "refresh",
      label: t("sidebar.refresh"),
      onSelect: () => {
        for (const list of [direct, targets, botList, all]) void list.onRefresh?.();
        retry();
      },
    },
  ];
  return {
    controls,
    sidebar: {
      scope: all.scope,
      beforeBots: (showFilter || filtering) && (
        <ConversationsFilterBar filter={all.filter} onClose={clear} />
      ),
      ...bots,
      groups,
      afterGroups,
      sessionCount: filtering ? undefined : count,
      sessionsEmpty: !archived && ready && total === 0 && all.archived.count === 0,
      archivedCount: !archived && all.state === "ready" ? all.archived.count : undefined,
      onOpenArchived: () => all.archived.onOpenChange(true),
      onNewSession: actions.newChat,
    },
  };
}
