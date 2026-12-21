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
// 8192 sockets, at most half from any one org. Running buffers are charged
// separately from the one pending slot. Neither can eat the 60 MiB replay pool.
const CONSENT_BYTES = 256;
const MAX_RESERVED = 2 * 1024 * 1024;
const REPLAY_BYTES = REPLICA_BYTES - 2 * MAX_RESERVED;

export class CallbackBytes {
  used = 0;
  reserved = 0;
  shared = 0;
  private readonly orgs = new Map<string, number>();
  reserve(org: string) {
    const held = this.orgs.get(org) ?? 0;
    if (held >= MAX_RESERVED / 2 || this.reserved >= MAX_RESERVED) return;
    this.orgs.set(org, held + CONSENT_BYTES);
    this.reserved += CONSENT_BYTES;
    return () => {
      const left = (this.orgs.get(org) ?? 0) - CONSENT_BYTES;
      if (left) this.orgs.set(org, left);
      else this.orgs.delete(org);
      this.reserved -= CONSENT_BYTES;
    };
  }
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
  private pending?: { payload: Buffer } | undefined;
  private readonly unreserve: (() => void) | undefined;
  private tail = Promise.resolve();
  private disposed = false;
  private pressure?: NodeJS.Timeout | undefined;
  private blocked = 0;
  private tokens = MAX_EVENTS_IN_FLIGHT;
  private last = performance.now();
  constructor(
    private total: CallbackBytes,
    private deliver: (text: string) => Promise<void>,
    private close: (code: number) => void,
    org = "",
    private readonly warn: () => void = () => {},
    private readonly resume: () => Promise<void> = async () => {},
  ) {
    this.unreserve = total.reserve(org);
    if (!this.unreserve) throw new Error("No device consent slot");
  }
  private fits(size: number, replay: boolean, consent = false) {
    return (
      this.frames < MAX_EVENTS_IN_FLIGHT - Number(replay) &&
      this.bytes + size <= CONNECTION_BYTES - (replay ? CONSENT_BYTES : 0) &&
      (consent ? size <= CONSENT_BYTES : this.total.shared + size <= REPLAY_BYTES)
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
    void this.tail.then(this.unreserve);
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
        if (this.total.shared + size > REPLAY_BYTES) this.total.waiting.add(this.relief);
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
    const item = { payload: Buffer.from(text) };
    if (consent) this.pending = item;
    else this.total.shared += size;
    this.enqueue(item, consent);
  }
  private enqueue(item: { payload: Buffer }, consent: boolean) {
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
            if (consent) this.pending = undefined;
            await this.deliver(item.payload.toString());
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
        this.bytes -= payload.length;
        this.total.release(payload.length);
        if (this.pressure && this.fits(this.blocked, true)) this.reset();
      });
  }
}
