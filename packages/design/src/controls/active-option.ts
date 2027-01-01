import { useState } from "react";

/** A background refresh can change both the order and membership of a result set. */
export function useActiveOption(scope: string | null, ids: string[], initial?: string) {
  const first = ids[0] ?? null;
  const start = initial !== undefined && ids.includes(initial) ? initial : first;
  const [cursor, setCursor] = useState({ scope, id: start, replaced: false });
  const reset = scope !== cursor.scope;
  const missing = cursor.id !== null && !ids.includes(cursor.id);
  let active = cursor.id;
  if (reset) active = start;
  else if (missing || active === null) active = first;
  // A server search can briefly have no rows between cached and fresh results.
  // Expose no active descendant then, but retain its ID until results arrive.
  if (reset || (active !== null && active !== cursor.id)) {
    setCursor({ scope, id: active, replaced: !reset && (missing || cursor.replaced) });
  }

  const choose = (id: string | null) => setCursor({ scope, id, replaced: false });
  const accept = () => {
    if (!cursor.replaced) return true;
    if (active !== null) choose(active);
    return false;
  };
  return { active, choose, accept };
}

// Layout changes under a stationary pointer must not undo a keyboard move.
const positions = new WeakMap<Element, { x: number; y: number }>();
export function movedOverList(event: React.MouseEvent) {
  const list = event.currentTarget.closest('[role="listbox"]');
  if (!list) return true;
  const previous = positions.get(list);
  positions.set(list, { x: event.clientX, y: event.clientY });
  // The list can open underneath the pointer before we have any coordinates.
  if (!previous) return event.nativeEvent.movementX !== 0 || event.nativeEvent.movementY !== 0;
  return previous.x !== event.clientX || previous.y !== event.clientY;
}
