import { directChatSql } from "../agents/direct.js";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { ApiError } from "../errors.js";

export type ConversationDevicePolicy = "auto" | "selected" | "none";

export const COMPUTER_UNAVAILABLE = {
  offline: "The selected computer is offline.",
  deleted: "The selected device was deleted.",
  "no-access": "You do not have permission to use this computer.",
  "policy-none": "This conversation does not use a computer. Start a new chat using a computer.",
  unbound: "The selected computer is no longer bound to this conversation.",
};

export function computerRequired() {
  return new ApiError("validation_failed", COMPUTER_UNAVAILABLE["policy-none"], [
    { reason: "device_policy_none", action: "start_new_chat_with_device" },
  ]);
}

export function placement(
  pick: {
    deviceId?: string;
    devicePolicy?: ConversationDevicePolicy;
    project?: string;
    locationRef?: unknown;
    projectBinding?: string;
  },
  requiresDevice = false,
): ConversationDevicePolicy {
  if (pick.devicePolicy === "auto" && pick.deviceId)
    throw new ApiError("validation_failed", "Do not select a computer for automatic placement.");
  if (pick.devicePolicy === "selected" && !pick.deviceId)
    throw new ApiError("validation_failed", "Select a computer.");
  if (pick.devicePolicy === "none") {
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

/** Recheck a personal choice at commit, before taking any permission authority locks. */
export async function lockSelectedDevice(
  db: KernelSchemaDb,
  orgId: string,
  accountId: string,
  deviceId: string | null,
) {
  const device =
    deviceId &&
    (await db
      .selectFrom("devices")
      .select("id")
      .where("org_id", "=", orgId)
      .where("id", "=", deviceId)
      .where("owner_kind", "=", "personal")
      .where("owner_account_id", "=", accountId)
      .where("deleted_at", "is", null)
      .forShare()
      .executeTakeFirst());
  if (!device) throw new ApiError("device.not_found", "Device not found");
}

/** Resolve the actual caller's parent chain again, including on retry and wake. */
export async function deviceRoot(db: KernelSchemaDb, orgId: string, conversationId: string) {
  let id = conversationId;
  for (let depth = 0; depth <= 16; depth++) {
    const row = await db
      .selectFrom("conversations")
      // Calculated from the immutable agent marker, separate from device listing inputs.
      .select(directChatSql.as("is_direct"))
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
