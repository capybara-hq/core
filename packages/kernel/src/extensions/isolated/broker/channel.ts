import type { ChannelApiRequest, ChannelUploadReference } from "@capybara-hq/plugin-sdk";
import { sanitized } from "../../../channels/broker.js";
import { CHANNEL_TERM_REQUESTS, channelBody } from "../codecs/channel.js";
import type { CodecScope } from "../codecs/index.js";
import type { Invocation } from "../lanes.js";
import { NetHandle } from "../net-handle.js";
import type { Handles } from "./handles.js";
import { LOG_METHODS, refuse } from "./primitives.js";
import { UNHANDLED } from "./types.js";

const CHANNEL_BLOCKED_NET_METHODS = new Set(["net.websocket", "net.upgrade", "net.fetch"]);

async function openChannelSocket(
  api: NonNullable<NonNullable<Invocation["channel"]>["broker"]>,
  channelConfirm: NonNullable<Invocation["channelConfirm"]>,
  scope: Invocation,
  signal: AbortSignal,
  readers: Handles,
) {
  const port = new NetHandle((data) => {
    if (typeof data !== "string") return refuse();
    return sanitized(JSON.parse(data));
  });
  const id = readers.add(scope, port, () => port.release(), "net");
  const abort = () => void readers.close(scope, id).catch(() => {});
  signal.addEventListener("abort", abort, { once: true });
  try {
    signal.throwIfAborted();
    const opened = await api.openSocket(port.end.signal);
    if (opened.platform !== "slack") {
      opened.socket.close();
      return refuse();
    }
    port.attach(opened.socket);
    if (!(await channelConfirm()) || signal.aborted) return refuse();
    return { id, url: new URL(opened.socket.url).origin, protocol: opened.socket.protocol };
  } catch {
    await readers.close(scope, id);
    return refuse();
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

async function dispatchChannelApiCall(
  name: string,
  args: unknown[],
  scope: Invocation,
  signal: AbortSignal,
  readers: Handles,
  channel: NonNullable<Invocation["channel"]>,
  codec: NonNullable<Invocation["codec"]>,
  channelConfirm: NonNullable<Invocation["channelConfirm"]>,
) {
  const api = channel.broker;
  if (!api || !codec.takeNetFetch() || !(await channelConfirm())) return refuse();
  if (channel.method === "connect" && codec.netFetchCount.count >= CHANNEL_TERM_REQUESTS) {
    channel.renew?.();
    return refuse();
  }
  if (name === "channel.request" && args.length === 2) {
    return api.request(args[0] as ChannelApiRequest, channelBody(channel, args[1]), signal);
  }
  if (name === "channel.upload" && args.length === 2 && typeof args[0] === "string") {
    return api.upload(args[0] as ChannelUploadReference, channel.file(args[1]), signal);
  }
  if (
    name === "channel.socket" &&
    !args.length &&
    channel.method === "connect" &&
    scope.role === "gateway" &&
    scope.cleanup
  ) {
    return openChannelSocket(api, channelConfirm, scope, signal, readers);
  }
  return refuse();
}

export function dispatchChannelCall(
  name: string,
  args: unknown[],
  org: string | undefined,
  scope: Invocation,
  signal: AbortSignal,
  requester: CodecScope | undefined,
  readers: Handles,
): unknown {
  if (name === "channel.probe") {
    if (scope.mode !== "setupCheck" || !scope.channelProbe || args.length) return refuse();
    return scope.channelProbe(signal);
  }
  if (scope.channelProbe && !Object.hasOwn(LOG_METHODS, name)) return refuse();
  if (scope.channel?.broker && CHANNEL_BLOCKED_NET_METHODS.has(name)) return refuse();
  if (!name.startsWith("channel.")) return UNHANDLED;

  const { channel, codec, channelConfirm } = scope;
  if (
    !channel ||
    !codec ||
    !channelConfirm ||
    !requester ||
    scope.mode !== "org" ||
    !org ||
    requester.orgId !== org ||
    requester.role !== scope.role ||
    scope.signal?.aborted ||
    codec.signal.aborted
  ) {
    return refuse();
  }
  codec.remainingMs();
  if (name === "channel.event" && args.length === 2) {
    return channel.accept(codec, requester, args[0], args[1], signal, channelConfirm);
  }
  if (name === "channel.pull" && args.length === 1) return channel.pull(args[0]);
  return dispatchChannelApiCall(name, args, scope, signal, readers, channel, codec, channelConfirm);
}
