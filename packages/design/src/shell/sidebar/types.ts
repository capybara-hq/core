import type { ReactNode } from "react";
import type { IconName } from "../../icons/paths";
import { drawerIdOfNative, NATIVE_SECTION_ORDER } from "../../native";
import type { MenuItem } from "../../overlays/index";
import type { OnboardingChecklistProps } from "../onboarding-checklist";
import type { PreferenceBarProps } from "../preference-bar";
import type { SidebarConversations } from "../sidebar-conversations";
import { type SizeClass, useSizeClass } from "../size-class";

export type SidebarNavItem = {
  compact?: "kept" | "drawer" | "hidden";
  id: string;
  label: string;
  href: string;
  icon: IconName;
  /** Shown as a count (`99+` above 99, `n+` with `countMore`); the accessible name includes it. */
  count?: number;
  countMore?: boolean;
  /** The native mobile touch shell hides this entry before hydration. */
  desktopOnly?: boolean;
};

/**
 * A labelled group of the admin context's navigation (the platform nav: Operations, Access,
 * Capabilities, Settings). The full sidebar draws its label over its items as a `group`; the rail
 * draws a divider between groups instead.
 */
export type SidebarNavGroup = {
  id: string;
  label: string;
  items: SidebarNavItem[];
};

/**
 * The current org in the switcher: its name (the slug and the role are the caller's switch menu's
 * to show); `menu` switches it.
 */
export type SidebarOrg = {
  name: string;
  /** Drawn on `ink` in the 24 box (and alone in the rail). */
  initial: string;
  slug: string;
  role: string;
  /** The user's orgs as radio items, then "Create organization…"; empty = not a button. */
  menu: MenuItem[];
  /**
   * The org settings: a gear link at the end of the switcher's row (in the rail, under the
   * initial); current when `activeNav` is `settings`. Hidden on touch devices like the other
   * management entries (`data-desktop-only`).
   */
  settingsHref?: string;
};

/**
 * One step of the guided setup (web-SSR spec §4), drawn as a navigation item of the setup context:
 * `done` (a `check` in `ok`, still a link), `todo` (an icon, a link) or `waiting` (a `clock`,
 * not a link, with `reason` as its second line). `optional` steps follow the "Do later" label.
 */
export type SetupStep = {
  id: string;
  label: string;
  state: "done" | "todo" | "waiting";
  /** Where the step is done; a waiting step has none. */
  href?: string;
  /** Why the step waits (shown under the label, and in the rail tooltip). */
  reason?: string;
  optional?: boolean;
  /** Icon for a to-do step, which defaults to a circle. */
  icon?: IconName;
};

/**
 * Which context the sidebar shows (spec §2.1–§2.2 of the web order): the workspace of one org,
 * the admin console of the whole deployment, or the guided setup of an org that cannot run yet
 * (web-SSR spec §4). The sidebar changes as a whole between them.
 */
export type SidebarContext =
  | {
      kind: "work";
      org: SidebarOrg | null;
      /** After New conversation: Agents, Skills · Connectors, Automations (no home item). */
      primary: SidebarNavItem[];
      /** The More flyout's fixed items. */
      more: SidebarNavItem[];
      /**
       * Extension pages an org admin put in the primary navigation (plugin full pages spec §9),
       * after the built-in primary entries with their icon and title.
       */
      primaryExtensions?: SidebarNavItem[];
      /** Extension pages, first in the More flyout, a separator before the fixed items. */
      moreExtensions?: SidebarNavItem[];
      /**
       * The inbox: an icon button in the brand row (a rail icon below 1280), with a count badge
       * only while something is pending; current when `activeNav` is `inbox`.
       */
      inbox?: { href: string; count?: number; countMore?: boolean };
      /** The admin console (super admins): beside the account in full mode, above it on the rail. */
      adminHref?: string;
    }
  | {
      kind: "admin";
      /** "← Back to workspace ~/<slug>". */
      back: { href: string; slug: string | null };
      /** The platform nav in its labelled groups (empty groups are left out). */
      groups: SidebarNavGroup[];
    }
  | {
      kind: "setup";
      org: SidebarOrg | null;
      /** The setup home, the first item ("Before you start"; current when `activeNav` is `home`). */
      home: { href: string };
      /** The required steps, then (after the "Do later" label) the optional ones. */
      steps: SetupStep[];
      /** The admin console (super admins): beside the account in full mode, above it on the rail. */
      adminHref?: string;
    };

/**
 * The account row and its menu (spec §6.13). `status` is the system status, given only when it is
 * not ok: a `fail` dot on the row and the status line at the top of the menu. `footnote` is the
 * menu's last line (version · time zone).
 */
export type SidebarAccount = {
  name: string;
  avatarUrl?: string | null;
  menu: MenuItem[];
  status?: { text: string; tone: "fail" };
  footnote?: string;
  /** Draw the menu open (the reference set); it then leaves the page usable. */
  menuOpen?: boolean;
};

/** The panel a `brand` is drawn in: the full sidebar or the rail (collapsed). */
export type SidebarBrandVariant = { collapsed: boolean; panel: "full" | "rail" };

export type SidebarProps = {
  context: SidebarContext;
  onboardingChecklist?: OnboardingChecklistProps;
  /**
   * Drawn in the brand row instead of the Logo (a plugin's `shell.brand` contribution), called once
   * per drawn panel with that panel's variant (`collapsed` in the rail); the row keeps its size and
   * `data-cap-part="sidebar.brand"`.
   */
  brand?: (v: SidebarBrandVariant) => ReactNode;
  /** The "New conversation" item of the work context (label from design i18n). */
  newConversation?: { href: string };
  /**
   * The current item's id: `new` marks New conversation current (the new conversation, the
   * workspace's home); "" when a conversation is the current page; in the setup context a step id
   * or `home`.
   */
  activeNav: string;
  /** The work context's conversation section (unused in the admin and setup contexts). */
  conversations?: SidebarConversations;
  /** The account row: the avatar and name open the account menu. */
  account: SidebarAccount;
  /**
   * The theme switch, drawn after the account (the full sidebar); the rail has no room,
   * so there it is the account menu's first item. The language is the caller's account submenu.
   */
  theme?: PreferenceBarProps["theme"];
  onOpenCommands(): void;
  /**
   * Default from the size class (spec §4.1): `full` from 841 unless `collapsed`, `rail` on medium
   * (and collapsed), `none` below 600 (the compact shell's drawer holds its
   * content; the sidebar has no drawer form).
   */
  mode?: "full" | "rail" | "none";
  /**
   * The person's choice of the rail on the expanded class (the `cb-sidebar` cookie, read by the
   * app layout so the first paint draws it); the full sidebar's collapse toggle and the rail's
   * expand button call `onCollapsedChange`.
   */
  collapsed?: boolean;
  onCollapsedChange?(collapsed: boolean): void;
  /**
   * The medium rail's drawer (spec §6.13, maintainer decision 2026-11-21): the full sidebar over
   * the content from the start edge, opened by the rail's sidebar toggle (or, inside a desktop
   * shell, the AppShell's toggle in the top band). Controlled with `onDrawerOpenChange`; without
   * `drawerOpen` the sidebar keeps its own state. The person's collapsed choice is untouched.
   */
  drawerOpen?: boolean;
  onDrawerOpenChange?(open: boolean): void;
  /** Draw the rail of the medium class (no toggle, a Conversations button): the reference set only. */
  railMedium?: boolean;
  /** The rail item whose tooltip is drawn open (the reference set and the catalog only). */
  railTooltip?: string;
  /** Draw the More flyout open (the reference set and the catalog only). */
  moreOpen?: boolean;
  /**
   * A native strip shows (the AppShell's `nativeNav`; mobile layout spec §4.3): the account menu
   * then leads with More (the entries that are not strip sections), whose entries the CSS hides
   * from the sidebar itself.
   */
  nativeNav?: boolean;
};

export type SidebarVariant = "full" | "rail";

export type SidebarToggle = { open: boolean; onToggle(): void };

export function countText(n: { count?: number; countMore?: boolean }): string {
  const count = n.count ?? 0;
  if (count > 99) return "99+";
  return `${count}${n.countMore ? "+" : ""}`;
}

/**
 * The count on the rail's nav badge (spec §6.13 "Nav badge"): capped at `9+`, since the 48 rail has
 * no room for more beside the icon. The full count stays in the accessible name.
 */
export function railCountText(n: { count?: number; countMore?: boolean }): string {
  const count = n.count ?? 0;
  if (count > 9) return "9+";
  return `${count}${n.countMore ? "+" : ""}`;
}

/** The collapse / expand shortcut, shown in the toggle's tooltip (the key handler is AppShell's). */
export const COLLAPSE_SHORTCUT = "⌘\\";

/**
 * The sidebar mode the size class gives (spec §4.1): the full sidebar on the expanded class unless
 * the person collapsed it, the rail on medium, none below 600. The one place the sidebar and
 * the App Shell read it from; `full` before hydration (both panels are drawn then, CSS shows one).
 */
export function sidebarModeOf(
  sizeClass: SizeClass | null,
  collapsed: boolean,
): "full" | "rail" | "none" {
  if (sizeClass === "compact") return "none";
  if (sizeClass === "medium") return "rail";
  return sizeClass === "expanded" && collapsed ? "rail" : "full";
}

export function useSidebarWidthMode(collapsed: boolean): "full" | "rail" | "none" {
  return sidebarModeOf(useSizeClass(), collapsed);
}

/** The drawer ids of the strip's sections (`nav@1` ids mapped back to the drawer's). */
export const NATIVE_DRAWER_SECTIONS: readonly string[] = NATIVE_SECTION_ORDER.map(drawerIdOfNative);

/**
 * A native strip's marks (mobile layout spec §4.3): a section entry (Agents, Automations) carries
 * `data-nav-section`, every other navigation entry `data-nav-other`; both are hidden while the
 * strip shows (`[data-native-nav]`), when the sections come from the strip. Search, New
 * conversation and the recents carry `data-nav-pill`: the strip's pill holds them too
 * (interaction model §10.5), so they are hidden with it.
 */
export function navSectionAttrs(id: string): Record<string, string> {
  return NATIVE_DRAWER_SECTIONS.includes(id)
    ? { "data-nav-section": id }
    : { "data-nav-other": "" };
}
