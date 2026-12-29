import type {
  SetupStep,
  SidebarGroup,
  SidebarNavItem,
  SidebarProps,
  Theme,
} from "@capybara-hq/design";
import {
  ADMIN_NAV_FIXTURE,
  ARCHIVED_COUNT_FIXTURE,
  EXTENSION_PAGES_FIXTURE,
  FIXTURE_USER,
  type FixtureGroup,
  type FixtureNavItem,
  GROUPS_FIXTURE,
  LONG_TITLE_GROUP_FIXTURE,
  MANY_GROUPS_FIXTURE,
  MANY_GROUPS_MORE,
  NAV_FIXTURE,
  ONBOARDING_CHECKLIST_FIXTURE,
  ORG_SWITCHER_FIXTURE,
  SETUP_STEPS_FIXTURE,
} from "@capybara-hq/design/fixtures";

import { activeAdminOf, useAdminGroups } from "../../components/shell/nav";

// The sidebar of the catalog: shared by the reference blocks and FixtureShell.

const noop = () => {};
const done = async () => {};

const VISIBLE: Record<"guest" | "superAdmin", FixtureNavItem["audience"][]> = {
  guest: ["all"],
  superAdmin: ["all", "member", "admin", "superAdmin"],
};

/** "2026-10-20T14:32:00+08:00" as that wall-clock time, so untitled labels read the same anywhere. */
function wallClock(iso: string): Date {
  const [y, mo, d, h, mi] = (iso.match(/\d+/g) ?? []).map(Number);
  return new Date(y ?? 0, (mo ?? 1) - 1, d ?? 1, h ?? 0, mi ?? 0);
}

export type SidebarFixture = {
  active?: string;
  activeConversation?: string;
  /** Shows the active conversation under this title (the conversation-page blocks). */
  activeTitle?: string;
  level?: "guest" | "superAdmin";
  state?: "loading" | "error" | "empty";
  groups?: "long" | "many";
  collapsed?: string[];
  /** The admin console's or the guided setup's context instead of the workspace's. */
  context?: "admin" | "setup";
  /** The setup context's steps: the super admin's (default) or a member's. */
  setup?: "admin" | "member";
  /** Preview the full footer with the theme switch, status dot and account menu footnote. */
  accountStatusTheme?: Theme;
  /** Draw the account menu open (status head line and foot line included). */
  accountMenu?: boolean;
  /** Draw the 更多 flyout open. */
  moreOpen?: boolean;
  onboarding?: boolean;
  /** Draw the conversation filter open with this query and state. */
  filter?: { q: string; state: "all" | "running" | "waiting" };
  /** Draw the archived list in place of the conversations. */
  archived?: boolean;
};

/** Product previews use the same admin groups and active route as the app shell. */
export function useAdminCatalogSidebar(path: string) {
  const groups = useAdminGroups();
  const active = activeAdminOf(
    path,
    groups.flatMap((group) => group.items),
  );
  const { onOpenCommands: _, ...sidebar } = sidebarProps(
    { active, context: "admin", level: "superAdmin" },
    (id) => (id === "new" ? "/" : "#"),
  );
  return sidebar.context.kind === "admin"
    ? { ...sidebar, context: { ...sidebar.context, groups } }
    : sidebar;
}

/**
 * Sidebar props from the shared fixtures. `href(id)` gives the link of a nav item, extension page
 * or conversation id ("new" for New conversation).
 */
export function sidebarProps(o: SidebarFixture, href: (id: string) => string): SidebarProps {
  const level = o.level ?? "superAdmin";
  const visible = NAV_FIXTURE.filter((n) => VISIBLE[level].includes(n.audience));
  const item = (n: FixtureNavItem): SidebarNavItem => ({
    id: n.id,
    label: n.label,
    href: href(n.id),
    icon: n.icon,
    ...(n.count !== undefined ? { count: n.count } : {}),
  });
  const inboxOf = (n: FixtureNavItem | undefined) =>
    n === undefined
      ? {}
      : { inbox: { href: href(n.id), ...(n.count !== undefined ? { count: n.count } : {}) } };
  const toGroup = (g: FixtureGroup): SidebarGroup => ({
    key: g.key,
    title: g.title,
    kind: g.kind,
    count: g.count,
    conversations: g.conversations.map((c) => ({
      id: c.id,
      title: o.activeTitle !== undefined && c.id === o.activeConversation ? o.activeTitle : c.title,
      startedAt: wallClock(c.startedAt),
      updatedAt: wallClock(c.updatedAt),
      agentName: c.agentName,
      href: href(c.id),
      activity: c.activity ?? null,
    })),
    more: g.more,
    onMore: noop,
    ...(g.kind !== "unbound" ? { onNew: noop } : {}),
  });
  const groups: FixtureGroup[] = o.archived
    ? GROUPS_FIXTURE.slice(1).map((g) => ({
        ...g,
        conversations: g.conversations.map(({ activity: _, ...c }) => c),
      }))
    : o.groups === "long"
      ? [LONG_TITLE_GROUP_FIXTURE, ...GROUPS_FIXTURE.slice(1)]
      : o.groups === "many"
        ? MANY_GROUPS_FIXTURE
        : GROUPS_FIXTURE;
  const filter = o.filter ?? { q: "", state: "all" as const };
  const visibleGroups = groups.flatMap((group) => {
    if (filter.state === "all" && !filter.q) return [toGroup(group)];
    const conversations = group.conversations.filter(
      (row) =>
        (filter.state === "all" || row.activity === filter.state) &&
        (!filter.q || row.title?.toLocaleLowerCase().includes(filter.q.toLocaleLowerCase())),
    );
    return conversations.length
      ? [toGroup({ ...group, conversations, count: conversations.length, more: false })]
      : [];
  });
  if (o.context === "setup") return setupSidebarProps(o, href);
  return {
    context:
      o.context === "admin"
        ? {
            kind: "admin",
            back: { href: href("new"), slug: ORG_SWITCHER_FIXTURE.slug },
            groups: ADMIN_NAV_FIXTURE.map((g) => ({
              ...g,
              items: g.items.map((n) => ({ ...n, href: href(n.id) })),
            })),
          }
        : {
            kind: "work",
            org: { ...ORG_SWITCHER_FIXTURE, menu: [] },
            primary: visible.filter((n) => n.place === "primary").map(item),
            more: visible.filter((n) => n.place === "more").map(item),
            moreExtensions: EXTENSION_PAGES_FIXTURE.map((x) => ({
              id: `ext:${x.id}`,
              label: x.label,
              href: href(x.id),
              icon: "extension" as const,
            })),
            ...inboxOf(visible.find((n) => n.place === "brand")),
            ...(level === "superAdmin" ? { adminHref: href("admin") } : {}),
          },
    newConversation: { href: href("new") },
    activeNav: o.active ?? "",
    conversations: {
      state: o.state === "loading" || o.state === "error" ? o.state : "ready",
      groups: o.state === undefined ? visibleGroups : [],
      ...(o.activeConversation ? { activeId: o.activeConversation } : {}),
      moreGroups: o.groups === "many" && MANY_GROUPS_MORE,
      onMoreGroups: noop,
      onRetry: noop,
      collapsed: o.collapsed ?? [],
      filter: { ...filter, onChange: noop },
      ...(o.filter ? { filterOpen: true } : {}),
      archived: { count: ARCHIVED_COUNT_FIXTURE, open: o.archived === true, onOpenChange: noop },
      onRename: done,
      onArchive: done,
      onDelete: done,
    },
    account: {
      name: FIXTURE_USER.name,
      menu:
        o.accountStatusTheme || o.accountMenu
          ? [
              { label: "个人设置", onSelect: noop },
              { label: "退出登录", onSelect: noop },
            ]
          : [],
      ...(o.accountStatusTheme || o.accountMenu
        ? { status: { text: "连接已断开", tone: "fail" as const }, footnote: "v0.1.0 · UTC+8" }
        : {}),
      ...(o.accountMenu ? { menuOpen: true } : {}),
    },
    ...(o.accountStatusTheme
      ? {
          theme: {
            label: "配色",
            value: o.accountStatusTheme,
            lightLabel: "浅色",
            darkLabel: "深色",
            onChange: noop,
          },
        }
      : {}),
    ...(o.moreOpen ? { moreOpen: true } : {}),
    ...(o.onboarding
      ? {
          onboardingChecklist: {
            ...ONBOARDING_CHECKLIST_FIXTURE,
            items: ONBOARDING_CHECKLIST_FIXTURE.items.map((step) => ({
              ...step,
              ...(!step.done ? { selfHref: href(step.id) } : {}),
              ...("assist" in step ? { assistHref: href(`assist-${step.id}`) } : {}),
            })),
            onDismiss: noop,
          },
        }
      : {}),
    onOpenCommands: noop,
  };
}

/** The setup context (web-SSR spec §4): the setup home, the steps, no conversations. */
function setupSidebarProps(o: SidebarFixture, href: (id: string) => string): SidebarProps {
  const who = o.setup ?? "admin";
  return {
    context: {
      kind: "setup",
      org: { ...ORG_SWITCHER_FIXTURE, menu: [] },
      home: { href: href("home") },
      steps: setupStepsFixture(who, href),
      ...(who === "admin" ? { adminHref: href("admin") } : {}),
    },
    activeNav: o.active ?? "home",
    account: { name: FIXTURE_USER.name, menu: [] },
    onOpenCommands: noop,
  };
}

/** The setup steps of `who` with links (a waiting step has none). */
export function setupStepsFixture(
  who: "admin" | "member",
  href: (id: string) => string,
): SetupStep[] {
  return SETUP_STEPS_FIXTURE[who].map((s) =>
    s.state === "waiting" ? { ...s } : { ...s, href: href(s.id) },
  );
}
