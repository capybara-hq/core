import {
  type ConversationTarget,
  type LocalTargetReadMethod,
  parseLocalCommandCatalogObservation,
  parseLocalGoalObservation,
} from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import { deepFreeze } from "../../deep-freeze.js";
import { HEADER_BYTES, jsonBytes } from "../rpc-frame.js";

export const LOCAL_READ_BYTES = 32 * 1024;
// Reserve 1 KiB for the unary RPC envelope (callback, invocation and config UUIDs,
// diagnostics and numeric fields). A read has no lease, handles or inline config.
const inputBytes = 48 * 1024 - HEADER_BYTES - 1024;
const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const input = z.strictObject({
  orgId: id,
  accountId: id,
  deviceId: id,
  conversationId: id,
  method: z.enum(["readLocalCommands", "readLocalGoal"]),
  observation: z.unknown(),
});

const keys = Object.keys(input.shape);

export function supportsReadInput(
  target: Pick<ConversationTarget, "localReadInputV1">,
  method: LocalTargetReadMethod,
): boolean {
  const flags: unknown = Object.getOwnPropertyDescriptor(target, "localReadInputV1")?.value;
  return (
    typeof flags === "object" &&
    flags !== null &&
    Object.getOwnPropertyDescriptor(flags, method)?.value === true
  );
}

export function parseReadCatalog(value: unknown) {
  const catalog = parseLocalCommandCatalogObservation(value);
  if (
    catalog?.state === "reported" &&
    catalog.source === "codex" &&
    catalog.controls.some((control) => control !== "goal.read")
  )
    return undefined;
  return catalog;
}

// Both SDK parsers construct fresh data, including each command and the array.
export function localReadInput(method: LocalTargetReadMethod, value: unknown) {
  try {
    if (
      typeof value !== "object" ||
      value === null ||
      Reflect.ownKeys(value).length !== keys.length ||
      !keys.every((key) => Object.getOwnPropertyDescriptor(value, key)?.enumerable) ||
      jsonBytes([value], inputBytes) > inputBytes
    )
      return;
    const fields = input.safeParse(value);
    if (!fields.success || fields.data.method !== method) return;
    const { observation: raw, ...ids } = fields.data;
    if (method === "readLocalCommands") {
      const observation = parseReadCatalog(raw);
      if (observation && jsonBytes(observation, LOCAL_READ_BYTES) <= LOCAL_READ_BYTES)
        return deepFreeze({ ...ids, method, observation } as const);
    } else {
      const observation = parseLocalGoalObservation(raw);
      if (observation && jsonBytes(observation, LOCAL_READ_BYTES) <= LOCAL_READ_BYTES)
        return deepFreeze({ ...ids, method, observation } as const);
    }
  } catch {
    // Invalid data and parser diagnostics are private to the read.
  }
  return undefined;
}
