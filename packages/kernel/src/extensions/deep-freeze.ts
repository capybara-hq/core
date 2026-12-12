/** Deep-freezes a structured clone in place (typed arrays cannot be frozen and are left as they are). */
export function deepFreeze<T>(v: T): T {
  if (typeof v !== "object" || v === null || ArrayBuffer.isView(v) || Object.isFrozen(v)) return v;
  for (const k of Reflect.ownKeys(v)) deepFreeze((v as Record<string | symbol, unknown>)[k]);
  return Object.freeze(v);
}
