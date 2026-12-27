import type { MenuItem } from "../overlays/index";

/** A menu item promoted to a card or row button keeps its management boundary. */
export function promotedAction(item: Exclude<MenuItem, "separator">, loading: boolean) {
  return {
    label: item.label,
    desktopOnly: item.desktopOnly === true,
    ...(loading ? { loading: true } : {}),
    ...(item.href !== undefined ? { href: item.href } : {}),
    ...(item.onSelect ? { onSelect: item.onSelect } : {}),
  };
}
