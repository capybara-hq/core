import * as RD from "@radix-ui/react-dialog";
import { type ReactNode, useRef, useState } from "react";
import { overlayKeys } from "../controls/activation";
import { Button, IconButton } from "../controls/index";
import { ObjectMark } from "../display/object-mark";
import { Icon } from "../icons/icon";
import { BoxScope } from "../layout/box";
import { useDesignLink, useDesignT } from "../provider";
import { Dialog } from "./dialog";
import { useDragDismiss } from "./drag";
import { useFocusReturn } from "./focus-return";

export type SheetProps = {
  open: boolean;
  onOpenChange(open: boolean): void;
  title: string;
  /**
   * A 28 px mark before the title, for a thing a plugin brings (an extension): the plugin's
   * declared icon (`image`), else the initial of `text` (spec §6.17).
   */
  mark?: { text: string; image?: string | null };
  meta?: ReactNode;
  width?: 480 | 720;
  openHref?: string;
  tabs?: ReactNode;
  footer?: ReactNode;
  dirty?: boolean;
  /**
   * The head drags the sheet toward its edge and a release past 40 % closes it (spec §6.7). Only
   * where the spec names it; an ordinary Sheet (an admin form) stays put.
   */
  draggable?: boolean;
  children?: ReactNode;
};

export function Sheet({
  open,
  onOpenChange,
  title,
  mark,
  meta,
  width = 480,
  openHref,
  tabs,
  footer,
  dirty,
  draggable = false,
  children,
}: SheetProps) {
  const t = useDesignT();
  const Link = useDesignLink();
  const focusReturn = useFocusReturn();
  const escapeFrom = useRef<Element | null>(null);
  const [confirming, setConfirming] = useState(false);
  const requestClose = () => {
    if (dirty) setConfirming(true);
    else onOpenChange(false);
  };
  const panel = useRef<HTMLDivElement | null>(null);
  // The head drags the sheet toward its edge; a release past 40 % closes it as the close button does.
  const drag = useDragDismiss({
    axis: "x",
    size: () => panel.current?.offsetWidth ?? 0,
    onDismiss: requestClose,
  });
  return (
    <>
      <RD.Root
        open={open}
        modal={false}
        onOpenChange={(o) => {
          if (o) onOpenChange(true);
          else requestClose();
        }}
      >
        <RD.Portal>
          <RD.Content
            {...overlayKeys}
            ref={panel}
            className="cb-sheet"
            data-cap-part="dialog"
            data-width={width}
            aria-describedby={undefined}
            onOpenAutoFocus={() => {
              escapeFrom.current = null;
              focusReturn.capture();
            }}
            onEscapeKeyDown={(event) => {
              overlayKeys.onEscapeKeyDown(event);
              if (!event.defaultPrevented && !dirty) escapeFrom.current = document.activeElement;
            }}
            onCloseAutoFocus={(event) => focusReturn.restore(event, escapeFrom.current)}
            onInteractOutside={(e) => e.preventDefault()}
            {...(draggable ? drag.panelProps : {})}
          >
            <div className="cb-sheet-head" {...(draggable ? drag.handleProps : {})}>
              {mark ? <ObjectMark text={mark.text} image={mark.image ?? null} size={28} /> : null}
              <RD.Title className="cb-sheet-title">{title}</RD.Title>
              {meta ? <span className="cb-sheet-meta">{meta}</span> : null}
              <span className="cb-sheet-actions">
                {openHref ? (
                  <Link
                    className="cb-btn cb-btn-link cb-sheet-open"
                    href={openHref}
                    target="_blank"
                    rel="noreferrer"
                    aria-label={t("overlay.openInNew")}
                    title={t("overlay.openInNew")}
                  >
                    <Icon name="external-link" size={14} />
                  </Link>
                ) : null}
                <IconButton
                  label={t("overlay.close")}
                  icon={<Icon name="x" size={14} />}
                  density="dense"
                  onClick={requestClose}
                />
              </span>
            </div>
            <BoxScope kind="sheet">
              {tabs ? <div className="cb-sheet-tabs">{tabs}</div> : null}
              <div className="cb-sheet-body">{children}</div>
              {footer ? <div className="cb-sheet-foot">{footer}</div> : null}
            </BoxScope>
          </RD.Content>
        </RD.Portal>
      </RD.Root>
      <Dialog
        open={confirming}
        onOpenChange={setConfirming}
        title={t("overlay.discardTitle")}
        initialFocus="cancel"
        footer={
          <>
            <Button variant="ghost" onClick={() => setConfirming(false)}>
              {t("overlay.keepEditing")}
            </Button>
            <Button
              variant="danger-solid"
              onClick={() => {
                setConfirming(false);
                onOpenChange(false);
              }}
            >
              {t("overlay.discard")}
            </Button>
          </>
        }
      />
    </>
  );
}
