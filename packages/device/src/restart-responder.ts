import { type KeyObject, sign } from "node:crypto";
import {
  decodeLocalRestartKernelFrame,
  encodeLocalRestartMachineFrame,
  isLocalRestartChallengeCurrent,
  type LocalRestartChallenge,
  type LocalRestartEvidence,
  localRestartProofBytes,
} from "@capybara-hq/plugin-sdk";
import type { RestartOperation, RestartProbe } from "./services/supervisor/restart.js";
import type { ServiceSupervisor } from "./services/supervisor.js";
import type { Credential } from "./state.js";

export interface RestartLink {
  services: ServiceSupervisor;
  connectionId: string;
  negotiated: boolean;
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
      (c.phase === "prepare" ? c.bootId : c.observedBootId) === e.bootId.toLowerCase())
  );
}

const realClock = { now: () => Date.now(), monotonic: () => performance.now() };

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
    try {
      if (
        link.negotiated !== true ||
        platform !== "darwin" ||
        maxBytes > cred.maxFrameBytes ||
        signal.aborted
      )
        return;
      const start = sample();
      const c = decodeLocalRestartKernelFrame(wire, maxBytes);
      if (c.type === "restart.cancel") {
        const current = () => !signal.aborted && link.current() && enrollment.valid();
        if (!bound(c, enrollment, link) || !current()) return;
        // A cancellation is a one-way sequence fence, never evidence of a stop.
        await services.recordRestart(
          {
            stateDir,
            cred,
            currentBootId: bootId,
            platform,
            signal,
            revision,
            current,
            now: () => sample().wall,
          },
          c,
        );
        return;
      }
      if (!supported(c) || !bound(c, enrollment, link)) return;
      const current = () => {
        if (signal.aborted || !link.current() || !enrollment.valid()) return false;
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
      const reply = evidence(c);
      encodeLocalRestartMachineFrame({ ...reply, proof: "0".repeat(128) }, maxBytes);
      const bytes = localRestartProofBytes(c, reply, pin);
      let result: Uint8Array | undefined;
      const recorded = () => {
        if (!current()) return;
        const proof = sign(null, bytes, key).toString("hex");
        result = encodeLocalRestartMachineFrame({ ...reply, proof }, maxBytes);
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
          recorded,
          now: () => sample().wall,
        },
        c,
      );
      return ok && result && current() ? result : undefined;
    } catch {
      // No private launcher, credential or parser detail is sent in a refusal.
      return;
    }
  };
}
