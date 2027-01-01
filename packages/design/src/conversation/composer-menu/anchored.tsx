import { type JSX, type RefObject, useEffect, useLayoutEffect, useRef } from "react";
import { activationKeys } from "../../controls/activation";
import { useDesignT } from "../../provider";
import { menuPlacement } from "../menu";
import { Footer, Lead, LevelHead, List, LoadingRows, SearchField } from "./list";
import type { ComposerMenuController, ComposerMenuProps } from "./types";

/** Keep the source actions independently scrollable while switching picker content. */
function AddActions({ panel }: { panel: NonNullable<ComposerMenuProps["panel"]> }) {
  const t = useDesignT();
  return (
    <fieldset className="cb-cmm-actions" aria-label={t("composerMenu.title.plus")}>
      {panel.groups.map((g) => (
        <div key={g.id}>
          {g.label ? <div className="cb-cmm-group-label">{g.label}</div> : null}
          {g.loading ? <LoadingRows /> : null}
          {g.items.map((item) => (
            <button
              type="button"
              key={item.id}
              className="cb-cmm-action"
              aria-pressed={panel.activeId === item.id}
              disabled={item.disabled}
              title={item.description}
              onClick={item.onSelect}
            >
              <Lead item={item} />
              <span className="cb-cmm-label">{item.label}</span>
            </button>
          ))}
        </div>
      ))}
    </fieldset>
  );
}

/** A centered new chat lives in a scrollport below the title bar. */
function visibleBounds(frame: HTMLElement, viewport: VisualViewport | null) {
  let top = viewport?.offsetTop ?? 0;
  let bottom = top + (viewport?.height ?? window.innerHeight);
  for (let el = frame.parentElement; el; el = el.parentElement) {
    const overflow = getComputedStyle(el).overflowY;
    if (!overflow || overflow === "visible") continue;
    const rect = el.getBoundingClientRect();
    top = Math.max(top, rect.top + el.clientTop);
    bottom = Math.min(bottom, rect.top + el.clientTop + (el.clientHeight || rect.height));
  }
  return { top, bottom };
}

/** Recompute available space when the draft grows or a docked keyboard changes the viewport. */
function useMenuBounds(ref: RefObject<HTMLDivElement | null>, fixed: boolean) {
  useLayoutEffect(() => {
    const node = ref.current;
    const frame = node?.closest<HTMLElement>('[data-part="composer"]');
    if (!node || !frame || fixed) return;
    const viewport = window.visualViewport;
    const update = (event?: Event) => {
      if (event?.target instanceof Node && node.contains(event.target)) return;
      const bounds = frame.getBoundingClientRect();
      const { top, bottom } = visibleBounds(frame, viewport);
      const { side, maxHeight } = menuPlacement({
        triggerTop: bounds.top - top,
        triggerBottom: bounds.bottom - top,
        viewportHeight: bottom - top,
        // Reserve the full cap, so a new query cannot move the picker to the opposite side.
        contentHeight: Number.POSITIVE_INFINITY,
        prefer: "top",
        gap: 8,
      });
      node.dataset.side = side;
      node.style.setProperty("--cb-cmm-room", `${maxHeight}px`);
    };
    update();
    const observer =
      typeof ResizeObserver === "function" ? new ResizeObserver(() => update()) : null;
    for (let el: HTMLElement | null = frame; el; el = el.parentElement) observer?.observe(el);
    window.addEventListener("scroll", update, true);
    window.addEventListener("resize", update);
    viewport?.addEventListener("resize", update);
    viewport?.addEventListener("scroll", update);
    return () => {
      observer?.disconnect();
      window.removeEventListener("scroll", update, true);
      window.removeEventListener("resize", update);
      viewport?.removeEventListener("resize", update);
      viewport?.removeEventListener("scroll", update);
    };
  }, [ref, fixed]);
}

function PickerPanel({
  p,
  controller,
  title,
  panel,
}: {
  p: ComposerMenuProps;
  controller: ComposerMenuController;
  title: string;
  panel: NonNullable<ComposerMenuProps["panel"]>;
}) {
  const field = useRef<HTMLInputElement>(null);
  const level = p.level ?? panel;
  useLayoutEffect(() => {
    const previous = document.activeElement;
    const input = field.current;
    input?.focus({ preventScroll: true });
    return () => {
      if (previous instanceof HTMLElement && document.activeElement === input)
        previous.focus({ preventScroll: true });
    };
  }, []);
  return (
    <div
      className="cb-cmm-panel"
      role="dialog"
      aria-label={title}
      data-part="composer-picker-panel"
      {...activationKeys}
      onKeyDown={(e) => {
        if (e.key === "Escape" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
          e.preventDefault();
          e.stopPropagation();
          level.onBack();
        }
      }}
    >
      <AddActions panel={panel} />
      <div className="cb-cmm-picker">
        <LevelHead level={level} />
        <SearchField p={p} controller={controller} field={field} />
        <div className="cb-cmm-scroll">
          <List p={p} controller={controller} title={title} />
        </div>
      </div>
    </div>
  );
}

/**
 * The anchored form. It closes when the person leaves the composer: a press outside the composer
 * frame (the menu is inside it), or the focus moving to an element outside it (Tab, a click on
 * another control). The focus leaving the window (another tab, another app) keeps it open.
 */
export function AnchoredMenu({
  fixed,
  p,
  controller,
  title,
}: {
  fixed: boolean;
  p: ComposerMenuProps;
  controller: ComposerMenuController;
  title: string;
}): JSX.Element {
  const ref = useRef<HTMLDivElement>(null);
  useMenuBounds(ref, fixed);
  const close = useRef(p.onClose);
  close.current = p.onClose;
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const frame = el.closest<HTMLElement>('[data-part="composer"]') ?? el;
    const inside = (n: EventTarget | null) => n instanceof Node && frame.contains(n);
    const onPointerDown = (e: PointerEvent) => {
      if (!inside(e.target)) close.current();
    };
    const onFocusOut = (e: FocusEvent) => {
      if (e.relatedTarget !== null && !inside(e.relatedTarget)) close.current();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    frame.addEventListener("focusout", onFocusOut);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      frame.removeEventListener("focusout", onFocusOut);
    };
  }, []);
  return (
    <div ref={ref} className="cb-cmm" data-part="composer-menu" data-kind={p.kind}>
      {p.panel ? (
        <PickerPanel p={p} controller={controller} title={title} panel={p.panel} />
      ) : (
        <>
          {p.level ? <LevelHead level={p.level} /> : null}
          <div className="cb-cmm-scroll">
            <List p={p} controller={controller} title={title} />
          </div>
          <Footer p={p} controller={controller} />
        </>
      )}
    </div>
  );
}
