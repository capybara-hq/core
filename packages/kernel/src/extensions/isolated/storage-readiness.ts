import { linkSignals } from "../../linked-signal.js";
import { untilAborted } from "../../until-aborted.js";
import type { IsolatedLanes } from "./lanes.js";

const target = [{ mode: "deployment", orgId: undefined, count: 1 }] as const;
type Lanes = Pick<IsolatedLanes, "prewarm" | "warmStatus" | "activate">;
type Probe = (signal: AbortSignal) => Promise<unknown>;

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
  constructor(private readonly lifetime: AbortSignal) {}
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
    this.healthy = false;
  }
  ready() {
    return (
      this.healthy &&
      !this.lifetime.aborted &&
      this.verified === this.config?.() &&
      this.lanes?.warmStatus(target) === 1
    );
  }
  verify(lanes: Lanes, check: () => Promise<boolean>, timeoutMs: number, stop?: AbortSignal) {
    if (this.pending) return this.pending;
    this.pending = this.run(lanes, check, timeoutMs, stop).finally(() => {
      this.pending = undefined;
    });
    return this.pending;
  }
  private async run(
    lanes: Lanes,
    check: () => Promise<boolean>,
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
      phase = "grant";
      if (!(await untilAborted(check(), signal))) throw new Error();
      phase = "capacity or lane startup";
      if (!(await untilAborted(lanes.prewarm(target, signal, "cutover"), signal)))
        throw new Error();
      // Registration has finished under committed authority. Only the private probe
      // can acquire a grant before registry publication.
      lanes.activate();
      phase = "backend";
      this.probing = signal;
      await untilAborted(this.probe(signal), signal);
      phase = "generation or grant changed";
      if (
        !(await untilAborted(check(), signal)) ||
        epoch !== this.epoch ||
        lanes.warmStatus(target) !== 1 ||
        config !== this.config()
      )
        throw new Error();
      signal.throwIfAborted();
      this.verified = config;
      this.lanes = lanes;
      this.healthy = true;
    } catch {
      this.lost();
      throw new Error(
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
