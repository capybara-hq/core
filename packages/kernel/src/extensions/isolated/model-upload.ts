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
  ) {
    // Unknown wire length. Reserve the whole trusted allowance before accepting any chunk.
    const size = Math.min(limit, ISOLATED_MODEL_UPLOAD_BYTES);
    if (!Number.isSafeInteger(limit) || size <= ISOLATED_STREAM_CHUNK) refuse();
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
      chunk.byteLength > ISOLATED_STREAM_CHUNK ||
      (this.offset === 0 && chunk.byteLength !== ISOLATED_STREAM_CHUNK) ||
      this.offset % ISOLATED_STREAM_CHUNK !== 0 ||
      this.offset + chunk.byteLength > body.byteLength
    ) {
      this.discard(id, requester);
      return refuse();
    }
    body.set(chunk, this.offset);
    this.offset += chunk.byteLength;
  }

  take(id: string, requester: CodecScope, size: number) {
    const body = this.active(id, requester);
    if (this.offset <= ISOLATED_STREAM_CHUNK || this.offset !== size) {
      this.discard(id, requester);
      return refuse();
    }
    if (!this.codec.releaseHandle(this.id, requester)) return refuse();
    // From here the fetch owns the reservation until it settles, even during cancellation.
    this.codec.signal.removeEventListener("abort", this.release);
    return { body: body.subarray(0, this.offset), release: this.release };
  }
}
