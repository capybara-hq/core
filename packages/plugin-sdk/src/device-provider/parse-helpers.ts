export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export function exactKeys(v: Record<string, unknown>, keys: readonly string[], what: string): void {
  for (const k of Object.keys(v)) {
    if (!keys.includes(k)) throw new TypeError(`${what}: unknown key ${k}`);
  }
}

export function positiveInteger(v: unknown, what: string): number {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v <= 0)
    throw new TypeError(`${what} must be a positive integer`);
  return v;
}

export function boundedId(v: unknown, what: string): string {
  if (typeof v !== "string" || v === "" || v.length > 128)
    throw new TypeError(`${what} must be a non-empty string of at most 128 characters`);
  return v;
}
