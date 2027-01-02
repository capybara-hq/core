import { createHash, createPublicKey, verify } from "node:crypto";
import {
  type DebtChallenge,
  type DebtReceipt,
  type DebtWork,
  debtProofBytes,
  deviceExecTagTime,
} from "@capybara-hq/plugin-sdk";
import { DEVICE_DIAL_IN_PROTOCOL } from "@capybara-hq/plugin-sdk/device-protocol";
import { sql } from "kysely";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { LOCAL_SERVICE } from "../device-access/host-decisions.js";
import { recoveryWriter } from "../device-access/host-services/recovery.js";
import { audit } from "../identity/audit.js";
import { lockCommandStops, settleCommandStops } from "./debt-command-stops.js";
import { UNKNOWN_ENROLLMENT } from "./enrollment-debt.js";

type Origin = { orgId: string; deviceId: string; accountId: string; machineId: string };
type Request = Origin & {
  newMachineId: string;
  attempt: string;
  currentBootId: string;
  maxFrameBytes: number;
};
export type DebtSnapshot = Origin & { challenge: DebtChallenge };
const boot = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function workKey(w: DebtWork) {
  return JSON.stringify("tag" in w ? [w.tag] : [w.service, w.placementId, w.treeId ?? null]);
}
async function origin(db: KernelSchemaDb, k: Origin) {
  if (k.machineId === UNKNOWN_ENROLLMENT) return;
  return db
    .selectFrom("device_machines")
    .select([
      "boot_id",
      sql<string | null>`consent->>'epoch'`.as("epoch"),
      "debt_key_unavailable",
      "debt_commitment",
      "debt_cursor",
      "debt_attempt",
      "debt_snapshot",
    ])
    .where("org_id", "=", k.orgId)
    .where("device_id", "=", k.deviceId)
    .where("account_id", "=", k.accountId)
    .where("id", "=", k.machineId)
    .where("revoked_at", "is not", null)
    .where("legacy_settlement_fence", "is", null)
    .forUpdate()
    .executeTakeFirst();
}
async function lockedWork(db: KernelSchemaDb, k: Origin, epoch: string | null) {
  const { orgId, deviceId, machineId, accountId } = k;
  // Preserve the host-before-journal order used when enrollment is withdrawn.
  // Mixed-origin tag lists are never acknowledged by a single machine.
  const hosts = await db
    .selectFrom("device_private_hosts as h")
    .select(["id", "kill_tags", sql<string>`to_jsonb(h)::text`.as("snapshot")])
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .where("revoked_at", "is not", null)
    .where("kill_acked_at", "is", null)
    .where(sql<boolean>`cardinality(h.kill_tags)>0 AND NOT EXISTS (
      SELECT FROM unnest(h.kill_tags) AS kill(tag) WHERE NOT EXISTS (
        SELECT FROM capybara.sandbox_operation_intents i WHERE i.org_id=h.org_id AND i.device_id=h.device_id
        AND i.instance_machine_id=${machineId} AND i.tag=kill.tag AND NOT i.legacy
        AND i.method IN ('exec','background') AND NOT i.owner_acknowledged_uncertain))`)
    .orderBy("id")
    .forUpdate()
    .execute();
  // Keep the journal before the binding, matching late stop acknowledgements.
  const commands = await db
    .selectFrom("sandbox_operation_intents as i")
    .select([
      "operation_id",
      "account_id",
      "instance_id",
      "instance_created_at",
      "execution_id",
      "provider",
      "revoke_acknowledged",
      "tag",
      sql<string>`jsonb_build_array(account_id,instance_machine_id,provider,provider_version,revoke_acknowledged,operation_id,tag,instance_id,instance_created_at,execution_id,method,updated_at)::text`.as(
        "snapshot",
      ),
    ])
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .where("instance_machine_id", "=", machineId)
    .where("legacy", "=", false)
    .where("state", "=", "revoked")
    .where(sql<boolean>`(NOT i.revoke_acknowledged OR EXISTS (
    SELECT FROM capybara.device_provider_stop_evidence e WHERE e.org_id=i.org_id AND e.device_id=i.device_id
     AND e.machine_id=i.instance_machine_id AND e.source_kind='operation' AND e.source_id=i.operation_id
     AND e.settled_at IS NULL AND e.retired_at IS NULL))`)
    .where("owner_acknowledged_uncertain", "=", false)
    .where("method", "in", ["exec", "background"])
    .orderBy("operation_id")
    .forUpdate()
    .execute();
  const rows = await db
    .selectFrom("device_enrollment_debts as d")
    .selectAll()
    .select(sql<string>`to_jsonb(d)::text`.as("snapshot"))
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .where("account_id", "=", accountId)
    .where("machine_id", "=", machineId)
    .orderBy("id")
    .forUpdate()
    .execute();
  const work = new Map<string, DebtWork>();
  const bindings = rows.map((row) => {
    const item: DebtWork = row.tag
      ? { tag: row.tag }
      : {
          service: row.service ?? "",
          placementId: row.placement_id ?? "",
          ...(row.tree_id && { treeId: row.tree_id }),
        };
    const key = workKey(item);
    work.set(key, item);
    return { id: row.id, key };
  });
  for (const { tag } of commands) work.set(workKey({ tag }), { tag });
  for (const h of hosts) for (const tag of h.kill_tags ?? []) work.set(workKey({ tag }), { tag });
  const stops = await lockCommandStops(db, k, epoch, commands, rows);
  return { rows, commands, work, bindings, hosts, stops };
}
type Locked = Awaited<ReturnType<typeof lockedWork>>;
function digest(challenge: DebtChallenge, pin: string, set: Locked) {
  const hash = createHash("sha256").update(JSON.stringify([challenge, pin]));
  for (const h of set.hosts) hash.update(h.snapshot);
  for (const row of set.commands) hash.update(row.snapshot);
  for (const row of set.rows) hash.update(row.snapshot);
  if (set.stops?.length) hash.update(JSON.stringify(set.stops));
  return hash.digest("hex");
}
function page(c: DebtChallenge, set: Locked, cursor: string | null, maxBytes: number) {
  // Reserve space for both frames including the receipt signature. The ordered
  // cursor advances on refusal too, so one unknown exit cannot starve later work.
  let available = maxBytes - Buffer.byteLength(JSON.stringify(c)) - 256;
  const keys = [...set.work.keys()];
  const start = cursor ? keys.indexOf(cursor) + 1 : 0;
  let last = cursor;
  for (let i = 0; i < keys.length && c.work.length < 4096; i++) {
    const key = keys[(start + i) % keys.length];
    if (!key) continue;
    const w = set.work.get(key);
    if (!w || ("tag" in w && deviceExecTagTime(w.tag) === null)) continue;
    const bytes = Buffer.byteLength(JSON.stringify(w)) + 1;
    if (bytes > available) continue;
    available -= bytes;
    c.work.push(w);
    last = key;
  }
  return last;
}

type CompletionIdentity = Origin & { newMachineId: string };

function terminalMarker(k: CompletionIdentity, attempt: string, pin: string, bootId: string) {
  const identity = createHash("sha256")
    .update(
      JSON.stringify([
        `${DEVICE_DIAL_IN_PROTOCOL}/debt.complete`,
        k.orgId,
        k.deviceId,
        k.accountId,
        k.machineId,
        k.newMachineId,
        attempt,
        pin,
        bootId,
      ]),
    )
    .digest("hex");
  return `complete:${attempt}:${identity}`;
}

/** The gateway holds the authenticated replacement locks. Re-send only the
 * original confirmation lost after commit. Empty debt alone proves nothing. */
export async function completedDebt(db: KernelSchemaDb, k: CompletionIdentity) {
  const m = await origin(db, k);
  if (
    !m?.debt_commitment ||
    !m.boot_id ||
    m.debt_attempt ||
    !m.debt_snapshot?.startsWith("complete:")
  )
    return;
  const attempt = m.debt_snapshot.split(":")[1];
  if (!attempt || terminalMarker(k, attempt, m.debt_commitment, m.boot_id) !== m.debt_snapshot)
    return;
  const set = await lockedWork(db, k, m.epoch);
  if (set.work.size || !set.stops || set.stops.length) return;
  return {
    type: "debt.complete" as const,
    attempt,
    machineId: k.machineId,
    newMachineId: k.newMachineId,
  };
}

/** Both calls run under device, authority and authenticated replacement locks.
 * The gateway rechecks the live connection and credential in both transactions. */
export async function snapshotDebt(
  db: KernelSchemaDb,
  input: Request,
): Promise<DebtSnapshot | undefined> {
  const {
    orgId,
    deviceId,
    accountId,
    machineId,
    newMachineId,
    currentBootId,
    attempt,
    maxFrameBytes,
  } = input;
  if (
    machineId === newMachineId ||
    !boot.test(currentBootId) ||
    !Number.isSafeInteger(maxFrameBytes)
  )
    return;
  const m = await origin(db, input);
  if (!m?.debt_commitment || !m.boot_id || !boot.test(m.boot_id)) return;
  // Key loss breaks local same-boot continuity even if the original key is restored.
  const sameBoot = currentBootId.toLowerCase() === m.boot_id.toLowerCase();
  if (sameBoot && m.debt_key_unavailable) return;
  const set = await lockedWork(db, input, m.epoch);
  if (!set.stops || !set.work.size || set.rows.some((r) => r.boot_id !== m.boot_id)) return;
  const challenge: DebtChallenge = {
    type: "debt.settle",
    attempt,
    machineId,
    newMachineId,
    bootId: m.boot_id,
    currentBootId,
    work: [],
  };
  if (Buffer.byteLength(JSON.stringify(challenge)) + 256 > maxFrameBytes) return;
  let cursor = m.debt_cursor;
  if (sameBoot) {
    cursor = page(challenge, set, cursor, maxFrameBytes);
    if (!challenge.work.length) return;
  }
  await db
    .updateTable("device_machines")
    .set({
      debt_attempt: attempt,
      debt_attempt_at: sql`clock_timestamp()`,
      debt_snapshot: digest(challenge, m.debt_commitment, set),
      debt_cursor: cursor,
    })
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .where("id", "=", machineId)
    .execute();
  return { orgId, deviceId, accountId, machineId, challenge };
}
function verified(pin: string, challenge: DebtChallenge, r: DebtReceipt) {
  if (!r.ok || !/^[0-9a-f]{128}$/.test(r.proof)) return false;
  try {
    const key = createPublicKey({
      key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(pin, "hex").toString("base64url") },
      format: "jwk",
    });
    return verify(null, debtProofBytes(challenge, r), key, Buffer.from(r.proof, "hex"));
  } catch {
    return false;
  }
}

// Exact evidence names the service and placement. The consumed challenge
// binds the old machine and the locked debt snapshot, including its epoch.
async function confirmHostStops(
  db: KernelSchemaDb,
  s: Origin,
  epoch: string,
  rows: Awaited<ReturnType<typeof lockedWork>>["rows"],
  keys: Set<string>,
) {
  for (const row of rows) {
    const placementId = row.placement_id;
    if (
      row.service !== LOCAL_SERVICE ||
      !placementId ||
      row.epoch !== epoch ||
      row.tree_id !== null ||
      row.tag !== null ||
      !keys.has(workKey({ service: LOCAL_SERVICE, placementId }))
    )
      continue;
    await recoveryWriter(db, placementId);
    await db
      .updateTable("device_service_placements")
      .set({
        next_spec: sql`jsonb_set(next_spec,'{recovery,stoppedPlacement}',to_jsonb(placement_id))`,
      })
      .where("org_id", "=", s.orgId)
      .where("device_id", "=", s.deviceId)
      .where("account_id", "=", s.accountId)
      .where("machine_id", "=", s.machineId)
      .where("epoch", "=", epoch)
      .where("extension", "=", "local-agents")
      .where("service", "=", "agents")
      .where("placement_id", "=", placementId)
      .where("status", "=", "stopped")
      .where(sql<boolean>`next_spec ? 'recovery'`)
      .execute();
  }
}

/** A false result can commit a proven subset. Only true authorizes debt.complete. */
export async function confirmDebt(
  db: KernelSchemaDb,
  s: DebtSnapshot,
  r: DebtReceipt,
): Promise<boolean> {
  const { orgId, deviceId, machineId, challenge } = s;
  const m = await origin(db, s);
  if (!m?.debt_commitment || m.debt_attempt !== challenge.attempt) return false;
  const set = await lockedWork(db, s, m.epoch);
  const consumed = await db
    .updateTable("device_machines")
    .set({ debt_attempt: null, debt_attempt_at: null, debt_snapshot: null })
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .where("id", "=", machineId)
    .where("debt_attempt", "=", challenge.attempt)
    .where("debt_attempt_at", ">", sql<Date>`clock_timestamp()-interval '15 seconds'`)
    .executeTakeFirstOrThrow();
  if (
    !consumed.numUpdatedRows ||
    !set.stops ||
    !r.ok ||
    m.boot_id !== challenge.bootId ||
    (m.debt_key_unavailable &&
      (r.mode !== "reboot" ||
        challenge.currentBootId.toLowerCase() === challenge.bootId.toLowerCase())) ||
    m.debt_snapshot !== digest(challenge, m.debt_commitment, set) ||
    !verified(m.debt_commitment, challenge, r)
  )
    return false;
  const keys = new Set(r.mode === "reboot" ? set.work.keys() : r.work.map(workKey));
  const ids = set.bindings.filter((b) => keys.has(b.key)).map((b) => b.id);
  if (r.mode === "exact" && m.epoch) await confirmHostStops(db, s, m.epoch, set.rows, keys);
  const commands = set.commands.filter(
    (row) => !row.revoke_acknowledged && keys.has(workKey({ tag: row.tag })),
  );
  if (commands.length) {
    const ops = commands.map((row) => row.operation_id);
    const result = await db
      .updateTable("sandbox_operation_intents")
      .set({ revoke_acknowledged: true, updated_at: sql`clock_timestamp()` })
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("instance_machine_id", "=", machineId)
      .where("operation_id", "=", sql<string>`ANY(${ops}::text[])`)
      .where("state", "=", "revoked")
      .where("legacy", "=", false)
      .where("revoke_acknowledged", "=", false)
      .where("owner_acknowledged_uncertain", "=", false)
      .executeTakeFirstOrThrow();
    if (result.numUpdatedRows !== BigInt(ops.length)) throw Error("Debt journal changed");
    await db
      .updateTable("background_tasks")
      .set({
        launch_state: "terminal",
        stopping_at: null,
        status: sql`CASE WHEN status='running' THEN 'lost' ELSE status END`,
        lost_reason: sql`CASE WHEN status='running' THEN 'launch_revoked' ELSE lost_reason END`,
        finished_at: sql`coalesce(finished_at,clock_timestamp())`,
      })
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("operation_id", "=", sql<string>`ANY(${ops}::text[])`)
      .where("launch_state", "in", ["pending", "cancel-pending", "dispatched", "acknowledged"])
      .execute();
  }
  for (const h of set.hosts) {
    const tags = h.kill_tags ?? [];
    const left = tags.filter((tag) => !keys.has(workKey({ tag })));
    if (left.length === tags.length) continue;
    await db
      .updateTable("device_private_hosts")
      .set(left.length ? { kill_tags: left } : { kill_acked_at: sql`clock_timestamp()` })
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("id", "=", h.id)
      .where("kill_acked_at", "is", null)
      .returning("id")
      .executeTakeFirstOrThrow();
  }
  if (ids.length) {
    const result = await db
      .deleteFrom("device_enrollment_debts")
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("account_id", "=", s.accountId)
      .where("machine_id", "=", machineId)
      .where("id", "=", sql<string>`ANY(${ids}::text[])`)
      .executeTakeFirstOrThrow();
    if (result.numDeletedRows !== BigInt(ids.length)) throw Error("Debt bindings changed");
  }
  const covered = set.stops
    .filter((stop) => keys.has(workKey({ tag: stop.target_id })))
    .map((stop) => stop.obligation_id);
  await settleCommandStops(db, s, covered);
  const complete = covered.length === set.stops.length && keys.size === set.work.size;
  // Reuse the consumed snapshot slot for a terminal marker. Only this verified
  // final transaction may create it, never owner retirement or an empty scan.
  if (complete)
    await db
      .updateTable("device_machines")
      .set({
        debt_snapshot: terminalMarker(
          { ...s, newMachineId: challenge.newMachineId },
          challenge.attempt,
          m.debt_commitment,
          challenge.bootId,
        ),
        debt_cursor: null,
      })
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("account_id", "=", s.accountId)
      .where("id", "=", machineId)
      .where("revoked_at", "is not", null)
      .where("debt_attempt", "is", null)
      .returning("id")
      .executeTakeFirstOrThrow();
  await audit(db, {
    orgId,
    action: "device.enrollment_debt_settled",
    target: deviceId,
    detail: {
      machineId,
      newMachineId: challenge.newMachineId,
      mode: r.mode,
      bindings: ids.length,
      commands: commands.length,
      commandStops: covered.length,
      complete,
    },
  });
  return complete;
}
