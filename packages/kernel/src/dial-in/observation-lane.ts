import {
  decodeLocalObservationMachineFrame,
  encodeLocalObservationKernelFrame,
  LOCAL_OBSERVATION_TAG,
  type LocalObservationKernelFrame,
  type LocalObservationMachineFrame,
  localObservationMaxRows,
} from "@capybara-hq/plugin-sdk";

const FRAMES = 8;
const BYTES = 64 * 1024;
const ROWS = 512;
const CONTROL_INTERVAL_MS = 20_000;
type Window = Pick<LocalObservationKernelFrame, "generation" | "incarnation" | "challenge">;
type Launch = Pick<Window, "generation" | "incarnation">;

/** Pass this bound to selectObservationBindings. Only its cursor advances the window.
 * Eight SDK frames at most 8 KiB each fit both the outgoing and return budgets. */
export function observationSelectionLimit(maxFrameBytes: number) {
  if (!Number.isSafeInteger(maxFrameBytes) || maxFrameBytes <= 0) return 0;
  return Math.min(ROWS, FRAMES * localObservationMaxRows(maxFrameBytes));
}

/** Encode the entire selected page before sending any fragment. */
export function observationFragments(
  maxFrameBytes: number,
  window: Window,
  treeIds: readonly string[],
): Uint8Array[] {
  if (
    !treeIds.length ||
    treeIds.length > observationSelectionLimit(maxFrameBytes) ||
    new Set(treeIds).size !== treeIds.length
  )
    return [];
  const size = localObservationMaxRows(maxFrameBytes);
  const total = Math.ceil(treeIds.length / size);
  try {
    return Array.from({ length: total }, (_, index) =>
      encodeLocalObservationKernelFrame(
        {
          type: "challenge",
          generation: window.generation,
          incarnation: window.incarnation,
          challenge: window.challenge,
          index,
          total,
          treeIds: treeIds.slice(index * size, (index + 1) * size),
        },
        maxFrameBytes,
      ),
    );
  } catch {
    return [];
  }
}

function same(a: Launch, b: Launch) {
  return a.generation === b.generation && a.incarnation === b.incarnation;
}

type Tick = { type: "heartbeat"; run: () => Promise<void> };
type Job = { frame: LocalObservationMachineFrame | Tick; cancelled: boolean };
type Validate = (frame: LocalObservationMachineFrame, current: () => boolean) => Promise<void>;

/** One per authenticated socket after bilateral negotiation. This disposable queue
 * never establishes authority. Recheck current() after PG awaits, then atomically
 * check the shared generation, challenge and sequence at publication. Never await
 * this lane on the device's ordinary message, cancellation or shutdown paths. */
export class ObservationLane {
  private closed = false;
  private queue: Job[] = [];
  private active?: Job;
  private scheduled?: NodeJS.Immediate;
  private controls: number[] = [];
  // Preserve the latest server-issued identity between windows. A pending
  // callback from an earlier launch must not become current again.
  private latest?: Window;
  // A service can retire before it has any eligible trees or issued windows.
  // Fence delayed publication locally even if shared cleanup is unavailable.
  private retiredThrough = 0;
  private window?: Window;
  private frames = 0;
  private bytes = 0;
  private rows = 0;

  constructor(
    private readonly maxFrameBytes: number,
    private readonly validate: Validate,
    // Retire the shared observation generation without closing the device socket.
    private readonly onControlOverflow: () => void | Promise<void>,
    // Negative evidence must not sit behind an unrelated PostgreSQL await.
    private readonly onControl?: (
      frame: Exclude<LocalObservationMachineFrame, { type: "report" }>,
    ) => void,
  ) {}

  private eligible(f: Launch) {
    return !this.latest || f.generation > this.latest.generation || same(f, this.latest);
  }

  /** A heartbeat may be in flight before this launch's first window. */
  permits(f: Launch) {
    return !this.closed && this.eligible(f) && f.generation > this.retiredThrough;
  }

  /** Do not overtake already offered reports while preparing a scheduled window.
   * At most one additional heartbeat is pending behind a slow check. */
  heartbeat(run: Tick["run"]) {
    if (this.closed || this.queue.some((j) => j.frame.type === "heartbeat")) return;
    this.queue.push({ frame: { type: "heartbeat", run }, cancelled: false });
    this.schedule();
  }

  /** Called only by the gateway on fresh issuance, before sending the challenge.
   * The shared per-device budget for early issuance is enforced by the issuer. */
  rotate(window: Window | undefined) {
    if (this.closed) return;
    if (window) {
      if (!this.permits(window) || this.latest?.challenge === window.challenge) return;
      this.latest = this.window = { ...window };
    } else delete this.window;
    this.frames = this.bytes = this.rows = 0;
    this.queue = this.queue.filter(({ frame }) => frame.type !== "report");
    if (this.active?.frame.type === "report") this.active.cancelled = true;
  }

  close() {
    this.closed = true;
    this.queue = [];
    if (this.scheduled) clearImmediate(this.scheduled);
  }

  /** Charge all tag-2 traffic before decoding. The v1 common header reserves
   * byte 2 for kind. Only fixed-size controls use the separate control budget.
   * A malformed report pays for both header claims and bytes actually present. */
  private charge(raw: Uint8Array) {
    if ((raw[2] === 1 && raw.byteLength === 71) || (raw[2] === 2 && raw.byteLength === 23))
      return this.control();
    if (!this.window || this.frames >= FRAMES) return false;
    this.frames++;
    this.bytes += raw.byteLength;
    this.rows += Math.max(raw[43] ?? 0, Math.ceil((raw.byteLength - 44) / 17));
    return this.bytes <= BYTES && this.rows <= ROWS;
  }

  private control() {
    const now = performance.now();
    this.controls = this.controls.filter((t) => now - t < CONTROL_INTERVAL_MS);
    // Also bound the backlog if validation outlives the interval. Losing a
    // retire could preserve stale evidence, so abandon only observation traffic.
    const control = (j: Job) => j.frame.type === "register" || j.frame.type === "retire";
    const waiting = this.queue.filter(control).length;
    const active = this.active && control(this.active) ? 1 : 0;
    if (this.controls.length >= FRAMES || waiting + active >= FRAMES) {
      void this.disable();
      return false;
    }
    this.controls.push(now);
    return true;
  }

  private async disable() {
    this.close();
    try {
      await this.onControlOverflow();
    } catch {
      // No retries on an uncertain shutdown. Receipts retain their original TTL.
    }
  }

  /** Synchronous admission only. A successful offer does not confirm receipt. */
  offer(raw: Uint8Array): boolean {
    if (this.closed || raw[0] !== LOCAL_OBSERVATION_TAG || !this.charge(raw)) return false;
    let frame: LocalObservationMachineFrame;
    try {
      frame = decodeLocalObservationMachineFrame(raw, this.maxFrameBytes);
    } catch {
      return false;
    }
    if (
      frame.type === "report" &&
      (!this.window || !same(frame, this.window) || frame.challenge !== this.window.challenge)
    )
      return false;
    if (frame.type === "retire" && this.eligible(frame)) {
      this.retiredThrough = Math.max(this.retiredThrough, frame.generation);
      if (this.window && this.window.generation <= this.retiredThrough) this.rotate(undefined);
      this.queue = this.queue.filter(
        ({ frame: f }) => f.type !== "register" || f.generation > this.retiredThrough,
      );
    }
    if (frame.type !== "report" && this.eligible(frame)) this.onControl?.(frame);
    this.queue.push({ frame, cancelled: false });
    this.schedule();
    return true;
  }

  private schedule() {
    if (this.closed || this.active || this.scheduled || !this.queue.length) return;
    this.scheduled = setImmediate(() => {
      delete this.scheduled;
      void this.next();
    });
  }

  private async next() {
    const job = this.queue.shift();
    if (!job || this.closed) return;
    this.active = job;
    const current = () => {
      if (this.closed || this.active !== job || job.cancelled) return false;
      if (job.frame.type === "heartbeat") return true;
      // Retiring a newer launch must not prevent exact cleanup of an older
      // active registration. Redis still checks the generation and incarnation.
      return (
        this.eligible(job.frame) &&
        (job.frame.type === "retire" || job.frame.generation > this.retiredThrough)
      );
    };
    try {
      if (!current()) return;
      if (job.frame.type === "heartbeat") await job.frame.run();
      else await this.validate(job.frame, current);
    } catch {
      // Never retry uncertain receipts or propagate errors into normal traffic.
    } finally {
      delete this.active;
      this.schedule();
    }
  }
}
