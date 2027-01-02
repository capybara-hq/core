import { type KeyObject, sign } from "node:crypto";
import {
  decodeLocalRestartKernelFrame,
  encodeLocalRestartMachineFrame,
  isLocalRestartChallengeCurrent,
  type LocalRestartChallenge,
  type LocalRestartEvidence,
  type LocalRestartHint,
  localRestartProofBytes,
} from "@capybara-hq/plugin-sdk";
import type { RestartOperation, RestartProbe } from "./services/supervisor/restart.js";
import type { ServiceSupervisor } from "./services/supervisor.js";
import type { Credential } from "./state.js";

export interface RestartLink {
  services: ServiceSupervisor;
  connectionId: string;
  negotiated: boolean;
  sendHint: (hint: LocalRestartHint) => void;
  platform: NodeJS.Platform;
  epoch: string;
  revision: number;
  signal: AbortSignal;
  maxBytes: number;
  current: () => boolean;
}

interface Enrollment {
  stateDir: string;
  cred: Credential;
  bootId: string;
  machineId: string;
  pin: string;
  key: KeyObject;
  valid: () => boolean;
}

function evidence(c: RestartProbe): LocalRestartEvidence {
  const { scope, machineId, bootId, connectionId, nonce, attempt } = c;
  const base = {
    type: "restart.proof",
    scope,
    machineId,
    bootId,
    connectionId,
    nonce,
    attempt,
  } as const;
  if (c.phase === "finish") {
    return {
      ...base,
      type: "restart.receipt",
      phase: c.phase,
      decisionId: c.decisionId,
      observedBootId: c.observedBootId,
      status: "finished",
      treeIds: c.work.treeIds,
    };
  }
  if (c.phase === "deliver") {
    return {
      ...base,
      type: "restart.receipt",
      phase: c.phase,
      decisionId: c.decisionId,
      observedBootId: c.observedBootId,
      status: "complete",
      treeIds: c.work.treeIds,
    };
  }
  if (c.phase === "confirm")
    return { ...base, phase: c.phase, observedBootId: c.observedBootId, reviewId: c.reviewId };
  return c.phase === "prepare"
    ? { ...base, phase: c.phase }
    : { ...base, phase: c.phase, observedBootId: c.observedBootId };
}

function supported(c: LocalRestartChallenge): c is RestartProbe {
  return (
    c.phase === "prepare" ||
    c.phase === "observe" ||
    c.phase === "confirm" ||
    c.phase === "deliver" ||
    c.phase === "finish"
  );
}

function bound(c: RestartOperation, e: Enrollment, l: RestartLink) {
  return (
    c.machineId === e.machineId &&
    c.connectionId === l.connectionId &&
    c.scope.epoch === l.epoch &&
    c.scope.orgId === e.cred.orgId &&
    c.scope.deviceId === e.cred.deviceId &&
    (c.type === "restart.cancel" ||
      (c.bootId !== e.bootId.toLowerCase() &&
        (c.phase === "prepare" || c.observedBootId === e.bootId.toLowerCase())))
  );
}

const realClock = { now: () => Date.now(), monotonic: () => performance.now() };

// A gateway can replay 16 predecessor cancellations before the current
// snapshot. Bound the backlog per connection. An exact cancellation during
// an active scan must still reach the supervisor to suppress stale proof.
class CancellationQueue {
  private depth = 0;
  pending?: Promise<void>;

  async enqueue(record: () => Promise<boolean>) {
    if (this.depth >= 17) return;
    ++this.depth;
    const prior = this.pending;
    let release!: () => void;
    const done = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.pending = done;
    try {
      if (prior) await prior;
      await record();
    } finally {
      --this.depth;
      if (this.pending === done) delete this.pending;
      release();
    }
  }
}

/** Private to a single negotiated ready. No handler or feature is advertised here.
 * The gateway checks the owner against its authenticated identity. The device binds
 * that owner in the journal and signs the complete original scope. */
export function createRestartResponder(
  enrollment: Enrollment,
  connection: RestartLink,
  clock = realClock,
) {
  const link = { ...connection };
  const { maxBytes, services, signal, revision, platform } = link;
  const { cred, stateDir, bootId, pin, key } = enrollment;
  const negotiated =
    link.negotiated === true && platform === "darwin" && maxBytes <= cred.maxFrameBytes;
  const live = () => !signal.aborted && link.current() && enrollment.valid();
  const hint = async () => {
    if (!negotiated) return;

    const candidate = await services.restartHint(
      { stateDir, cred, platform, currentBootId: bootId, signal, revision, current: live },
      {
        machineId: enrollment.machineId,
        scope: { orgId: cred.orgId, deviceId: cred.deviceId, epoch: link.epoch },
      },
    );
    if (!candidate || !live()) return;
    link.sendHint({ placementId: candidate.placementId, bootId: candidate.bootId });
    return candidate.exitIdentity;
  };
  const placement = hint().catch(() => undefined);
  const cancellations = new CancellationQueue();
  type Proof = { scope: string; cancelled: boolean };
  const pendingProofs = new Set<Proof>();
  // Never evict a used identity while its socket can still receive challenges.
  const attempts = new Set<string>();
  const nonces = new Set<string>();
  let lastWall = 0;
  let lastTick = 0;
  function sample() {
    const wall = clock.now();
    const tick = clock.monotonic();
    if (!Number.isSafeInteger(wall) || !Number.isFinite(tick) || wall < lastWall || tick < lastTick)
      throw Error("Invalid probe time");
    lastWall = wall;
    lastTick = tick;
    return { wall, tick };
  }
  return async (wire: Uint8Array): Promise<Uint8Array | undefined> => {
    let proof: Proof | undefined;
    try {
      if (!negotiated || signal.aborted) return;
      const start = sample();
      const c = decodeLocalRestartKernelFrame(wire, maxBytes);
      if (!bound(c, enrollment, link)) return;
      if (c.type === "restart.cancel") {
        if (!live()) return;
        // Suppress the exact in-flight proof immediately, even if earlier
        // cancellations are still draining. Committed receipts are separate.
        const scope = JSON.stringify(c.scope);
        for (const pending of pendingProofs) {
          if (pending.scope === scope) pending.cancelled = true;
        }
        // A cancellation is a one-way sequence fence, never evidence of a stop.
        await cancellations.enqueue(async () => {
          if (!live()) return false;
          return services.recordRestart(
            {
              stateDir,
              cred,
              currentBootId: bootId,
              platform,
              signal,
              revision,
              current: live,
              now: () => sample().wall,
            },
            c,
          );
        });
        return;
      }
      if (!supported(c)) return;

      const current = () => {
        if (!live()) return false;
        const { wall, tick } = sample();
        return (
          tick - start.tick < c.deadline - start.wall && isLocalRestartChallengeCurrent(c, wall)
        );
      };
      if (
        !isLocalRestartChallengeCurrent(c, start.wall) ||
        attempts.size >= 256 ||
        attempts.has(c.attempt) ||
        nonces.has(c.nonce) ||
        !current()
      )
        return;
      attempts.add(c.attempt);
      nonces.add(c.nonce);
      if (c.phase !== "deliver" && c.phase !== "finish") {
        proof = { scope: JSON.stringify(c.scope), cancelled: false };
        pendingProofs.add(proof);
      }
      // Consume the identities and sample both clocks before waiting.
      // Queueing cannot extend the lease or preserve a lost enrollment.
      const hintedIdentity = await placement;
      if (cancellations.pending) await cancellations.pending;
      if (!current()) return;
      if (c.phase === "prepare" && !hintedIdentity) return;
      const reply = evidence(c);
      encodeLocalRestartMachineFrame({ ...reply, proof: "0".repeat(128) }, maxBytes);
      const bytes = localRestartProofBytes(c, reply, pin);
      let result: Uint8Array | undefined;
      const recorded = () => {
        if (!current()) return;
        const signature = sign(null, bytes, key).toString("hex");
        result = encodeLocalRestartMachineFrame({ ...reply, proof: signature }, maxBytes);
      };
      const ok = await services.recordRestart(
        {
          stateDir,
          cred,
          currentBootId: bootId,
          platform,
          signal,
          revision,
          current,
          ...(hintedIdentity && { hintedIdentity }),
          recorded,
          now: () => sample().wall,
        },
        c,
      );
      return ok && result && current() && !proof?.cancelled ? result : undefined;
    } catch {
      // No private launcher, credential or parser detail is sent in a refusal.
      return;
    } finally {
      if (proof) pendingProofs.delete(proof);
    }
  };
}
