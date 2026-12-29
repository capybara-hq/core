import { IsolatedRpcError, STREAM_FRAME_BYTES } from "./rpc-frame.js";
import { STREAM_WINDOW_BYTES, STREAM_WINDOW_EVENTS, StreamWriter } from "./rpc-stream.js";

/** The two endpoints live in the host. Only the orchestration step runs in the child. */
export function storageStream(
  source: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  expected: number | undefined,
  ceiling: number,
  frame: () => void,
  cancel: () => void,
  inputFailed?: () => void,
) {
  const stop = new AbortController();
  const reader = source.getReader();
  let total = 0,
    bytes = 0,
    events = 0,
    returnedBytes = 0,
    returnedEvents = 0;
  let ended = false,
    waiting = false,
    settled = false;
  let resolve!: () => void, reject!: (reason: unknown) => void;
  const done = new Promise<void>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  // A backend can reject before consuming the body.
  void done.catch(() => {});
  const pending: Uint8Array[] = [];
  let sink!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>(
    {
      start(c) {
        sink = c;
      },
      pull() {
        waiting = true;
        drain();
      },
      cancel() {
        fail();
        cancel();
      },
    },
    { highWaterMark: 0 },
  );
  const writer = new StreamWriter(stop, (chunk) => {
    pending.push(chunk.bytes);
    frame();
    drain();
  });
  function finish() {
    settled = true;
    signal.removeEventListener("abort", fail);
    writer.dispose();
    pending.length = 0;
  }
  function fail() {
    if (settled) return;
    finish();
    const error = new IsolatedRpcError("failed");
    stop.abort(error);
    void reader.cancel(error).catch(() => {});
    sink.error(error);
    reject(error);
  }
  function drain() {
    if (settled) return;
    if (waiting && pending.length) {
      const chunk = pending.shift() as Uint8Array;
      waiting = false;
      bytes += chunk.length;
      events++;
      sink.enqueue(chunk);
      if (
        bytes - returnedBytes >= STREAM_WINDOW_BYTES / 2 ||
        events - returnedEvents >= STREAM_WINDOW_EVENTS / 2
      ) {
        writer.credit(bytes, events);
        returnedBytes = bytes;
        returnedEvents = events;
      }
    }
    if (ended && !pending.length) {
      finish();
      sink.close();
      resolve();
    }
  }
  async function assertStreamEof() {
    for (;;) {
      const tail = await reader.read();
      if (tail.done) break;
      if (!(tail.value instanceof Uint8Array) || tail.value.length)
        throw new IsolatedRpcError("invalid");
    }
  }
  async function writeChunkFrames(chunk: Uint8Array) {
    for (let offset = 0; offset < chunk.length; offset += STREAM_FRAME_BYTES)
      await writer.binary(chunk.subarray(offset, offset + STREAM_FRAME_BYTES));
  }
  async function pump() {
    signal.addEventListener("abort", fail, { once: true });
    try {
      signal.throwIfAborted();
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        const chunk = next.value;
        if (!(chunk instanceof Uint8Array)) throw new IsolatedRpcError("invalid");
        total += chunk.byteLength;
        if (total > ceiling || (expected !== undefined && total > expected))
          throw new IsolatedRpcError("invalid");
        // Hold the final declared bytes until EOF. A longer body must never commit.
        if (total === expected) await assertStreamEof();
        await writeChunkFrames(chunk);
        if (total === expected) break;
      }
      if (expected !== undefined && total !== expected) throw new IsolatedRpcError("invalid");
      writer.finish();
      ended = true;
      drain();
    } catch {
      if (!settled) inputFailed?.();
      fail();
    } finally {
      reader.releaseLock();
    }
  }
  void pump();
  return {
    stream,
    done,
    fail,
    get size() {
      return total;
    },
  };
}

/** One source reader and at most one bounded part plus the rolling credit window. */
export class MultipartSource {
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private pending: Uint8Array | undefined;
  ended = false;
  constructor(stream: ReadableStream<Uint8Array>) {
    this.reader = stream.getReader();
  }
  async next() {
    const buffer = Buffer.allocUnsafe(PART_SIZE);
    let size = 0;
    while (size < PART_SIZE) {
      if (!this.pending) {
        const chunk = await this.reader.read();
        if (chunk.done) {
          this.ended = true;
          this.reader.releaseLock();
          break;
        }
        this.pending = chunk.value;
      }
      const take = Math.min(this.pending.length, PART_SIZE - size);
      buffer.set(this.pending.subarray(0, take), size);
      size += take;
      this.pending = this.pending.length === take ? undefined : this.pending.subarray(take);
    }
    return buffer.subarray(0, size);
  }
}
export const PART_SIZE = 5 * 1024 * 1024;
export const MAX_PARTS = 10000;
