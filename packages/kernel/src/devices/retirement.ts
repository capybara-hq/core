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

function unknownCutoverSnapshot<T>(who: DeviceOwner, enrollmentDebts: T[]) {
  const { orgId, deviceId, accountId } = who;
  const fence = createHash("sha256")
    .update(JSON.stringify({ orgId, deviceId, accountId, enrollmentDebts }))
    .digest("hex");
  return {
    detachedId: UNKNOWN_ENROLLMENT,
    group: {
      origin: "unknown-at-cutover" as const,
      hasUnknownEpoch: true,
      operations: 0,
      debts: enrollmentDebts.length,
      services: 0,
      privateHosts: 0,
    },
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

function originOf(
  op: { instance_machine_id: string | null; legacy: boolean },
  legacy: Enrollments[number] | undefined,
  hasMachines: boolean,
): string | null | undefined {
  if (op.instance_machine_id !== null) return op.instance_machine_id;
  if (op.legacy && legacy) return legacy.id;
  return hasMachines ? undefined : null;
}

function indexServicePlacements<
  S extends {
    placement_id: string | null;
    extension: string;
    service: string;
    digest: string | null;
  },
  P extends {
    placement_id: string;
    account_id: string;
    machine_id: string;
    extension: string;
    service: string;
    digest: string;
  },
>(
  services: S[],
  placed: P[],
  accountId: string,
  enrollmentIds: Set<string>,
  ambiguous: Set<string | null>,
): Map<string, P> | null {
  const byPlacement = new Map(placed.map((p) => [p.placement_id, p]));
  const seen = new Set<string>();
  for (const service of services) {
    if (service.placement_id === null) continue;
    const p = byPlacement.get(service.placement_id);
    // Without a verified target we cannot exclude any enrollment. Once
    // the immutable slot identifies one, quarantine only that enrollment.
    if (!p || p.account_id !== accountId || !enrollmentIds.has(p.machine_id)) return null;
    if (
      seen.has(p.placement_id) ||
      service.extension !== p.extension ||
      service.service !== p.service ||
      (service.digest !== null && service.digest !== p.digest)
    )
      ambiguous.add(p.machine_id);
    seen.add(p.placement_id);
  }
  return byPlacement;
}

function indexRecordsByTag<R extends { tag: string; operation_id: string; legacy: boolean }>(
  records: R[],
): Map<string, R> | null {
  const byTag = new Map<string, R>();
  for (const op of records) {
    for (const tag of op.legacy ? [op.tag, op.operation_id] : [op.tag]) {
      if (byTag.has(tag) && byTag.get(tag) !== op) return null;
      byTag.set(tag, op);
    }
  }
  return byTag;
}

function resolveSingleHostOrigin<
  R extends {
    state: string;
    method: string | null;
    instance_machine_id: string | null;
    legacy: boolean;
  },
  H extends { id: string; granted_by: string | null; kill_tags: string[] | null },
>(
  h: H,
  byTag: Map<string, R>,
  legacy: Enrollments[number] | undefined,
  hasMachines: boolean,
  accountId: string,
  ambiguous: Set<string | null>,
): { matched: true; origin: string | null } | { matched: false } {
  const sources = new Set<string | null>();
  let valid = h.granted_by === accountId;
  for (const tag of h.kill_tags ?? []) {
    const op = byTag.get(tag);
    const source = op ? originOf(op, legacy, hasMachines) : legacy?.id;
    if (source === undefined) valid = false;
    else sources.add(source);
    if (op && (op.state !== "revoked" || (op.method !== "exec" && op.method !== "background")))
      valid = false;
  }
  if (!h.kill_tags?.length && (legacy || !hasMachines)) sources.add(legacy?.id ?? null);
  // Do not split mixed kill lists or let unrelated, unidentifiable tags
  // swallow a separately provable enrollment.
  if (!valid || sources.size !== 1) {
    for (const source of sources) ambiguous.add(source);
    return { matched: false };
  }
  return { matched: true, origin: [...sources][0] ?? null };
}

function resolvePrivateHostOrigins<
  R extends {
    tag: string;
    operation_id: string;
    legacy: boolean;
    state: string;
    method: string | null;
    instance_machine_id: string | null;
    instance_id: string | null;
  },
  H extends { id: string; granted_by: string | null; kill_tags: string[] | null },
>(
  privateHosts: H[],
  records: R[],
  legacy: Enrollments[number] | undefined,
  hasMachines: boolean,
  accountId: string,
  ambiguous: Set<string | null>,
): { byTag: Map<string, R>; hostOrigins: Map<string, string | null> } | null {
  const byTag = indexRecordsByTag(records);
  if (!byTag) return null;
  const hostOrigins = new Map<string, string | null>();
  for (const h of privateHosts) {
    const res = resolveSingleHostOrigin(h, byTag, legacy, hasMachines, accountId, ambiguous);
    if (res.matched) hostOrigins.set(h.id, res.origin);
  }
  return { byTag, hostOrigins };
}

function validateCandidateEpochs<
  R extends { instance_machine_id: string | null; instance_id: string | null },
  P extends { machine_id: string; epoch: string; extension: string; service: string },
  D extends { epoch: string | null; tag: string | null; instance_id: string | null },
  B extends {
    machine_id: string | null;
    account_id: string;
    epoch: string | null;
    tag: string | null;
    instance_id: string | null;
    placement_id: string | null;
    service: string | null;
  },
>(
  original: Enrollments[number] | undefined,
  machineId: string | null,
  accountId: string,
  placements: P[],
  enrollmentDebts: D[],
  bindings: B[],
  byTag: Map<string, R>,
  byPlacement: Map<string, P>,
): { ok: false } | { ok: true; epoch: string | undefined; known: Map<string, string> } {
  // Missing consent cannot manufacture a new epoch. Preserve each durable
  // epoch and still cross-check live placement and command identities.
  let epoch: string | undefined;
  if (original?.consent != null) {
    try {
      epoch = parseMachineConsent(original.consent).epoch;
    } catch {
      return { ok: false };
    }
  }
  const compatible = (value: string | null, tag?: string | null) => {
    if (!value || value === "unattributed-at-cutover") return false;
    if (value === "unknown-at-cutover") return !!tag;
    return !epoch || value === epoch;
  };
  if (placements.some((p) => !compatible(p.epoch))) return { ok: false };
  const badDebt = enrollmentDebts.some((d) => {
    if (!compatible(d.epoch, d.tag)) return true;
    const op = d.tag && byTag.get(d.tag);
    return !!op && (op.instance_machine_id !== machineId || op.instance_id !== d.instance_id);
  });
  if (badDebt) return { ok: false };
  const badBinding = bindings.some((b) => {
    if (
      !original ||
      b.machine_id !== machineId ||
      b.account_id !== accountId ||
      !compatible(b.epoch, b.tag)
    )
      return true;
    if (b.tag) {
      const op = byTag.get(b.tag);
      return !op || op.instance_machine_id !== machineId || op.instance_id !== b.instance_id;
    }
    const p = b.placement_id && byPlacement.get(b.placement_id);
    return (
      !p ||
      p.machine_id !== machineId ||
      p.epoch !== b.epoch ||
      b.service !== `${p.extension}.${p.service}`
    );
  });
  if (badBinding) return { ok: false };
  const known = new Map<string, string>();
  const conflicting = [...bindings, ...enrollmentDebts].some(({ tag, epoch: recorded }) => {
    if (!tag || !recorded || recorded === "unknown-at-cutover") return false;
    if (known.has(tag)) return known.get(tag) !== recorded;
    known.set(tag, recorded);
    return false;
  });
  return conflicting ? { ok: false } : { ok: true, epoch, known };
}

/** Resolve each outstanding obligation to its recorded enrollment while holding all device
 * and machine locks. An active credential is never itself evidence of the original target. */
export async function retirementSnapshot(
  db: KernelSchemaDb,
  who: DeviceOwner,
  machines: Enrollments,
) {
  const { orgId, deviceId, accountId } = who;
  const active = machines.find((m) => !m.revoked_at);
  const fenced = machines.filter((m) => m.legacy_settlement_fence);
  const legacy = fenced[0];
  // Take hosts before the journal, as in continuity settlement. Lock the whole
  // outstanding set once, then offer only one independently verifiable group.
  const owedHosts = await snapshotLegacyHostDebt(db, orgId, deviceId);
  const journal = await snapshotOwedOperations(db, orgId, deviceId, accountId);
  const debts = await db
    .selectFrom("device_enrollment_debts")
    .selectAll()
    .select(sql<string>`created_at::text`.as("recordedAt"))
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .where("account_id", "=", accountId)
    .orderBy("machine_id")
    .orderBy("id")
    .forUpdate()
    .execute();
  if (
    !legacy &&
    !debts.length &&
    !journal.length &&
    !owedHosts.services.length &&
    !owedHosts.privateHosts.length
  )
    return;
  // Do not associate orphaned cutover identities with a live enrollment,
  // commands sharing the same tag, or a later installation of the service.
  const unknown = debts.filter((d) => d.machine_id === UNKNOWN_ENROLLMENT);
  if (unknown.length && unknown.every((d) => d.epoch === "unattributed-at-cutover")) {
    return unknownCutoverSnapshot(who, unknown);
  }
  // Two upgrade fences cannot unambiguously own pre-enrollment rows.
  if (fenced.length > 1) return null;
  const tags = [...new Set(owedHosts.privateHosts.flatMap((h) => h.kill_tags ?? []))].sort();
  const records = await db
    .selectFrom("sandbox_operation_intents")
    .select([
      "operation_id",
      sql<string>`created_at::text`.as("recordedAt"),
      "instance_machine_id",
      "instance_id",
      "instance_created_at",
      sql<string | null>`instance_created_at::text`.as("generation"),
      "method",
      "execution_id",
      "state",
      "tag",
      "legacy",
    ])
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .where(
      sql<boolean>`(operation_id = ANY(${journal}::text[]) OR tag = ANY(${tags}::text[]) OR (legacy AND operation_id = ANY(${tags}::text[])))`,
    )
    .orderBy("operation_id")
    .forUpdate()
    .execute();
  // Only cutover debt may predate placement IDs. Keep it in the owner snapshot,
  // but never look up a newer placement by the same service name or file digest.
  const placementIds = owedHosts.services.flatMap((s) =>
    s.placement_id === null ? [] : [s.placement_id],
  );
  if (!legacy && placementIds.length !== owedHosts.services.length) return null;
  const placed = placementIds.length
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
  const ambiguous = new Set<string | null>();
  const enrollmentIds = new Set(
    machines.filter((m) => m.account_id === accountId).map((m) => m.id),
  );
  const byPlacement = indexServicePlacements(
    owedHosts.services,
    placed,
    accountId,
    enrollmentIds,
    ambiguous,
  );
  if (!byPlacement) return null;
  // A legacy fence scopes only migrated rows with no recorded machine. Never
  // attach a modern unbound command to the current signed-in machine.
  const origin = (op: (typeof records)[number]) => originOf(op, legacy, machines.length > 0);
  const resolvedHosts = resolvePrivateHostOrigins(
    owedHosts.privateHosts,
    records,
    legacy,
    machines.length > 0,
    accountId,
    ambiguous,
  );
  if (!resolvedHosts) return null;
  const { byTag, hostOrigins } = resolvedHosts;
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
  const owed = new Set(journal);
  const targets = new Set([
    ...debts.map((d) => d.machine_id),
    ...records.map(origin),
    ...placed.map((p) => p.machine_id),
    ...hostOrigins.values(),
  ]);
  // OwnerLock orders by id. Resolve the upgrade barrier first, then retired
  // enrollments, leaving the active enrollment's permissions intact until last.
  const candidates = !machines.length
    ? [undefined]
    : [
        ...fenced,
        ...machines.filter((m) => !m.legacy_settlement_fence && m.revoked_at),
        ...machines.filter((m) => !m.legacy_settlement_fence && !m.revoked_at),
      ];
  const buildCandidate = async (original: Enrollments[number] | undefined) => {
    if (original && (original.account_id !== accountId || original.id === UNKNOWN_ENROLLMENT))
      return undefined;
    const machineId = original?.id ?? null;
    const legacyGroup = original?.legacy_settlement_fence;
    if (ambiguous.has(machineId) || (!legacyGroup && !targets.has(machineId))) return undefined;
    const enrollmentDebts = debts.filter((d) => d.machine_id === machineId);
    if (enrollmentDebts.length && !original?.revoked_at) return undefined;
    const hosts = {
      services: owedHosts.services.filter((s) =>
        s.placement_id === null
          ? !!legacyGroup
          : byPlacement.get(s.placement_id)?.machine_id === machineId,
      ),
      privateHosts: owedHosts.privateHosts.filter((h) => hostOrigins.get(h.id) === machineId),
    };
    const operations = records.filter((op) => origin(op) === machineId);
    const operationIds = operations
      .filter((op) => owed.has(op.operation_id))
      .map((op) => op.operation_id);
    const placements = placed.filter((p) => p.machine_id === machineId);
    if (
      !legacyGroup &&
      !enrollmentDebts.length &&
      !operationIds.length &&
      !hosts.services.length &&
      !hosts.privateHosts.length
    )
      return undefined;
    const replacement = !!active && active.id !== machineId;
    const provenCurrentLegacy =
      legacyGroup &&
      legacy &&
      machines.length === 1 &&
      !legacy.revoked_at &&
      isDeviceBootId(legacy.legacy_settlement_boot_id);
    const requiresSignIn = Boolean(
      original &&
        !original.archived &&
        !replacement &&
        (original.revoked_at || (legacyGroup && !provenCurrentLegacy)),
    );
    const bindings = await db
      .selectFrom("device_work_bindings")
      .select([
        "id",
        sql<string>`created_at::text`.as("recordedAt"),
        "machine_id",
        "account_id",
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
          eb(
            "placement_id",
            "=",
            sql<string>`ANY(${placements.map((p) => p.placement_id)}::text[])`,
          ),
        ]),
      )
      .orderBy("id")
      .forUpdate()
      .execute();
    const validated = validateCandidateEpochs(
      original,
      machineId,
      accountId,
      placements,
      enrollmentDebts,
      bindings,
      byTag,
      byPlacement,
    );
    if (!validated.ok) return undefined;
    const { epoch, known } = validated;
    const group = {
      origin: original ? ("enrollment" as const) : ("cloud" as const),
      operations: operationIds.length,
      debts: enrollmentDebts.length,
      services: hosts.services.length,
      privateHosts: hosts.privateHosts.length,
      hasUnknownEpoch:
        !!original &&
        (hosts.services.some((s) => s.placement_id === null) ||
          operations.some((op) => !known.has(op.tag)) ||
          [...bindings, ...enrollmentDebts, ...placements].some(
            (row) => row.epoch === "unknown-at-cutover",
          )),
    };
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
      group,
      journal,
      epoch,
      consentRevision: original?.consent_revision,
      archived: original?.archived,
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
      legacyFence: legacyGroup,
      legacyBoot: original?.legacy_settlement_boot_id,
      services: hosts.services.map((s) => s.snapshot),
      privateHosts: hosts.privateHosts.map((h) => h.snapshot),
    };
    const fence = createHash("sha256").update(JSON.stringify(evidence)).digest("hex");
    return {
      group,
      detachedId: enrollmentDebts.length ? (machineId ?? undefined) : undefined,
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
  };
  for (const original of candidates) {
    const matched = await buildCandidate(original);
    if (matched) return matched;
  }
  // Outstanding work without a safe target is distinct from a consumed decision.
  return null;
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
