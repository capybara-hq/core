import type { Automation, AutomationChat } from "../../../automations/types.js";
import type { KernelSchemaDb } from "../../../db/kernel-schema.js";
import type { OrgRole } from "../../../orgs/roles.js";
import type { CallPolicyContext } from "../../registry.js";
import { normalizedChat, type Target } from "./formatting.js";
import type { ChatInput, CreateInput } from "./schemas.js";

/**
 * A chat target with its connection's name for the words. The connection id may come from the
 * model's tool input: only a connection of `orgId` lends its name (another org's id shows as is).
 */
export async function chatTargetOf(
  db: KernelSchemaDb,
  orgId: string,
  chat: AutomationChat,
): Promise<Target> {
  const c = await db
    .selectFrom("channel_connections")
    .select("name")
    .where("id", "=", chat.connectionId)
    .where("org_id", "=", orgId)
    .executeTakeFirst();
  return { mode: "chat", chat, connectionName: c?.name ?? chat.connectionId };
}

/** A stored task's target; a chat's connection name is read for the words. */
export async function storedTarget(db: KernelSchemaDb, task: Automation): Promise<Target> {
  if (task.mode === "chat" && task.chat !== null) return chatTargetOf(db, task.orgId, task.chat);
  if (task.mode === "conversation" && task.conversationId !== null) {
    return { mode: "conversation", conversationId: task.conversationId };
  }
  return { mode: "new" };
}

/**
 * `mode: "here"` (spec §8): the conversation's IM direct chat when the conversation is delivered
 * to a chat and is the person's live DM thread there, else this conversation.
 */
export async function hereTarget(
  db: KernelSchemaDb,
  orgId: string,
  accountId: string,
  conversationId: string,
): Promise<Target> {
  const dm = await db
    .selectFrom("channel_threads as t")
    .innerJoin("channel_deliveries as d", (j) =>
      j
        .onRef("d.conversation_id", "=", "t.conversation_id")
        .onRef("d.connection_id", "=", "t.connection_id"),
    )
    .innerJoin("channel_connections as c", "c.id", "t.connection_id")
    .select(["t.connection_id", "t.chat_id", "c.name"])
    .where("t.conversation_id", "=", conversationId)
    .where("t.account_id", "=", accountId)
    .where("t.archived_at", "is", null)
    .where("t.thread_key", "like", "dm:%")
    .where("c.org_id", "=", orgId)
    .where("c.deleted_at", "is", null)
    .executeTakeFirst();
  if (dm) {
    return {
      mode: "chat",
      chat: { connectionId: dm.connection_id, chatId: dm.chat_id, chatType: "dm" },
      connectionName: dm.name,
    };
  }
  return { mode: "conversation", conversationId };
}

/** Resolves a tool input mode ("new" | "here" | "chat" | "subject") to its concrete target. */
export async function resolveModeTarget(
  db: KernelSchemaDb,
  mode: CreateInput["mode"],
  chat: ChatInput | undefined,
  ctx: Pick<CallPolicyContext, "orgId" | "accountId" | "conversationId">,
): Promise<Target> {
  switch (mode) {
    case "here":
      return hereTarget(db, ctx.orgId, ctx.accountId, ctx.conversationId);
    case "chat":
      return chatTargetOf(db, ctx.orgId, normalizedChat(chat as ChatInput));
    case "subject":
      return { mode: "subject" };
    case "new":
      return { mode: "new" };
  }
}

/** The live role of the person in the org, or null when they are not a member. */
export async function roleOf(db: KernelSchemaDb, orgId: string, accountId: string) {
  const m = await db
    .selectFrom("memberships")
    .select("role")
    .where("org_id", "=", orgId)
    .where("account_id", "=", accountId)
    .executeTakeFirst();
  return (m?.role ?? null) as OrgRole | null;
}
