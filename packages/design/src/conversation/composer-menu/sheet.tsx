import * as RD from "@radix-ui/react-dialog";
import { type JSX, type ReactNode, useLayoutEffect, useRef } from "react";
import { BottomSheetContent, BottomSheetFrame } from "../../overlays/bottom-sheet";
import { useOverlayHistory } from "../../overlays/use-overlay-history";
import { useDesignT } from "../../provider";
import { isTouchPointer } from "../../shell/pointer";
import { useSizeClass } from "../../shell/size-class";
import { AnchoredMenu } from "./anchored";
import { List, SearchField } from "./list";
import type { ComposerMenuController, ComposerMenuProps } from "./types";

/** The compact sheet's body: the search field over the rows. */
function SheetBody({
  p,
  controller,
  title,
  keepFocus,
}: {
  p: ComposerMenuProps;
  controller: ComposerMenuController;
  title: string;
  /** Set by the sheet that owns this body: the search field had the focus when the body unmounted. */
  keepFocus?: { current: boolean } | undefined;
}): JSX.Element {
  const field = useRef<HTMLInputElement>(null);
  // The sheet keys its pane by page, so a drill (or back) remounts this body: hand the focus on
  // to the new search field when the old one held it.
  useLayoutEffect(() => {
    const input = field.current;
    if (keepFocus?.current) {
      keepFocus.current = false;
      input?.focus();
    }
    return () => {
      if (keepFocus && document.activeElement === input) keepFocus.current = true;
    };
  }, [keepFocus]);
  return (
    <div className="cb-cmm" data-part="composer-menu" data-kind={p.kind} data-form="sheet">
      <SearchField p={p} controller={controller} field={field} />
      <List p={p} controller={controller} title={title} sheet />
    </div>
  );
}

/** The compact form: a bottom sheet with one history entry (the system back closes it). */
function ComposerMenuSheet({
  p,
  controller,
  title,
}: {
  p: ComposerMenuProps;
  controller: ComposerMenuController;
  title: string;
}): JSX.Element {
  const t = useDesignT();
  const keepFocus = useRef(false);
  const page = p.level ?? p.panel;
  useOverlayHistory(true, p.onClose);
  return (
    <RD.Root
      open
      onOpenChange={(o) => {
        if (!o) p.onClose();
      }}
    >
      <BottomSheetContent
        // a level is the sheet's own drill-in (§6.59): its title, a back control, Esc goes back
        title={page?.title ?? title}
        {...(page ? { page: page.title } : {})}
        back={page ? { label: t("composerMenu.back"), onBack: page.onBack } : undefined}
        part="composer-menu-sheet"
        onDismiss={p.onClose}
        // on touch a choice never focuses the composer (its focus pops the keyboard)
        returnFocus={() => !isTouchPointer()}
      >
        <SheetBody p={p} controller={controller} title={title} keepFocus={keepFocus} />
      </BottomSheetContent>
    </RD.Root>
  );
}

/**
 * The composer's menu (spec §6.16.30): as wide as the composer frame, attached `space.2` above it,
 * its list scrolling under `layout.menu-max-height`, the key hints at its foot from 841 up; a
 * bottom sheet with a search field on compact. Render it as `ComposerBox menu.node` while a menu
 * is open, with the controller `useComposerMenu` returned for the same props.
 */
export function ComposerMenu({
  controller,
  referenceSheet,
  referenceAnchored,
  ...p
}: ComposerMenuProps & {
  controller: ComposerMenuController;
  /** The reference set and the catalog only: the compact sheet drawn in place over `page`. */
  referenceSheet?: { page?: ReactNode };
  /**
   * The reference set and the catalog only: the anchored form whatever the size class, so a wide
   * state's block opened in a phone window draws in its cell instead of a portaled sheet.
   */
  referenceAnchored?: boolean;
}): JSX.Element {
  const t = useDesignT();
  const compact = useSizeClass() === "compact";
  const title = p.level?.title ?? p.panel?.title ?? t(`composerMenu.title.${p.kind}`);
  if (referenceSheet) {
    return (
      <BottomSheetFrame
        title={p.level?.title ?? title}
        state="idle"
        share={0}
        page={referenceSheet.page}
        {...(p.level ? { backLabel: t("composerMenu.back") } : {})}
      >
        <SheetBody p={p} controller={controller} title={title} />
      </BottomSheetFrame>
    );
  }
  if (compact && !referenceAnchored)
    return <ComposerMenuSheet p={p} controller={controller} title={title} />;
  return (
    <AnchoredMenu fixed={referenceAnchored === true} p={p} controller={controller} title={title} />
  );
}
