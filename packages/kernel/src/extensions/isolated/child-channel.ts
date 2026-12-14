import {
  type Channel,
  type ChannelBroker,
  type InboundEvent,
  isChannelSendError,
} from "@capybara-hq/plugin-sdk";
import { linkSignals } from "../../linked-signal.js";
import { childSocket, type Opened } from "./child-net-handle.js";
import { ISOLATED_STREAM_CHUNK as chunk } from "./child-protocol.js";
import { type InvokeBroker, readStream } from "./child-streams.js";
import type { ChannelMethod } from "./codecs/channel.js";
import { RpcByteChunk } from "./rpc.js";

/** The only multipart binary is the current kernel-owned attachment. */
function bodyForWire(
  body: Record<string, unknown> | FormData | undefined,
  file: Uint8Array | undefined,
) {
  if (!(body instanceof FormData)) return body === undefined ? null : { json: body };
  const fields = [];
  for (const [name, item] of body) {
    if (typeof item === "string") fields.push([name, item]);
    else {
      if (item.size !== file?.byteLength) throw new Error("Unexpected channel file");
      fields.push([name, { size: item.size }]);
    }
  }
  return { fields };
}

function remoteBroker(
  call: InvokeBroker,
  current: AbortSignal,
  metadata: Pick<ChannelBroker, "identity" | "credentialPresent" | "configVersion">,
  file?: Uint8Array,
): ChannelBroker {
  return {
    ...metadata,
    async request(api, body, signal) {
      const result = await call<{ status: number; headers: [string, string][]; stream?: string }>(
        "channel",
        "request",
        [api, bodyForWire(body, file)],
        signal,
      );
      return new Response(result.stream ? readStream(call, "net", result.stream, signal) : null, {
        status: result.status,
        headers: result.headers,
      });
    },
    async upload(ref, data, signal) {
      if (data.byteLength !== file?.byteLength) throw new Error("Unexpected upload");
      await call("channel", "upload", [ref, data.byteLength], signal);
    },
    async openSocket(signal) {
      const link = linkSignals([current, signal]);
      try {
        const opened = await call<Opened>("channel", "socket", [], link.signal);
        return { platform: "slack", socket: childSocket(call, opened, link) };
      } catch (e) {
        link.dispose();
        throw e;
      }
    },
  };
}
async function pull(call: InvokeBroker, size: number, signal: AbortSignal) {
  if (!Number.isSafeInteger(size) || size < 0) throw new Error("Invalid channel size");
  const result = new Uint8Array(size);
  for (let offset = 0; offset < size; offset += chunk) {
    const frame = await call<RpcByteChunk<{ offset: number }>>("channel", "pull", [offset], signal);
    if (
      !(frame instanceof RpcByteChunk) ||
      frame.metadata.offset !== offset ||
      frame.bytes.length !== Math.min(chunk, size - offset)
    )
      throw new Error("Invalid channel frame");
    result.set(frame.bytes, offset);
  }
  return result;
}
type Wire = {
  config: unknown;
  callback?: string;
  broker?: Pick<ChannelBroker, "identity" | "credentialPresent" | "configVersion">;
  file?: object;
  request?: object;
  size: number;
};
export async function runChannel(
  provider: Channel,
  method: ChannelMethod,
  value: unknown,
  signal: AbortSignal,
  call: InvokeBroker,
) {
  const { callback, broker, size, ...rest } = value as Wire;
  const bytes = rest.file || rest.request ? await pull(call, size, signal) : undefined;
  const args = {
    ...rest,
    signal,
    ...(broker && { broker: remoteBroker(call, signal, broker, bytes) }),
  };
  if (method === "connect") {
    let next = callback;
    // Snapshot at admission and retain only bounded serialized events. Each caller
    // awaits its own durable result. A failed predecessor cannot authorize a send.
    let tail = Promise.resolve();
    let pending = 0;
    let queuedBytes = 0;
    const onEvent = async (event: InboundEvent) => {
      signal.throwIfAborted();
      if (pending >= 32) throw new Error("Channel event queue full");
      const payload = JSON.stringify(event);
      const size = Buffer.byteLength(payload);
      if (queuedBytes + size > 2 * 1024 * 1024) throw new Error("Channel event queue full");
      pending++;
      queuedBytes += size;
      const result = tail.then(async () => {
        signal.throwIfAborted();
        if (!next) throw new Error("Event callback unavailable");
        const token = next;
        next = undefined;
        next = await call<string>("channel", "event", [token, JSON.parse(payload)], signal);
      });
      tail = result.catch(() => {});
      try {
        await result;
      } finally {
        pending--;
        queuedBytes -= size;
      }
    };
    await provider.connect({ ...args, onEvent } as Parameters<Channel["connect"]>[0]);
    return null;
  }
  if (method === "verify") return provider.verify(args);
  if (method === "webhook" && provider.webhook) {
    const reply = await provider.webhook.handle({
      ...args,
      request: { ...rest.request, body: bytes },
    } as Parameters<typeof provider.webhook.handle>[0]);
    const data = Buffer.from(JSON.stringify(reply));
    for (let at = 0; at < data.length; at += chunk)
      await call("codec", "write", [], signal, data.subarray(at, at + chunk));
    return { length: data.length };
  }
  try {
    if (method === "send") return await provider.send(args as Parameters<Channel["send"]>[0]);
    if (method === "update") {
      await provider.update(args as Parameters<Channel["update"]>[0]);
      return null;
    }
    if (method === "sendFile" && provider.sendFile)
      return await provider.sendFile({ ...args, file: { ...rest.file, data: bytes } } as Parameters<
        typeof provider.sendFile
      >[0]);
    throw new Error("Unavailable channel method");
  } catch (error) {
    if (!isChannelSendError(error)) throw error;
    return {
      failed: true,
      retryable: error.retryable,
      ...(error.reason && { reason: error.reason }),
      ...(error.retryAfterMs !== undefined && { retryAfterMs: error.retryAfterMs }),
    };
  }
}
