/** How long the program has to send `hello` after the upgrade, and the provider to answer it. */
export const HELLO_TIMEOUT_MS = 10_000;
/**
 * The most `event` frames a connection may have waiting for the provider (received, not yet
 * handled). On the in-process path a machine sending faster than its provider handles them is closed (4400) instead of
 * growing the gateway's memory. A host service event (`{ op: "service.event" }`) beyond it is
 * dropped instead, the connection kept: capybara-device keeps every such event until the provider
 * acknowledges it and sends it again, so a dropped one is only late. The device keeps its host
 * service events in flight below the cap (`SERVICE_EVENT_WINDOW`,
 * `packages/device/src/services/host-events.ts`); change both together.
 */
export const MAX_EVENTS_IN_FLIGHT = 32;

export const CONNECTION_BYTES = 12 * 1024 * 1024;
export const REPLICA_BYTES = 64 * 1024 * 1024;
export const OVERLOAD_MS = 5000;
const RATE = 128;
// The canonical event has a 64-character ASCII epoch, safe integer and two flags.
// One pending snapshot per socket is accounted outside the shared pool.
// An executing callback holds decoded arguments, not another queued buffer.
const CONSENT_BYTES = 256;

export class CallbackBytes {
  used = 0;
  reserved = 0;
  shared = 0;
  // Only sockets refused by the shared budget subscribe, once per pressure window.
  // A different socket can relieve the pressure even when this one holds no frame.
  readonly waiting = new Set<() => void>();
  release(size: number) {
    this.used -= size;
    for (const wake of this.waiting) wake();
  }
}

/** Includes the running frame. Only the charged wire buffer waits in the queue.
 * Receiving replies and viewer data must never wait for a service event ACK. */
export class CallbackQueue {
  frames = 0;
  bytes = 0;
  private pending?: { payload: Buffer; recorded: boolean } | undefined;
  get pendingConsent() {
    return this.pending !== undefined;
  }

  private tail = Promise.resolve();
  private disposed = false;
  private pressure?: NodeJS.Timeout | undefined;
  private blocked = 0;
  private tokens = MAX_EVENTS_IN_FLIGHT;
  private last = performance.now();
  constructor(
    private total: CallbackBytes,
    private deliver: (
      text: string,
      recorded: boolean,
    ) => Promise<void> | Promise<undefined | "redeliver">,
    private close: (code: number) => void,
    private readonly warn: () => void = () => {},
    private readonly resume: () => Promise<void> = async () => {},
  ) {
    total.reserved += CONSENT_BYTES;
  }
  private fits(size: number, replay: boolean, consent = false) {
    return (
      this.frames < MAX_EVENTS_IN_FLIGHT - Number(replay) &&
      this.bytes + size <= CONNECTION_BYTES - (replay ? CONSENT_BYTES : 0) &&
      (consent ? size <= CONSENT_BYTES : this.total.shared + size <= REPLICA_BYTES)
    );
  }
  private readonly relief = () => {
    if (this.pressure && this.fits(this.blocked, true)) this.reset();
  };
  private reset() {
    this.total.waiting.delete(this.relief);
    clearTimeout(this.pressure);
    this.pressure = undefined;
  }
  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    void this.tail.then(() => {
      this.total.reserved -= CONSENT_BYTES;
    });
    this.reset();
  }
  drained() {
    return this.tail;
  }
  push(text: string, replay: boolean, consent = false) {
    if (this.disposed) return;
    const size = Buffer.byteLength(text);
    if (size > CONNECTION_BYTES) {
      this.close(1009);
      return;
    }
    if (consent && size <= CONSENT_BYTES && this.pending) {
      const delta = size - this.pending.payload.length;
      this.bytes += delta;
      this.total.used += delta;
      this.pending.payload = Buffer.from(text);
      // A replacement is a new device frame, even when it replaces a host retry.
      this.pending.recorded = false;
      return;
    }
    if (!this.fits(size, replay, consent)) {
      // Only unacknowledged service events remain on the device for retransmission.
      if (!replay) {
        this.close(1013);
        return;
      }
      if (!this.pressure) {
        this.warn();
        this.blocked = size;
        if (this.total.shared + size > REPLICA_BYTES) this.total.waiting.add(this.relief);
        this.pressure = setTimeout(() => {
          this.reset();
          if (!this.disposed && !this.fits(size, true)) this.close(1013);
        }, OVERLOAD_MS);
      }
      return;
    }
    if (this.pressure && this.fits(this.blocked, true)) this.reset();
    this.frames++;
    this.bytes += size;
    this.total.used += size;
    const item = { payload: Buffer.from(text), recorded: false };
    if (consent) this.pending = item;
    else this.total.shared += size;
    this.enqueue(item, consent);
  }
  // One host-only read after ready. A newer consent already owes the same refresh.
  queueHelloReport(refresh: () => Promise<undefined | "redeliver">) {
    if (this.disposed || this.pending) return;
    this.frames++;
    this.enqueue({ payload: Buffer.alloc(0), recorded: false }, false, refresh);
  }
  private enqueue(
    item: { payload: Buffer; recorded: boolean },
    consent: boolean,
    refresh?: () => Promise<undefined | "redeliver">,
  ) {
    let executing = 0;
    this.tail = this.tail
      .then(async () => {
        while (!this.disposed) {
          const now = performance.now();
          this.tokens = Math.min(
            MAX_EVENTS_IN_FLIGHT,
            this.tokens + ((now - this.last) * RATE) / 1000,
          );
          this.last = now;
          if (this.tokens >= 1) {
            this.tokens--;
            await this.resume();
            if (this.disposed) return;
            if (refresh) {
              if (!this.pending && (await refresh()) === "redeliver") continue;
              return;
            }
            if (!consent) {
              await this.deliver(item.payload.toString(), false);
              return;
            }
            this.pending = undefined;
            const text = item.payload.toString();
            executing = item.payload.length;
            item.payload = Buffer.alloc(0);
            const outcome = await this.deliver(text, item.recorded);
            if (outcome === "redeliver" && !this.disposed && !this.pending) {
              executing = 0;
              item.recorded = true;
              item.payload = Buffer.from(text);
              this.pending = item;
              continue;
            }
            return;
          }
          // Schedule only when a token is due, with one waiter per connection.
          await new Promise<void>((resume) =>
            setTimeout(resume, Math.ceil(((1 - this.tokens) * 1000) / RATE)),
          );
        }
      })
      .catch(() => this.close(1011))
      .finally(() => {
        const { payload } = item;
        if (!consent) this.total.shared -= payload.length;
        this.frames--;
        this.bytes -= payload.length + executing;
        this.total.release(payload.length + executing);
        if (this.pressure && this.fits(this.blocked, true)) this.reset();
      });
  }
}
