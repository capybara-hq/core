import { SIZES } from "../tokens";
import type { SizeClass } from "./size-class";

export function morePlacement(size: SizeClass | null) {
  return size === "compact"
    ? { side: "bottom" as const, sideOffset: SIZES.space[1] }
    : { side: "right" as const, sideOffset: SIZES.space[3] };
}

/** Let inline fields handle Escape, including composition, before dismissing their overlay. */
export function keepSidebarEdit(event: KeyboardEvent) {
  if (
    event.target instanceof Element &&
    event.target.closest('[data-part="rename"], [data-part="filter"] input')
  )
    event.preventDefault();
}
