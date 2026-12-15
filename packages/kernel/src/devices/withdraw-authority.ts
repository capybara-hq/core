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
  | { deviceId: string; dated: { delegations: string[]; directories: string[] } }
  | { rootConversationId: string; autoOnly?: boolean }
  | { deviceId: string; reduction?: { outside: boolean; services: boolean; service?: string } }
  | { taskId: string; grantId: string; accountId: string }
);

/** Both direct and paged writers take the selected rows in ID order first. */
async function revokeRows(
  db: Db,
  orgId: string,
  phase: Exclude<WithdrawalPage["phase"], "binding">,
  ids: string[],
  reason: string,
  autoOnly = false,
) {
  if (!ids.length) return;
  const revoked_at = sql<Date>`clock_timestamp()`;
  if (phase === "delegation") {
    const grants = await db
      .updateTable("device_delegations")
      .set((eb) => ({ revoked_at, revoked_reason: reason, revision: eb("revision", "+", 1) }))
      .where("org_id", "=", orgId)
      .where("id", "in", ids)
      .returning([
        "id",
        "conversation_id",
        "account_id",
        "device_id",
        "task_id",
        "revision",
        "scope",
      ])
      .execute();
    const roots = grants.flatMap((g) => (g.conversation_id ? [g.conversation_id] : []));
    if (!autoOnly && roots.length)
      await db
        .updateTable("conversations")
        .set((eb) => ({
          permission_profile: "request-approval" as const,
          permission_consent: null,
          permission_revision: eb("permission_revision", "+", 1),
        }))
        .where("org_id", "=", orgId)
        .where("id", "in", roots)
        .execute();
    for (const g of grants)
      await audit(db, {
        orgId,
        ...(autoOnly && { actorAccountId: g.account_id }),
        action: "device.delegation_revoked",
        target: g.id,
        detail: {
          deviceId: g.device_id,
          reason,
          revision: g.revision,
          scope: g.scope,
          conversationId: g.conversation_id,
          taskId: g.task_id,
        },
      });
  } else if (phase === "directory") {
    const directories = await db
      .updateTable("conversation_device_directories")
      .set({ revoked_at })
      .where("org_id", "=", orgId)
      .where("id", "in", ids)
      .returning(["id", "root_conversation_id", "device_id"])
      .execute();
    for (const d of directories)
      await audit(db, {
        orgId,
        action: "device.directory_revoked",
        target: d.device_id,
        detail: { directoryId: d.id, rootConversationId: d.root_conversation_id, reason },
      });
  } else if (phase === "consent") {
    // Re-enabling a provider must not revive a previous host or outside-sandbox approval.
    await db
      .updateTable("device_owner_consents")
      .set((eb) => ({ revoked_at, revoked_reason: reason, revision: eb("revision", "+", 1) }))
      .where("org_id", "=", orgId)
      .where("id", "in", ids)
      .execute();
  } else {
    await db
      .updateTable("device_person_modes")
      .set({ revoked_at, revoked_reason: reason })
      .where("org_id", "=", orgId)
      .where("id", "in", ids)
      .execute();
  }
}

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
  const dated = "dated" in target ? target.dated : undefined;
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
    .select(["id", "device_id", "conversation_id"])
    .where("org_id", "=", orgId)
    .where("revoked_at", "is", null);
  if ("taskId" in target)
    grants = grants
      .where("task_id", "=", target.taskId)
      .where("id", "=", target.grantId)
      .where("account_id", "=", target.accountId);
  else if ("deviceId" in target) grants = grants.where("device_id", "=", target.deviceId);
  else grants = grants.where("conversation_id", "in", conversations);
  if (dated)
    grants = grants.where(
      sql<boolean>`expires_at IS NOT NULL AND id=ANY(${dated.delegations}::text[])`,
    );
  if (reduction)
    grants = grants.where(sql<boolean>`(
    (${reduction.outside} AND scope->'kinds' ? 'outside-sandbox')
 OR (${reduction.services} AND scope->'kinds' ? 'host-service' AND ${reduction.service ? sql`scope->'services' ? ${reduction.service}` : sql`true`})
 )`);
  const locked = await grants.orderBy("id").forUpdate().execute();
  await revokeRows(
    db,
    orgId,
    "delegation",
    locked.map((g) => g.id),
    reason,
    autoOnly || "taskId" in target,
  );
  for (const g of locked) {
    await changeAuthority(db, outbox, orgId, "delegation", g.id, reason);
    affected.add(g.device_id);
  }
  if (!("taskId" in target)) {
    const roots = reduction
      ? locked.flatMap((g) => (g.conversation_id ? [g.conversation_id] : []))
      : conversations;
    if (!reduction || roots.length) {
      let dirs = db
        .selectFrom("conversation_device_directories")
        .select(["id", "device_id"])
        .where("org_id", "=", orgId)
        .where("revoked_at", "is", null);
      if (dated)
        dirs = dirs.where(
          sql<boolean>`expires_at IS NOT NULL AND id=ANY(${dated.directories}::text[])`,
        );
      if (device) dirs = dirs.where("device_id", "=", device);
      if (!device || reduction) dirs = dirs.where("root_conversation_id", "in", roots);
      const directories = await dirs.orderBy("id").forUpdate().execute();
      await revokeRows(
        db,
        orgId,
        "directory",
        directories.map((d) => d.id),
        reason,
      );
      for (const d of directories) {
        await changeAuthority(db, outbox, orgId, "directory", d.id, reason);
        affected.add(d.device_id);
      }
    }
    if (
      !dated &&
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
      const decisionsByPerson = await modes.orderBy("id").forUpdate().execute();
      await revokeRows(
        db,
        orgId,
        "person-mode",
        decisionsByPerson.map((m) => m.id),
        reason,
      );
      for (const m of decisionsByPerson)
        await changeAuthority(db, outbox, orgId, "person-mode", m.id, reason);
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

const pageSize = 32;

// Pre-cutover jobs carry a delegation ID for timers and a binding ID for refresh.
// They can only withdraw dated rows, never authorize work or renew a grant.
export type DatedJob = {
  orgId: string;
  deviceId: string;
  kind: "expiry" | "reminder" | "refresh";
  id: string;
  revision: number;
};

/** One transaction per device page. Revocation removes rows from the next page,
 * so another replica can resume without a cursor or a process-local checkpoint. */
export async function withdrawDatedPage(
  db: Db,
  outbox: Owed,
  ceilings: Pick<PermissionCeilingWrites, "lock" | "publishLocked">,
  request: DatedJob | { orgId: string; deviceId: string },
) {
  const { orgId, deviceId } = request;
  const job = "kind" in request ? request : undefined;
  const dated = sql<boolean>`revoked_at IS NULL AND expires_at IS NOT NULL`;
  const device = await db
    .selectFrom("devices")
    .select("id")
    .where("org_id", "=", orgId)
    .where("id", "=", deviceId)
    .forNoKeyUpdate()
    .$if(!job, (q) => q.skipLocked())
    .executeTakeFirst();
  if (!device) return false;
  const target = { orgId, deviceId: device.id };
  await ceilings.lock(target, "device");

  let grants = db
    .selectFrom("device_delegations")
    .select(["id", "conversation_id"])
    .where("org_id", "=", orgId)
    .where("device_id", "=", device.id)
    .where(dated);
  let dirs = db
    .selectFrom("conversation_device_directories")
    .select("id")
    .where("org_id", "=", orgId)
    .where("device_id", "=", device.id)
    .where(dated);
  if (job?.kind === "refresh") {
    const deps = db
      .selectFrom("device_work_dependencies as d")
      .innerJoin("device_work_bindings as b", (j) =>
        j.onRef("b.org_id", "=", "d.org_id").onRef("b.id", "=", "d.binding_id"),
      )
      .select("d.authority_id")
      .where("d.org_id", "=", orgId)
      .where("b.device_id", "=", device.id)
      .where("b.id", "=", job.id)
      .where("b.revision", "=", job.revision);
    grants = grants.where(
      "id",
      "in",
      deps
        .where("d.authority_kind", "=", "delegation")
        .where("d.revision", "=", sql<number>`device_delegations.revision`),
    );
    dirs = dirs.where("id", "in", deps.where("d.authority_kind", "=", "directory"));
  } else if (job) {
    grants = grants.where("id", "=", job.id).where("revision", "=", job.revision);
  }
  const page = await grants.orderBy("id").limit(pageSize).execute();
  const directories =
    job && job.kind !== "refresh"
      ? []
      : (await dirs.orderBy("id").limit(pageSize).execute()).map((d) => d.id);
  if (!page.length && !directories.length) return false;
  // Match the profile writer's order: device, ceiling, conversation, grant.
  const roots = page.flatMap((g) => (g.conversation_id ? [g.conversation_id] : []));
  if (roots.length)
    await db
      .selectFrom("conversations")
      .select("id")
      .where("org_id", "=", orgId)
      .where("id", "in", roots)
      .orderBy("id")
      .forNoKeyUpdate()
      .execute();
  await withdrawLockedDated(
    db,
    outbox,
    ceilings,
    target,
    directories,
    page.map((g) => g.id),
  );
  return true;
}

// Caller holds the device and ceiling locks. Maintenance never selects grants.
export async function withdrawLockedDated(
  db: Db,
  outbox: Owed,
  ceilings: Pick<PermissionCeilingWrites, "publishLocked">,
  target: { orgId: string; deviceId: string },
  directories: string[],
  delegations: string[] = [],
) {
  await withdrawAuthority(
    db,
    outbox,
    { ...target, dated: { delegations, directories } },
    "duration_removed",
  );
  await ceilings.publishLocked(target, "device", false);
}

/** A disabled device cannot admit new work. Defer dependency traversal to the binding phase,
 * where every remaining binding is stopped once, even for a grant with many dependencies. */
async function withdrawBatch(
  db: Db,
  outbox: Owed,
  page: WithdrawalPage,
  deviceId: string,
  phase: WithdrawalPage["phase"],
  cursor: string | null,
) {
  const { orgId } = page;
  const reason = page.scope === "org" ? "org_deleted" : "provider_disabled";
  if (phase === "binding") {
    const work = await db
      .selectFrom("device_work_bindings")
      .select("id")
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("status", "not in", ["stopping", "stopped"])
      .$if(cursor !== null, (q) => q.where("id", ">", cursor as string))
      .orderBy("id")
      .limit(pageSize)
      .execute();
    if (!work.length) return null;
    const ids = work.map((b) => b.id);
    await db
      .selectFrom("sandbox_operation_intents as i")
      .innerJoin("device_work_bindings as b", (j) =>
        j
          .onRef("b.org_id", "=", "i.org_id")
          .onRef("b.device_id", "=", "i.device_id")
          .onRef("b.instance_id", "=", "i.instance_id")
          .onRef("b.tag", "=", "i.tag"),
      )
      .select("i.operation_id")
      .where("i.org_id", "=", orgId)
      .where("b.id", "in", ids)
      .orderBy("i.operation_id")
      .forUpdate("i")
      .execute();
    const rows = await db
      .selectFrom("device_work_bindings")
      .selectAll()
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("id", "in", ids)
      .orderBy("id")
      .forUpdate()
      .execute();
    for (const b of rows) await stopBinding(db, outbox, b, reason);
    return work.length === pageSize ? (work.at(-1)?.id ?? null) : null;
  }

  const table =
    phase === "delegation"
      ? "device_delegations"
      : phase === "directory"
        ? "conversation_device_directories"
        : phase === "consent"
          ? "device_owner_consents"
          : "device_person_modes";
  const rows = await db
    .selectFrom(table)
    .select("id")
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .where("revoked_at", "is", null)
    .$if(cursor !== null, (q) => q.where("id", ">", cursor as string))
    .orderBy("id")
    .limit(pageSize)
    .forUpdate()
    .execute();
  if (!rows.length) return null;
  const ids = rows.map((r) => r.id);
  await revokeRows(db, orgId, phase, ids, reason);
  return rows.length === pageSize ? (rows.at(-1)?.id ?? null) : null;
}

/** The generation, device, phase and cursor are one compare-and-swap. Finish a small
 * device atomically. Spill to a follow-up only for a full batch or another device. */
export async function withdrawPage(
  db: Db,
  outbox: Owed,
  ceilings: Pick<PermissionCeilingWrites, "lock" | "publishLocked">,
  page: WithdrawalPage,
) {
  const { orgId, id, cursor, generation } = page;
  const fence = await db
    .selectFrom("device_withdrawals")
    .selectAll()
    .where("org_id", "=", orgId)
    .where("id", "=", id)
    .forUpdate()
    .executeTakeFirst();
  if (
    !fence ||
    fence.state === "complete" ||
    fence.generation !== generation ||
    fence.scope !== page.scope ||
    fence.provider !== page.provider ||
    fence.device_id !== page.deviceId ||
    fence.phase !== page.phase ||
    fence.cursor !== cursor
  )
    return;
  const devices = db
    .selectFrom("devices")
    .select("id")
    .where("org_id", "=", orgId)
    .$if(fence.provider !== null, (q) => q.where("provider", "=", fence.provider as string))
    .orderBy("id");
  const advance = async (deviceId: string, phase: WithdrawalPage["phase"], next: string | null) => {
    await db
      .updateTable("device_withdrawals")
      .set({ state: "running", phase, device_id: deviceId, cursor: next })
      .where("org_id", "=", orgId)
      .where("id", "=", id)
      .execute();
    await oweWithdrawalPage(outbox, { ...page, deviceId, phase, cursor: next });
  };
  const current = await devices
    .$if(page.deviceId !== null, (q) => q.where("id", ">=", page.deviceId as string))
    .limit(1)
    .forNoKeyUpdate()
    .executeTakeFirst();
  if (current) {
    const deviceId = current.id;
    const target = { orgId, deviceId };
    await ceilings.lock(target, "device");
    const phases = ["delegation", "directory", "person-mode", "consent", "binding"] as const;
    const resume = deviceId === page.deviceId;
    if (!resume || (page.phase === "delegation" && cursor === null)) {
      await invalidateServiceNetwork(db, outbox, orgId, deviceId);
      await db
        .updateTable("device_host_decisions")
        .set({ closed_at: sql<Date>`clock_timestamp()` })
        .where("org_id", "=", orgId)
        .where("device_id", "=", deviceId)
        .where("closed_at", "is", null)
        .execute();
    }
    for (const phase of phases.slice(resume ? phases.indexOf(page.phase) : 0)) {
      const next = await withdrawBatch(
        db,
        outbox,
        page,
        deviceId,
        phase,
        resume && phase === page.phase ? cursor : null,
      );
      if (next !== null) return advance(deviceId, phase, next);
    }
    await ceilings.publishLocked(target, "device", true);
    const nextDevice = await devices.where("id", ">", deviceId).limit(1).executeTakeFirst();
    if (nextDevice) return advance(nextDevice.id, "delegation", null);
  }
  await db
    .updateTable("device_withdrawals")
    .set({ state: "complete", phase: "done", device_id: null, cursor: null })
    .where("org_id", "=", orgId)
    .where("id", "=", id)
    .execute();
}
