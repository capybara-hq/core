/** Legacy placements gain a sequence only on their first mutation. */
export function placementMutation(value: unknown): number {
  if (value === undefined) return 0;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)
    throw Error("Invalid placement mutation");
  return value;
}

export function nextMutation(value: unknown) {
  const current = placementMutation(value);
  if (current === Number.MAX_SAFE_INTEGER) throw Error("Placement mutation exhausted");
  return current + 1;
}

export function encodeMutation(record: object, previous: unknown) {
  return JSON.stringify({ ...record, mutation: nextMutation(previous) });
}

/** Both ordinary cleanup and the private restart projection use the same bytes. */
export function exitBytes(record: object & { mutation?: unknown }) {
  return encodeMutation({ ...record, launch: "exited" }, record.mutation);
}
