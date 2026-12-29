import {
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { ConvMenuEntry } from "../conversation/menu";
import type { NativeNavHandle } from "../native";
import type { MenuItem } from "../overlays/menus";
import { type CommandGroup, Palette } from "../overlays/palette";
import { useDesignT } from "../provider";
import { DesktopOnlyNotice, type DesktopOnlyNoticeProps } from "../templates/desktop-only";
import {
  buildStateTokens,
  FloatingBarTrailing,
  mergeShellPages,
  resolveCollapseHandler,
  resolveFloatingLead,
  resolveSidebarMode,
  TopRowSidebarToggle,
  useRouteSlide,
  useSetupSteps,
  useShellKeyboardInset,
  useShellShortcuts,
} from "./app-shell-helpers";
import { BandSearch } from "./band-search";
import { CompactDrawer } from "./compact-drawer";
import { DragFill } from "./drag-fill";
import { FloatingBar } from "./floating-bar";
import { useNativeStrip } from "./native-strip";
import type { DrawerNavData } from "./nav-drawer";
import type { OnboardingChecklistProps } from "./onboarding-checklist";
import { SetupSteps } from "./setup-steps";
import { useShellEnvironment } from "./shell-environment";
import { type ShellPage, ShellPageContext } from "./shell-page";
import { Sidebar, type SidebarProps, useSidebarWidthMode } from "./sidebar";
import { useShortWindow, useSizeClass } from "./size-class";
import { useManagementHandoff } from "./touch";
import { useHydrated } from "./use-media-query";

// A portalled drawer can unmount its trigger before the palette captures focus.
type PaletteSource = "search" | "shortcut" | null;

export type AppShellProps = {
  sidebar: Omit<
    SidebarProps,
    | "onboardingChecklist"
    | "onOpenCommands"
    | "mode"
    | "collapsed"
    | "onCollapsedChange"
    | "drawerOpen"
    | "onDrawerOpenChange"
  >;
  /**
   * The chat-first compact shell's drawer (design spec §4.6, §6.53): with it a chat surface shows
   * the floating menu button (the badge is `menuBadge`), which opens the drawer.
   */
  drawer?: DrawerNavData;
  /** The optional workspace checklist in navigation. */
  onboardingChecklist?: OnboardingChecklistProps;
  /**
   * The page is a chat surface (the home's new conversation, a conversation): on compact its
   * leading floating control is the menu button; every other page is pushed and shows back
   * (design spec §4.6). A move between two chat surfaces never slides.
   */
  chatSurface?: boolean;
  /** The route (`usePathname()`, without the locale): the drawer's current row, the slide key. */
  pathname?: string;
  /**
   * A native shell's strip (`nav@1`, mobile app spec §6.1): the shell element and `<html>` carry
   * `data-native-nav`, which hides the web's own section entries and menu button; the shell tells
   * the strip the drawer's sections with the inbox count, the current one and (while compact) the
   * menu button, and follows its taps. The handle may be a new object on every render: only its
   * presence keys what is sent, so an equivalent handle sends nothing.
   */
  nativeNav?: NativeNavHandle;
  /**
   * Client navigation (apps/web: the router's push): the drawer's picks and the strip's taps.
   * `transition: "none"`: the move swaps at once (a native tab switch never slides).
   */
  onNavigate?(href: string, options?: { transition?: "none" }): void;
  /**
   * The compact floating row's trailing overflow menu for pages that do not register their own
   * ({@link useRegisterShellPage}); empty or absent: no button.
   */
  menu?: ConvMenuEntry[];
  /**
   * The person's choice of the rail on the expanded class (the `cb-sidebar` cookie, spec §4.1).
   * Controlled with `onCollapsedChange`; without `collapsed` the shell keeps its own state.
   */
  collapsed?: boolean;
  onCollapsedChange?(collapsed: boolean): void;
  /**
   * The command palette's groups (⌘K, the sidebar's and the compact drawer's search). Without them
   * there is no palette and no search (the setup frame, T13).
   */
  commands?: CommandGroup[];
  /** Draw the shell as the rail of the medium class whatever the window width (reference set only). */
  reference?: { rail: true };
  /**
   * The route is a management page that is desktop-only in the mobile shell (mobile touch plan Task 29): the
   * shell draws the notice beside the page, the native touch rule shows one of them, and after hydration
   * only the one that applies is mounted (so the page's queries never run during handoff). Presentation
   * only: the kernel decides access.
   */
  desktopOnly?: DesktopOnlyNoticeProps;
  /**
   * The state tokens for plugin CSS (`run=idle`, `motion=full`, `theme=builtin`, space-separated),
   * rendered as `data-cap-state` on the shell element. The shell appends its own `sidebar=rail`
   * or `sidebar=full` after hydration (none below 600: the compact class has no sidebar), then
   * `size=compact|medium|expanded`, then `shell=desktop|mobile` inside a native shell only.
   */
  capState?: string;
  /**
   * A shell-wide notice row (safe mode's `SafeModeBanner`): the shell's first row, across the
   * sidebar and the content column, which share the rest of the window. The shell keeps its
   * window height, so the page's bottom stays visible.
   */
  banner?: ReactNode;
  /**
   * The resolved UI theme has a single scheme (no light / dark toggle): a native shell's
   * `chrome@1.setAppearance` is told so, and its own pages then use the reported colors only.
   */
  singleScheme?: boolean;
  children?: ReactNode;
};

/**
 * The App Shell (spec §4): Sidebar | content column. The content column holds the page (a
 * template, with its ActionRow at its bottom). From 600 up the sidebar and the gutters are the
 * ground and the page is the paper lying on it; on compact the floating row (menu or back, §4.6)
 * lies over the page's top and the drawer opens from the menu button. ⌘K opens the command
 * palette.
 */
export function AppShell({
  sidebar,
  drawer,
  onboardingChecklist: checklist,
  chatSurface,
  pathname,
  nativeNav,
  onNavigate,
  menu,
  collapsed: collapsedProp,
  onCollapsedChange,
  commands,
  reference,
  capState,
  banner,
  singleScheme,
  desktopOnly,
  children,
}: AppShellProps) {
  const t = useDesignT();
  const mainId = `cb-main-${useId().replace(/[^\w-]/g, "")}`;
  const [palette, setPalette] = useState<PaletteSource>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const railRef = reference !== undefined && "rail" in reference;
  const hydrated = useHydrated();
  const handoff = useManagementHandoff();
  const sizeClass = useSizeClass();
  const short = useShortWindow();
  // Inside a native shell (mobile layout spec §9.3): its kind, after hydration; null in a browser.
  const shellKind = useShellEnvironment(singleScheme === true);
  // The medium rail's drawer (the full sidebar over the content): its toggle sits in the rail, or
  // in the desktop's top band (below); it never changes the collapsed choice.
  const [sidebarDrawerOpen, setSidebarDrawerOpen] = useState(false);
  const nativeDrawer = nativeNav !== undefined || shellKind === "mobile";
  const drawerRoute = useRef(pathname);
  useEffect(() => {
    if (sizeClass !== "compact" || drawerRoute.current !== pathname) setDrawerOpen(false);
    drawerRoute.current = pathname;
  }, [pathname, sizeClass]);
  const [ownCollapsed, setOwnCollapsed] = useState(false);
  const collapsed = collapsedProp ?? ownCollapsed;
  const setCollapsed = (next: boolean) => {
    if (collapsedProp === undefined) setOwnCollapsed(next);
    onCollapsedChange?.(next);
  };
  // the sidebar's mode by size class (one place: sidebar.tsx)
  const widthMode = useSidebarWidthMode(collapsed);
  // Public mirror of the sidebar's mode (`data-mode` is internal); none before hydration, when
  // both panels are drawn and CSS picks one, and none on compact, which has no sidebar.
  const sidebarMode = resolveSidebarMode(hydrated, railRef, reference, widthMode);
  const stateTokens = buildStateTokens(hydrated, capState, sidebarMode, sizeClass, shellKind);

  // What the page tells the shell about itself (name, path, overflow menu): the floating row's.
  const { page, registerPage } = useShellPageRegistry();

  // The setup frame's steps are a page of their own on compact (spec §5.5): the setup home is the
  // tab root, the steps button pushes them (the URL hash `#steps`, so the system back closes them).
  const setup = sidebar.context.kind === "setup" ? sidebar.context : null;
  const inSetup = setup !== null;
  const { stepsOpen, openSteps, closeSteps } = useSetupSteps(inSetup, pathname);
  // The route (spec §4.6): a chat surface shows the menu button, every other page is pushed and
  // shows back, which goes to the previous in-app entry while one lies behind, else up the path.
  // An open list-detail item or right area is a pushed page too, keyed by its URL state (§6.47).
  const surface = chatSurface === true;
  const pushedPage = !surface || page.onBack !== undefined;
  // What the slide compares: chat surfaces are one level.
  const root = surface;
  const depth = useNavigationDepth();
  const { slide, instantRoute } = useRouteSlide(pathname, root);

  // The native strip (mobile app spec §6.1, interaction model §10.2–10.4): native-strip.tsx.
  const onboardingChecklist = sidebar.context.kind === "work" ? checklist : undefined;
  const stripAccountSheet = useNativeStrip({
    nativeNav,
    drawer,
    onboardingChecklist,
    pathname,
    surface,
    primary: page.primary,
    compact: hydrated && sizeClass === "compact",
    searchable: commands !== undefined,
    reference: reference !== undefined,
    onNavigate,
    instantRoute,
    openPalette: () => setPalette("shortcut"),
    closeOverlays: () => {
      setDrawerOpen(false);
      setPalette(null);
    },
  });

  const searchable = commands !== undefined;
  const onKeyDownCapture = useShellShortcuts(
    searchable,
    resolveCollapseHandler(
      reference,
      sizeClass,
      () => setCollapsed(!collapsed),
      () => setSidebarDrawerOpen((open) => !open),
    ),
    () => setPalette("shortcut"),
  );

  const shellRef = useRef<HTMLDivElement>(null);
  useShellKeyboardInset(shellRef, reference);

  // The floating row's leading control (spec §4.6): the setup frame's steps (back while they are
  // open), back on a pushed page, else the menu button where there is a drawer.
  const lead = resolveFloatingLead({
    inSetup,
    stepsOpen,
    closeSteps,
    openSteps,
    page,
    pushedPage,
    depth,
    pathname,
    drawer,
    onOpenDrawer: () => setDrawerOpen(true),
  });
  // The trailing "…" (responsive system spec §2.5): the page's menu, then the head's actions.
  const overflow = joinOverflow(
    page.menu ?? menu ?? [],
    headActionEntries(
      page.actions ?? [],
      (href) => (onNavigate ? onNavigate(href) : window.location.assign(href)),
      handoff === true,
    ),
  );
  const {
    webPath,
    segments,
    titleAway,
    topRowToggle,
    topRowDrawerToggle,
    showFloatingMenu,
    showBandSearch,
  } = computeAppShellFlags({
    surface,
    nativeNav,
    shellKind,
    page,
    collapsed,
    reference,
    sizeClass,
    drawer,
    lead,
    inSetup,
    searchable,
  });

  const pageBody = (
    <AppShellPageBody
      desktopOnly={desktopOnly}
      handoff={handoff}
      setup={setup}
      stepsOpen={stepsOpen}
      activeNav={sidebar.activeNav}
    >
      {children}
    </AppShellPageBody>
  );
  return (
    <ShellPageContext.Provider value={registerPage}>
      <div
        ref={shellRef}
        onKeyDownCapture={onKeyDownCapture}
        className="cb-shell"
        data-cap-part="shell"
        data-cap-state={stateTokens}
        data-banner={banner ? "true" : undefined}
        data-short={short ? "true" : undefined}
        data-native-nav={nativeNav ? "" : undefined}
        data-surface={surface ? "chat" : "pushed"}
      >
        {/* The native shell's top band (spec mobile layout §9.3): a window drag region on the
              desktop, drawn only under `<html data-shell>` by CSS. */}
        <div className="cb-shell-band" aria-hidden="true" />
        {/* The first tab stop: past the sidebar to the page (m9); visible only when focused. */}
        <a className="cb-skip-link" href={`#${mainId}`}>
          {t("shell.skipToContent")}
        </a>
        <TopRowSidebarToggle
          topRowToggle={topRowToggle}
          topRowDrawerToggle={topRowDrawerToggle}
          sidebarDrawerOpen={sidebarDrawerOpen}
          onExpand={() => setCollapsed(false)}
          onToggleDrawer={() => setSidebarDrawerOpen((open) => !open)}
        />
        {banner ? (
          <div className="cb-shell-banner" data-part="shell-banner">
            {banner}
          </div>
        ) : null}
        <Sidebar
          {...sidebar}
          {...(onboardingChecklist ? { onboardingChecklist } : {})}
          {...(nativeNav ? { nativeNav: true } : {})}
          collapsed={collapsed}
          onCollapsedChange={setCollapsed}
          drawerOpen={sidebarDrawerOpen}
          onDrawerOpenChange={setSidebarDrawerOpen}
          onOpenCommands={() => setPalette("search")}
          {...(railRef ? { mode: "rail" as const } : {})}
        />
        <div
          className="cb-shell-column"
          data-part="shell-content"
          data-title-away={titleAway ? "true" : undefined}
        >
          {/* The ground above the paper (from 600 up): a window drag region in a desktop
                shell, an empty filler across the column (shell.css, shell-environment.css). */}
          <DragFill className="cb-shell-gutter" />
          {/* Drawn always, shown below 600 by CSS: the server render is right at every width. */}
          <div className="cb-shell-float" data-part="floating-bar-slot">
            <FloatingBar
              lead={lead}
              title={titleAway ? page.title : undefined}
              trailing={
                <FloatingBarTrailing
                  webPath={webPath}
                  showMenuButton={showFloatingMenu}
                  segments={segments}
                  pageTitle={page.title}
                  overflow={overflow}
                  onOpenDrawer={() => setDrawerOpen(true)}
                />
              }
            />
          </div>
          <main
            className="cb-shell-main"
            id={mainId}
            tabIndex={-1}
            // The slide of the last push or pop (compact only, none under reduced motion).
            data-nav={slide ? `${slide.direction}-${slide.n}` : undefined}
          >
            {pageBody}
          </main>
        </div>
        {/* The ground band's search field (desktop shell, maintainer decision 2026-11-28): CSS
            shows it only in a band and band-search.tsx only where it fits. After the content
            column in DOM order: Chromium resolves app-region in DOM order, so a drag filler drawn
            later (the paper's gutter, a head's filler under the field) would take its clicks
            (#1120). The keyboard reaches it after the page, as the window's top row; ⌘K / Ctrl+K
            opens the palette from anywhere. */}
        {showBandSearch ? <BandSearch onOpen={() => setPalette("search")} /> : null}
      </div>
      <AppShellOverlays
        drawer={drawer}
        nativeDrawer={nativeDrawer}
        sidebar={sidebar}
        drawerOpen={drawerOpen}
        setDrawerOpen={setDrawerOpen}
        pathname={pathname}
        onNavigate={onNavigate}
        onboardingChecklist={onboardingChecklist}
        nativeNav={nativeNav}
        searchable={searchable}
        setPalette={setPalette}
        shellRef={shellRef}
        stripAccountSheet={stripAccountSheet}
        commands={commands}
        palette={palette}
      />
    </ShellPageContext.Provider>
  );
}

function AppShellPageBody({
  desktopOnly,
  handoff,
  setup,
  stepsOpen,
  activeNav,
  children,
}: {
  desktopOnly: DesktopOnlyNoticeProps | undefined;
  handoff: boolean | null;
  setup: Extract<SidebarProps["context"], { kind: "setup" }> | null;
  stepsOpen: boolean;
  activeNav: SidebarProps["activeNav"];
  children: ReactNode;
}) {
  const gated = desktopOnly ? (
    // The server and the hydrating render draw both (CSS shows one in the native touch
    // query); once the handoff is known only the one that applies is mounted.
    <>
      {handoff === false ? null : (
        <div className="cb-desktop-only-notice" data-part="desktop-only-gate">
          <DesktopOnlyNotice {...desktopOnly} />
        </div>
      )}
      {handoff === true ? null : <div className="cb-desktop-only-page">{children}</div>}
    </>
  ) : (
    children
  );
  if (setup === null) return <>{gated}</>;
  return (
    <>
      <div className="cb-setup-body" data-steps-open={stepsOpen ? "true" : "false"}>
        {gated}
      </div>
      {stepsOpen ? (
        <div className="cb-setup-steps-page" data-open="true">
          <SetupSteps home={setup.home} steps={setup.steps} current={activeNav} />
        </div>
      ) : null}
    </>
  );
}

function focusShellSearch(shell: HTMLElement | null) {
  if (!shell?.isConnected) return;
  // Let the browser skip controls hidden by responsive CSS, including a band
  // still in the DOM for measuring. The catalog can have no drawer at all.
  for (const selector of [
    ":scope > .cb-band-search",
    ':scope > .cb-sidebar [data-part="search"]',
    ".cb-shell-float .cb-shell-menu-btn, .cb-shell-float .cb-web-path > button",
    ":scope > .cb-skip-link",
  ]) {
    const target = shell.querySelector<HTMLElement>(selector);
    if (!target) continue;
    target.focus();
    if (document.activeElement === target) break;
  }
}

function AppShellOverlays({
  drawer,
  nativeDrawer,
  sidebar,
  drawerOpen,
  setDrawerOpen,
  pathname,
  onNavigate,
  onboardingChecklist,
  nativeNav,
  searchable,
  setPalette,
  shellRef,
  stripAccountSheet,
  commands,
  palette,
}: {
  drawer: DrawerNavData | undefined;
  nativeDrawer: boolean;
  sidebar: AppShellProps["sidebar"];
  drawerOpen: boolean;
  setDrawerOpen: (open: boolean) => void;
  pathname: string | undefined;
  onNavigate: AppShellProps["onNavigate"];
  onboardingChecklist: OnboardingChecklistProps | undefined;
  nativeNav: NativeNavHandle | undefined;
  searchable: boolean;
  setPalette: (source: PaletteSource) => void;
  shellRef: RefObject<HTMLDivElement | null>;
  stripAccountSheet: ReactNode;
  commands: CommandGroup[] | undefined;
  palette: PaletteSource;
}) {
  return (
    <>
      {drawer ? (
        <CompactDrawer
          native={nativeDrawer}
          sidebar={sidebar}
          open={drawerOpen}
          onOpenChange={setDrawerOpen}
          pathname={pathname}
          onNavigate={onNavigate}
          {...(onboardingChecklist && !nativeNav ? { onboardingChecklist } : {})}
          // The shell's own palette when it has one; the drawer closes first.
          data={searchable ? { ...drawer, onSearch: () => setPalette("search") } : drawer}
        />
      ) : null}
      {/* The strip's account avatar opens the account sheet on its own (no drawer on the Duo). */}
      {stripAccountSheet}
      {commands ? (
        <Palette
          open={palette !== null}
          onOpenChange={(open) => setPalette(open ? "shortcut" : null)}
          groups={commands}
          {...(palette === "shortcut" && { draftShell: shellRef })}
          {...(!nativeDrawer &&
            palette === "search" && {
              escapeFallback: () => focusShellSearch(shellRef.current),
            })}
        />
      ) : null}
    </>
  );
}

function computeAppShellFlags({
  surface,
  nativeNav,
  shellKind,
  page,
  collapsed,
  reference,
  sizeClass,
  drawer,
  lead,
  inSetup,
  searchable,
}: {
  surface: boolean;
  nativeNav: NativeNavHandle | undefined;
  shellKind: string | null;
  page: ShellPage;
  collapsed: boolean;
  reference: AppShellProps["reference"];
  sizeClass: ReturnType<typeof useSizeClass>;
  drawer: DrawerNavData | undefined;
  lead: ReturnType<typeof resolveFloatingLead>;
  inSetup: boolean;
  searchable: boolean;
}) {
  const isDesktopUnref = shellKind === "desktop" && reference === undefined;
  return {
    webPath: !surface && !nativeNav && shellKind !== "desktop",
    segments: page.path?.slice(-2) ?? [],
    titleAway: page.titleAway === true && page.title !== undefined,
    topRowToggle: isDesktopUnref && collapsed && sizeClass === "expanded",
    topRowDrawerToggle: isDesktopUnref && sizeClass === "medium",
    showFloatingMenu: Boolean(drawer && lead?.kind === "back" && !page.onBack && !inSetup),
    showBandSearch: searchable && isDesktopUnref,
  };
}

function useShellPageRegistry() {
  const [pages, setPages] = useState<ReadonlyMap<symbol, { page: ShellPage; layer: number }>>(
    () => new Map(),
  );
  const registerPage = useCallback((id: symbol, page: ShellPage | null, layer = 0) => {
    setPages((prev) => {
      const next = new Map(prev);
      if (page === null) next.delete(id);
      else next.set(id, { page, layer });
      return next;
    });
  }, []);
  const page = useMemo(() => mergeShellPages(pages), [pages]);
  return { page, registerPage };
}

function useNavigationDepth(): number {
  const [startIndex] = useState(() => navigationApi()?.currentEntry?.index ?? 0);
  return useSyncExternalStore(
    subscribeNavigation,
    () => {
      const nav = navigationApi();
      return nav === null ? 0 : Math.max(0, (nav.currentEntry?.index ?? startIndex) - startIndex);
    },
    () => 0,
  );
}

/** The browser's Navigation API where it has one (not in every engine, and not in jsdom). */
type NavigationApi = {
  currentEntry: { index: number } | null;
  addEventListener(type: "currententrychange", fn: () => void): void;
  removeEventListener(type: "currententrychange", fn: () => void): void;
};
function navigationApi(): NavigationApi | null {
  if (typeof window === "undefined") return null; // the server render: read during render now
  const nav = (window as { navigation?: NavigationApi }).navigation;
  return nav?.currentEntry ? nav : null;
}

/**
 * Subscribes to the Navigation API's entry changes, telling React in a microtask: the event fires
 * synchronously inside `history.pushState`, which Next's router calls from an insertion effect,
 * and an insertion effect must not schedule updates.
 */
function subscribeNavigation(onChange: () => void): () => void {
  const nav = navigationApi();
  if (nav === null) return () => {};
  const notify = () => queueMicrotask(onChange);
  nav.addEventListener("currententrychange", notify);
  return () => nav.removeEventListener("currententrychange", notify);
}

/** Two runs of overflow entries, a separator between them when both have any. */
function joinOverflow(menu: ConvMenuEntry[], actions: ConvMenuEntry[]): ConvMenuEntry[] {
  if (menu.length === 0) return actions;
  if (actions.length === 0) return menu;
  return [...menu, { kind: "separator" }, ...actions];
}

/**
 * The head's secondary actions as the floating row's overflow entries (responsive system spec
 * §2.5): a link calls `go(href)` after its own `onSelect`; a submenu becomes a labelled run of its
 * items between separators; a desktop-only entry is left out in the native touch shell (as a menu hides it there),
 * and a submenu left with no item draws no label.
 * Separators at either end or doubled are dropped.
 */
function headActionEntries(
  items: readonly MenuItem[],
  go: (href: string) => void,
  handoff: boolean,
): ConvMenuEntry[] {
  const out: ConvMenuEntry[] = [];
  const separate = () => {
    if (out.length > 0 && out[out.length - 1]?.kind !== "separator")
      out.push({ kind: "separator" });
  };
  const walk = (list: readonly MenuItem[], prefix: string) => {
    list.forEach((item, i) => {
      if (item === "separator") {
        separate();
        return;
      }
      if (item.desktopOnly && handoff) return;
      if (item.submenu) {
        const before = out.length;
        separate();
        const labelAt = out.length;
        out.push({ kind: "label", label: item.label });
        walk(item.submenu, `${prefix}${i}-`);
        // nothing left in the run (every item desktop-only in the mobile shell): no bare label
        if (!out.slice(labelAt + 1).some((e) => e.kind === "item")) {
          out.length = before;
          return;
        }
        separate();
        return;
      }
      const { href, onSelect } = item;
      out.push({
        kind: "item",
        id: `head-action-${prefix}${i}`,
        label: item.label,
        ...(item.icon ? { icon: item.icon } : {}),
        ...(item.description ? { description: item.description } : {}),
        ...(item.checked !== undefined ? { checked: item.checked } : {}),
        ...(item.danger ? { tone: "fail" as const } : {}),
        ...(item.disabled ? { disabled: true } : {}),
        onSelect: () => {
          onSelect?.();
          if (href !== undefined) go(href);
        },
      });
    });
  };
  walk(items, "");
  while (out[out.length - 1]?.kind === "separator") out.pop();
  return out;
}
