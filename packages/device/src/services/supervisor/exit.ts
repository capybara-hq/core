import { join } from "node:path";
import { writePrivate } from "../../state.js";
import { exchangeTreeStop } from "./transport.js";
import type { Running, SupervisorContext } from "./types.js";

type Exit = NonNullable<SupervisorContext["exit"]>;
const BATCH = 128;

function pause(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    const finish = () => {
      signal.removeEventListener("abort", finish);
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener("abort", finish, { once: true });
  });
}

const WAITERS = 4;
const LIMIT = 12;
const SCAN_MS = 50;

// Four socket waiters share the device's stop budget. A disconnected waiter
// leaves its job charged until the daemon publishes exact evidence.
class ExitQueue {
  private confirmed = new Set<string>();
  private detached = new Set<string>();
  private rejected = new Set<string>();
  private reasons = new Map<string, string>();
  private next = 0;
  private lastScan = -Infinity;

  constructor(
    private ctx: SupervisorContext,
    private name: string,
    private r: Running,
    private placementId: string,
    private ids: string[],
    private signal: AbortSignal,
    private exit: Exit,
  ) {}

  private left(retry = false) {
    // Even a saturated queue must leave one bounded opportunity to retry
    // the interrupted tree within its existing slot and the original budget.
    const active = this.r.activeTreeStop;
    const reserve = !retry && active && this.detached.has(active) ? 500 : 0;
    return this.exit.started + 8000 - reserve - performance.now();
  }

  private flush() {
    if (!this.confirmed.size || this.exit.failed.has(this.name)) return;
    try {
      this.ctx.placements.drain(this.name, { placementId: this.placementId, ids: this.confirmed });
      this.confirmed.clear();
    } catch {
      this.exit.failed.add(this.name);
    }
  }

  private confirm(id: string) {
    this.detached.delete(id);
    if (this.rejected.delete(id)) this.exit.rejected--;
    this.exit.outstanding--;
    this.confirmed.add(id);
    if (this.confirmed.size >= BATCH) this.flush();
  }

  private scan() {
    if (!this.detached.size || performance.now() - this.lastScan < SCAN_MS) return;
    this.lastScan = performance.now();
    const found = this.ctx.placements.readReceipts(this.name, this.placementId, this.detached);
    for (const id of found) this.confirm(id);
  }

  private async attempt(treeId: string, slice: number, retry = false) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), Math.min(slice, this.left(retry)));
    const progress = { sent: false, replied: false };
    this.exit.waiters++;
    try {
      await exchangeTreeStop(
        this.ctx,
        this.r,
        { service: this.name, placementId: this.placementId, treeId },
        AbortSignal.any([this.signal, ctl.signal]),
        progress,
      );
      this.confirm(treeId);
    } catch {
      this.reasons.set(
        treeId,
        ctl.signal.aborted || this.signal.aborted ? "timeout" : "no_verified_reply",
      );
      if (!progress.sent && !retry) this.exit.outstanding--;
      else {
        this.detached.add(treeId);
        if (progress.replied && !retry) {
          this.rejected.add(treeId);
          this.exit.rejected++;
        }
      }
    } finally {
      this.exit.waiters--;
      clearTimeout(timer);
    }
  }

  private async worker(lane: number) {
    while (
      this.next < this.ids.length &&
      !this.signal.aborted &&
      this.left() > 0 &&
      !this.exit.failed.has(this.name)
    ) {
      if (this.exit.outstanding >= LIMIT) this.scan();
      // A negative response cannot free a slot, but there is no work left to wait for.
      if (this.exit.rejected >= LIMIT) return;
      if (this.exit.outstanding >= LIMIT || this.exit.waiters >= WAITERS) {
        await pause(Math.min(SCAN_MS, this.left()), this.signal);
        continue;
      }
      this.exit.outstanding++;
      await this.attempt(this.ids[this.next++] as string, lane === 0 ? 1500 : SCAN_MS);
    }
  }

  private async retryInterrupted(id: string) {
    // Give the original control a chance to publish. The retry uses the same
    // slot. No worker scans the original while the retry is in progress.
    const earliest = Math.max(this.exit.started + 300, this.lastScan + SCAN_MS);
    while (!this.signal.aborted && this.left(true) > 0) {
      const wait = earliest - performance.now();
      if (wait <= 0 && this.exit.waiters < WAITERS) break;
      await pause(Math.min(wait > 0 ? Math.ceil(wait) : SCAN_MS, this.left(true)), this.signal);
    }
    this.scan();
    if (this.detached.has(id) && this.left(true) > 0 && !this.signal.aborted) {
      await this.attempt(id, 1500, true);
    }
  }

  async run(interrupted?: string) {
    if (interrupted) this.detached.add(interrupted);
    await Promise.all(
      Array.from({ length: Math.min(WAITERS, this.ids.length) }, (_, i) => this.worker(i)),
    );
    if (
      interrupted &&
      this.detached.has(interrupted) &&
      this.left(true) > 0 &&
      !this.exit.failed.has(this.name)
    )
      await this.retryInterrupted(interrupted);
    for (const id of this.ids.slice(this.next)) this.reasons.set(id, "budget");
    this.flush();
    while (
      this.detached.size > this.rejected.size &&
      !this.signal.aborted &&
      !this.exit.failed.has(this.name)
    ) {
      this.scan();
      const left = this.exit.started + 9500 - performance.now();
      if (this.detached.size === this.rejected.size || left <= 0) break;
      await pause(Math.min(SCAN_MS, left), this.signal);
    }
    this.flush();
    if (this.exit.failed.has(this.name))
      throw Error("Host tree cleanup pending: placement write failed");
    return this.reasons;
  }
}

async function drainForExit(
  ctx: SupervisorContext,
  name: string,
  r: Running,
  signal: AbortSignal,
  exit: Exit,
) {
  if (exit.failed.has(name)) throw Error("Host tree cleanup pending: fence write failed");
  const gone = new AbortController();
  void r.gone.then(
    () => gone.abort(),
    () => gone.abort(),
  );
  await Promise.resolve();
  // The queue could have admitted a host just before program exit.
  const current = ctx.placements.read(name);
  if (!current) throw Error("Missing host placement");
  const b =
    new Set(current.stopping).size === current.pending.length
      ? current
      : ctx.placements.drain(name, "fence");
  if (!b.pending.length) return;
  const interrupted = b.pending.find((id) => id === r.activeTreeStop);
  const ids = b.pending.filter((id) => id !== interrupted);
  return new ExitQueue(
    ctx,
    name,
    r,
    b.placementId,
    ids,
    AbortSignal.any([signal, gone.signal]),
    exit,
  ).run(interrupted);
}

export async function stopHostForExit(
  ctx: SupervisorContext,
  name: string,
  r: Running,
  signal: AbortSignal,
  exit: Exit,
  graceMs: number,
) {
  let reasons: Map<string, string> | undefined;
  try {
    reasons = await drainForExit(ctx, name, r, signal, exit);
  } catch (error) {
    exit.failed.add(name);
    throw error;
  } finally {
    await r.proc.stop(graceMs);
    await r.gone;
  }
  // Shutdown itself can publish the last receipts. Exit alone never settles a tree.
  if (!reasons) return;
  const b = ctx.placements.drain(name, "receipts");
  if (!b.pending.length) return;
  const missing = b.pending.map((treeId) => ({
    treeId,
    reason: reasons.get(treeId) ?? "no_verified_reply",
  }));
  // One bounded diagnostic of the last incomplete exit. Never read as evidence,
  // and outside the .json placement namespace and strict restart record format.
  writePrivate(
    join(ctx.o.deviceDir, "placements", `${name}.last-exit`),
    JSON.stringify({
      placementId: b.placementId,
      generation: b.generation,
      at: ctx.now().toISOString(),
      missing,
    }),
  );
  throw Error(`Host tree cleanup pending: ${missing.length} without verified receipts`);
}
