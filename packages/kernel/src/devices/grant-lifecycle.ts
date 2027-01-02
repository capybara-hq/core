import { randomUUID } from "node:crypto";
import { DeviceAccessError, LOCAL_AGENT_PLACEMENT_TREE_LIMIT } from "@capybara-hq/plugin-sdk";
import { type Selectable, sql } from "kysely";
import type { DeviceWorkBindingsTable, KernelSchemaDb } from "../db/kernel-schema.js";
import { closeTreeRequests } from "../device-access/host-decisions.js";
import { coversLocalAgent } from "../device-access/host-scope.js";
import { type LaunchOptions, replaceLocalLaunch } from "../device-access/local-launches.js";
import { assertDeviceSettled } from "../dial-in/settlement.js";
import { audit } from "../identity/audit.js";
import type { OutboxService } from "../infra/outbox/outbox.service.js";
import { OPERATION_REVOKE } from "../sandbox/operation-revoke.js";
import { type LiveDelegation, liveDelegation } from "./live-delegation.js";
import { readEnrollment } from "./owner-consent.js";
import { recordCloudCommand, recordStop, tagStopTarget, treeStopTarget } from "./stop-evidence.js";
import { assertDeviceAvailable } from "./withdrawal-fence.js";

type Db = KernelSchemaDb;
type Owed = Pick<OutboxService, "add">;
export type Binding = Selectable<DeviceWorkBindingsTable>;
export type TreeKey = {
  orgId: string;
  deviceId: string;
  accountId: string;
  conversationId: string;
  service: string;
  placementId: string;
  treeId: string;
};
export type PlacementKey = Pick<TreeKey, "orgId" | "deviceId" | "placementId" | "service"> & {
  extension: string;
};
type Required =
  | {
      agent: string;
      mode: string;
      root: string;
      initiator: "agent" | "person";
      extension: string;
      service: string;
    }
  | { outside: boolean; hosts: string[]; directories: string[] };
export type GrantJob = { orgId: string; deviceId: string } & (
  | { kind: "abandoned"; id: string; revision: number }
  | { kind: "stop"; id: string; revision: number }
  | ({ kind: "rotate" } & PlacementKey)
);
// A scope edit updates updated_at, but cannot extend the original launch attempt.
export const abandonedLaunch = sql<boolean>`(tree_id IS NOT NULL AND status='dispatching' AND created_at<=now()-interval '5 minutes')`;
// A service stop may predate transactional tree fencing. A mark for another
// placement or an unattributed legacy row cannot identify this tree.
export const withdrawnTree = sql<boolean>`(tree_id IS NOT NULL AND status NOT IN ('stopped','stopping')
  AND EXISTS (SELECT FROM capybara.device_host_services h
    WHERE h.org_id=device_work_bindings.org_id AND h.device_id=device_work_bindings.device_id
      AND h.placement_id=device_work_bindings.placement_id
      AND h.extension || '.' || h.service = device_work_bindings.service
      AND h.stop_owed_at IS NOT NULL))`;
export const GRANT_JOB = "device-grant";
export async function owe(outbox: Owed, data: GrantJob) {
  const key = data.kind === "rotate" ? data.placementId : `${data.id}-${data.revision}`;
  await outbox.add({
    queue: "cap-kernel-maintenance",
    name: GRANT_JOB,
    orgId: data.orgId,
    jobId: [GRANT_JOB, data.kind, key].join("-"),
    data,
  });
}
export async function databaseNow(db: Db) {
  return (await db.selectNoFrom(sql<Date>`clock_timestamp()`.as("now")).executeTakeFirstOrThrow())
    .now;
}
function covers(g: LiveDelegation, r: Required) {
  const s = g.scope;
  if ("agent" in r) {
    const name = `${r.extension}.${r.service}`;
    return (
      s.kinds.includes("host-service") &&
      s.services.includes(name) &&
      coversLocalAgent(s.serviceScopes[name], r)
    );
  }
  return (
    (!r.outside || s.kinds.includes("outside-sandbox")) &&
    (!r.hosts.length || s.kinds.includes("private-host")) &&
    (!r.directories.length || s.kinds.includes("directory")) &&
    r.hosts.every((h) => s.hosts.includes(h)) &&
    r.directories.every((d) => s.directories.includes(d))
  );
}
async function lockCurrentGrant(db: Db, g: LiveDelegation) {
  const { orgId, deviceId, accountId } = g;
  const row = await db
    .selectFrom("device_delegations")
    .select("id")
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .where("account_id", "=", accountId)
    .where("id", "=", g.id)
    .where("revision", "=", g.revision)
    .where("revoked_at", "is", null)
    .forShare()
    .executeTakeFirst();
  const current =
    row &&
    (await liveDelegation(db, {
      orgId,
      deviceId,
      accountId,
      ...(g.taskId ? { taskId: g.taskId } : { rootConversationId: g.conversationId ?? "" }),
    }));
  if (current?.id === g.id && current.revision === g.revision) return current;
}
async function lockGrant(db: Db, g: LiveDelegation, required: Required) {
  const current = await lockCurrentGrant(db, g);
  if (!current || !covers(current, required))
    throw new Error("Device grant no longer covers this work");
}
export type Dependency = { kind: string; id: string; revision: number };
export async function bindWork(
  db: Db,
  key: Pick<TreeKey, "orgId" | "deviceId" | "accountId" | "conversationId"> & {
    instanceId: string;
  },
  work: { tag: string } | Pick<TreeKey, "service" | "placementId" | "treeId">,
  required: Required,
  grant: LiveDelegation | undefined,
  extra: Dependency[],
) {
  const { orgId, deviceId, accountId, conversationId, instanceId } = key;
  await assertDeviceAvailable(db, orgId, deviceId);
  if (grant) {
    if (grant.orgId !== orgId || grant.deviceId !== deviceId || grant.accountId !== accountId)
      throw new Error("Device grant owner mismatch");
    await lockGrant(db, grant, required);
  }
  const origin = await readEnrollment(db, key);
  if (
    !origin ||
    (grant &&
      (origin.machineId !== grant.scope.machineId || origin.ceiling.epoch !== grant.scope.epoch))
  )
    throw new Error("Device enrollment changed before dispatch");
  if ("tag" in work) {
    const intent = await db
      .selectFrom("sandbox_operation_intents")
      .select("instance_machine_id")
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("tag", "=", work.tag)
      .where("instance_id", "=", instanceId)
      .executeTakeFirstOrThrow();
    if (intent.instance_machine_id !== origin.machineId)
      throw new Error("Command enrollment changed");
  }
  const required_scope = JSON.stringify(required);
  const b = await db
    .insertInto("device_work_bindings")
    .values({
      org_id: orgId,
      device_id: deviceId,
      account_id: accountId,
      conversation_id: conversationId,
      task_id: grant?.taskId ?? null,
      instance_id: instanceId,
      machine_id: origin.machineId,
      epoch: origin.ceiling.epoch,
      id: randomUUID(),
      required_scope,
      status: "dispatching",
      ...("tag" in work
        ? { tag: work.tag }
        : { service: work.service, placement_id: work.placementId, tree_id: work.treeId }),
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  const deps: Dependency[] = grant
    ? [...extra, { kind: "delegation", id: grant.id, revision: grant.revision }]
    : extra;
  if (deps.length)
    await db
      .insertInto("device_work_dependencies")
      .values(
        deps.map((d) => ({
          org_id: orgId,
          binding_id: b.id,
          authority_kind: d.kind,
          authority_id: d.id,
          revision: d.revision,
          required_scope,
        })),
      )
      .execute();
  return { bindingId: b.id };
}
export function placement(db: Db, k: PlacementKey) {
  return db
    .selectFrom("device_service_placements")
    .selectAll()
    .where("org_id", "=", k.orgId)
    .where("device_id", "=", k.deviceId)
    .where("placement_id", "=", k.placementId)
    .where("extension", "=", k.extension)
    .where("service", "=", k.service)
    .forUpdate();
}
export async function sealPlacement(
  db: Db,
  outbox: Owed,
  k: PlacementKey,
  reason?: "digest_changed" | "enrollment_changed",
) {
  await assertDeviceSettled(db, k.orgId, k.deviceId);
  const p = await placement(db, k).executeTakeFirst();
  if (!p) return;
  if (p.status === "retiring" || p.status === "retired") {
    await owe(outbox, { ...k, kind: "rotate" });
    return;
  }
  // A superseded install might already have reached the host. Retire its exact
  // placement before installing next_spec, even if ready was never confirmed.
  // An ordinary stop is terminal. A delayed seal cannot authorize rotation.
  if (!["ready", "sealed"].includes(p.status) && !(p.status === "installing" && reason)) return;
  // An install never handed to the machine has nothing to retire: it ends as an ordinary stop, so
  // no rotation carries an owner's start that never ran (a new decision brings its own start).
  const unsent = p.status === "installing" && p.install_dispatched_at === null;
  if (reason) {
    const work = await db
      .selectFrom("device_work_bindings")
      .selectAll()
      .where("org_id", "=", k.orgId)
      .where("device_id", "=", k.deviceId)
      .where("placement_id", "=", k.placementId)
      .where("status", "not in", ["stopping", "stopped"])
      .orderBy("id")
      .forUpdate()
      .execute();
    for (const b of work) await stopBinding(db, outbox, b, reason);
  }
  if (unsent) {
    await db
      .updateTable("device_service_placements")
      .set({ status: "stopped", rotation_from: null, updated_at: sql`clock_timestamp()` })
      .where("org_id", "=", k.orgId)
      .where("device_id", "=", k.deviceId)
      .where("placement_id", "=", k.placementId)
      .execute();
    return;
  }
  await db
    .updateTable("device_service_placements")
    .set({
      status: "sealed",
      rotation_from: null,
      reservations: LOCAL_AGENT_PLACEMENT_TREE_LIMIT,
      updated_at: sql`clock_timestamp()`,
    })
    .where("org_id", "=", k.orgId)
    .where("device_id", "=", k.deviceId)
    .where("placement_id", "=", k.placementId)
    .execute();
  await owe(outbox, { ...k, kind: "rotate" });
}
/** The conversation row serializes this marker with owner mode decisions, including
 * the first one. A pre-delegation expectedRevision must never authorize takeover. */
async function supersedePersonMode(
  db: Db,
  outbox: Owed,
  k: TreeKey & { agent: string; mode: string; root: string },
) {
  const { orgId, conversationId, accountId, deviceId, agent, mode, root, placementId, treeId } = k;
  const prior = await db
    .selectFrom("device_person_modes")
    .select("revision")
    .where("org_id", "=", orgId)
    .where("conversation_id", "=", conversationId)
    .orderBy("revision", "desc")
    .limit(1)
    .forUpdate()
    .executeTakeFirst();
  const revoked = await db
    .updateTable("device_person_modes")
    .set({ revoked_at: sql`clock_timestamp()`, revoked_reason: "delegated" })
    .where("org_id", "=", orgId)
    .where("conversation_id", "=", conversationId)
    .where("revoked_at", "is", null)
    .returning("id")
    .execute();
  for (const row of revoked)
    await changeAuthority(db, outbox, orgId, "person-mode", row.id, "delegated");
  await db
    .insertInto("device_person_modes")
    .values({
      id: randomUUID(),
      org_id: orgId,
      device_id: deviceId,
      account_id: accountId,
      conversation_id: conversationId,
      agent,
      mode,
      root,
      revision: (prior?.revision ?? 0) + 1,
      decision: JSON.stringify({ delegated: true, placementId, treeId }),
      revoked_at: sql`clock_timestamp()`,
      revoked_reason: "delegated",
    })
    .execute();
}
export async function reserveTree(
  db: Db,
  outbox: Owed,
  k: TreeKey & {
    instanceId: string;
    extension: string;
    agent: string;
    mode: string;
    root: string;
    initiator: "person" | "agent";
    grant?: LiveDelegation | undefined;
    personModeId?: string | undefined;
    launchOptions?: LaunchOptions | undefined;
  },
) {
  const { orgId, deviceId, extension, placementId, agent, mode, root, initiator, grant } = k;
  const service = k.service.slice(extension.length + 1);
  if (
    k.service !== `${extension}.${service}` ||
    !service ||
    (initiator === "agent" ? !grant || k.personModeId !== undefined : !!grant)
  )
    throw new Error("Invalid service authority");
  await assertDeviceSettled(db, orgId, deviceId);
  await db
    .selectFrom("conversations")
    .select("id")
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .where("account_id", "=", k.accountId)
    .where("id", "=", k.conversationId)
    .where("deleted_at", "is", null)
    .where("archived_at", "is", null)
    .forUpdate()
    .executeTakeFirstOrThrow();
  const pk = { orgId, deviceId, extension, placementId, service };
  const p = await placement(db, pk).executeTakeFirstOrThrow();
  const enrollment = await readEnrollment(db, k);
  if (
    p.account_id !== k.accountId ||
    !enrollment ||
    enrollment.machineId !== p.machine_id ||
    enrollment.ceiling.epoch !== p.epoch ||
    (grant && (p.machine_id !== grant.scope.machineId || p.epoch !== grant.scope.epoch))
  )
    throw new Error("Placement owner changed");
  if (p.status !== "ready" || p.reservations >= LOCAL_AGENT_PLACEMENT_TREE_LIMIT)
    throw new DeviceAccessError("host_service_restarting", "The host service is restarting.");
  const consents = await db
    .selectFrom("device_owner_consents")
    .select(["id", "revision", "kind", "service", "files_digest"])
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .where("account_id", "=", k.accountId)
    .where("machine_id", "=", p.machine_id)
    .where("epoch", "=", p.epoch)
    .where("revoked_at", "is", null)
    .execute();
  const extra: Dependency[] = consents
    .filter(
      (c) =>
        c.kind === "hostServices" ||
        (c.kind === "service" && c.service === k.service && c.files_digest === p.digest),
    )
    .map((c) => ({ kind: "service-consent", id: c.id, revision: c.revision }));
  if (extra.length !== 2) throw new Error("Host service consent is unavailable");
  if (k.personModeId) {
    const person = await db
      .selectFrom("device_person_modes")
      .select(["id", "revision"])
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("account_id", "=", k.accountId)
      .where("conversation_id", "=", k.conversationId)
      .where("id", "=", k.personModeId)
      .where("agent", "=", agent)
      .where("mode", "=", mode)
      .where("root", "=", root)
      .where("revoked_at", "is", null)
      .forShare()
      .executeTakeFirstOrThrow();
    extra.push({ kind: "person-mode", ...person });
  }
  const result = await bindWork(
    db,
    k,
    k,
    { agent, mode, root, initiator, extension, service },
    grant,
    extra,
  );
  await replaceLocalLaunch(db, k, result.bindingId, p, consents, extra);
  if (initiator === "agent") await supersedePersonMode(db, outbox, k);
  await db
    .updateTable("device_service_placements")
    .set({ reservations: p.reservations + 1 })
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .where("placement_id", "=", placementId)
    .execute();
  if (p.reservations + 1 === LOCAL_AGENT_PLACEMENT_TREE_LIMIT) await sealPlacement(db, outbox, pk);
  return result;
}
function tree(db: Db, k: TreeKey) {
  return db
    .selectFrom("device_work_bindings")
    .selectAll()
    .where("org_id", "=", k.orgId)
    .where("device_id", "=", k.deviceId)
    .where("account_id", "=", k.accountId)
    .where("conversation_id", "=", k.conversationId)
    .where("service", "=", k.service)
    .where("placement_id", "=", k.placementId)
    .where("tree_id", "=", k.treeId)
    .forUpdate();
}
export async function confirmTree(db: Db, k: TreeKey, revision: number) {
  const b = await tree(db, k).executeTakeFirst();
  if (b?.status !== "dispatching" || revision !== b.revision) return false;
  await db
    .updateTable("device_work_bindings")
    .set({ status: "running", updated_at: sql`clock_timestamp()` })
    .where("org_id", "=", k.orgId)
    .where("id", "=", b.id)
    .execute();
  return true;
}
export async function stopTreeBinding(db: Db, outbox: Owed, k: TreeKey, reason: string) {
  // Status transitions are strictly one-way into stopping/stopped, so exclude
  // already stopping or stopped rows before FOR UPDATE. This avoids locking a
  // stopping binding before triggers on launches/decisions take the restart
  // cursor, which would invert settleRestartWork's lock order.
  const b = await db
    .selectFrom("device_work_bindings")
    .selectAll()
    .where("org_id", "=", k.orgId)
    .where("device_id", "=", k.deviceId)
    .where("account_id", "=", k.accountId)
    .where("conversation_id", "=", k.conversationId)
    .where("service", "=", k.service)
    .where("placement_id", "=", k.placementId)
    .where("tree_id", "=", k.treeId)
    .where("status", "not in", ["stopping", "stopped"])
    .forUpdate()
    .executeTakeFirst();
  if (b) await stopBinding(db, outbox, b, reason);
}
export async function stopBinding(db: Db, outbox: Owed, b: Binding, reason: string) {
  if (b.status === "stopped" || b.status === "stopping") return;
  const { org_id: orgId, device_id: deviceId, id, revision } = b;
  const changed = await db
    .updateTable("device_work_bindings")
    .set({ status: "stopping", stop_reason: reason, updated_at: sql`clock_timestamp()` })
    .where("org_id", "=", orgId)
    .where("id", "=", id)
    .where("status", "not in", ["stopping", "stopped"])
    .executeTakeFirst();
  if (!changed.numUpdatedRows) return;
  if (b.tag) await fenceCommand(db, outbox, b, reason);
  else if (b.tree_id) {
    const allocationId = b.docker_allocation_id ?? b.e2b_allocation_id;
    await recordStop(
      db,
      allocationId
        ? {
            org_id: orgId,
            device_id: deviceId,
            allocation_id: allocationId,
            source_kind: "binding",
            source_id: b.id,
            target_kind: "tree",
            target_id: JSON.stringify([b.placement_id, b.tree_id]),
          }
        : treeStopTarget(b),
    );
    await closeTreeRequests(db, orgId, b.tree_id);
    await owe(outbox, { kind: "stop", orgId, deviceId, id, revision });
  }
  await audit(db, {
    orgId,
    action: "device.work_stop_owed",
    target: id,
    detail: { deviceId, ownerAccountId: b.account_id, revision, reason },
  });
}

// The caller has already locked the authority. Stop debt survives removal of its target.
export async function changeAuthority(
  db: Db,
  outbox: Owed,
  orgId: string,
  kind: string,
  id: string,
  reason: string,
  successor?: LiveDelegation,
) {
  const next =
    successor && kind === "delegation" && successor.orgId === orgId && successor.id === id
      ? await lockCurrentGrant(db, successor)
      : undefined;
  // Completion locks the command journal before the binding. Use the same order here.
  // Admission is already excluded by the authority lock, so no new dependency can appear.
  await db
    .selectFrom("sandbox_operation_intents as i")
    .innerJoin("device_work_bindings as b", (j) =>
      j
        .onRef("b.org_id", "=", "i.org_id")
        .onRef("b.device_id", "=", "i.device_id")
        .onRef("b.instance_id", "=", "i.instance_id")
        .onRef("b.tag", "=", "i.tag"),
    )
    .innerJoin("device_work_dependencies as d", (j) =>
      j.onRef("b.org_id", "=", "d.org_id").onRef("b.id", "=", "d.binding_id"),
    )
    .select("i.operation_id")
    .where("i.org_id", "=", orgId)
    .where("d.authority_kind", "=", kind)
    .where("d.authority_id", "=", id)
    .where("b.status", "not in", ["stopping", "stopped"])
    .orderBy("i.operation_id")
    .forUpdate("i")
    .execute();
  const rows = await db
    .selectFrom("device_work_dependencies as d")
    .innerJoin("device_work_bindings as b", (j) =>
      j.onRef("b.org_id", "=", "d.org_id").onRef("b.id", "=", "d.binding_id"),
    )
    .selectAll("b")
    .select("d.revision as prior")
    .where("d.org_id", "=", orgId)
    .where("d.authority_kind", "=", kind)
    .where("d.authority_id", "=", id)
    .where("b.status", "not in", ["stopping", "stopped"])
    .orderBy("b.id")
    .forUpdate("b")
    .execute();
  for (const b of rows) {
    if (
      !next ||
      next.id !== id ||
      next.orgId !== orgId ||
      next.accountId !== b.account_id ||
      next.deviceId !== b.device_id ||
      (next.taskId ?? null) !== b.task_id ||
      next.revision !== b.prior + 1 ||
      next.scope.machineId !== b.machine_id ||
      next.scope.epoch !== b.epoch ||
      !covers(next, b.required_scope as Required)
    ) {
      await stopBinding(db, outbox, b, reason);
      continue;
    }
    const revision = b.revision + 1;
    await db
      .updateTable("device_work_dependencies")
      .set({ revision: next.revision })
      .where("org_id", "=", orgId)
      .where("binding_id", "=", b.id)
      .where("authority_kind", "=", kind)
      .where("authority_id", "=", id)
      .execute();
    await db
      .updateTable("device_work_bindings")
      .set({ revision, updated_at: sql`clock_timestamp()` })
      .where("org_id", "=", orgId)
      .where("id", "=", b.id)
      .execute();
  }
}

/** Fence the journal in the same commit. Delivery still uses Task 4's original handle and exact kill receipt. */
async function fenceCommand(db: Db, outbox: Owed, b: Binding, reason: string) {
  const changed = await db
    .updateTable("sandbox_operation_intents")
    .set({
      state: "revoked",
      outcome_unknown: sql<boolean>`state <> 'admitted'`,
      updated_at: sql`clock_timestamp()`,
    })
    .where("org_id", "=", b.org_id)
    .where("device_id", "=", b.device_id)
    .where("instance_id", "=", b.instance_id)
    .where("tag", "=", b.tag)
    .where("legacy", "=", false)
    .where("state", "in", ["admitted", "dispatching", "started-or-unknown", "background-running"])
    .returning([
      "operation_id",
      "org_id",
      "device_id",
      "provider",
      "instance_id",
      "method",
      "instance_machine_id",
      "tag",
    ])
    .executeTakeFirst();
  // Task 4 owns all retry attempts. A prior revoker already owes the initial job.
  if (!changed) return;
  await recordCloudCommand(db, changed);
  await recordStop(db, tagStopTarget(b, changed));
  await outbox.add({
    queue: "cap-kernel-maintenance",
    name: OPERATION_REVOKE,
    orgId: b.org_id,
    jobId: `${OPERATION_REVOKE}-${changed.operation_id}`,
    data: { orgId: b.org_id, operationId: changed.operation_id, reason },
  });
  if (changed.method === "background")
    await db
      .updateTable("background_tasks")
      .set({
        launch_state: "cancel-pending",
        cancel_requested_at: sql`coalesce(cancel_requested_at,now())`,
      })
      .where("org_id", "=", b.org_id)
      .where("device_id", "=", b.device_id)
      .where("operation_id", "=", changed.operation_id)
      .where("task_tag", "=", b.tag)
      .where("launch_state", "in", ["dispatched", "acknowledged"])
      .execute();
}
