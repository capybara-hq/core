import {
  type ExtensionContext,
  type ModelStreamEvent,
  NetDeniedError,
  type ObjectHead,
} from "@capybara-hq/plugin-sdk";
import { linkSignals } from "../../linked-signal.js";
import { ISOLATED_MODEL_UPLOAD_BYTES, ISOLATED_STREAM_CHUNK } from "./child-protocol.js";
import { IsolatedRpcError, RpcByteChunk } from "./rpc.js";
import { recordEncoder, type StreamLimits, type StreamWriter } from "./rpc-stream.js";

export type InvokeBroker = <T>(
  domain: string,
  method: string,
  args: unknown[],
  signal?: AbortSignal | null,
  bytes?: Uint8Array,
) => Promise<T>;

function readStream(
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

async function requestBytes(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  upload: boolean,
) {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  const abort = () => void reader.cancel().catch(() => {});
  signal.addEventListener("abort", abort, { once: true });
  try {
    signal.throwIfAborted();
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (!upload && size > ISOLATED_STREAM_CHUNK)
        throw new Error("The HTTP request body exceeds 64 KiB");
      if (size > ISOLATED_MODEL_UPLOAD_BYTES)
        throw new Error("The model request exceeds the upload budget");
      if (part.value.byteLength) chunks.push(part.value);
    }
    signal.throwIfAborted();
    return Buffer.concat(chunks, size);
  } finally {
    signal.removeEventListener("abort", abort);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/**
 * What an isolated child's `ctx.net.websocket` / `ctx.net.upgrade` reject with (plan task 3.1c):
 * upgraded connections from isolated code wait for invocation-scoped frames over the RPC (plan row
 * 4.2b, `channel@1` over RPC). The same text as the kernel's `ISOLATED_UPGRADE_MESSAGE`.
 */
const ISOLATED_UPGRADE_REFUSAL =
  "Isolated extensions cannot open WebSocket or upgraded connections yet: run the extension in process (a super admin's choice) or use ctx.net.fetch";

function refuseUpgrade(url: string): Promise<never> {
  let host = "";
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    // an invalid URL is refused the same way
  }
  return Promise.reject(
    new NetDeniedError("egress.upgrade_isolated_unsupported", host, ISOLATED_UPGRADE_REFUSAL),
  );
}

export function childNet(
  call: InvokeBroker,
  currentSignal: () => AbortSignal,
  probeOnly: () => boolean,
  modelUpload: () => boolean = () => false,
): ExtensionContext["net"] {
  return {
    exchangeIdentity: (exchange) => call("net", "exchangeIdentity", [exchange], currentSignal()),
    // never sent to the broker: no RPC frame carries an upgraded connection (the broker refuses
    // `net.websocket` / `net.upgrade` too)
    deviceEngine: () => ({
      async fetch() {
        throw new NetDeniedError(
          "net.private_address",
          "device-engine",
          "Isolated extensions cannot use device Engines.",
        );
      },
      upgrade: () => refuseUpgrade(""),
    }),
    websocket: (url) => refuseUpgrade(url),
    upgrade: (url) => refuseUpgrade(url),
    probeIdentityPolicy: () => call("net", "probeIdentityPolicy", [], currentSignal()),
    async fetch(url, init, opts) {
      const active = currentSignal();
      const request = new Request(url, init);
      // abort-any(short): roots are this invocation's linked signal and this Request's own signal
      const s = AbortSignal.any([active, request.signal]);
      if (probeOnly()) {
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
        ? await requestBytes(request.body, s, modelUpload() && request.method === "POST")
        : undefined;
      let upload: string | undefined;
      let response: NetReply;
      try {
        if (data && data.length > ISOLATED_STREAM_CHUNK) {
          upload = await call<string>("net", "upload", [data.length], s);
          for (let offset = 0; offset < data.length; offset += ISOLATED_STREAM_CHUNK) {
            await call(
              "net",
              "chunk",
              [upload, offset],
              s,
              data.subarray(offset, offset + ISOLATED_STREAM_CHUNK),
            );
          }
        }
        response = await call<NetReply>(
          "net",
          "fetch",
          [
            request.url,
            {
              method: request.method,
              headers: [...request.headers],
              redirect: request.redirect,
              ...(upload ? { upload } : data && { body: data.toString("base64") }),
            },
            opts,
          ],
          s,
        );
      } catch (error) {
        if (upload) await call("net", "discard", [upload]).catch(() => {});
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
  source: AsyncIterable<ModelStreamEvent>,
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
      terminal = event.type === "message_complete";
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
