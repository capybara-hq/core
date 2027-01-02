"use client";

import {
  formatWorkspaceCopy,
  type MenuItem,
  type SidebarConversations,
  Spinner,
  useDesignT,
  type WorkspaceMenuEntry,
  type WorkspaceNavItem,
  WorkspaceShell,
} from "@capybara-hq/design";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { usePathname, useRouter, useSearchParams } from "../../i18n/navigation";
import type { Conversation } from "../../lib/conversations";
import { deviceName } from "../../lib/devices";
import { usePreferences } from "../../lib/preferences";
import { invalidateLive, retryOnMountOf } from "../../lib/query/client";
import { conversationQuery } from "../../lib/query/conversation";
import { devicesQuery } from "../../lib/query/devices";
import { keys } from "../../lib/query/keys";
import type { Membership } from "../../lib/session";
import { newClientMessageId } from "../conversation/ComposerBar";
import { activeIdFrom } from "../shell/conversations";
import { SidebarChoiceContext } from "../shell/frame-state";
import { useSession } from "../shell/session";
import { useDirectLists } from "./use-direct-lists";

export const RunningContext = createContext<ReadonlySet<string>>(new Set());
export const DirectContext = createContext<string | null>(null);
type Props = {
  org: Membership;
  lists: SidebarConversations;
  orgMenu: MenuItem[];
  personal: MenuItem[];
  children: ReactNode;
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
  { org, personal, orgMenu }: Props,
  visit: (url: string) => void,
  newChat: () => void,
  home: boolean,
) {
  const t = useDesignT();
  const labels = useTranslations();
  const theme = usePreferences().theme;
  const accountMenu = convert(personal, visit);
  if (theme) {
    const light = theme.value === "dark";
    accountMenu.unshift(
      item("scheme", light ? t("ws.theme.toLight") : t("ws.theme.toDark"), () =>
        theme.onChange(light ? "light" : "dark"),
      ),
    );
  }
  const organizationMenu = convert(orgMenu, visit);
  const navItems: WorkspaceNavItem[] = [
    { id: "new", icon: "square-pen", label: t("ws.nav.new"), active: home, onSelect: newChat },
    { id: "inbox", icon: "inbox", label: t("ws.nav.inbox"), onSelect: () => visit("/inbox") },
  ];
  if (org.role !== "guest") {
    organizationMenu.push(item("members", t("ws.org.members"), () => visit("/settings/members")));
    navItems.push(
      {
        id: "auto",
        icon: "clock-3",
        label: t("ws.nav.automations"),
        onSelect: () => visit("/automations"),
      },
      {
        id: "plugins",
        icon: "blocks",
        label: t("ws.nav.plugins"),
        onSelect: () => visit("/plugins"),
      },
    );
  }
  organizationMenu.push(
    item("all", labels("direct.all"), () => visit("/conversations")),
    item("other", labels("direct.other"), () => visit("/?classic=1")),
  );
  return {
    organizationMenu,
    accountMenu,
    navItems,
    computerMenu: useComputerMenu(org.orgId, visit),
    onOpenSettings: () => visit(org.role === "guest" ? "/account/profile" : "/settings/appearance"),
  };
}

function DirectFrame(props: Props & { row?: Conversation | undefined; draft: string }) {
  const { org, lists, row, children, draft } = props;
  const { me } = useSession();
  const t = useDesignT();
  const router = useRouter();
  const [drawer, setDrawer] = useState(false);
  const { collapsed, choose } = useContext(SidebarChoiceContext);
  const toggle = () => choose(!collapsed);
  const close = () => setDrawer(false);
  const visit = (href: string) => {
    close();
    router.push(href);
  };
  const search = () => visit("/conversations");
  const newChat = () => visit(`/?new=${newClientMessageId()}`);
  const { sidebar, menu, dialog } = useDirectLists(org.orgId, lists, { visit, newChat, close });
  // Groups include fresh callbacks on each render. Key the context only by
  // membership, independently of sidebar ordering and other row changes.
  const runningKey = JSON.stringify(
    sidebar.groups
      .flatMap((group) =>
        group.items.filter((item) => item.status === "run").map((item) => item.id),
      )
      .sort(),
  );
  const running = useMemo(() => new Set<string>(JSON.parse(runningKey)), [runningKey]);
  const menus = useMenus(props, visit, newChat, !row);
  const labels = useTranslations();
  const title = row?.title || t("ws.directChat");
  return (
    <DirectContext.Provider value={draft}>
      <WorkspaceShell
        fillViewport
        collapsed={collapsed}
        drawerOpen={drawer}
        onDrawerOpenChange={setDrawer}
        onToggleSidebar={toggle}
        onOpenSearch={search}
        titleBar={
          row
            ? {
                title,
                menuItems: [
                  item("details", labels("direct.details"), () =>
                    visit(`/chat/${encodeURIComponent(row.id)}?classic=1`),
                  ),
                  ...menu(row.id, title, !!row.archivedAt),
                ],
              }
            : undefined
        }
        sidebar={{
          ...sidebar,
          ...menus,
          memberName: me.account.displayName,
          organizationName: org.name,
          onSearch: search,
          onCollapse: toggle,
        }}
      >
        <RunningContext.Provider value={running}>{children}</RunningContext.Provider>
      </WorkspaceShell>
      {dialog}
    </DirectContext.Provider>
  );
}

// The direct and classic trees replace one another on rollback. Keep the
// transition observer above them so a remount cannot swallow the change.
function useDirectFrameRow(orgId: string, id: string | undefined, enabled: boolean) {
  const qc = useQueryClient();
  const query = conversationQuery(orgId, id ?? "");
  const result = useQuery({
    ...query,
    enabled: enabled && !!id,
    retryOnMount: retryOnMountOf(query.queryKey),
  });
  const row = result.data;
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
  return { row, pending: result.isPending };
}

// Both frames render the router's children. Explicit legacy destinations stay
// bookmarkable and browser Back always reconstructs the matching frame.
export function DirectGate({
  legacy,
  enabled,
  ...props
}: Props & { legacy(body?: ReactNode): ReactNode; enabled: boolean }) {
  const path = usePathname();
  const search = useSearchParams();
  const id = activeIdFrom(path);
  const { row, pending } = useDirectFrameRow(props.org.orgId, id, enabled);
  const { me } = useSession();
  const key = JSON.stringify([me.account.id, props.org.orgId]);
  const home =
    path === "/" &&
    !["classic", "agent", "deviceId", "locationKey", "files", "draft", "target", "onboarding"].some(
      (k) => search.has(k),
    );
  const chat = enabled && !!id && !search.has("classic");
  const direct =
    enabled &&
    (home ||
      (chat && row?.entry === "direct" && row.accountId === me.account.id && !row.directReadOnly));
  // Keep the last committed shell until the row selects the destination.
  // Mounting the route too early opens a second conversation stream.
  const [previous, setPrevious] = useState<{ key: string; direct: boolean }>();
  const resolving = chat && pending;
  useEffect(() => {
    if (!resolving) setPrevious({ key, direct });
  }, [key, direct, resolving]);
  if (resolving) {
    if (previous?.key !== key) return <Spinner />;
    if (!previous.direct) return legacy(<Spinner />);
    return (
      <DirectFrame {...props} key={key} draft={id}>
        <Spinner />
      </DirectFrame>
    );
  }
  if (!direct) return legacy();
  if (id && row) return <DirectFrame {...props} key={key} draft={id} row={row} />;
  return <DirectFrame {...props} key={key} draft={search.get("new") || "home"} />;
}
