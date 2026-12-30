import * as RD from "@radix-ui/react-dialog";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { initialOf } from "../display/initial";
import { Logo } from "../display/logo";
import { Icon } from "../icons/icon";
import type { IconName } from "../icons/paths";
import { Menu } from "../overlays/index";
import { LinkPendingMark, useDesignLink, useDesignT } from "../provider";
import { DragFill } from "./drag-fill";
import { OnboardingChecklistPopover } from "./onboarding-checklist";
import { ThemeToggle } from "./preference-bar";
import { Account, withNativeMore, withTheme } from "./sidebar/account";
import { BrandRowTools, RailTools } from "./sidebar/brand-tools";
import { AdminBlock, AdminEntry, OrgBlock } from "./sidebar/context-blocks";
import { DrawerLayer, SheetLayer } from "./sidebar/layers";
import {
  AdminNavGroups,
  MoreMenu,
  RailConversationsButton,
  SetupOptionalSection,
  SetupStepRow,
} from "./sidebar/nav-parts";
import { RailTip } from "./sidebar/rail-tip";
import {
  COLLAPSE_SHORTCUT,
  countText,
  navSectionAttrs,
  railCountText,
  type SetupStep,
  type SidebarAccount,
  type SidebarBrandVariant,
  type SidebarContext,
  type SidebarNavGroup,
  type SidebarNavItem,
  type SidebarOrg,
  type SidebarProps,
  type SidebarToggle,
  type SidebarVariant,
  sidebarModeOf,
  useSidebarWidthMode,
} from "./sidebar/types";
import { followWorkspaceFocus } from "./sidebar/work-scroll";
import { Conversations, useRoving } from "./sidebar-conversations";
import { useSizeClass } from "./size-class";
import { useHydrated } from "./use-media-query";

export {
  type SidebarActivity,
  type SidebarConversation,
  type SidebarConversations,
  type SidebarFilter,
  type SidebarGroup,
  untitledLabel,
} from "./sidebar-conversations";
export {
  COLLAPSE_SHORTCUT,
  initialOf,
  type SetupStep,
  type SidebarAccount,
  type SidebarBrandVariant,
  type SidebarContext,
  type SidebarNavGroup,
  type SidebarNavItem,
  type SidebarOrg,
  type SidebarProps,
  sidebarModeOf,
  useSidebarWidthMode,
};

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
  const closeDrawer = () => setDrawerOpen(false);
  const drawerToggle =
    drawerCapable || responsive
      ? { open: drawerOpen, onToggle: () => setDrawerOpen(!drawerOpen) }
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
          <DrawerLayer onClose={closeDrawer}>
            <SidebarPanel p={{ ...p, collapsed: false }} variant="full" inDrawer={closeDrawer} />
          </DrawerLayer>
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
          drawer={drawerToggle}
        />
      ) : null}
      {sheet}
      {drawer}
    </>
  );
}

function SidebarContextHeader({ p, rail }: { p: SidebarProps; rail: boolean }) {
  const ctx = p.context;
  if (ctx.kind === "admin") return <AdminBlock back={ctx.back} rail={rail} />;
  if (!ctx.org) return null;
  if (ctx.org.settingsHref !== undefined) {
    return (
      <OrgBlock
        switcher={<OrgSwitcher org={ctx.org} rail={rail} />}
        settingsHref={ctx.org.settingsHref}
        current={p.activeNav === "settings"}
        rail={rail}
      />
    );
  }
  return <OrgSwitcher org={ctx.org} rail={rail} />;
}

function SidebarBody({
  p,
  rail,
  sessions,
  inDrawer,
  compactDrawer,
}: {
  p: SidebarProps;
  rail: boolean;
  sessions?: SidebarToggle | undefined;
  inDrawer?: (() => void) | undefined;
  compactDrawer?: { checklist: ReactNode } | undefined;
}) {
  const ctx = p.context;
  return (
    <>
      <SidebarContextHeader p={p} rail={rail} />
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
      {ctx.kind === "work" && !inDrawer && p.onboardingChecklist ? (
        <OnboardingChecklistPopover data={p.onboardingChecklist} rail={rail} />
      ) : null}
      {compactDrawer?.checklist}
    </>
  );
}

function WorkspaceMiddle({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (ref.current && typeof ResizeObserver !== "undefined")
      return followWorkspaceFocus(ref.current);
  }, []);
  return (
    <div className="cb-sidebar-work-scroll" ref={ref}>
      {children}
    </div>
  );
}

export function SidebarPanel({
  p,
  variant,
  responsive,
  mediumRail,
  sessions,
  drawer,
  inDrawer,
  compactDrawer,
}: {
  p: SidebarProps;
  variant: SidebarVariant;
  /** The medium rail's sidebar toggle (opens the drawer); before hydration drawn for medium. */
  drawer?: SidebarToggle | undefined;
  inDrawer?: (() => void) | undefined;
  compactDrawer?: { checklist: ReactNode } | undefined;
  responsive?: boolean | undefined;
  mediumRail?: boolean | undefined;
  /** The rail's Conversations button (work context with conversations). */
  sessions?: SidebarToggle | undefined;
}) {
  const t = useDesignT();
  const rail = variant === "rail";
  const ctx = p.context;
  const panelMode = rail ? "rail" : "full";
  const body = (
    <SidebarBody
      p={p}
      rail={rail}
      sessions={sessions}
      inDrawer={inDrawer}
      compactDrawer={compactDrawer}
    />
  );
  let fullBody = body;
  if (compactDrawer) fullBody = <div className="cb-sidebar-scroll">{body}</div>;
  else if (!rail && !inDrawer && ctx.kind === "work") {
    fullBody = <WorkspaceMiddle>{body}</WorkspaceMiddle>;
  }
  const adminEntry =
    ctx.kind !== "admin" && ctx.adminHref !== undefined ? (
      <AdminEntry href={ctx.adminHref} rail={rail} />
    ) : null;
  const account = withNativeMore(rail ? withTheme(p.account, p.theme) : p.account, p, t);
  return (
    <aside
      className="cb-sidebar"
      data-part="sidebar"
      data-cap-part="sidebar"
      data-mode={panelMode}
      data-context={ctx.kind}
      data-collapsed={p.collapsed ? "true" : undefined}
      data-responsive={responsive ? "true" : undefined}
      data-variant={inDrawer ? "drawer" : undefined}
    >
      <div className="cb-sidebar-top" data-part="brand-row" data-cap-part="sidebar.brand">
        {ctx.kind === "work" ? <span data-part="org-style-accent" aria-hidden="true" /> : null}
        {p.brand ? (
          p.brand({ collapsed: rail, panel: panelMode })
        ) : (
          <Logo scale={2} wordmark={!rail} />
        )}
        {rail ? null : <DragFill />}
        {rail ? null : <BrandRowTools p={p} variant={variant} inDrawer={inDrawer} />}
      </div>
      {rail ? (
        <div className="cb-sidebar-rail-scroll">
          <RailTools p={p} responsive={responsive} mediumRail={mediumRail} drawer={drawer} />
          {body}
          {adminEntry}
        </div>
      ) : (
        fullBody
      )}
      <Account
        account={account}
        rail={rail}
        trailing={
          rail ? null : (
            <>
              {adminEntry}
              {p.theme && <ThemeToggle {...p.theme} />}
            </>
          )
        }
      />
    </aside>
  );
}

/**
 * The org switcher sits on the sidebar's ground with no frame, showing the initial on `ink` and the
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

function NavItemCount({
  item,
  count,
  rail,
}: {
  item: { count?: number; countMore?: boolean };
  count: string | null;
  rail: boolean;
}) {
  if (count === null) return null;
  if (rail) {
    return (
      <span className="cb-sidebar-badge" data-part="rail-badge" aria-hidden="true">
        {railCountText(item)}
      </span>
    );
  }
  return (
    <span className="cb-sidebar-count" data-part="nav-count" aria-hidden="true">
      {count}
    </span>
  );
}

function SidebarNavItemLink({
  itemKey,
  item: n,
  part = "nav-item",
  work,
  activeNav,
  rail,
  railTooltip,
  tabIndex,
}: {
  itemKey: string;
  item: {
    label: string;
    href: string;
    icon: IconName;
    count?: number;
    countMore?: boolean;
    desktopOnly?: boolean;
  };
  part?: "nav-item" | "new-conversation";
  work: boolean;
  activeNav: string;
  rail: boolean;
  railTooltip?: string | undefined;
  tabIndex: number;
}) {
  const t = useDesignT();
  const Link = useDesignLink();
  const count = n.count ? countText(n) : null;
  const name =
    count === null
      ? undefined
      : t("shell.navCount").replace("{label}", n.label).replace("{n}", count);
  const ariaLabel = rail ? (name ?? n.label) : name;
  const link = (
    <Link
      href={n.href}
      className="cb-sidebar-item"
      data-part={part}
      data-cap-part="sidebar.item"
      data-rove={itemKey}
      data-desktop-only={n.desktopOnly ? "" : undefined}
      {...(work && part === "nav-item" ? navSectionAttrs(itemKey) : {})}
      {...(part === "new-conversation" ? { "data-nav-pill": "" } : {})}
      tabIndex={tabIndex}
      {...(itemKey === activeNav ? { "aria-current": "page" as const } : {})}
      {...(ariaLabel !== undefined ? { "aria-label": ariaLabel } : {})}
    >
      <Icon name={n.icon} size={16} />
      {rail ? null : <span className="cb-sidebar-label">{n.label}</span>}
      <NavItemCount item={n} count={count} rail={rail} />
      <LinkPendingMark />
    </Link>
  );
  if (!rail) return link;
  return (
    <RailTip label={n.label} open={railTooltip === itemKey}>
      {link}
    </RailTip>
  );
}

function SidebarNav({
  p,
  rail,
  sessions,
}: {
  p: SidebarProps;
  rail: boolean;
  /** The rail's Conversations button: toggles the side sheet. */
  sessions?: SidebarToggle | undefined;
}) {
  const t = useDesignT();
  const ctx = p.context;
  const work = ctx.kind === "work";
  const groups = ctx.kind === "admin" ? ctx.groups.filter((g) => g.items.length > 0) : [];
  const primary = work
    ? [...ctx.primary, ...(ctx.primaryExtensions ?? [])]
    : groups.flatMap((g) => g.items);
  const more = work ? ctx.more : [];
  const moreExtensions = work ? (ctx.moreExtensions ?? []) : [];
  const hasMore = work && more.length + moreExtensions.length > 0;
  const newHref = work ? p.newConversation?.href : undefined;
  const keys = [
    ...(newHref !== undefined ? ["new"] : []),
    ...(sessions ? ["conversations"] : []),
    ...primary.map((n) => n.id),
    ...(hasMore ? ["more"] : []),
  ];
  const roving = useRoving(p.activeNav === "" ? undefined : p.activeNav);
  const renderNavItem = (n: SidebarNavItem) => (
    <SidebarNavItemLink
      key={n.id}
      itemKey={n.id}
      item={n}
      work={work}
      activeNav={p.activeNav}
      rail={rail}
      railTooltip={p.railTooltip}
      tabIndex={roving.tabIndexOf(n.id, keys)}
    />
  );
  return (
    <nav
      className="cb-sidebar-nav"
      aria-label={t("shell.nav")}
      onKeyDown={roving.onKeyDown}
      onFocus={roving.onFocus}
    >
      {newHref !== undefined ? (
        <SidebarNavItemLink
          key="new"
          itemKey="new"
          item={{ label: t("sidebar.new"), href: newHref, icon: "plus" }}
          part="new-conversation"
          work={work}
          activeNav={p.activeNav}
          rail={rail}
          railTooltip={p.railTooltip}
          tabIndex={roving.tabIndexOf("new", keys)}
        />
      ) : null}
      {sessions ? (
        <RailConversationsButton
          sessions={sessions}
          tabIndex={roving.tabIndexOf("conversations", keys)}
        />
      ) : null}
      {ctx.kind === "admin" ? (
        <AdminNavGroups groups={groups} rail={rail} renderItem={renderNavItem} />
      ) : (
        primary.map(renderNavItem)
      )}
      {hasMore ? (
        <MoreMenu
          key="more"
          more={more}
          moreExtensions={moreExtensions}
          activeNav={p.activeNav}
          tabIndex={roving.tabIndexOf("more", keys)}
          rail={rail}
          initialOpen={p.moreOpen}
        />
      ) : null}
    </nav>
  );
}

/**
 * The setup context's navigation (web-SSR spec §4): the setup home, the required steps, then the
 * "Do later" label and the optional steps. Each step carries its state mark; a waiting step is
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
  const required = ctx.steps.filter((s) => !s.optional);
  const optional = ctx.steps.filter((s) => s.optional);
  const keys = ["home", ...required.map((s) => s.id), ...optional.map((s) => s.id)];
  const roving = useRoving(p.activeNav === "" ? undefined : p.activeNav);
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
  const renderStep = (s: SetupStep) => (
    <SetupStepRow
      key={s.id}
      step={s}
      activeNav={p.activeNav}
      rail={rail}
      railTooltip={p.railTooltip}
      tabIndex={roving.tabIndexOf(s.id, keys)}
    />
  );
  return (
    <nav
      className="cb-sidebar-nav"
      aria-label={t("shell.nav")}
      onKeyDown={roving.onKeyDown}
      onFocus={roving.onFocus}
    >
      {rail ? (
        <RailTip key="home" label={homeLabel} open={p.railTooltip === "home"}>
          {home}
        </RailTip>
      ) : (
        home
      )}
      {required.map(renderStep)}
      <SetupOptionalSection steps={optional} rail={rail} renderStep={renderStep} />
    </nav>
  );
}
