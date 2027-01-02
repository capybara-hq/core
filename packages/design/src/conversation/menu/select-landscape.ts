import type { RefObject } from "react";
import { readTouch } from "../../shell/touch";

const MIN_LANDSCAPE_WIDTH = 480;

type Insets = Record<"top" | "right" | "bottom" | "left", number>;

function visualAnchor(trigger: HTMLElement, vv: VisualViewport) {
  const rect = trigger.getBoundingClientRect();
  // Match Floating UI's fixed positioning feature test. WebKit already reports
  // client rects relative to the visual viewport when the keyboard pans it.
  const origin = window.CSS?.supports?.("-webkit-backdrop-filter", "none") ? 0 : vv.offsetTop;
  return {
    top: rect.top - origin,
    bottom: rect.bottom - origin,
    left: rect.left,
    width: rect.width,
  };
}

function needsKeyboardLayout(
  vv: VisualViewport,
  anchor: Pick<DOMRect, "top" | "bottom">,
  pad: Insets,
  gap: number,
) {
  // Safari can shrink innerHeight to the keyboard-reduced height too. The short
  // screen edge still gives a lower bound on the unoccluded landscape height.
  const fullHeight = Math.max(window.innerHeight, Math.min(screen.width, screen.height));
  if (
    vv.scale !== 1 ||
    vv.width < MIN_LANDSCAPE_WIDTH ||
    vv.width <= fullHeight ||
    fullHeight - vv.height < 120
  )
    return false;

  // A touch filter (44), one web option (36, or 44 in native navigation),
  // a 4px gap and 5px of frame on each edge.
  const stack = document.documentElement.hasAttribute("data-native-nav") ? 102 : 94;
  const above = Math.min(anchor.top - gap, vv.height - pad.bottom) - pad.top;
  const below = vv.height - pad.bottom - Math.max(anchor.bottom + gap, pad.top);
  return Math.max(above, below) < stack;
}

function placeKeyboardLayout(
  wrapper: HTMLElement,
  vv: VisualViewport,
  pad: Insets,
  triggerWidth: number,
) {
  // The measured padding includes the menu clearance inside each safe edge.
  const roomWidth = Math.max(0, vv.width - pad.left - pad.right);
  const roomHeight = Math.max(0, vv.height - pad.top - pad.bottom);
  const preferredWidth = vv.width - 2 * (16 + Math.ceil(vv.width * 0.08));
  const width = Math.min(680, Math.max(preferredWidth, triggerWidth), roomWidth);
  // Two 44px touch rows and a 4px gap fit a 100px viewport when the
  // outer clearance drops from 8px to 4px per edge (2px at 96px).
  const rows = roomHeight >= 80;
  const height = rows ? 92 : Math.min(44, roomHeight);
  wrapper.toggleAttribute("data-select-rows", rows);
  const top = vv.offsetTop + pad.top + (roomHeight - height) / 2;
  // A keyboard rotation can leave a nonzero offset even when the visual
  // viewport spans the layout viewport. Only real pan room can move the picker.
  const layoutWidth = document.documentElement.clientWidth || window.innerWidth;
  const panRoom = Math.max(0, layoutWidth - vv.width);
  const pan = Math.min(panRoom, Math.max(0, vv.offsetLeft));
  const left = pan + pad.left + (roomWidth - width) / 2;
  for (const [key, value] of Object.entries({ top, left, width, height })) {
    wrapper.style.setProperty(`--cb-select-${key}`, `${value}px`);
  }
  wrapper.dataset.selectSplit = "true";
}

// Compare client rectangles in the same coordinate space. A fixed popper can
// retain a horizontal viewport offset after Safari retracts the keyboard.
// Shift its child so the measurement never includes our own correction.
function alignWideSelect(
  wrapper: HTMLElement,
  menu: HTMLElement,
  anchor: ReturnType<typeof visualAnchor>,
  vv: VisualViewport,
  pad: Insets,
) {
  const bounds = wrapper.getBoundingClientRect();
  const landscape =
    vv.width >= MIN_LANDSCAPE_WIDTH && vv.width > Math.min(screen.width, screen.height);
  const alignedWidth = bounds.width > 0 && Math.abs(bounds.width - anchor.width) < 1;
  let shift = 0;
  if (landscape && alignedWidth && vv.scale === 1) {
    const start = document.documentElement.getBoundingClientRect().left + pad.left;
    const end = start + vv.width - pad.left - pad.right - bounds.width;
    if (end >= start) shift = Math.min(end, Math.max(start, anchor.left)) - bounds.left;
  }
  menu.style.translate = Math.abs(shift) >= 1 ? `${shift}px` : "";
}

/** Keep the same input and Radix focus scope through keyboard and orientation changes. */
export function followSelectKeyboard(
  trigger: HTMLElement,
  filter: HTMLInputElement,
  padding: Insets | number,
  gap: number,
  wasSplit: RefObject<boolean>,
) {
  const vv = window.visualViewport;
  const wrapper = filter.closest<HTMLElement>("[data-radix-popper-content-wrapper]");
  const menu = filter.closest<HTMLElement>('[role="listbox"]');
  if (!vv || !wrapper || !menu || typeof padding === "number" || !readTouch()) return;

  let frame = 0;
  const update = () => {
    frame = 0;
    const anchor = visualAnchor(trigger, vv);
    if (filter === document.activeElement && needsKeyboardLayout(vv, anchor, padding, gap)) {
      placeKeyboardLayout(wrapper, vv, padding, anchor.width);
      wasSplit.current = true;
    } else if (wasSplit.current) {
      wasSplit.current = false;
      delete wrapper.dataset.selectSplit;
      delete wrapper.dataset.selectRows;
      // Rotation can restore the old scroll position after the layout viewport resizes.
      if (
        filter === document.activeElement &&
        vv.scale === 1 &&
        (anchor.top < 0 || anchor.bottom > vv.height)
      ) {
        trigger.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
      }
    }
    // The keyboard layout is centered in the visible region. A trigger
    // partially scrolled out of view during rotation must not pull it aside.
    if (wasSplit.current) menu.style.translate = "";
    else alignWideSelect(wrapper, menu, anchor, vv, padding);
  };
  const schedule = () => {
    if (!frame) frame = requestAnimationFrame(update);
  };
  update();
  // Radix can finish positioning after the viewport resize event.
  let transform = wrapper.style.transform;
  const observer = new MutationObserver(() => {
    if (transform === wrapper.style.transform) return;
    transform = wrapper.style.transform;
    schedule();
  });
  observer.observe(wrapper, { attributeFilter: ["style"] });
  vv.addEventListener("resize", schedule);
  vv.addEventListener("scroll", schedule);
  window.addEventListener("resize", schedule);
  window.addEventListener("scroll", schedule, true);
  filter.addEventListener("focus", schedule);
  filter.addEventListener("blur", schedule);
  return () => {
    observer.disconnect();
    menu.style.translate = "";
    cancelAnimationFrame(frame);
    vv.removeEventListener("resize", schedule);
    vv.removeEventListener("scroll", schedule);
    window.removeEventListener("resize", schedule);
    window.removeEventListener("scroll", schedule, true);
    filter.removeEventListener("focus", schedule);
    filter.removeEventListener("blur", schedule);
    delete wrapper.dataset.selectSplit;
    delete wrapper.dataset.selectRows;
  };
}

function revealFirstMatch(list: HTMLElement) {
  const option = list.querySelector('[role="option"]');
  if (!option) return;
  const row = option.getBoundingClientRect();
  const bounds = list.getBoundingClientRect();
  if (row.top < bounds.top) list.scrollTop += Math.floor(row.top - bounds.top);
  else if (row.bottom > bounds.bottom) list.scrollTop += Math.ceil(row.bottom - bounds.bottom);
}

/** Safari may report even a negative visual height after rotating with the keyboard open. */
export function guardSelectRotation(filter: HTMLInputElement, list: HTMLElement) {
  const vv = window.visualViewport;
  if (!vv || !readTouch()) return;

  // The keyboard can make portrait wider than it is tall. Compare with the
  // screen's short edge instead, including Safari's fixed portrait screen size.
  const portrait = () => vv.scale === 1 && vv.width <= Math.min(screen.width, screen.height);
  let portraitFocus = filter === document.activeElement && portrait();
  let composing = false;
  let restoring = false;
  let expiry = 0;
  let settled = 0;
  const cancel = () => {
    window.clearTimeout(expiry);
    window.clearTimeout(settled);
    expiry = 0;
    portraitFocus = false;
  };
  const expire = () => {
    cancel();
    // Safari can deliver the portrait resize before the orientation event.
    // Keep the same focused filter eligible for the next landscape turn.
    portraitFocus = filter === document.activeElement && !composing && portrait();
  };
  const onFocus = () => {
    restoring = false;
    portraitFocus = portrait();
  };
  const startComposition = () => {
    composing = true;
    cancel();
  };
  const endComposition = () => {
    composing = false;
    onFocus();
  };
  const check = () => {
    if (restoring && vv.height >= 100) {
      restoring = false;
      revealFirstMatch(list);
    }
    if (
      expiry &&
      filter === document.activeElement &&
      !composing &&
      vv.scale === 1 &&
      vv.width >= MIN_LANDSCAPE_WIDTH &&
      !portrait() &&
      vv.height < 44
    ) {
      cancel();
      restoring = true;
      filter.blur();
    }
  };
  const resize = () => {
    if (filter === document.activeElement && !composing && portrait()) portraitFocus = true;
    if (!expiry && !restoring) return;
    window.clearTimeout(settled);
    // Let transient undershoots recover to the usable split layout.
    settled = window.setTimeout(check, 180);
  };
  const rotate = () => {
    if (!portraitFocus || composing || filter !== document.activeElement) return;
    cancel();
    // The final keyboard resize can trail the orientation event by half a second.
    expiry = window.setTimeout(expire, 1500);
    resize();
  };
  filter.addEventListener("focus", onFocus);
  filter.addEventListener("blur", cancel);
  filter.addEventListener("compositionstart", startComposition);
  filter.addEventListener("compositionend", endComposition);
  screen.orientation?.addEventListener("change", rotate);
  window.addEventListener("orientationchange", rotate);
  window.addEventListener("resize", resize);
  vv.addEventListener("resize", resize);
  return () => {
    cancel();
    filter.removeEventListener("focus", onFocus);
    filter.removeEventListener("blur", cancel);
    filter.removeEventListener("compositionstart", startComposition);
    filter.removeEventListener("compositionend", endComposition);
    screen.orientation?.removeEventListener("change", rotate);
    window.removeEventListener("orientationchange", rotate);
    window.removeEventListener("resize", resize);
    vv.removeEventListener("resize", resize);
  };
}
