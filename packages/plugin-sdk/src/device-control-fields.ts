function isRecord(v: unknown): v is Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/** A plain object of own data properties, each key in `allowed`; a copy. */
export function strictRecord(v: unknown, allowed: readonly string[], what: string) {
  if (!isRecord(v)) throw new TypeError(`${what} must be a plain object`);
  const out: Record<string, unknown> = {};
  for (const key of Reflect.ownKeys(v)) {
    if (typeof key !== "string" || !allowed.includes(key))
      throw new TypeError(`${what} has an unknown field ${String(key)}`);
    const d = Object.getOwnPropertyDescriptor(v, key);
    if (!d || !("value" in d)) throw new TypeError(`${what}.${key} must be a data property`);
    if (d.value !== undefined) out[key] = d.value;
  }
  return out;
}

/** A bounded opaque ID in a device control, with no paths or separators. */
export function controlId(value: unknown, name: string): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(value))
    throw new TypeError(`${name} must be 1 to 128 characters of A-Z a-z 0-9 _ -`);
  return value;
}

/** Every revision fits a positive PostgreSQL integer. */
export function controlRevision(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 2147483647)
    throw new TypeError("revision must be a positive integer of at most 2147483647");
  return value;
}
