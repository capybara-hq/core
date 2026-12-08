import * as RD from "@radix-ui/react-dialog";
import {
  Fragment,
  type MouseEvent,
  type ReactElement,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { IconButton } from "../controls/index";
import { Avatar } from "../display/avatar";
import { initialOf } from "../display/initial";
import { Logo } from "../display/logo";
import { Tooltip } from "../display/tooltip";
import { Icon } from "../icons/icon";
import type { IconName } from "../icons/paths";
import { drawerIdOfNative, NATIVE_SECTION_ORDER } from "../native";
import { useDragDismiss } from "../overlays/drag";
import { useFocusReturn } from "../overlays/focus-return";
import { Menu, type MenuItem } from "../overlays/index";
import { LinkPendingMark, useDesignLink, useDesignT } from "../provider";
import { SIZES } from "../tokens";
import { DragFill } from "./drag-fill";
import { OnboardingChecklistPopover, type OnboardingChecklistProps } from "./onboarding-checklist";
import { type PreferenceBarProps, ThemeToggle } from "./preference-bar";
import { Conversations, type SidebarConversations, useRoving } from "./sidebar-conversations";
import { type SizeClass, useSizeClass } from "./size-class";
import { useHydrated } from "./use-media-query";

export {
  type SidebarActivity,
  type SidebarConversation,
  type SidebarConversations,
  type SidebarFilter,
  type SidebarGroup,
  untitledLabel,
} from "./sidebar-conversations";
export { initialOf };

export type SidebarNavItem = {
  id: string;
  label: string;
  href: string;
  icon: IconName;
  /** Shown as a count (`99+` above 99, `n+` with `countMore`); the accessible name includes it. */
  count?: number;
  countMore?: boolean;
  /** A desktop-only page's entry (plan Task 29): `data-desktop-only`, hidden under the touch query. */
  desktopOnly?: boolean;
};

/**
 * A labelled group of the admin context's navigation (the platform nav: Operations, Access,
 * Capabilities, Settings). The full sidebar draws its label over its items as a `group`; the rail draws a divider
 * between groups instead.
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
 * not a link, with `reason` as its second line). `optional` steps follow the "可以稍后再做" label.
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
      /** The 更多 flyout's fixed items. */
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
      /** The admin console (super admins): the entry above the account row. */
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
      /** The setup home, the first item ("开始之前"; current when `activeNav` is `home`). */
      home: { href: string };
      /** The required steps, then (after the "可以稍后再做" label) the optional ones. */
      steps: SetupStep[];
      /** The admin console (super admins): the entry above the account row. */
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
  /** Draw the 更多 flyout open (the reference set and the catalog only). */
  moreOpen?: boolean;
  /**
   * A native strip shows (the AppShell's `nativeNav`; mobile layout spec §4.3): the account menu
   * then leads with More (the entries that are not strip sections), whose entries the CSS hides
   * from the sidebar itself.
   */
  nativeNav?: boolean;
};

const countText = (n: { count?: number; countMore?: boolean }): string =>
  (n.count ?? 0) > 99 ? "99+" : `${n.count ?? 0}${n.countMore ? "+" : ""}`;

/**
 * The count on the rail's nav badge (spec §6.13 "Nav badge"): capped at `9+`, since the 48 rail has
 * no room for more beside the icon. The full count stays in the accessible name.
 */
const railCountText = (n: { count?: number; countMore?: boolean }): string =>
  (n.count ?? 0) > 9 ? "9+" : `${n.count ?? 0}${n.countMore ? "+" : ""}`;

type Variant = "full" | "rail";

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

/**
 * The left sidebar (spec §6.13): the brand, the context (the org switcher or the admin block),
 * navigation, the conversations grouped by agent (work context), the admin entry and the account.
 *
 * Without `mode` the variant follows the window width. The server render and the first hydration
 * draw both the full and the rail panel (`data-responsive`) and CSS media queries show one, so the
 * first paint is right at every width; after hydration only the matching variant is rendered.
 */
export function Sidebar(p: SidebarProps) {
  const hydrated = useHydrated();
  const sizeClass = useSizeClass();
  const widthMode = useSidebarWidthMode(p.collapsed ?? false);
  const responsive = p.mode === undefined && !hydrated;
  const mode = p.mode ?? widthMode;
  // The medium rail has no expand button; both rails open the conversations as a side sheet.
  const mediumRail = p.railMedium ?? (p.mode === undefined && sizeClass === "medium");
  const [sheetOpen, setSheetOpen] = useState(false);
  // The medium rail's sidebar toggle opens the full sidebar as a drawer (not the reference set's
  // rail, which has a fixed mode).
  const drawerCapable = p.mode === undefined && sizeClass === "medium";
  const [ownDrawerOpen, setOwnDrawerOpen] = useState(false);
  const drawerOpen = drawerCapable && (p.drawerOpen ?? ownDrawerOpen);
  const latestDrawer = useRef(p.onDrawerOpenChange);
  latestDrawer.current = p.onDrawerOpenChange;
  const controlledDrawer = p.drawerOpen !== undefined;
  const setDrawerOpen = useCallback(
    (open: boolean) => {
      if (!controlledDrawer) setOwnDrawerOpen(open);
      latestDrawer.current?.(open);
    },
    [controlledDrawer],
  );

  // A route change (another nav item or conversation becomes current) closes the sheet.
  const route = `${p.activeNav}|${p.conversations?.activeId ?? ""}`;
  const lastRoute = useRef(route);
  useEffect(() => {
    if (lastRoute.current === route) return;
    lastRoute.current = route;
    setSheetOpen(false);
    setDrawerOpen(false);
  }, [route, setDrawerOpen]);
  // The sheet belongs to the rail: leaving it (another class, the sidebar expanded) closes it.
  useEffect(() => {
    if (mode !== "rail") setSheetOpen(false);
  }, [mode]);
  // The drawer belongs to the medium rail: leaving the class closes it.
  useEffect(() => {
    if (!drawerCapable && (p.drawerOpen ?? ownDrawerOpen)) setDrawerOpen(false);
  }, [drawerCapable, p.drawerOpen, ownDrawerOpen, setDrawerOpen]);

  const hasSessions = p.context.kind === "work" && p.conversations !== undefined;
  const sessions = hasSessions
    ? { open: sheetOpen, onToggle: () => setSheetOpen((v) => !v) }
    : undefined;

  const sheet =
    sessions !== undefined && mode === "rail" && !responsive ? (
      <RD.Root open={sheetOpen} onOpenChange={setSheetOpen} modal={false}>
        <RD.Portal>
          <SheetLayer p={p} onClose={() => setSheetOpen(false)} />
        </RD.Portal>
      </RD.Root>
    ) : null;

  const drawer =
    drawerCapable && mode === "rail" && !responsive ? (
      <RD.Root open={drawerOpen} onOpenChange={setDrawerOpen}>
        <RD.Portal>
          <DrawerLayer p={p} onClose={() => setDrawerOpen(false)} />
        </RD.Portal>
      </RD.Root>
    ) : null;

  // Fixed slots (full, rail), so the panel that stays keeps its state after hydration.
  return (
    <>
      {responsive || mode === "full" ? (
        <SidebarPanel p={p} variant="full" responsive={responsive} />
      ) : null}
      {responsive || mode === "rail" ? (
        <SidebarPanel
          p={p}
          variant="rail"
          responsive={responsive}
          mediumRail={mediumRail}
          sessions={sessions}
          drawer={
            drawerCapable || responsive
              ? { open: drawerOpen, onToggle: () => setDrawerOpen(!drawerOpen) }
              : undefined
          }
        />
      ) : null}
      {sheet}
      {drawer}
    </>
  );
}

/**
 * The medium rail's drawer (spec §6.13, maintainer decision 2026-11-21): the full sidebar over the
 * content from the start edge, over a scrim (the content is not pushed). Inside a desktop shell it
 * starts below the top band, so the band and the window controls stay uncovered. Focus is trapped
 * in it; Esc, the scrim, the sidebar toggle (the rail's, the band's, or the drawer's own) and a
 * choice of a page or a conversation close it.
 */
function DrawerLayer({ p, onClose }: { p: SidebarProps; onClose(): void }) {
  const t = useDesignT();
  const focusReturn = useFocusReturn();
  const panel = useRef<HTMLDivElement | null>(null);
  const drag = useDragDismiss({
    axis: "x",
    size: () => panel.current?.offsetWidth ?? 0,
    onDismiss: onClose,
    direction: -1,
  });
  return (
    <div className="cb-sidebar-layer" data-drawer="true">
      <RD.Overlay className="cb-sidebar-scrim" data-part="sidebar-drawer-scrim" />
      <RD.Content
        ref={panel}
        className="cb-sidebar-sheet"
        data-part="sidebar-drawer"
        aria-describedby={undefined}
        {...drag.handleProps}
        {...drag.panelProps}
        onOpenAutoFocus={focusReturn.capture}
        onCloseAutoFocus={focusReturn.restore}
        onPointerDownOutside={(e) => {
          // A sidebar toggle outside the drawer (the band's) toggles it itself.
          const target = e.target as HTMLElement | null;
          if (target?.closest('[data-part="drawer-toggle"], [data-part="top-row-drawer-toggle"]'))
            e.preventDefault();
        }}
        onEscapeKeyDown={(e) => {
          const target = e.target as HTMLElement | null;
          if (target?.closest('[data-part="rename"], [data-part="filter"]')) e.preventDefault();
        }}
        onClick={(e: MouseEvent<HTMLElement>) => {
          if ((e.target as HTMLElement).closest("a[href]")) onClose();
        }}
      >
        <RD.Title className="cb-sr-only">{t("shell.nav")}</RD.Title>
        <SidebarPanel p={{ ...p, collapsed: false }} variant="full" inDrawer={onClose} />
      </RD.Content>
    </div>
  );
}

/**
 * The rail's Conversations sheet (spec §6.13): the conversation section over the content from the
 * rail's edge, `layout.sidebar` wide, with no scrim. Esc, the close button, a choice of a
 * conversation and a click outside dismiss it.
 */
function SheetLayer({ p, onClose }: { p: SidebarProps; onClose(): void }) {
  const t = useDesignT();
  const focusReturn = useFocusReturn();
  const panel = useRef<HTMLDivElement | null>(null);
  // A drag toward the rail dismisses it (spec §6.7, §6.13).
  const drag = useDragDismiss({
    axis: "x",
    size: () => panel.current?.offsetWidth ?? 0,
    onDismiss: onClose,
    direction: -1,
  });
  const conversations = p.conversations;
  if (conversations === undefined) return null;
  return (
    <div className="cb-sidebar-layer" data-sheet="true">
      <RD.Content
        ref={panel}
        className="cb-sidebar-sheet"
        data-part="conversations-sheet"
        aria-describedby={undefined}
        {...drag.handleProps}
        {...drag.panelProps}
        onOpenAutoFocus={focusReturn.capture}
        onCloseAutoFocus={focusReturn.restore}
        onInteractOutside={(e) => {
          // The rail's Conversations button toggles the sheet itself.
          if ((e.target as HTMLElement | null)?.closest('[data-part="conversations-button"]'))
            e.preventDefault();
        }}
        onEscapeKeyDown={(e) => {
          const target = e.target as HTMLElement | null;
          if (target?.closest('[data-part="rename"], [data-part="filter"]')) e.preventDefault();
        }}
        onClick={(e: MouseEvent<HTMLElement>) => {
          if ((e.target as HTMLElement).closest("a[href]")) onClose();
        }}
      >
        <div className="cb-sidebar" data-mode="full" data-variant="sheet">
          <div className="cb-sidebar-top" data-part="sheet-head">
            <RD.Title className="cb-sidebar-sheet-title">{t("sidebar.conversations")}</RD.Title>
            <IconButton label={t("sidebar.close")} icon={<Icon name="x" />} onClick={onClose} />
          </div>
          <Conversations c={conversations} newHref={p.newConversation?.href ?? "/"} />
        </div>
      </RD.Content>
    </div>
  );
}

function SidebarPanel({
  p,
  variant,
  responsive,
  mediumRail,
  sessions,
  drawer,
  inDrawer,
}: {
  p: SidebarProps;
  variant: Variant;
  /** The medium rail's sidebar toggle (opens the drawer); before hydration drawn for medium. */
  drawer?: { open: boolean; onToggle(): void } | undefined;
  /** The full sidebar drawn in the medium rail's drawer: its toggle closes the drawer. */
  inDrawer?: () => void;
  /** Drawn before hydration next to the other variant; CSS media queries pick one. */
  responsive?: boolean;
  /** The rail of the medium class: no expand button. */
  mediumRail?: boolean;
  /** The rail's Conversations button (work context with conversations). */
  sessions?: { open: boolean; onToggle(): void } | undefined;
}) {
  const t = useDesignT();
  const rail = variant === "rail";
  const ctx = p.context;
  const middle = (
    <>
      {ctx.kind === "admin" ? (
        <AdminBlock back={ctx.back} rail={rail} />
      ) : ctx.org ? (
        ctx.org.settingsHref !== undefined ? (
          <OrgBlock
            org={ctx.org}
            settingsHref={ctx.org.settingsHref}
            current={p.activeNav === "settings"}
            rail={rail}
          />
        ) : (
          <OrgSwitcher org={ctx.org} rail={rail} />
        )
      ) : null}
      {ctx.kind === "setup" ? (
        <SetupNav p={p} ctx={ctx} rail={rail} />
      ) : (
        <SidebarNav p={p} rail={rail} sessions={rail ? sessions : undefined} />
      )}
      {ctx.kind === "work" && !rail && p.conversations ? (
        <>
          {/* a native strip's pill holds the recents (interaction model §10.5): hidden with the
              strip, the filler then keeps the account at the foot */}
          <div className="cb-sidebar-recents" data-nav-pill="">
            <Conversations c={p.conversations} newHref={p.newConversation?.href ?? "/"} />
          </div>
          <div className="cb-sidebar-fill" data-native-fill="" />
        </>
      ) : (
        <div className="cb-sidebar-fill" />
      )}
    </>
  );
  return (
    <aside
      className="cb-sidebar"
      data-part="sidebar"
      data-cap-part="sidebar"
      data-mode={rail ? "rail" : "full"}
      data-context={ctx.kind}
      data-collapsed={p.collapsed ? "true" : undefined}
      data-responsive={responsive ? "true" : undefined}
      data-variant={inDrawer ? "drawer" : undefined}
    >
      <div className="cb-sidebar-top" data-part="brand-row" data-cap-part="sidebar.brand">
        {ctx.kind === "work" ? <span data-part="org-style-accent" aria-hidden="true" /> : null}
        {p.brand ? (
          p.brand({ collapsed: rail, panel: rail ? "rail" : "full" })
        ) : (
          <Logo scale={2} wordmark={!rail} />
        )}
        {rail ? null : <DragFill />}
        {rail ? null : (
          <span className="cb-sidebar-top-tools">
            {ctx.kind === "work" ? <BrandTools p={p} rail={false} /> : null}
            {inDrawer ? (
              <IconButton
                label={t("sidebar.hide")}
                icon={<Icon name="panel-left" />}
                part="drawer-close"
                onClick={inDrawer}
              />
            ) : variant === "full" && p.onCollapsedChange ? (
              <IconButton
                label={t("shell.railCollapse")}
                title={`${t("shell.railCollapse")} ${COLLAPSE_SHORTCUT}`}
                icon={<Icon name="panel-left" />}
                part="collapse-toggle"
                onClick={() => p.onCollapsedChange?.(true)}
              />
            ) : null}
          </span>
        )}
      </div>
      {rail ? (
        <div className="cb-sidebar-rail-tools">
          {drawer && (responsive || mediumRail) ? (
            // The medium rail's sidebar toggle: opens the full sidebar as a drawer (before
            // hydration drawn beside the expand button, CSS keeps the one for the width).
            <Tooltip content={`${t("sidebar.show")} ${COLLAPSE_SHORTCUT}`}>
              <IconButton
                label={t("sidebar.show")}
                icon={<Icon name="panel-left" />}
                part="drawer-toggle"
                aria-expanded={drawer.open}
                aria-haspopup="dialog"
                data-rail-for={responsive ? "medium" : undefined}
                onClick={drawer.onToggle}
              />
            </Tooltip>
          ) : null}
          {mediumRail && !responsive ? null : (
            <Tooltip content={`${t("sidebar.expand")} ${COLLAPSE_SHORTCUT}`}>
              <IconButton
                label={t("sidebar.expand")}
                icon={<Icon name="panel-left" />}
                part="expand-toggle"
                data-rail-for={responsive ? "expanded" : undefined}
                onClick={() => p.onCollapsedChange?.(false)}
              />
            </Tooltip>
          )}
          {ctx.kind === "work" ? <BrandTools p={p} rail /> : null}
        </div>
      ) : null}
      {middle}
      {ctx.kind === "work" && !inDrawer && p.onboardingChecklist ? (
        <OnboardingChecklistPopover data={p.onboardingChecklist} rail={rail} />
      ) : null}
      {ctx.kind !== "admin" && ctx.adminHref !== undefined ? (
        <AdminEntry href={ctx.adminHref} rail={rail} />
      ) : null}
      <Account
        account={withNativeMore(rail ? withTheme(p.account, p.theme) : p.account, p, t)}
        rail={rail}
        trailing={p.theme && !rail ? <ThemeToggle {...p.theme} /> : null}
      />
    </aside>
  );
}

/**
 * Search (opens the command palette) and the inbox (a link with a count badge while something is
 * pending): icon buttons in the brand row, rail icons at the top of the rail (web order §2.1).
 */
function BrandTools({ p, rail }: { p: SidebarProps; rail: boolean }) {
  const t = useDesignT();
  const Link = useDesignLink();
  const ctx = p.context;
  const inbox = ctx.kind === "work" ? ctx.inbox : undefined;
  const search = `${t("shell.searchShort")} ⌘K`;
  const tip = (key: string, label: string, node: ReactElement) =>
    rail ? (
      <RailTip label={label} open={p.railTooltip === key}>
        {node}
      </RailTip>
    ) : (
      // In the brand row the native title is the tooltip.
      node
    );
  const pending = inbox && (inbox.count ?? 0) > 0 ? countText(inbox) : null;
  const inboxLabel = t("sidebar.inbox");
  const inboxName =
    pending === null
      ? inboxLabel
      : t("shell.navCount").replace("{label}", inboxLabel).replace("{n}", pending);
  return (
    <>
      {tip(
        "search",
        search,
        <IconButton
          label={search}
          icon={<Icon name="search" />}
          part="search"
          data-nav-pill=""
          onClick={p.onOpenCommands}
        />,
      )}
      {inbox
        ? tip(
            "inbox",
            inboxLabel,
            <Link
              href={inbox.href}
              className="cb-btn cb-icon-btn cb-sidebar-inbox"
              data-part="inbox"
              data-nav-section="inbox"
              data-variant="ghost"
              data-density="default"
              aria-label={inboxName}
              title={inboxName}
              {...(p.activeNav === "inbox" ? { "aria-current": "page" as const } : {})}
            >
              <Icon name="inbox" />
              {pending === null ? null : (
                <span className="cb-sidebar-badge" data-part="inbox-badge" aria-hidden="true">
                  {rail ? railCountText(inbox ?? {}) : pending}
                </span>
              )}
            </Link>,
          )
        : null}
    </>
  );
}

/** A rail control with its label in a Tooltip to the right, past the rail's edge. */
function RailTip({
  label,
  open,
  children,
}: {
  label: string;
  open?: boolean;
  children: ReactElement;
}) {
  return (
    // Beside the rail: past its edge by space.1 (the item is inset by space.2).
    <Tooltip content={label} side="right" sideOffset={SIZES.space[3]} {...(open ? { open } : {})}>
      {children}
    </Tooltip>
  );
}

/**
 * The org switcher: a 40 row on the sidebar's ground with no frame, the initial on `ink` and the
 * org's name (layered shell spec §4); hover shows `hover`.
 */
export function OrgSwitcher({
  org,
  rail,
  onOpen,
}: {
  org: SidebarOrg;
  rail: boolean;
  /** Opens the org list another way than the popover menu (a bottom sheet). */
  onOpen?: () => void;
}) {
  const t = useDesignT();
  const label = t("sidebar.orgSwitch").replace("{org}", org.name);
  const initial = (
    <span
      className="cb-sidebar-org-initial"
      data-part="org-initial"
      data-cap-part="org-avatar"
      aria-hidden="true"
    >
      {org.initial}
    </span>
  );
  const content = rail ? (
    initial
  ) : (
    <>
      {initial}
      <span className="cb-sidebar-org-text">
        <span className="cb-sidebar-org-name">{org.name}</span>
      </span>
      {org.menu.length > 0 ? <Icon name="chevrons-up-down" size={14} /> : null}
    </>
  );
  if (onOpen !== undefined && org.menu.length > 0) {
    return (
      <button
        type="button"
        className="cb-sidebar-org"
        data-part="org-switcher"
        aria-label={label}
        aria-haspopup="dialog"
        title={org.name}
        onClick={onOpen}
      >
        {content}
      </button>
    );
  }
  if (org.menu.length === 0) {
    return (
      <div className="cb-sidebar-org" data-part="org-switcher" data-static="true" title={org.name}>
        {content}
      </div>
    );
  }
  const button = (
    <button
      type="button"
      className="cb-sidebar-org"
      data-part="org-switcher"
      aria-label={label}
      // A menu trigger takes no Tooltip: in the rail the name is its title.
      title={org.name}
    >
      {content}
    </button>
  );
  return <Menu items={org.menu} trigger={button} />;
}

/**
 * The org switcher with the org settings' gear (workspace nav spec, item #54): the full sidebar
 * draws one row, the switcher then the gear; the rail keeps the initial with the gear under it,
 * as the admin block keeps its back button.
 */
function OrgBlock({
  org,
  settingsHref,
  current,
  rail,
}: {
  org: SidebarOrg;
  settingsHref: string;
  current: boolean;
  rail: boolean;
}) {
  const t = useDesignT();
  const Link = useDesignLink();
  const label = t("sidebar.orgSettings");
  const gear = (
    <Link
      href={settingsHref}
      className={rail ? "cb-sidebar-back" : "cb-btn cb-icon-btn cb-sidebar-org-settings"}
      data-part="org-settings"
      data-desktop-only=""
      {...(rail ? {} : { "data-variant": "ghost", "data-density": "dense" })}
      aria-label={label}
      title={label}
      {...(current ? { "aria-current": "page" as const } : {})}
    >
      <Icon name="settings" size={rail ? 14 : 16} />
      <LinkPendingMark />
    </Link>
  );
  if (!rail) {
    return (
      <div className="cb-sidebar-org-row">
        <OrgSwitcher org={org} rail={false} />
        {gear}
      </div>
    );
  }
  return (
    <div className="cb-sidebar-context">
      <OrgSwitcher org={org} rail />
      <RailTip label={label}>{gear}</RailTip>
    </div>
  );
}

/**
 * The admin context's block (layered shell spec §4): static, the shield in the accent tint. The
 * full sidebar draws one row: the shield, the Admin console label and the way back to the
 * workspace as a dense link at its end. The rail keeps the shield, with the back button under it.
 */
function AdminBlock({
  back,
  rail,
}: {
  back: { href: string; slug: string | null };
  rail: boolean;
}) {
  const t = useDesignT();
  const Link = useDesignLink();
  const backLabel = back.slug === null ? t("sidebar.back") : `${t("sidebar.back")} ~/${back.slug}`;
  const shield = (
    <span className="cb-sidebar-org-initial" data-tone="accent" aria-hidden="true">
      <Icon name="admin" size={14} />
    </span>
  );
  if (!rail) {
    return (
      <div className="cb-sidebar-org" data-part="context-block" data-static="true">
        {shield}
        <span className="cb-sidebar-org-text">
          <span className="cb-sidebar-org-name">{t("sidebar.admin")}</span>
        </span>
        <Link
          href={back.href}
          className="cb-sidebar-admin-back"
          data-part="back"
          aria-label={backLabel}
          title={backLabel}
        >
          <Icon name="arrow-left" size={14} />
          <span>{t("sidebar.back")}</span>
          <LinkPendingMark />
        </Link>
      </div>
    );
  }
  return (
    <div className="cb-sidebar-context">
      <div className="cb-sidebar-org" data-part="context-block" data-static="true">
        {shield}
        <span className="cb-sr-only">{t("sidebar.admin")}</span>
      </div>
      <RailTip label={backLabel}>
        <Link href={back.href} className="cb-sidebar-back" data-part="back" aria-label={backLabel}>
          <Icon name="arrow-left" size={14} />
          <LinkPendingMark />
        </Link>
      </RailTip>
    </div>
  );
}

/** The work context's way into the admin console, above the account row. */
function AdminEntry({ href, rail }: { href: string; rail: boolean }) {
  const t = useDesignT();
  const Link = useDesignLink();
  const label = t("sidebar.admin");
  const link = (
    <Link
      href={href}
      className="cb-sidebar-item"
      data-part="admin-entry"
      data-desktop-only=""
      {...(rail ? { "aria-label": label } : {})}
    >
      <Icon name="admin" />
      {rail ? null : (
        <>
          <span className="cb-sidebar-label">{label}</span>
          <Icon name="arrow-up-right" size={14} />
        </>
      )}
      <LinkPendingMark />
    </Link>
  );
  return (
    <div className="cb-sidebar-admin">{rail ? <RailTip label={label}>{link}</RailTip> : link}</div>
  );
}

/** The nav items; More opens a flyout beside the sidebar or the rail. */
function SidebarNav({
  p,
  rail,
  sessions,
}: {
  p: SidebarProps;
  rail: boolean;
  /** The rail's Conversations button: toggles the side sheet. */
  sessions?: { open: boolean; onToggle(): void } | undefined;
}) {
  const t = useDesignT();
  const Link = useDesignLink();
  const ctx = p.context;
  const work = ctx.kind === "work";
  const groups = ctx.kind === "admin" ? ctx.groups.filter((g) => g.items.length > 0) : [];
  const primary = work
    ? [...ctx.primary, ...(ctx.primaryExtensions ?? [])]
    : groups.flatMap((g) => g.items);
  const more = work ? ctx.more : [];
  const moreExtensions = work ? (ctx.moreExtensions ?? []) : [];
  const hasMore = work && more.length + moreExtensions.length > 0;
  const activeInMore = [...more, ...moreExtensions].some((n) => n.id === p.activeNav);
  const [moreOpen, setMoreOpen] = useState(p.moreOpen ?? false);
  const newHref = work ? p.newConversation?.href : undefined;
  const keys = [
    ...(newHref !== undefined ? ["new"] : []),
    ...(sessions ? ["conversations"] : []),
    ...primary.map((n) => n.id),
    ...(hasMore ? ["more"] : []),
  ];
  const roving = useRoving(p.activeNav === "" ? undefined : p.activeNav);
  const tip = (key: string, label: string, node: ReactElement) =>
    rail ? (
      <RailTip key={key} label={label} open={p.railTooltip === key}>
        {node}
      </RailTip>
    ) : (
      node
    );
  const item = (
    key: string,
    n: {
      label: string;
      href: string;
      icon: IconName;
      count?: number;
      countMore?: boolean;
      desktopOnly?: boolean;
    },
    part: "nav-item" | "new-conversation" = "nav-item",
  ) => {
    const count = n.count ? countText(n) : null;
    const name =
      count === null
        ? undefined
        : t("shell.navCount").replace("{label}", n.label).replace("{n}", count);
    const link = (
      <Link
        key={key}
        href={n.href}
        className="cb-sidebar-item"
        data-part={part}
        data-cap-part="sidebar.item"
        data-rove={key}
        data-desktop-only={n.desktopOnly ? "" : undefined}
        {...(work && part === "nav-item" ? navSectionAttrs(key) : {})}
        {...(part === "new-conversation" ? { "data-nav-pill": "" } : {})}
        tabIndex={roving.tabIndexOf(key, keys)}
        {...(key === p.activeNav ? { "aria-current": "page" as const } : {})}
        {...(rail ? { "aria-label": name ?? n.label } : name ? { "aria-label": name } : {})}
      >
        <Icon name={n.icon} size={16} />
        {rail ? null : <span className="cb-sidebar-label">{n.label}</span>}
        {count === null ? null : rail ? (
          <span className="cb-sidebar-badge" data-part="rail-badge" aria-hidden="true">
            {railCountText(n)}
          </span>
        ) : (
          <span className="cb-sidebar-count" data-part="nav-count" aria-hidden="true">
            {count}
          </span>
        )}
        <LinkPendingMark />
      </Link>
    );
    return tip(key, n.label, link);
  };
  const moreLabel = t("sidebar.moreGroup");
  const toMenu = (n: SidebarNavItem): MenuItem => ({
    label: n.label,
    href: n.href,
    icon: n.icon,
    ...(n.desktopOnly ? { desktopOnly: true } : {}),
    ...(n.id === p.activeNav ? { current: true } : {}),
  });
  // the org's plugin pages first, one separator, then the built-in items (maintainer decision
  // 2026-11-29, option B)
  const moreItems: MenuItem[] = [
    ...moreExtensions.map(toMenu),
    ...(more.length > 0 && moreExtensions.length > 0 ? ["separator" as const] : []),
    ...more.map(toMenu),
  ];
  // 更多 opens a flyout to the right of the sidebar (Enter / Space / → open it, Escape closes it
  // and returns focus); it is active while the current page is one of its items.
  const moreTrigger = (
    <button
      type="button"
      className="cb-sidebar-item"
      data-part="more-toggle"
      data-nav-other=""
      data-rove="more"
      data-active={activeInMore ? "true" : undefined}
      tabIndex={roving.tabIndexOf("more", keys)}
      onKeyDown={(e) => {
        if (e.key === "ArrowRight") {
          e.preventDefault();
          setMoreOpen(true);
        } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          // ↑ / ↓ belong to the nav's roving focus (it handles the bubbling event); prevented
          // here so the Radix trigger does not open the flyout as well.
          e.preventDefault();
        }
      }}
      {...(rail ? { "aria-label": moreLabel, title: moreLabel } : {})}
    >
      <Icon name="more-horizontal" />
      {rail ? null : (
        <>
          <span className="cb-sidebar-label">{moreLabel}</span>
          <Icon name="chevron-right" size={12} />
        </>
      )}
    </button>
  );
  return (
    <nav
      className="cb-sidebar-nav"
      aria-label={t("shell.nav")}
      onKeyDown={roving.onKeyDown}
      onFocus={roving.onFocus}
    >
      {newHref !== undefined
        ? item("new", { label: t("sidebar.new"), href: newHref, icon: "plus" }, "new-conversation")
        : null}
      {sessions ? (
        <RailTip label={t("sidebar.conversations")}>
          <button
            type="button"
            className="cb-sidebar-item"
            data-part="conversations-button"
            data-nav-pill=""
            data-rove="conversations"
            tabIndex={roving.tabIndexOf("conversations", keys)}
            aria-label={t("sidebar.conversations")}
            aria-expanded={sessions.open}
            aria-haspopup="dialog"
            onClick={sessions.onToggle}
          >
            <Icon name="chats" size={16} />
          </button>
        </RailTip>
      ) : null}
      {ctx.kind === "admin"
        ? groups.map((g, at) =>
            rail ? (
              <Fragment key={g.id}>
                {at > 0 ? (
                  <span
                    className="cb-sidebar-nav-divider"
                    data-part="nav-group-divider"
                    aria-hidden="true"
                  />
                ) : null}
                {g.items.map((n) => item(n.id, n))}
              </Fragment>
            ) : (
              <NavGroup key={g.id} label={g.label}>
                {g.items.map((n) => item(n.id, n))}
              </NavGroup>
            ),
          )
        : primary.map((n) => item(n.id, n))}
      {hasMore ? (
        <Menu
          key="more"
          items={moreItems}
          side="right"
          sideOffset={SIZES.space[3]}
          label={moreLabel}
          open={moreOpen}
          onOpenChange={setMoreOpen}
          // Drawn open for the reference set: it must not lock the rest of the page.
          {...(p.moreOpen ? { modal: false } : {})}
          trigger={moreTrigger}
        />
      ) : null}
    </nav>
  );
}

/** A labelled group of navigation items (the admin context's groups in the full sidebar). */
function NavGroup({ label, children }: { label: string; children: ReactNode }) {
  const id = `cb-nav-group-${useId().replace(/[^\w-]/g, "")}`;
  return (
    // biome-ignore lint/a11y/useSemanticElements: a fieldset is a form control group
    <div className="cb-sidebar-nav-group" role="group" aria-labelledby={id}>
      <span className="cb-sidebar-nav-group-label" data-part="nav-group-label" id={id}>
        {label}
      </span>
      {children}
    </div>
  );
}

const STEP_MARK: Record<SetupStep["state"], IconName> = {
  done: "check",
  todo: "circle",
  waiting: "clock",
};

/**
 * The setup context's navigation (web-SSR spec §4): the setup home, the required steps, then the
 * "可以稍后再做" label and the optional steps. Each step carries its state mark; a waiting step is
 * not a link (it stays focusable, `aria-disabled`, so its reason can be read). In the rail the
 * label, the state and the reason move into the tooltip and the label becomes a divider.
 */
function SetupNav({
  p,
  ctx,
  rail,
}: {
  p: SidebarProps;
  ctx: Extract<SidebarContext, { kind: "setup" }>;
  rail: boolean;
}) {
  const t = useDesignT();
  const Link = useDesignLink();
  const groupId = `cb-setup-later-${useId().replace(/[^\w-]/g, "")}`;
  const required = ctx.steps.filter((s) => !s.optional);
  const optional = ctx.steps.filter((s) => s.optional);
  const keys = ["home", ...required.map((s) => s.id), ...optional.map((s) => s.id)];
  const roving = useRoving(p.activeNav === "" ? undefined : p.activeNav);
  const tip = (key: string, label: string, node: ReactElement) =>
    rail ? (
      <RailTip key={key} label={label} open={p.railTooltip === key}>
        {node}
      </RailTip>
    ) : (
      node
    );
  const stateText = (s: SetupStep) =>
    s.state === "waiting"
      ? (s.reason ?? t("sidebar.stepWaiting"))
      : t(s.state === "done" ? "sidebar.stepDone" : "sidebar.stepTodo");
  const step = (s: SetupStep) => {
    const name = t("sidebar.stepName").replace("{label}", s.label).replace("{state}", stateText(s));
    const reason = !rail && s.state === "waiting" && s.reason ? s.reason : null;
    const common = {
      className: "cb-sidebar-item",
      "data-part": "step-item",
      "data-rove": s.id,
      "data-state": s.state,
      "aria-label": name,
      ...(s.optional ? { "data-optional": "true" } : {}),
    };
    const body = (
      <>
        <span className="cb-sidebar-step-mark" data-part="step-mark" data-state={s.state}>
          <Icon
            name={s.state === "todo" ? (s.icon ?? STEP_MARK.todo) : STEP_MARK[s.state]}
            size={16}
          />
        </span>
        {rail ? null : reason !== null ? (
          <span className="cb-sidebar-step-text">
            <span className="cb-sidebar-label">{s.label}</span>
            <span className="cb-sidebar-step-reason" data-part="step-reason">
              {reason}
            </span>
          </span>
        ) : (
          <span className="cb-sidebar-label">{s.label}</span>
        )}
      </>
    );
    const node =
      s.state === "waiting" || s.href === undefined ? (
        // Not a link: nothing to do here yet (the reason says who acts). A disabled link that stays
        // a roving stop, so its name and reason can be read; an <a> without href has no link role.
        // biome-ignore lint/a11y/useSemanticElements: a disabled link has no href, so no <a>
        <span
          key={s.id}
          {...common}
          tabIndex={roving.tabIndexOf(s.id, keys)}
          role="link"
          aria-disabled="true"
          data-reason={reason !== null ? "true" : undefined}
        >
          {body}
        </span>
      ) : (
        <Link
          key={s.id}
          href={s.href}
          {...common}
          tabIndex={roving.tabIndexOf(s.id, keys)}
          {...(s.id === p.activeNav ? { "aria-current": "page" as const } : {})}
        >
          {body}
          <LinkPendingMark />
        </Link>
      );
    return tip(s.id, name, node);
  };
  const homeLabel = t("sidebar.setupHome");
  const home = (
    <Link
      key="home"
      href={ctx.home.href}
      className="cb-sidebar-item"
      data-part="nav-item"
      data-cap-part="sidebar.item"
      data-rove="home"
      tabIndex={roving.tabIndexOf("home", keys)}
      {...(p.activeNav === "home" ? { "aria-current": "page" as const } : {})}
      {...(rail ? { "aria-label": homeLabel } : {})}
    >
      <Icon name="diamond" size={16} />
      {rail ? null : <span className="cb-sidebar-label">{homeLabel}</span>}
      <LinkPendingMark />
    </Link>
  );
  return (
    <nav
      className="cb-sidebar-nav"
      aria-label={t("shell.nav")}
      onKeyDown={roving.onKeyDown}
      onFocus={roving.onFocus}
    >
      {tip("home", homeLabel, home)}
      {required.map(step)}
      {optional.length > 0 ? (
        rail ? (
          <>
            <span className="cb-sidebar-step-divider" data-part="step-divider" aria-hidden="true" />
            {optional.map(step)}
          </>
        ) : (
          // biome-ignore lint/a11y/useSemanticElements: a fieldset is a form control group
          <div className="cb-sidebar-step-group" role="group" aria-labelledby={groupId}>
            <span className="cb-sidebar-step-group-label" data-part="step-group-label" id={groupId}>
              {t("sidebar.setupLater")}
            </span>
            {optional.map(step)}
          </div>
        )
      ) : null}
    </nav>
  );
}

/** The drawer ids of the strip's sections (`nav@1` ids mapped back to the drawer's). */
const NATIVE_DRAWER_SECTIONS: readonly string[] = NATIVE_SECTION_ORDER.map(drawerIdOfNative);

/**
 * A native strip's marks (mobile layout spec §4.3): a section entry (Agents, Automations) carries
 * `data-nav-section`, every other navigation entry `data-nav-other`; both are hidden while the
 * strip shows (`[data-native-nav]`), when the sections come from the strip. Search, New
 * conversation and the recents carry `data-nav-pill`: the strip's pill holds them too
 * (interaction model §10.5), so they are hidden with it.
 */
function navSectionAttrs(id: string): Record<string, string> {
  return NATIVE_DRAWER_SECTIONS.includes(id)
    ? { "data-nav-section": id }
    : { "data-nav-other": "" };
}

/**
 * The work context's account menu while a native strip shows (mobile layout spec §4.3): its first
 * item is More with the navigation entries that are not strip sections (Skills, Connectors, Devices, the
 * extension pages). Only then: a hidden menu item would still take the menu's arrow keys.
 */
function withNativeMore(
  account: SidebarProps["account"],
  p: SidebarProps,
  t: ReturnType<typeof useDesignT>,
): SidebarProps["account"] {
  const ctx = p.context;
  if (p.nativeNav !== true || ctx.kind !== "work" || account.menu.length === 0) return account;
  const sections = NATIVE_DRAWER_SECTIONS;
  const entries = [
    ...[...ctx.primary, ...(ctx.primaryExtensions ?? [])].filter((n) => !sections.includes(n.id)),
    ...ctx.more,
    ...(ctx.moreExtensions ?? []),
  ];
  if (entries.length === 0) return account;
  const more: MenuItem = {
    label: t("sidebar.moreGroup"),
    submenu: entries.map((n) => ({
      label: n.label,
      href: n.href,
      icon: n.icon,
      ...(n.desktopOnly ? { desktopOnly: true } : {}),
      ...(n.id === p.activeNav ? { current: true } : {}),
    })),
  };
  return { ...account, menu: [more, ...account.menu] };
}

/** The rail's account menu: the theme switch as its first item. */
function withTheme(
  account: SidebarProps["account"],
  theme: PreferenceBarProps["theme"] | undefined,
): SidebarProps["account"] {
  if (!theme || account.menu.length === 0) return account;
  const item: MenuItem =
    theme.value === "dark"
      ? { label: `${theme.label}: ${theme.lightLabel}`, onSelect: () => theme.onChange("light") }
      : { label: `${theme.label}: ${theme.darkLabel}`, onSelect: () => theme.onChange("dark") };
  return { ...account, menu: [item, "separator", ...account.menu] };
}

function Account({
  account,
  rail,
  trailing,
}: {
  account: SidebarProps["account"];
  rail: boolean;
  trailing?: ReactNode;
}) {
  const t = useDesignT();
  const [menuOpen, setMenuOpen] = useState(account.menuOpen ?? false);
  const text = account.name;
  const status = account.status;
  // The system status (only when not ok): a dot on the row, its text in the row's name and at the
  // top of the menu.
  const dot = status ? (
    <span
      className="cb-sidebar-dot"
      data-part="account-status-dot"
      data-tone={status.tone}
      aria-hidden="true"
    />
  ) : null;
  const content = (
    <>
      <Avatar
        shape="circle"
        size={24}
        name={account.name}
        value={account.avatarUrl ? { kind: "image", src: account.avatarUrl } : null}
      />
      {rail ? null : <span className="cb-sidebar-label">{text}</span>}
      {dot}
      {/* the static row has no aria-label: the status joins its accessible text */}
      {status && account.menu.length === 0 ? (
        <span className="cb-sr-only"> · {status.text}</span>
      ) : null}
    </>
  );
  // Without menu items (the session is loading) nothing opens, so it is not a button.
  if (account.menu.length === 0) {
    return (
      <div className="cb-sidebar-foot">
        <span
          className="cb-sidebar-account"
          data-part="account"
          data-static="true"
          title={status ? `${text} · ${status.text}` : text}
        >
          {content}
        </span>
        {trailing}
      </div>
    );
  }
  return (
    <div className="cb-sidebar-foot">
      <Menu
        items={account.menu}
        head={
          status ? (
            <>
              <span className="cb-sidebar-dot" data-tone={status.tone} aria-hidden="true" />
              {status.text}
            </>
          ) : undefined
        }
        foot={account.footnote ? account.footnote : undefined}
        open={menuOpen}
        onOpenChange={setMenuOpen}
        // Drawn open for the reference set: it neither locks the page nor takes the focus (the
        // sidebar page's checks expect the open More menu to hold it).
        {...(account.menuOpen ? { modal: false, autoFocus: false } : {})}
        trigger={
          <button
            type="button"
            className="cb-sidebar-account"
            data-part="account"
            aria-label={`${t("shell.account")}: ${text}${status ? ` · ${status.text}` : ""}`}
            title={text}
          >
            {content}
          </button>
        }
      />
      {trailing}
    </div>
  );
}
