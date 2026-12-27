import {
  type FocusEvent,
  type KeyboardEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

/**
 * One roving tab stop for a list (spec §6.11): items carry `data-rove="<key>"`; the item whose
 * key is `stop` (else `fallback`, else the first) has tabIndex 0, the others -1. ↑ / ↓ / Home /
 * End move focus between items; focusing an item makes it the stop.
 */
export function useRoving(fallback: string | undefined) {
  const [stop, setStop] = useState<string | null>(null);
  const holderOf = (keys: readonly string[]) => {
    const current = stop !== null && keys.includes(stop) ? stop : fallback;
    return current !== undefined && keys.includes(current) ? current : keys[0];
  };
  const tabIndexOf = (key: string, keys: readonly string[]) => (key === holderOf(keys) ? 0 : -1);
  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
    if ((e.target as HTMLElement).tagName === "INPUT") return;
    const items = Array.from(
      e.currentTarget.querySelectorAll<HTMLElement>("[data-rove]:not([inert] *)"),
    );
    const at = items.indexOf(document.activeElement as HTMLElement);
    if (at < 0) return;
    e.preventDefault();
    const step = e.key === "ArrowDown" ? 1 : -1;
    let to = Math.min(items.length - 1, Math.max(0, at + step));
    if (e.key === "Home") to = 0;
    if (e.key === "End") to = items.length - 1;
    items[to]?.focus();
  };
  const onFocus = (e: FocusEvent<HTMLElement>) => {
    const key = (e.target as HTMLElement).getAttribute("data-rove");
    if (key !== null) setStop(key);
  };
  return { tabIndexOf, holderOf, onKeyDown, onFocus };
}

const COLLAPSED_KEY = "cap.sidebar.collapsed";
/** At most this many remembered collapsed groups (the most recent toggles). */
const COLLAPSED_CAP = 100;

/**
 * The collapsed groups, per scope in localStorage. The stored set is read in a
 * layout effect, so it applies before the first paint, and read again when the scope changes;
 * storage errors mean "all expanded". `known` is the full list of location keys when every group is
 * loaded (stale ids are then pruned, within this scope only), else null.
 */
export function useCollapsed(
  initial: string[] | undefined,
  known: string[] | null,
  scope: string | undefined,
): [Set<string>, (locationKey: string) => void] {
  const key = scope === undefined ? COLLAPSED_KEY : `${COLLAPSED_KEY}.${scope}`;
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set(initial));
  const knownRef = useRef(known);
  knownRef.current = known;
  const dirty = useRef(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: read on mount and per scope
  useLayoutEffect(() => {
    if (initial) return;
    dirty.current = false;
    try {
      const raw = localStorage.getItem(key);
      const ids: unknown = raw ? JSON.parse(raw) : [];
      setCollapsed(
        new Set(Array.isArray(ids) ? ids.filter((x): x is string => typeof x === "string") : []),
      );
    } catch {
      // Storage blocked or malformed: render expanded.
      setCollapsed(new Set());
    }
  }, [key]);
  // The write happens after a toggle commits, never inside the state updater.
  useEffect(() => {
    if (!dirty.current) return;
    dirty.current = false;
    const k = knownRef.current;
    const ids = [...collapsed].filter((id) => k === null || k.includes(id)).slice(-COLLAPSED_CAP);
    try {
      localStorage.setItem(key, JSON.stringify(ids));
    } catch {
      // Not remembered; the toggle still applies.
    }
  }, [collapsed, key]);
  const toggle = useCallback((locationKey: string) => {
    dirty.current = true;
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(locationKey)) next.delete(locationKey);
      else next.add(locationKey);
      return next;
    });
  }, []);
  return [collapsed, toggle];
}
