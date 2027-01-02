import { sql } from "kysely";
import { invalidateDeviceGrant } from "../automations/device-grant.js";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { withdrawAuthority } from "../devices/withdraw-authority.js";
import { discardErasedConversationWork } from "../erasure/device-discard.js";
import type { OutboxService } from "../infra/outbox/outbox.service.js";
import { ACTIVE_RUN_STATUSES } from "../runtime/run-jobs.js";
import { usageReportJobId } from "../runtime/usage-report-jobs.js";
import { assertAuthorityWriteHeld } from "../sandbox/permission-authority-lock.js";
import type { PermissionCeilingWrites } from "../sandbox/permission-ceiling-writes.js";
import { recordRetentionLoss } from "./jobs.js";
import { hasOwedUsageReports, type RetentionReportObligations } from "./report-obligations.js";

export const PURGE_BATCH_SIZE = 128;
const MAX_TREE_DEPTH = 16;

type Target = { orgId: string; conversationId: string };
type Preparation = { leaf: string; checked: readonly string[]; clear: boolean };

async function leafOf(db: KernelSchemaDb, { orgId, conversationId }: Target) {
  // Follow a single branch, using the parent index at each level. A continuation re-derives
  // the next branch after its leaf disappears, so a wide tree needs no materialized ID list.
  const { rows } = await sql<{ id: string; depth: number }>`
    WITH RECURSIVE branch(id, depth) AS (
      SELECT id, 0 FROM capybara.conversations
      WHERE id = ${conversationId} AND org_id = ${orgId} AND deleted_at IS NOT NULL
      UNION ALL
      SELECT child.id, branch.depth + 1 FROM branch
      CROSS JOIN LATERAL (
        SELECT id FROM capybara.conversations
        WHERE parent_conversation_id = branch.id AND org_id = ${orgId}
        ORDER BY id LIMIT 1
      ) child
      WHERE branch.depth < ${MAX_TREE_DEPTH}
    )
    SELECT id, depth FROM branch ORDER BY depth DESC LIMIT 1
  `.execute(db);
  return rows[0];
}

function eventBatch(db: KernelSchemaDb, orgId: string, leaf: string) {
  return db
    .selectFrom("conversation_events")
    .select(["seq", "type", "created_at"])
    .where("conversation_id", "=", leaf)
    .where("org_id", "=", orgId)
    .orderBy("seq")
    .limit(PURGE_BATCH_SIZE)
    .execute();
}

type EventBatch = Awaited<ReturnType<typeof eventBatch>>;

function affectedRange(dates: Date[]) {
  if (!dates.length) return undefined;
  dates.sort((a, b) => a.getTime() - b.getTime());
  const first = dates[0];
  const last = dates.at(-1);
  return first && last ? { since: first, through: last } : undefined;
}

function usageReportIds(leaf: string, events: EventBatch): string[] {
  return events.filter((e) => e.type === "usage").map((e) => usageReportJobId(leaf, Number(e.seq)));
}

/** Check the bounded Redis obligations before opening the write transaction. */
export async function prepareConversationBatch(
  db: KernelSchemaDb,
  target: Target,
  reports: Pick<RetentionReportObligations, "clear">,
): Promise<Preparation | undefined> {
  const leaf = await leafOf(db, target);
  if (!leaf || leaf.depth === MAX_TREE_DEPTH) return undefined;
  const ids = usageReportIds(leaf.id, await eventBatch(db, target.orgId, leaf.id));
  return { leaf: leaf.id, checked: ids, clear: await reports.clear(target.orgId, ids) };
}

/** A host revocation needs the original journal row until its own receipt is durable. */
const pendingHostStop = (orgId: string) => sql<boolean>`EXISTS (
 SELECT FROM capybara.device_private_hosts h
 WHERE h.org_id=${orgId} AND h.device_id=sandbox_operation_intents.device_id
   AND h.revoked_at IS NOT NULL AND h.kill_acked_at IS NULL
   AND (sandbox_operation_intents.tag=ANY(h.kill_tags)
        OR (sandbox_operation_intents.legacy AND sandbox_operation_intents.operation_id=ANY(h.kill_tags)))
)`;

// A retired operation quarantines its original instance until that instance is replaced.
const instanceQuarantined = (orgId: string) => sql<boolean>`(
 sandbox_operation_intents.owner_acknowledged_uncertain AND EXISTS (
   SELECT FROM capybara.device_instances d
   WHERE d.org_id=${orgId} AND d.device_id=sandbox_operation_intents.device_id
     AND date_trunc('milliseconds',d.created_at)=sandbox_operation_intents.instance_created_at
 )
)`;

async function obligations(
  db: KernelSchemaDb,
  orgId: string,
  id: string,
  erasureEnabled: boolean,
): Promise<"blocked" | "more" | "clear"> {
  const runs = await db
    .selectFrom("runs")
    .select("id")
    .where("conversation_id", "=", id)
    .where("status", "in", ACTIVE_RUN_STATUSES)
    .limit(1)
    .executeTakeFirst();
  if (runs) return "blocked";
  // These legacy read copies have object keys. Let the existing attachment sweep delete bytes
  // before the parent FK can remove their only record. Library files use independent blobs.
  const attachment = await db
    .selectFrom("attachments")
    .select("id")
    .where("org_id", "=", orgId)
    .where("conversation_id", "=", id)
    .limit(1)
    .executeTakeFirst();
  if (attachment) return "blocked";
  const erasure = () =>
    erasureEnabled
      ? discardErasedConversationWork(db, orgId, id, PURGE_BATCH_SIZE)
      : ("blocked" as const);
  const tasks = await db
    .selectFrom("background_tasks")
    .select("id")
    .where("org_id", "=", orgId)
    .where((eb) => eb.or([eb("conversation_id", "=", id), eb("sandbox_conversation_id", "=", id)]))
    .where((eb) =>
      eb.or([
        eb("status", "=", "running"),
        eb("stopping_at", "is not", null),
        eb("launch_state", "!=", "terminal"),
      ]),
    )
    .limit(1)
    .executeTakeFirst();
  if (tasks) return erasure();
  const intents = await db
    .selectFrom("sandbox_operation_intents")
    .select("operation_id")
    .where("org_id", "=", orgId)
    .where((eb) => eb.or([eb("conversation_id", "=", id), eb("root_conversation_id", "=", id)]))
    .where((eb) =>
      eb.or([
        pendingHostStop(orgId),
        eb("state", "not in", ["completed", "revoked"]),
        eb.and([
          eb("owner_acknowledged_uncertain", "=", false),
          eb("state", "=", "revoked"),
          eb("revoke_acknowledged", "=", false),
        ]),
        instanceQuarantined(orgId),
      ]),
    )
    .limit(1)
    .executeTakeFirst();
  if (intents) return erasure();
  // Closing a tree's decisions precedes delivery of its stop. Keep the journal until
  // the device has confirmed that stop, even if every decision is already closed.
  const binding = await db
    .selectFrom("device_work_bindings")
    .select("id")
    .where("org_id", "=", orgId)
    .where("conversation_id", "=", id)
    .where("status", "!=", "stopped")
    .limit(1)
    .executeTakeFirst();
  if (binding) return erasure();
  // A start can be closed by an approval while its outbox claim is still outstanding.
  // A live child of a deleted root may still admit a turn under its own row lock.
  const host = await db
    .selectFrom("device_host_decisions as d")
    .innerJoin("conversations as c", "c.id", "d.conversation_id")
    .select("d.id")
    .where("d.org_id", "=", orgId)
    .where("c.org_id", "=", orgId)
    .where("d.conversation_id", "=", id)
    .where(sql<boolean>`(c.deleted_at IS NULL OR (
      (d.kind = 'message' OR d.expires_at IS NULL OR d.expires_at > clock_timestamp())
      AND (d.closed_at IS NULL OR
        (d.kind = 'start' AND d.decision->>'allow' = 'true' AND d.dispatched_at IS NULL))
    ))`)
    .limit(1)
    .executeTakeFirst();
  if (host) return erasure();
  return "clear";
}

async function removeEventBatch(
  db: KernelSchemaDb,
  orgId: string,
  leaf: { id: string; kind: string },
  events: EventBatch,
) {
  const removed = await db
    .deleteFrom("conversation_events")
    .where("org_id", "=", orgId)
    .where("conversation_id", "=", leaf.id)
    .where(
      "seq",
      "in",
      events.map((e) => e.seq),
    )
    .returning(["created_at", "type"])
    .execute();
  if (leaf.kind === "eval") return;
  const range = affectedRange(removed.filter((e) => e.type === "usage").map((e) => e.created_at));
  if (range)
    await recordRetentionLoss(db, orgId, { usage: range.since, usageThrough: range.through });
}

/** Remove only the next stable primary-key slice of an inventoried dependent table. */
async function deleteKeyBatch(
  db: KernelSchemaDb,
  table: string,
  keys: readonly string[],
  predicate: ReturnType<typeof sql>,
): Promise<boolean> {
  const columns = sql.join(keys.map((key) => sql.id(key)));
  const name = sql.id("capybara", table);
  const { rows } = await sql`
    DELETE FROM ${name} WHERE (${columns}) IN (
      SELECT ${columns} FROM ${name} WHERE ${predicate}
      ORDER BY ${columns} LIMIT ${PURGE_BATCH_SIZE}
    ) RETURNING 1`.execute(db);
  return rows.length > 0;
}

const leafDependents = [
  ["approvals", ["id"], true],
  ["questions", ["id"], true],
  ["file_shares", ["id"], true],
  ["conversation_files", ["conversation_id", "file_id"], true],
  ["platform_sealed_reveals", ["id"], true],
  ["device_site_grants", ["id"], true],
  ["device_loopback_grants", ["id"], true],
  ["device_delegations", ["id"], true],
  ["device_person_modes", ["id"], true],
  // Only after all source events have gone. Local admission locks the conversation
  // and requires the external_user_message, so no accepted or uncertain turn can replay.
  ["device_host_decisions", ["id"], true],
  ["channel_card_messages", ["conversation_id", "connection_id", "card_kind", "card_id"], false],
  ["conversation_tool_grants", ["conversation_id", "tool_key"], false],
  ["account_initial_passwords", ["account_id"], false],
] as const;

async function removeDependentBatch(
  db: KernelSchemaDb,
  orgId: string,
  id: string,
): Promise<boolean> {
  const intents = await db
    .deleteFrom("sandbox_operation_intents")
    .where("org_id", "=", orgId)
    .where((eb) => eb.not(pendingHostStop(orgId)))
    .where((eb) => eb.not(instanceQuarantined(orgId)))
    .where((eb) =>
      eb.or([
        eb("state", "=", "completed"),
        eb.and([
          eb("state", "=", "revoked"),
          eb.or([
            eb("owner_acknowledged_uncertain", "=", true),
            eb("revoke_acknowledged", "=", true),
          ]),
        ]),
      ]),
    )
    .where("operation_id", "in", (eb) =>
      eb
        .selectFrom("sandbox_operation_intents as i")
        .select("i.operation_id")
        .where("i.org_id", "=", orgId)
        .where((b) => b.or([b("i.conversation_id", "=", id), b("i.root_conversation_id", "=", id)]))
        .orderBy("i.operation_id")
        .limit(PURGE_BATCH_SIZE),
    )
    .executeTakeFirst();
  if (intents.numDeletedRows > 0n) return true;

  const grants = await db
    .deleteFrom("permission_call_grants")
    .where("org_id", "=", orgId)
    .where("id", "in", (eb) =>
      eb
        .selectFrom("permission_call_grants as g")
        .select("g.id")
        .where("g.org_id", "=", orgId)
        .where((b) => b.or([b("g.conversation_id", "=", id), b("g.root_conversation_id", "=", id)]))
        .orderBy("g.id")
        .limit(PURGE_BATCH_SIZE),
    )
    .executeTakeFirst();
  if (grants.numDeletedRows > 0n) return true;

  const outputs = await db
    .deleteFrom("tool_outputs")
    .where("org_id", "=", orgId)
    .where("id", "in", (eb) =>
      eb
        .selectFrom("tool_outputs as output")
        .select("output.id")
        .where("output.org_id", "=", orgId)
        .where("output.conversation_id", "=", id)
        .orderBy("output.id")
        .limit(PURGE_BATCH_SIZE),
    )
    .executeTakeFirst();
  if (outputs.numDeletedRows > 0n) return true;
  if (
    await deleteKeyBatch(
      db,
      "background_tasks",
      ["id"],
      sql`org_id = ${orgId} AND launch_state = 'terminal' AND status <> 'running'
        AND stopping_at IS NULL AND (conversation_id = ${id} OR sandbox_conversation_id = ${id})`,
    )
  )
    return true;
  for (const [table, keys, orgScoped] of leafDependents) {
    const scope = orgScoped ? sql`AND org_id = ${orgId}` : sql``;
    if (await deleteKeyBatch(db, table, keys, sql`conversation_id = ${id} ${scope}`)) return true;
  }
  if (
    await deleteKeyBatch(
      db,
      "sidebar_pins",
      ["org_id", "account_id", "kind", "target_id"],
      sql`org_id = ${orgId} AND kind = 'conversation' AND target_id = ${id}`,
    )
  )
    return true;
  const files = await db
    .updateTable("files")
    .set({ source_conversation_id: null })
    .where("org_id", "=", orgId)
    .where("id", "in", (eb) =>
      eb
        .selectFrom("files")
        .select("id")
        .where("org_id", "=", orgId)
        .where("source_conversation_id", "=", id)
        .orderBy("id")
        .limit(PURGE_BATCH_SIZE),
    )
    .executeTakeFirst();
  if (files.numUpdatedRows > 0n) return true;

  // A request belongs to the shared agent and remains reviewable without its source.
  const requests = await db
    .updateTable("skill_change_requests")
    .set({ requested_in_conversation: null })
    .where("org_id", "=", orgId)
    .where("requested_in_conversation", "=", id)
    .where("id", "in", (eb) =>
      eb
        .selectFrom("skill_change_requests")
        .select("id")
        .where("org_id", "=", orgId)
        .where("requested_in_conversation", "=", id)
        .orderBy("id")
        .limit(PURGE_BATCH_SIZE),
    )
    .executeTakeFirst();
  return requests.numUpdatedRows > 0n;
}

async function removeRuns(db: KernelSchemaDb, orgId: string, leaf: { id: string; kind: string }) {
  const runs = await db
    .selectFrom("runs")
    .select(["id", "created_at"])
    .where("conversation_id", "=", leaf.id)
    .orderBy("id")
    .limit(PURGE_BATCH_SIZE)
    .execute();
  if (runs.length === 0) return false;

  const ids = runs.map((run) => run.id);
  // The run can have an arbitrary number of checkpoints after a worker crash.
  const thread = sql`thread_id = ANY(${ids}::text[])`;
  if (
    await deleteKeyBatch(
      db,
      "lg_checkpoint_writes",
      ["thread_id", "checkpoint_ns", "checkpoint_id", "task_id", "idx"],
      thread,
    )
  )
    return true;
  if (
    await deleteKeyBatch(
      db,
      "lg_checkpoints",
      ["thread_id", "checkpoint_ns", "checkpoint_id"],
      thread,
    )
  )
    return true;
  if (
    await deleteKeyBatch(
      db,
      "trigger_cause_handles",
      ["id"],
      sql`org_id = ${orgId} AND run_id = ANY(${ids}::text[])`,
    )
  )
    return true;
  await db
    .deleteFrom("runs")
    .where("conversation_id", "=", leaf.id)
    .where("id", "in", ids)
    .execute();
  if (leaf.kind !== "eval") {
    const range = affectedRange(runs.map((run) => run.created_at));
    if (range)
      await recordRetentionLoss(db, orgId, { runs: range.since, runsThrough: range.through });
  }
  return true;
}

/** Resolve the device without locking the conversation. Device writers acquire the device
 * row, then the ceiling, then the root. Recheck the association after locking the root. */
export async function lockPurgeRoot(
  db: KernelSchemaDb,
  ceilings: Pick<PermissionCeilingWrites, "lock">,
  target: Target,
) {
  const { orgId, conversationId } = target;
  const root = db
    .selectFrom("conversations")
    .where("org_id", "=", orgId)
    .where("id", "=", conversationId)
    .where("parent_conversation_id", "is", null);
  const before = await root.select("device_id").executeTakeFirst();
  if (!before) return;
  const deviceId = before.device_id;
  if (deviceId) {
    await db
      .selectFrom("devices")
      .select("id")
      .where("org_id", "=", orgId)
      .where("id", "=", deviceId)
      .forNoKeyUpdate()
      .executeTakeFirstOrThrow();
    await ceilings.lock({ orgId, deviceId }, "device");
  } else await ceilings.lock({ orgId, rootConversationId: conversationId }, "root");
  const row = await root
    .select(["deleted_at", "device_id", sql<Date>`now()`.as("now")])
    .forUpdate()
    .executeTakeFirst();
  if (!row) return;
  if (row.device_id !== deviceId) throw new Error("Conversation device changed before purge");
  return { ...target, deviceId, deleted_at: row.deleted_at, now: row.now };
}

async function detachConversationAutomations(
  db: KernelSchemaDb,
  orgId: string,
  leafId: string,
  outbox: Pick<OutboxService, "add">,
): Promise<boolean> {
  if (
    await deleteKeyBatch(
      db,
      "automation_conversations",
      ["automation_id", "subject_kind", "subject_id"],
      sql`org_id = ${orgId} AND conversation_id = ${leafId}`,
    )
  )
    return true;

  const runs = await db
    .updateTable("automation_runs")
    .set({ conversation_id: null, run_id: null })
    .where("org_id", "=", orgId)
    .where("id", "in", (eb) =>
      eb
        .selectFrom("automation_runs")
        .select("id")
        .where("org_id", "=", orgId)
        .where("conversation_id", "=", leafId)
        .orderBy("id")
        .limit(PURGE_BATCH_SIZE),
    )
    .executeTakeFirst();
  if (runs.numUpdatedRows > 0n) return true;

  const automations = await db
    .updateTable("automations")
    .set({
      conversation_id: null,
      status: sql`CASE WHEN status = 'active' THEN 'paused' ELSE status END`,
      pause_reason: sql`CASE WHEN status = 'active' THEN 'conversation_gone' ELSE pause_reason END`,
      next_run_at: null,
    })
    .where("org_id", "=", orgId)
    .where("id", "in", (eb) =>
      eb
        .selectFrom("automations")
        .select("id")
        .where("org_id", "=", orgId)
        .where("conversation_id", "=", leafId)
        .orderBy("id")
        .limit(PURGE_BATCH_SIZE),
    )
    .returning("id")
    .execute();
  for (const task of automations)
    await invalidateDeviceGrant(db, outbox, undefined, orgId, task.id, null);
  return automations.length > 0;
}

/** One slice under the worker's progress and root row locks. */
export async function purgeConversationBatch(
  db: KernelSchemaDb,
  target: Target & { deviceId: string | null },
  prepared: Preparation | undefined,
  outbox: Pick<OutboxService, "add">,
  erasureEnabled = false,
): Promise<"more" | "done" | "blocked"> {
  const { orgId, conversationId } = target;
  if (target.deviceId) assertAuthorityWriteHeld({ orgId, deviceId: target.deviceId }, "device");
  else assertAuthorityWriteHeld({ orgId, rootConversationId: conversationId }, "root");
  const branch = await leafOf(db, target);
  if (!branch) return "done";
  if (branch.depth === MAX_TREE_DEPTH) return "blocked";
  const leaf = await db
    .selectFrom("conversations")
    .select(["id", "kind", "account_id"])
    .where("org_id", "=", orgId)
    .where("id", "=", branch.id)
    .forUpdate()
    .executeTakeFirst();
  if (!leaf) return "more";
  // Recheck after locking the leaf. Its FK would otherwise cascade to
  // another owner's evidence written since the account worker's tree check.
  const foreignLaunch = await db
    .selectFrom("device_local_launches")
    .select("conversation_id")
    .where("org_id", "=", orgId)
    .where("conversation_id", "=", leaf.id)
    .where("account_id", "!=", leaf.account_id)
    .executeTakeFirst();
  if (foreignLaunch) return "blocked";
  // Retirement still owes a journal finish. Preserve the launch and binding even
  // during terminal erasure until the device has acknowledged that decision.
  const delivering = await db
    .selectFrom("device_restart_work as w")
    .innerJoin("device_restart_attempts as a", (j) =>
      j.onRef("a.org_id", "=", "w.org_id").onRef("a.snapshot_id", "=", "w.snapshot_id"),
    )
    .select("w.tree_id")
    .where("w.org_id", "=", orgId)
    .where("w.conversation_id", "=", leaf.id)
    .where("a.phase", "in", ["delivering", "finishing"])
    .limit(1)
    .executeTakeFirst();
  if (delivering) return "blocked";
  await withdrawAuthority(db, outbox, { orgId, rootConversationId: leaf.id }, "purged");
  const outcome = await obligations(db, orgId, leaf.id, erasureEnabled);
  if (outcome !== "clear") return outcome;

  const events = await eventBatch(db, orgId, leaf.id);
  if (events.length) {
    const ids = usageReportIds(leaf.id, events);
    if (ids.length) {
      if (
        !prepared ||
        prepared.leaf !== leaf.id ||
        ids.some((id) => !prepared.checked.includes(id))
      ) {
        return "more";
      }
      if (!prepared.clear || (await hasOwedUsageReports(db, orgId, ids))) return "blocked";
    }
    await removeEventBatch(db, orgId, leaf, events);
    return "more";
  }

  if (await removeDependentBatch(db, orgId, leaf.id)) return "more";
  if (await removeRuns(db, orgId, leaf)) return "more";
  const child = await db
    .selectFrom("conversations")
    .select("id")
    .where("org_id", "=", orgId)
    .where("parent_conversation_id", "=", leaf.id)
    .limit(1)
    .executeTakeFirst();
  if (child) return "more";

  if (await detachConversationAutomations(db, orgId, leaf.id, outbox)) return "more";
  if (leaf.id === conversationId) {
    await db
      .deleteFrom("permission_authority_epochs")
      .where("kind", "=", "root")
      .where("id", "=", leaf.id)
      .execute();
  }
  await db
    .deleteFrom("conversations")
    .where("org_id", "=", orgId)
    .where("id", "=", leaf.id)
    .execute();
  return leaf.id === conversationId ? "done" : "more";
}
