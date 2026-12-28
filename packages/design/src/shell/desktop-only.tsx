import type { ReactNode } from "react";
import type { MenuItem } from "../overlays/menus";
import { useManagementHandoff } from "./touch";

export type DesktopOnlyProps = {
  /** What the mobile shell does not get (an admin's configuration action, a form card). */
  children: ReactNode;
  /** What the mobile shell gets in its place (a read-only value); nothing when left out. */
  fallback?: ReactNode;
};

/**
 * The native touch shell may render a read-only fallback for a management action (§6.72).
 * SSR marks the action for the shell's pre-paint rule. Browsers keep it on every pointer.
 */
export function DesktopOnly({ children, fallback }: DesktopOnlyProps) {
  const handoff = useManagementHandoff();
  if (handoff === true) return fallback === undefined ? null : fallback;
  if (handoff === false) return <>{children}</>;
  return (
    <span className="cb-desktop-only" data-desktop-only="">
      {children}
    </span>
  );
}

/** The items the mobile shell keeps: those not marked `desktopOnly` (all of them elsewhere). */
export function withoutDesktopOnly<T extends { desktopOnly?: boolean | undefined }>(
  items: readonly T[],
  handoff: boolean | null,
): T[] {
  return handoff === true ? items.filter((i) => i.desktopOnly !== true) : [...items];
}

/** {@link withoutDesktopOnly} for menu items, submenus included (an emptied submenu is dropped). */
export function menuWithoutDesktopOnly(
  items: readonly MenuItem[],
  handoff: boolean | null,
): MenuItem[] {
  if (handoff !== true) return [...items];
  return items.flatMap((i): MenuItem[] => {
    if (i === "separator") return [i];
    if (i.desktopOnly === true) return [];
    if (i.submenu !== undefined) {
      const sub = menuWithoutDesktopOnly(i.submenu, handoff);
      return sub.length === 0 ? [] : [{ ...i, submenu: sub }];
    }
    return [i];
  });
}
