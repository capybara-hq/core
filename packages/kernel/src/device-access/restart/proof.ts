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
import { audit } from "../../identity/audit.js";
import type { OutboxService } from "../../infra/outbox/outbox.service.js";
import { MAINTENANCE_QUEUE_NAME } from "../../runtime/maintenance-queue.js";
import type { RestartProjectionHost } from "./locked.js";
import {
  type RestartLink,
  readRestartConfirmation,
  readRestartProbe,
  restartClock,
} from "./probe.js";
import { invalidateRestartReview } from "./review.js";
export type RestartProofHost = RestartProjectionHost & { outbox: Pick<OutboxService, "add"> };

function verified(
  probe: LocalRestartChallenge,
  reply: Extract<LocalRestartMachineFrame, { type: "restart.proof" }>,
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

/** Consume in the authenticated owner's transaction. A matching but invalid
 * reply closes the challenge without advancing. Act only after commit. */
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
    reply.type !== "restart.proof" ||
    reply.scope.orgId !== link.orgId ||
    reply.scope.ownerId !== link.accountId ||
    reply.scope.deviceId !== link.deviceId ||
    reply.machineId !== link.machineId ||
    reply.connectionId !== link.connectionId
  )
    return false;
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
