import {
  decodeLocalSessionReadReplyFrame,
  type LocalSessionReadReply,
  readLocalSessionReadBodyLength,
} from "@capybara-hq/plugin-sdk";

const HEADER = 4;
// One launch may have four outstanding reads. Never queue extra frames for later.
const MAX_REPLIES_PER_PUSH = 4;

// One stale burst may precede the current connection after a handover.
const MAX_STALE_PER_PUSH = 8;
type Receive = (reply: LocalSessionReadReply, size: number) => boolean | "stale";

/**
 * One reader per private reply lane. The caller owns deadlines, launch and
 * connection identity, ready negotiation and matching each reply to its request.
 * Enforce admission and rate limits across pushes. Each push is bounded to
 * four live frames and a bounded stale burst. Accept each frame synchronously. On false, retire only this lane. Call end()
 * on EOF, cancellation or replacement to release partial input and the receiver.
 */
export class SessionReadStream {
  private frame: Uint8Array = new Uint8Array(HEADER);
  private used = 0;
  private frameLimit = 0;
  private busy = false;
  private receive: Receive | undefined;

  constructor(
    private readonly maxBytes: number | (() => number),
    receive: Receive,
  ) {
    this.receive = receive;
  }

  push(chunk: Uint8Array): boolean {
    if (!this.receive || this.busy) return this.fail();
    this.busy = true;
    try {
      if (!(chunk instanceof Uint8Array)) return this.fail();
      const bytes = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      return this.consume(bytes);
    } catch {
      return this.fail();
    } finally {
      this.busy = false;
    }
  }

  private consume(bytes: Uint8Array): boolean {
    let replies = 0;
    let stale = 0;
    let offset = 0;
    while (offset < bytes.byteLength) {
      if (replies >= MAX_REPLIES_PER_PUSH) return this.fail();
      // A replacement connection may have a smaller cap than an old partial frame.
      if (this.used === 0) this.frameLimit = this.limit();
      const count = Math.min(this.frame.byteLength - this.used, bytes.byteLength - offset);
      this.frame.set(bytes.subarray(offset, offset + count), this.used);
      this.used += count;
      offset += count;
      if (this.used < this.frame.byteLength) break;
      if (this.used === HEADER) {
        if (!this.beginBody()) return this.fail();
      } else {
        const accepted = this.deliver();
        if (!accepted) return this.fail();
        if (accepted === "stale") {
          if (++stale > MAX_STALE_PER_PUSH) return this.fail();
        } else replies++;
      }
    }
    return true;
  }

  private limit() {
    return typeof this.maxBytes === "function" ? this.maxBytes() : this.maxBytes;
  }

  private beginBody(): boolean {
    const length = readLocalSessionReadBodyLength(this.frame, this.frameLimit);
    if (length === undefined) return false;
    const frame = new Uint8Array(HEADER + length);
    frame.set(this.frame);
    this.frame = frame;
    return true;
  }

  private deliver(): boolean | "stale" {
    const reply = decodeLocalSessionReadReplyFrame(this.frame, this.frameLimit);
    if (!reply) return false;
    const size = this.frame.byteLength;
    this.frame = new Uint8Array(HEADER);
    this.used = 0;
    const accepted = this.receive?.(reply, size);
    return this.receive !== undefined && (accepted === true || accepted === "stale") && accepted;
  }

  end(): boolean {
    const complete = !!this.receive && !this.busy && this.used === 0;
    this.receive = undefined;
    this.frame = new Uint8Array(0);
    return complete;
  }

  private fail(): false {
    this.end();
    return false;
  }
}
