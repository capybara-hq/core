import {
  type DeviceStream,
  type DevicesCtx,
  type DialInChannel,
  DialInStreamElsewhereError,
  isDeviceOfflineError,
  isDeviceRequestNotSent,
  isDialInAnswerTimeoutError,
  isSandboxOperationOutcomeUnknownError,
  SITE_ACCESS_ACTIONS,
  type SiteAccessAsk,
} from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import { isSiteAccessOrigin } from "../../../device-access/site-access-request.js";
import { ServiceRequestBudgetError } from "../../../sandbox/service-request-budget.js";
import type { RpcHandler } from "../rpc.js";
import { IsolatedRpcError, jsonBytes, RpcByteChunk } from "../rpc-frame.js";
import { CODEC_CREDIT_BYTES, checkControlReply, readBoundedBytes } from "./framing.js";
import {
  type CodecInvocation,
  type CodecScope,
  CodecSink,
  type CodecSinkBudget,
  codecValue,
} from "./index.js";

// The adapter supplies this from authenticated kernel state, never from a device frame.
// check must include the live revision grant, served org, generation and any connection fence.
export interface DeviceBinding {
  deviceId: string;
  provider: string;
  generation: string;
  maxFrameBytes: number;
  connection?: { machineId: string; connectionId: string; leaseGeneration: string };
  check(scope: CodecScope, binding: Readonly<DeviceBinding>): Promise<boolean>;
  budget: CodecSinkBudget;
}

const connectionUuid = z.uuid();
const handle = z.string().regex(/^[a-f0-9]{32}$/);
const verbs = z.enum([
  "request",
  "online",
  "capacity",
  "stop",
  "reportChanged",
  "serviceEvent",
  "openStream",
  "read",
  "close",
  "pull",
]);
const ticket = z.strictObject({ kind: verbs, handle });
const report = z.strictObject({
  kind: z.literal("site"),
  handle,
  ask: z.strictObject({
    service: z.string().min(1),
    origin: z.string().refine(isSiteAccessOrigin),
    action: z.enum(SITE_ACCESS_ACTIONS),
    detail: z.string().min(1).max(20_000),
  }),
});
const command = z.union([ticket, report]);
const segment = z.strictObject({ kind: z.literal("send"), handle, final: z.boolean() });
type Command = z.infer<typeof command> | (z.infer<typeof segment> & { bytes: Uint8Array });
function decode(value: unknown): Command {
  if (!(value instanceof RpcByteChunk)) return codecValue(command, value);
  if (value.bytes.length > CODEC_CREDIT_BYTES) refused();
  return { ...codecValue(segment, value.metadata), bytes: Uint8Array.from(value.bytes) };
}
type Action = (signal: AbortSignal, command: Command) => Promise<unknown>;

class Grant {
  busy = false;
  constructor(
    readonly owner: DeviceControls,
    readonly kind: Command["kind"],
    readonly act: Action,
  ) {}
}

function refused(): never {
  throw new IsolatedRpcError("refused");
}

const machineCredential = /cap_dev_[A-Za-z0-9_-]{43}/;

/** Only JSON data crosses this boundary. Refuse a machine bearer echoed in a provider payload. */
export function deviceJson(value: unknown, limit: number) {
  const size = jsonBytes(value, limit);
  if (size > limit) throw new IsolatedRpcError("invalid");
  // Reject values JSON would omit or coerce, including nested fields and array holes.
  const text = JSON.stringify(value, (_key, item: unknown) => {
    if (
      item === undefined ||
      (typeof item === "number" && (!Number.isFinite(item) || Object.is(item, -0)))
    )
      throw new IsolatedRpcError("invalid");
    return item;
  });
  if (text === undefined || Buffer.byteLength(text) !== size || machineCredential.test(text))
    refused();
  return text;
}

const source = z.strictObject({ handle, size: z.number().int().positive() });
export async function readDeviceBody(
  value: unknown,
  limit: number,
  pull: (ticket: Command) => Promise<unknown>,
) {
  const ref = codecValue(source, value);
  if (ref.size > limit) refused();
  const bytes = await readBoundedBytes(ref.size, () => pull({ kind: "pull", handle: ref.handle }));
  return JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(bytes)) as unknown;
}

/** One org invocation. No registration in the production point or broker tables. */
export class DeviceControls {
  private terminal = false;

  /** A fresh terminal notification cannot borrow any live device or stream authority. */
  beginClose() {
    if (this.terminal || this.invocation.referenceCount !== 0) refused();
    this.terminal = true;
  }

  private reports: Promise<unknown> = Promise.resolve();
  readonly binding: Readonly<DeviceBinding>;
  constructor(
    readonly invocation: CodecInvocation<unknown, unknown>,
    binding: DeviceBinding,
  ) {
    const scope = invocation.laneScope();
    if (
      scope.mode !== "org" ||
      !scope.orgId ||
      !binding.provider ||
      !binding.deviceId ||
      !binding.generation ||
      !Number.isSafeInteger(binding.maxFrameBytes) ||
      binding.maxFrameBytes < 1
    )
      refused();
    const { deviceId, provider, generation, maxFrameBytes, budget, check, connection } = binding;
    if (connection !== undefined && !connection) refused();
    this.binding = Object.freeze({
      deviceId,
      provider,
      generation,
      maxFrameBytes,
      budget,
      check,
      ...(connection && {
        connection: Object.freeze({
          machineId: connection.machineId,
          connectionId: codecValue(connectionUuid, connection.connectionId),
          leaseGeneration: connection.leaseGeneration,
        }),
      }),
    });
  }

  /** `refusing` runs before a failed check closes the invocation, so it can name the cause. */
  async authorized(refusing?: () => void) {
    const scope = this.invocation.laneScope();
    try {
      if ((await this.binding.check(scope, this.binding)) !== true) refused();
    } catch {
      refusing?.();
      this.invocation.close();
      refused();
    }
    this.invocation.remainingMs();
  }

  private issue<K extends Command["kind"]>(kind: K, act: Action) {
    if (this.terminal) refused();
    return { kind, handle: this.invocation.issueHandle(new Grant(this, kind, act)) };
  }

  /** The adapter supplies the authenticated peer scope. Cancellation fences the whole operation. */
  handler(scope: CodecScope): RpcHandler {
    const requester = Object.freeze({ ...scope });
    return async (method, value, signal) => {
      if (method !== "device.control" || signal.aborted) refused();
      const cancel = () => this.invocation.close();
      signal.addEventListener("abort", cancel, { once: true });
      try {
        return await this.dispatch(requester, value);
      } finally {
        signal.removeEventListener("abort", cancel);
      }
    };
  }

  /** Invoke only a previously selected operation. No request body, routing or timeout from the peer. */
  async dispatch(scope: CodecScope, value: unknown) {
    const input = decode(value);
    const grant = this.invocation.resolveHandle(input.handle, scope);
    if (!(grant instanceof Grant) || grant.owner !== this || grant.kind !== input.kind) refused();
    // Consume before any await, including authorization. Never retry an uncertain effect.
    if (grant.busy) refused();
    grant.busy = true;
    if (input.kind !== "pull" && !this.invocation.releaseHandle(input.handle, scope)) refused();
    const previous = this.reports;
    const pending = this.invocation.run(async (signal) => {
      // Serialize attempts, but only the reporter of a failed attempt receives its error.
      if (input.kind === "site") await previous.catch(() => {});
      await this.authorized();
      this.invocation.remainingMs();
      let result: unknown;
      try {
        result = await grant.act(signal, input);
      } catch (error) {
        if (error instanceof ServiceRequestBudgetError) throw error;
        if (isDeviceOfflineError(error)) result = { error: "offline" };
        else if (isDeviceRequestNotSent(error)) result = { error: "notSent" };
        else if (isDialInAnswerTimeoutError(error)) result = { error: "unknownOutcome" };
        // A sent request with a lost answer may have run: never an ordinary failure.
        else if (isSandboxOperationOutcomeUnknownError(error)) result = { error: "outcomeUnknown" };
        else if (error instanceof DialInStreamElsewhereError) result = { error: "elsewhere" };
        else throw new IsolatedRpcError(error instanceof IsolatedRpcError ? error.code : "failed");
      }
      await this.authorized();
      if (input.kind === "pull") {
        if (result instanceof RpcByteChunk) grant.busy = false;
        else this.invocation.releaseHandle(input.handle, scope);
      }
      return checkControlReply(result);
    });
    if (input.kind === "site") this.reports = pending;
    return pending;
  }

  /** The encoder and complete operation (including any admission or network route) belong to the kernel. */
  request(frame: unknown, timeoutMs: number, send: DialInChannel["request"]) {
    const { deviceId, maxFrameBytes, connection } = this.binding;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) refused();
    const wire = deviceJson(frame, maxFrameBytes);
    // The relay also enforces the actual negotiated envelope cap at send time.
    deviceJson(
      { type: "req", id: "0".repeat(36), deadlineMs: timeoutMs, body: JSON.parse(wire) },
      maxFrameBytes,
    );
    return this.issue("request", async (signal) => {
      const reply = await send(deviceId, JSON.parse(wire), {
        timeoutMs: Math.min(timeoutMs, this.invocation.remainingMs()),
        ...(connection && { expectedConnectionId: connection.connectionId }),
        signal,
      });
      return this.body(reply);
    });
  }

  control(kind: "online" | "capacity", channel: Pick<DialInChannel, "online" | "capacity">) {
    return this.issue(kind, async () => {
      const id = this.binding.deviceId;
      return kind === "online"
        ? codecValue(z.boolean(), await channel.online(id))
        : codecValue(
            z.strictObject({ maxFrameBytes: z.number().int().positive() }).nullable(),
            await channel.capacity(id),
          );
    });
  }

  stop(reason: "drain" | "stop", stop: DialInChannel["stop"]) {
    return this.issue("stop", async () => {
      await stop(this.binding.deviceId, reason);
      return { done: true };
    });
  }

  reportChanged(changed: DevicesCtx["reportChanged"]) {
    return this.issue("reportChanged", async () => {
      await changed(this.binding.deviceId);
      return { done: true };
    });
  }

  serviceEvent(
    event: Omit<Parameters<DevicesCtx["serviceEvent"]>[0], "deviceId">,
    record: DevicesCtx["serviceEvent"],
  ) {
    if (event.body.byteLength > this.binding.maxFrameBytes) refused();
    const { service, seq } = event;
    const body = Uint8Array.from(event.body);
    return this.issue("serviceEvent", async () => {
      await record({ deviceId: this.binding.deviceId, service, seq, body });
      return { done: true };
    });
  }

  private streamEnded = false;
  private streamListener: (() => void) | undefined;

  /** Calls `listener` once the opened machine stream has closed, at once if it already has. */
  whenStreamEnded(listener: () => void): void {
    if (this.streamEnded) listener();
    else this.streamListener = listener;
  }

  /** Only the holder's gateway can bind a stream. The existing gateway bounds the open to 15 s. */
  openStream(target: unknown, open: DialInChannel["openStream"]) {
    const { deviceId, connection, maxFrameBytes } = this.binding;
    if (this.invocation.laneScope().role !== "gateway" || !connection) refused();
    const wire = deviceJson(target, maxFrameBytes);
    return this.issue("openStream", async (signal) => {
      const stream = await open(deviceId, JSON.parse(wire), {
        signal,
        expectedConnectionId: connection.connectionId,
      });
      return this.holdStream(stream, signal);
    });
  }

  /** The host owns all message handles, including those of a cloud relay. */
  holdStream(
    stream: Pick<DeviceStream, "closed" | "messages" | "close" | "send">,
    signal: AbortSignal,
  ) {
    const { maxFrameBytes, budget } = this.binding;
    let sink = new CodecSink(maxFrameBytes, budget);
    let ended = false;
    const end = () => {
      ended = true;
      signal.removeEventListener("abort", abort);
      sink.close();
    };
    const abort = () => {
      end();
      stream.close("device control ended");
    };
    if (signal.aborted) {
      abort();
      refused();
    }
    signal.addEventListener("abort", abort, { once: true });
    // The machine may end the stream on its own (the service exited): the holder hears it
    // at once instead of on its next read or at the deadline.
    const closed = () => {
      end();
      this.streamEnded = true;
      const listener = this.streamListener;
      this.streamListener = undefined;
      listener?.();
    };
    void stream.closed.then(closed, closed);
    const messages = stream.messages[Symbol.asyncIterator]();
    const read: Action = async () => {
      const next = await messages.next();
      if (next.done) return { closed: true };
      if (next.value.byteLength > maxFrameBytes) refused();
      const bytes = Buffer.from(next.value);
      if (machineCredential.test(bytes.toString("latin1"))) {
        abort();
        refused();
      }
      const body = this.body(bytes.toString("base64"));
      return { body, read: this.issue("read", read) };
    };
    // A fresh single-use reference is credit for exactly one segment. The final
    // segment earns the next reference only after the machine accepts the message.
    const send: Action = async (_, input) => {
      if (ended || input.kind !== "send" || (!input.final && !input.bytes.length)) refused();
      try {
        if (input.bytes.length) sink.write(input.bytes);
        if (input.final) {
          await stream.send(sink.take());
          sink.close();
          sink = new CodecSink(maxFrameBytes, budget);
        }
        return { send: this.issue("send", send) };
      } catch (error) {
        abort();
        throw error;
      }
    };
    try {
      return {
        read: this.issue("read", read),
        send: this.issue("send", send),
        close: this.issue("close", async () => {
          if (!ended) abort();
          await stream.closed;
          return { closed: true };
        }),
      };
    } catch (error) {
      abort();
      throw error;
    }
  }

  /** One report per reference. The receiver captures the original live tool call. */
  site(service: string, record: (ask: SiteAccessAsk) => Promise<void>) {
    return this.issue("site", async (_, input) => {
      if (input.kind !== "site" || input.ask.service !== service) refused();
      await record(input.ask);
      return { recorded: true };
    });
  }

  /** Pull grants one bounded chunk. The final read releases the reservation. */
  body(value: unknown) {
    this.invocation.remainingMs();
    const bytes = Buffer.from(deviceJson(value, this.binding.maxFrameBytes));
    const { budget } = this.binding;
    if (!budget.reserve(bytes.length)) throw new IsolatedRpcError("overloaded");
    const release = () => {
      budget.release(bytes.length);
      this.invocation.signal.removeEventListener("abort", release);
    };
    this.invocation.signal.addEventListener("abort", release, { once: true });
    let offset = 0;
    let ref: string;
    try {
      ref = this.issue("pull", async () => {
        if (offset === bytes.length) {
          release();
          return { done: true };
        }
        const part = bytes.subarray(offset, offset + CODEC_CREDIT_BYTES);
        offset += part.length;
        return new RpcByteChunk({ done: false }, part);
      }).handle;
    } catch (e) {
      release();
      throw e;
    }
    return { handle: ref, size: bytes.length };
  }
}
