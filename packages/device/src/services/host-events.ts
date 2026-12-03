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

/** The first wait of the resend timer; it doubles while events stay unacknowledged. */
export const SERVICE_EVENT_RESEND_MS = 5_000;
/** The longest wait of the resend timer. */
const RESEND_MAX_MS = 120_000;
/** Most events one timer pass resends (the next pass takes the rest). */
const RESEND_BATCH = 1_000;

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
 * {@link ack}) once the kernel stored it.
 *
 * Resends: a new connection ({@link setSink}) first gets everything kept, in seq order, and live
 * events wait (kept only) until that resend is done; while connected, a timer resends what stays
 * unacknowledged (a store that failed on a live connection), from {@link SERVICE_EVENT_RESEND_MS}
 * doubling to two minutes while events stay unacknowledged, back to the start once none is left.
 * The kernel stores each seq once.
 */
export class HostServiceEvents {
  private sink: ServiceEventSink | undefined;
  /** A connection's first resend is running: live events are kept, and sent by it. */
  private resending = false;
  /** An event was kept during the resend: it takes another pass. */
  private dirty = false;
  /** When each kept event was last sent on the current connection (`<name>/<seq>`). */
  private readonly sentAt = new Map<string, number>();
  /** The last seq given per service, once read from its record. */
  private readonly lastSeq = new Map<string, number>();
  /** Accepts per service, one at a time (the numbering). */
  private readonly accepting = new Map<string, Promise<void>>();
  private timer: NodeJS.Timeout | undefined;
  private readonly baseMs: number;
  private delayMs: number;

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
    this.sink = sink;
    this.sentAt.clear();
    clearTimeout(this.timer);
    this.timer = undefined;
    this.delayMs = this.baseMs;
    if (!sink) return;
    void this.resend()
      .catch((error) =>
        this.warn?.(`Cannot resend the kept host service events: ${(error as Error).message}`),
      )
      .finally(() => this.schedule());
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
    this.sentAt.delete(`${name}/${seq}`);
    await rm(join(this.root, name, fileOf(seq)), { force: true });
  }

  /**
   * The first resend of a connection: every kept event in seq order per service, again for the
   * events kept meanwhile, until a pass finds none new; live sends wait until it is done.
   */
  async resend(): Promise<void> {
    const start = Date.now();
    this.resending = true;
    try {
      do {
        this.dirty = false;
        await this.sendKept(start, Number.POSITIVE_INFINITY);
      } while (this.dirty && this.sink);
    } finally {
      this.resending = false;
    }
  }

  private schedule(): void {
    if (!this.sink) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.tick(), this.delayMs);
    this.timer.unref?.();
  }

  /** The timer: resends what was sent at least one wait ago and is still unacknowledged. */
  private async tick(): Promise<void> {
    if (!this.sink) return;
    try {
      const sent = this.resending
        ? 0
        : await this.sendKept(Date.now() - this.delayMs, RESEND_BATCH);
      this.delayMs = sent > 0 ? Math.min(this.delayMs * 2, RESEND_MAX_MS) : this.baseMs;
    } catch (error) {
      this.warn?.(`Cannot resend the kept host service events: ${(error as Error).message}`);
    }
    this.schedule();
  }

  /**
   * Sends the kept events not sent on this connection since `since` (ms), per service in seq
   * order, at most `max`; stops when the connection refuses one. Returns how many were sent.
   */
  private async sendKept(since: number, max: number): Promise<number> {
    let names: string[];
    try {
      names = (await readdir(this.root)).filter((n) => DEVICE_SERVICE_ID_RE.test(n)).sort();
    } catch {
      return 0;
    }
    let sent = 0;
    for (const name of names) {
      const files = (await readdir(join(this.root, name)).catch(() => [] as string[]))
        .filter((f) => EVENT_FILE_RE.test(f))
        .sort();
      for (const f of files) {
        if (sent >= max) return sent;
        const seq = Number(f);
        const at = this.sentAt.get(`${name}/${seq}`);
        if (at !== undefined && at >= since) continue;
        let body: Buffer;
        try {
          body = await readFile(join(this.root, name, f));
        } catch {
          continue; // acknowledged meanwhile
        }
        if (!this.send(name, seq, body)) return sent;
        sent++;
      }
    }
    return sent;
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
  private async lastSeqOf(name: string, dir: string, kept: string[]): Promise<number> {
    const known = this.lastSeq.get(name);
    if (known !== undefined) return known;
    let last = 0;
    try {
      const n = Number((await readFile(join(dir, SEQ_FILE), "utf8")).trim());
      if (Number.isSafeInteger(n) && n > 0) last = n;
    } catch {
      // no record yet
    }
    for (const f of kept) if (EVENT_FILE_RE.test(f)) last = Math.max(last, Number(f));
    this.lastSeq.set(name, last);
    return last;
  }

  /** Numbers and keeps the event, then sends it if connected (after a running resend). */
  private async accept(name: string, body: Uint8Array): Promise<void> {
    const dir = join(this.root, name);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const kept = await readdir(dir);
    const pending = kept.filter((f) => EVENT_FILE_RE.test(f)).length;
    if (pending >= MAX_PENDING_SERVICE_EVENTS) {
      // dropped before it is numbered: no hole in the seqs
      this.warn?.(
        `The host service ${name} has ${pending} events the deployment did not acknowledge; an event is dropped`,
      );
      return;
    }
    const seq = (await this.lastSeqOf(name, dir, kept)) + 1;
    const file = join(dir, fileOf(seq));
    // written whole, then renamed: a resend never reads half an event; the seq is recorded after,
    // and a lost record is recovered from the kept events
    const tmp = `${file}.tmp`;
    await writeFile(tmp, body, { mode: 0o600 });
    await rename(tmp, file);
    this.lastSeq.set(name, seq);
    await writeFile(join(dir, `${SEQ_FILE}.tmp`), `${seq}\n`, { mode: 0o600 });
    await rename(join(dir, `${SEQ_FILE}.tmp`), join(dir, SEQ_FILE));
    if (this.resending) {
      this.dirty = true;
      return;
    }
    this.send(name, seq, body);
  }

  private send(name: string, seq: number, body: Uint8Array): boolean {
    const ok =
      this.sink?.({
        op: "service.event",
        name,
        seq,
        body: Buffer.from(body).toString("base64"),
      }) ?? false;
    if (ok) this.sentAt.set(`${name}/${seq}`, Date.now());
    return ok;
  }
}
