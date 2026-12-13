import { ISOLATED_MODEL_UPLOAD_BYTES, ISOLATED_STREAM_CHUNK } from "./child-protocol.js";
import type { CodecInvocation, CodecScope, CodecSinkBudget } from "./codecs/index.js";
import { IsolatedRpcError } from "./rpc-frame.js";

function refuse(): never {
  throw new IsolatedRpcError("refused");
}

/**
 * A single vendor request body, reserved before allocation. The host supplies both the
 * operation budget and the shared replica budget. Acknowledging a chunk credits the next.
 */
export class ModelUpload {
  private body: Uint8Array<ArrayBuffer> | undefined;
  private offset = 0;
  private readonly id: string;
  constructor(
    private readonly codec: CodecInvocation<unknown, unknown>,
    private readonly budget: CodecSinkBudget,
    limit: number,
    size: unknown,
  ) {
    if (
      !Number.isSafeInteger(limit) ||
      typeof size !== "number" ||
      !Number.isSafeInteger(size) ||
      size <= ISOLATED_STREAM_CHUNK ||
      size > Math.min(limit, ISOLATED_MODEL_UPLOAD_BYTES)
    )
      refuse();
    if (!budget.reserve(size)) throw new IsolatedRpcError("overloaded");
    try {
      this.body = new Uint8Array(size);
      this.id = codec.issueHandle(this);
      codec.signal.addEventListener("abort", this.release, { once: true });
    } catch (error) {
      budget.release(size);
      throw error;
    }
  }
  get handle() {
    return this.id;
  }

  private active(id: unknown, requester: CodecScope) {
    if (id !== this.id || !this.body || this.codec.resolveHandle(this.id, requester) !== this)
      return refuse();
    return this.body;
  }

  private readonly release = () => {
    this.codec.signal.removeEventListener("abort", this.release);
    if (this.body) this.budget.release(this.body.byteLength);
    this.body = undefined;
  };

  discard(id: unknown, requester: CodecScope) {
    this.active(id, requester);
    this.codec.releaseHandle(this.id, requester);
    this.release();
  }

  write(id: unknown, requester: CodecScope, offset: unknown, chunk: unknown) {
    const body = this.active(id, requester);
    if (
      offset !== this.offset ||
      !(chunk instanceof Uint8Array) ||
      chunk.byteLength === 0 ||
      chunk.byteLength !== Math.min(ISOLATED_STREAM_CHUNK, body.byteLength - this.offset)
    ) {
      this.discard(id, requester);
      return refuse();
    }
    body.set(chunk, this.offset);
    this.offset += chunk.byteLength;
  }

  take(id: string, requester: CodecScope) {
    const body = this.active(id, requester);
    if (this.offset !== body.byteLength) {
      this.discard(id, requester);
      return refuse();
    }
    if (!this.codec.releaseHandle(this.id, requester)) return refuse();
    // From here the fetch owns the reservation until it settles, even during cancellation.
    this.codec.signal.removeEventListener("abort", this.release);
    return { body, release: this.release };
  }
}
