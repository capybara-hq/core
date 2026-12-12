import { mkdir, readdir, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import {
  DEVICE_SERVICE_EVENT_MAX_BODY,
  DEVICE_SERVICE_ID_RE,
  encodeServiceVerifiedFrame,
  HOST_SERVICE_VERIFY_LIMITS,
  parseServiceFrameFromService,
  type ServiceVerifyResult,
  type SignedApproval,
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

/** Closes the current connection so the program reconnects (and the events go again). */
export type ServiceEventRestart = () => void;

/**
 * Verifies a signed statement for the running host service `service` (spec §6.10): the machine's
 * signature checks, in the program process (`MachineSignatures.verifyForService`).
 */
export type HostVerifier = (
  service: string,
  approval: SignedApproval,
) => Promise<ServiceVerifyResult>;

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

/**
 * The wait of the resend timer: ten failed stores in a row are still resent well within the
 * kernel's five minutes before it skips a missing seq (`SERVICE_EVENTS_STALL_MS`).
 */
export const SERVICE_EVENT_RESEND_MS = 5_000;
/**
 * Most host service event frames the device has sent on one connection that the dial-in gateway
 * may still hold (not proven handled, see {@link HostServiceEvents}), across all services. The
 * gateway keeps at most `MAX_EVENTS_IN_FLIGHT` (32, `packages/kernel/src/dial-in/gateway.ts`)
 * event frames waiting for its provider (a host service event beyond it is dropped, other events
 * close the connection); with the frame being acknowledged (the provider acknowledges an event
 * while the gateway still counts it), host service events put at most this many plus one there. Ordinary sends and resends stop one short
 * of it (so at most `SERVICE_EVENT_WINDOW - 1` events are in flight); the last place is the single
 * probe. The rest of the cap is room for the device's other events (policy changes).
 */
export const SERVICE_EVENT_WINDOW = 16;
/**
 * How long a probe may stay unanswered before the connection is closed and opened again, so every
 * event not acknowledged goes again from the oldest. An unanswered probe means the provider failed
 * every store since (a deployment outage) or is stalled; the device cannot tell which, and a
 * reconnect recovers both. It doubles per such reconnect without an acknowledgement in between
 * (up to {@link SERVICE_EVENT_RESTART_MAX_MS}), so a long outage does not reconnect every minute.
 */
export const SERVICE_EVENT_RESTART_MS = 60_000;

/** Seconds in a row over the verify rate after which a service's event connection is closed. */
export const VERIFY_ABUSE_SECONDS = 5;
/** The longest wait before an unanswered probe closes the connection. */
const SERVICE_EVENT_RESTART_MAX_MS = 480_000;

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
 * Sending: at most `SERVICE_EVENT_WINDOW - 1` events are in flight on a connection, across all
 * services; the next one goes out only as an acknowledgement frees a place. Each service's events
 * go in seq order, oldest first, the services taking turns; a live event waits behind the kept
 * ones of its service. A new connection ({@link setSink}) starts again from the oldest kept
 * event.
 *
 * Proof: the gateway hands frames to the provider one at a time, in order, and the provider
 * acknowledges an event before it takes the next frame. So an acknowledgement proves every frame
 * sent before the acknowledged one was handled; it is credited to the earliest copy of the event
 * not yet proven (the conservative choice when two copies are out). A frame not proven may still
 * be in the gateway; there are never more than {@link SERVICE_EVENT_WINDOW} of them.
 *
 * Resends, by a timer every {@link SERVICE_EVENT_RESEND_MS}: every event in flight whose copies
 * are all proven handled had its store fail (the provider logs it and drops it) or its ack lost,
 * and is resent on the next pass, oldest first, without lengthening the wait (proof means the
 * provider is moving). When nothing was acknowledged during a whole wait and frames are still not
 * proven (a failed store with nothing after it, a whole window of failed stores, or a stalled
 * provider), one probe goes: the newest such event again, in the window's last place. Its ack,
 * whichever copy it answers, proves every other event in flight, and the next pass resends those
 * whose stores failed. One probe at a time: it ends when the probed event is acknowledged (any
 * copy) or proven handled. The wait never grows: every resend needs an ack first. The kernel
 * stores each seq once.
 *
 * A probe unanswered for {@link SERVICE_EVENT_RESTART_MS} with no acknowledgement at all meanwhile
 * (a deployment outage longer than a wait, or a stalled provider) closes the connection
 * ({@link ServiceEventRestart}); the next connection starts again from the oldest kept event, and
 * the gateway's queue of the old one is gone.
 *
 * The bound is the device's own discipline, not what keeps the connection open: the gateway drops
 * a host service event beyond its cap instead of closing (the event is kept here and goes again).
 * So a bound that slips does no harm: an ack of a frame from the previous connection, handled
 * after this one started, is credited to this connection's copy of the event and may prove
 * frames still waiting, which are then resent early; any excess is dropped and sent again later.
 */
export class HostServiceEvents {
  private sink: ServiceEventSink | undefined;
  /** The kept seqs per service, ascending, once read from disk ({@link index}). */
  private kept: Map<string, number[]> | undefined;
  private loading: Promise<Map<string, number[]>> | undefined;
  /**
   * The events in flight on this connection (`<name>/<seq>`, sent and not acknowledged), in the
   * order they were first sent, with the timer epoch of their last copy and the send numbers of
   * their copies; at most `SERVICE_EVENT_WINDOW - 1`.
   */
  private readonly inFlight = new Map<string, { epoch: number; copies: number[] }>();
  /** The frames sent on this connection not proven handled: send number to event key, ascending. */
  private readonly unproven = new Map<number, string>();
  /** The send number of this connection's last send. */
  private sendNo = 0;
  /** The highest send number acknowledged on this connection: every earlier frame was handled. */
  private ackedSendNo = 0;
  /** The probe while it is pending: its send number and event. */
  private probeSendNo: number | undefined;
  private probeKey: string | undefined;
  /** Closes the connection once a probe stays unanswered ({@link SERVICE_EVENT_RESTART_MS}). */
  private restartTimer: NodeJS.Timeout | undefined;
  private restartMs = SERVICE_EVENT_RESTART_MS;
  private restart: ServiceEventRestart | undefined;
  /** The timer epoch of the last acknowledgement: a wait is quiet when none came during it. */
  private ackEpoch = -1;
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
  private readonly resendMs: number;
  /** Incremented on every `setSink` so an in-flight pass for an older connection cannot interfere. */
  private connectionGen = 0;
  /** Incremented each time a resend wait is armed; a tick resends only events sent before its epoch. */
  private epoch = 0;
  /** A timer pass is running; a send meanwhile asks it to arm the next wait instead of racing it. */
  private ticking = false;
  /** A send happened while a timer pass was running and needs a wait armed after it. */
  private needsSchedule = false;

  /** Verifies a statement for a service (the machine's signature checks); none refuses all. */
  private readonly verifier: HostVerifier | undefined;
  /** The clock of the verify rate (a test seam). */
  private readonly now: () => number;
  /**
   * The verify attempts of each service in its current one-second window, for
   * {@link HOST_SERVICE_VERIFY_LIMITS}: a counter, so a flood costs nothing but the count.
   */
  private readonly rates = new Map<string, { since: number; count: number; reported: boolean }>();
  /** Reports a service over the verify rate (once per window): logged and sent for audit. */
  private readonly onRateLimited: ((service: string) => void) | undefined;

  constructor(
    private readonly root: string,
    private readonly warn?: (line: string) => void,
    opts: {
      resendMs?: number;
      verify?: HostVerifier;
      now?: () => number;
      onRateLimited?: (service: string) => void;
    } = {},
  ) {
    this.resendMs = opts.resendMs ?? SERVICE_EVENT_RESEND_MS;
    this.verifier = opts.verify;
    this.now = opts.now ?? Date.now;
    this.onRateLimited = opts.onRateLimited;
  }

  /**
   * The current connection's sender (undefined while disconnected); a new one gets the backlog.
   * `restart` closes that connection (without it, the events restart on the same one).
   */
  setSink(sink: ServiceEventSink | undefined, restart?: ServiceEventRestart): void {
    ++this.connectionGen;
    this.sink = sink;
    this.restart = restart;
    this.ticking = false;
    this.needsSchedule = false;
    this.inFlight.clear();
    this.unproven.clear();
    this.sendNo = 0;
    this.ackedSendNo = 0;
    this.clearProbe();
    this.ackEpoch = -1;
    this.refusedWarned.clear();
    clearTimeout(this.timer);
    this.timer = undefined;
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
    const key = `${name}/${seq}`;
    this.prove(key);
    // the probed event is stored, whichever copy was acknowledged: the probe is answered (its
    // frame stays counted until proven)
    if (key === this.probeKey) this.clearProbe();
    this.forget(kept, name, seq);
    // the deployment stores events again: the wait for a restart starts over at the first one
    this.restartMs = SERVICE_EVENT_RESTART_MS;
    if (this.restartTimer) this.armRestart();
    if (this.sink) this.ackEpoch = this.epoch;
    // a place in the window is free
    this.fill();
  }

  /**
   * Credits an acknowledgement to the earliest unproven copy of `key` sent on this connection:
   * that frame, and every one before it, was handled. None (the event was not sent on this
   * connection, or an extra ack): no proof.
   */
  private prove(key: string): void {
    let credited: number | undefined;
    for (const [no, k] of this.unproven) {
      if (k === key) {
        credited = no;
        break;
      }
    }
    if (credited === undefined) return;
    this.ackedSendNo = credited;
    for (const no of [...this.unproven.keys()]) {
      if (no > credited) break;
      this.unproven.delete(no);
    }
    if (this.probeSendNo !== undefined && !this.unproven.has(this.probeSendNo)) this.clearProbe();
  }

  /** No probe pending (and no restart waiting for one). */
  private clearProbe(): void {
    this.probeSendNo = undefined;
    this.probeKey = undefined;
    clearTimeout(this.restartTimer);
    this.restartTimer = undefined;
  }

  /** (Re)starts the wait after which a probe still unanswered closes the connection. */
  private armRestart(): void {
    const gen = this.connectionGen;
    clearTimeout(this.restartTimer);
    this.restartTimer = setTimeout(() => this.restartConnection(gen), this.restartMs);
    this.restartTimer.unref?.();
  }

  /** The probe stayed unanswered: the connection goes again, the next wait for it is longer. */
  private restartConnection(gen: number): void {
    this.restartTimer = undefined;
    if (this.connectionGen !== gen || !this.sink || this.probeSendNo === undefined) return;
    this.warn?.(
      `No host service event was acknowledged for ${Math.round(this.restartMs / 1000)} s; reconnecting to send them again`,
    );
    this.restartMs = Math.min(this.restartMs * 2, SERVICE_EVENT_RESTART_MAX_MS);
    if (this.restart) this.restart();
    else this.setSink(this.sink);
  }

  /** Room for one more ordinary send (the window's last place is the probe's). */
  private room(): boolean {
    return (
      this.inFlight.size < SERVICE_EVENT_WINDOW - 1 && this.unproven.size < SERVICE_EVENT_WINDOW - 1
    );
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
    while (this.connectionGen === gen && this.sink && this.room()) {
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
    this.timer = setTimeout(() => void this.tick(gen), this.resendMs);
    this.timer.unref?.();
  }

  /** The timer: resends what is proven failed, or one probe after a quiet wait; then fills. */
  private async tick(gen: number): Promise<void> {
    if (this.connectionGen !== gen || !this.sink) return;
    this.timer = undefined;
    this.ticking = true;
    this.needsSchedule = false;
    let pending = false;
    try {
      const epoch = this.epoch;
      const quiet = this.ackEpoch < epoch;
      const result = await this.resendProven(gen);
      if (this.connectionGen !== gen || !this.sink) return;
      if (result.sent === 0 && !result.refused && quiet) {
        await this.probe(gen, epoch);
        if (this.connectionGen !== gen || !this.sink) return;
      }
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

  /** Resends, oldest first, every event in flight whose copies are all proven handled. */
  private async resendProven(gen: number): Promise<{ sent: number; refused: boolean }> {
    let sent = 0;
    for (const [key, entry] of [...this.inFlight]) {
      if (this.connectionGen !== gen) return { sent, refused: false };
      if ((entry.copies.at(-1) ?? 0) >= this.ackedSendNo) continue;
      if (this.unproven.size >= SERVICE_EVENT_WINDOW - 1) break;
      const result = await this.resend(gen, key, entry);
      if (result === "refused") return { sent, refused: true };
      if (result === "sent") sent++;
    }
    return { sent, refused: false };
  }

  /**
   * After a quiet wait, resends the newest event in flight whose last copy is not proven and was
   * sent before the wait, in the window's last place; one probe at a time.
   */
  private async probe(gen: number, epoch: number): Promise<void> {
    if (this.probeSendNo !== undefined || this.unproven.size >= SERVICE_EVENT_WINDOW) return;
    let newest: [string, { epoch: number; copies: number[] }] | undefined;
    for (const [key, entry] of this.inFlight) {
      const last = entry.copies.at(-1) ?? 0;
      if (!this.unproven.has(last) || entry.epoch >= epoch) continue;
      if (!newest || last > (newest[1].copies.at(-1) ?? 0)) newest = [key, entry];
    }
    if (!newest) return;
    const result = await this.resend(gen, newest[0], newest[1]);
    if (result !== "sent") return;
    this.probeSendNo = this.sendNo;
    this.probeKey = newest[0];
    this.armRestart();
  }

  /** Sends `key` again if it is still in flight as `entry` (not acknowledged meanwhile). */
  private async resend(
    gen: number,
    key: string,
    entry: { epoch: number; copies: number[] },
  ): Promise<"sent" | "skipped" | "refused"> {
    const kept = await this.index();
    const slash = key.lastIndexOf("/");
    const name = key.slice(0, slash);
    const seq = Number(key.slice(slash + 1));
    const last = entry.copies.at(-1);
    let body: Buffer;
    try {
      body = await readFile(join(this.root, name, fileOf(seq)));
    } catch {
      this.forget(kept, name, seq); // acknowledged meanwhile, or gone
      return "skipped";
    }
    if (this.connectionGen !== gen) return "skipped";
    // acknowledged, or sent again, while it was read
    const now = this.inFlight.get(key);
    if (now !== entry || entry.copies.at(-1) !== last) return "skipped";
    return this.send(name, seq, body) ? "sent" : "refused";
  }

  private checkName(name: string): void {
    if (!DEVICE_SERVICE_ID_RE.test(name)) throw new RangeError(`Invalid service id ${name}`);
  }

  /** Reads one connection's frames in order; a malformed one ends the connection. */
  private serve(name: string, conn: Socket): void {
    let buf = Buffer.alloc(0);
    const send = verifiedWriter(conn);
    // this connection's run of seconds over the verify rate
    const abuse: { lastOver: number | undefined; streak: number } = {
      lastOver: undefined,
      streak: 0,
    };
    conn.on("error", () => {});
    conn.on("data", (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      while (!conn.destroyed && buf.byteLength >= 4) {
        const total = 4 + buf.readUInt32BE(0);
        if (total > MAX_FRAME_BYTES) {
          this.warn?.(`The host service ${name} wrote an event frame that is too large; closed`);
          conn.destroy();
          return;
        }
        if (buf.byteLength < total) break;
        const raw = new Uint8Array(buf.subarray(0, total));
        const frame = parseServiceFrameFromService(raw);
        buf = buf.subarray(total);
        if (!frame) {
          // a verification request the SDK cannot read (a malformed approval, past the limits) is
          // answered malformed under its id; anything else ends the connection
          const id = verifyRequestId(raw);
          if (id !== undefined) {
            // counted against the rate too: a flood of malformed requests is one as well
            this.answer(name, send, id, this.verifyFor(name, conn, abuse, undefined));
            continue;
          }
          this.warn?.(`The host service ${name} wrote a malformed event frame; closed`);
          conn.destroy();
          return;
        }
        if ("op" in frame) {
          this.answer(name, send, frame.id, this.verifyFor(name, conn, abuse, frame.approval));
          continue;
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

  /**
   * The verdict on one `verify` of `name` on `conn`: past {@link HOST_SERVICE_VERIFY_LIMITS}
   * `verifiesPerSecond` attempts of this service in the current second, `rate_limited` without a
   * check (reported once per second; a connection over the rate {@link VERIFY_ABUSE_SECONDS}
   * seconds in a row is closed); otherwise the machine's checks (none configured: refused).
   */
  private verifyFor(
    name: string,
    conn: Socket,
    abuse: { lastOver: number | undefined; streak: number },
    /** The approval to verify; undefined for a request the SDK could not read (malformed). */
    approval: SignedApproval | undefined,
  ): Promise<ServiceVerifyResult> {
    const now = this.now();
    let rate = this.rates.get(name);
    if (!rate || now - rate.since >= 1000) {
      rate = { since: now, count: 0, reported: false };
      this.rates.set(name, rate);
    }
    rate.count++;
    if (rate.count > HOST_SERVICE_VERIFY_LIMITS.verifiesPerSecond) {
      if (!rate.reported) {
        rate.reported = true;
        this.warn?.(`The host service ${name} asks to verify more than it may; refused for now`);
        try {
          this.onRateLimited?.(name);
        } catch {
          // a report never changes the refusal
        }
      }
      if (abuse.lastOver !== rate.since) {
        // another second over the rate: consecutive when the last one ended just before
        abuse.streak =
          abuse.lastOver !== undefined && rate.since - abuse.lastOver < 2000 ? abuse.streak + 1 : 1;
        abuse.lastOver = rate.since;
        if (abuse.streak >= VERIFY_ABUSE_SECONDS) {
          this.warn?.(
            `The host service ${name} asked to verify past the rate ${abuse.streak} seconds in a row; its event connection is closed`,
          );
          conn.destroy();
        }
      }
      return Promise.resolve({ valid: false, reason: "rate_limited" });
    }
    if (approval === undefined) return Promise.resolve({ valid: false, reason: "malformed" });
    if (!this.verifier) return Promise.resolve({ valid: false, reason: "unknown_key" });
    return this.verifier(name, approval);
  }

  /**
   * Writes the `verified` answer to `id` once `result` settles (failures: malformed).
   * Backpressure: while the service does not read its answers, its connection is not read either.
   */
  private answer(
    name: string,
    send: (frame: Uint8Array) => void,
    id: string,
    result: Promise<ServiceVerifyResult>,
  ): void {
    void result
      .catch((error: unknown): ServiceVerifyResult => {
        this.warn?.(`Verifying a statement for ${name} failed: ${(error as Error).message}`);
        return { valid: false, reason: "malformed" };
      })
      .then((r) => {
        let frame: Uint8Array;
        try {
          frame = encodeServiceVerifiedFrame({ op: "verified", id, result: r });
        } catch {
          // claims the frame cannot carry (an id of another shape): refused, never half-sent
          frame = encodeServiceVerifiedFrame({
            op: "verified",
            id,
            result: { valid: false, reason: "malformed" },
          });
        }
        send(frame);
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
    if (ok && this.connectionGen === gen) {
      const key = `${name}/${seq}`;
      const no = ++this.sendNo;
      this.unproven.set(no, key);
      const entry = this.inFlight.get(key);
      if (entry) {
        entry.epoch = this.epoch;
        entry.copies.push(no);
      } else this.inFlight.set(key, { epoch: this.epoch, copies: [no] });
    }
    return ok;
  }
}

/**
 * The id of a `verify` request the SDK refused to read (`{ op: "verify", id, … }` with a valid
 * id), so it can be answered `malformed`; undefined for anything else.
 */
function verifyRequestId(frame: Uint8Array): string | undefined {
  try {
    const msg = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(frame.subarray(4)));
    if (typeof msg !== "object" || msg === null || Array.isArray(msg)) return undefined;
    const { op, id } = msg as { op?: unknown; id?: unknown };
    return op === "verify" && typeof id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(id)
      ? id
      : undefined;
  } catch {
    return undefined;
  }
}

/** Already decoded requests may finish while reads are paused. Only drain restarts writes. */
function verifiedWriter(conn: Socket) {
  const pending: Uint8Array[] = [];
  let blocked = false;
  function flush() {
    while (!conn.destroyed && pending.length) {
      const frame = pending.shift();
      if (frame && !conn.write(frame)) {
        blocked = true;
        conn.pause();
        conn.once("drain", () => {
          blocked = false;
          flush();
          if (!blocked && !conn.destroyed) conn.resume();
        });
        return;
      }
    }
  }
  return (frame: Uint8Array) => {
    if (conn.destroyed) return;
    pending.push(frame);
    if (!blocked) flush();
  };
}
