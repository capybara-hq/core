import { createHash } from "node:crypto";
import { parseMachineConsent } from "@capybara-hq/plugin-sdk";
import { isDeviceBootId } from "@capybara-hq/plugin-sdk/device-protocol";
import { sql } from "kysely";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { snapshotLegacyHostDebt } from "../dial-in/settlement.js";
import type { OutboxService } from "../infra/outbox/outbox.service.js";
import { snapshotOwedOperations } from "../sandbox/legacy-settlement.js";
import { UNKNOWN_ENROLLMENT } from "./enrollment-debt.js";
import { owe } from "./grant-lifecycle.js";
import type { DeviceOwner } from "./owner-consent.js";
import type { OwnerLock } from "./owner-lock.js";

type Enrollments = Awaited<ReturnType<OwnerLock["lock"]>>;

/** Resolve each outstanding obligation to its recorded enrollment while holding all device
 * and machine locks. An active credential is never itself evidence of the original target. */
export async function retirementSnapshot(
  db: KernelSchemaDb,
  who: DeviceOwner,
  machines: Enrollments,
) {
  const { orgId, deviceId, accountId } = who;
  const active = machines.find((m) => !m.revoked_at);
  const legacy = machines.find((m) => m.legacy_settlement_fence);
  // A replacement may itself have incurred debt. Present one original enrollment
  // at a time and never retire a replacement's work under an older confirmation.
  const journal = await snapshotOwedOperations(db, orgId, deviceId, accountId);
  const detached =
    !legacy &&
    (await db
      .selectFrom("device_enrollment_debts")
      .select("machine_id")
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("account_id", "=", accountId)
      .orderBy("machine_id")
      .limit(1)
      .executeTakeFirst());
  const detachedId = detached ? detached.machine_id : undefined;
  const enrollmentDebts = detachedId
    ? await db
        .selectFrom("device_enrollment_debts")
        .selectAll()
        .where("org_id", "=", orgId)
        .where("device_id", "=", deviceId)
        .where("account_id", "=", accountId)
        .where("machine_id", "=", detachedId)
        .orderBy("id")
        .forUpdate()
        .execute()
    : [];
  // Do not associate orphaned cutover identities with a live enrollment,
  // commands sharing the same tag, or a later installation of the service.
  if (detachedId === UNKNOWN_ENROLLMENT) {
    if (!enrollmentDebts.length) return;
    const fence = createHash("sha256")
      .update(JSON.stringify({ orgId, deviceId, accountId, enrollmentDebts }))
      .digest("hex");
    return {
      detachedId,
      enrollmentDebts,
      bindings: [],
      dependencies: [],
      requiresSignIn: false,
      machineId: null,
      fence,
      hosts: { services: [], privateHosts: [] },
      original: undefined,
      operationIds: [],
      operations: [],
      placements: [],
      replacement: false,
      instance: undefined,
    };
  }
  const operationIds = detachedId
    ? (
        await db
          .selectFrom("sandbox_operation_intents")
          .select("operation_id")
          .where("org_id", "=", orgId)
          .where("device_id", "=", deviceId)
          .where("instance_machine_id", "=", detachedId)
          .where("operation_id", "=", sql<string>`ANY(${journal}::text[])`)
          .orderBy("operation_id")
          .execute()
      ).map((row) => row.operation_id)
    : journal;
  const hosts = await snapshotLegacyHostDebt(db, orgId, deviceId);
  if (detachedId) {
    hosts.services = [];
    const tagged = await db
      .selectFrom("sandbox_operation_intents")
      .select("tag")
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("instance_machine_id", "=", detachedId)
      .where(
        "tag",
        "=",
        sql<string>`ANY(${hosts.privateHosts.flatMap((h) => h.kill_tags ?? [])}::text[])`,
      )
      .execute();
    const originalTags = new Set(tagged.map((t) => t.tag));
    hosts.privateHosts = hosts.privateHosts.filter(
      (h) => h.kill_tags?.length && h.kill_tags.every((tag) => originalTags.has(tag)),
    );
  }
  if (
    !enrollmentDebts.length &&
    !legacy &&
    !operationIds.length &&
    !hosts.services.length &&
    !hosts.privateHosts.length
  )
    return;
  const tags = [...new Set(hosts.privateHosts.flatMap((h) => h.kill_tags ?? []))].sort();
  const operations = await db
    .selectFrom("sandbox_operation_intents")
    .select([
      "operation_id",
      "instance_machine_id",
      "instance_id",
      "instance_created_at",
      "tag",
      "legacy",
    ])
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .where(
      sql<boolean>`(operation_id = ANY(${operationIds}::text[]) OR tag = ANY(${tags}::text[]) OR (legacy AND operation_id = ANY(${tags}::text[])))`,
    )
    .orderBy("operation_id")
    .forUpdate()
    .execute();
  // Only cutover debt may predate placement IDs. Keep it in the owner snapshot,
  // but never look up a newer placement by the same service name or file digest.
  const placementIds = hosts.services.flatMap((s) =>
    s.placement_id === null ? [] : [s.placement_id],
  );
  if (!legacy && placementIds.length !== hosts.services.length) return;
  const placements = placementIds.length
    ? await db
        .selectFrom("device_service_placements")
        .select([
          "machine_id",
          "epoch",
          "account_id",
          "extension",
          "service",
          "digest",
          "placement_id",
          "generation",
          "status",
        ])
        .where("org_id", "=", orgId)
        .where("device_id", "=", deviceId)
        .where("placement_id", "=", sql<string>`ANY(${placementIds}::text[])`)
        .orderBy("placement_id")
        .forUpdate()
        .execute()
    : [];
  if (placements.length !== placementIds.length) return;
  const origins = new Set<string>();
  if (legacy) origins.add(legacy.id);
  if (detachedId) origins.add(detachedId);
  for (const p of placements) {
    const service = hosts.services.find(
      (h) =>
        h.placement_id === p.placement_id && h.extension === p.extension && h.service === p.service,
    );
    if (
      p.account_id !== accountId ||
      !service ||
      (service.digest !== null && service.digest !== p.digest)
    )
      return;
    origins.add(p.machine_id);
  }
  const known = new Set<string>();
  for (const op of operations) {
    known.add(op.tag);
    if (op.legacy) known.add(op.operation_id);
    if (op.instance_machine_id) origins.add(op.instance_machine_id);
    else if (machines.length && (!legacy || !op.legacy)) return;
  }
  // Cutover may also leave pruned tags on legacy or orphaned devices.
  if (machines.length && !legacy && tags.some((tag) => !known.has(tag))) return;
  if (origins.size > 1) return;
  const machineId = origins.values().next().value ?? null;
  if (!machineId && machines.length) return;
  const original = machines.find((m) => m.id === machineId && m.account_id === accountId);
  if (machineId && !original) return;
  if (detachedId && !original?.revoked_at) return;
  const instance = await db
    .selectFrom("device_instances as d")
    .select([
      sql<string>`d.created_at::text`.as("createdAt"),
      sql<string | null>`d.handle->>'id'`.as("id"),
    ])
    .where("d.org_id", "=", orgId)
    .where("d.device_id", "=", deviceId)
    .forShare()
    .executeTakeFirst();
  const replacement = !!active && active.id !== machineId;
  const provenCurrentLegacy =
    legacy &&
    machines.length === 1 &&
    !legacy.revoked_at &&
    isDeviceBootId(legacy.legacy_settlement_boot_id);
  const requiresSignIn = Boolean(
    original && !replacement && (original.revoked_at || (legacy && !provenCurrentLegacy)),
  );
  const bindings = await db
    .selectFrom("device_work_bindings")
    .select([
      "id",
      "machine_id",
      "epoch",
      "instance_id",
      "tag",
      "placement_id",
      "tree_id",
      "service",
      "revision",
      "status",
      "stop_reason",
    ])
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .where("status", "!=", "stopped")
    .where((eb) =>
      eb.or([
        eb("tag", "=", sql<string>`ANY(${operations.map((o) => o.tag)}::text[])`),
        eb("placement_id", "=", sql<string>`ANY(${placements.map((p) => p.placement_id)}::text[])`),
      ]),
    )
    .orderBy("id")
    .forUpdate()
    .execute();
  // Validate each candidate against the reviewed enrollment and dispatch identity
  // before including it in a decision that removes the binding.
  if (bindings.length || placements.length || enrollmentDebts.length) {
    if (!original) return;
    let epoch: string;
    try {
      epoch = parseMachineConsent(original.consent).epoch;
    } catch {
      return;
    }
    if (placements.some((p) => p.epoch !== epoch) || enrollmentDebts.some((d) => d.epoch !== epoch))
      return;
    const commands = new Map(operations.map((op) => [op.tag, op]));
    const trees = new Map(placements.map((p) => [p.placement_id, `${p.extension}.${p.service}`]));
    for (const b of bindings) {
      if (b.machine_id !== original.id || b.epoch !== epoch) return;
      if (b.tag) {
        const op = commands.get(b.tag);
        if (!op || op.instance_machine_id !== b.machine_id || op.instance_id !== b.instance_id)
          return;
      } else if (!b.placement_id || trees.get(b.placement_id) !== b.service) return;
    }
  }
  const dependencies = bindings.length
    ? await db
        .selectFrom("device_work_dependencies")
        .select(["binding_id", "authority_kind", "authority_id", "revision"])
        .where("org_id", "=", orgId)
        .where("binding_id", "=", sql<string>`ANY(${bindings.map((b) => b.id)}::text[])`)
        .orderBy("binding_id")
        .orderBy("authority_kind")
        .orderBy("authority_id")
        .forUpdate()
        .execute()
    : [];
  const evidence = {
    enrollmentDebts,
    bindings,
    dependencies,
    requiresSignIn,
    orgId,
    deviceId,
    accountId,
    machineId,
    instance,
    activeMachineId: active?.id ?? null,
    operationIds,
    operations,
    placements,
    legacyFence: legacy?.legacy_settlement_fence,
    services: hosts.services.map((s) => s.snapshot),
    privateHosts: hosts.privateHosts.map((h) => h.snapshot),
  };
  const fence: string =
    (!replacement && !legacy?.revoked_at && legacy?.legacy_settlement_fence) ||
    createHash("sha256").update(JSON.stringify(evidence)).digest("hex");
  return {
    detachedId,
    enrollmentDebts,
    bindings,
    dependencies,
    requiresSignIn,
    machineId,
    fence,
    hosts,
    original,
    operationIds,
    operations,
    placements,
    replacement,
    instance,
  };
}

/** The archived identities are no longer live delivery targets. Do not turn an owner
 * acknowledgement into a provider stop receipt. R7 verifies replacement separately. */
export async function retireBindings(
  db: KernelSchemaDb,
  outbox: Pick<OutboxService, "add">,
  who: DeviceOwner,
  snapshot: NonNullable<Awaited<ReturnType<typeof retirementSnapshot>>>,
) {
  const { orgId, deviceId } = who;
  if (snapshot.detachedId) {
    const removed = await db
      .deleteFrom("device_enrollment_debts")
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("machine_id", "=", snapshot.detachedId)
      .where("account_id", "=", who.accountId)
      .where("id", "=", sql<string>`ANY(${snapshot.enrollmentDebts.map((b) => b.id)}::text[])`)
      .executeTakeFirstOrThrow();
    if (removed.numDeletedRows !== BigInt(snapshot.enrollmentDebts.length))
      throw new Error("Enrollment debt changed");
  }
  if (snapshot.bindings.length) {
    const removed = await db
      .deleteFrom("device_work_bindings")
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("id", "=", sql<string>`ANY(${snapshot.bindings.map((b) => b.id)}::text[])`)
      .executeTakeFirstOrThrow();
    if (removed.numDeletedRows !== BigInt(snapshot.bindings.length))
      throw new Error("The retired work bindings changed");
  }
  for (const p of snapshot.placements) {
    // Only a rotation already under way (`sealed`, `retiring`, `retired`) goes on to its
    // replacement. Any other placement ends as an ordinary stop: the owner archived its owed stop,
    // and a stop never authorizes a new start.
    const rotating = ["sealed", "retiring", "retired"].includes(p.status);
    await db
      .updateTable("device_service_placements")
      .set(
        rotating
          ? { status: "retired", updated_at: sql`clock_timestamp()` }
          : { status: "stopped", rotation_from: null, updated_at: sql`clock_timestamp()` },
      )
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("machine_id", "=", p.machine_id)
      .where("epoch", "=", p.epoch)
      .where("placement_id", "=", p.placement_id)
      .where("generation", "=", p.generation)
      .returning("placement_id")
      .executeTakeFirstOrThrow();
    if (!rotating) continue;
    await owe(outbox, {
      kind: "rotate",
      orgId,
      deviceId,
      placementId: p.placement_id,
      extension: p.extension,
      service: p.service,
    });
  }
}
