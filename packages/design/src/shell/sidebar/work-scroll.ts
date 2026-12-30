// A recheck can restore focus offscreen after a manual scroll, even while focus was
// on the body. Only that synchronous focusin should preserve the viewer's position.
const restoring = new WeakMap<Element, HTMLElement>();

export function restoreWorkspaceFocus(el: HTMLElement, preservedScroller: HTMLElement | null) {
  if (preservedScroller) restoring.set(el, preservedScroller);
  try {
    el.focus({ preventScroll: !!preservedScroller });
  } finally {
    restoring.delete(el);
  }
}

function outside(scroller: HTMLElement, active: Element) {
  const box = scroller.getBoundingClientRect();
  const item = active.getBoundingClientRect();
  return item.bottom <= box.top || item.top >= box.bottom;
}

/** The middle has no box at regular heights. Changing scroll containers does not
 * refocus the active control, so browsers can leave it outside the new viewport. */
export function followWorkspaceFocus(middle: HTMLElement) {
  let height = middle.clientHeight;
  let scrolledAway = false;
  const onFocus = () => {
    const active = document.activeElement;
    if (!active) return;
    const scroller = restoring.get(active);
    scrolledAway = !!scroller && outside(scroller, active);
  };
  const onScroll = (event: Event) => {
    const target = event.target;
    const active = document.activeElement;
    // A resize can clamp the offset before ResizeObserver delivers the new size.
    if (
      !(target instanceof HTMLElement) ||
      !active ||
      !target.contains(active) ||
      middle.clientHeight !== height
    )
      return;
    scrolledAway = outside(target, active);
  };
  const observer = new ResizeObserver(() => {
    const previous = height;
    height = middle.clientHeight;
    const active = document.activeElement;
    if (height === previous || scrolledAway || !active || !middle.contains(active)) return;
    active.scrollIntoView({ block: "nearest", inline: "nearest" });
  });
  observer.observe(middle);
  middle.addEventListener("focusin", onFocus);
  middle.addEventListener("scroll", onScroll, true);
  return () => {
    observer.disconnect();
    middle.removeEventListener("focusin", onFocus);
    middle.removeEventListener("scroll", onScroll, true);
  };
}
