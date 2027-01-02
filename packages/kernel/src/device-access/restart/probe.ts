import { randomUUID } from "node:crypto";
import type { LocalRestartHint } from "@capybara-hq/plugin-sdk";
import {
  encodeLocalRestartKernelFrame,
  isLocalRestartChallengeCurrent,
  type LocalRestartChallenge,
} from "@capybara-hq/plugin-sdk";
import { type Selectable, sql } from "kysely";
import type { KernelSchemaDb, RestartChallenge } from "../../db/kernel-schema.js";
import type { DeviceOwner } from "../../devices/owner-consent.js";
import type { RestartProjectionHost } from "./locked.js";
import { type Recheck, recheckGeneration } from "./recheck-fence.js";
import { readRestartSnapshot } from "./snapshot.js";

/** Internal gateway binding only. The caller must derive these immutable facts
 * from one authenticated socket and check its lease again immediately before send.
 * current checks ownership without acquiring a lock or changing enrollment.
 */
export type RestartLink = Readonly<
  DeviceOwner & {
    machineId: string;
    bootId: string;
    hint?: LocalRestartHint | undefined;
    connectionId: string;
    maxBytes: number;
    negotiated: boolean;
    current: () => boolean | Promise<boolean>;
  }
>;
type Snapshot = NonNullable<Awaited<ReturnType<typeof readRestartSnapshot>>>;
type Probe = Extract<LocalRestartChallenge, { phase: "prepare" | "observe" }>;
type Row = Selectable<RestartChallenge>;

export async function restartClock(db: KernelSchemaDb) {
  const { at } = await db
    .selectNoFrom(sql<Date>`date_trunc('milliseconds',clock_timestamp())`.as("at"))
    .executeTakeFirstOrThrow();
  return at.getTime();
}

export async function lockRestartChallenge(
  host: RestartProjectionHost,
  link: RestartLink,
  snapshotId: string,
) {
  if (link.negotiated !== true || !(await link.current())) return;
  const snapshot = await readRestartSnapshot(host, link, snapshotId, link.maxBytes);
  if (!snapshot || snapshot.machineId !== link.machineId || snapshot.currentBootId !== link.bootId)
    return;
  const db = host.db.db;
  const prior = await db
    .selectFrom("device_restart_challenges")
    .selectAll()
    .select(
      sql<boolean>`issued_at=date_trunc('milliseconds',issued_at) AND deadline=date_trunc('milliseconds',deadline)`.as(
        "aligned",
      ),
    )
    .where("org_id", "=", link.orgId)
    .where("snapshot_id", "=", snapshotId)
    .where("closed_at", "is", null)
    .forUpdate()
    .executeTakeFirst();
  if (!(await link.current())) return;
  return { snapshot, prior, db, now: await restartClock(db) };
}

function material(
  s: Snapshot,
  link: RestartLink,
  row: Pick<Row, "attempt" | "nonce" | "issued_at" | "deadline" | "phase">,
): Probe | undefined {
  const { scope, machineId, bootId, currentBootId } = s;
  if (
    link.hint?.bootId !== bootId ||
    link.hint.placementId !== s.work.placementId ||
    currentBootId === bootId
  )
    return;
  const issuedAt = row.issued_at.getTime();
  const base = {
    type: "restart.challenge",
    scope,
    machineId,
    bootId,
    connectionId: link.connectionId,
    attempt: row.attempt,
    nonce: row.nonce,
    issuedAt,
    deadline: row.deadline.getTime(),
  } as const;
  let probe: Probe;
  if (row.phase === "prepare" && s.phase === "preparing")
    probe = { ...base, phase: "prepare", work: s.work };
  else if (row.phase === "observe" && (s.phase === "prepared" || s.phase === "observed"))
    probe = { ...base, phase: "observe", observedBootId: currentBootId };
  else return;
  try {
    encodeLocalRestartKernelFrame(probe, link.maxBytes);
    return probe;
  } catch {
    return;
  }
}

/** Reserve in the owner transaction, never send the returned frame before commit.
 * A duplicate on the same lease waits for expiry. A new live lease fences the old one. */
export async function issueRestartProbe(
  host: RestartProjectionHost,
  link: RestartLink,
  snapshotId: string,
  phase: Probe["phase"],
  retry?: Recheck,
) {
  const state = await lockRestartChallenge(host, link, snapshotId);
  if (!state) return;
  const { snapshot, db, prior, now } = state;
  if (
    retry &&
    (retry.phase !== phase ||
      retry.connectionId !== link.connectionId ||
      now < retry.issuedAt ||
      now >= retry.issuedAt + 15000 ||
      (await recheckGeneration(db, link.orgId, snapshotId, now)) !== retry.generation)
  )
    return;
  if (
    prior &&
    (prior.phase !== phase ||
      !prior.aligned ||
      now < prior.issued_at.getTime() ||
      (prior.connection_id === link.connectionId && now < prior.deadline.getTime()))
  )
    return;
  // The review picks the newest observation by issue time. Under the
  // parent lock, refuse ties and clock rollback even after a lease closed.
  if (phase === "observe") {
    const at = new Date(now);
    const newer = await db
      .selectFrom("device_restart_challenges")
      .select("attempt")
      .where("org_id", "=", link.orgId)
      .where("snapshot_id", "=", snapshotId)
      .where("phase", "in", ["observe", "confirm"])
      .where((eb) => eb.or([eb("issued_at", ">=", at), eb("closed_at", ">", at)]))
      .executeTakeFirst();
    if (newer) return;
    const invalidation = await db
      .selectFrom("device_restart_reviews")
      .select("review_id")
      .where("org_id", "=", link.orgId)
      .where("snapshot_id", "=", snapshotId)
      .where("invalidated_at", ">=", at)
      .executeTakeFirst();
    if (invalidation) return;
  }
  const row = {
    org_id: link.orgId,
    device_id: link.deviceId,
    account_id: link.accountId,
    snapshot_id: snapshotId,
    connection_id: link.connectionId,
    phase,
    attempt: randomUUID(),
    nonce: randomUUID(),
    issued_at: new Date(now),
    deadline: new Date(Math.min(now + 15000, snapshot.scope.expiresAt)),
    observed_boot_id: phase === "observe" ? snapshot.currentBootId : null,
    review_id: null,
    decision_id: null,
  };
  const probe = material(snapshot, link, row);
  if (!probe) return;
  if (prior)
    await db
      .updateTable("device_restart_challenges")
      .set({ closed_at: new Date(now) })
      .where("org_id", "=", link.orgId)
      .where("attempt", "=", prior.attempt)
      .where("closed_at", "is", null)
      .returning("attempt")
      .executeTakeFirstOrThrow();
  if (phase === "observe" && snapshot.observedBootId === null)
    await db
      .updateTable("device_restart_attempts")
      .set({ observed_boot_id: snapshot.currentBootId })
      .where("org_id", "=", link.orgId)
      .where("snapshot_id", "=", snapshotId)
      .where("phase", "=", "prepared")
      .where("observed_boot_id", "is", null)
      .returning("snapshot_id")
      .executeTakeFirstOrThrow();
  await db.insertInto("device_restart_challenges").values(row).execute();
  if (!(await link.current()) || !isLocalRestartChallengeCurrent(probe, await restartClock(db)))
    throw Error("Restart probe lost before issue");
  return probe;
}

/** Reconstruct solely from the locked authoritative attempt and challenge. */
export async function readRestartProbe(
  host: RestartProjectionHost,
  link: RestartLink,
  snapshotId: string,
  attempt: string,
) {
  const state = await lockRestartChallenge(host, link, snapshotId);
  if (!state?.prior) return;
  const { snapshot, prior, now } = state;
  if (
    !prior.aligned ||
    prior.attempt !== attempt ||
    prior.connection_id !== link.connectionId ||
    prior.observed_boot_id !== snapshot.observedBootId ||
    prior.account_id !== link.accountId ||
    prior.device_id !== link.deviceId
  )
    return;
  const probe = material(snapshot, link, prior);
  if (probe && isLocalRestartChallengeCurrent(probe, now)) return probe;
}

// A committed wakeup carries no review, session or wire evidence. Resolve the
// original interactive session under a share lock using the stored binding.
export async function readRestartConfirmation(
  host: RestartProjectionHost,
  link: RestartLink,
  snapshotId: string,
  attempt: string,
) {
  const state = await lockRestartChallenge(host, link, snapshotId);
  if (!state?.prior) return;
  const { snapshot, db, prior } = state;
  if (
    snapshot.phase !== "observed" ||
    !snapshot.observedBootId ||
    prior.phase !== "confirm" ||
    !prior.review_id ||
    !prior.aligned ||
    prior.attempt !== attempt ||
    prior.connection_id !== link.connectionId ||
    prior.observed_boot_id !== snapshot.observedBootId ||
    prior.account_id !== link.accountId ||
    prior.device_id !== link.deviceId
  )
    return;
  const review = await db
    .selectFrom("device_restart_reviews")
    .select(["session_hash", "deadline", "consumed_at"])
    .where("org_id", "=", link.orgId)
    .where("snapshot_id", "=", snapshotId)
    .where("review_id", "=", prior.review_id)
    .where("account_id", "=", link.accountId)
    .where("device_id", "=", link.deviceId)
    .where("connection_id", "=", link.connectionId)
    .where("observed_boot_id", "=", snapshot.observedBootId)
    .where("invalidated_at", "is", null)
    .forUpdate()
    .executeTakeFirst();
  if (
    !review ||
    review.consumed_at?.getTime() !== prior.issued_at.getTime() ||
    review.deadline < prior.deadline
  )
    return;
  const session = await db
    .selectFrom("sessions")
    .select("expires_at")
    .where("account_id", "=", link.accountId)
    .where("revoked_at", "is", null)
    .where(
      sql<boolean>`encode(sha256(convert_to('["capybara/localRestartV1/review-session/v1",' || to_json(id)::text || ']', 'UTF8')), 'hex')=${review.session_hash}`,
    )
    .forShare()
    .executeTakeFirst();
  if (!session || !(await link.current())) return;
  // Charge database round-trip and commit time against the remaining budget.
  const sampleStart = performance.now();
  const now = await restartClock(db);
  if (now < state.now || session.expires_at.getTime() <= now) return;
  const frame = {
    type: "restart.challenge",
    phase: "confirm",
    scope: snapshot.scope,
    machineId: snapshot.machineId,
    bootId: snapshot.bootId,
    observedBootId: snapshot.observedBootId,
    connectionId: link.connectionId,
    reviewId: prior.review_id,
    attempt,
    nonce: prior.nonce,
    issuedAt: prior.issued_at.getTime(),
    deadline: prior.deadline.getTime(),
  } as const;
  if (!isLocalRestartChallengeCurrent(frame, now)) return;
  encodeLocalRestartKernelFrame(frame, link.maxBytes);
  const until = Math.min(frame.deadline, session.expires_at.getTime());
  return { frame, sendBy: sampleStart + (until - now), until, checkedAt: now, work: snapshot.work };
}
