import { sql } from "kysely";
import type { KernelSchemaDb as Db } from "../db/kernel-schema.js";
import { audit } from "../identity/audit.js";
import type { OutboxService } from "../infra/outbox/outbox.service.js";
import type { PermissionCeilingWrites } from "../sandbox/permission-ceiling-writes.js";
import { invalidateServiceNetwork } from "../sandbox/service-network-jobs.js";
import { changeAuthority, stopBinding } from "./grant-lifecycle.js";
import { oweWithdrawalPage, type WithdrawalPage } from "./withdrawal-fence.js";

type Owed = Pick<OutboxService, "add">;
export type WithdrawalTarget = { orgId: string } & (
  | { rootConversationId: string; autoOnly?: boolean }
  | { deviceId: string; reduction?: { outside: boolean; services: boolean; service?: string } }
  | { taskId: string }
);

/** The caller owns the enclosing authority lock. Lock each authority before inspecting
 * dependencies so that a concurrent reservation cannot escape the stop. */
export async function withdrawAuthority(
  db: Db,
  outbox: Owed,
  target: WithdrawalTarget,
  reason: string,
): Promise<void> {
  const { orgId } = target;
  const root = "rootConversationId" in target ? target.rootConversationId : undefined;
  const autoOnly = "autoOnly" in target && target.autoOnly;
  const device = "deviceId" in target ? target.deviceId : undefined;
  const reduction = "reduction" in target ? target.reduction : undefined;
  const affected = new Set<string>();
  const conversations =
    root && !autoOnly
      ? (
          await sql<{ id: string }>`
 WITH RECURSIVE tree(id) AS (
 SELECT id FROM capybara.conversations WHERE org_id=${orgId} AND id=${root}
 UNION SELECT c.id FROM capybara.conversations c JOIN tree t ON t.id=c.parent_conversation_id WHERE c.org_id=${orgId}
 ) SELECT id FROM capybara.conversations WHERE org_id=${orgId} AND id IN (SELECT id FROM tree) ORDER BY id FOR UPDATE`.execute(
            db,
          )
        ).rows.map((r) => r.id)
      : root
        ? [root]
        : [];
  let grants = db
    .selectFrom("device_delegations")
    .select(["id", "device_id", "account_id", "conversation_id"])
    .where("org_id", "=", orgId)
    .where("revoked_at", "is", null);
  if ("taskId" in target) grants = grants.where("task_id", "=", target.taskId);
  else if ("deviceId" in target) grants = grants.where("device_id", "=", target.deviceId);
  else grants = grants.where("conversation_id", "in", conversations);
  if (reduction)
    grants = grants.where(sql<boolean>`(
    (${reduction.outside} AND scope->'kinds' ? 'outside-sandbox')
 OR (${reduction.services} AND scope->'kinds' ? 'host-service' AND ${reduction.service ? sql`scope->'services' ? ${reduction.service}` : sql`true`})
 )`);
  const locked = await grants.orderBy("id").forUpdate().execute();
  for (const g of locked) {
    await db
      .updateTable("device_delegations")
      .set((eb) => ({
        revoked_at: sql<Date>`clock_timestamp()`,
        revoked_reason: reason,
        revision: eb("revision", "+", 1),
      }))
      .where("org_id", "=", orgId)
      .where("id", "=", g.id)
      .execute();
    await changeAuthority(db, outbox, orgId, "delegation", g.id, reason);
    await audit(db, {
      orgId,
      ...(autoOnly && { actorAccountId: g.account_id }),
      action: "device.delegation_revoked",
      target: g.id,
      detail: { deviceId: g.device_id, reason },
    });
    affected.add(g.device_id);
  }
  if (!("taskId" in target)) {
    const roots = reduction
      ? locked.flatMap((g) => (g.conversation_id ? [g.conversation_id] : []))
      : conversations;
    if (!reduction || roots.length) {
      let dirs = db
        .selectFrom("conversation_device_directories")
        .select(["id", "root_conversation_id", "device_id"])
        .where("org_id", "=", orgId)
        .where("revoked_at", "is", null);
      if (device) dirs = dirs.where("device_id", "=", device);
      if (!device || reduction) dirs = dirs.where("root_conversation_id", "in", roots);
      for (const d of await dirs.orderBy("id").forUpdate().execute()) {
        await db
          .updateTable("conversation_device_directories")
          .set({ revoked_at: sql<Date>`clock_timestamp()` })
          .where("org_id", "=", orgId)
          .where("id", "=", d.id)
          .execute();
        await changeAuthority(db, outbox, orgId, "directory", d.id, reason);
        await audit(db, {
          orgId,
          action: "device.directory_revoked",
          target: d.device_id,
          detail: { directoryId: d.id, rootConversationId: d.root_conversation_id, reason },
        });
        affected.add(d.device_id);
      }
      const autoRoots = locked.flatMap((g) => (g.conversation_id ? [g.conversation_id] : []));
      if (!autoOnly && autoRoots.length)
        await db
          .updateTable("conversations")
          .set((eb) => ({
            permission_profile: "request-approval" as const,
            permission_consent: null,
            permission_revision: eb("permission_revision", "+", 1),
          }))
          .where("org_id", "=", orgId)
          .where("id", "in", autoRoots)
          .execute();
    }
    if (
      !autoOnly &&
      (!reduction ||
        (reduction.services && (!reduction.service || reduction.service === "local-agents.agents")))
    ) {
      let modes = db
        .selectFrom("device_person_modes")
        .select("id")
        .where("org_id", "=", orgId)
        .where("revoked_at", "is", null);
      let work = db
        .selectFrom("device_work_bindings")
        .selectAll()
        .where("org_id", "=", orgId)
        .where("status", "not in", ["stopping", "stopped"]);
      let decisions = db
        .updateTable("device_host_decisions")
        .set({ closed_at: sql<Date>`clock_timestamp()` })
        .where("org_id", "=", orgId)
        .where("closed_at", "is", null);
      if (device) {
        modes = modes.where("device_id", "=", device);
        work = work.where("device_id", "=", device);
        decisions = decisions.where("device_id", "=", device);
      } else {
        modes = modes.where("conversation_id", "in", conversations);
        work = work.where("conversation_id", "in", conversations);
        decisions = decisions.where("conversation_id", "in", conversations);
      }
      for (const m of await modes.orderBy("id").forUpdate().execute()) {
        await db
          .updateTable("device_person_modes")
          .set({ revoked_at: sql<Date>`clock_timestamp()`, revoked_reason: reason })
          .where("org_id", "=", orgId)
          .where("id", "=", m.id)
          .execute();
        await changeAuthority(db, outbox, orgId, "person-mode", m.id, reason);
      }
      if (reduction) work = work.where("tree_id", "is not", null);
      if (reduction?.service) work = work.where("service", "=", reduction.service);
      // As in changeAuthority, completion locks the journal before the binding.
      if (!reduction) {
        let intents = db
          .selectFrom("sandbox_operation_intents")
          .select("operation_id")
          .where("org_id", "=", orgId)
          .where("state", "in", [
            "admitted",
            "dispatching",
            "started-or-unknown",
            "background-running",
          ]);
        intents = device
          ? intents.where("device_id", "=", device)
          : intents.where("conversation_id", "in", conversations);
        await intents.orderBy("operation_id").forUpdate().execute();
      }
      for (const b of await work.orderBy("id").forUpdate().execute()) {
        await stopBinding(db, outbox, b, reason);
        affected.add(b.device_id);
      }
      await decisions.execute();
    }
  }
  if (device) affected.add(device);
  for (const id of [...affected].sort()) await invalidateServiceNetwork(db, outbox, orgId, id);
}

/** The generation and cursor form a CAS. A duplicate cannot advance a newer page. */
export async function withdrawPage(
  db: Db,
  outbox: Owed,
  ceilings: Pick<PermissionCeilingWrites, "lock" | "publishLocked">,
  page: WithdrawalPage,
) {
  const { orgId, id, cursor } = page;
  const fence = await db
    .selectFrom("device_withdrawals")
    .select(["provider", "cursor"])
    .where("org_id", "=", orgId)
    .where("id", "=", id)
    .forUpdate()
    .executeTakeFirst();
  if (!fence || fence.provider !== page.provider || fence.cursor !== cursor) return;
  const devices = await db
    .selectFrom("devices")
    .select("id")
    .where("org_id", "=", orgId)
    .$if(!!fence.provider, (q) => q.where("provider", "=", fence.provider))
    .$if(cursor !== null, (q) => q.where("id", ">", cursor as string))
    .orderBy("id")
    .limit(2)
    .execute();
  // PermissionAuthorityLock permits a single device subject per transaction.
  for (const device of devices.slice(0, 1)) {
    const target = { orgId, deviceId: device.id };
    await db
      .selectFrom("devices")
      .select("id")
      .where("org_id", "=", orgId)
      .where("id", "=", device.id)
      .forNoKeyUpdate()
      .executeTakeFirstOrThrow();
    await ceilings.lock(target, "device");
    await withdrawAuthority(
      db,
      outbox,
      target,
      fence.provider ? "provider_disabled" : "org_deleted",
    );
    await ceilings.publishLocked(target, "device", true);
  }
  const last = devices[0];
  if (last && devices.length > 1) {
    await db
      .updateTable("device_withdrawals")
      .set({ cursor: last.id })
      .where("org_id", "=", orgId)
      .where("id", "=", id)
      .execute();
    await oweWithdrawalPage(outbox, { ...page, cursor: last.id });
  } else
    await db
      .deleteFrom("device_withdrawals")
      .where("org_id", "=", orgId)
      .where("id", "=", id)
      .execute();
}
