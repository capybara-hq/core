import type { Socket } from "node:net";
import { MessageReader } from "../pg-upstream.js";
import { MAX_MESSAGE, refusalError, Z } from "./wire.js";

export type BackendMode = "idle" | "prelude" | "borrowed" | "abandoned" | "closed";

/** Client connection callbacks invoked by a borrowed {@link Backend} or its pool. */
export interface BackendClient {
  fromBackend(type: number, raw: Buffer): void;
  backendReady(backend: Backend): void;
  backendLost(): void;
  fatal(error: Buffer): void;
}

/** Pool callback invoked when a {@link Backend} terminates or violates protocol. */
export interface BackendOwner {
  destroy(backend: Backend): void;
}

/** One upstream session of the login. */
export class Backend {
  mode: BackendMode = "idle";
  /** Sync and simple queries forwarded and not yet answered by ReadyForQuery. */
  outstanding = 0;
  status: "I" | "T" | "E" = "I";
  /**
   * Extended-protocol messages forwarded after the last Sync (a Flush batch): no ReadyForQuery
   * ends them, so the session cannot be rolled back to a clean point.
   */
  unsynced = false;
  /**
   * A cancel request on its way: the backend goes to no one else until PostgreSQL took it, or it
   * could cancel the next borrower's statement.
   */
  cancelling: Promise<void> | undefined;
  client: BackendClient | undefined;
  idleTimer: NodeJS.Timeout | undefined;
  /** Receives backend messages in the prelude and abandoned modes. */
  onMessage: ((type: number, body: Buffer, raw: Buffer) => void) | undefined;
  private readonly reader = new MessageReader(MAX_MESSAGE);

  constructor(
    readonly socket: Socket,
    readonly key: Buffer | undefined,
    private readonly pool: BackendOwner,
  ) {
    socket.on("data", (bytes: Buffer) => this.receive(bytes));
    socket.on("error", () => this.pool.destroy(this));
    socket.once("close", () => this.pool.destroy(this));
    socket.resume();
  }

  feed(bytes: Buffer): void {
    if (bytes.length > 0) this.receive(bytes);
  }

  private receive(bytes: Buffer): void {
    try {
      this.reader.push(bytes);
      for (let next = this.reader.next(); next; next = this.reader.next()) {
        this.dispatch(next.type, next.body, next.raw);
        if (this.mode === "closed") return;
      }
    } catch {
      this.pool.destroy(this);
    }
  }

  private dispatch(type: number, body: Buffer, raw: Buffer): void {
    const t = String.fromCharCode(type);
    // COPY is refused before it reaches a backend: a copy response means the scan was bypassed
    if (t === "G" || t === "H" || t === "W") {
      this.client?.fatal(refusalError("copy", "FATAL"));
      this.pool.destroy(this);
      return;
    }
    if (type === Z) this.status = String.fromCharCode(body[0] ?? 73) as "I" | "T" | "E";
    if (this.mode === "borrowed" && this.client) {
      this.client.fromBackend(type, raw);
      if (type === Z) {
        this.outstanding = Math.max(0, this.outstanding - 1);
        this.client.backendReady(this);
      }
      return;
    }
    if (this.onMessage) {
      this.onMessage(type, body, raw);
      return;
    }
    // idle: asynchronous notices and parameter changes only; anything else ends the session
    if (t !== "N" && t !== "S" && t !== "A") this.pool.destroy(this);
  }

  write(bytes: Buffer): boolean {
    return this.socket.write(bytes);
  }
}
