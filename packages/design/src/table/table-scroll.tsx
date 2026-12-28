import { type JSX, type ReactNode, useRef } from "react";
import { useScrollbarRelayout } from "../display/scrollbar-relayout";

/**
 * The table's sideways (and capped vertical) scroller, kept sized to its scrollbar in WebKit
 * ({@link useScrollbarRelayout}). Its own component: it mounts only once there are rows.
 */
export function TableScroll({ children }: { children: ReactNode }): JSX.Element {
  const ref = useRef<HTMLDivElement>(null);
  useScrollbarRelayout(ref);
  return (
    <div className="cb-table-scroll" ref={ref}>
      {children}
    </div>
  );
}

// Browsers can leave a partially visible button behind the sticky identity or the right edge.
export function revealRowControl(row: HTMLTableRowElement, target: HTMLElement) {
  if (target === row || target.closest("tr") !== row || !target.matches(":focus-visible")) return;
  const scroll = row.closest<HTMLElement>(".cb-table-scroll");
  if (!scroll || scroll.scrollWidth <= scroll.clientWidth) return;
  const cell = target.closest("td");
  const lead = row.querySelector('td[data-lead="true"]');
  if (!cell || !lead || cell === lead || cell.classList.contains("cb-table-check")) return;
  const box = target.getBoundingClientRect();
  const left = lead.getBoundingClientRect().right + 4;
  const right = scroll.getBoundingClientRect().left + scroll.clientWidth - 4;
  if (box.left < left) scroll.scrollLeft += box.left - left;
  else if (box.right > right) scroll.scrollLeft += box.right - right;
}
