import { DEVICE_SERVICE_MAX_MESSAGE, deviceServiceFilesDigest } from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import type { BoundDeviceCall } from "../../sandbox/provider-dispatch.js";
import { deviceJson } from "./codecs/device-controls.js";
import {
  CODEC_CONTROL_BYTES,
  CODEC_CREDIT_BYTES,
  checkControlReply,
  encodeCodecFrame,
  validateCodecFrame,
} from "./codecs/framing.js";
import {
  type CodecInvocation,
  type CodecScope,
  CodecSink,
  type CodecSinkBudget,
  codecValue,
} from "./codecs/index.js";
import {
  HEADER_BYTES,
  IsolatedRpcError,
  jsonBytes,
  RpcByteChunk,
  type RpcRequest,
  VERSION,
} from "./rpc-frame.js";

const field = z.enum(["bytes", "stdout", "stderr", "file", "body", "message", "frame", "metadata"]);
const natural = z.number().int().nonnegative();
const credit = z.strictObject({
  handle: z.string().regex(/^[0-9a-f]{32}$/),
  direction: z.enum(["pull", "push"]),
  field,
  source: natural,
  sequence: natural,
  offset: natural,
  size: natural,
});
const segment = credit.extend({ final: z.boolean() });
export type DeviceCredit = Readonly<z.infer<typeof credit>>;
type Binding = Pick<
  BoundDeviceCall,
  "revision" | "orgId" | "deviceId" | "generation" | "method" | "check" | "signal"
>;
type Part = {
  readonly field: DeviceCredit["field"];
  readonly path?: string;
  readonly size: number;
};
type Plan = {
  /** Aggregate admitted by the method codec, including both output streams. */
  readonly limit: number;
  /** Kernel-selected page schema. The final SDK codec validates the assembled result. */
  readonly validatePage?: (value: unknown, ordinal: number) => boolean;
  readonly digest?: string;
  readonly expiresAt?: number;
} & (
  | {
      readonly direction: "pull";
      readonly parts: readonly (Part & { readonly data: Uint8Array })[];
    }
  | { readonly direction: "push"; readonly parts: readonly Part[] }
);

function refuse(): never {
  throw new IsolatedRpcError("refused");
}
function overload(): never {
  throw new IsolatedRpcError("overloaded");
}

// Scan the entire contiguous value before issuing the first pull or accepting the
// last write. A machine token may straddle any number of credit boundaries.
function inspect(data: Buffer) {
  let at = data.indexOf("cap_dev_");
  while (at >= 0) {
    if (
      at + 51 <= data.length &&
      /^[A-Za-z0-9_-]{43}$/.test(data.toString("latin1", at + 8, at + 51))
    )
      refuse();
    at = data.indexOf("cap_dev_", at + 1);
  }
}

function textField(data: Buffer, fatal = true) {
  const decoder = new TextDecoder("utf-8", { fatal, ignoreBOM: true });
  const chunks: string[] = [];
  try {
    for (let i = 0; i < data.length; i += CODEC_CREDIT_BYTES)
      chunks.push(decoder.decode(data.subarray(i, i + CODEC_CREDIT_BYTES), { stream: true }));
    chunks.push(decoder.decode());
  } catch {
    refuse();
  }
  return chunks.join("");
}

type Slot = Part & { data: Buffer };
type Value = Uint8Array | string;
class Cursor {
  source = 0;
  sequence = 0;
  offset = 0;
  ticket: DeviceCredit | undefined;
  readonly parts: Slot[] = [];
  done = false;
  terminal: string | undefined;
  constructor(
    readonly owner: DeviceProviderExchange,
    readonly direction: DeviceCredit["direction"],
    readonly expiresAt: number,
    readonly digest: string | undefined,
    readonly cost: number,
    readonly laneCost: number,
    readonly validatePage: Plan["validatePage"],
  ) {}
}

function validatePart(
  p: Plan["parts"][number],
  plan: Plan,
  remainingLimit: number,
  previous: string,
): { descriptorBytes: number; nextPrevious: string; textBytes: number } {
  if (!Number.isSafeInteger(p.size) || p.size < 0 || p.size > remainingLimit) refuse();
  if (
    plan.direction === "pull" &&
    (!("data" in p) || !(p.data instanceof Uint8Array) || p.data.byteLength !== p.size)
  )
    refuse();
  const descriptor = {
    field: p.field,
    size: p.size,
    ...(p.path !== undefined && { path: p.path }),
  };
  const descriptorBytes = 1 + Buffer.byteLength(deviceJson(descriptor, CODEC_CONTROL_BYTES));
  let nextPrevious = previous;
  if (p.field === "file") {
    if (
      !p.path ||
      p.path <= previous ||
      p.path.includes("\\") ||
      p.path.includes("\0") ||
      p.path.split("/").some((v) => !v || v === "." || v === "..") ||
      !plan.digest
    )
      refuse();
    nextPrevious = p.path;
  } else if (p.path !== undefined || plan.digest !== undefined) refuse();
  if ((p.field === "body" || p.field === "message") && p.size > DEVICE_SERVICE_MAX_MESSAGE)
    refuse();
  if (p.field === "metadata" && (p.size > CODEC_CONTROL_BYTES || !plan.validatePage)) refuse();
  if (plan.direction === "push" && "data" in p) refuse();
  const textBytes =
    p.field === "stdout" || p.field === "stderr" || p.field === "metadata" ? p.size : 0;
  return { descriptorBytes, nextPrevious, textBytes };
}

function validate(plan: Plan) {
  const { parts, limit, digest, direction } = plan;
  if (!Number.isSafeInteger(limit) || limit < 0 || !parts.length) refuse();
  let total = 0,
    text = 0,
    largest = 0;
  let previous = "";
  let descriptors = 1;
  for (const p of parts) {
    const checked = validatePart(p, plan, limit - total, previous);
    descriptors += checked.descriptorBytes;
    if (descriptors > CODEC_CONTROL_BYTES) refuse();
    previous = checked.nextPrevious;
    text += checked.textBytes;
    total += p.size;
    largest = Math.max(largest, p.size);
  }
  if (
    parts.some((p) => p.field === "message" || p.field === "body") &&
    total > DEVICE_SERVICE_MAX_MESSAGE
  )
    refuse();
  if (digest !== undefined && !/^sha256:[0-9a-f]{64}$/.test(digest)) refuse();
  // Hold one destination and one credit page at a time. A write temporarily
  // owns the input snapshot, CodecSink copy and take() copy. A text handoff
  // can retain both UTF-16 pieces and the joined value until the next GC.
  const page = Math.min(largest, CODEC_CREDIT_BYTES);
  const cost = total + 4 * text + (direction === "pull" ? page : 3 * page);
  const laneCost = total + 4 * text + page;
  if (!Number.isSafeInteger(cost) || !Number.isSafeInteger(laneCost)) refuse();
  return { cost, laneCost };
}

function validateMetadata(c: Cursor, data: Buffer, ordinal: number) {
  const raw = textField(data);
  try {
    const page: unknown = JSON.parse(raw);
    if (deviceJson(page, CODEC_CONTROL_BYTES) !== raw || c.validatePage?.(page, ordinal) !== true)
      refuse();
  } catch {
    refuse();
  }
}

// Pull metadata is built locally from primitive credit fields. Measure the same
// maximum-id envelope as checkControlReply without encoding a second binary page.
function validatePull(reply: RpcByteChunk) {
  const envelope = {
    v: VERSION,
    id: Number.MAX_SAFE_INTEGER,
    t: "reply",
    payload: reply.metadata,
  } as const;
  const binary = HEADER_BYTES + reply.bytes.byteLength;
  const length = binary + jsonBytes(envelope, CODEC_CONTROL_BYTES - binary);
  validateCodecFrame({ ...envelope, payload: reply }, length);
}

function verifyFiles(c: Cursor) {
  if (c.digest === undefined) return;
  const files: Record<string, Uint8Array> = Object.create(null);
  for (const part of c.parts) {
    if (!part.path) refuse();
    files[part.path] = part.data;
  }
  if (deviceServiceFilesDigest(files) !== c.digest) refuse();
}

/** One host-created exchange per bound invocation. The host supplies the field
 * plan, method limits and lane budget. No child descriptor allocates storage.
 * The call owner closes the exchange and disposes its binding in finally. */
export class DeviceProviderExchange {
  private readonly active = new Set<Cursor>();
  private readonly scope: CodecScope;
  private readonly binding: Binding;
  private closed = false;
  constructor(
    private readonly codec: CodecInvocation<unknown, unknown>,
    binding: Binding,
    private readonly replica: CodecSinkBudget,
    private readonly lane: CodecSinkBudget,
  ) {
    this.scope = codec.laneScope();
    this.binding = Object.freeze({ ...binding });
    if (
      this.scope.mode !== "org" ||
      !binding.orgId ||
      binding.orgId !== this.scope.orgId ||
      binding.revision !== this.scope.revision ||
      !binding.generation ||
      !binding.deviceId ||
      !binding.method
    )
      refuse();
    binding.signal.throwIfAborted();
    binding.signal.addEventListener("abort", this.close, { once: true });
    codec.signal.addEventListener("abort", this.close, { once: true });
  }
  readonly close = () => {
    if (this.closed) return;
    this.closed = true;
    this.codec.signal.removeEventListener("abort", this.close);
    this.binding.signal.removeEventListener("abort", this.close);
    for (const c of this.active) this.release(c);
    if (!this.codec.signal.aborted) this.codec.close();
  };
  private release(c: Cursor) {
    if (!this.active.delete(c)) return;
    if (c.ticket) this.codec.releaseHandle(c.ticket.handle, this.scope);
    c.ticket = undefined;
    c.parts.length = 0;
    this.replica.release(c.cost);
    this.lane.release(c.laneCost);
  }
  private live(c?: Cursor) {
    const left = this.codec.remainingMs();
    // remainingMs rounds up. Round the reserved tail up as well so a shorter
    // handle cannot outlive its deadline while the broker awaits authority.
    if (c && left <= Math.ceil(this.codec.deadline - c.expiresAt)) {
      this.release(c);
      refuse();
    }
    if (this.closed || this.binding.signal.aborted || (c && !this.active.has(c))) refuse();
  }
  control(frame: RpcRequest) {
    this.live();
    encodeCodecFrame(frame);
    const header = frame.payload instanceof RpcByteChunk ? frame.payload.metadata : frame.payload;
    deviceJson(header, CODEC_CONTROL_BYTES);
  }
  private issue(c: Cursor) {
    if (this.codec.referenceCount >= 16) overload();
    const p = c.parts[c.source];
    if (!p) refuse();
    const handle = this.codec.issueHandle(c, c.expiresAt);
    c.ticket = Object.freeze({
      handle,
      source: c.source,
      field: p.field,
      direction: c.direction,
      size: p.size,
      offset: c.offset,
      sequence: c.sequence,
    });
    return c.ticket;
  }
  open(plan: Plan) {
    this.live();
    if (this.active.size >= 16 || this.codec.referenceCount >= 16) overload();
    const { cost, laneCost } = validate(plan);
    if (!this.replica.reserve(cost)) overload();
    if (!this.lane.reserve(laneCost)) {
      this.replica.release(cost);
      overload();
    }
    const c = new Cursor(
      this,
      plan.direction,
      plan.expiresAt ?? this.codec.deadline,
      plan.digest,
      cost,
      laneCost,
      plan.validatePage,
    );
    this.active.add(c);
    try {
      for (const p of plan.parts) {
        const data =
          "data" in p && p.data instanceof Uint8Array ? Buffer.from(p.data) : Buffer.alloc(p.size);
        if (c.direction === "pull") {
          inspect(data);
          if (p.field === "metadata") validateMetadata(c, data, c.parts.length);
        }
        c.parts.push({
          field: p.field,
          size: p.size,
          ...(p.path !== undefined && { path: p.path }),
          data,
        });
      }
      if (c.direction === "pull") verifyFiles(c);
      return { ticket: this.issue(c), take: () => this.take(c), close: () => this.release(c) };
    } catch (error) {
      this.release(c);
      throw error;
    }
  }
  private async authorize(c: Cursor) {
    this.live(c);
    await this.codec.run(async () => {
      this.live(c);
      await this.binding.check();
      this.live(c);
    });
    this.live(c);
  }
  private async take(c: Cursor): Promise<readonly Value[]> {
    this.live(c);
    if (!c.done || c.direction !== "push") refuse();
    c.done = false;
    try {
      await this.authorize(c);
      this.live(c);
      return c.parts.map(({ field, data }) =>
        field === "stdout" || field === "stderr" || field === "metadata"
          ? textField(data, field === "metadata")
          : data,
      );
    } finally {
      this.release(c);
    }
  }
  private resolveReceiveCursor(requester: CodecScope, meta: unknown) {
    const { handle } = codecValue(credit.pick({ handle: true }).strip(), meta);
    const c = this.codec.resolveHandle(handle, requester);
    if (!c) {
      // A second terminal segment invalidates an upload until it has been handed off.
      for (const pending of this.active)
        if (pending.terminal === handle || pending.ticket?.handle === handle) this.release(pending);
      refuse();
    }
    if (!(c instanceof Cursor) || c.owner !== this || !c.ticket || c.ticket.handle !== handle)
      refuse();
    const expected = c.ticket;
    if (!this.codec.releaseHandle(handle, requester)) refuse();
    c.ticket = undefined;
    return { c, expected };
  }

  private validateSegmentFrame(
    c: Cursor,
    expected: DeviceCredit,
    frame: RpcRequest,
    meta: unknown,
    binary: RpcByteChunk | undefined,
  ) {
    this.control(frame);
    const header = codecValue(z.union([credit, segment]), meta);
    if (
      header.direction !== expected.direction ||
      header.field !== expected.field ||
      header.source !== c.source ||
      header.size !== expected.size ||
      header.sequence !== c.sequence ||
      header.offset !== c.offset
    )
      refuse();
    const p = c.parts[c.source];
    if (!p) refuse();
    const pulling = c.direction === "pull";
    const remaining = p.size - c.offset;
    const count = pulling
      ? Math.min(remaining, CODEC_CREDIT_BYTES)
      : (binary?.bytes.byteLength ?? 0);
    if (
      pulling
        ? binary || "final" in header
        : !("final" in header) ||
          header.final !== (count === remaining) ||
          count > remaining ||
          (!count && remaining)
    )
      refuse();
    return { p, pulling, remaining, count };
  }

  async receive(requester: CodecScope, frame: RpcRequest) {
    this.live();
    if (!this.codec.accepts(requester) || frame.method !== "device.segment") refuse();
    const binary = frame.payload instanceof RpcByteChunk ? frame.payload : undefined;
    const meta = binary ? binary.metadata : frame.payload;
    const { c, expected } = this.resolveReceiveCursor(requester, meta);
    try {
      const { p, pulling, remaining, count } = this.validateSegmentFrame(
        c,
        expected,
        frame,
        meta,
        binary,
      );
      const bytes = binary ? Uint8Array.from(binary.bytes) : undefined;
      await this.authorize(c);
      this.live(c);
      const start = c.offset;
      const final = count === remaining;
      if (bytes) {
        const page = new CodecSink(count);
        try {
          page.write(bytes);
          p.data.set(page.take(), start);
        } finally {
          page.close();
        }
      }
      c.sequence++;
      c.offset += count;
      if (final) {
        if (!pulling) {
          inspect(p.data);
          if (p.field === "metadata") validateMetadata(c, p.data, c.source);
        }
        c.source++;
        c.offset = 0;
      }
      c.done = c.source === c.parts.length;
      if (c.done && !pulling) {
        c.terminal = expected.handle;
        verifyFiles(c);
      }
      const next = c.done ? null : this.issue(c);
      if (!pulling) return checkControlReply({ next });
      const result = { ...expected, final, next };
      const response = count
        ? new RpcByteChunk(result, Uint8Array.from(p.data.subarray(start, start + count)))
        : result;
      if (response instanceof RpcByteChunk) validatePull(response);
      else checkControlReply(response);
      // The RPC serving lane owns the validated page at handoff. Keep the store
      // and page charged through validation, including the terminal reply.
      if (c.done) this.release(c);
      return response;
    } catch (error) {
      this.release(c);
      throw error;
    }
  }
}
