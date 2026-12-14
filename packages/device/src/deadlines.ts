import { createHash } from "node:crypto";
import { type Deadline, deadlineBudgetMs } from "@capybara-hq/plugin-sdk";

export interface ReceiptTiming {
  receivedAt: number;
  wallAt: number;
  transportBoundMs: number;
}
const BOUND = 5000;
const stamp = () => ({
  receivedAt: performance.now(),
  wallAt: Date.now(),
  transportBoundMs: BOUND,
});
function elapsed(start: ReceiptTiming, end = stamp()) {
  const wall = end.wallAt - start.wallAt;
  const mono = end.receivedAt - start.receivedAt;
  // Wall clock jumps, sleep and monotonic discontinuities cannot establish a transit bound.
  if (wall < 0 || mono < 0 || !Number.isFinite(mono) || Math.abs(wall - mono) > 50)
    throw Error("Uncertain device clock");
  return Math.ceil(Math.max(wall, mono));
}

/** One per socket. Only the ping immediately preceding this request can prove delivery. */
export class DeliveryProofs {
  private samples = new Map<string, ReceiptTiming>();
  ping(data: Buffer) {
    const key = data.toString("latin1");
    if (!/^cp9:[0-9a-f]{64}$/.test(key)) return;
    const now = stamp();
    for (const [id, sample] of this.samples)
      if (now.receivedAt - sample.receivedAt > BOUND) this.samples.delete(id);
    if (this.samples.size >= 1024) this.samples.clear();
    this.samples.set(key, now);
  }
  consume(id: string, bound: number | undefined) {
    const key = `cp9:${createHash("sha256").update(id).digest("hex")}`;
    const sample = this.samples.get(key);
    this.samples.delete(key);
    if (!sample || bound !== BOUND) throw Error("Missing delivery proof");
    const now = stamp();
    if (elapsed(sample, now) > BOUND) throw Error("Expired delivery proof");
    return now;
  }
}
export interface InstalledDeadline extends ReceiptTiming {
  deadline: Deadline;
  budget: number;
}
export function installDeadline(deadline: Deadline, timing?: ReceiptTiming): InstalledDeadline {
  if (!timing || timing.transportBoundMs !== BOUND) throw Error("Missing delivery proof");
  const installed = {
    ...timing,
    deadline,
    budget: deadlineBudgetMs(deadline, BOUND, timing.wallAt),
  };
  remaining(installed);
  return installed;
}
export function remaining(installed: InstalledDeadline) {
  const now = stamp();
  const ms = Math.min(
    installed.deadline.expiresAt - now.wallAt,
    installed.budget - elapsed(installed, now),
  );
  if (!(ms > 0)) throw Error("Execution deadline expired");
  return ms;
}
export function forwarded(installed: InstalledDeadline) {
  return { ...installed.deadline, remainingMs: remaining(installed) };
}
