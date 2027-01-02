import {
  type KeyboardEventHandler,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { IconButton } from "../controls/index";
import type { ConvMenuEntry } from "../conversation/menu";
import { ConvMenu } from "../conversation/menu";
import { Tooltip } from "../display/tooltip";
import { Icon } from "../icons/icon";
import { useDesignLink, useDesignT } from "../provider";
import { useWorkspaceShell } from "../workspace/shell";
import type { AppShellProps } from "./app-shell";
import { backTarget, type FloatingLead, routeCommitted } from "./floating-bar";
import { INSET_SETTLE_MS, KEYBOARD_INSET_SETTLED_EVENT } from "./keyboard-settled";
import type { DrawerNavData } from "./nav-drawer";
import { readShellKeyboardInset } from "./pointer";
import type { ShellPage } from "./shell-page";
import { COLLAPSE_SHORTCUT, useSidebarWidthMode } from "./sidebar";
import type { SizeClass } from "./size-class";

export function resolveSidebarMode(
  hydrated: boolean,
  railRef: boolean,
  reference: AppShellProps["reference"],
  widthMode: "rail" | "full" | "none",
): "rail" | "full" | null {
  if (!hydrated) return null;
  if (railRef || (reference === undefined && widthMode === "rail")) return "rail";
  if (reference === undefined && widthMode === "none") return null;
  return "full";
}

export function buildStateTokens(
  hydrated: boolean,
  capState: string | undefined,
  sidebarMode: "rail" | "full" | null,
  sizeClass: SizeClass | null,
  shellKind: string | null,
): string | undefined {
  if (!hydrated) return capState;
  return [
    capState,
    sidebarMode === null ? null : `sidebar=${sidebarMode}`,
    sizeClass && `size=${sizeClass}`,
    shellKind && `shell=${shellKind}`,
  ]
    .filter(Boolean)
    .join(" ");
}

export function mergeShellPages(
  pages: ReadonlyMap<symbol, { page: ShellPage; layer: number }>,
): ShellPage {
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
}

export function resolveCollapseHandler(
  reference: AppShellProps["reference"],
  sizeClass: SizeClass | null,
  onToggleCollapsed: () => void,
  onToggleDrawer: () => void,
): (() => void) | null {
  if (reference !== undefined) return null;
  if (sizeClass === "expanded") return onToggleCollapsed;
  if (sizeClass === "medium") return onToggleDrawer;
  return null;
}

export function resolveFloatingLead({
  inSetup,
  stepsOpen,
  closeSteps,
  openSteps,
  page,
  pushedPage,
  depth,
  pathname,
  drawer,
  onOpenDrawer,
}: {
  inSetup: boolean;
  stepsOpen: boolean;
  closeSteps: () => void;
  openSteps: () => void;
  page: ShellPage;
  pushedPage: boolean;
  depth: number;
  pathname: string | undefined;
  drawer: DrawerNavData | undefined;
  onOpenDrawer: () => void;
}): FloatingLead | undefined {
  let back: (() => void) | "history" | string | undefined;
  if (inSetup && stepsOpen) {
    back = closeSteps;
  } else if (page.onBack !== undefined) {
    back = page.onBack;
  } else if (pushedPage && !inSetup) {
    back = backTarget(page.path ?? [], depth > 0, pathname);
  }
  if (back !== undefined) return { kind: "back", target: back };
  if (inSetup) return { kind: "steps", onOpen: openSteps };
  if (drawer) return { kind: "menu", onOpen: onOpenDrawer, badge: drawer.menuBadge };
  return undefined;
}

function applyKeyboardInset(
  shell: HTMLDivElement,
  inset: number,
  lastInset: { value: number },
  settleTimer: { id: ReturnType<typeof setTimeout> | undefined },
) {
  shell.style.setProperty("--cb-keyboard-inset", `${inset}px`);
  // The root carries the state too: sheets portal to the body, outside the shell.
  const root = document.documentElement;
  root.style.setProperty("--cb-keyboard-inset", `${inset}px`);
  if (inset > 0) root.dataset.keyboard = "open";
  else delete root.dataset.keyboard;
  if (inset !== lastInset.value) {
    lastInset.value = inset;
    // The inset stopped changing (the keyboard's animation ended): fields scroll into view.
    clearTimeout(settleTimer.id);
    settleTimer.id = setTimeout(
      () => window.dispatchEvent(new Event(KEYBOARD_INSET_SETTLED_EVENT)),
      INSET_SETTLE_MS,
    );
  }
  if (inset > 0) shell.dataset.keyboard = "open";
  else delete shell.dataset.keyboard;
}

function isTextFieldFocused(): boolean {
  const active = document.activeElement;
  return (
    active instanceof HTMLElement &&
    (active.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName))
  );
}

/**
 * Keeps `--cb-keyboard-inset` and `data-keyboard` in sync with the visual viewport and scrolls the
 * document back to top once the iOS virtual keyboard closes (spec §4.3).
 */
export function useShellKeyboardInset(
  shellRef: RefObject<HTMLDivElement | null>,
  reference: AppShellProps["reference"],
) {
  useEffect(() => {
    // Catalog shells stack down the page. Their distance below the viewport is not a keyboard.
    if (reference !== undefined || shellRef.current?.closest("[data-ref-block]")) return;
    const vv = window.visualViewport;
    let frame = 0;
    const settleTimer: { id: ReturnType<typeof setTimeout> | undefined } = { id: undefined };
    const lastInset = { value: 0 };
    const update = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        if (vv) {
          const shell = shellRef.current;
          const inset = readShellKeyboardInset(vv, shell?.getBoundingClientRect());
          if (shell) applyKeyboardInset(shell, inset, lastInset, settleTimer);
          if (vv.height < window.innerHeight - 120) return;
        } else if (isTextFieldFocused()) {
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
            if (rect.height > 0 && readShellKeyboardInset(vv, rect) !== lastInset.value) update();
          })
        : null;
    if (shell) observer?.observe(shell);
    document.addEventListener("focusout", update);
    vv?.addEventListener("resize", update);
    vv?.addEventListener("scroll", update);
    return () => {
      observer?.disconnect();
      cancelAnimationFrame(frame);
      clearTimeout(settleTimer.id);
      document.documentElement.style.removeProperty("--cb-keyboard-inset");
      delete document.documentElement.dataset.keyboard;
      document.removeEventListener("focusout", update);
      vv?.removeEventListener("resize", update);
      vv?.removeEventListener("scroll", update);
    };
  }, [reference, shellRef]);
}

export function TopRowSidebarToggle({
  topRowToggle,
  topRowDrawerToggle,
  sidebarDrawerOpen,
  onExpand,
  onToggleDrawer,
}: {
  topRowToggle: boolean;
  topRowDrawerToggle: boolean;
  sidebarDrawerOpen: boolean;
  onExpand: () => void;
  onToggleDrawer: () => void;
}) {
  const t = useDesignT();
  if (topRowToggle) {
    return (
      <div className="cb-shell-rail-toggle">
        <Tooltip content={`${t("sidebar.expand")} ${COLLAPSE_SHORTCUT}`}>
          <IconButton
            label={t("sidebar.expand")}
            icon={<Icon name="panel-left" />}
            part="top-row-expand-toggle"
            onClick={onExpand}
          />
        </Tooltip>
      </div>
    );
  }
  if (topRowDrawerToggle) {
    return (
      <div className="cb-shell-rail-toggle">
        <Tooltip content={`${t("sidebar.show")} ${COLLAPSE_SHORTCUT}`}>
          <IconButton
            label={t("sidebar.show")}
            icon={<Icon name="panel-left" />}
            part="top-row-drawer-toggle"
            aria-expanded={sidebarDrawerOpen}
            aria-haspopup="dialog"
            onClick={onToggleDrawer}
          />
        </Tooltip>
      </div>
    );
  }
  return null;
}

export function FloatingBarTrailing({
  webPath,
  showMenuButton,
  segments,
  pageTitle,
  overflow,
  onOpenDrawer,
}: {
  webPath: boolean;
  showMenuButton: boolean;
  segments: { label: string; href?: string | undefined }[];
  pageTitle: string | undefined;
  overflow: ConvMenuEntry[];
  onOpenDrawer: () => void;
}) {
  const t = useDesignT();
  const Link = useDesignLink();
  return (
    <>
      {webPath ? (
        <div className="cb-web-path" data-part="web-path">
          {showMenuButton ? (
            <IconButton
              label={t("shell.menu")}
              icon={<Icon name="panel-left" />}
              onClick={onOpenDrawer}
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
          {segments.length === 0 ? pageTitle : null}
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
  );
}

export function useSetupSteps(inSetup: boolean, pathname: string | undefined) {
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
  return { stepsOpen, openSteps, closeSteps };
}

export function useRouteSlide(pathname: string | undefined, root: boolean) {
  const [slide, setSlide] = useState<{ direction: "push" | "pop"; n: number } | null>(null);
  const lastRoute = useRef({ pathname, root });
  const uaTransition = useRef<string | null>(null);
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
    setSlide((prev) => {
      if (animated || (root && last.root)) return null;
      return { direction: root ? "pop" : "push", n: ((prev?.n ?? 0) + 1) % 2 };
    });
  }, [pathname, root]);
  return { slide, instantRoute };
}

export function useShellShortcuts(
  searchable: boolean,
  collapseHandler: (() => void) | null,
  onOpenPalette: () => void,
): KeyboardEventHandler<HTMLDivElement> | undefined {
  const collapseKey = useRef<(() => void) | null>(null);
  collapseKey.current = collapseHandler;
  const openPaletteRef = useRef(onOpenPalette);
  openPaletteRef.current = onOpenPalette;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey)) return;
      if (searchable && e.key.toLowerCase() === "k") {
        if (e.isComposing || e.keyCode === 229) return;
        e.preventDefault();
        openPaletteRef.current();
      } else if (e.key === "\\" && collapseKey.current) {
        e.preventDefault();
        collapseKey.current();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [searchable]);

  if (!searchable) return;
  // Lexical maps Ctrl+K to delete-to-end-of-line on macOS. Stop it before the
  // editor's keydown listener runs; cancelling the browser default alone is too late.
  return (event) => {
    const e = event.nativeEvent;
    if (!e.ctrlKey || e.metaKey || e.shiftKey || e.altKey || e.key.toLowerCase() !== "k") return;
    if (e.isComposing || e.keyCode === 229) return;
    const editor =
      event.target instanceof Element && event.target.closest('[data-part="composer-input"]');
    if (!editor || editor.closest('[data-cap-part="shell"]') !== event.currentTarget) return;
    event.preventDefault();
    event.stopPropagation();
    onOpenPalette();
  };
}

export function useShellSidebar(
  workspace: AppShellProps["workspace"],
  pathname: string | undefined,
  sizeClass: SizeClass | null,
  collapsedProp: boolean | undefined,
  onCollapsedChange: AppShellProps["onCollapsedChange"],
) {
  const [legacyDrawer, setLegacyDrawer] = useState(false);
  const drawerOpen = workspace?.drawerOpen ?? legacyDrawer;
  const setDrawerOpen = workspace?.onDrawerOpenChange ?? setLegacyDrawer;
  const drawerRoute = useRef(pathname);
  useEffect(() => {
    if (sizeClass !== "compact" || drawerRoute.current !== pathname) setDrawerOpen(false);
    drawerRoute.current = pathname;
  }, [pathname, sizeClass, setDrawerOpen]);
  const [ownCollapsed, setOwnCollapsed] = useState(false);
  const collapsed = collapsedProp ?? ownCollapsed;
  const setCollapsed = (next: boolean) => {
    if (collapsedProp === undefined) setOwnCollapsed(next);
    onCollapsedChange?.(next);
  };
  // the sidebar's mode by size class (one place: sidebar.tsx)
  const legacyMode = useSidebarWidthMode(collapsed);
  const widthMode = workspace && sizeClass === "medium" && !collapsed ? "full" : legacyMode;
  const shortcutSize = workspace && sizeClass === "medium" ? ("expanded" as const) : sizeClass;
  return { drawerOpen, setDrawerOpen, collapsed, setCollapsed, widthMode, shortcutSize };
}

export function useShellLayout({
  workspace,
  sidebar,
  collapsed,
  drawerOpen,
  setDrawerOpen,
  toggle,
  search,
  mainId,
  sizeClass,
  slide,
  titleAway,
}: Pick<AppShellProps, "workspace" | "sidebar"> & {
  collapsed: boolean;
  drawerOpen: boolean;
  setDrawerOpen(open: boolean): void;
  toggle(): void;
  search(): void;
  mainId: string;
  sizeClass: SizeClass | null;
  slide: ReturnType<typeof useRouteSlide>["slide"];
  titleAway: boolean;
}) {
  const t = useDesignT();

  const direct = workspace?.direct;
  const chrome = useWorkspaceShell({
    collapsed,
    drawerOpen: !!workspace && drawerOpen,
    onDrawerOpenChange: setDrawerOpen,
    onToggleSidebar: toggle,
    titleBar: workspace?.titleBar,
  });
  const navigation = workspace?.sidebar((data) =>
    chrome.navigation({
      ...data,
      brand: sidebar.brand?.({ collapsed: false, panel: "full" }),
      onCollapse: toggle,
      onSearch: () => {
        setDrawerOpen(false);
        search();
      },
    }),
  );

  return {
    root: workspace
      ? { className: "cb-shell cb-ws", "data-viewport": "true", ...chrome.root }
      : { className: "cb-shell" },
    navigation,
    skip: (
      <a
        className="cb-skip-link"
        href={`#${mainId}`}
        aria-label={direct ? t("shell.skipToContent") : undefined}
      >
        {direct ? null : t("shell.skipToContent")}
      </a>
    ),
    column: (pageBody: ReactNode, pageHeader: ReactNode) => (
      <div
        className={direct ? "cb-ws-main" : "cb-shell-column"}
        {...(workspace && chrome.panel)}
        data-part={direct ? "panel" : "shell-content"}
        data-title-away={titleAway ? "true" : undefined}
      >
        {direct ? (
          chrome.header
        ) : (
          <>
            {workspace && collapsed && sizeClass !== "compact" && chrome.toggle}
            {pageHeader}
          </>
        )}
        {direct ? (
          <div className="cb-ws-panel" data-part="panel-body">
            <main id={mainId} tabIndex={-1} className="cb-ws-conv">
              {pageBody}
            </main>
          </div>
        ) : (
          <main
            className="cb-shell-main"
            id={mainId}
            tabIndex={-1}
            data-nav={slide ? `${slide.direction}-${slide.n}` : undefined}
          >
            {pageBody}
          </main>
        )}
      </div>
    ),
  };
}
