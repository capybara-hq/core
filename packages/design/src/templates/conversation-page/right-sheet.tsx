import * as RD from "@radix-ui/react-dialog";
import {
  type CSSProperties,
  type HTMLAttributes,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  type Ref,
  useRef,
} from "react";
import { overlayKeys } from "../../controls/activation";
import { IconButton } from "../../controls/button";
import { PropertiesPanel, PropertySection, RightPanel } from "../../conversation/panels";
import { RightFullContext, RightPushedContext } from "../../conversation/right-full";
import { Icon } from "../../icons/icon";
import { BoxScope } from "../../layout/box";
import { useDragDismiss } from "../../overlays/drag";
import type { useFocusReturn } from "../../overlays/focus-return";
import { useDesignT } from "../../provider";
import { DragFill } from "../../shell/drag-fill";
import { CHAT_MIN, PANEL_MIN } from "./panel-width";
import type { ConversationPageProps } from "./types";

export function PropertiesSheetHead({ onClose }: { onClose(): void }) {
  const t = useDesignT();
  // In a sheet the properties panel has its own head with ×: on a phone the sheet covers the window,
  // so there is no scrim to tap and the title bar's toggle is hidden under it.
  return (
    <header className="cb-rpanel-head cb-conv-sheet-head" data-part="sheet-head">
      <span className="cb-rpanel-title-text cb-rpanel-title-plain">{t("props.label")}</span>
      <span className="cb-rpanel-grow" />
      <IconButton label={t("overlay.close")} icon={<Icon name="x" size={16} />} onClick={onClose} />
    </header>
  );
}

export function useRightAreaNodes({
  right,
  properties,
  panel,
  loadingRightArea,
  onCloseRight,
}: {
  right: ConversationPageProps["right"];
  properties: ReactNode;
  panel: ReactNode;
  loadingRightArea: NonNullable<ConversationPageProps["loading"]>["rightArea"];
  onCloseRight(): void;
}) {
  const t = useDesignT();
  const loadingRight = loadingRightArea !== undefined && loadingRightArea !== false;
  const rightTitle =
    typeof loadingRightArea === "object" && loadingRightArea.title !== undefined
      ? loadingRightArea.title
      : t("panel.label");
  const propertiesNode = loadingRight ? (
    <PropertiesPanel>
      <PropertySection title={t("props.context")} state="loading" />
    </PropertiesPanel>
  ) : (
    properties
  );
  const panelNode = loadingRight ? (
    <RightPanel title={rightTitle} state="loading" onClose={onCloseRight} />
  ) : (
    panel
  );
  let rightNode: ReactNode = null;
  if (right === "properties") rightNode = propertiesNode;
  else if (right === "panel") rightNode = panelNode;

  return { loadingRight, propertiesNode, panelNode, rightNode };
}

export function RightAreaPanelSlot({
  slotRef,
  full,
  shown,
  content,
  dragging,
  onKey,
  onPointerDown,
  onPointerMove,
  onPointerUp,
  panelNode,
}: {
  slotRef: Ref<HTMLDivElement>;
  full: boolean;
  shown: number;
  content: number;
  dragging: boolean;
  onKey(e: KeyboardEvent<HTMLDivElement>): void;
  onPointerDown(e: PointerEvent<HTMLDivElement>): void;
  onPointerMove(e: PointerEvent<HTMLDivElement>): void;
  onPointerUp(): void;
  panelNode: ReactNode;
}) {
  const t = useDesignT();
  return (
    <div
      ref={slotRef}
      className="cb-conv-panel"
      data-part="panel-slot"
      data-conversation-panel=""
      data-full={full ? "true" : undefined}
      style={{ "--cb-conv-panel-w": `${shown}px` } as CSSProperties}
    >
      {/* Children keep their places in both modes (null while maximised): the panel after
          them is never mounted again by a full-mode switch. */}
      {full ? null : (
        // biome-ignore lint/a11y/useSemanticElements: a focusable, adjustable splitter, not an <hr>
        <div
          className="cb-conv-resize"
          role="separator"
          aria-orientation="vertical"
          aria-label={t("panel.resize")}
          aria-valuemin={PANEL_MIN}
          aria-valuemax={content > 0 ? Math.max(PANEL_MIN, content - CHAT_MIN) : undefined}
          aria-valuenow={shown}
          tabIndex={0}
          data-dragging={dragging ? "true" : undefined}
          onKeyDown={onKey}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerUp}
        />
      )}
      {/* The strip above the panel when end window controls take the top row (none on
          macOS): a drag filler, as high as that row. Maximised, the panel is under the
          title bar. */}
      {full ? null : <DragFill />}
      <RightFullContext.Provider value={full}>{panelNode}</RightFullContext.Provider>
    </div>
  );
}

export function RightAreaPushed({
  inShell,
  right,
  onCloseRight,
  rightNode,
}: {
  inShell: boolean;
  right: "none" | "properties" | "panel";
  onCloseRight(): void;
  rightNode: ReactNode;
}) {
  const t = useDesignT();
  return (
    <section
      className="cb-conv-pushed"
      data-part="pushed"
      data-conversation-panel=""
      data-shell={inShell ? "true" : undefined}
      aria-label={t("panel.label")}
    >
      {inShell ? null : (
        <div className="cb-conv-pushed-bar" data-part="pushed-bar">
          <IconButton
            label={t("panel.back")}
            icon={<Icon name="chevron-left" size={16} />}
            density="default"
            onClick={onCloseRight}
          />
          {right === "properties" ? (
            <span className="cb-rpanel-title-text cb-rpanel-title-plain">{t("props.label")}</span>
          ) : null}
        </div>
      )}
      <div className="cb-conv-pushed-body" data-part="pushed-body">
        <RightPushedContext.Provider value={true}>{rightNode}</RightPushedContext.Provider>
      </div>
    </section>
  );
}

export function RightAreaSheet({
  open,
  full,
  reference,
  focusReturn,
  head,
  onCloseRight,
  rightNode,
}: {
  open: boolean;
  full: boolean;
  reference?: boolean | undefined;
  focusReturn: ReturnType<typeof useFocusReturn>;
  head?: ReactNode | undefined;
  onCloseRight(): void;
  rightNode: ReactNode;
}) {
  const t = useDesignT();
  let body: ReactNode = null;
  if (open && reference) {
    body = (
      <>
        <div className="cb-conv-scrim" data-inline="true" data-part="scrim" />
        <SheetContent inline label={t("panel.label")} focusReturn={focusReturn} head={head}>
          {rightNode}
        </SheetContent>
      </>
    );
  } else if (open) {
    body = (
      <RD.Portal>
        <DraggableRightSheet
          label={t("panel.label")}
          focusReturn={focusReturn}
          head={head}
          onDismiss={onCloseRight}
        >
          {rightNode}
        </DraggableRightSheet>
      </RD.Portal>
    );
  }
  return (
    // Kept mounted in sheet mode so closing runs Radix's close path (focus goes back to the
    // title-bar icon that opened it).
    <RD.Root
      open={open && !full}
      modal={!reference}
      onOpenChange={(o) => {
        if (!o) onCloseRight();
      }}
    >
      {body}
    </RD.Root>
  );
}

/**
 * The right area as a side sheet (spec §6.7): the scrim and the sheet, which follows the finger
 * to the right; a release past 40 % of its width closes it, the scrim fading as it goes.
 */
function DraggableRightSheet({
  label,
  focusReturn,
  head,
  onDismiss,
  children,
}: {
  label: string;
  focusReturn: ReturnType<typeof useFocusReturn>;
  head?: ReactNode | undefined;
  onDismiss(): void;
  children?: ReactNode | undefined;
}) {
  const sheet = useRef<HTMLDivElement | null>(null);
  const drag = useDragDismiss({
    axis: "x",
    size: () => sheet.current?.offsetWidth ?? 0,
    onDismiss,
  });
  return (
    <>
      <RD.Overlay className="cb-conv-scrim" data-part="scrim" {...drag.scrimProps} />
      <SheetContent
        label={label}
        focusReturn={focusReturn}
        head={head}
        contentRef={sheet}
        {...drag.handleProps}
        {...drag.panelProps}
      >
        {children}
      </SheetContent>
    </>
  );
}

function SheetContent({
  inline,
  label,
  focusReturn,
  head,
  contentRef,
  children,
  ...rest
}: HTMLAttributes<HTMLDivElement> & {
  inline?: boolean | undefined;
  contentRef?: Ref<HTMLDivElement> | undefined;
  label: string;
  focusReturn: ReturnType<typeof useFocusReturn>;
  /** A head row drawn above the content (the properties sheet's title and ×). */
  head?: ReactNode | undefined;
}) {
  return (
    <RD.Content
      {...overlayKeys}
      {...rest}
      ref={contentRef}
      className="cb-conv-sheet"
      data-part="sheet"
      data-inline={inline ? "true" : undefined}
      aria-describedby={undefined}
      // Drawn in place for the reference set: never steal focus or close on outside clicks.
      {...(inline
        ? {
            onOpenAutoFocus: (e: Event) => e.preventDefault(),
            onInteractOutside: (e: Event) => e.preventDefault(),
          }
        : { onOpenAutoFocus: focusReturn.capture, onCloseAutoFocus: focusReturn.restore })}
    >
      <RD.Title className="cb-sr-only">{label}</RD.Title>
      {head}
      {/* The sheet is a box: the properties sections inside draw as heading and hairline groups
          (a RightPanel resets this: a full-height pane holds content like a page). */}
      <BoxScope kind="properties-sheet">{children}</BoxScope>
    </RD.Content>
  );
}
