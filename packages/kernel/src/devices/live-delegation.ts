import { sql } from "kysely";
import type { z } from "zod";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import type { PermissionCandidate } from "../sandbox/permission-call-types.js";
import { type DeviceOwner, readEnrollment } from "./owner-consent.js";
import { GrantScope } from "./owner-decisions.dto.js";

type DelegationTarget = DeviceOwner &
  ({ taskId: string } | { rootConversationId: string; runId?: string | undefined });
export type LiveDelegation = DeviceOwner & {
  id: string;
  revision: number;
  conversationId?: string;
  taskId?: string;
  scope: z.infer<typeof GrantScope>;
};

export async function ownedTask(
  db: KernelSchemaDb,
  who: DeviceOwner,
  taskId: string,
  lock = false,
) {
  const { orgId, deviceId, accountId } = who;
  return db
    .selectFrom("automations as t")
    .select(["t.device_grant_revision", "t.updated_at"])
    .where("t.org_id", "=", orgId)
    .where("t.account_id", "=", accountId)
    .where("t.id", "=", taskId)
    .where("t.deleted_at", "is", null)
    .where("t.status", "!=", "ended")
    .where((eb) =>
      eb.or([
        eb.and([eb("t.mode", "=", "new"), eb("t.device_id", "=", deviceId)]),
        eb.and([
          eb("t.mode", "=", "conversation"),
          eb.exists(
            eb
              .selectFrom("conversations")
              .select("id")
              .where("org_id", "=", orgId)
              .whereRef("id", "=", "t.conversation_id")
              .where("device_id", "=", deviceId)
              .where("account_id", "=", accountId)
              .where("deleted_at", "is", null),
          ),
        ]),
      ]),
    )
    .$if(lock, (q) => q.forShare())
    .executeTakeFirst();
}
export function ownedConversation(db: KernelSchemaDb, who: DeviceOwner, id: string) {
  return db
    .selectFrom("conversations")
    .select("id")
    .where("org_id", "=", who.orgId)
    .where("account_id", "=", who.accountId)
    .where("device_id", "=", who.deviceId)
    .where("id", "=", id)
    .where("deleted_at", "is", null)
    .where("archived_at", "is", null)
    .where("parent_conversation_id", "is", null)
    .where("automation_id", "is", null)
    .where("kind", "=", "chat");
}

async function resolveRunTaskId(
  db: KernelSchemaDb,
  orgId: string,
  accountId: string,
  runId: string,
): Promise<{ ok: false } | { ok: true; taskId: string | undefined }> {
  const run = await db
    .selectFrom("runs as r")
    .innerJoin("conversations as c", "c.id", "r.conversation_id")
    .leftJoin("automation_runs as a", (j) =>
      j.onRef("a.id", "=", "r.automation_run_id").on("a.org_id", "=", orgId),
    )
    .select(["r.automation_run_id", "a.automation_id", "c.automation_id as conversation_task"])
    .where("r.id", "=", runId)
    .where("c.org_id", "=", orgId)
    .where("r.trigger_account_id", "=", accountId)
    .where("c.account_id", "=", accountId)
    .where("c.deleted_at", "is", null)
    .executeTakeFirst();
  if (!run || ((run.automation_run_id || run.conversation_task) && !run.automation_id)) {
    return { ok: false };
  }
  return { ok: true, taskId: run.automation_id ?? undefined };
}

/** Resolve a run's persisted task first. Missing task lineage cannot become interactive authority. */
export async function liveDelegation(
  db: KernelSchemaDb,
  input: DelegationTarget,
): Promise<LiveDelegation | undefined> {
  const { orgId, deviceId, accountId } = input;
  let taskId = "taskId" in input ? input.taskId : undefined;
  if ("runId" in input && input.runId) {
    const resolved = await resolveRunTaskId(db, orgId, accountId, input.runId);
    if (!resolved.ok) return;
    taskId = resolved.taskId;
  }
  const conversationId =
    !taskId && "rootConversationId" in input ? input.rootConversationId : undefined;
  const current = await readEnrollment(db, input);
  if (!current) return;
  const row = await db
    .selectFrom("device_delegations")
    .select(["id", "revision", "scope"])
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .where("account_id", "=", accountId)
    .where(taskId ? "task_id" : "conversation_id", "=", taskId ?? conversationId ?? "")
    .where("revoked_at", "is", null)
    .where("starts_at", "<=", sql<Date>`clock_timestamp()`)
    .executeTakeFirst();
  if (!row) return;
  const parsed = GrantScope.safeParse(row.scope);
  if (!parsed.success) return;
  const scope = parsed.data;
  if (current.machineId !== scope.machineId || current.ceiling.epoch !== scope.epoch) return;
  if (taskId) {
    const task = await ownedTask(db, input, taskId);
    if (!task || task.device_grant_revision !== scope.taskRevision) return;
  } else if (
    !conversationId ||
    !(await ownedConversation(db, input, conversationId).executeTakeFirst())
  )
    return;
  return {
    orgId,
    deviceId,
    accountId,
    id: row.id,
    revision: row.revision,
    scope,
    ...(taskId && { taskId }),
    ...(conversationId && { conversationId }),
  };
}
export function coversExpansion(
  grant: LiveDelegation | undefined,
  escalation: boolean,
  requested: PermissionCandidate["permissionScope"],
) {
  if (!grant) return false;
  const { kinds, hosts, directories } = grant.scope;
  return escalation
    ? kinds.includes("outside-sandbox")
    : requested.writeDirectories.length + requested.hosts.length > 0 &&
        requested.writeDirectories.every((p) => directories.includes(p)) &&
        requested.hosts.every((h) => hosts.includes(h));
}
