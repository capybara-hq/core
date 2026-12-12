import {
  encodeFrame,
  IsolatedRpcError,
  RpcByteChunk,
  type RpcFrame,
  VERSION,
} from "../rpc-frame.js";

export const CODEC_CONTROL_BYTES = 256 * 1024;
export const CODEC_CREDIT_BYTES = 64 * 1024;

function validateChunkBytes(bytes: number): void {
  if (!Number.isSafeInteger(bytes) || bytes < 1 || bytes > CODEC_CREDIT_BYTES) {
    throw new IsolatedRpcError("invalid");
  }
}

function validatePayload(frame: RpcFrame): void {
  if ("payload" in frame && frame.payload instanceof RpcByteChunk) {
    validateChunkBytes(frame.payload.bytes.byteLength);
  }
}

/** Enforce the codec envelope limits while encoding the RPC body once. */
export function encodeCodecFrame(frame: RpcFrame, remainingBytes = CODEC_CONTROL_BYTES): Buffer {
  validatePayload(frame);
  return encodeFrame(frame, CODEC_CONTROL_BYTES, remainingBytes);
}

/** Check a producer's reply before handing it to the transport's shared serving lane. */
export function checkControlReply<T>(payload: T): T {
  encodeCodecFrame({ v: VERSION, id: Number.MAX_SAFE_INTEGER, t: "reply", payload });
  return payload;
}

/** Consume the length from the RPC header alongside the already-decoded frame. */
export function validateCodecFrame(frame: RpcFrame, bodyBytes: number): void {
  if (!Number.isSafeInteger(bodyBytes) || bodyBytes < 1 || bodyBytes > CODEC_CONTROL_BYTES) {
    throw new IsolatedRpcError("invalid");
  }
  validatePayload(frame);
}

/** Byte accounting for one direction of a codec stream. */
export class CodecCreditWindow {
  private available = 0;

  constructor(private remaining: number) {
    if (!Number.isSafeInteger(remaining) || remaining < 0) throw new IsolatedRpcError("invalid");
  }

  grant(bytes: number): void {
    if (!Number.isSafeInteger(bytes) || bytes < 1) throw new IsolatedRpcError("invalid");
    if (bytes > this.remaining - this.available) throw new IsolatedRpcError("overloaded");
    this.available += bytes;
  }

  consume(bytes: number): void {
    validateChunkBytes(bytes);
    if (bytes > this.available) throw new IsolatedRpcError("overloaded");
    this.available -= bytes;
    this.remaining -= bytes;
  }
}

/** Read an exact number of bytes from a pull-based invocation handle. */
export async function readBoundedBytes(
  size: number,
  pull: () => Promise<unknown>,
): Promise<Uint8Array> {
  const out = new Uint8Array(size);
  let offset = 0;
  for (;;) {
    const chunk = await pull();
    if (!(chunk instanceof RpcByteChunk)) {
      if (
        typeof chunk === "object" &&
        chunk !== null &&
        "done" in chunk &&
        chunk.done === true &&
        offset === size
      )
        return out;
      throw new IsolatedRpcError("invalid");
    }
    if (
      !chunk.bytes.byteLength ||
      chunk.bytes.byteLength > CODEC_CREDIT_BYTES ||
      offset + chunk.bytes.byteLength > size
    )
      throw new IsolatedRpcError("invalid");
    out.set(chunk.bytes, offset);
    offset += chunk.bytes.byteLength;
  }
}
