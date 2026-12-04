import { mkdir, readdir, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import {
  DEVICE_SERVICE_EVENT_MAX_BODY,
  DEVICE_SERVICE_ID_RE,
  parseServiceEventFrame,
} from "@capybara-hq/plugin-sdk";

/** The event socket's file name, beside the service socket in its state directory. */
export const SERVICE_EVENT_SOCKET_NAME = "e";

/** Most unacknowledged events kept per service; a frame beyond it is dropped with a warning. */
export const MAX_PENDING_SERVICE_EVENTS = 10_000;

/** The largest frame the event socket reads: the body in base64 plus the JSON around it. */
const MAX_FRAME_BYTES = 4 + Math.ceil(DEVICE_SERVICE_EVENT_MAX_BODY / 3) * 4 + 1024;

/** One event as it goes to the provider (an `event` body of the dial-in envelope). */
export interface ServiceEventMessage {
  op: "service.event";
  /** The service id (`<extension>.<service>`). */
  name: string;
  seq: number;
  /** Standard base64. */
  body: string;
}

/** Sends one message on the current connection; false when none is ready (kept for a resend). */
export type ServiceEventSink = (m: ServiceEventMessage) => boolean;

/** A pending event's file name: the seq, zero padded so names sort in seq order. */
const fileOf = (seq: number) => String(seq).padStart(16, "0");
const EVENT_FILE_RE = /^\d{16}$/;
/** The record of the last seq the device gave the service (beside its kept events). */
const SEQ_FILE = ".seq";

/** Where `seq` is in the ascending `seqs`, or -1. */
function keptAt(seqs: number[], seq: number): number {
  let lo = 0;
  let hi = seqs.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const v = seqs[mid] as number;
    if (v === seq) return mid;
    if (v < seq) lo = mid + 1;
    else hi = mid - 1;
  }
  return -1;
}

/** The first wait of the resend timer; it doubles while events stay unacknowledged. */
export const SERVICE_EVENT_RESEND_MS = 5_000;
/** The longest wait of the resend timer. */
const RESEND_MAX_MS = 120_000;
/**
 * Most host service events in flight on one connection (sent and not yet acknowledged), across
 * all services together. The kernel's dial-in gateway closes a connection that has more than
 * `MAX_EVENTS_IN_FLIGHT` (32, `packages/kernel/src/dial-in/gateway.ts`) event frames waiting for
 * its provider. Each event in flight has at most one frame the gateway may still hold (a resend
 * goes only once the earlier copy is known handled), so host service events put at most this many
 * frames there, plus one: the provider acknowledges an event while the gateway still counts it.
 * The rest of the cap is room for the device's other events (policy changes).
 */
export const SERVICE_EVENT_WINDOW = 16;

/**
 * The events of host services (local agents spec, Part 1): each host service gets a unix socket
 * ({@link listen}, named to it by `CAPYBARA_SERVICE_EVENT_SOCKET`) and writes event frames to it
 * (`encodeServiceEventFrame`).
 *
 * The device numbers the events itself, in the order it accepts them: seqs start at 1 and rise by
 * exactly 1 per service on this device, kept across service restarts and across a stop and start
 * of the service (the record `<root>/<service id>/.seq`). A frame's own seq is not relayed, so a
 * service cannot leave a hole. Each event is kept in `<root>/<service id>/<seq>` (this program's
 * own directory, `<device dir>/svc-host-events`) before it is relayed as `{ op: "service.event",
 * name, seq, body }`, and is deleted only when the provider acknowledges it (`service.event.ack`,
 * {@link ack}) once the kernel stored it. This program is the only writer of the directory: the
 * kept seqs are read from it once and then followed in memory.
 *
 * Sending: at most {@link SERVICE_EVENT_WINDOW} events are in flight on a connection, across all
 * services; the next one goes out only as an acknowledgement frees a place. Each service's events
 * go in seq order, oldest first, the services taking turns; a live event waits behind the kept
 * ones of its service. A new connection ({@link setSink}) starts again from the oldest kept
 * event.
 *
 * Resends on a live connection: none in bulk. The gateway hands frames to the provider one at a
 * time, in order, and the provider acknowledges an event before it takes the next frame; so an ack
 * of an event sent later proves the earlier copy of every event sent before it was handled. An
 * event still unacknowledged then had its store fail (the provider logs it and drops it) or its
 * ack lost, and only that is resent: a timer (every {@link SERVICE_EVENT_RESEND_MS}, the wait doubling up to two
 * minutes while consecutive passes resend) resends at most the single oldest event in flight,
 * and only when an event sent after its last copy was acknowledged. It keeps its place in the
 * window, so the gateway never holds more than one copy of it. Anything else (a stalled provider,
 * the last event sent with nothing acknowledged after it) is resent by the next connection, which
 * starts from the oldest kept event. The kernel stores each seq once.
 */
export class HostServiceEvents {
  private sink: ServiceEventSink | undefined;
  /** The kept seqs per service, ascending, once read from disk ({@link index}). */
  private kept: Map<string, number[]> | undefined;
  private loading: Promise<Map<string, number[]>> | undefined;
  /**
   * The events in flight on this connection (`<name>/<seq>`, sent and not acknowledged), in the
   * order they were first sent, with the timer epoch and the send number of their last copy; at
   * most {@link SERVICE_EVENT_WINDOW}.
   */
  private readonly inFlight = new Map<string, { epoch: number; sendNo: number }>();
  /** The send number of this connection's last send. */
  private sendNo = 0;
  /** The highest send number acknowledged on this connection: every earlier copy was handled. */
  private ackedSendNo = 0;
  /** Events whose frame the connection refused, warned about once per connection. */
  private readonly refusedWarned = new Set<string>();
  /** The service the last send was taken from: the next send starts after it (turns). */
  private lastService = "";
  /** A fill is running; another request for one runs it again after it. */
  private filling = false;
  private fillAgain = false;
  /** The last seq given per service, once read from its record. */
  private readonly lastSeq = new Map<string, number>();
  /** Accepts per service, one at a time (the numbering). */
  private readonly accepting = new Map<string, Promise<void>>();
  private timer: NodeJS.Timeout | undefined;
  private readonly baseMs: number;
  private delayMs: number;
  /** Incremented on every `setSink` so an in-flight pass for an older connection cannot interfere. */
  private connectionGen = 0;
  /** Incremented each time a resend wait is armed; a tick resends only events sent before its epoch. */
  private epoch = 0;
  /** A timer pass is running; a send meanwhile asks it to arm the next wait instead of racing it. */
  private ticking = false;
  /** A send happened while a timer pass was running and needs a wait armed after it. */
  private needsSchedule = false;

  constructor(
    private readonly root: string,
    private readonly warn?: (line: string) => void,
    opts: { resendMs?: number } = {},
  ) {
    this.baseMs = opts.resendMs ?? SERVICE_EVENT_RESEND_MS;
    this.delayMs = this.baseMs;
  }

  /** The current connection's sender (undefined while disconnected); a new one gets the backlog. */
  setSink(sink: ServiceEventSink | undefined): void {
    ++this.connectionGen;
    this.sink = sink;
    this.ticking = false;
    this.needsSchedule = false;
    this.inFlight.clear();
    this.sendNo = 0;
    this.ackedSendNo = 0;
    this.refusedWarned.clear();
    clearTimeout(this.timer);
    this.timer = undefined;
    this.delayMs = this.baseMs;
    this.epoch = 0;
    if (sink) this.fill();
  }

  /** Drops `sink` if it is still the current sender (its connection closed). */
  clearSink(sink: ServiceEventSink): void {
    if (this.sink === sink) this.setSink(undefined);
  }

  /** Listens on `socketPath` for the events of the host service `name`; closed by the caller. */
  async listen(name: string, socketPath: string): Promise<Server> {
    this.checkName(name);
    await unlink(socketPath).catch(() => {});
    const server = createServer((conn) => this.serve(name, conn));
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, () => {
        server.off("error", reject);
        resolve();
      });
    });
    return server;
  }

  /** The provider acknowledged the event: it is no longer kept (a missing one is no error). */
  async ack(name: string, seq: number): Promise<void> {
    this.checkName(name);
    if (!Number.isSafeInteger(seq) || seq < 0)
      throw new RangeError("service.event.ack seq must be a non-negative safe integer");
    const kept = await this.index();
    await rm(join(this.root, name, fileOf(seq)), { force: true });
    const copy = this.inFlight.get(`${name}/${seq}`);
    if (copy) this.ackedSendNo = Math.max(this.ackedSendNo, copy.sendNo);
    this.forget(kept, name, seq);
    if (
      this.sink &&
      this.timer &&
      this.inFlight.size === 0 &&
      this.delayMs > this.baseMs &&
      !this.ticking
    ) {
      this.delayMs = this.baseMs;
      this.schedule();
    }
    // a place in the window is free
    this.fill();
  }

  /** The kept seqs per service, read from disk the first time (again after a failed read). */
  private index(): Promise<Map<string, number[]>> {
    if (this.kept) return Promise.resolve(this.kept);
    this.loading ??= this.load().then(
      (kept) => {
        this.kept = kept;
        return kept;
      },
      (error: unknown) => {
        this.loading = undefined;
        throw error;
      },
    );
    return this.loading;
  }

  private async load(): Promise<Map<string, number[]>> {
    const kept = new Map<string, number[]>();
    const missingAsEmpty = (error: unknown): string[] => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    };
    const names = (await readdir(this.root).catch(missingAsEmpty)).filter((n) =>
      DEVICE_SERVICE_ID_RE.test(n),
    );
    for (const name of names) {
      const files = await readdir(join(this.root, name)).catch(missingAsEmpty);
      kept.set(
        name,
        files
          .filter((f) => EVENT_FILE_RE.test(f))
          .map(Number)
          .sort((a, b) => a - b),
      );
    }
    return kept;
  }

  /** The event is no longer kept: out of the index and out of the window. */
  private forget(kept: Map<string, number[]>, name: string, seq: number): void {
    this.inFlight.delete(`${name}/${seq}`);
    const seqs = kept.get(name);
    if (!seqs) return;
    // mostly the oldest
    if (seqs[0] === seq) seqs.shift();
    else {
      const at = keptAt(seqs, seq);
      if (at >= 0) seqs.splice(at, 1);
    }
  }

  /** Fills the window from the kept events (one fill at a time; a request meanwhile reruns it). */
  private fill(): void {
    if (this.filling) {
      this.fillAgain = true;
      return;
    }
    this.filling = true;
    this.fillAgain = false;
    const gen = this.connectionGen;
    void this.fillFor(gen)
      .catch((error) => {
        this.warn?.(`Cannot send the kept host service events: ${(error as Error).message}`);
        if (this.connectionGen === gen) this.ensureScheduled();
      })
      .finally(() => {
        this.filling = false;
        if (this.fillAgain) this.fill();
      });
  }

  private async fillFor(gen: number): Promise<void> {
    const kept = await this.index();
    let refused = false;
    /** Services whose next frame the connection refused: skipped for the rest of this pass. */
    const skip = new Set<string>();
    while (this.connectionGen === gen && this.sink && this.inFlight.size < SERVICE_EVENT_WINDOW) {
      const next = this.nextToSend(kept, skip);
      if (!next) break;
      const { name, seq } = next;
      let body: Buffer;
      try {
        body = await readFile(join(this.root, name, fileOf(seq)));
      } catch {
        this.forget(kept, name, seq); // acknowledged meanwhile, or gone
        continue;
      }
      if (this.connectionGen !== gen) return;
      // acknowledged, or sent by a timer pass, while it was read
      if (this.inFlight.has(`${name}/${seq}`) || keptAt(kept.get(name) ?? [], seq) < 0) continue;
      if (!this.send(name, seq, body)) {
        refused = true;
        skip.add(name);
        if (!this.refusedWarned.has(`${name}/${seq}`)) {
          this.refusedWarned.add(`${name}/${seq}`);
          this.warn?.(
            `The connection did not take event ${seq} of the host service ${name}; it is tried again`,
          );
        }
      }
    }
    if (this.connectionGen === gen && (this.inFlight.size > 0 || refused)) this.ensureScheduled();
  }

  /**
   * The oldest kept event of the next service in turn that is not in flight. The events in flight
   * are the oldest of their service (each goes in seq order), so the scan skips at most the window.
   */
  private nextToSend(
    kept: Map<string, number[]>,
    skip: Set<string>,
  ): { name: string; seq: number } | undefined {
    const names = [...kept.keys()].filter((n) => !skip.has(n)).sort();
    if (names.length === 0) return undefined;
    const first = Math.max(
      0,
      names.findIndex((n) => n > this.lastService),
    );
    for (let i = 0; i < names.length; i++) {
      const name = names[(first + i) % names.length] as string;
      for (const seq of kept.get(name) ?? []) {
        if (this.inFlight.has(`${name}/${seq}`)) continue;
        this.lastService = name;
        return { name, seq };
      }
    }
    return undefined;
  }

  private ensureScheduled(): void {
    if (!this.sink) return;
    if (this.ticking) {
      this.needsSchedule = true;
      return;
    }
    if (!this.timer) this.schedule();
  }

  private schedule(): void {
    if (!this.sink) return;
    const gen = this.connectionGen;
    this.epoch++;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.tick(gen), this.delayMs);
    this.timer.unref?.();
  }

  /** The timer: resends the oldest event in flight if its store failed, then fills the window. */
  private async tick(gen: number): Promise<void> {
    if (this.connectionGen !== gen || !this.sink) return;
    this.timer = undefined;
    this.ticking = true;
    this.needsSchedule = false;
    let pending = false;
    try {
      const result = await this.resendOldest(gen, this.epoch);
      if (this.connectionGen !== gen || !this.sink) return;
      this.delayMs = result.sent > 0 ? Math.min(this.delayMs * 2, RESEND_MAX_MS) : this.baseMs;
      pending = result.refused || this.inFlight.size > 0;
    } catch (error) {
      if (this.connectionGen !== gen || !this.sink) return;
      this.warn?.(`Cannot resend the kept host service events: ${(error as Error).message}`);
      pending = true;
    } finally {
      if (this.connectionGen === gen) this.ticking = false;
    }
    if (this.connectionGen !== gen) return;
    if (pending || this.needsSchedule) this.schedule();
    // events a refused send left behind
    this.fill();
  }

  /**
   * Resends the oldest event in flight when its last copy was sent before `epoch` and is known
   * handled (an event sent after it was acknowledged): its store failed. Never more than one.
   */
  private async resendOldest(
    gen: number,
    epoch: number,
  ): Promise<{ sent: number; refused: boolean }> {
    const oldest = this.inFlight.entries().next();
    if (oldest.done) return { sent: 0, refused: false };
    const [key, copy] = oldest.value;
    if (copy.epoch >= epoch || copy.sendNo >= this.ackedSendNo) return { sent: 0, refused: false };
    const kept = await this.index();
    const slash = key.lastIndexOf("/");
    const name = key.slice(0, slash);
    const seq = Number(key.slice(slash + 1));
    let body: Buffer;
    try {
      body = await readFile(join(this.root, name, fileOf(seq)));
    } catch {
      this.forget(kept, name, seq); // acknowledged meanwhile, or gone
      return { sent: 0, refused: false };
    }
    if (this.connectionGen !== gen) return { sent: 0, refused: false };
    // acknowledged, or already resent, while it was read
    if (this.inFlight.get(key) !== copy) return { sent: 0, refused: false };
    if (!this.send(name, seq, body)) return { sent: 0, refused: true };
    return { sent: 1, refused: false };
  }

  private checkName(name: string): void {
    if (!DEVICE_SERVICE_ID_RE.test(name)) throw new RangeError(`Invalid service id ${name}`);
  }

  /** Reads one connection's frames in order; a malformed one ends the connection. */
  private serve(name: string, conn: Socket): void {
    let buf = Buffer.alloc(0);
    conn.on("error", () => {});
    conn.on("data", (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.byteLength >= 4) {
        const total = 4 + buf.readUInt32BE(0);
        if (total > MAX_FRAME_BYTES) {
          this.warn?.(`The host service ${name} wrote an event frame that is too large; closed`);
          conn.destroy();
          return;
        }
        if (buf.byteLength < total) break;
        const frame = parseServiceEventFrame(new Uint8Array(buf.subarray(0, total)));
        buf = buf.subarray(total);
        if (!frame) {
          this.warn?.(`The host service ${name} wrote a malformed event frame; closed`);
          conn.destroy();
          return;
        }
        const prev = this.accepting.get(name) ?? Promise.resolve();
        const next = prev
          .then(() => this.accept(name, frame.body))
          .catch((error) =>
            this.warn?.(`Cannot keep an event of ${name}: ${(error as Error).message}`),
          );
        this.accepting.set(name, next);
      }
    });
  }

  /** The last seq given to the service: its record, or its highest kept event, or 0. */
  private async lastSeqOf(name: string, dir: string, kept: number[]): Promise<number> {
    const known = this.lastSeq.get(name);
    if (known !== undefined) return known;
    let last = 0;
    try {
      const n = Number((await readFile(join(dir, SEQ_FILE), "utf8")).trim());
      if (Number.isSafeInteger(n) && n > 0) last = n;
    } catch {
      // no record yet
    }
    for (const seq of kept) last = Math.max(last, seq);
    this.lastSeq.set(name, last);
    return last;
  }

  /** Numbers and keeps the event, then sends it when the window and its service's turn allow. */
  private async accept(name: string, body: Uint8Array): Promise<void> {
    const index = await this.index();
    const dir = join(this.root, name);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const kept = index.get(name) ?? [];
    if (kept.length >= MAX_PENDING_SERVICE_EVENTS) {
      // dropped before it is numbered: no hole in the seqs
      this.warn?.(
        `The host service ${name} has ${kept.length} events the deployment did not acknowledge; an event is dropped`,
      );
      return;
    }
    const seq = (await this.lastSeqOf(name, dir, kept)) + 1;
    const file = join(dir, fileOf(seq));
    // written whole, then renamed: a send never reads half an event; the seq is recorded after,
    // and a lost record is recovered from the kept events
    const tmp = `${file}.tmp`;
    await writeFile(tmp, body, { mode: 0o600 });
    await rename(tmp, file);
    this.lastSeq.set(name, seq);
    kept.push(seq);
    index.set(name, kept);
    await writeFile(join(dir, `${SEQ_FILE}.tmp`), `${seq}\n`, { mode: 0o600 });
    await rename(join(dir, `${SEQ_FILE}.tmp`), join(dir, SEQ_FILE));
    this.fill();
  }

  private send(name: string, seq: number, body: Uint8Array): boolean {
    const gen = this.connectionGen;
    const ok =
      this.sink?.({
        op: "service.event",
        name,
        seq,
        body: Buffer.from(body).toString("base64"),
      }) ?? false;
    if (ok && this.connectionGen === gen)
      this.inFlight.set(`${name}/${seq}`, { epoch: this.epoch, sendNo: ++this.sendNo });
    return ok;
  }
}
