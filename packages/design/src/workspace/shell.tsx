import { useEffect } from "react";
import { guardActivation, isCompositionKey, useEscapeKey } from "../controls/activation";
import { useDesignT } from "../provider";
import { HitArea, ToolGlyph, WorkspaceIcon } from "./glyphs";
import { WorkspaceMenu, WorkspaceToast } from "./overlays";
import { WorkspaceSidebar } from "./sidebar";
import type { WorkspaceShellProps, WorkspaceTitleBarProps } from "./types";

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
export function WorkspaceShell({
  sidebar,
  titleBar,
  collapsed = false,
  drawerOpen = false,
  onToggleSidebar,
  onCloseDrawer,
  onOpenSearch,
  toast,
  children,
}: WorkspaceShellProps) {
  const t = useDesignT();

  useEscapeKey(drawerOpen, onCloseDrawer);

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

  return (
    <>
      <div
        className="cb-ws"
        data-collapsed={collapsed ? "true" : undefined}
        data-drawer={drawerOpen ? "true" : undefined}
      >
        <WorkspaceSidebar {...sidebar} />
        <div
          data-part="sidebar-drawer-scrim"
          className="cb-ws-scrim"
          aria-hidden="true"
          onClick={() => onCloseDrawer?.()}
        />
        <div data-part="panel" className="cb-ws-main">
          <header data-part="title-bar" className="cb-ws-bar">
            <button
              type="button"
              data-part="icon-button"
              className="cb-ws-ib cb-ws-only"
              aria-label={t("ws.openSidebar")}
              title={t("ws.openSidebar")}
              onKeyDownCapture={guardActivation}
              onClick={onToggleSidebar}
            >
              <WorkspaceIcon name="panel-left" size={16} />
              <HitArea />
            </button>
            <TitleControl titleBar={titleBar} />
            <span className="cb-ws-sp" />
          </header>
          <div data-part="panel-body" className="cb-ws-panel">
            <section className="cb-ws-conv">{children}</section>
          </div>
        </div>
      </div>
      <WorkspaceToast toast={toast} />
    </>
  );
}
