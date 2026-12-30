import { createHash, randomUUID } from "node:crypto";
import {
  encodeLocalRestartKernelFrame,
  isLocalRestartChallengeCurrent,
} from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import { z } from "zod";
import { type DeviceOwner, staleDecision } from "../../devices/owner-consent.js";
import type { DeviceTargets } from "../../dial-in/targets.js";
import type { Principal } from "../../identity/principal.js";
import { currentScope } from "../../infra/database/org-scope.js";
import { currentStore, type TransactionHost } from "../../infra/database/transaction-host.js";
import type { OutboxService } from "../../infra/outbox/outbox.service.js";
import { MAINTENANCE_QUEUE_NAME } from "../../runtime/maintenance-queue.js";
import { LOCAL_SERVICE } from "../host-decisions.js";
import type { RestartProjectionHost } from "./locked.js";
import { restartClock } from "./probe.js";
import { readRestartSnapshot } from "./snapshot.js";

type ReviewHost = RestartProjectionHost & {
  transactions: TransactionHost;
  targets: Pick<DeviceTargets, "cleanup">;
};
type Connection = NonNullable<Awaited<ReturnType<DeviceTargets["cleanup"]>>>;

export function restartActor(p: Principal, deviceId: string) {
  const scope = currentScope();
  if (
    currentStore() ||
    scope?.kind !== "org" ||
    p.kind !== "user" ||
    p.via !== "session" ||
    p.account.mustChangePassword
  )
    throw staleDecision();
  const owner = { orgId: scope.orgId, accountId: p.account.id, deviceId };
  const sessionHash = createHash("sha256")
    .update(JSON.stringify(["capybara/localRestartV1/review-session/v1", p.sessionId]))
    .digest("hex");
  return { owner, sessionId: p.sessionId, sessionHash };
}

export async function lockRestartSession(
  host: RestartProjectionHost,
  who: ReturnType<typeof restartActor>,
) {
  const session = await host.db.db
    .selectFrom("sessions")
    .select("expires_at")
    .where("account_id", "=", who.owner.accountId)
    .where("id", "=", who.sessionId)
    .where("revoked_at", "is", null)
    .forShare()
    .executeTakeFirst();
  if (!session || session.expires_at.getTime() <= (await restartClock(host.db.db)))
    throw staleDecision();
  return session.expires_at.getTime();
}

// The unlocked lookup selects a candidate only. The locked snapshot proves the
// complete projection, including original enrollment, authority and all trees.
async function observed(host: ReviewHost, owner: DeviceOwner) {
  const { orgId, accountId, deviceId } = owner;
  const db = host.db.db;
  const candidates = await db
    .selectFrom("device_restart_attempts")
    .select(["snapshot_id", "machine_id"])
    .where("org_id", "=", orgId)
    .where("account_id", "=", accountId)
    .where("device_id", "=", deviceId)
    .where("service", "=", LOCAL_SERVICE)
    .where("phase", "=", "observed")
    .limit(2)
    .execute();
  const [candidate] = candidates;
  if (candidates.length !== 1 || !candidate) return;
  const { snapshot_id: id, machine_id: machineId } = candidate;
  const link = await host.targets.cleanup(deviceId, machineId);
  if (!link) return;
  const snapshot = await readRestartSnapshot(host, owner, id, link.maxFrameBytes);
  if (
    snapshot?.phase !== "observed" ||
    snapshot.machineId !== machineId ||
    !snapshot.observedBootId
  )
    return;
  const machine = await db
    .selectFrom("device_machines")
    .select("name")
    .where("org_id", "=", orgId)
    .where("account_id", "=", accountId)
    .where("device_id", "=", deviceId)
    .where("id", "=", machineId)
    .where("program_run_id", "=", link.programRunId)
    .where("boot_id", "=", snapshot.observedBootId)
    .executeTakeFirst();
  if (!machine) return;
  return {
    link,
    snapshotId: id,
    machineId,
    bootId: snapshot.observedBootId,
    scope: snapshot.scope,
    originalBoot: snapshot.bootId,
    deviceName: machine.name,
    expiresAt: snapshot.scope.expiresAt,
    count: snapshot.work.treeIds.length,
  };
}

async function checkLease(
  host: ReviewHost,
  owner: DeviceOwner,
  machineId: string,
  link: Connection,
) {
  const current = await host.targets.cleanup(owner.deviceId, machineId);
  if (
    !current ||
    current.connectionId !== link.connectionId ||
    current.programRunId !== link.programRunId ||
    current.maxFrameBytes !== link.maxFrameBytes
  )
    throw staleDecision();
}

type Observed = NonNullable<Awaited<ReturnType<typeof observed>>>;

export async function observation(
  host: RestartProjectionHost,
  owner: DeviceOwner,
  target: Pick<Observed, "snapshotId" | "bootId"> & { link: Pick<Connection, "connectionId"> },
) {
  const db = host.db.db;
  // Equal timestamps are ambiguous. Never fall back to a prior success
  // after a failed or pending observation, or a later failed confirmation.
  const [latest, prior] = await db
    .selectFrom("device_restart_challenges")
    .selectAll()
    .where("org_id", "=", owner.orgId)
    .where("snapshot_id", "=", target.snapshotId)
    .where("phase", "in", ["observe", "confirm"])
    .orderBy("issued_at", "desc")
    .limit(2)
    .execute();
  if (
    latest?.phase !== "observe" ||
    latest.verified_outcome !== "proof" ||
    !latest.closed_at ||
    latest.observed_boot_id !== target.bootId ||
    latest.connection_id !== target.link.connectionId ||
    (prior && prior.issued_at >= latest.issued_at)
  )
    return;
  const obsolete = await db
    .selectFrom("device_restart_reviews")
    .select("review_id")
    .where("org_id", "=", owner.orgId)
    .where("snapshot_id", "=", target.snapshotId)
    .where("invalidated_at", ">=", latest.issued_at)
    .executeTakeFirst();
  if (!obsolete) return latest.closed_at.getTime();
}

async function display(host: ReviewHost, owner: DeviceOwner, target: Observed) {
  const { orgId, accountId, deviceId } = owner;
  const conversations = await host.db.db
    .selectFrom("device_restart_work as w")
    .innerJoin("conversations as c", (j) =>
      j.onRef("c.org_id", "=", "w.org_id").onRef("c.id", "=", "w.conversation_id"),
    )
    .select(["c.id", "c.title"])
    .where("w.org_id", "=", orgId)
    .where("c.org_id", "=", orgId)
    .where("c.account_id", "=", accountId)
    .where("c.device_id", "=", deviceId)
    .where("w.snapshot_id", "=", target.snapshotId)
    .orderBy("w.ordinal")
    .execute();
  if (conversations.length !== target.count) throw staleDecision();
  return { deviceId, deviceName: target.deviceName, service: LOCAL_SERVICE, conversations };
}

// Explicit owner action only. Opening another tab does not extend the
// deadline or create a second review. No scope or evidence comes from UI.
export async function openRestartReview(host: ReviewHost, p: Principal, deviceId: string) {
  const who = restartActor(p, deviceId);
  const { owner, sessionHash } = who;
  return host.transactions.run(async () => {
    const target = await observed(host, owner);
    if (!target) return;
    const proofAt = await observation(host, owner, target);

    const db = host.db.db;
    const prior = await db
      .selectFrom("device_restart_reviews")
      .selectAll()
      .where("org_id", "=", owner.orgId)
      .where("snapshot_id", "=", target.snapshotId)
      .where("invalidated_at", "is", null)
      .forUpdate()
      .executeTakeFirst();
    // A lost wakeup must not hold the owner until the longer review deadline.
    // Only an outstanding confirmation may keep a consumed review alive.
    const pending = prior?.consumed_at
      ? await db
          .selectFrom("device_restart_challenges")
          .select(["deadline", "issued_at"])
          .where("org_id", "=", owner.orgId)
          .where("snapshot_id", "=", target.snapshotId)
          .where("review_id", "=", prior.review_id)
          .where("phase", "=", "confirm")
          .where("closed_at", "is", null)
          .forUpdate()
          .executeTakeFirst()
      : undefined;
    const fields = await display(host, owner, target);
    const expires = await lockRestartSession(host, who);
    const now = await restartClock(db);
    if (now >= target.expiresAt || now >= expires) throw staleDecision();
    if (
      prior &&
      (prior.session_hash !== sessionHash ||
        prior.connection_id !== target.link.connectionId ||
        prior.observed_boot_id !== target.bootId ||
        prior.issued_at.getTime() > now ||
        prior.deadline.getTime() <= now ||
        (prior.consumed_at
          ? !pending || pending.issued_at.getTime() > now || pending.deadline.getTime() <= now
          : proofAt === undefined || prior.issued_at.getTime() < proofAt))
    ) {
      await invalidateRestartReview(host, owner.orgId, target.snapshotId, prior.review_id);
      return;
    }
    if (prior?.consumed_at || proofAt === undefined) return;
    if (proofAt > now) throw staleDecision();
    const reviewId = prior?.review_id ?? randomUUID();
    const deadline = prior?.deadline.getTime() ?? Math.min(target.expiresAt, expires, now + 300000);
    if (!prior)
      await db
        .insertInto("device_restart_reviews")
        .values({
          org_id: owner.orgId,
          account_id: owner.accountId,
          device_id: deviceId,
          snapshot_id: target.snapshotId,
          review_id: reviewId,
          connection_id: target.link.connectionId,
          observed_boot_id: target.bootId,
          session_hash: sessionHash,
          issued_at: new Date(now),
          deadline: new Date(deadline),
        })
        .execute();
    await checkLease(host, owner, target.machineId, target.link);
    const final = await restartClock(db);
    if (final < now || final >= deadline || final >= expires) throw staleDecision();
    return { ...fields, reviewId, deadline };
  });
}

// Called only with the observed parent locked. Fence every existing observation
// even if the database clock has moved backwards since the last challenge.
export async function invalidateRestartReview(
  host: RestartProjectionHost,
  orgId: string,
  snapshotId: string,
  reviewId: string,
) {
  const db = host.db.db;
  await db
    .updateTable("device_restart_challenges")
    .set({
      closed_at: sql<Date>`greatest(issued_at, date_trunc('milliseconds',clock_timestamp()))`,
    })
    .where("org_id", "=", orgId)
    .where("snapshot_id", "=", snapshotId)
    .where("review_id", "=", reviewId)
    .where("phase", "=", "confirm")
    .where("closed_at", "is", null)
    .execute();
  const latest = await db
    .selectFrom("device_restart_challenges")
    .select("issued_at")
    .where("org_id", "=", orgId)
    .where("snapshot_id", "=", snapshotId)
    .orderBy("issued_at", "desc")
    .executeTakeFirstOrThrow();
  await db
    .updateTable("device_restart_reviews")
    .set({
      invalidated_at: sql<Date>`greatest(issued_at, consumed_at, ${latest.issued_at}::timestamptz, date_trunc('milliseconds',clock_timestamp()))`,
    })
    .where("org_id", "=", orgId)
    .where("snapshot_id", "=", snapshotId)
    .where("review_id", "=", reviewId)
    .where("invalidated_at", "is", null)
    .returning("review_id")
    .executeTakeFirstOrThrow();
}

// Cancellation needs no live device. Never cancel a successor review or
// touch the attempt after the decision transaction has committed.
export async function cancelRestartReview(
  host: ReviewHost,
  p: Principal,
  deviceId: string,
  reviewId: string,
) {
  const who = restartActor(p, deviceId);
  if (!z.uuidv4().safeParse(reviewId).success || reviewId !== reviewId.toLowerCase()) return false;
  const { orgId, accountId } = who.owner;
  return host.transactions.run(async () => {
    await host.owners.lock(who.owner);
    const db = host.db.db;
    const review = db
      .selectFrom("device_restart_reviews")
      .select("snapshot_id")
      .where("org_id", "=", orgId)
      .where("account_id", "=", accountId)
      .where("device_id", "=", deviceId)
      .where("review_id", "=", reviewId)
      .where("session_hash", "=", who.sessionHash)
      .where("invalidated_at", "is", null);
    const parent = await db
      .selectFrom("device_restart_attempts")
      .select("snapshot_id")
      .where("org_id", "=", orgId)
      .where("account_id", "=", accountId)
      .where("device_id", "=", deviceId)
      .where("service", "=", LOCAL_SERVICE)
      .where("phase", "=", "observed")
      .where("snapshot_id", "in", review)
      .forUpdate()
      .executeTakeFirst();
    if (
      !parent ||
      !(await review.where("snapshot_id", "=", parent.snapshot_id).forUpdate().executeTakeFirst())
    )
      return false;
    const expires = await lockRestartSession(host, who);
    await invalidateRestartReview(host, orgId, parent.snapshot_id, reviewId);
    if ((await restartClock(db)) >= expires) throw staleDecision();
    return true;
  });
}

export const RESTART_CONFIRM_JOB = "device-restart-confirm";
export type RestartConfirmNotice = { orgId: string; snapshotId: string; attempt: string };

// The owner supplies only an opaque review ID. Commit the fresh challenge and
// its wakeup together. No caller can obtain a wire frame from this operation.
export async function confirmRestartReview(
  host: ReviewHost & { outbox: Pick<OutboxService, "add"> },
  p: Principal,
  deviceId: string,
  reviewId: string,
) {
  const who = restartActor(p, deviceId);
  if (!z.uuidv4().safeParse(reviewId).success || reviewId !== reviewId.toLowerCase()) return false;
  const { owner, sessionHash } = who;
  const { orgId, accountId } = owner;
  return host.transactions.run(async () => {
    const target = await observed(host, owner);
    if (!target) return false;
    const { snapshotId, link } = target;
    const db = host.db.db;
    const review = await db
      .selectFrom("device_restart_reviews")
      .selectAll()
      .where("org_id", "=", orgId)
      .where("account_id", "=", accountId)
      .where("device_id", "=", deviceId)
      .where("snapshot_id", "=", snapshotId)
      .where("review_id", "=", reviewId)
      .where("session_hash", "=", sessionHash)
      .where("invalidated_at", "is", null)
      .where("consumed_at", "is", null)
      .forUpdate()
      .executeTakeFirst();
    if (!review) return false;
    const proofAt = await observation(host, owner, target);
    const expires = await lockRestartSession(host, who);
    const now = await restartClock(db);
    const deadline = Math.min(now + 15000, target.expiresAt, review.deadline.getTime(), expires);
    if (
      proofAt === undefined ||
      proofAt > review.issued_at.getTime() ||
      now < review.issued_at.getTime() ||
      deadline <= now ||
      review.connection_id !== link.connectionId ||
      review.observed_boot_id !== target.bootId
    ) {
      await invalidateRestartReview(host, orgId, snapshotId, reviewId);
      return false;
    }
    const attempt = randomUUID();
    const nonce = randomUUID();
    const issued = new Date(now);
    const frame = {
      type: "restart.challenge",
      phase: "confirm",
      scope: target.scope,
      machineId: target.machineId,
      bootId: target.originalBoot,
      observedBootId: target.bootId,
      connectionId: link.connectionId,
      attempt,
      nonce,
      reviewId,
      issuedAt: now,
      deadline,
    } as const;
    encodeLocalRestartKernelFrame(frame, link.maxFrameBytes);
    await db
      .updateTable("device_restart_reviews")
      .set({ consumed_at: issued })
      .where("org_id", "=", orgId)
      .where("review_id", "=", reviewId)
      .where("snapshot_id", "=", snapshotId)
      .where("consumed_at", "is", null)
      .where("invalidated_at", "is", null)
      .returning("review_id")
      .executeTakeFirstOrThrow();
    await db
      .insertInto("device_restart_challenges")
      .values({
        org_id: orgId,
        account_id: accountId,
        device_id: deviceId,
        snapshot_id: snapshotId,
        connection_id: link.connectionId,
        attempt,
        nonce,
        phase: "confirm",
        review_id: reviewId,
        observed_boot_id: target.bootId,
        issued_at: issued,
        deadline: new Date(deadline),
        decision_id: null,
      })
      .execute();
    await host.outbox.add<RestartConfirmNotice>({
      queue: MAINTENANCE_QUEUE_NAME,
      name: RESTART_CONFIRM_JOB,
      jobId: `device-restart-confirm-${attempt}`,
      orgId,
      data: { orgId, snapshotId, attempt },
    });
    await checkLease(host, owner, target.machineId, link);
    if (!isLocalRestartChallengeCurrent(frame, await restartClock(db))) throw staleDecision();
    return true;
  });
}
