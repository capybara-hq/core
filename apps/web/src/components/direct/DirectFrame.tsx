"use client";

import {
  AppShell,
  type AppShellProps,
  formatWorkspaceCopy,
  type MenuItem,
  OnboardingChecklistSheet,
  popOverlaysThen,
  type SidebarConversations,
  useDesignT,
  useManagementHandoff,
  type WorkspaceMenuEntry,
  type WorkspaceNavItem,
} from "@capybara-hq/design";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { createContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "../../i18n/navigation";
import type { Conversation } from "../../lib/conversations";
import { deviceName } from "../../lib/devices";
import { invalidateLive } from "../../lib/query/client";
import { conversationQuery } from "../../lib/query/conversation";
import { devicesQuery } from "../../lib/query/devices";
import { keys } from "../../lib/query/keys";
import type { Membership } from "../../lib/session";
import { newClientMessageId } from "../conversation/ComposerBar";
import { activeIdFrom } from "../shell/conversations";
import { under } from "../shell/frame-state";

import { useSession } from "../shell/session";
import { type ListActions, useDirectLists, useRows } from "./use-direct-lists";

export const RunningContext = createContext<ReadonlySet<string>>(new Set());
export const DirectContext = createContext<string | null>(null);
type Props = {
  org: Membership;
  lists: SidebarConversations;
  orgMenu: MenuItem[];
  shell: AppShellProps;
  enabled: boolean;
};

export function item(
  id: string,
  label: string,
  onSelect: () => void,
  checked?: boolean,
): WorkspaceMenuEntry {
  return { kind: "item", id, label, onSelect, ...(checked !== undefined && { checked }) };
}
function convert(
  entries: MenuItem[],
  visit: (url: string) => void,
  prefix = "",
): WorkspaceMenuEntry[] {
  return entries.flatMap((entry, index): WorkspaceMenuEntry[] => {
    const id = prefix + index;
    if (entry === "separator") return [{ kind: "separator", id }];
    if (entry.disabled) return [];
    if (entry.submenu)
      return [
        { kind: "heading", id, label: entry.label },
        ...convert(entry.submenu, visit, `${id}-`),
      ];
    const href = entry.href;
    return [
      item(id, entry.label, href ? () => visit(href) : () => entry.onSelect?.(), entry.checked),
    ];
  });
}

function useComputerMenu(orgId: string, visit: (url: string) => void) {
  const q = useQuery(devicesQuery(orgId));
  const labels = useTranslations();
  const t = useDesignT();
  const devices = q.data?.items.filter((d) => d.ownerKind === "personal" && d.dialIn) ?? [];
  const items: WorkspaceMenuEntry[] = devices.map((d) => {
    const key = d.online ? "ws.computer.online" : "ws.computer.offline";
    const label = formatWorkspaceCopy(t(key), { name: deviceName(d, labels("devices.personal")) });
    return item(d.id, label, () => visit(`/devices/${encodeURIComponent(d.id)}`));
  });
  if (q.isError) items.push(item("retry", labels("common.retry"), () => void q.refetch()));
  else if (!devices.length)
    items.push({
      kind: "heading",
      id: "empty",
      label: q.isPending ? labels("common.loading") : labels("direct.noComputers"),
    });
  items.push(item("connect", t("ws.onboarding.computerTitle"), () => visit("/devices")));
  return items;
}

function useMenus(
  { org, shell, orgMenu }: Props,
  visit: (url: string) => void,
  newChat: () => void,
  path: string,
) {
  const t = useDesignT();
  const labels = useTranslations();
  const handoff = useManagementHandoff();
  const { theme, account, context, activeNav } = shell.sidebar;
  const accountMenu = convert(account.menu, visit);
  if (account.footnote)
    accountMenu.push({ kind: "heading", id: "version", label: account.footnote });
  const work = context.kind === "work" ? context : undefined;
  if (theme) {
    const light = theme.value === "dark";
    accountMenu.unshift(
      item("scheme", light ? t("ws.theme.toLight") : t("ws.theme.toDark"), () =>
        theme.onChange(light ? "light" : "dark"),
      ),
    );
  }
  // buildShellMenus ends a current org's switcher with its leave action.
  const organizations = convert(
    orgMenu.slice(0, -1).filter((entry) => entry !== "separator"),
    visit,
  );
  const leave = convert(orgMenu.slice(-1), visit, "leave");
  const management: WorkspaceMenuEntry[] = [];
  const navItems: WorkspaceNavItem[] = [
    {
      id: "new",
      icon: "square-pen",
      label: t("ws.nav.new"),
      active: activeNav === "new",
      onSelect: newChat,
    },
    {
      id: "inbox",
      icon: "inbox",
      label: t("ws.nav.inbox"),
      active: activeNav === "inbox",
      badge: work?.inbox?.count ?? 0,
      countMore: work?.inbox?.countMore,
      onSelect: () => visit("/inbox"),
    },
  ];
  if (org.role !== "guest") {
    if (!handoff)
      management.push(item("members", t("ws.org.members"), () => visit("/settings/members")));
    navItems.push(
      {
        id: "auto",
        active: activeNav === "automations",
        icon: "clock-3",
        label: t("ws.nav.automations"),
        onSelect: () => visit("/automations"),
      },
      {
        id: "plugins",
        active: under(path, "/plugins") || under(path, "/p"),
        icon: "blocks",
        label: t("ws.nav.plugins"),
        onSelect: () => visit("/plugins"),
      },
    );
  }
  const places: WorkspaceMenuEntry[] = [
    item("all", labels("direct.all"), () => visit("/conversations")),
  ];
  if (work) {
    const destinations = [
      ...work.primary.filter((n) => n.id !== "automations"),
      ...work.more,
      ...(work.primaryExtensions ?? []),
      ...(work.moreExtensions ?? []),
    ];
    for (const n of destinations) {
      if (n.desktopOnly && handoff) continue;
      places.push({
        kind: "item",
        id: n.id,
        label: n.label,
        onSelect: () => visit(n.href),
        compact: n.compact,
      });
    }
    if (!handoff && work.org?.settingsHref)
      management.push(
        item("settings", labels("nav.settings"), () => visit("/settings/organization")),
      );
    const admin = work.adminHref;
    if (admin && !handoff) management.push(item("admin", labels("nav.admin"), () => visit(admin)));
  }
  return {
    organizations,
    places,
    management,
    leave,
    accountMenu,
    navItems,
    computerMenu: useComputerMenu(org.orgId, visit),
    onOpenSettings: () =>
      visit(org.role === "guest" || handoff ? "/account/profile" : "/settings/appearance"),
  };
}

type RenderSidebar = Parameters<NonNullable<AppShellProps["workspace"]>["sidebar"]>[0];

function DirectSidebar({
  props,
  actions,
  rows,
  render,
  onRunning,
  onChecklist,
}: {
  props: Props;
  actions: ListActions;
  rows: ReturnType<typeof useRows>;
  render: RenderSidebar;
  onRunning(key: string): void;
  onChecklist(): void;
}) {
  const { org, lists, shell } = props;
  const sidebar = useDirectLists(org.orgId, lists, actions, rows);
  // Groups include fresh callbacks on each render. Key the context only by
  // membership, independently of sidebar ordering and other row changes.
  const runningKey = JSON.stringify(
    sidebar.groups
      .flatMap((group) =>
        group.items.filter((item) => item.status === "run").map((item) => item.id),
      )
      .sort(),
  );
  useLayoutEffect(() => onRunning(runningKey), [onRunning, runningKey]);
  const { organizations, places, management, leave, ...menus } = useMenus(
    props,
    actions.visit,
    actions.newChat,
    shell.pathname ?? "/",
  );
  const data = shell.onboardingChecklist;
  const checklist = data
    ? [item("onboarding", `${data.title} ${data.progress}`, () => actions.leave(onChecklist))]
    : [];
  const organizationMenu: WorkspaceMenuEntry[] = [];
  for (const group of [organizations, places, management, checklist, leave]) {
    if (!group.length) continue;
    if (organizationMenu.length)
      organizationMenu.push({ kind: "separator", id: `sep-${organizationMenu.length}` });
    organizationMenu.push(...group);
  }
  return render({
    ...sidebar,
    ...menus,
    organizationMenu,
    memberName: shell.sidebar.account.name,
    organizationName: org.name,
  });
}

function DirectFrame(props: Props & { row?: Conversation | undefined; draft: string | null }) {
  const { lists, row, shell, draft, enabled } = props;
  const t = useDesignT();
  const router = useRouter();
  const [drawer, setDrawer] = useState(false);
  const [checklist, setChecklist] = useState(false);
  const close = () => setDrawer(false);
  const leave = (action: () => void) => {
    close();
    if (!drawer || !popOverlaysThen(action)) action();
  };
  const visit = (href: string) => leave(() => router.push(href));
  const newChat = () => visit(`/?new=${newClientMessageId()}`);
  const actions = { visit, newChat, leave };
  const rows = useRows(lists, actions);
  const [runningKey, setRunningKey] = useState("[]");
  const running = useMemo(() => new Set<string>(JSON.parse(runningKey)), [runningKey]);
  const data = shell.onboardingChecklist;
  const labels = useTranslations();
  const title = row?.title || t("ws.directChat");
  return (
    <DirectContext.Provider value={draft}>
      <AppShell
        {...shell}
        workspace={
          enabled
            ? {
                direct: draft !== null,
                drawerOpen: drawer,
                onDrawerOpenChange: setDrawer,
                titleBar: row
                  ? {
                      title,
                      menuItems: [
                        item("details", labels("direct.details"), () =>
                          visit(`/chat/${encodeURIComponent(row.id)}?classic=1`),
                        ),
                        ...rows.menu(row.id, title, !!row.archivedAt),
                      ],
                    }
                  : undefined,
                sidebar: (render) => (
                  <DirectSidebar
                    props={props}
                    render={render}
                    rows={rows}
                    actions={actions}
                    onRunning={setRunningKey}
                    onChecklist={() => {
                      data?.onOpen?.();
                      setChecklist(true);
                    }}
                  />
                ),
              }
            : undefined
        }
      >
        <RunningContext.Provider value={running}>{shell.children}</RunningContext.Provider>
      </AppShell>
      {enabled && rows.dialog}
      {enabled && data && checklist && (
        <OnboardingChecklistSheet
          data={data}
          open
          onOpenChange={setChecklist}
          onLeave={close}
          onNavigate={visit}
        />
      )}
    </DirectContext.Provider>
  );
}

// Observe rollout changes independently of which composer owns the page.
function useDirectFrameRow(orgId: string, id: string | undefined, enabled: boolean) {
  const qc = useQueryClient();
  const row = useQuery({ ...conversationQuery(orgId, id ?? ""), enabled: false }).data;
  const readOnly = row?.entry === "direct" ? !!row.directReadOnly : undefined;
  const previous = useRef({ orgId, id, readOnly, enabled });
  useEffect(() => {
    const before = previous.current;
    previous.current = { orgId, id, readOnly, enabled };
    if (before.id !== id || before.orgId !== orgId) return;
    const k = keys.org(orgId);
    // Either stream can recover first. The readiness poll is also authoritative
    // when both streams closed during the same restart.
    const changed = before.enabled !== enabled;
    const rowChanged =
      readOnly !== undefined && before.readOnly !== undefined && before.readOnly !== readOnly;
    if (!changed && !rowChanged) return;
    invalidateLive(qc, k.conversationGroupsAll());
    invalidateLive(qc, k.directChat());
    if (!id || readOnly === undefined) return;
    invalidateLive(qc, k.conversation(id).queue());
    if (readOnly !== enabled) return;
    if (changed) invalidateLive(qc, k.conversation(id).row());
    else invalidateLive(qc, k.readiness());
  }, [qc, orgId, id, readOnly, enabled]);
  return row;
}

// Only the content decision depends on the URL and the conversation owner.
// The shell stays mounted while the router changes pages or readiness changes.
export function DirectGate(props: Props) {
  const path = usePathname();
  const search = useSearchParams();
  const id = activeIdFrom(path);
  const row = useDirectFrameRow(props.org.orgId, id, props.enabled);
  const { me } = useSession();
  const home =
    path === "/" &&
    !["classic", "agent", "deviceId", "locationKey", "files", "draft", "target", "onboarding"].some(
      (k) => search.has(k),
    );
  const thread =
    id &&
    row?.entry === "direct" &&
    row.accountId === me.account.id &&
    !row.directReadOnly &&
    !search.has("classic")
      ? row
      : undefined;
  const draft = home ? search.get("new") || "home" : thread?.id;
  return <DirectFrame {...props} draft={props.enabled ? (draft ?? null) : null} row={thread} />;
}
