/** The middle has no box at regular heights. Changing scroll containers does not
 * refocus the active control, so browsers can leave it outside the new viewport. */
export function followWorkspaceFocus(middle: HTMLElement) {
  let height = middle.clientHeight;
  let scrolledAway = false;
  const onFocus = () => {
    scrolledAway = false;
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
    const box = target.getBoundingClientRect();
    const item = active.getBoundingClientRect();
    scrolledAway = item.bottom <= box.top || item.top >= box.bottom;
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
