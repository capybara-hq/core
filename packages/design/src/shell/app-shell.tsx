import {
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { IconButton } from "../controls/index";
import type { ConvMenuEntry } from "../conversation/menu";
import { ConvMenu } from "../conversation/menu";
import { Tooltip } from "../display/tooltip";
import { Icon } from "../icons/icon";
import type { NativeNavHandle } from "../native";
import { type CommandGroup, CommandPalette } from "../overlays/index";
import type { MenuItem } from "../overlays/menus";
import { useDesignLink, useDesignT } from "../provider";
import { DesktopOnlyNotice, type DesktopOnlyNoticeProps } from "../templates/desktop-only";
import { BandSearch } from "./band-search";
import { CompactDrawer } from "./compact-drawer";
import { DragFill } from "./drag-fill";
import { backTarget, FloatingBar, type FloatingLead, routeCommitted } from "./floating-bar";
import { INSET_SETTLE_MS, KEYBOARD_INSET_SETTLED_EVENT } from "./keyboard-settled";
import { useNativeStrip } from "./native-strip";
import type { DrawerNavData } from "./nav-drawer";
import type { OnboardingChecklistProps } from "./onboarding-checklist";
import { keyboardInset } from "./pointer";
import { SetupSteps } from "./setup-steps";
import { useShellEnvironment } from "./shell-environment";
import { type ShellPage, ShellPageContext } from "./shell-page";
import { COLLAPSE_SHORTCUT, Sidebar, type SidebarProps, useSidebarWidthMode } from "./sidebar";
import { useShortWindow, useSizeClass } from "./size-class";
import { useManagementHandoff } from "./touch";
import { useHydrated } from "./use-media-query";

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
  const [paletteOpen, setPaletteOpen] = useState(false);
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
  const railWidth = widthMode === "rail";
  // Public mirror of the sidebar's mode (`data-mode` is internal); none before hydration, when
  // both panels are drawn and CSS picks one, and none on compact, which has no sidebar.
  const sidebarMode = !hydrated
    ? null
    : railRef || (reference === undefined && railWidth)
      ? "rail"
      : reference === undefined && widthMode === "none"
        ? null
        : "full";
  const stateTokens = !hydrated
    ? capState
    : [
        capState,
        sidebarMode === null ? null : `sidebar=${sidebarMode}`,
        sizeClass && `size=${sizeClass}`,
        shellKind && `shell=${shellKind}`,
      ]
        .filter(Boolean)
        .join(" ");

  // What the page tells the shell about itself (name, path, overflow menu): the floating row's.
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
  const page = useMemo(() => {
    const merged: ShellPage = {};
    // later registrations win within a layer, a higher layer over a lower one (a stable sort)
    const sorted = [...pages.values()].sort((a, b) => a.layer - b.layer);
    let titleLayer: number | undefined;
    for (const { page: p, layer } of sorted) {
      if (p.title !== undefined) {
        merged.title = p.title;
        titleLayer = layer;
      }
      if (p.path !== undefined) merged.path = p.path;
      if (p.menu !== undefined) merged.menu = p.menu;
      if (p.onBack !== undefined) merged.onBack = p.onBack;
      if (p.actions !== undefined) merged.actions = p.actions;
      if (p.primary !== undefined) merged.primary = p.primary;
    }
    // The scrolled title belongs to the title drawn: only the layer that gave the title reports it
    // (a pushed part's own title is not "away" because the page under it scrolled).
    for (const { page: p, layer } of sorted) {
      if (layer === titleLayer && p.titleAway !== undefined) merged.titleAway = p.titleAway;
    }
    return merged;
  }, [pages]);

  // The setup frame's steps are a page of their own on compact (spec §5.5): the setup home is the
  // tab root, the steps button pushes them (the URL hash `#steps`, so the system back closes them).
  const setup = sidebar.context.kind === "setup" ? sidebar.context : null;
  const inSetup = setup !== null;
  const [stepsOpen, setStepsOpen] = useState(false);
  // Whether the steps button pushed the `#steps` entry (closing steps back out of it), reset once
  // the steps page is left any other way (the system back, a link)
  const stepsPushed = useRef(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `pathname` re-reads the hash after a link left the steps page (a client navigation fires no hashchange)
  useEffect(() => {
    if (!inSetup) return;
    const read = () => {
      const open = window.location.hash === "#steps";
      if (!open) stepsPushed.current = false;
      setStepsOpen(open);
    };
    read();
    window.addEventListener("hashchange", read);
    window.addEventListener("popstate", read);
    return () => {
      window.removeEventListener("hashchange", read);
      window.removeEventListener("popstate", read);
    };
  }, [inSetup, pathname]);
  // The route (spec §4.6): a chat surface shows the menu button, every other page is pushed and
  // shows back, which goes to the previous in-app entry while one lies behind, else up the path.
  // An open list-detail item or right area is a pushed page too, keyed by its URL state (§6.47).
  const surface = chatSurface === true;
  const pushedPage = !surface || page.onBack !== undefined;
  // What the slide compares: chat surfaces are one level.
  const root = surface;
  // How many in-app history entries lie behind this one: the Navigation API's current index minus
  // the index when the shell mounted, so a replace (router.replace at the start) adds none and a
  // forward is no pop. Without the API there is no count: a counter cannot tell a push from a
  // replace, so back goes up the path rather than risk leaving the app.
  // Read in render as an external store: Next's router moves the history inside an insertion
  // effect, where `currententrychange` fires synchronously, so the subscription only tells React
  // after that phase (`subscribeNavigation`) and a render always reads the current index.
  const [startIndex] = useState(() => navigationApi()?.currentEntry?.index ?? 0);
  const depth = useSyncExternalStore(
    subscribeNavigation,
    () => {
      const nav = navigationApi();
      return nav === null ? 0 : Math.max(0, (nav.currentEntry?.index ?? startIndex) - startIndex);
    },
    () => 0,
  );
  // The slide of the last route change: its direction and a parity that restarts the animation
  // when two pushes follow each other (the CSS animations are named by both).
  const [slide, setSlide] = useState<{ direction: "push" | "pop"; n: number } | null>(null);
  const lastRoute = useRef({ pathname, root });
  // A history move the browser animated itself (a back swipe: `hasUAVisualTransition`, mobile app
  // spec §4.4), keyed by the URL it landed on: the route change it causes swaps at once, so the
  // page never animates twice. A later navigation changes the URL, so a gesture that changed no
  // route never swallows the next slide.
  const uaTransition = useRef<string | null>(null);
  // The path a native strip tap went to (`transition: "none"`): its route change swaps at once.
  const instantRoute = useRef<string | null>(null);
  useEffect(() => {
    const onPop = (e: PopStateEvent) => {
      const animated = (e as PopStateEvent & { hasUAVisualTransition?: boolean })
        .hasUAVisualTransition;
      uaTransition.current = animated === true ? window.location.href : null;
    };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);
  // The new route is in the DOM: a floating back waiting for it settles (its view transition then
  // captures the new page; `goBack` in floating-bar.tsx).
  useLayoutEffect(() => {
    routeCommitted(pathname);
  }, [pathname]);
  useEffect(() => {
    const last = lastRoute.current;
    if (last.pathname === pathname) return;
    lastRoute.current = { pathname, root };
    // A view transition already animates this move (the back button: `data-cb-transition` on
    // `<html>`, view-transition.ts): a CSS slide as well would run again once it ends, when the
    // `animation: none` that holds it during the transition lifts (the page slid in twice).
    const animated =
      uaTransition.current === window.location.href ||
      instantRoute.current === pathname ||
      document.documentElement.dataset.cbTransition !== undefined;
    uaTransition.current = null;
    instantRoute.current = null;
    // A pushed page slides in from the end edge and the way back to a chat surface slides back; a
    // move between chat surfaces and a move already animated (by the browser or a view
    // transition) do not.
    setSlide((prev) =>
      animated || (root && last.root)
        ? null
        : { direction: root ? "pop" : "push", n: ((prev?.n ?? 0) + 1) % 2 },
    );
  }, [pathname, root]);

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
    openPalette: () => setPaletteOpen(true),
    closeOverlays: () => {
      setDrawerOpen(false);
      setPaletteOpen(false);
    },
  });

  const openSteps = useCallback(() => {
    stepsPushed.current = true;
    window.history.pushState(window.history.state, "", "#steps");
    setStepsOpen(true);
  }, []);
  const closeSteps = useCallback(() => {
    // `#steps` was pushed by the button: its entry goes; a deep link to it just drops the hash
    if (stepsPushed.current) {
      stepsPushed.current = false;
      window.history.back();
    } else {
      window.history.replaceState(window.history.state, "", window.location.pathname);
      setStepsOpen(false);
    }
  }, []);

  const searchable = commands !== undefined;
  // ⌘K opens the palette; ⌘\ / Ctrl+\ collapses or expands the sidebar on the expanded class and
  // opens or closes the medium rail's drawer (maintainer decision 2026-11-22; the collapsed choice
  // stays); compact has no sidebar. A ref keeps one listener for the latest state.
  const collapseKey = useRef<(() => void) | null>(null);
  collapseKey.current =
    reference !== undefined
      ? null
      : sizeClass === "expanded"
        ? () => setCollapsed(!collapsed)
        : sizeClass === "medium"
          ? () => setSidebarDrawerOpen((open) => !open)
          : null;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey)) return;
      if (searchable && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen(true);
      } else if (e.key === "\\" && collapseKey.current) {
        e.preventDefault();
        collapseKey.current();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [searchable]);

  // iOS (Safari and the WebKit Chrome) scrolls the document to show a focused text field even though
  // the shell never lets it scroll, and does not always scroll back when the keyboard closes: the
  // head then sits off screen and cannot be tapped. Once the keyboard is closed (the visual
  // viewport is the full window again; without visualViewport: no text field focused), put the
  // document back at the top.
  // iOS also keeps the layout viewport when the keyboard opens, so a composer pinned at the bottom
  // sat behind it (spec §4.3): the keyboard's height over the shell's bottom is the shell's
  // `--cb-keyboard-inset` (with `data-keyboard="open"`), which the conversation page lifts its
  // column by. While the keyboard is open the document is not scrolled; the inset does the work.
  const shellRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // Catalog shells stack down the page. Their distance below the viewport is not a keyboard.
    if (reference !== undefined || shellRef.current?.closest("[data-ref-block]")) return;
    const vv = window.visualViewport;
    let frame = 0;
    let settleTimer: ReturnType<typeof setTimeout> | undefined;
    let lastInset = 0;
    // During a window resize the layout viewport can shrink before 100dvh catches up.
    // Only the part inside the layout viewport can be covered by a keyboard.
    const visibleBottom = (bottom: number) =>
      Math.min(bottom, document.documentElement.clientHeight || bottom);
    const update = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        if (vv) {
          const shell = shellRef.current;
          const rect = shell?.getBoundingClientRect();
          const inset = keyboardInset(
            vv,
            visibleBottom(rect && rect.height > 0 ? rect.bottom : window.innerHeight),
          );
          if (shell) {
            shell.style.setProperty("--cb-keyboard-inset", `${inset}px`);
            // The root carries the state too: sheets portal to the body, outside the shell.
            const root = document.documentElement;
            root.style.setProperty("--cb-keyboard-inset", `${inset}px`);
            if (inset > 0) root.dataset.keyboard = "open";
            else delete root.dataset.keyboard;
            if (inset !== lastInset) {
              lastInset = inset;
              // The inset stopped changing (the keyboard's animation ended): fields scroll into view.
              clearTimeout(settleTimer);
              settleTimer = setTimeout(
                () => window.dispatchEvent(new Event(KEYBOARD_INSET_SETTLED_EVENT)),
                INSET_SETTLE_MS,
              );
            }
            if (inset > 0) shell.dataset.keyboard = "open";
            else delete shell.dataset.keyboard;
          }
          if (vv.height < window.innerHeight - 120) return;
        } else {
          const active = document.activeElement;
          if (
            active instanceof HTMLElement &&
            (active.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName))
          )
            return;
        }
        if (window.scrollY !== 0 || window.scrollX !== 0) window.scrollTo(0, 0);
      });
    };
    // The visual viewport can resize one frame before the shell's 100dvh settles.
    // Recheck only a changed inset, so an initial resize cannot reset document scroll.
    const shell = shellRef.current;
    const observer =
      vv && shell && typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => {
            const rect = shell.getBoundingClientRect();
            if (rect.height > 0 && keyboardInset(vv, visibleBottom(rect.bottom)) !== lastInset)
              update();
          })
        : null;
    if (shell) observer?.observe(shell);
    document.addEventListener("focusout", update);
    vv?.addEventListener("resize", update);
    vv?.addEventListener("scroll", update);
    return () => {
      observer?.disconnect();
      cancelAnimationFrame(frame);
      clearTimeout(settleTimer);
      document.documentElement.style.removeProperty("--cb-keyboard-inset");
      delete document.documentElement.dataset.keyboard;
      document.removeEventListener("focusout", update);
      vv?.removeEventListener("resize", update);
      vv?.removeEventListener("scroll", update);
    };
  }, [reference]);

  // The floating row's leading control (spec §4.6): the setup frame's steps (back while they are
  // open), back on a pushed page, else the menu button where there is a drawer.
  const back =
    setup !== null && stepsOpen
      ? closeSteps
      : (page.onBack ??
        (pushedPage && setup === null
          ? backTarget(page.path ?? [], depth > 0, pathname)
          : undefined));
  const lead: FloatingLead | undefined =
    back !== undefined
      ? { kind: "back", target: back }
      : setup !== null
        ? { kind: "steps", onOpen: openSteps }
        : drawer
          ? { kind: "menu", onOpen: () => setDrawerOpen(true), badge: drawer.menuBadge }
          : undefined;
  // The trailing "…" (responsive system spec §2.5): the page's menu, then the head's actions.
  const overflow = joinOverflow(
    page.menu ?? menu ?? [],
    headActionEntries(
      page.actions ?? [],
      (href) => (onNavigate ? onNavigate(href) : window.location.assign(href)),
      handoff === true,
    ),
  );
  const Link = useDesignLink();
  const webPath = !surface && !nativeNav && shellKind !== "desktop";
  const segments = page.path?.slice(-2) ?? [];
  const titleAway = page.titleAway === true && page.title !== undefined;
  // The collapsed sidebar's expand button in the desktop's top row (desktop client spec §7.3):
  // drawn inside a desktop shell while the person has collapsed the sidebar on the expanded class
  // (the medium rail cannot expand); CSS shows it only where the window controls reach past the
  // rail, and hides the rail's own expand button then.
  const topRowToggle =
    shellKind === "desktop" && collapsed && reference === undefined && sizeClass === "expanded";
  // The medium rail's sidebar toggle in the same place (maintainer decision 2026-11-21): it opens
  // the full sidebar as a drawer below the band; CSS shows it where the rail drops below the band,
  // and hides the rail's own toggle then.
  const topRowDrawerToggle =
    shellKind === "desktop" && reference === undefined && sizeClass === "medium";

  const pageBody = desktopOnly ? (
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
  return (
    <ShellPageContext.Provider value={registerPage}>
      <div
        ref={shellRef}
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
        {topRowToggle ? (
          <div className="cb-shell-rail-toggle">
            <Tooltip content={`${t("sidebar.expand")} ${COLLAPSE_SHORTCUT}`}>
              <IconButton
                label={t("sidebar.expand")}
                icon={<Icon name="panel-left" />}
                part="top-row-expand-toggle"
                onClick={() => setCollapsed(false)}
              />
            </Tooltip>
          </div>
        ) : topRowDrawerToggle ? (
          <div className="cb-shell-rail-toggle">
            <Tooltip content={`${t("sidebar.show")} ${COLLAPSE_SHORTCUT}`}>
              <IconButton
                label={t("sidebar.show")}
                icon={<Icon name="panel-left" />}
                part="top-row-drawer-toggle"
                aria-expanded={sidebarDrawerOpen}
                aria-haspopup="dialog"
                onClick={() => setSidebarDrawerOpen((open) => !open)}
              />
            </Tooltip>
          </div>
        ) : null}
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
          onOpenCommands={() => setPaletteOpen(true)}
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
                <>
                  {webPath ? (
                    <div className="cb-web-path" data-part="web-path">
                      {drawer && lead?.kind === "back" && !page.onBack && setup === null ? (
                        <IconButton
                          label={t("shell.menu")}
                          icon={<Icon name="panel-left" />}
                          onClick={() => setDrawerOpen(true)}
                        />
                      ) : null}
                      {segments.map((part, index) => (
                        // biome-ignore lint/suspicious/noArrayIndexKey: breadcrumb positions repeat across paths
                        <span key={index}>
                          {index > 0 ? <span aria-hidden="true"> / </span> : null}
                          {part.href && index < segments.length - 1 ? (
                            <Link href={part.href}>{part.label}</Link>
                          ) : (
                            part.label
                          )}
                        </span>
                      ))}
                      {segments.length === 0 ? page.title : null}
                    </div>
                  ) : null}
                  {overflow.length > 0 ? (
                    <ConvMenu
                      label={t("shell.moreActions")}
                      align="end"
                      size="touch"
                      sideOffset={2}
                      entries={overflow}
                      trigger={
                        <IconButton
                          part="more"
                          label={t("shell.moreActions")}
                          icon={<Icon name="more-horizontal" />}
                        />
                      }
                    />
                  ) : null}
                </>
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
            {setup !== null ? (
              <>
                <div className="cb-setup-body" data-steps-open={stepsOpen ? "true" : "false"}>
                  {pageBody}
                </div>
                {stepsOpen ? (
                  <div className="cb-setup-steps-page" data-open="true">
                    <SetupSteps home={setup.home} steps={setup.steps} current={sidebar.activeNav} />
                  </div>
                ) : null}
              </>
            ) : (
              pageBody
            )}
          </main>
        </div>
        {/* The ground band's search field (desktop shell, maintainer decision 2026-11-28): CSS
            shows it only in a band and band-search.tsx only where it fits. After the content
            column in DOM order: Chromium resolves app-region in DOM order, so a drag filler drawn
            later (the paper's gutter, a head's filler under the field) would take its clicks
            (#1120). The keyboard reaches it after the page, as the window's top row; ⌘K / Ctrl+K
            opens the palette from anywhere. */}
        {searchable && shellKind === "desktop" && reference === undefined ? (
          <BandSearch onOpen={() => setPaletteOpen(true)} />
        ) : null}
      </div>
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
          data={searchable ? { ...drawer, onSearch: () => setPaletteOpen(true) } : drawer}
        />
      ) : null}
      {/* The strip's account avatar opens the account sheet on its own (no drawer on the Duo). */}
      {stripAccountSheet}
      {commands ? (
        <CommandPalette open={paletteOpen} onOpenChange={setPaletteOpen} groups={commands} />
      ) : null}
    </ShellPageContext.Provider>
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
