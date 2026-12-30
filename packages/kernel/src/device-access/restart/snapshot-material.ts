import { createHash, randomUUID } from "node:crypto";
import {
  encodeLocalRestartKernelFrame,
  type LocalRestartScope,
  type LocalRestartWork,
} from "@capybara-hq/plugin-sdk";
import type { Selectable } from "kysely";
import type { RestartAttempt } from "../../db/kernel-schema.js";
import { LOCAL_SERVICE } from "../host-decisions.js";
import type { readLockedRestartProjection } from "./locked.js";
import type { RestartWorkEvidence } from "./work.js";

export type Projection = NonNullable<Awaited<ReturnType<typeof readLockedRestartProjection>>>;
interface Original {
  snapshotId: string;
  sequence: string;
  bootId: string;
  createdAt: number;
}

const lifetime = 86400000;

export function preparationTimeValid(now: number, expiresAt: number) {
  return now >= expiresAt - lifetime && now < expiresAt;
}

function tuple(w: RestartWorkEvidence) {
  return [
    w.ordinal,
    w.treeId,
    w.instanceId,
    w.bindingId,
    w.bindingRevision,
    w.conversationId,
    w.startId,
    w.dispatchedAt,
    w.decisionDigest,
    w.launchDigest,
    w.modeId,
    w.modeRevision,
    w.hostConsentId,
    w.hostConsentRevision,
    w.serviceConsentId,
    w.serviceConsentRevision,
  ];
}

// Use the allocated sequence (the post-insert high-water mark) and the
// immutable preparation boot, never a later hello. Keep int8s as decimal strings.
function digest(p: Projection, original: Original) {
  const { owner: o, enrollment: e } = p;
  const { snapshotId, sequence, bootId, createdAt } = original;
  return createHash("sha256")
    .update(
      JSON.stringify([
        "capybara/localRestartV1/kernel-snapshot/v1",
        snapshotId,
        sequence,
        createdAt,
        createdAt + lifetime,
        o.orgId,
        o.deviceId,
        o.accountId,
        e.machineId,
        LOCAL_SERVICE,
        e.pin,
        e.epoch,
        p.authorityGeneration,
        p.deviceEpoch,
        e.ceilingRevision,
        bootId,
        e.placementId,
        e.generation,
        e.digest,
        e.entry,
        e.sealDigest,
        e.nextDigest,
        p.work.map(tuple),
      ]),
    )
    .digest("hex");
}

export function snapshotMaterial(p: Projection, original: Original, maxBytes: number) {
  const { owner: o, enrollment: e } = p;
  const { snapshotId, sequence, bootId, createdAt } = original;
  const scope: LocalRestartScope = {
    snapshotId,
    sequence: Number(sequence),
    orgId: o.orgId,
    deviceId: o.deviceId,
    ownerId: o.accountId,
    epoch: e.epoch,
    expiresAt: createdAt + lifetime,
    scopeDigest: digest(p, original),
  };
  const work: LocalRestartWork = {
    service: LOCAL_SERVICE,
    placementId: e.placementId,
    generation: e.generation,
    digest: e.digest,
    entry: e.entry,
    treeIds: p.work.map((w) => w.treeId),
  };
  const result = { scope, work, machineId: e.machineId, bootId };
  // Capacity only. No live lease, proof or wire bytes escape this check.
  const sizing = {
    ...result,
    type: "restart.challenge",
    phase: "prepare",
    nonce: randomUUID(),
    attempt: randomUUID(),
    connectionId: randomUUID(),
    issuedAt: createdAt,
    deadline: createdAt + 15000,
  };
  try {
    encodeLocalRestartKernelFrame(sizing, maxBytes);
  } catch {
    return;
  }
  return result;
}

export function snapshotRows(p: Projection, snapshotId: string) {
  return p.work.map((w) => ({
    org_id: p.owner.orgId,
    device_id: p.owner.deviceId,
    account_id: p.owner.accountId,
    snapshot_id: snapshotId,
    ordinal: w.ordinal,
    tree_id: w.treeId,
    instance_id: w.instanceId,
    binding_id: w.bindingId,
    binding_revision: w.bindingRevision,
    conversation_id: w.conversationId,
    start_id: w.startId,
    dispatched_at: w.dispatchedAt,
    decision_digest: w.decisionDigest,
    launch_digest: w.launchDigest,
    mode_id: w.modeId,
    mode_revision: w.modeRevision,
    host_consent_id: w.hostConsentId,
    host_consent_revision: w.hostConsentRevision,
    service_consent_id: w.serviceConsentId,
    service_consent_revision: w.serviceConsentRevision,
  }));
}

type Attempt = Pick<
  Selectable<RestartAttempt>,
  | "phase"
  | "boot_id"
  | "observed_boot_id"
  | "created_at"
  | "expires_at"
  | "committed_at"
  | "decision_id"
  | "review_id"
  | "journal_complete_at"
>;
function phaseForBoot(a: Attempt, current: string) {
  if (a.phase === "preparing") return current === a.boot_id ? a.phase : undefined;
  if (a.phase === "prepared" && a.observed_boot_id === null) return a.phase;
  if (a.observed_boot_id !== current || current === a.boot_id) return;
  if (
    a.phase === "prepared" ||
    a.phase === "observed" ||
    a.phase === "delivering" ||
    a.phase === "finishing"
  )
    return a.phase;
}

/** A prepared snapshot without an observation can be viewed on either boot.
 * A later observe challenge still needs an actual change from the old boot. */
export function restartSnapshotPhase(a: Attempt, current: string, now: number) {
  const phase = phaseForBoot(a, current);
  if (!Number.isSafeInteger(now) || now < a.created_at.getTime()) return;
  if (phase === "delivering" || phase === "finishing") {
    if (!a.committed_at || !a.decision_id || !a.review_id || now < a.committed_at.getTime()) return;
    if (a.journal_complete_at && now < a.journal_complete_at.getTime()) return;
  } else if (now >= a.expires_at.getTime()) return;
  return phase;
}
