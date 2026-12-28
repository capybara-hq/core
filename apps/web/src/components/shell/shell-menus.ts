import {
  type DrawerNavData,
  type DrawerRecent,
  initialOf,
  type MenuItem,
  type SidebarContext,
  type SidebarNavItem,
} from "@capybara-hq/design";
import type { useTranslations } from "next-intl";
import type { usePreferences } from "../../lib/preferences";
import { HOME_PATH } from "../../lib/routes";
import type { Me, Membership } from "../../lib/session";
import { ACCOUNT_HOME } from "../settings-nav";
import {
  type ExtensionNavItem,
  type NavLevel,
  statusPrompt,
  type useAdminGroups,
  type useDrawerNav,
} from "./nav";

type Translator = ReturnType<typeof useTranslations>;
type Preferences = ReturnType<typeof usePreferences>;
type DrawerNav = ReturnType<typeof useDrawerNav>;
type AdminGroups = ReturnType<typeof useAdminGroups>;

function roleLabel(role: string, t: Translator): string {
  switch (role) {
    case "owner":
      return t("members.roles.owner");
    case "admin":
      return t("members.roles.admin");
    case "member":
      return t("members.roles.member");
    case "guest":
      return t("members.roles.guest");
    default:
      return role;
  }
}

export function buildShellMenus({
  t,
  me,
  currentOrg,
  switching,
  preferences,
  switchProfile,
  version,
  timeZone,
  pathname,
  drawerNav,
  recent,
  onSelectOrg,
  onCreateOrg,
  onLeaveOrg,
  onLogout,
}: {
  t: Translator;
  me: Me;
  currentOrg: Membership | null;
  switching: boolean;
  preferences: Preferences;
  switchProfile: (() => void) | undefined;
  version: string;
  timeZone: string;
  pathname: string;
  drawerNav: DrawerNav;
  recent: DrawerRecent;
  onSelectOrg: (orgId: string) => void;
  onCreateOrg: () => void;
  onLeaveOrg: () => void;
  onLogout: () => void;
}) {
  const orgId = currentOrg?.orgId ?? null;
  // The account menu (web order §2.1): Language, Personal settings, sign out; the theme is the
  // switch after the account. The org is shown and switched only in the sidebar's org switcher.
  const createOrgItem: MenuItem[] = me.canCreateOrg
    ? [{ label: t("shell.createOrg"), onSelect: onCreateOrg }]
    : [];
  // The org switcher's menu: the user's orgs as radio items, then "Create organization..." and
  // "Leave organization...".
  const orgItems: MenuItem[] = [
    // The current org reads as the current choice (primary text and a check), not as disabled;
    // choosing it again does nothing.
    ...me.memberships.map((m) => ({
      label: m.name,
      checked: m.orgId === orgId,
      disabled: switching,
      onSelect: () => {
        if (m.orgId !== orgId) onSelectOrg(m.orgId);
      },
    })),
    ...(me.memberships.length > 0 && createOrgItem.length > 0 ? ["separator" as const] : []),
    ...createOrgItem,
    // Leave organization... (any member; the dialog tells the only owner to transfer ownership first)
    ...(currentOrg !== null
      ? ["separator" as const, { label: t("orgLifecycle.leave.action"), onSelect: onLeaveOrg }]
      : []),
  ];
  const languageMenu: MenuItem = {
    label: preferences.language.label,
    submenu: preferences.language.options.map((o) => ({
      label: o.label,
      checked: o.value === preferences.language.value,
      onSelect: () => preferences.language.onChange(o.value),
    })),
  };
  const personalMenu: MenuItem[] = [
    languageMenu,
    { label: t("shell.accountSettings"), href: ACCOUNT_HOME },
    // the native switcher opens inside the item's select (user activation)
    ...(switchProfile ? [{ label: t("shell.switchProfile"), onSelect: switchProfile }] : []),
    "separator",
    { label: t("common.logout"), onSelect: onLogout },
  ];
  const sidebarOrg = (menu: MenuItem[]) =>
    currentOrg
      ? {
          name: currentOrg.name,
          initial: initialOf(currentOrg.name),
          slug: currentOrg.slug,
          role: roleLabel(currentOrg.role, t),
          menu,
        }
      : null;
  // The account menu's footer line (layered shell spec §6): the version and the time zone. The
  // product has no system status of its own, so the menu gets none.
  const accountFootnote = [version, timeZone].filter((v) => v !== "").join(" · ");

  // The compact drawer (design spec §6.53): the navigation's sections and level, the sidebar's
  // conversations, and the account sheet (§6.54) from the same account and org data as the
  // sidebar; its footnote keeps the prompt before the version and time zone.
  const multiOrg = me.memberships.length > 1 || me.canCreateOrg;
  const drawer: DrawerNavData = {
    ...drawerNav,
    recent,
    account: {
      name: me.account.displayName,
      orgName: currentOrg?.name ?? null,
      avatar: me.account.avatarUrl ? { kind: "image", src: me.account.avatarUrl } : null,
      // The sheet closes itself and the drawer after a pick in either menu: an org switch
      // replaces the page anyway, a language pick re-renders it, and an org dialog opens over it.
      ...(currentOrg !== null && multiOrg ? { orgMenu: orgItems } : {}),
      language: {
        value:
          preferences.language.options.find((o) => o.value === preferences.language.value)?.label ??
          preferences.language.value,
        label: preferences.language.label,
        items: languageMenu.submenu ?? [],
      },
      personalSettingsHref: ACCOUNT_HOME,
      theme: preferences.theme ?? null,
      status: [
        statusPrompt(me.account.displayName, currentOrg?.slug ?? null, pathname),
        version,
        timeZone,
      ]
        .filter((v) => v !== "")
        .join(" · "),
      ...(switchProfile ? { onSwitchProfile: switchProfile } : {}),
      onSignOut: onLogout,
    },
  };

  return { orgItems, personalMenu, sidebarOrg, accountFootnote, multiOrg, drawer };
}

export function buildSidebarContext({
  inAdmin,
  currentOrg,
  adminGroups,
  org,
  level,
  primary,
  more,
  extensions,
  inbox,
  adminHref,
}: {
  inAdmin: boolean;
  currentOrg: Membership | null;
  adminGroups: AdminGroups;
  org: {
    name: string;
    initial: string;
    slug: string;
    role: string;
    menu: MenuItem[];
  } | null;
  level: NavLevel;
  primary: SidebarNavItem[];
  more: SidebarNavItem[];
  extensions: ExtensionNavItem[];
  inbox: NonNullable<Extract<SidebarContext, { kind: "work" }>["inbox"]>;
  adminHref: string | undefined;
}): SidebarContext {
  if (inAdmin) {
    return {
      kind: "admin",
      back: { href: HOME_PATH, slug: currentOrg?.slug ?? null },
      // the match prefixes stay with the shell's active-item rule
      groups: adminGroups.map((g) => ({
        ...g,
        items: g.items.map(({ match: _, ...item }) => item),
      })),
    };
  }
  // the plugin pages an org admin put in the primary navigation, after the built-in entries
  const primaryExtensions = extensions
    .filter((x) => x.section === "primary")
    .map((x) => ({ ...x, id: `ext:${x.id}` }));
  // the org settings' gear after the switcher (workspace nav spec §2): members read the
  // pages they may read, admins change them; guests have no org settings
  const workOrg =
    org !== null && level !== "guest" ? { ...org, settingsHref: "/settings/organization" } : org;
  return {
    kind: "work",
    org: workOrg,
    primary,
    more,
    ...(primaryExtensions.length > 0 ? { primaryExtensions } : {}),
    moreExtensions: extensions
      .filter((x) => x.section === "more")
      .map((x) => ({ ...x, id: `ext:${x.id}`, icon: "extension" as const })),
    inbox,
    ...(adminHref === undefined ? {} : { adminHref }),
  };
}
