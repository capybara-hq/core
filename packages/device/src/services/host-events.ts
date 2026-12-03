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

/**
 * The events of host services (local agents spec, Part 1): each host service gets a unix socket
 * ({@link listen}, named to it by `CAPYBARA_SERVICE_EVENT_SOCKET`) and writes event frames to it
 * (`encodeServiceEventFrame`). Each frame is kept in `<root>/<service id>/<seq>` (this program's
 * own directory, `<device dir>/svc-host-events`) before it is relayed as `{ op: "service.event",
 * name, seq, body }`, and is deleted only when the provider acknowledges it (`service.event.ack`,
 * {@link ack}) once the kernel stored it. Every new connection to the deployment resends what is
 * kept ({@link setSink}), so an event written while disconnected, or lost with a connection,
 * reaches the deployment later; the kernel stores each seq once.
 */
export class HostServiceEvents {
  private sink: ServiceEventSink | undefined;

  constructor(
    private readonly root: string,
    private readonly warn?: (line: string) => void,
  ) {}

  /** The current connection's sender (undefined while disconnected); a new one gets the backlog. */
  setSink(sink: ServiceEventSink | undefined): void {
    this.sink = sink;
    if (sink)
      void this.resend().catch((error) =>
        this.warn?.(`Cannot resend the kept host service events: ${(error as Error).message}`),
      );
  }

  /** Drops `sink` if it is still the current sender (its connection closed). */
  clearSink(sink: ServiceEventSink): void {
    if (this.sink === sink) this.sink = undefined;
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
    await rm(join(this.root, name, fileOf(seq)), { force: true });
  }

  /** Sends every kept event, per service in seq order; stops when the connection is gone. */
  async resend(): Promise<void> {
    let names: string[];
    try {
      names = (await readdir(this.root)).filter((n) => DEVICE_SERVICE_ID_RE.test(n)).sort();
    } catch {
      return;
    }
    for (const name of names) {
      const files = (await readdir(join(this.root, name)).catch(() => [] as string[]))
        .filter((f) => /^\d{16}$/.test(f))
        .sort();
      for (const f of files) {
        let body: Buffer;
        try {
          body = await readFile(join(this.root, name, f));
        } catch {
          continue; // acknowledged meanwhile
        }
        if (!this.send(name, Number(f), body)) return;
      }
    }
  }

  private checkName(name: string): void {
    if (!DEVICE_SERVICE_ID_RE.test(name)) throw new RangeError(`Invalid service id ${name}`);
  }

  /** Reads one connection's frames in order; a malformed one ends the connection. */
  private serve(name: string, conn: Socket): void {
    let buf = Buffer.alloc(0);
    let chain = Promise.resolve();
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
        chain = chain
          .then(() => this.accept(name, frame.seq, frame.body))
          .catch((error) =>
            this.warn?.(`Cannot keep an event of ${name}: ${(error as Error).message}`),
          );
      }
    });
  }

  /** Keeps the event (the first copy of a seq wins), then sends it if connected. */
  private async accept(name: string, seq: number, body: Uint8Array): Promise<void> {
    const dir = join(this.root, name);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, fileOf(seq));
    const kept = await readdir(dir);
    if (kept.includes(fileOf(seq))) return; // already kept: sent then, resent on reconnect
    if (kept.length >= MAX_PENDING_SERVICE_EVENTS) {
      this.warn?.(
        `The host service ${name} has ${kept.length} events the deployment did not acknowledge; event ${seq} is dropped`,
      );
      return;
    }
    // written whole, then renamed: a resend never reads half an event
    const tmp = `${file}.tmp`;
    await writeFile(tmp, body, { mode: 0o600 });
    await rename(tmp, file);
    this.send(name, seq, body);
  }

  private send(name: string, seq: number, body: Uint8Array): boolean {
    return (
      this.sink?.({
        op: "service.event",
        name,
        seq,
        body: Buffer.from(body).toString("base64"),
      }) ?? false
    );
  }
}
