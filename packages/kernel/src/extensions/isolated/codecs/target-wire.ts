import {
  type CodecHandleId,
  type ConversationTarget,
  CtxReadError,
  DEVICE_SERVICE_EVENT_MAX_BODY,
  type DeviceAccessCtx,
  EXTERNAL_EVENT_LIMITS,
  parseConversationTargetResult,
  parseLocalGoalObservation,
} from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import type { InvokeBroker } from "../child-streams.js";
import { IsolatedRpcError, RpcByteChunk } from "../rpc-frame.js";
import { targetPersonFacade } from "./conversation-target.js";
import { CODEC_CONTROL_BYTES, CODEC_CREDIT_BYTES } from "./framing.js";
import { CODEC_SINK_MAX_BYTES, codecValue, type ExtensionCodec } from "./index.js";
import {
  LOCAL_READ_BYTES,
  localReadInput,
  parseReadCatalog,
  supportsReadInput,
} from "./local-read.js";

export const targetMethods = ["targets", "start", "send", "answer", "stop", "deleted"] as const;
export type TargetMethod = (typeof targetMethods)[number];
// The service's linked deadline (including the consent window) bounds every leased call.
/**
 * A host service event's handler (5.1e PR 4e): `SERVICE_EVENT_HANDLER_TIMEOUT_MS`, the delivery
 * job's own limit (kept equal by a test; this file is the child's too, so it names no kernel
 * module).
 */
export const SERVICE_EVENT_CODEC_MS = 30_000;
export const targetCodec = {
  point: "conversation-target@1",
  methods: {
    ...Object.fromEntries(
      targetMethods.map((method) => [method, { maxTimeoutMs: 86_400_000, lease: true as const }]),
    ),
    // a unary call: a delivery's handler is awaited within the job's limit
    service: { maxTimeoutMs: SERVICE_EVENT_CODEC_MS },
    readLocalCommands: { maxTimeoutMs: 30_000 },
    readLocalGoal: { maxTimeoutMs: 30_000 },
  },
} as const satisfies ExtensionCodec;

export const inlineLimit = CODEC_CONTROL_BYTES / 2;
export const transferLimit = EXTERNAL_EVENT_LIMITS.callBytes + 4096;
const id = z.string().min(1).max(256);
const owner = z.object({ orgId: id, accountId: id });
const at = owner.extend({ conversationId: id, deviceId: id.nullable() });
const text = z.string().refine((s) => Buffer.byteLength(s) <= EXTERNAL_EVENT_LIMITS.textBytes);
const schemas = {
  targets: owner,
  start: at.extend({
    targetKey: id,
    project: z.strictObject({ name: z.string(), path: z.string() }).nullable(),
    model: id.optional(),
    effort: id.optional(),
    mode: id.optional(),
    text,
    messageId: id,
  }),
  send: at.extend({ text, messageId: id, interrupt: z.boolean() }),
  answer: at.extend({
    requestId: id,
    optionId: id,
    digest: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    expiresAt: z.number().int().positive().optional(),
  }),
  stop: at,
  deleted: at,
};
export function targetFields(method: TargetMethod, args: unknown) {
  return codecValue(schemas[method] as z.ZodType<Record<string, unknown>>, args);
}
const handle = z.string().regex(/^[a-f0-9]{32}$/);
const input = z.union([
  z.strictObject({ fields: z.record(z.string(), z.unknown()) }),
  z.strictObject({ pull: handle, size: z.number().int().positive().max(transferLimit) }),
]);
/** A service event's request: its mirror reference and the event, never a person. */
const serviceRequest = z.strictObject({ mirror: handle, input });
const serviceEvent = z.strictObject({
  orgId: id,
  accountId: id,
  deviceId: id,
  seq: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  body: z.base64().max(Math.ceil(DEVICE_SERVICE_EVENT_MAX_BODY / 3) * 4),
});
const request = z.strictObject({ person: handle, mirror: handle.optional(), input });
export function parseBytes(bytes: Uint8Array): unknown {
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
}

export type MirrorMethod = "appendExternal" | "setExternalState" | "streamExternalText";

/** The child holds only the opaque facade and the mirror reference for this call. */
export class ChildTarget {
  private readonly calls = new WeakMap<
    AbortSignal,
    { mirror?: string | undefined; person?: ReturnType<typeof targetPersonFacade> }
  >();
  private readonly queues = new Map<string, { tail: Promise<void>; count: number }>();
  constructor(private readonly broker: InvokeBroker) {}

  /** Reads a request's input: inline fields, or pulled from the host in order. */
  private async read(value: z.infer<typeof input>, signal: AbortSignal): Promise<unknown> {
    if (!("pull" in value)) return value.fields;
    const bytes = Buffer.alloc(value.size);
    for (let offset = 0; offset < bytes.length; ) {
      const part = await this.broker("target", "read", [value.pull, offset], signal);
      if (
        !(part instanceof RpcByteChunk) ||
        part.bytes.length !== Math.min(CODEC_CREDIT_BYTES, bytes.length - offset)
      )
        throw new IsolatedRpcError("invalid");
      bytes.set(part.bytes, offset);
      offset += part.bytes.length;
    }
    return parseBytes(bytes);
  }

  /**
   * One host service event for the extension's `onServiceEvent` handler (5.1e PR 4e). Its
   * `ctx.conversations` writes go through the event's mirror reference while the handler runs.
   */
  async service(
    handler: Parameters<DeviceAccessCtx["onServiceEvent"]>[1],
    value: unknown,
    signal: AbortSignal,
  ): Promise<null> {
    const { mirror, input: sent } = codecValue(serviceRequest, value);
    const event = codecValue(serviceEvent, await this.read(sent, signal));
    const body = Uint8Array.from(Buffer.from(event.body, "base64"));
    if (body.byteLength > DEVICE_SERVICE_EVENT_MAX_BODY) throw new IsolatedRpcError("invalid");
    this.calls.set(signal, { mirror });
    try {
      await handler({ ...event, body });
      return null;
    } finally {
      this.calls.delete(signal);
    }
  }

  /** Never add this facade to calls. No broker reference or mirror exists for a read. */
  async localRead(
    provider: ConversationTarget,
    method: "readLocalCommands" | "readLocalGoal",
    registered: ConversationTarget["readLocalCommands" | "readLocalGoal"],
    args: unknown[],
    signal: AbortSignal,
    config: unknown,
  ) {
    // Only our own validation error may survive. Reader exceptions and abort reasons
    // can contain private objectives, including in an otherwise ordinary Error.message.
    const invalid = new IsolatedRpcError("invalid");
    try {
      signal.throwIfAborted();
      const fields = args.length === 1 && localReadInput(method, args[0]);
      if (!fields || !supportsReadInput(provider, method)) throw invalid;
      const reader: unknown = Object.getOwnPropertyDescriptor(provider, method)?.value;
      if (typeof reader !== "function" || reader !== registered) throw invalid;
      const result: unknown = await Reflect.apply(reader, provider, [
        {
          ...fields,
          signal,
          config,
          person: Object.freeze({ kind: "device-person" as const }),
        },
      ]);
      signal.throwIfAborted();
      const observation =
        method === "readLocalCommands"
          ? parseReadCatalog(result)
          : parseLocalGoalObservation(result);
      if (!observation) throw invalid;
      const bytes = Buffer.from(JSON.stringify(observation));
      if (bytes.length > LOCAL_READ_BYTES) throw invalid;
      await this.broker("codec", "write", [], signal, bytes);
      signal.throwIfAborted();
      return bytes.length;
    } catch (error) {
      if (signal.aborted) throw new IsolatedRpcError("cancelled");
      if (error === invalid) throw invalid;
      throw new IsolatedRpcError("failed");
    }
  }

  async invoke(
    provider: ConversationTarget,
    method: TargetMethod,
    value: unknown,
    signal: AbortSignal,
    config: unknown,
  ) {
    const { input: sent, person, mirror } = codecValue(request, value);
    const fields = targetFields(method, await this.read(sent, signal));
    const facade = targetPersonFacade(person as CodecHandleId, signal);
    this.calls.set(signal, { person: facade, mirror });
    try {
      const result = await provider[method]({
        ...fields,
        person: facade.person,
        config,
        signal,
      } as never);
      if (method === "send" || method === "answer")
        return parseConversationTargetResult(result) ?? null;
      if (method !== "targets") return null;
      if (!Array.isArray(result)) throw new IsolatedRpcError("invalid");
      const bytes = Buffer.from(JSON.stringify(result));
      if (bytes.length > CODEC_SINK_MAX_BYTES) throw new IsolatedRpcError("overloaded");
      for (let offset = 0; offset < bytes.length; offset += CODEC_CREDIT_BYTES)
        await this.broker(
          "codec",
          "write",
          [],
          signal,
          bytes.subarray(offset, offset + CODEC_CREDIT_BYTES),
        );
      return bytes.length;
    } finally {
      this.calls.delete(signal);
    }
  }

  /**
   * The reference of the person handle a target call passed its provider, for that call's device
   * access (5.1e PR 4p); undefined for any other value, or once the call ended.
   */
  personReference(signal: AbortSignal, candidate: unknown): string | undefined {
    const facade = this.calls.get(signal)?.person;
    if (!facade || signal.aborted || candidate !== facade.person) return undefined;
    return facade.reference(candidate as never);
  }

  async write(signal: AbortSignal, method: MirrorMethod, args: unknown) {
    const ref = this.calls.get(signal)?.mirror;
    if (!ref) throw new IsolatedRpcError("refused");
    const conversationId = (args as { conversationId?: unknown })?.conversationId;
    if (typeof conversationId !== "string")
      throw new CtxReadError("invalid_args", "conversationId is required");
    const bytes = Buffer.from(JSON.stringify(args));
    if (bytes.length > transferLimit)
      throw new CtxReadError("invalid_args", "External write exceeds the transfer limit");
    const submit = async () => {
      signal.throwIfAborted();
      let reply: unknown;
      if (bytes.length <= inlineLimit)
        reply = await this.broker("target", "write", [ref, method, parseBytes(bytes)], signal);
      else {
        const transfer = crypto.randomUUID();
        for (let offset = 0; offset < bytes.length; offset += CODEC_CREDIT_BYTES) {
          reply = await this.broker(
            "target",
            "chunk",
            [ref, method, { transfer, offset, total: bytes.length }],
            signal,
            bytes.subarray(offset, offset + CODEC_CREDIT_BYTES),
          );
        }
      }
      if (reply === "invalid_args" || reply === "org_disabled" || reply === "external_event_limit")
        throw new CtxReadError(reply, "External conversation write refused");
      if (reply !== null) throw new IsolatedRpcError("refused");
    };
    // Serialize before the first RPC, including when escaping forces a draft into multiple frames.
    // This lane only sequences submissions. Redis owns the cross-replica publication order.
    const queue = this.queues.get(conversationId) ?? { tail: Promise.resolve(), count: 0 };
    if (queue.count >= 64) throw new IsolatedRpcError("overloaded");
    queue.count++;
    this.queues.set(conversationId, queue);
    const pending = queue.tail.then(submit);
    queue.tail = pending.catch(() => {});
    try {
      await pending;
    } finally {
      if (--queue.count === 0) this.queues.delete(conversationId);
    }
  }
}
