import type { ReactNode } from "react";
import type { MenuItem } from "../overlays/menus";
import { useTouch } from "./touch";

export type DesktopOnlyProps = {
  /** What a touch device does not get (an admin's configuration action, a form card). */
  children: ReactNode;
  /** What a touch device gets in its place (a read-only value); nothing when left out. */
  fallback?: ReactNode;
};

/**
 * Content that is absent on a touch device (spec §6.72, workspace nav decision 2026-12-05: on a
 * phone or tablet the admins' configuration actions are not there, not disabled). The pointer
 * decides (`TOUCH_QUERY`), never the width: a narrow desktop window keeps it. The server render
 * and the hydration render draw both forms and CSS shows one (`data-desktop-only` /
 * `data-touch-only`, no box of their own); after hydration only one is mounted.
 */
export function DesktopOnly({ children, fallback }: DesktopOnlyProps) {
  const touch = useTouch();
  if (touch === true) return fallback === undefined ? null : <>{fallback}</>;
  if (touch === false) return <>{children}</>;
  return (
    <>
      <span className="cb-desktop-only" data-desktop-only="">
        {children}
      </span>
      {fallback === undefined ? null : (
        <span className="cb-touch-only" data-touch-only="">
          {fallback}
        </span>
      )}
    </>
  );
}

/** The items a touch device keeps: those not marked `desktopOnly` (all of them elsewhere). */
export function withoutDesktopOnly<T extends { desktopOnly?: boolean | undefined }>(
  items: readonly T[],
  touch: boolean | null,
): T[] {
  return touch === true ? items.filter((i) => i.desktopOnly !== true) : [...items];
}

/** {@link withoutDesktopOnly} for menu items, submenus included (an emptied submenu is dropped). */
export function menuWithoutDesktopOnly(
  items: readonly MenuItem[],
  touch: boolean | null,
): MenuItem[] {
  if (touch !== true) return [...items];
  return items.flatMap((i): MenuItem[] => {
    if (i === "separator") return [i];
    if (i.desktopOnly === true) return [];
    if (i.submenu !== undefined) {
      const sub = menuWithoutDesktopOnly(i.submenu, touch);
      return sub.length === 0 ? [] : [{ ...i, submenu: sub }];
    }
    return [i];
  });
}
