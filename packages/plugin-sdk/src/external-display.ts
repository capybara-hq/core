export function treeResume(payload: Record<string, unknown>) {
  const resume = Object.hasOwn(payload, "resume") ? payload.resume : undefined;
  if (resume === "attempt" || resume === "new_conversation" || resume === "unknown")
    return { resume } as const;
  return {};
}

function ownData(object: object, key: string): unknown {
  return Object.getOwnPropertyDescriptor(object, key)?.value;
}

export function contextFields(payload: Record<string, unknown>) {
  const value = ownData(payload, "contextWindow");
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const used = ownData(value, "used");
  const total = ownData(value, "total");
  if (
    typeof used !== "number" ||
    !Number.isSafeInteger(used) ||
    used < 0 ||
    typeof total !== "number" ||
    !Number.isSafeInteger(total) ||
    total <= 0
  )
    return {};
  return { contextWindow: { used, total } };
}
