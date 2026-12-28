import { strictRecord } from "./device-control-fields.js";
import { contextFields } from "./external-display.js";

// Snapshot bounded own data entries before mapping. Array methods supplied by a caller
// can bypass validation, and even an ordinary map skips holes preserved by structuredClone.
export function denseEntries(value: unknown, at: string, max: number): unknown[] {
  if (!Array.isArray(value)) throw new TypeError(`${at} must be an array`);
  const length: unknown = Object.getOwnPropertyDescriptor(value, "length")?.value;
  if (typeof length !== "number" || !Number.isSafeInteger(length) || length < 0)
    throw new TypeError(`${at} must have an array length`);
  if (length > max) throw new TypeError(`${at} has more than ${max} items`);
  const entries: unknown[] = [];
  for (let i = 0; i < length; i++) {
    const entry = Object.getOwnPropertyDescriptor(value, i);
    if (!entry || !("value" in entry)) throw new TypeError(`${at}[${i}] must be an array entry`);
    entries.push(entry.value);
  }
  return entries;
}

/** Accept the whole assertion or none of it. An invalid assertion cannot block settlement. */
function replyFields(payload: Record<string, unknown>, idPattern: RegExp, max: number) {
  try {
    const value: unknown = Object.getOwnPropertyDescriptor(payload, "completedReply")?.value;
    if (value === undefined) return {};
    const reply = strictRecord(value, ["messageIds"], "completedReply");
    if (!Object.hasOwn(reply, "messageIds")) return {};
    const ids = reply.messageIds;
    if (!Array.isArray(ids) || Object.getPrototypeOf(ids) !== Array.prototype) return {};
    const entries = denseEntries(ids, "messageIds", max);
    // Each ID is an own entry. The array's only other key must be length.
    if (!entries.length || Reflect.ownKeys(ids).length !== entries.length + 1) return {};
    const messageIds = new Set<string>();
    for (const entry of entries) {
      if (typeof entry !== "string" || !idPattern.test(entry) || messageIds.has(entry)) return {};
      messageIds.add(entry);
    }
    return { completedReply: { messageIds: [...messageIds] } };
  } catch {
    return {};
  }
}

export function endedFields(
  payload: Record<string, unknown>,
  ids: { treeId?: string; turnId?: string },
  idPattern: RegExp,
  max: number,
) {
  const { treeId, turnId } = ids;
  if (!treeId || !turnId || !Object.hasOwn(payload, "treeId") || !Object.hasOwn(payload, "turnId"))
    return ids;
  const fields = { treeId, turnId, ...contextFields(payload) };
  if (
    Object.getOwnPropertyDescriptor(payload, "state")?.value !== "ended" ||
    Object.getOwnPropertyDescriptor(payload, "treeId")?.value !== treeId ||
    Object.getOwnPropertyDescriptor(payload, "turnId")?.value !== turnId
  )
    return fields;
  return { ...fields, ...replyFields(payload, idPattern, max) };
}
