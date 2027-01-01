import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { ApiError } from "../errors.js";

export type ConversationDevicePolicy = "auto" | "selected" | "none";

export function computerRequired() {
  return new ApiError("validation_failed", "Start a new chat using a computer.", [
    { reason: "device_policy_none", action: "start_new_chat_with_device" },
  ]);
}

export function placement(
  pick: {
    deviceId?: string;
    devicePolicy?: "none" | "selected";
    project?: string;
    locationRef?: unknown;
    projectBinding?: string;
  },
  interactive: boolean,
  requiresDevice = false,
): ConversationDevicePolicy {
  if (pick.devicePolicy === "selected" && !pick.deviceId)
    throw new ApiError("validation_failed", "Select a computer.");
  if (pick.devicePolicy === "none" || (interactive && !pick.deviceId)) {
    if (
      pick.deviceId !== undefined ||
      pick.project !== undefined ||
      pick.locationRef ||
      pick.projectBinding !== undefined ||
      requiresDevice
    )
      throw computerRequired();
    return "none";
  }
  return pick.deviceId ? "selected" : "auto";
}

/** Resolve the actual caller's parent chain again, including on retry and wake. */
export async function deviceRoot(db: KernelSchemaDb, orgId: string, conversationId: string) {
  let id = conversationId;
  for (let depth = 0; depth <= 16; depth++) {
    const row = await db
      .selectFrom("conversations")
      .select([
        "id",
        "agent_id",
        "account_id",
        "device_id",
        "device_policy",
        "kind",
        "parent_conversation_id",
      ])
      .where("org_id", "=", orgId)
      .where("id", "=", id)
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    if (!row) return;
    if (!row.parent_conversation_id) return row.kind === "subagent" ? undefined : row;
    id = row.parent_conversation_id;
  }
  return undefined;
}

export function assertComputer(root: { device_policy: ConversationDevicePolicy }) {
  if (root.device_policy === "none") throw computerRequired();
}
