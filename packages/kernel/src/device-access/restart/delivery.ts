import { randomUUID } from "node:crypto";
import {
  encodeLocalRestartKernelFrame,
  isLocalRestartChallengeCurrent,
} from "@capybara-hq/plugin-sdk";
import type { RestartProjectionHost } from "./locked.js";
import { lockRestartChallenge, type RestartLink, restartClock } from "./probe.js";

async function delivery(
  host: RestartProjectionHost,
  link: RestartLink,
  snapshotId: string,
  decisionId: string,
) {
  const state = await lockRestartChallenge(host, link, snapshotId);
  if (!state) return;
  const { snapshot, prior } = state;
  if (
    (snapshot.phase !== "delivering" && snapshot.phase !== "finishing") ||
    snapshot.decisionId !== decisionId ||
    snapshot.observedBootId !== link.bootId
  )
    return;
  // The notice is a wakeup only. Derive the operation from locked durable state.
  const phase = snapshot.phase === "delivering" ? ("deliver" as const) : ("finish" as const);
  if (
    prior &&
    (!prior.aligned ||
      prior.phase !== phase ||
      prior.decision_id !== decisionId ||
      prior.observed_boot_id !== link.bootId ||
      prior.account_id !== link.accountId ||
      prior.device_id !== link.deviceId ||
      prior.issued_at.getTime() > state.now)
  )
    return;
  const base = {
    type: "restart.challenge",
    phase,
    decisionId,
    observedBootId: link.bootId,
    bootId: snapshot.bootId,
    connectionId: link.connectionId,
    scope: snapshot.scope,
    machineId: link.machineId,
    work: snapshot.work,
  } as const;
  return { ...state, base };
}

// After the decision, the original review and preflight deadlines no longer
// fence delivery. Each new lease is bounded and names the original work.
export async function issueRestartDelivery(
  host: RestartProjectionHost,
  link: RestartLink,
  snapshotId: string,
  decisionId: string,
) {
  const state = await delivery(host, link, snapshotId, decisionId);
  if (!state) return;
  const { prior, db, now, base } = state;
  if (prior && prior.connection_id === link.connectionId && now < prior.deadline.getTime()) return;
  const frame = {
    ...base,
    attempt: randomUUID(),
    nonce: randomUUID(),
    issuedAt: now,
    deadline: now + 15000,
  };
  try {
    encodeLocalRestartKernelFrame(frame, link.maxBytes);
  } catch {
    return;
  }
  if (prior)
    await db
      .updateTable("device_restart_challenges")
      .set({ closed_at: new Date(now) })
      .where("org_id", "=", link.orgId)
      .where("snapshot_id", "=", snapshotId)
      .where("attempt", "=", prior.attempt)
      .where("closed_at", "is", null)
      .returning("attempt")
      .executeTakeFirstOrThrow();
  await db
    .insertInto("device_restart_challenges")
    .values({
      org_id: link.orgId,
      device_id: link.deviceId,
      account_id: link.accountId,
      snapshot_id: snapshotId,
      phase: base.phase,
      attempt: frame.attempt,
      nonce: frame.nonce,
      decision_id: decisionId,
      review_id: null,
      connection_id: link.connectionId,
      observed_boot_id: link.bootId,
      issued_at: new Date(now),
      deadline: new Date(frame.deadline),
    })
    .execute();
  if (!(await link.current()) || !isLocalRestartChallengeCurrent(frame, await restartClock(db)))
    throw Error("Restart delivery lost before issue");
  return frame.attempt;
}

export async function readRestartDelivery(
  host: RestartProjectionHost,
  link: RestartLink,
  snapshotId: string,
  decisionId: string,
  attempt: string,
) {
  const state = await delivery(host, link, snapshotId, decisionId);
  if (
    !state?.prior ||
    state.prior.attempt !== attempt ||
    state.prior.connection_id !== link.connectionId
  )
    return;
  const { base, prior, now } = state;
  const frame = {
    ...base,
    attempt,
    nonce: prior.nonce,
    issuedAt: prior.issued_at.getTime(),
    deadline: prior.deadline.getTime(),
  };
  if (!isLocalRestartChallengeCurrent(frame, now)) return;
  try {
    encodeLocalRestartKernelFrame(frame, link.maxBytes);
  } catch {
    return;
  }
  return frame;
}
