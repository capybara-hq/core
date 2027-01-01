import { createPublicKey, randomUUID, verify } from "node:crypto";
import {
  decodeLocalRestartMachineFrame,
  encodeLocalRestartKernelFrame,
  isLocalRestartChallengeCurrent,
  type LocalRestartChallenge,
  type LocalRestartMachineFrame,
  localRestartProofBytes,
} from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import { clearStops } from "../../conversations/external/service/stop-recovery.js";
import { audit } from "../../identity/audit.js";
import type { OutboxService } from "../../infra/outbox/outbox.service.js";
import { MAINTENANCE_QUEUE_NAME } from "../../runtime/maintenance-queue.js";
import { readRestartDelivery } from "./delivery.js";
import type { RestartProjectionHost } from "./locked.js";
import {
  type RestartLink,
  readRestartConfirmation,
  readRestartProbe,
  restartClock,
} from "./probe.js";
import { invalidateRestartReview } from "./review.js";
import { settleRestartWork } from "./settle.js";
export type RestartProofHost = RestartProjectionHost & { outbox: Pick<OutboxService, "add"> };

function verified(
  probe: LocalRestartChallenge,
  reply: Exclude<LocalRestartMachineFrame, { type: "restart.refused" }>,
  pin: string,
) {
  try {
    const key = createPublicKey({
      key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(pin, "hex").toString("base64url") },
      format: "jwk",
    });
    return verify(
      null,
      localRestartProofBytes(probe, reply, pin),
      key,
      Buffer.from(reply.proof, "hex"),
    );
  } catch {
    return false;
  }
}

/** Consume in the authenticated owner's transaction. An invalid delivery receipt
 * leaves the challenge open for a valid reply. Act only after commit. */
export async function acceptRestartProbe(
  host: RestartProofHost,
  link: RestartLink,
  wire: Uint8Array,
  live: () => boolean,
): Promise<boolean> {
  let reply: LocalRestartMachineFrame;
  try {
    reply = decodeLocalRestartMachineFrame(wire, link.maxBytes);
  } catch {
    return false;
  }
  if (
    reply.type === "restart.refused" ||
    reply.scope.orgId !== link.orgId ||
    reply.scope.ownerId !== link.accountId ||
    reply.scope.deviceId !== link.deviceId ||
    reply.machineId !== link.machineId ||
    reply.connectionId !== link.connectionId
  )
    return false;
  if (reply.type === "restart.receipt") {
    return receiveDelivery(host, link, reply, live);
  }
  if (reply.phase === "confirm") return decide(host, link, reply, live);
  const snapshotId = reply.scope.snapshotId;
  const probe = await readRestartProbe(host, link, snapshotId, reply.attempt);
  if (!probe) return false;
  // The snapshot read locked this row and checked its pin against the live enrollment.
  const db = host.db.db;
  const parent = await db
    .selectFrom("device_restart_attempts")
    .select(["pin", "phase"])
    .where("org_id", "=", link.orgId)
    .where("snapshot_id", "=", snapshotId)
    .where("account_id", "=", link.accountId)
    .where("machine_id", "=", link.machineId)
    .executeTakeFirstOrThrow();
  const valid = verified(probe, reply, parent.pin);
  if (!(await link.current())) return false;
  const closed = await db
    .updateTable("device_restart_challenges")
    .set({
      closed_at: sql<Date>`date_trunc('milliseconds',clock_timestamp())`,
      verified_outcome: valid ? "proof" : null,
    })
    .where("org_id", "=", link.orgId)
    .where("snapshot_id", "=", snapshotId)
    .where("attempt", "=", probe.attempt)
    .where("connection_id", "=", link.connectionId)
    .where("phase", "=", probe.phase)
    .where("nonce", "=", probe.nonce)
    .where("closed_at", "is", null)
    .where("issued_at", "<=", sql<Date>`clock_timestamp()`)
    .where("deadline", ">", sql<Date>`clock_timestamp()`)
    .returning("attempt")
    .executeTakeFirst();
  if (!closed || !valid) return false;
  if (parent.phase !== "observed") {
    await db
      .updateTable("device_restart_attempts")
      .set({ phase: probe.phase === "prepare" ? "prepared" : "observed" })
      .where("org_id", "=", link.orgId)
      .where("snapshot_id", "=", snapshotId)
      .where("phase", "=", probe.phase === "prepare" ? "preparing" : "prepared")
      .returning("snapshot_id")
      .executeTakeFirstOrThrow();
  }
  if (
    !(await link.current()) ||
    !isLocalRestartChallengeCurrent(probe, await restartClock(db)) ||
    !live()
  )
    throw Error("Restart probe lost before acceptance");
  return true;
}

export const RESTART_DELIVERY_JOB = "device-restart-deliver";
export type RestartDeliveryNotice = { orgId: string; snapshotId: string; decisionId: string };
type Confirmation = Extract<LocalRestartMachineFrame, { type: "restart.proof"; phase: "confirm" }>;

async function decide(
  host: RestartProofHost,
  link: RestartLink,
  reply: Confirmation,
  live: () => boolean,
) {
  const { orgId, accountId, deviceId } = link;
  const { snapshotId } = reply.scope;
  const current = await readRestartConfirmation(host, link, snapshotId, reply.attempt);
  if (!current) return false;
  const { frame, work, until, checkedAt, sendBy } = current;
  if (
    reply.reviewId !== frame.reviewId ||
    reply.nonce !== frame.nonce ||
    reply.observedBootId !== frame.observedBootId ||
    reply.bootId !== frame.bootId
  )
    return false;
  const db = host.db.db;
  const parent = await db
    .selectFrom("device_restart_attempts")
    .select("pin")
    .where("org_id", "=", orgId)
    .where("snapshot_id", "=", snapshotId)
    .where("phase", "=", "observed")
    .where("machine_id", "=", link.machineId)
    .executeTakeFirstOrThrow();
  if (!verified(frame, reply, parent.pin)) {
    await invalidateRestartReview(host, orgId, snapshotId, frame.reviewId);
    return false;
  }
  if (!(await link.current())) return false;
  const now = await restartClock(db);
  if (now < checkedAt || now >= until || performance.now() >= sendBy) return false;
  const decisionId = randomUUID();
  // Refuse to commit work that cannot fit the negotiated transport.
  encodeLocalRestartKernelFrame(
    {
      type: "restart.challenge",
      phase: "deliver",
      scope: frame.scope,
      bootId: frame.bootId,
      observedBootId: frame.observedBootId,
      machineId: frame.machineId,
      connectionId: frame.connectionId,
      decisionId,
      work,
      attempt: randomUUID(),
      nonce: randomUUID(),
      issuedAt: now,
      deadline: now + 15000,
    },
    link.maxBytes,
  );
  const at = new Date(now);
  await db
    .updateTable("device_restart_challenges")
    .set({ closed_at: at, verified_outcome: "proof" })
    .where("org_id", "=", orgId)
    .where("snapshot_id", "=", snapshotId)
    .where("phase", "=", "confirm")
    .where("review_id", "=", frame.reviewId)
    .where("attempt", "=", frame.attempt)
    .where("closed_at", "is", null)
    .returning("attempt")
    .executeTakeFirstOrThrow();
  await db
    .updateTable("device_restart_attempts")
    .set({
      phase: "delivering",
      review_id: frame.reviewId,
      decision_id: decisionId,
      committed_at: at,
    })
    .where("org_id", "=", orgId)
    .where("snapshot_id", "=", snapshotId)
    .where("phase", "=", "observed")
    .where("decision_id", "is", null)
    .returning("decision_id")
    .executeTakeFirstOrThrow();
  await audit(db, {
    orgId,
    actorAccountId: accountId,
    action: "device.local_agent.restart_decision",
    target: deviceId,
    detail: { decisionId, service: work.service, treeCount: work.treeIds.length },
  });
  await host.outbox.add<RestartDeliveryNotice>({
    orgId,
    name: RESTART_DELIVERY_JOB,
    queue: MAINTENANCE_QUEUE_NAME,
    jobId: `device-restart-deliver-${decisionId}`,
    data: { orgId, snapshotId, decisionId },
  });
  const lease = await link.current();
  const final = await restartClock(db);
  if (!lease || !live() || final < now || final >= until || performance.now() >= sendBy)
    throw Error("Restart confirmation expired before commit");
  return true;
}

type Receipt = Extract<LocalRestartMachineFrame, { type: "restart.receipt" }>;

async function receiveDelivery(
  host: RestartProofHost,
  link: RestartLink,
  reply: Receipt,
  live: () => boolean,
) {
  const { orgId } = link;
  const { snapshotId } = reply.scope;
  const { decisionId, attempt, status } = reply;
  const start = performance.now();
  const db = host.db.db;
  const before = await restartClock(db);
  const frame = await readRestartDelivery(host, link, snapshotId, decisionId, attempt);
  if (frame?.phase !== reply.phase || before < frame.issuedAt) return false;
  const sendBy = start + (frame.deadline - before);
  const parent = await db
    .selectFrom("device_restart_attempts")
    .select("pin")
    .where("org_id", "=", orgId)
    .where("snapshot_id", "=", snapshotId)
    .where("decision_id", "=", decisionId)
    .where("phase", "=", reply.phase === "finish" ? "finishing" : "delivering")
    .executeTakeFirstOrThrow();
  if (!verified(frame, reply, parent.pin) || !(await link.current())) return false;
  const now = await restartClock(db);
  if (!live() || now < before || now >= frame.deadline || performance.now() >= sendBy) return false;
  const at = new Date(now);
  await db
    .updateTable("device_restart_challenges")
    .set({ closed_at: at, verified_outcome: status })
    .where("org_id", "=", orgId)
    .where("snapshot_id", "=", snapshotId)
    .where("decision_id", "=", decisionId)
    .where("connection_id", "=", link.connectionId)
    .where("phase", "=", reply.phase)
    .where("attempt", "=", attempt)
    .where("nonce", "=", reply.nonce)
    .where("closed_at", "is", null)
    .returning("attempt")
    .executeTakeFirstOrThrow();
  if (reply.phase === "finish") {
    await db
      .updateTable("device_restart_attempts")
      .set({ phase: "finished", finished_at: at })
      .where("org_id", "=", orgId)
      .where("snapshot_id", "=", snapshotId)
      .where("decision_id", "=", decisionId)
      .where("phase", "=", "finishing")
      .returning("decision_id")
      .executeTakeFirstOrThrow();
    // Lock the affected conversations in a stable order before settling
    // any binding. A concurrent click must see either side of this commit.
    const { rows } = await sql<{ id: string }>`
      SELECT c.id FROM capybara.conversations c
      WHERE c.org_id=${orgId} AND c.device_id=${link.deviceId}
        AND EXISTS(SELECT 1 FROM capybara.device_work_bindings b
          WHERE b.org_id=c.org_id AND b.device_id=c.device_id AND b.conversation_id=c.id
            AND b.tree_id=ANY(${reply.treeIds}::text[]))
      ORDER BY c.id FOR UPDATE OF c`.execute(db);
    await settleRestartWork(db, link, snapshotId, decisionId, reply.treeIds.length);
    for (const { id } of rows) await clearStops(host, { orgId, conversationId: id });
  } else await recordProgress(host, link, reply, at);
  const lease = await link.current();
  const final = await restartClock(db);
  if (!lease || !live() || final < now || final >= frame.deadline || performance.now() >= sendBy)
    throw Error("Restart receipt expired before commit");
  return true;
}

async function recordProgress(
  host: RestartProofHost,
  link: RestartLink,
  reply: Extract<Receipt, { phase: "deliver" }>,
  at: Date,
) {
  const { orgId, accountId, deviceId } = link;
  const {
    decisionId,
    attempt,
    status,
    scope: { snapshotId },
  } = reply;
  const db = host.db.db;
  // The SDK verifies an ordered subset for progress and the entire committed set
  // for completion. Preserve the first successful attempt for each durable row.
  await db
    .insertInto("device_restart_receipts")
    .values(
      reply.treeIds.map((tree_id) => ({
        org_id: orgId,
        account_id: accountId,
        device_id: deviceId,
        snapshot_id: snapshotId,
        decision_id: decisionId,
        attempt,
        tree_id,
        acknowledged_at: at,
      })),
    )
    .onConflict((c) => c.columns(["org_id", "decision_id", "tree_id"]).doNothing())
    .execute();
  if (status === "complete") {
    await db
      .updateTable("device_restart_attempts")
      .set({ phase: "finishing", journal_complete_at: at })
      .where("org_id", "=", orgId)
      .where("snapshot_id", "=", snapshotId)
      .where("decision_id", "=", decisionId)
      .where("phase", "=", "delivering")
      .returning("decision_id")
      .executeTakeFirstOrThrow();
    await host.outbox.add<RestartDeliveryNotice>({
      orgId,
      name: RESTART_DELIVERY_JOB,
      queue: MAINTENANCE_QUEUE_NAME,
      jobId: `device-restart-finish-${decisionId}`,
      data: { orgId, snapshotId, decisionId },
    });
  }
}
