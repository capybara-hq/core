import { createHash, randomUUID } from "node:crypto";
import { type DeviceOwner, staleDecision } from "../../devices/owner-consent.js";
import type { DeviceTargets } from "../../dial-in/targets.js";
import type { Principal } from "../../identity/principal.js";
import { currentScope } from "../../infra/database/org-scope.js";
import { currentStore, type TransactionHost } from "../../infra/database/transaction-host.js";
import { LOCAL_SERVICE } from "../host-decisions.js";
import type { RestartProjectionHost } from "./locked.js";
import { restartClock } from "./probe.js";
import { readRestartSnapshot } from "./snapshot.js";

type ReviewHost = RestartProjectionHost & {
  transactions: TransactionHost;
  targets: Pick<DeviceTargets, "cleanup">;
};
type Connection = NonNullable<Awaited<ReturnType<DeviceTargets["cleanup"]>>>;

function actor(p: Principal, deviceId: string) {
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

async function lockSession(host: ReviewHost, who: ReturnType<typeof actor>) {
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

async function observation(host: ReviewHost, owner: DeviceOwner, target: Observed) {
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
  const who = actor(p, deviceId);
  const { owner, sessionHash } = who;
  return host.transactions.run(async () => {
    const target = await observed(host, owner);
    if (!target) return;
    const proofAt = await observation(host, owner, target);
    if (proofAt === undefined) return;
    const db = host.db.db;
    const prior = await db
      .selectFrom("device_restart_reviews")
      .selectAll()
      .where("org_id", "=", owner.orgId)
      .where("snapshot_id", "=", target.snapshotId)
      .where("invalidated_at", "is", null)
      .forUpdate()
      .executeTakeFirst();
    const fields = await display(host, owner, target);
    const expires = await lockSession(host, who);
    const now = await restartClock(db);
    if (proofAt > now || now >= target.expiresAt || now >= expires) throw staleDecision();
    if (
      prior &&
      (prior.session_hash !== sessionHash ||
        prior.connection_id !== target.link.connectionId ||
        prior.observed_boot_id !== target.bootId ||
        prior.consumed_at ||
        prior.issued_at.getTime() < proofAt ||
        prior.issued_at.getTime() > now ||
        prior.deadline.getTime() <= now)
    )
      return;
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
