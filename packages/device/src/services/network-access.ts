import { randomUUID } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
} from "node:fs";
import { join } from "node:path";
import {
  parseServiceNetworkAccess,
  parseServiceNetworkAccessAck,
  type ServiceNetworkAccess,
  type ServiceNetworkAccessAck,
} from "@capybara-hq/plugin-sdk";
import { writePrivate } from "../state.js";

export type AccessIdentity = Omit<ServiceNetworkAccess, "type" | "operationId">;
export interface AccessReservation {
  connected(): void;
  cancel(): void;
}
type Sink = (body: ServiceNetworkAccess) => boolean;
const DAY = 86400000;
interface Row {
  body: ServiceNetworkAccess;
  created: number;
  until: number;
  retry: number;
  notified: boolean;
  sent: boolean;
}

function syncDir(dir: string) {
  const fd = openSync(dir, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** One supervisor owns the private spool. Only an atomic transition from reserved
 * to connected makes a report deliverable. Ambiguous crash remnants and expired
 * evidence stay visible and charged against capacity until operator recovery. */
export class NetworkAccessQueue {
  private readonly rows = new Map<string, Row>();
  private used = 0;
  private loaded = false;
  private sink: Sink | undefined;
  private timer: NodeJS.Timeout | undefined;
  constructor(
    private readonly dir: string,
    private readonly epoch: () => string,
    private readonly warn: (message: string) => void,
    private readonly capacity = 4096,
  ) {}
  private file(id: string) {
    return join(this.dir, `${id}.connected`);
  }
  private add(body: ServiceNetworkAccess, created: number) {
    this.rows.set(body.operationId, {
      body,
      created,
      until: performance.now() + DAY - (Date.now() - created),
      retry: 0,
      notified: false,
      sent: false,
    });
  }
  private load() {
    if (this.loaded) return;
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    syncDir(join(this.dir, ".."));
    const files = readdirSync(this.dir);
    if (files.length > this.capacity) throw Error("Browser audit spool over capacity");
    this.used = files.length;
    for (const name of files) {
      try {
        if (!name.endsWith(".connected")) throw Error();
        const file = join(this.dir, name);
        const { body, created } = JSON.parse(readFileSync(file, "utf8"));
        const access = parseServiceNetworkAccess(body);
        if (file !== this.file(access.operationId) || !Number.isSafeInteger(created) || created < 1)
          throw Error();
        this.add(access, created);
      } catch {
        this.warn("Incomplete Browser audit reservation or damaged record retained for recovery");
      }
    }
    this.loaded = true;
  }
  reserve(identity: AccessIdentity): AccessReservation {
    this.load();
    if (this.used >= this.capacity || identity.epoch !== this.epoch())
      throw Error("Browser audit unavailable");
    const body = parseServiceNetworkAccess({
      ...identity,
      type: "service.network.access",
      operationId: randomUUID(),
    });
    const file = join(this.dir, `${body.operationId}.reserved`);
    const created = Date.now();
    writePrivate(file, JSON.stringify({ body, created }));
    this.used++;
    syncDir(this.dir);
    let pending = true;
    return {
      cancel: () => {
        if (!pending) return;
        pending = false;
        try {
          unlinkSync(file);
          this.used--;
        } catch {
          this.warn("Failed Browser dial reservation retained for recovery");
        }
      },
      connected: () => {
        if (!pending) throw Error("Browser audit reservation closed");
        pending = false;
        try {
          renameSync(file, this.file(body.operationId));
          syncDir(this.dir);
        } catch {
          this.warn("Could not persist Browser connection evidence; access closed");
          throw Error("Browser audit unavailable");
        }
        this.add(body, created);
        this.schedule();
      },
    };
  }
  attach(sink: Sink) {
    this.sink = sink;
    try {
      this.load();
    } catch {
      this.warn("Browser audit spool unavailable; private access closed");
      return;
    }
    for (const row of this.rows.values()) {
      row.retry = 0;
      row.sent = false;
    }
    this.schedule();
  }
  detach(sink: Sink) {
    if (sink !== this.sink) return;
    this.sink = undefined;
    clearTimeout(this.timer);
    this.timer = undefined;
  }
  ack(sink: Sink, ack: ServiceNetworkAccessAck) {
    const row = this.rows.get(ack.operationId);
    if (!row || this.sink !== sink || !row.sent) return;
    try {
      parseServiceNetworkAccessAck(ack, row.body);
      if (this.epoch() !== row.body.epoch) return;
      unlinkSync(this.file(ack.operationId));
      this.rows.delete(ack.operationId);
      this.used--;
    } catch {
      this.warn("Unmatched or unrecordable Browser audit receipt; evidence retained");
    }
  }
  // Pace replay separately from control traffic. A failed send is never a receipt.
  private schedule() {
    if (!this.sink || this.timer || !this.rows.size) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      let budget = 32;
      const now = performance.now();
      let active = false;
      try {
        const epoch = this.epoch();
        for (const row of this.rows.values()) {
          if (row.notified) continue;
          if (
            row.body.epoch !== epoch ||
            Date.now() < row.created ||
            Date.now() - row.created >= DAY ||
            now >= row.until
          ) {
            row.notified = true;
            this.warn(
              "Expired or previous enrollment Browser audit evidence retained for recovery",
            );
            continue;
          }
          active = true;
          if (row.retry > now) continue;
          row.retry = now + 30000;
          // Move attempts to the back so retries cannot starve the tail of a full spool.
          this.rows.delete(row.body.operationId);
          this.rows.set(row.body.operationId, row);
          if (this.sink?.(row.body)) row.sent = true;
          if (!--budget) break;
        }
      } catch {
        active = true;
        this.warn("Browser audit delivery unavailable; evidence retained");
      }
      if (active) this.schedule();
    }, 250).unref();
  }
}
