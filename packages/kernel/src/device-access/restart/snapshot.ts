import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { LocalRestartHint } from "@capybara-hq/plugin-sdk";
import { type Selectable, sql } from "kysely";
import type { KernelSchemaDb, RestartAttempt } from "../../db/kernel-schema.js";
import type { DeviceOwner } from "../../devices/owner-consent.js";
import { LOCAL_SERVICE } from "../host-decisions.js";
import { type RestartProjectionHost, readLockedRestartProjection } from "./locked.js";
import {
  type Projection,
  restartSnapshotPhase,
  snapshotMaterial,
  snapshotRows,
} from "./snapshot-material.js";

type Attempt = Selectable<RestartAttempt>;

async function clock(db: KernelSchemaDb) {
  const row = await db
    .selectNoFrom(sql<Date>`date_trunc('milliseconds',clock_timestamp())`.as("sample"))
    .executeTakeFirstOrThrow();
  return row.sample.getTime();
}

function active(db: KernelSchemaDb, p: Projection) {
  return db
    .selectFrom("device_restart_attempts")
    .selectAll()
    .select(sql<boolean>`created_at=date_trunc('milliseconds',created_at)`.as("aligned"))
    .where("org_id", "=", p.owner.orgId)
    .where("machine_id", "=", p.enrollment.machineId)
    .where("service", "=", LOCAL_SERVICE)
    .where("phase", "not in", ["finished", "abandoned", "expired"])
    .forUpdate()
    .executeTakeFirst();
}

function identity(p: Projection) {
  const { owner: o, enrollment: e } = p;
  return {
    org_id: o.orgId,
    device_id: o.deviceId,
    account_id: o.accountId,
    machine_id: e.machineId,
    service: LOCAL_SERVICE,
    authority_generation: p.authorityGeneration,
    pin: e.pin,
    epoch: e.epoch,
    placement_id: e.placementId,
    generation: e.generation,
    digest: e.digest,
    entry: e.entry,
    seal_digest: e.sealDigest,
    tree_count: p.work.length,
  } as const;
}

function sameIdentity(p: Projection, a: Attempt) {
  const expected = identity(p);
  return (
    a.sequence === p.highWater &&
    (Object.keys(expected) as (keyof typeof expected)[]).every((key) => expected[key] === a[key])
  );
}

async function sameRows(db: KernelSchemaDb, p: Projection, id: string) {
  const rows = await db
    .selectFrom("device_restart_work")
    .selectAll()
    .select(
      sql<string>`to_char(dispatched_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`.as(
        "stamp",
      ),
    )
    .where("org_id", "=", p.owner.orgId)
    .where("snapshot_id", "=", id)
    .orderBy("ordinal")
    .execute();
  return isDeepStrictEqual(
    rows.map(({ stamp, ...row }) => ({ ...row, dispatched_at: stamp })),
    snapshotRows(p, id),
  );
}

async function exactMaterial(
  db: KernelSchemaDb,
  p: Projection,
  a: Attempt & { aligned: boolean },
  maxBytes: number,
) {
  if (!a.aligned || !sameIdentity(p, a)) return;
  const createdAt = a.created_at.getTime();
  const material = snapshotMaterial(
    p,
    { snapshotId: a.snapshot_id, sequence: a.sequence, bootId: a.boot_id, createdAt },
    maxBytes,
  );
  if (
    !material ||
    material.scope.scopeDigest !== a.scope_digest ||
    material.scope.expiresAt !== a.expires_at.getTime()
  )
    return;
  if (!(await sameRows(db, p, a.snapshot_id))) return;
  return material;
}

async function revalidate(
  db: KernelSchemaDb,
  p: Projection,
  a: Attempt & { aligned: boolean },
  maxBytes: number,
) {
  const material = await exactMaterial(db, p, a, maxBytes);
  if (!material) return;
  // Check time after all lock waits and exact comparison. Committed work
  // remains owed after preflight expiry, subject to separate fresh leases.
  const phase = restartSnapshotPhase(a, p.enrollment.bootId, await clock(db));
  if (!phase) return;
  return {
    ...material,
    phase,
    currentBootId: p.enrollment.bootId,
    observedBootId: a.observed_boot_id,
    decisionId: a.decision_id,
  };
}

/** Internal material only. The caller must independently bind the session,
 * publication, live authority, negotiation, lease, database clock and proof
 * under these locks before any action. Never expose this result as approval. */
export async function readRestartSnapshot(
  host: RestartProjectionHost,
  owner: DeviceOwner,
  snapshotId: string,
  maxBytes: number,
) {
  const p = await readLockedRestartProjection(host, owner, true);
  if (!p) return;
  const db = host.db.db;
  const a = await active(db, p);
  if (a && a.snapshot_id === snapshotId) return revalidate(db, p, a, maxBytes);
}

async function insert(
  db: KernelSchemaDb,
  p: Projection,
  maxBytes: number,
  prior: Attempt | undefined,
  bootId: string,
) {
  const createdAt = await clock(db);
  const snapshotId = randomUUID();
  const sequence = (BigInt(p.highWater) + 1n).toString();

  const material = snapshotMaterial(p, { snapshotId, sequence, bootId, createdAt }, maxBytes);
  if (!material) return;
  if (prior) {
    if (createdAt < prior.expires_at.getTime()) return;
    await db
      .updateTable("device_restart_attempts")
      .set({ phase: "expired" })
      .where("org_id", "=", p.owner.orgId)
      .where("snapshot_id", "=", prior.snapshot_id)
      .where("phase", "in", ["prepared", "preparing"])
      .where("decision_id", "is", null)
      .where("observed_boot_id", "is", null)
      .where("expires_at", "<=", sql<Date>`clock_timestamp()`)
      .returning("snapshot_id")
      .executeTakeFirstOrThrow();
  }
  // 0317 advances the cursor conditionally on this insert. Leave rollback
  // to the caller's transaction if any row, transition or final check fails.
  await db
    .insertInto("device_restart_attempts")
    .values({
      ...identity(p),
      phase: "collecting",
      snapshot_id: snapshotId,
      boot_id: bootId,
      sequence,
      scope_digest: material.scope.scopeDigest,
      created_at: new Date(createdAt),
      expires_at: new Date(material.scope.expiresAt),
    })
    .execute();
  const rows = snapshotRows(p, snapshotId);
  // Twenty parameters per row. Even the maximum tree set fits in four statements.
  for (let offset = 0; offset < rows.length; offset += 1024) {
    await db
      .insertInto("device_restart_work")
      .values(rows.slice(offset, offset + 1024))
      .execute();
  }
  await db
    .updateTable("device_restart_attempts")
    .set({ phase: "preparing" })
    .where("org_id", "=", p.owner.orgId)
    .where("snapshot_id", "=", snapshotId)
    .where("phase", "=", "collecting")
    .returning("snapshot_id")
    .executeTakeFirstOrThrow();
  return snapshotId;
}

async function renewable(
  db: KernelSchemaDb,
  p: Projection,
  prior: Attempt & { aligned: boolean },
  maxBytes: number,
) {
  if (prior.phase !== "preparing" && prior.phase !== "prepared") return false;
  if (prior.observed_boot_id || prior.decision_id) return false;
  return !!(await exactMaterial(db, p, prior, maxBytes));
}

/** Explicit preparation only, inside the caller's owner transaction. No
 * implicit expiry, cancellation, observation or change to ordinary stops. */
export async function reserveRestartSnapshot(
  host: RestartProjectionHost,
  owner: DeviceOwner,
  maxBytes: number,
  hint: LocalRestartHint,
  renewal?: "owner-prepare",
) {
  const p = await readLockedRestartProjection(host, owner, true);
  if (!p || hint.placementId !== p.enrollment.placementId || hint.bootId === p.enrollment.bootId)
    return;
  const db = host.db.db;
  const prior = await active(db, p);
  if (prior && prior.boot_id !== hint.bootId) return;
  if (prior && (!renewal || (await clock(db)) < prior.expires_at.getTime())) {
    if (prior.phase !== "preparing") return;
    return revalidate(db, p, prior, maxBytes);
  }
  // A fresh owner preparation may supersede an elapsed reservation only
  // on the same live boot, with every immutable row still accounted for.
  if (prior && !(await renewable(db, p, prior, maxBytes))) return;
  // Match 0301's conservative xid ordering. Reject a cursor inserted or
  // updated in this transaction (including a savepoint). Source writers
  // must be able to observe the fence before a snapshot can be allocated.
  const visible = await db
    .selectFrom("device_restart_cursors")
    .select("boot_changed_through")
    .where("org_id", "=", p.owner.orgId)
    .where("machine_id", "=", p.enrollment.machineId)
    .where("service", "=", LOCAL_SERVICE)
    .where(
      sql<boolean>`((pg_current_xact_id()::text::bigint - xmin::text::bigint) & 4294967295) BETWEEN 1 AND 2147483647`,
    )
    .executeTakeFirst();
  if (!visible) return;
  // A missing terminal record cannot establish the original boot. The
  // future caller must also verify cancellation on the device before reuse.
  const history = db
    .selectFrom("device_restart_attempts")
    .where("org_id", "=", p.owner.orgId)
    .where("machine_id", "=", p.enrollment.machineId)
    .where("service", "=", LOCAL_SERVICE)
    .where("account_id", "=", p.owner.accountId)
    .where("device_id", "=", p.owner.deviceId);
  if (!prior && p.highWater !== "0") {
    const latest = await history
      .select("phase")
      .where("sequence", "=", p.highWater)
      .where("phase", "in", ["abandoned", "expired", "finished"])
      .forShare()
      .executeTakeFirst();
    if (!latest) return;
  }
  // The first changed hello may precede an authenticated observation.
  // Neither cancellation nor a later return to the old hello undoes it.
  const stale = await history
    .select("snapshot_id")
    .where("placement_id", "=", p.enrollment.placementId)
    .where((eb) =>
      eb.or([
        eb("sequence", "<=", visible.boot_changed_through),
        eb("boot_id", "!=", hint.bootId),
        eb("observed_boot_id", "is not", null),
        eb("phase", "=", "finished"),
      ]),
    )
    .executeTakeFirst();
  if (stale) return;
  const id = await insert(db, p, maxBytes, prior, hint.bootId);
  if (!id) return;
  const saved = await readRestartSnapshot(host, p.owner, id, maxBytes);
  if (saved?.phase !== "preparing") throw new Error("Restart snapshot did not match");
  return saved;
}
