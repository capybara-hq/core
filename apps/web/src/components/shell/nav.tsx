"use client";

import type {
  CommandGroup,
  DrawerNavData,
  IconName,
  NavBadge,
  SidebarNavGroup,
  SidebarNavItem,
} from "@capybara-hq/design";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useCallback } from "react";
import { useRouter } from "../../i18n/navigation";
import { isNewConversationSurface } from "../../lib/chat-surface";
import { NAV_PRIMARY_MAX, type NavigationSetting } from "../../lib/org-settings";
import { adminInboxCountQuery } from "../../lib/query/admin";
import { retryOnMountOf } from "../../lib/query/client";
import { keys } from "../../lib/query/keys";
import { orgSettingsQuery } from "../../lib/query/settings";
import { extensionPagesQuery, inboxCountQuery } from "../../lib/query/shell";
import { ICON_OF, type UiCompactForm, type UiContributionItem, uiLocale } from "../../lib/ui";
import { ADMIN_GROUPS, type AdminExtensionPage, type AdminPageId } from "../admin-nav";
import { useOfferedContributions } from "../extension-ui/ClientComponentBlock";

/**
 * Who sees a nav item: `all` everyone, `member` members and up (not guests), `admin` org admins
 * and owners. The admin console is for super admins (`me.account.isSuperAdmin`, apart
 * from the org role).
 */
type NavAudience = "all" | "member" | "admin";
/** 当前用户在当前组织里能看到哪一档导航项。 */
export type NavLevel = "guest" | "member" | "admin";

/**
 * The work context's navigation (workspace nav spec, maintainer decisions 2026-12-05): only routes
 * that exist. `primary` items follow New conversation (Agents, Automations, Customize, then the org's
 * primary plugin pages; there is no home page: the new conversation at `/` is the home, and `/chat`
 * redirects there); `more` items sit in the More flyout after its plugin pages and one separator
 * (Files, Devices, Evals & runs). The org settings are the gear after the org switcher
 * (`AppFrame`), not a nav item. Search and the inbox are icon buttons in the brand row. Items are
 * hidden by the current org role through `audience` (cosmetic only; the kernel decides). The admin
 * console is the entry above the account row, for super admins. `drawer` places an item in the
 * compact drawer (design spec §6.53): a section entry, a first-level row (Customize) or its "Files,
 * devices…" level; the management items have none and never enter it (mobile layout spec §15,
 * decision 4).
 */
const NAV: readonly {
  id: string;
  key: string;
  href: string;
  audience: NavAudience;
  icon: IconName;
  section: "primary" | "more";
  drawer?: "section" | "row" | "more";
  /** Where the entry leads at a level other than its `href` (the merged entry for guests). */
  hrefFor?: Partial<Record<NavLevel, string>>;
  /** Every route the entry stands for (its tabs' routes); just `href` when absent. */
  routes?: readonly string[];
  /** A management page that is desktop-only on touch: hidden there, never in the drawer. */
  desktopOnly?: true;
}[] = [
  {
    id: "agents",
    key: "agents",
    href: "/agents",
    audience: "all",
    icon: "agent",
    section: "primary",
    drawer: "section",
  },
  // Automations: a member's own tasks (guests can't create them, spec §10)
  {
    id: "automations",
    key: "automations",
    href: "/automations",
    audience: "member",
    icon: "clock",
    section: "primary",
    drawer: "section",
  },
  // Customize (workspace nav spec §1, maintainer decisions 2026-12-05): one entry for Skills,
  // Connectors, Channels and Plugins, sibling pages under one section sub-nav; guests, who see
  // only connectors there, land on that page. A first-level row of the compact drawer.
  {
    id: "personalize",
    key: "personalize",
    href: "/skills",
    hrefFor: { guest: "/connectors" },
    routes: ["/skills", "/connectors", "/channels", "/plugins"],
    audience: "all",
    icon: "sliders",
    section: "primary",
    drawer: "row",
  },
  // Files: the person's file library (file library spec §6); first in More (option B), in the
  // drawer's "more" level, never a drawer section (the drawer's sections are closed)
  {
    id: "files",
    key: "files",
    href: "/files",
    audience: "member",
    icon: "file",
    section: "more",
    drawer: "more",
  },
  // Devices: where a person's conversations run their commands and keep their files
  // (set up once, then rarely visited: under More)
  {
    id: "devices",
    key: "devices",
    href: "/devices",
    audience: "all",
    icon: "cpu",
    section: "more",
    drawer: "more",
  },
  // Evals and runs: sets and runs (agent owners reach their runs from the agent page)
  {
    id: "evals",
    key: "evals",
    href: "/evals",
    audience: "admin",
    icon: "evals",
    section: "more",
    desktopOnly: true,
  },
];

/** Every workspace page the sidebar's items and its More menu open (the path level's first level). */
export const NAV_HREFS: readonly string[] = NAV.flatMap((n) => n.routes ?? [n.href]);

const VISIBLE: Record<NavLevel, readonly NavAudience[]> = {
  guest: ["all"],
  member: ["all", "member"],
  admin: ["all", "member", "admin"],
};

/** 当前组织里的导航档位（没有当前组织或角色未知时按访客）。 */
export function navLevelOf(me: {
  currentOrgId: string | null;
  memberships: { orgId: string; role: string }[];
}): NavLevel {
  const role = me.memberships.find((m) => m.orgId === me.currentOrgId)?.role;
  if (role === "owner" || role === "admin") return "admin";
  return role === "member" ? "member" : "guest";
}

/**
 * The `nav.*` message key naming the nav item `id`, or
 * undefined for an item without a nav label of its own: `new` (New conversation, labelled by the
 * design system), an extension page, none.
 */
export function navMessageKey(id: string): string | undefined {
  // the gear's org settings and the Customize pages (named by their own page, not by Customize)
  if (["inbox", "admin", "settings", "skills", "connectors", "channels", "plugins"].includes(id))
    return id;
  return NAV.find((n) => n.id === id)?.key;
}

export type PersonalizePage = "skills" | "connectors" | "channels" | "plugins";

/**
 * The pages of Customize a nav level sees (workspace nav spec §3; cosmetic, the kernel decides):
 * admins all four; members Skills and Connectors (Channels and Plugins join with the member views,
 * plan wave W2); guests Connectors.
 */
export function personalizePagesOf(level: "guest" | "member" | "admin"): PersonalizePage[] {
  if (level === "admin") return ["skills", "connectors", "channels", "plugins"];
  return level === "member" ? ["skills", "connectors"] : ["connectors"];
}

/** The Customize page a path is under (`skills`, `connectors`, `channels`, `plugins`), if any. */
export function personalizePageOf(pathname: string): string | undefined {
  return ["skills", "connectors", "channels", "plugins"].find((p) => under(pathname, `/${p}`));
}

/** How often the inbox count is read again (in the browser; no server state involved). */
const PENDING_POLL_MS = 30_000;

const under = (pathname: string, prefix: string) =>
  pathname === prefix || pathname.startsWith(`${prefix}/`);

const decode = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

/**
 * The nav item the route belongs to: the new composer (home or a checklist link) is New conversation
 * (`new`), `/settings/*` is Organization settings, trajectories are Evals, an extension page
 * `/p/<plugin>/<id>` is its Extensions item `ext:<plugin>/<id>`; a conversation (`/chat/<id>`) is
 * none (its sidebar row is current instead).
 */
export function activeNavOf(pathname: string): string {
  if (isNewConversationSurface(pathname)) return "new";
  if (under(pathname, "/chat")) return "";
  const ext = /^\/p\/([^/]+)\/([^/]+)/.exec(pathname);
  if (ext?.[1] !== undefined && ext[2] !== undefined)
    return `ext:${decode(ext[1])}/${decode(ext[2])}`;
  if (under(pathname, "/settings")) return "settings";
  if (under(pathname, "/agents")) return "agents";
  if (["/skills", "/connectors", "/channels", "/plugins"].some((r) => under(pathname, r)))
    return "personalize";
  if (under(pathname, "/inbox")) return "inbox";
  if (under(pathname, "/evals") || under(pathname, "/trajectories")) return "evals";
  if (under(pathname, "/admin")) return "admin";
  if (under(pathname, "/devices")) return "devices";
  if (under(pathname, "/automations")) return "automations";
  if (under(pathname, "/files")) return "files";
  return "";
}

/**
 * The current user's pending inbox count (`GET /inbox`: tool approvals and skill changes) from the
 * query cache: read again every 30 s (paused while `live`: the account invalidation stream is open
 * and refreshes it), on a path change while stale (AppFrame) and on `refresh()`; 0 while it loads
 * or when the read fails. `more`: the inbox was truncated (more than `count` items).
 */
export function usePendingApprovals(
  orgId: string,
  live = false,
): {
  count: number;
  more: boolean;
  refresh(): void;
} {
  const qc = useQueryClient();
  const query = inboxCountQuery(orgId);
  const { data } = useQuery({
    ...query,
    retryOnMount: retryOnMountOf(query.queryKey),
    refetchInterval: live ? false : PENDING_POLL_MS,
  });
  const refresh = useCallback(
    () => void qc.invalidateQueries({ queryKey: keys.org(orgId).inboxCount() }),
    [qc, orgId],
  );
  return { count: data?.count ?? 0, more: data?.more ?? false, refresh };
}

/**
 * The super admin's inbox count for the admin sidebar's 收件箱 item (`GET /admin/inbox/count`, a
 * number rather than the page's items, so it is not capped at the page's 100): read again every
 * 30 s while `enabled` (under `/admin`) and not `live` (the account invalidation stream is open
 * and refreshes it); undefined while it loads, when the read failed or when not enabled. The
 * sidebar draws a count above 99 as `99+`.
 */
export function useAdminInboxCount(enabled: boolean, live = false): number | undefined {
  const query = adminInboxCountQuery();
  const { data } = useQuery({
    ...query,
    enabled,
    retryOnMount: retryOnMountOf(query.queryKey),
    refetchInterval: enabled && !live ? PENDING_POLL_MS : false,
  });
  return enabled ? data?.total : undefined;
}

/** 插件页面的路由：`/p/<插件>/<贡献 id>`。 */
export const pluginPageHref = (plugin: string, id: string) =>
  `/p/${encodeURIComponent(plugin)}/${encodeURIComponent(id)}`;

/**
 * An extension page of the navigation; `compact` `hidden`: not listed on the compact class;
 * `section`: where it sits (the primary entries after the built-in ones, or the "More" group).
 */
export type ExtensionNavItem = {
  id: string;
  label: string;
  href: string;
  compact: UiCompactForm;
  section: "primary" | "more";
  /** The contribution's own icon as a design icon (`puzzle`, the default, is `extension`). */
  icon: IconName;
};

/**
 * The navigation section of each page, in order (plugin full pages spec §9): the org admin's saved
 * choice, else the contribution's `nav` suggestion, else `more`. At most {@link NAV_PRIMARY_MAX}
 * pages are primary: saved primaries take their slots first, suggestions fill the rest in order,
 * and any other page falls back to `more`.
 */
export function pageSections(
  pages: readonly Pick<UiContributionItem, "plugin" | "id" | "nav">[],
  saved: NavigationSetting | undefined,
): ("primary" | "more")[] {
  const chosen = new Map((saved?.pluginPages ?? []).map((e) => [e.contribution, e.section]));
  const keyOf = (p: { plugin: string; id: string }) => `${p.plugin}/${p.id}`;
  const out: ("primary" | "more")[] = pages.map(() => "more");
  let primary = 0;
  pages.forEach((p, i) => {
    if (chosen.get(keyOf(p)) === "primary" && primary < NAV_PRIMARY_MAX) {
      out[i] = "primary";
      primary += 1;
    }
  });
  pages.forEach((p, i) => {
    if (chosen.has(keyOf(p)) || p.nav !== "primary" || primary >= NAV_PRIMARY_MAX) return;
    out[i] = "primary";
    primary += 1;
  });
  return out;
}

/**
 * The entries a compact list shows: the drawer is the compact class's navigation, so a page whose
 * compact form is `hidden` is left out of it (the wide sidebar lists every page).
 */
export const shownOnCompact = <T extends { compact?: UiCompactForm }>(items: readonly T[]): T[] =>
  items.filter((i) => i.compact !== "hidden");

/**
 * The sidebar's Extensions group: the page contributions (slot `org.page`) of the current org's
 * enabled extensions, schema views, embeds and client components, labelled by the page title; when
 * two pages share a title, each label gets its plugin name. A component page is listed only while
 * its code may run (not in safe mode, under the kill switch or after the crash budget). Empty
 * while loading, without pages or on a failed read (the group is then hidden).
 */
export function useExtensions(orgId: string, locale: string): ExtensionNavItem[] {
  const query = extensionPagesQuery(orgId);
  const pages =
    useQuery({ ...query, retryOnMount: retryOnMountOf(query.queryKey) }).data ?? NO_PAGES;
  // the org's placement choices (members read the settings), read only while the org has plugin
  // pages (the first paint of every other org reads nothing more); while they load or fail every
  // page follows its suggestion
  const settingsQ = orgSettingsQuery(orgId);
  const saved = useQuery({
    ...settingsQ,
    enabled: pages.length > 0,
    retryOnMount: retryOnMountOf(settingsQ.queryKey),
  }).data?.settings.navigation;
  return extensionItems(useOfferedContributions(pages), locale, saved);
}

const NO_PAGES: UiContributionItem[] = [];

/** The navigation items of the extension pages `pages`. */
function extensionItems(
  pages: readonly UiContributionItem[],
  locale: string,
  saved: NavigationSetting | undefined,
): ExtensionNavItem[] {
  const lang = uiLocale(locale);
  const titles = pages.map((p) => p.title[lang]);
  const sections = pageSections(pages, saved);
  return pages.map((p, i) => {
    const title = p.title[lang];
    const shared = titles.filter((x) => x === title).length > 1;
    return {
      id: `${p.plugin}/${p.id}`,
      label: shared ? `${title} · ${p.plugin}` : title,
      href: pluginPageHref(p.plugin, p.id),
      compact: p.compact ?? "kept",
      section: sections[i] ?? "more",
      icon: ICON_OF[p.icon] ?? "extension",
    };
  });
}

/**
 * The prompt of the compact account sheet's status line (spec §6.55): `<login>@<org-slug>:<path>`,
 * the path `~` + the pathname in the workspace and the pathname as-is under `/admin`; without a
 * current org there is no `@<slug>`. The login is the account's name in lowercase, spaces joined by hyphens (`/me`
 * carries no login name, and an SSO account may have none).
 */
export function statusPrompt(login: string, slug: string | null, pathname: string): string {
  const path = under(pathname, "/admin") ? pathname : `~${pathname === "/" ? "" : pathname}`;
  const user = login.trim().toLowerCase().replace(/\s+/g, "-");
  return `${user}${slug === null ? "" : `@${slug}`}:${path}`;
}

const ADMIN_ICONS: Record<AdminPageId, IconName> = {
  overview: "gauge",
  inbox: "inbox",
  audit: "file-text",
  accounts: "user",
  orgs: "building",
  plugins: "catalog",
  skills: "skills",
  connectors: "connector",
  themes: "image",
  agents: "agent",
  models: "cpu",
  settings: "sliders",
};

/** An admin nav item: the route it opens, and the prefix it stays current under. */
export type AdminNavItem = SidebarNavItem & { match?: string };

/**
 * The admin context's navigation in its groups (web order §2.2; org usability spec "Platform
 * nav"): Operations, Access, Capabilities and Settings. `counts` puts a count on an item: Inbox
 * shows what waits on the platform, Plugins what waits in its Pending tab (spec §9); the extensions'
 * platform pages (`platform.page`) follow Capabilities' core entries, labelled as
 * `adminExtensionItems` names them (with the plugin when two share a title).
 */
export function useAdminGroups(
  counts: Partial<Record<AdminPageId, number | undefined>> = {},
  pages: readonly AdminExtensionPage[] = [],
): (Omit<SidebarNavGroup, "items"> & { items: AdminNavItem[] })[] {
  const t = useTranslations("admin.nav");
  return ADMIN_GROUPS.map((g) => ({
    id: g.id,
    label: t(`groups.${g.id}`),
    items: [
      ...g.pages.map((p): AdminNavItem => {
        const count = counts[p.id];
        return {
          id: p.id,
          label: t(p.id),
          href: p.href,
          icon: ADMIN_ICONS[p.id],
          ...("match" in p ? { match: p.match } : {}),
          ...(count !== undefined && count > 0 ? { count } : {}),
        };
      }),
      ...(g.id === "capabilities"
        ? pages.map((p) => ({
            id: `ext:${p.id}`,
            label: p.label,
            href: p.href,
            icon: "extension" as const,
          }))
        : []),
    ],
  }));
}

/**
 * The admin item a route belongs to: the longest matching route (`match`, else `href`; `/admin`
 * only by itself).
 */
export function activeAdminOf(
  pathname: string,
  items: readonly { id: string; href: string; match?: string }[],
): string {
  const hit = items
    .map((i) => ({ id: i.id, at: i.match ?? i.href }))
    .filter((i) => (i.at === "/admin" ? pathname === i.at : under(pathname, i.at)))
    .sort((a, b) => b.at.length - a.at.length)[0];
  return hit?.id ?? "";
}

/**
 * The work context's navigation (primary items, 更多, the admin entry) and the command palette.
 * `superAdmin`: the account is a super admin, so the admin entry shows (cosmetic;
 * `/api/v1/admin/*` is decided by the kernel).
 */
export function useNav(
  pending = 0,
  level: NavLevel = "guest",
  pendingMore = false,
  superAdmin = false,
): {
  primary: SidebarNavItem[];
  more: SidebarNavItem[];
  /** The brand row's inbox button (count only while something is pending). */
  inbox: { href: string; count?: number; countMore?: boolean };
  adminHref?: string;
  commands: CommandGroup[];
} {
  const t = useTranslations();
  const router = useRouter();
  const items = NAV.filter((n) => VISIBLE[level].includes(n.audience)).map((n) => ({
    section: n.section,
    id: n.id,
    label: t(`nav.${n.key}`),
    href: n.hrefFor?.[level] ?? n.href,
    icon: n.icon,
    ...(n.desktopOnly ? { desktopOnly: true } : {}),
  }));
  const inbox = {
    href: "/inbox",
    ...(pending > 0 ? { count: pending, ...(pendingMore ? { countMore: true } : {}) } : {}),
  };
  const strip = ({ section: _, ...item }: (typeof items)[number]): SidebarNavItem => item;
  const primary = items.filter((n) => n.section === "primary").map(strip);
  const more = items.filter((n) => n.section === "more").map(strip);
  const admin = superAdmin
    ? [{ id: "admin", label: t("nav.admin"), href: "/admin", desktopOnly: true }]
    : [];
  // ⌘K reaches the Customize pages one by one and the org settings (the gear): Channels and Plugins
  // are management pages for now (desktop-only on touch), as are the org settings
  const subPages = [
    ...personalizePagesOf(level).map((id) => ({
      id,
      label: t(`nav.${id}`),
      href: `/${id}`,
      ...(id === "channels" || id === "plugins" ? { desktopOnly: true } : {}),
    })),
    ...(level === "guest"
      ? []
      : [
          {
            id: "settings",
            label: t("nav.settings"),
            href: "/settings/organization",
            desktopOnly: true,
          },
        ]),
  ];
  const commands: CommandGroup[] = [
    {
      label: t("nav.goto"),
      items: [
        ...primary,
        { id: "inbox", label: t("nav.inbox"), href: inbox.href },
        // the conversations page: with the native strip the drawer's All conversations is not
        // on screen
        { id: "conversations", label: t("drawer.allConversations"), href: "/conversations" },
        ...subPages,
        ...more,
        ...admin,
      ].map((n) => ({
        id: `goto-${n.id}`,
        label: n.label,
        ...("desktopOnly" in n && n.desktopOnly ? { desktopOnly: true } : {}),
        onSelect: () => router.push(n.href),
      })),
    },
    {
      label: t("nav.actions"),
      // agents.create is for members up; installing a connector (connectors.manage) for org admins
      items: [
        ...(level !== "guest"
          ? [
              {
                id: "new-agent",
                label: t("agents.new"),
                onSelect: () => router.push("/agents/new"),
              },
            ]
          : []),
        ...(level === "admin"
          ? [
              {
                id: "new-app",
                label: t("connectors.new"),
                onSelect: () => router.push("/connectors/install"),
              },
            ]
          : []),
      ],
    },
  ].filter((g) => g.items.length > 0);
  return {
    primary,
    more,
    inbox,
    ...(superAdmin ? { adminHref: "/admin" } : {}),
    commands,
  };
}

/** What the compact drawer takes from the navigation (design spec §6.53). */
export type DrawerNav = Pick<
  DrawerNavData,
  "sections" | "primaryExtensions" | "more" | "moreLabel" | "allConversations" | "newConversation"
> & { menuBadge?: NavBadge };

/**
 * The compact drawer's navigation (design spec §6.53; workspace nav spec §5) from the same `NAV`
 * data and role levels as the sidebar: the sections Inbox (with the pending count), Agents and
 * Automations, then the first-level rows (Customize, then the org's primary plugin pages), and the
 * "Files, devices…" level with the org's other plugin pages, Files and Devices (those not hidden on
 * compact). Evals & runs, the org settings and the admin console never enter it: on touch they are
 * managed on a computer.
 */
export function useDrawerNav(
  level: NavLevel,
  pending: { count: number; more: boolean } = { count: 0, more: false },
  extensions: readonly ExtensionNavItem[] = [],
): DrawerNav {
  const t = useTranslations();
  const visible = NAV.filter((n) => VISIBLE[level].includes(n.audience));
  const badge: NavBadge | undefined =
    pending.count > 0
      ? { count: pending.count, ...(pending.more ? { more: true } : {}) }
      : undefined;
  const item = (n: (typeof NAV)[number]) => ({
    label: t(`nav.${n.key}`),
    href: n.hrefFor?.[level] ?? n.href,
    icon: n.icon,
  });
  const sections: DrawerNav["sections"] = [
    {
      id: "inbox",
      label: t("nav.inbox"),
      href: "/inbox",
      icon: "inbox",
      ...(badge ? { badge } : {}),
    },
    ...visible
      .filter((n) => n.drawer === "section")
      .map((n) => ({ id: n.id as "agents" | "automations", ...item(n) })),
  ];
  const page = (x: ExtensionNavItem, icon: IconName) => ({
    id: `ext:${x.id}`,
    label: x.label,
    href: x.href,
    icon,
  });
  const shown = shownOnCompact(extensions);
  // the sidebar's order: More's plugin pages, then More's built-in items (Files, Devices)
  const more: DrawerNav["more"] = [
    ...shown.filter((x) => x.section === "more").map((x) => page(x, "extension")),
    ...visible.filter((n) => n.drawer === "more").map((n) => ({ id: n.id, ...item(n) })),
  ];
  // the first level's rows: Customize, then the primary plugin pages (each with its own icon; the
  // More group keeps one icon)
  const primaryExtensions = [
    ...visible.filter((n) => n.drawer === "row").map((n) => ({ id: n.id, ...item(n) })),
    ...shown.filter((x) => x.section === "primary").map((x) => page(x, x.icon)),
  ];
  return {
    sections,
    ...(primaryExtensions.length > 0 ? { primaryExtensions } : {}),
    more,
    moreLabel: t("drawer.more"),
    allConversations: { label: t("drawer.allConversations"), href: "/conversations" },
    newConversation: { label: t("conversations.new"), href: "/" },
    ...(badge ? { menuBadge: badge } : {}),
  };
}
