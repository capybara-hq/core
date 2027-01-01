import * as RD from "@radix-ui/react-dialog";
import { type MouseEvent, type ReactNode, useRef } from "react";
import { overlayKeys } from "../../controls/activation";
import { IconButton } from "../../controls/index";
import { Icon } from "../../icons/icon";
import { useDragDismiss } from "../../overlays/drag";
import { useFocusReturn } from "../../overlays/focus-return";
import { useDesignT } from "../../provider";
import { Conversations } from "../sidebar-conversations";
import { keepSidebarEdit } from "../sidebar-overlay";
import type { SidebarProps } from "./types";

/**
 * The medium rail's drawer (spec §6.13, maintainer decision 2026-11-21): the full sidebar over the
 * content from the start edge, over a scrim (the content is not pushed). Inside a desktop shell it
 * starts below the top band, so the band and the window controls stay uncovered. Focus is trapped
 * in it; Esc, the scrim, the sidebar toggle (the rail's, the band's, or the drawer's own) and a
 * choice of a page or a conversation close it.
 */
export function DrawerLayer({ onClose, children }: { onClose(): void; children: ReactNode }) {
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
        {...overlayKeys}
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
        onEscapeKeyDown={(e) => overlayKeys.onEscapeKeyDown(e, keepSidebarEdit)}
        onClick={(e: MouseEvent<HTMLElement>) => {
          if ((e.target as HTMLElement).closest("a[href]")) onClose();
        }}
      >
        <RD.Title className="cb-sr-only">{t("shell.nav")}</RD.Title>
        {children}
      </RD.Content>
    </div>
  );
}

/**
 * The rail's Conversations sheet (spec §6.13): the conversation section over the content from the
 * rail's edge, `layout.sidebar` wide, with no scrim. Esc, the close button, a choice of a
 * conversation and a click outside dismiss it.
 */
export function SheetLayer({ p, onClose }: { p: SidebarProps; onClose(): void }) {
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
        {...overlayKeys}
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
        onEscapeKeyDown={(e) => overlayKeys.onEscapeKeyDown(e, keepSidebarEdit)}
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
