import { randomUUID } from "node:crypto";
import {
  type DebtChallenge,
  type DebtReceipt,
  type DialInKernelFrame,
  type DialInMachineFrame,
  parseDialInKernelFrame,
} from "@capybara-hq/plugin-sdk";
import { DEVICE_DIAL_IN_PROTOCOL } from "@capybara-hq/plugin-sdk/device-protocol";
import { isUuidV4 } from "./protocol.js";
import type { ConnectionContext, HelloFrame } from "./types.js";

/** One waiter per socket. A stale response cannot consume the next origin's attempt. */
function waitForDebt(
  conn: ConnectionContext,
  challenge: DebtChallenge,
  text: string,
  ms: number,
): Promise<DebtReceipt | undefined> {
  return new Promise<DebtReceipt | undefined>((resolve, reject) => {
    const finish = (receipt?: DebtReceipt) => {
      clearTimeout(timer);
      conn.ended.signal.removeEventListener("abort", abort);
      conn.debtReceipt = undefined;
      resolve(receipt);
    };
    const abort = () => finish();
    const timer = setTimeout(abort, ms);
    conn.ended.signal.addEventListener("abort", abort, { once: true });
    conn.debtReceipt = (receipt) => {
      if (receipt.machineId === challenge.machineId && receipt.attempt === challenge.attempt)
        finish(receipt);
    };
    try {
      conn.socket.send(text);
    } catch (error) {
      reject(error);
      abort();
    }
  });
}

/** Fresh and replayed completion both require the same live replacement. */
async function sendDebtCompletion(
  conn: ConnectionContext,
  frame: Extract<DialInKernelFrame, { type: "debt.complete" }>,
  cap: number,
  remaining: () => number,
): Promise<void> {
  if (frame.newMachineId !== conn.identity.machineId || !(await conn.current(true))) return;
  const raw = JSON.stringify(frame);
  if (remaining() > 0 && Buffer.byteLength(raw) <= Math.min(cap, conn.gw.maxFrameBytes()))
    conn.socket.send(raw);
}

async function reconcileSingleDebtOrigin(
  conn: ConnectionContext,
  original: string,
  bootId: string,
  cap: number,
  remaining: () => number,
  live: () => Promise<boolean>,
): Promise<boolean> {
  const snapshot = await conn.gw.machines.challengeDebt(
    conn.identity,
    conn.credential,
    original,
    bootId,
    cap,
    live,
  );
  if (!snapshot) return true;
  if ("type" in snapshot) {
    await sendDebtCompletion(conn, snapshot, cap, remaining);
    return true;
  }
  const { challenge } = snapshot;
  const text = JSON.stringify(challenge);
  parseDialInKernelFrame(text, Math.min(cap, conn.gw.maxFrameBytes()));
  if (!(await live())) return false;
  const receipt = await waitForDebt(conn, challenge, text, remaining());
  if (!receipt || !(await live())) return false;
  const final = await conn.gw.machines.acceptDebt(
    conn.identity,
    conn.credential,
    snapshot,
    receipt,
    live,
  );
  if (final && receipt.ok) {
    const complete: DialInKernelFrame = {
      type: "debt.complete",
      attempt: challenge.attempt,
      machineId: original,
      newMachineId: conn.identity.machineId,
    };
    await sendDebtCompletion(conn, complete, cap, remaining);
  }
  return true;
}

/** Detached enrollment work is not a legacy admission gate. An unproven exit remains owed. */
export async function reconcileEnrollmentDebt(
  conn: ConnectionContext,
  program: HelloFrame["program"],
): Promise<void> {
  const { debtOrigins, bootId, debtCommitment } = program;
  const cap = conn.effectiveCap;
  if (
    conn.protocol !== DEVICE_DIAL_IN_PROTOCOL ||
    !cap ||
    !debtCommitment ||
    !debtOrigins?.length ||
    !bootId ||
    !isUuidV4(bootId)
  )
    return;
  const start = performance.now();
  const wall = Date.now();
  const remaining = () => {
    const elapsed = performance.now() - start;
    const delta = Date.now() - wall;
    if (delta < 0 || elapsed < 0 || Math.abs(delta - elapsed) > 1000) return 0;
    return Math.min(15000, conn.gw.settlementTimeoutMs) - Math.max(delta, elapsed);
  };
  const live = async () =>
    (await conn.ownsLease()) && remaining() > 0 && !conn.ended.signal.aborted;
  for (const original of debtOrigins) {
    if (original === conn.identity.machineId) continue;
    if (!(await live())) return;
    try {
      const keepGoing = await reconcileSingleDebtOrigin(
        conn,
        original,
        bootId,
        cap,
        remaining,
        live,
      );
      if (!keepGoing) return;
    } catch {
      // The worker and owner can still settle an outstanding debt. Do not log proof material.
      conn.gw.log.warn("Enrollment settlement unavailable", { deviceId: conn.deviceId });
      return;
    }
  }
}

type SettlementProof = Extract<DialInMachineFrame, { type: "settled"; ok: true }>;

function waitForSettlementProof(
  conn: ConnectionContext,
  text: string,
  fence: string,
  challenge: string,
  timeout: number,
  active: () => boolean,
): Promise<SettlementProof | undefined> {
  return new Promise<SettlementProof | undefined>((resolve, reject) => {
    const finish = (result?: SettlementProof) => {
      clearTimeout(timer);
      conn.ended.signal.removeEventListener("abort", abort);
      conn.receipt = undefined;
      resolve(result);
    };
    const abort = () => finish();
    const timer = setTimeout(abort, timeout);
    conn.ended.signal.addEventListener("abort", abort, { once: true });
    conn.receipt = (frame) =>
      finish(
        frame.ok && frame.fence === fence && frame.challenge === challenge && active()
          ? frame
          : undefined,
      );
    try {
      conn.socket.send(text);
    } catch (error) {
      reject(error);
      abort();
    }
  });
}

export async function runLegacySettlement(
  conn: ConnectionContext,
  bootId: string | undefined,
): Promise<boolean> {
  const challenge = randomUUID();
  const snapshot = await conn.gw.machines.settlement(
    conn.identity,
    conn.credential,
    challenge,
    () => conn.ownsLease(),
  );
  if (!(await conn.ownsLease())) return false;
  if (!snapshot) return true;
  if (conn.protocol !== DEVICE_DIAL_IN_PROTOCOL) return false;
  const { fence } = snapshot;
  if (!bootId || !isUuidV4(bootId)) return false;
  // On the original boot nothing settles, but the challenge still asks the machine to stop
  // what it can and to tell its user to restart (host debt alone included).
  const reboot = bootId.toLowerCase() !== snapshot.bootId.toLowerCase();
  const text = JSON.stringify({
    type: "settle",
    fence,
    challenge,
    // A reboot covers the whole locked snapshot, even when the old work
    // cannot fit one frame. Never send a truncated operation challenge.
    evidence: { bootId: snapshot.bootId, operationIds: reboot ? [] : snapshot.operations },
  });
  parseDialInKernelFrame(text, conn.effectiveCap ?? 0);
  const timeout = conn.gw.settlementTimeoutMs;
  const start = performance.now();
  const wall = Date.now();
  const active = () =>
    performance.now() - start <= timeout && Date.now() >= wall && Date.now() - wall <= timeout;
  const proof = await waitForSettlementProof(conn, text, fence, challenge, timeout, active);
  if (!proof || !(await conn.ownsLease()) || !active()) return false;
  let complete = false;
  await conn.whileHolding(async () => {
    complete = await conn.gw.machines.confirmSettlement(
      conn.identity,
      conn.credential,
      snapshot,
      async () => (await conn.ownsLease()) && active() && !conn.ended.signal.aborted,
      bootId,
      proof,
    );
  });
  return complete && conn.ownsLease();
}
