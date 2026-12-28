import { randomUUID } from "node:crypto";
import type { Invocation } from "../lanes.js";
import type { IsolationObserver, StreamKind } from "../metrics.js";
import { NetHandle } from "../net-handle.js";
import { RpcByteChunk } from "../rpc.js";
import { CHUNK_BYTES, callLabels, refuse, STREAMS_PER_CALL, string } from "./primitives.js";
import type { Reader } from "./types.js";

export class Handles {
  private readonly owners = new WeakMap<Invocation, Map<string, unknown>>();

  constructor(private readonly observer?: IsolationObserver | undefined) {}

  /** `stream`: the kind of byte stream the handle is, for the open streams gauge. */
  add<T>(
    scope: Invocation,
    value: T,
    release: () => Promise<unknown> | undefined,
    stream?: StreamKind,
  ): string {
    let close = release;
    if (stream && this.observer) {
      const observer = this.observer;
      const labels = callLabels(scope);
      let open = true;
      observer.streamOpened(labels, stream);
      close = () => {
        if (open) {
          open = false;
          observer.streamClosed(labels, stream);
        }
        return release();
      };
    }
    let entries = this.owners.get(scope);
    if (!entries) {
      entries = new Map();
      this.owners.set(scope, entries);
    }
    if (scope.signal?.aborted || entries.size >= STREAMS_PER_CALL) {
      void Promise.resolve()
        .then(close)
        .catch(() => {});
      return refuse();
    }
    const id = randomUUID();
    entries.set(id, { value, close });
    scope.cleanup?.add(close);
    return id;
  }

  get<T>(scope: Invocation, id: unknown): T {
    const entry = this.owners.get(scope)?.get(string(id)) as { value: T } | undefined;
    if (!entry) return refuse();
    return entry.value;
  }

  async close(scope: Invocation, id: unknown): Promise<void> {
    const key = string(id);
    const entries = this.owners.get(scope);
    const entry = entries?.get(key) as { close: () => Promise<unknown> | undefined } | undefined;
    if (!entry) return;
    entries?.delete(key);
    scope.cleanup?.delete(entry.close);
    await entry.close();
  }
}

export function openReader(
  readers: Handles,
  scope: Invocation,
  body: ReadableStream<Uint8Array>,
  kind: "net" | "storage",
  lifetime?: AbortSignal,
  released?: () => void,
): string {
  const reader = body.getReader();
  return readers.add<Reader>(
    scope,
    { reader, reading: false, lifetime },
    () => {
      released?.();
      return reader.cancel();
    },
    kind,
  );
}

export function createStreamReader(
  readers: Handles,
  observer: IsolationObserver | undefined,
  kind: "net" | "storage" | "models",
): (args: unknown[], _org: string | undefined, scope: Invocation) => Promise<unknown> {
  return async ([id], _org, scope) => {
    const stream = readers.get<Reader>(scope, id);
    if (stream instanceof NetHandle || stream.reading || stream.lifetime?.aborted) {
      return refuse();
    }
    stream.reading = true;
    try {
      if (stream.remainder === undefined) {
        const next = await stream.reader.read();
        if (stream.lifetime?.aborted) return refuse();
        if (next.done) {
          await readers.close(scope, id);
          return { done: true };
        }
        stream.remainder = next.value;
      }
      const chunk = stream.remainder.subarray(0, CHUNK_BYTES);
      stream.remainder =
        stream.remainder.length > CHUNK_BYTES ? stream.remainder.subarray(CHUNK_BYTES) : undefined;
      observer?.streamFrame(callLabels(scope), kind);
      // HTTP ingress was counted before decompression. RPC copies only consume stream frames.
      return new RpcByteChunk({ done: false }, chunk);
    } finally {
      stream.reading = false;
    }
  };
}

export function getNetHandle(readers: Handles, scope: Invocation, id: unknown): NetHandle {
  const value = readers.get<unknown>(scope, id);
  return value instanceof NetHandle ? value : refuse();
}
