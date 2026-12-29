import {
  decodeLocalSessionReadReplyFrame,
  type LocalSessionReadReply,
  readLocalSessionReadBodyLength,
} from "@capybara-hq/plugin-sdk";

const HEADER = 4;
// One launch may have four outstanding reads. Never queue extra frames for later.
const MAX_REPLIES_PER_PUSH = 4;

type Receive = (reply: LocalSessionReadReply) => boolean;

/**
 * One reader per private reply lane. The caller owns deadlines, launch and
 * connection identity, ready negotiation and matching each reply to its request.
 * Enforce admission and rate limits across pushes. Each push is bounded to
 * four frames. Accept each frame synchronously. On false, retire only this lane. Call end()
 * on EOF, cancellation or replacement to release partial input and the receiver.
 */
export class SessionReadStream {
  private frame: Uint8Array = new Uint8Array(HEADER);
  private used = 0;
  private busy = false;
  private receive: Receive | undefined;

  constructor(
    private readonly maxBytes: number,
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
      let replies = 0;
      let offset = 0;
      while (offset < bytes.byteLength) {
        if (replies >= MAX_REPLIES_PER_PUSH) return this.fail();
        const count = Math.min(this.frame.byteLength - this.used, bytes.byteLength - offset);
        this.frame.set(bytes.subarray(offset, offset + count), this.used);
        this.used += count;
        offset += count;
        if (this.used < this.frame.byteLength) break;
        if (this.used === HEADER) {
          if (!this.beginBody()) return this.fail();
        } else {
          if (!this.deliver()) return this.fail();
          replies++;
        }
      }
      return true;
    } catch {
      return this.fail();
    } finally {
      this.busy = false;
    }
  }

  private beginBody(): boolean {
    const length = readLocalSessionReadBodyLength(this.frame, this.maxBytes);
    if (length === undefined) return false;
    const frame = new Uint8Array(HEADER + length);
    frame.set(this.frame);
    this.frame = frame;
    return true;
  }

  private deliver(): boolean {
    const reply = decodeLocalSessionReadReplyFrame(this.frame, this.maxBytes);
    if (!reply) return false;
    this.frame = new Uint8Array(HEADER);
    this.used = 0;
    return this.receive?.(reply) === true && this.receive !== undefined;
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
