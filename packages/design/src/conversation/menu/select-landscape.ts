import type { RefObject } from "react";
import { readTouch } from "../../shell/touch";

type Insets = Record<"top" | "right" | "bottom" | "left", number>;

function needsColumns(vv: VisualViewport, anchor: DOMRect, pad: Insets, gap: number) {
  // Safari can shrink innerHeight to the keyboard-reduced height too. The short
  // screen edge still gives a lower bound on the unoccluded landscape height.
  const fullHeight = Math.max(window.innerHeight, Math.min(screen.width, screen.height));
  if (vv.scale !== 1 || vv.width < 480 || vv.width <= fullHeight || fullHeight - vv.height < 120)
    return false;

  // A touch filter (44), one web option (36, or 44 in native navigation),
  // a 4px gap and 5px of frame on each edge.
  const stack = document.documentElement.hasAttribute("data-native-nav") ? 102 : 94;
  const above = Math.min(anchor.top - gap - vv.offsetTop, vv.height - pad.bottom) - pad.top;
  const below = vv.height - pad.bottom - Math.max(anchor.bottom + gap - vv.offsetTop, pad.top);
  return Math.max(above, below) < stack;
}

function placeColumns(wrapper: HTMLElement, vv: VisualViewport, pad: Insets) {
  // The measured padding includes the menu clearance inside each safe edge.
  const roomWidth = Math.max(0, vv.width - pad.left - pad.right);
  const roomHeight = Math.max(0, vv.height - pad.top - pad.bottom);
  const preferredWidth = vv.width - 2 * (16 + Math.ceil(vv.width * 0.08));
  const width = Math.min(680, preferredWidth, roomWidth);
  const height = Math.min(86, roomHeight);
  const top = vv.offsetTop + pad.top + (roomHeight - height) / 2;
  const left = vv.offsetLeft + pad.left + (roomWidth - width) / 2;
  for (const [key, value] of Object.entries({ top, left, width, height })) {
    wrapper.style.setProperty(`--cb-select-${key}`, `${value}px`);
  }
  wrapper.dataset.selectSplit = "true";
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
  if (!vv || !wrapper || typeof padding === "number" || !readTouch()) return;

  let frame = 0;
  const update = () => {
    frame = 0;
    const anchor = trigger.getBoundingClientRect();
    if (filter === document.activeElement && needsColumns(vv, anchor, padding, gap)) {
      placeColumns(wrapper, vv, padding);
      wasSplit.current = true;
    } else if (wasSplit.current) {
      wasSplit.current = false;
      delete wrapper.dataset.selectSplit;
      // Rotation can restore the old scroll position after the layout viewport resizes.
      if (
        filter === document.activeElement &&
        vv.scale === 1 &&
        (anchor.top < vv.offsetTop || anchor.bottom > vv.offsetTop + vv.height)
      ) {
        trigger.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
      }
    }
  };
  const schedule = () => {
    if (!frame) frame = requestAnimationFrame(update);
  };
  update();
  vv.addEventListener("resize", schedule);
  vv.addEventListener("scroll", schedule);
  window.addEventListener("resize", schedule);
  window.addEventListener("scroll", schedule, true);
  filter.addEventListener("focus", schedule);
  filter.addEventListener("blur", schedule);
  return () => {
    cancelAnimationFrame(frame);
    vv.removeEventListener("resize", schedule);
    vv.removeEventListener("scroll", schedule);
    window.removeEventListener("resize", schedule);
    window.removeEventListener("scroll", schedule, true);
    filter.removeEventListener("focus", schedule);
    filter.removeEventListener("blur", schedule);
    delete wrapper.dataset.selectSplit;
  };
}
