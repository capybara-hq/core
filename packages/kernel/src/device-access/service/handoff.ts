import { type DeviceAccessScope, parseToolKey } from "@capybara-hq/plugin-sdk";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { ApiError } from "../../errors.js";
import type { DeviceAccessCaller, DeviceAccessHost } from "./types.js";

/** A panel can report a blocked host, but cannot change the public network policy. */
export async function addNetworkHosts(
  host: DeviceAccessHost,
  caller: DeviceAccessCaller,
  scope: DeviceAccessScope & { hosts: string[] },
): Promise<void> {
  const wildcard = scope.hosts.find((h) => typeof h !== "string" || h.includes("*"));
  if (wildcard !== undefined)
    throw new TypeError(
      `${String(wildcard)} is not an exact host name: ctx.deviceAccess.addNetworkHosts takes exact host names only (no "*." wildcard).`,
    );
  await host.scopedDevice(caller, scope);
  throw new ApiError(
    "device.network_not_allowed",
    "Public network access cannot be changed from a conversation. Ask an administrator to review the network policy.",
  );
}

/**
 * Answers the pending question of tool call `callId` in conversation `handoffConversationId`
 * with `{ done }`, under the questions' own rules (only the run's starter answers, the form
 * validates the answer); only a question one of this extension's tools raised, and only in the
 * scope conversation or one of its sub-agent descendants (the root's panel answers a
 * sub-agent's handoff; a call id is unique only within a run). Anything else is
 * `question.not_found`, without telling whether such a question exists elsewhere.
 */
export async function answerHandoff(
  host: DeviceAccessHost,
  caller: DeviceAccessCaller,
  scope: DeviceAccessScope & { callId: string; handoffConversationId: string; done: boolean },
): Promise<void> {
  const d = await host.scopedDevice(caller, scope);
  const notFound = () =>
    new ApiError(
      "question.not_found",
      `No pending question of tool call ${scope.callId} in this conversation`,
    );
  if (!(await isSelfOrDescendant(host.db, d.orgId, d.conversationId, scope.handoffConversationId)))
    throw notFound();
  const q = await host.db
    .selectFrom("questions")
    .select(["id", "spec"])
    .where("org_id", "=", d.orgId)
    .where("conversation_id", "=", scope.handoffConversationId)
    .where("call_id", "=", scope.callId)
    .where("status", "=", "pending")
    .orderBy("created_at", "desc")
    .executeTakeFirst();
  if (q === undefined) throw notFound();
  const key = (q.spec as { toolKey?: unknown } | null)?.toolKey;
  const parsed = typeof key === "string" ? parseToolKey(key) : null;
  if (parsed?.kind !== "extension" || parsed.plugin !== caller.extension)
    throw new ApiError(
      "question.not_found",
      `No pending question of tool call ${scope.callId} of ${caller.extension} in this conversation`,
    );
  await host.questions.answer(q.id, scope.accountId, { done: scope.done }, d.orgId);
}

/**
 * Whether `id` is `ancestorId` itself or a live conversation below it: walks `id`'s parent links
 * up, every row in org `orgId` and not deleted, at most 16 levels (far above
 * `subagents.maxDepth`'s bound of 5, so a corrupt parent chain cannot loop forever).
 */
async function isSelfOrDescendant(
  db: KernelSchemaDb,
  orgId: string,
  ancestorId: string,
  id: string,
): Promise<boolean> {
  let current = id;
  for (let i = 0; i <= 16; i++) {
    if (current === ancestorId) return true;
    const row = await db
      .selectFrom("conversations")
      .select("parent_conversation_id")
      .where("id", "=", current)
      .where("org_id", "=", orgId)
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    if (!row?.parent_conversation_id) return false;
    current = row.parent_conversation_id;
  }
  return false;
}
