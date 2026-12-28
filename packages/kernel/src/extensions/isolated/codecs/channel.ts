import {
  type Channel,
  type ChannelBroker,
  type ChannelConnectArgs,
  ChannelSendError,
  type ChannelWebhookResult,
  type InboundEvent,
} from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import { ISOLATED_STREAM_CHUNK } from "../child-protocol.js";
import { IsolatedRpcError, MAX_RPC_LEASE_MS, RpcByteChunk } from "../rpc.js";
import { type CodecInvocation, type CodecScope, codecValue, type ExtensionCodec } from "./index.js";

export const channelCodec = {
  point: "channel@1",
  methods: {
    verify: { maxTimeoutMs: 15000 },
    connect: { maxTimeoutMs: MAX_RPC_LEASE_MS, lease: true },
    webhook: { maxTimeoutMs: 10000 },
    send: { maxTimeoutMs: 15000 },
    update: { maxTimeoutMs: 15000 },
    sendFile: { maxTimeoutMs: 120000, lease: true },
  },
} as const satisfies ExtensionCodec;
export const CHANNEL_TERM_REQUESTS = 65536;
export type ChannelMethod = keyof typeof channelCodec.methods;
const id = z.string().min(1).max(1024);
const target = z.strictObject({
  chatId: id,
  threadId: id.optional(),
  chatType: z.enum(["dm", "group"]),
});
const sender = z.strictObject({
  externalId: id,
  tenantId: id,
  displayName: z.string().max(1024).optional(),
  avatarUrl: z.string().max(4096).optional(),
  timeZone: z.string().max(128).optional(),
  locale: z.string().max(128).optional(),
});
const answer = z.record(
  z.string().max(128),
  z.union([z.string().max(65536), z.number(), z.boolean(), z.array(id).max(256)]),
);
const action = z.strictObject({
  cardKind: z.enum(["approval", "question"]),
  cardId: id,
  action: z.enum(["approve", "deny", "answer"]),
  scope: z.enum(["once", "session", "always"]).optional(),
  answer: answer.optional(),
});
const event = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("directory_changed"), tenantId: id }),
  z.strictObject({
    type: z.literal("message"),
    messageId: id,
    target,
    sender,
    text: z.string().max(1048576),
    mentionsBot: z.boolean(),
  }),
  z.strictObject({
    type: z.literal("card_action"),
    messageId: id,
    eventId: id.optional(),
    target,
    sender,
    action,
  }),
]);
const response = z.strictObject({
  status: z.number().int().min(200).max(599),
  headers: z.record(z.string().max(128), z.string().max(2048)).optional(),
  body: z.string().max(1048576).optional(),
});
const webhook = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("reject"),
    status: z.union([z.literal(400), z.literal(401), z.literal(403)]),
  }),
  z.strictObject({ kind: z.literal("respond"), response }),
  z.strictObject({ kind: z.literal("events"), events: z.array(event).max(1024), ack: response }),
]);
export const channelDescriptor = z
  .strictObject({
    kind: z.literal("channel"),
    id: z.literal("channel"),
    schema: z.record(z.string(), z.unknown()),
    features: z.strictObject({
      cards: z.boolean(),
      edit: z.boolean(),
      threads: z.boolean(),
      progress: z.boolean().optional(),
      minEditIntervalMs: z.number().int().min(0).max(86400000).optional(),
      files: z
        .strictObject({
          maxBytes: z.number().int().positive(),
          imageMaxBytes: z.number().int().positive().optional(),
        })
        .optional(),
    }),
    webhook: z.boolean(),
    sendFile: z.boolean(),
  })
  .refine(
    (v) =>
      v.sendFile === !!v.features.files &&
      (!v.features.files?.imageMaxBytes ||
        v.features.files.imageMaxBytes <= v.features.files.maxBytes),
  );
export function methods(d: { webhook: boolean; sendFile: boolean }) {
  return (Object.keys(channelCodec.methods) as ChannelMethod[]).filter((key) => {
    if (key === "webhook") return d.webhook;
    if (key === "sendFile") return d.sendFile;
    return true;
  });
}
type Codec = CodecInvocation<unknown, unknown>;
function refuse(): never {
  throw new IsolatedRpcError("refused");
}
type Call =
  | Parameters<Channel["verify"]>[0]
  | Parameters<Channel["send"]>[0]
  | Parameters<Channel["update"]>[0]
  | Parameters<NonNullable<Channel["sendFile"]>>[0]
  | ChannelConnectArgs
  | Parameters<NonNullable<Channel["webhook"]>["handle"]>[0];

/** One trusted channel invocation. Only the next callback ID exists, and only after durable acceptance. */
export class ChannelExchange {
  private offset = 0;
  private active = false;
  private progress: "empty" | "accepted" | "failed" = "empty";
  get eventProgress() {
    return this.progress;
  }
  private bytes: Uint8Array | undefined;
  readonly broker: ChannelBroker | undefined;
  private onEvent: ChannelConnectArgs["onEvent"] | undefined;
  constructor(
    readonly method: ChannelMethod,
    private args: Call,
    readonly renew?: () => void,
  ) {
    this.broker = args.broker;
    if ("onEvent" in args) this.onEvent = args.onEvent;
  }
  request(codec: Codec) {
    const { broker, signal: _, ...args } = this.args;
    const out: Record<string, unknown> = { ...args };
    if ("onEvent" in args) {
      delete out.onEvent;
      out.callback = codec.issueCallback(this);
    }
    if ("file" in args) {
      const { data, ...file } = args.file;
      this.bytes = data;
      out.file = file;
      out.size = data.byteLength;
    }
    if ("request" in args) {
      const { body, ...request } = args.request;
      this.bytes = body;
      out.request = request;
      out.size = body.length;
    }
    if (broker)
      out.broker = {
        ...(broker.identity && { identity: { botId: broker.identity.botId } }),
        credentialPresent: broker.credentialPresent,
        configVersion: broker.configVersion,
      };
    return out;
  }
  pull(at: unknown) {
    const data = this.bytes;
    if (!data || at !== this.offset || this.offset >= data.byteLength) return refuse();
    const part = data.subarray(this.offset, this.offset + ISOLATED_STREAM_CHUNK);
    this.offset += part.byteLength;
    return new RpcByteChunk({ offset: at }, part);
  }
  attachment(size: unknown) {
    if (!("file" in this.args)) return refuse();
    this.file(size);
    return this.args.file;
  }
  file(size: unknown) {
    if (
      this.method !== "sendFile" ||
      !this.bytes ||
      size !== this.bytes.length ||
      this.offset !== size
    )
      return refuse();
    return this.bytes;
  }
  async accept(
    codec: Codec,
    scope: CodecScope,
    key: unknown,
    value: unknown,
    signal: AbortSignal,
    confirm: () => Promise<boolean>,
  ) {
    if (
      this.method !== "connect" ||
      scope.role !== "gateway" ||
      !this.onEvent ||
      this.active ||
      typeof key !== "string" ||
      codec.resolveCallback(key, scope) !== this ||
      !codec.releaseCallback(key, scope)
    )
      return refuse();
    this.active = true;
    let replaced = false;
    try {
      const parsed = codecValue(event, value) as InboundEvent;
      if (!(await confirm()) || signal.aborted || this.args.signal.aborted) return refuse();
      await this.onEvent(parsed);
      if (!(await confirm()) || signal.aborted || this.args.signal.aborted) return refuse();
      codec.remainingMs();
      const next = codec.issueCallback(this);
      replaced = true;
      this.progress = "accepted";
      return next;
    } finally {
      this.active = false;
      // A consumed callback cannot be replayed. Every exit without a replacement
      // must retire this term, including validation and grant failures.
      if (!replaced) {
        if (this.progress === "empty") this.progress = "failed";
        this.renew?.();
      }
    }
  }
}
const failure = z.strictObject({
  failed: z.literal(true),
  retryable: z.boolean(),
  retryAfterMs: z.number().int().min(0).max(86400000).optional(),
  reason: z.enum(["auth", "target_gone", "rejected", "too_large"]).optional(),
});
export function channelReply(method: ChannelMethod, value: unknown, codec: Codec) {
  if (method === "connect") return refuse();
  if (method === "verify")
    return codecValue(
      z.strictObject({ botUserId: id, botName: z.string().max(1024), tenantId: id }),
      value,
    );
  if (method === "webhook") {
    const { length } = codecValue(z.strictObject({ length: z.number().int().positive() }), value);
    const data = codec.sink?.take();
    if (!data || data.length !== length) return refuse();
    return codecValue(webhook, JSON.parse(data.toString())) as ChannelWebhookResult;
  }
  const failed = failure.safeParse(value);
  if (failed.success) {
    const { retryable, retryAfterMs, reason } = failed.data;
    throw new ChannelSendError("Channel delivery failed", {
      retryable,
      ...(retryAfterMs !== undefined && { retryAfterMs }),
      ...(reason && { reason }),
    });
  }
  if (method === "update") {
    if (value !== null) return refuse();
    return;
  }
  return codecValue(z.strictObject({ messageId: method === "send" ? id : id.optional() }), value);
}

const multipart = z.strictObject({
  fields: z
    .array(
      z.tuple([
        z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
        z.union([z.string().max(65536), z.strictObject({ size: z.number().int().nonnegative() })]),
      ]),
    )
    .max(64),
});
export function channelBody(
  channel: ChannelExchange,
  value: unknown,
): FormData | Record<string, unknown> | undefined {
  if (value === null) return undefined;
  const json = z.strictObject({ json: z.record(z.string(), z.unknown()) }).safeParse(value);
  if (json.success) return json.data.json;
  const body = new FormData();
  let attached = false;
  for (const [key, item] of codecValue(multipart, value).fields) {
    if (typeof item === "string") body.append(key, item);
    else {
      if (attached) return refuse();
      attached = true;
      const file = channel.attachment(item.size);
      body.append(
        key,
        new Blob([new Uint8Array(file.data)], { type: file.contentType }),
        file.name,
      );
    }
  }
  return body;
}
