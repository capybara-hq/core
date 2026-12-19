import {
  type ExtensionContext,
  type ModelStreamEvent,
  NetDeniedError,
  type ObjectHead,
} from "@capybara-hq/plugin-sdk";
import { linkSignals } from "../../linked-signal.js";
import { idleTimeoutRefusal } from "../../net/idle-bound.js";
import { dialSocket, dialUpgrade } from "./child-net-handle.js";
import { ISOLATED_MODEL_UPLOAD_BYTES, ISOLATED_STREAM_CHUNK } from "./child-protocol.js";
import type { ModelFailure } from "./codecs/model-events.js";
import { IsolatedRpcError, RpcByteChunk } from "./rpc.js";
import { recordEncoder, type StreamLimits, type StreamWriter } from "./rpc-stream.js";

export type InvokeBroker = <T>(
  domain: string,
  method: string,
  args: unknown[],
  signal?: AbortSignal | null,
  bytes?: Uint8Array,
) => Promise<T>;

export function readStream(
  call: InvokeBroker,
  domain: "net" | "storage",
  handle: string,
  signal?: AbortSignal | null,
): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const part = await call<{ done: true } | RpcByteChunk>(domain, "read", [handle], signal);
        if (!(part instanceof RpcByteChunk)) {
          if (part?.done !== true) throw new Error("The broker returned invalid bytes");
          controller.close();
          return;
        }
        const { bytes, metadata } = part;
        if (
          (metadata as { done?: unknown } | null)?.done !== false ||
          bytes.byteLength === 0 ||
          bytes.byteLength > ISOLATED_STREAM_CHUNK
        )
          throw new Error("The broker exceeded the stream credit");
        controller.enqueue(bytes);
      },
      async cancel() {
        await call(domain, "close", [handle]).catch(() => {});
      },
    },
    { highWaterMark: 0 },
  );
}

interface NetReply {
  status: number;
  statusText: string;
  headers: [string, string][];
  stream?: string;
}

function checkRequestSize(total: number, allowUpload: boolean) {
  if (!allowUpload && total > ISOLATED_STREAM_CHUNK)
    throw new Error("The HTTP request body exceeds 64 KiB");
  if (total > ISOLATED_MODEL_UPLOAD_BYTES)
    throw new Error("The model request exceeds the upload budget");
}

// Skip encoding when the payload alone exceeds the limit. Headers, boundaries
// and line endings can add bytes, so the encoded stream still owns the final check.
function checkPayload(body: RequestInit["body"], allowUpload: boolean) {
  if (body instanceof Blob) checkRequestSize(body.size, allowUpload);
  if (body instanceof FormData) {
    let bytes = 0;
    for (const value of body.values()) {
      bytes += typeof value === "string" ? Buffer.byteLength(value) : value.size;
      checkRequestSize(bytes, allowUpload);
    }
  }
}

/** Keep one staging chunk and the current source read. Never pull past an outstanding write. */
async function requestBytes(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  call: InvokeBroker,
  allowUpload: boolean,
  multipart: boolean,
) {
  const reader = body.getReader();
  const abort = () => {
    // Node 24's native FormData encoder can enqueue after cancel() resolves.
    // Detach from this private pull stream without closing it under the pending
    // enqueue. No further reads are issued. Caller-provided streams need cancellation.
    if (multipart) {
      try {
        reader.releaseLock();
      } catch {
        // Some runtimes may refuse a pending read. Retry in finally once it settles.
      }
    } else void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", abort, { once: true });
  let id: string | undefined;
  let sent = 0;
  let used = 0;
  let buffer = Buffer.alloc(0);
  const flush = async () => {
    signal.throwIfAborted();
    await call("net", "chunk", [id, sent], signal, buffer.subarray(0, used));
    signal.throwIfAborted();
    sent += used;
    used = 0;
  };
  try {
    for (;;) {
      signal.throwIfAborted();
      const part = await reader.read();
      signal.throwIfAborted();
      if (part.done) break;
      const total = sent + used + part.value.byteLength;
      checkRequestSize(total, allowUpload);
      if (!id && total > ISOLATED_STREAM_CHUNK) {
        // Keep the invocation signal on open so a racing request cancellation can discard the ID.
        id = await call<string>("net", "upload", []);
        signal.throwIfAborted();
        if (used === ISOLATED_STREAM_CHUNK) await flush();
      }
      // Grow small inline bodies lazily. Once uploading, reuse a single full-sized chunk.
      const needed = Math.min(ISOLATED_STREAM_CHUNK, used + part.value.byteLength);
      if (buffer.length < needed) {
        const next = Buffer.alloc(
          Math.min(ISOLATED_STREAM_CHUNK, Math.max(needed, buffer.length * 2)),
        );
        buffer.copy(next, 0, 0, used);
        buffer = next;
      }
      for (let offset = 0; offset < part.value.byteLength; ) {
        const count = Math.min(buffer.length - used, part.value.byteLength - offset);
        buffer.set(part.value.subarray(offset, offset + count), used);
        used += count;
        offset += count;
        if (id && used === buffer.length) await flush();
      }
    }
    if (!id) return { body: buffer.toString("base64", 0, used) };
    if (used) await flush();
    return { upload: { id, size: sent } };
  } catch (error) {
    abort();
    if (id) await call("net", "discard", [id]).catch(() => {});
    if (multipart) signal.throwIfAborted();
    throw error;
  } finally {
    signal.removeEventListener("abort", abort);
    reader.releaseLock();
  }
}

export function childNet(
  call: InvokeBroker,
  currentSignal: () => AbortSignal,
  probeOnly: () => boolean,
  modelUpload: () => boolean = () => false,
): ExtensionContext["net"] {
  return {
    exchangeIdentity: (exchange) => call("net", "exchangeIdentity", [exchange], currentSignal()),
    deviceEngine: () => ({
      async fetch() {
        throw new NetDeniedError(
          "net.private_address",
          "device-engine",
          "Isolated extensions cannot use device Engines.",
        );
      },
      async upgrade() {
        throw new NetDeniedError(
          "egress.upgrade_isolated_unsupported",
          "device-engine",
          "Isolated extensions cannot use device Engines.",
        );
      },
    }),
    websocket: (url, opts) => dialSocket(call, currentSignal(), url, opts),
    upgrade: (url, opts) => dialUpgrade(call, currentSignal(), url, opts),
    probeIdentityPolicy: () => call("net", "probeIdentityPolicy", [], currentSignal()),
    async fetch(url, init, opts) {
      // The same rule as in-process (#2295): 0 (no idle bound) needs the request's own signal.
      const idleRefusal = idleTimeoutRefusal(opts?.idleTimeoutMs, init?.signal != null);
      if (idleRefusal !== undefined) throw new TypeError(idleRefusal);
      const active = currentSignal();
      const probe = probeOnly();
      const model = !probe && modelUpload();
      if (
        !probe &&
        init?.method?.toUpperCase() === "POST" &&
        !active.aborted &&
        !init.signal?.aborted
      )
        checkPayload(init.body, model);
      const request = new Request(url, init);
      // abort-any(short): roots are this invocation's linked signal and this Request's own signal
      const s = AbortSignal.any([active, request.signal]);
      if (probe) {
        if (
          request.method !== "HEAD" ||
          [...request.headers].length > 0 ||
          opts?.orgId !== undefined ||
          opts?.secretRef !== undefined
        ) {
          throw new Error("Setup checks may only make header-free HEAD probes");
        }
        const result = await call<{ status: number }>("net", "probe", [request.url], s);
        return new Response(null, { status: result.status });
      }
      const data = request.body
        ? await requestBytes(
            request.body,
            s,
            call,
            model && request.method === "POST",
            init?.body instanceof FormData,
          )
        : undefined;
      let response: NetReply;
      try {
        s.throwIfAborted();
        response = await call<NetReply>(
          "net",
          "fetch",
          [
            request.url,
            {
              method: request.method,
              headers: [...request.headers],
              redirect: request.redirect,
              ...data,
            },
            opts?.idleTimeoutMs === undefined
              ? opts
              : { ...opts, ...(init?.signal != null && { signalled: true }) },
          ],
          s,
        );
      } catch (error) {
        if (data?.upload) await call("net", "discard", [data.upload.id]).catch(() => {});
        throw error;
      }
      return new Response(
        response.stream === undefined ? null : readStream(call, "net", response.stream, s),
        {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
        },
      );
    },
  };
}

async function writeStream(
  call: InvokeBroker,
  handle: string,
  input: Uint8Array | ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): Promise<ObjectHead> {
  const send = async (chunk: Uint8Array) => {
    for (let at = 0; at < chunk.byteLength; at += ISOLATED_STREAM_CHUNK) {
      const bytes = chunk.subarray(at, at + ISOLATED_STREAM_CHUNK);
      await call("storage", "write", [handle], signal, bytes);
    }
  };
  try {
    if (input instanceof Uint8Array) {
      await send(input);
    } else {
      const reader = input.getReader();
      const abort = () => void reader.cancel().catch(() => {});
      signal?.addEventListener("abort", abort, { once: true });
      try {
        signal?.throwIfAborted();
        for (;;) {
          const part = await reader.read();
          if (part.done) break;
          await send(part.value);
        }
        signal?.throwIfAborted();
      } finally {
        signal?.removeEventListener("abort", abort);
        await reader.cancel().catch(() => {});
        reader.releaseLock();
      }
    }
    return await call("storage", "finishPut", [handle], signal);
  } catch (error) {
    await call("storage", "abortPut", [handle]).catch(() => {});
    throw error;
  }
}

export function childStorage(
  call: InvokeBroker,
  currentSignal: () => AbortSignal,
  deny: () => never,
): ExtensionContext["storage"] {
  return {
    async put(orgId, key, body, { signal, ...options }) {
      const active = currentSignal();
      // The extension's signal may be its ctx.signal, which lives as long as the lane: a linked
      // signal for this put, detached when it ends (linked-signal.ts).
      const link = signal ? linkSignals([active, signal]) : undefined;
      const s = link?.signal ?? active;
      try {
        const handle = await call<string>("storage", "openPut", [orgId, key, options], s);
        return await writeStream(call, handle, body, s);
      } finally {
        link?.dispose();
      }
    },
    async get(orgId, key, opts) {
      const { signal, ...options } = opts ?? {};
      const result = await call<{ head: ObjectHead; stream: string } | null>(
        "storage",
        "get",
        [orgId, key, options],
        signal,
      );
      return (
        result && { head: result.head, body: readStream(call, "storage", result.stream, signal) }
      );
    },
    head: (orgId, key) => call("storage", "head", [orgId, key]),
    delete: (orgId, key) => call("storage", "delete", [orgId, key]),
    deletePrefix: (orgId, prefix) => call("storage", "deletePrefix", [orgId, prefix]),
    list: (orgId, prefix, opts) => call("storage", "list", [orgId, prefix, opts]),
    presignGet: deny,
    presignPut: deny,
  };
}

/**
 * The model codec supplies its validated source and operation limits. Send a terminal
 * promptly but withhold the RPC reply until the iterator confirms EOF.
 */
export async function writeModelStream(
  source: AsyncIterable<ModelStreamEvent | ModelFailure>,
  writer: StreamWriter,
  signal: AbortSignal,
  limits: StreamLimits,
): Promise<void> {
  signal.throwIfAborted();
  const encode = recordEncoder(limits);
  const iterator = source[Symbol.asyncIterator]();
  let done = false;
  async function pump() {
    let first = true;
    let tool: string | undefined;
    let terminal = false;
    for (;;) {
      signal.throwIfAborted();
      const next = await iterator.next();
      signal.throwIfAborted();
      if (next.done) {
        done = true;
        if (!terminal) throw new IsolatedRpcError("invalid");
        return;
      }
      if (terminal) throw new IsolatedRpcError("invalid");
      const event = next.value;
      const start = event.type === "tool_call_start";
      const current = event.type === "tool_call_delta" || start ? event.id : undefined;
      terminal = event.type === "message_complete" || event.type === "model_error";
      if (start || terminal || current !== tool) writer.flush();
      await writer.append(encode(event));
      if (first || start || terminal) writer.flush();
      first = false;
      tool = current;
    }
  }
  // A provider may ignore the signal while blocked in next(). Do not retain a
  // separate abort listener or losing promise for each event.
  let abort!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  const running = pump();
  try {
    await Promise.race([running, cancelled]);
  } catch (error) {
    // A rejected read leaves the signal live. Stop the flush timer before return() can block.
    writer.dispose();
    throw error;
  } finally {
    signal.removeEventListener("abort", abort);
    // Hold the incoming slot through both next() and return(). A stuck provider
    // cannot admit another stream in its place or acknowledge cancellation early.
    if (!done)
      await Promise.allSettled([running, Promise.resolve().then(() => iterator.return?.())]);
  }
}
