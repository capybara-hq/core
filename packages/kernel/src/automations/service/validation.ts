import type { AgentView } from "../../agents/agent-lookup.js";
import { ApiError } from "../../errors.js";
import { isExtensionEnabled } from "../../extensions/enabled.js";
import { targetInvalid } from "../errors.js";
import type { AutomationChat, AutomationMode } from "../types.js";
import type { AutomationsHost } from "./host.js";
import { DM_THREAD_PREFIX, type TaskPick, type TaskTarget } from "./types.js";

/** Verifies the target's `conversationId` / `chat` presence agrees with its mode. */
function assertTargetShape(target: TaskTarget): void {
  const { mode, conversationId, chat } = target;
  if (mode === "new" && (conversationId !== null || chat !== null)) {
    throw targetInvalid("A task that starts new conversations takes no conversation or chat");
  }
  if (mode === "subject" && (conversationId !== null || chat !== null)) {
    throw targetInvalid(
      "A task that opens a conversation per subject takes no conversation or chat",
    );
  }
  if (mode === "conversation" && (conversationId === null || chat !== null)) {
    throw targetInvalid("A conversation task needs a conversation id and no chat");
  }
  if (mode === "chat" && (chat === null || conversationId !== null)) {
    throw targetInvalid("A chat task needs a chat and no conversation id");
  }
}

/** Verifies `conversation` target belongs to the creator with this agent and is accessible. */
async function checkConversationTarget(
  host: AutomationsHost,
  orgId: string,
  accountId: string,
  agentId: string,
  conversationId: string,
): Promise<void> {
  const conv = await host.db
    .selectFrom("conversations")
    .select("id")
    .where("id", "=", conversationId)
    .where("org_id", "=", orgId)
    .where("account_id", "=", accountId)
    .where("agent_id", "=", agentId)
    .where("kind", "=", "chat")
    .where("deleted_at", "is", null)
    .executeTakeFirst();
  if (!conv || !(await host.access.isAccessible(orgId, conversationId, accountId))) {
    throw targetInvalid("The conversation is not one of yours with this agent");
  }
}

/** Verifies `chat` target connection, extension, agent binding, creator thread, and features. */
async function checkChatTarget(
  host: AutomationsHost,
  orgId: string,
  accountId: string,
  agentId: string,
  chat: AutomationChat,
): Promise<void> {
  const t = host.db;
  const conn = await t
    .selectFrom("channel_connections")
    .select(["plugin", "agent_id", "status"])
    .where("id", "=", chat.connectionId)
    .where("org_id", "=", orgId)
    .where("deleted_at", "is", null)
    .executeTakeFirst();
  if (conn?.status !== "active") {
    throw targetInvalid("The channel connection does not exist or is not active");
  }
  if (!(await isExtensionEnabled(t, orgId, conn.plugin))) {
    throw targetInvalid(
      "The channel's extension is disabled in this organization, so its chats cannot receive a task's runs",
    );
  }
  if (conn.agent_id !== agentId) {
    throw targetInvalid("The chat belongs to another agent: use the connection's agent");
  }
  const dm = chat.chatType === "dm";
  const thread = await t
    .selectFrom("channel_threads")
    .select("id")
    .where("connection_id", "=", chat.connectionId)
    .where("chat_id", "=", chat.chatId)
    .where("account_id", "=", accountId)
    .where("thread_key", dm ? "like" : "not like", `${DM_THREAD_PREFIX}%`)
    .limit(1)
    .executeTakeFirst();
  if (!thread) {
    throw targetInvalid(
      dm
        ? "The chat is not your direct chat with this bot; message the bot once first"
        : "You have not talked to the bot in this group",
    );
  }
  if (!dm && host.channelFeatures(conn.plugin)?.threads !== true) {
    throw targetInvalid("This channel has no threads, so a group cannot be a task's target");
  }
}

/**
 * Where runs go (spec §3, §8), checked against the creator:
 * - the mode and its fields agree (`conversation`: a conversation and no chat; `chat`: a chat
 *   and no conversation; `new`: neither);
 * - `conversation`: the creator's live chat conversation with this agent, still accessible;
 * - `chat`: the connection is active, its channel extension is enabled in this org, and it is
 *   bound to this agent; a DM needs a thread row (archived allowed) of the creator in that chat;
 *   a group needs the creator's thread row in the group and a channel with threads.
 */
export async function checkTarget(
  host: AutomationsHost,
  orgId: string,
  accountId: string,
  agentId: string,
  target: TaskTarget,
): Promise<void> {
  assertTargetShape(target);
  if (target.mode === "conversation" && target.conversationId !== null) {
    await checkConversationTarget(host, orgId, accountId, agentId, target.conversationId);
  }
  if (target.mode === "chat" && target.chat !== null) {
    await checkChatTarget(host, orgId, accountId, agentId, target.chat);
  }
}

/** The device is one of the creator's live personal devices in the org. */
async function checkDevice(
  host: AutomationsHost,
  orgId: string,
  accountId: string,
  deviceId: string,
): Promise<void> {
  const row = await host.db
    .selectFrom("devices")
    .select("id")
    .where("id", "=", deviceId)
    .where("org_id", "=", orgId)
    .where("owner_kind", "=", "personal")
    .where("owner_account_id", "=", accountId)
    .where("deleted_at", "is", null)
    .executeTakeFirst();
  if (!row) throw targetInvalid("The device is not one of yours");
}

/**
 * A task's model, effort and device (spec §4): `new` mode takes all three and `subject` mode a
 * model and effort (not a device). A conversation or chat task runs with that conversation's
 * selection and device (a task must not switch a person's conversation for their later turns),
 * so those modes refuse them (`validation_failed`).
 * The model must resolve for the org (`agent.model_unavailable`, as a message's switch) and
 * declare the effort (`validation_failed`); the device must be one of the creator's
 * (`checkDevice`, when `deviceChanged`).
 */
export async function checkPick(
  host: AutomationsHost,
  orgId: string,
  accountId: string,
  agent: AgentView,
  mode: AutomationMode,
  pick: TaskPick,
  deviceChanged = true,
): Promise<void> {
  if (mode === "conversation" || mode === "chat") {
    if (pick.model !== null || pick.effort !== null || pick.deviceId !== null) {
      throw new ApiError(
        "validation_failed",
        "Only a task that starts new conversations takes a model, effort or device; a conversation or chat task runs with that conversation's",
      );
    }
    return;
  }
  if (mode === "subject" && pick.deviceId !== null) {
    throw new ApiError(
      "validation_failed",
      "A task with one conversation per subject takes a model and effort but no device; only a task that starts new conversations takes a device",
    );
  }
  if (pick.model !== null || pick.effort !== null) {
    const { info } = await host.providers.resolve(orgId, pick.model ?? agent.definition.model);
    if (pick.effort !== null) {
      const knob = info.parameters.find((p) => p.key === "effort");
      const values = (knob?.schema as { enum?: unknown[] } | undefined)?.enum ?? [];
      if (!values.includes(pick.effort)) {
        throw new ApiError("validation_failed", "Request validation failed", [
          { path: "effort", message: `The model does not offer effort "${pick.effort}"` },
        ]);
      }
    }
  }
  if (pick.deviceId !== null && deviceChanged) {
    await checkDevice(host, orgId, accountId, pick.deviceId);
  }
}
