import { setTimeout as delay } from "node:timers/promises";
import { ExtensionPointUnavailableError } from "@capybara-hq/plugin-sdk";
import { linkSignals } from "../../linked-signal.js";
import { untilAborted } from "../../until-aborted.js";
import type { IsolatedLanes } from "./lanes.js";

// One confirmation outside the initial throttling burst, within the original deadline.
// Only backend probes count. Request concurrency must never amplify a single outage.
const PROBE_INTERVAL_MS = 1000;
const target = [{ mode: "deployment", orgId: undefined, count: 1 }] as const;
type Lanes = Pick<IsolatedLanes, "prewarm" | "warmStatus" | "activate">;
type Probe = (signal: AbortSignal) => Promise<unknown>;

export class StorageReadinessError extends Error {}
export class StorageGrantEpochMoved extends Error {}

/** One local observation per generation. A new lane or config needs its own successful probe. */
export class StorageReadiness {
  private probe?: Probe;
  private config?: () => unknown;
  private verified: unknown;
  private healthy = false;
  private epoch = 0;
  private pending: Promise<void> | undefined;
  private probing: AbortSignal | undefined;
  private lanes?: Lanes;
  private nextProbe = -Infinity;
  constructor(
    private readonly lifetime: AbortSignal,
    private readonly callbacks?: { probe: () => Promise<void>; reconcile: () => void },
  ) {}
  transient() {
    if (!this.ready()) return;
    const now = performance.now();
    if (this.pending || now < this.nextProbe || !this.callbacks) return;
    this.nextProbe = now + PROBE_INTERVAL_MS;
    // A real verification owns the transition on failure. Do not await another
    // lane slot while holding the failed request's slot.
    void this.callbacks.probe().catch(() => {});
  }
  bind(probe: Probe, config: () => unknown) {
    if (this.probe) throw new Error("Duplicate object store registration");
    this.probe = probe;
    this.config = config;
  }
  isProbe(signal: AbortSignal | undefined) {
    return signal !== undefined && signal === this.probing && !signal.aborted;
  }
  lost() {
    this.epoch++;
    if (!this.healthy) return;
    this.healthy = false;
    // One local hint per healthy -> lost transition. A failed recovery must
    // never queue itself, or join the failing probe it is meant to replace.
    const hint = () => {
      if (!this.healthy && !this.lifetime.aborted) this.callbacks?.reconcile();
    };
    if (this.pending) void this.pending.then(hint, hint);
    else hint();
  }
  ready() {
    return (
      this.healthy &&
      !this.lifetime.aborted &&
      this.verified === this.config?.() &&
      this.lanes?.warmStatus(target) === 1
    );
  }
  verify(
    lanes: Lanes,
    check: (signal: AbortSignal) => Promise<boolean>,
    timeoutMs: number,
    stop?: AbortSignal,
  ) {
    if (this.pending) return this.pending;
    this.pending = this.run(lanes, check, timeoutMs, stop).finally(() => {
      this.pending = undefined;
    });
    return this.pending;
  }
  private async run(
    lanes: Lanes,
    check: (signal: AbortSignal) => Promise<boolean>,
    timeoutMs: number,
    stop?: AbortSignal,
  ) {
    const link = linkSignals([this.lifetime, stop]);
    link.deadline(timeoutMs);
    const signal = link.signal;
    let phase = "registration";
    const epoch = this.epoch;
    try {
      signal.throwIfAborted();
      if (!this.probe || !this.config) throw new Error();
      const config = this.config();
      phase = "grant_unverified";
      if (!(await untilAborted(check(signal), signal))) throw new Error();
      phase = "capacity or lane startup";
      if (!(await untilAborted(lanes.prewarm(target, signal, "cutover"), signal)))
        throw new Error();
      // Registration has finished under committed authority. Only the private probe
      // can acquire a grant before registry publication.
      lanes.activate();
      phase = "backend";
      this.probing = signal;
      try {
        await untilAborted(this.probe(signal), signal);
      } catch (error) {
        // Startup, replacement, lost authority and permanent denials fail closed.
        if (
          !(error instanceof ExtensionPointUnavailableError) ||
          !this.ready() ||
          epoch !== this.epoch
        )
          throw error;
        await delay(PROBE_INTERVAL_MS, undefined, { signal });
        if (!this.ready() || epoch !== this.epoch || !(await untilAborted(check(signal), signal)))
          throw error;
        this.nextProbe = performance.now() + PROBE_INTERVAL_MS;
        await untilAborted(this.probe(signal), signal);
      }
      phase = "grant_unverified";
      if (!(await untilAborted(check(signal), signal))) throw new Error();
      phase = "gate_epoch_moved";
      if (epoch !== this.epoch) throw new Error();
      phase = "warm_lanes";
      if (lanes.warmStatus(target) !== 1) throw new Error();
      phase = "config_identity";
      if (config !== this.config()) throw new Error();
      signal.throwIfAborted();
      this.verified = config;
      this.lanes = lanes;
      if (!this.healthy) {
        this.nextProbe = -Infinity;
      }
      this.healthy = true;
    } catch (error) {
      this.lost();
      if (error instanceof StorageGrantEpochMoved) phase = "grant_epoch_moved";
      throw new StorageReadinessError(
        `Object storage readiness failed during ${phase}${signal.aborted ? " (timeout or shutdown)" : ""}`,
      );
    } finally {
      this.probing = undefined;
      link.abort();
    }
  }
}

/** Each pass is cumulative so an install pass cannot unload the store it just verified.
 * The caller always elects providers over the entire inventory, even for a partial pass. */
export async function loadStorageFirst<T extends { blobStore?: "object" | "pg" }, R>(
  desired: T[],
  early: T[],
  load: (pass: T[]) => Promise<R>,
  check: () => void,
) {
  const pg = desired.filter((d) => d.blobStore === "pg");
  if (early.length && early.length < desired.length) {
    await load(early);
    check();
  }
  if (pg.length > early.length && pg.length < desired.length) {
    await load(pg);
    check();
  }
  const result = await load(desired);
  check();
  return result;
}
