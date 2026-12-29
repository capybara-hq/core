export type LocalCommandUnavailableReason =
  | "unsupported"
  | "disconnected"
  | "stale"
  | "pending-decision"
  | "denied";
export const reasons = [
  "unsupported",
  "disconnected",
  "stale",
  "pending-decision",
  "denied",
] as const satisfies readonly LocalCommandUnavailableReason[];

export function requireValid(test: unknown): asserts test {
  if (!test) throw new TypeError("Invalid local command value");
}

// Snapshot only enumerable own data. Undefined and hidden fields disappear in transit.
export function data(value: object, key: PropertyKey): unknown {
  const d = Object.getOwnPropertyDescriptor(value, key);
  requireValid(d?.enumerable && Object.hasOwn(d, "value") && d.value !== undefined);
  return d.value;
}

export function record(value: unknown, allowed: readonly string[]): Record<string, unknown> {
  requireValid(value !== null && typeof value === "object" && !Array.isArray(value));
  const proto = Object.getPrototypeOf(value);
  requireValid(proto === Object.prototype || proto === null);
  const keys = Reflect.ownKeys(value);
  requireValid(keys.length <= allowed.length);
  const result: Record<string, unknown> = Object.create(null);
  for (const key of keys) {
    requireValid(typeof key === "string" && allowed.includes(key));
    result[key] = data(value, key);
  }
  return result;
}

export function member<T extends string>(value: unknown, allowed: readonly T[]): T {
  const match = allowed.find((item) => item === value);
  requireValid(match);
  return match;
}
