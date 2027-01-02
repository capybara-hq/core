import { useEffect, useRef, useState } from "react";
import { guardActivation, isCompositionKey, useEscapeKey } from "../controls/activation";
import { useDragDismiss } from "../overlays/drag";
import { useFocusReturn } from "../overlays/focus-return";
import { FIRST_FOCUSABLE, focusOnOpen } from "../overlays/quiet-focus";
import { useOverlayHistory } from "../overlays/use-overlay-history";
import { useDesignT } from "../provider";
import { useSizeClass } from "../shell/size-class";
import { HitArea, ToolGlyph, WorkspaceIcon } from "./glyphs";
import { WorkspaceMenu, WorkspaceToast } from "./overlays";
import { WorkspaceSidebar } from "./sidebar";
import type { WorkspaceShellProps, WorkspaceTitleBarProps } from "./types";

function focusableIn(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FIRST_FOCUSABLE)].filter(
    (el) => !el.closest("[hidden], [inert], :disabled") && el.tabIndex >= 0,
  );
}

function TitleControl({ titleBar }: { titleBar?: WorkspaceTitleBarProps | undefined }) {
  if (!titleBar?.title) return null;
  const trigger = (
    <button
      type="button"
      data-part="title"
      className="cb-ws-ttl"
      onKeyDownCapture={guardActivation}
    >
      {titleBar.tool ? (
        <ToolGlyph tool={titleBar.tool} colored />
      ) : (
        <WorkspaceIcon name={titleBar.icon ?? "channel"} size={16} />
      )}
      <span className="cb-ws-cut">{titleBar.title}</span>
      <WorkspaceIcon name="chevron-down" size={14} />
      <HitArea />
    </button>
  );
  if (titleBar.menuItems && titleBar.menuItems.length > 0) {
    return <WorkspaceMenu items={titleBar.menuItems} label={titleBar.title} trigger={trigger} />;
  }
  return trigger;
}

/** Shared V2 outer workspace shell: sidebar, drawer scrim, title bar, main panel and toast. */
export function useWorkspaceShell({
  titleBar,
  collapsed = false,
  drawerOpen,
  onDrawerOpenChange,
  onToggleSidebar,
  onCloseDrawer,
  onOpenSearch,
}: Omit<WorkspaceShellProps, "children" | "sidebar">) {
  const t = useDesignT();
  const compact = useSizeClass() === "compact";
  const [ownDrawer, setOwnDrawer] = useState(false);
  const isDrawerOpen = drawerOpen ?? ownDrawer;

  const sidebarRef = useRef<HTMLElement | null>(null);
  const openSidebarRef = useRef<HTMLButtonElement | null>(null);
  const drawerFocus = useFocusReturn(false);
  const drawerCaptured = useRef(false);
  const prevCollapsed = useRef(collapsed);
  const prevDrawer = useRef(false);

  const setDrawer = (next: boolean) => {
    if (next && compact && !isDrawerOpen) {
      drawerFocus.capture();
      drawerCaptured.current = true;
    }
    if (drawerOpen === undefined) setOwnDrawer(next);
    onDrawerOpenChange?.(next);
    if (!next) onCloseDrawer?.();
  };

  const closeDrawer = () => setDrawer(false);

  useOverlayHistory(compact && isDrawerOpen, closeDrawer);
  useEscapeKey(compact && isDrawerOpen, closeDrawer);

  // Desktop collapse/expand focus handoff so focus never stays inside an inert sidebar.
  useEffect(() => {
    if (compact) {
      prevCollapsed.current = collapsed;
      return;
    }
    if (!prevCollapsed.current && collapsed) {
      if (sidebarRef.current?.contains(document.activeElement)) {
        openSidebarRef.current?.focus({ preventScroll: true });
      }
    } else if (prevCollapsed.current && !collapsed) {
      if (document.activeElement === openSidebarRef.current) {
        const collapseBtn = sidebarRef.current?.querySelector<HTMLElement>(
          '[data-part="brand-row"] [data-part="icon-button"]:last-of-type',
        );
        collapseBtn?.focus({ preventScroll: true });
      }
    }
    prevCollapsed.current = collapsed;
  }, [collapsed, compact]);

  // Compact drawer focus open/restore + Tab trap matching Drawer semantics.
  useEffect(() => {
    const active = compact && isDrawerOpen;
    if (!prevDrawer.current && active) {
      if (!drawerCaptured.current) drawerFocus.capture();
      drawerCaptured.current = false;
      focusOnOpen(sidebarRef.current?.querySelector<HTMLElement>(FIRST_FOCUSABLE));
    } else if (prevDrawer.current && !active) {
      drawerCaptured.current = false;
      const inSidebar = sidebarRef.current?.contains(document.activeElement);
      drawerFocus.restore(new Event("close"), inSidebar ? document.activeElement : null);
      if (
        document.activeElement === document.body ||
        sidebarRef.current?.contains(document.activeElement)
      ) {
        openSidebarRef.current?.focus({ preventScroll: true });
      }
    }
    prevDrawer.current = active;
  }, [compact, drawerFocus, isDrawerOpen]);

  useEffect(() => {
    if (!compact || !isDrawerOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Tab" || isCompositionKey(event)) return;
      const side = sidebarRef.current;
      if (!side?.contains(document.activeElement)) return;
      const items = focusableIn(side);
      if (items.length === 0) return;
      const first = items[0];
      const last = items[items.length - 1];
      if (!first || !last) return;
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus({ preventScroll: true });
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus({ preventScroll: true });
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [compact, isDrawerOpen]);

  useEffect(() => {
    if (!onOpenSearch) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (isCompositionKey(event)) return;
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        onOpenSearch();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [onOpenSearch]);

  const drag = useDragDismiss({
    axis: "x",
    size: () => sidebarRef.current?.offsetWidth ?? 0,
    onDismiss: closeDrawer,
    direction: -1,
  });
  const sidebarInert = compact ? !isDrawerOpen : collapsed;
  const panelInert = compact && isDrawerOpen;

  const toggle = (
    <button
      ref={openSidebarRef}
      type="button"
      data-part="icon-button"
      className="cb-ws-ib cb-ws-only"
      aria-label={t("ws.openSidebar")}
      title={t("ws.openSidebar")}
      onKeyDownCapture={guardActivation}
      onClick={() => {
        if (compact) setDrawer(!isDrawerOpen);
        else onToggleSidebar();
      }}
    >
      <WorkspaceIcon name="panel-left" size={16} />
      <HitArea />
    </button>
  );
  return {
    root: {
      "data-collapsed": collapsed ? "true" : undefined,
      "data-drawer": isDrawerOpen ? "true" : undefined,
    },
    navigation: (sidebar: WorkspaceShellProps["sidebar"]) => (
      <>
        <WorkspaceSidebar
          {...sidebar}
          asideRef={sidebarRef}
          drag={panelInert ? drag : undefined}
          inert={sidebarInert}
          onCollapse={compact ? closeDrawer : sidebar.onCollapse}
        />
        <div
          data-part="sidebar-drawer-scrim"
          className="cb-ws-scrim"
          {...(panelInert && drag.scrimProps)}
          aria-hidden="true"
          onClick={closeDrawer}
        />
      </>
    ),
    panel: { inert: panelInert || undefined, "aria-hidden": panelInert || undefined },
    toggle,
    header: (
      <header data-part="title-bar" className="cb-ws-bar">
        {toggle}
        <TitleControl titleBar={titleBar} />
        <span className="cb-ws-sp cb-drag-fill" />
      </header>
    ),
  };
}

export function WorkspaceShell(props: WorkspaceShellProps) {
  const shell = useWorkspaceShell(props);
  return (
    <>
      <div className="cb-ws" data-viewport={props.fillViewport} {...shell.root}>
        {shell.navigation(props.sidebar)}
        <div data-part="panel" className="cb-ws-main" {...shell.panel}>
          {shell.header}
          <div data-part="panel-body" className="cb-ws-panel">
            <section className="cb-ws-conv">{props.children}</section>
          </div>
        </div>
      </div>
      <WorkspaceToast toast={props.toast} />
    </>
  );
}
