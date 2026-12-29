import {
  PG_ACQUIRE_DROPPED_MAX,
  PG_ACQUIRE_MAX_SECONDS,
  PG_ACQUIRE_SAMPLE_LIMIT,
} from "./pg-acquire-metrics.js";

export const STREAM_FRAME_BYTES = 8 * 1024;
export const VERSION = 1;
export const HEADER_BYTES = 4;
// Bit 31 marks a JSON length followed by JSON metadata and the raw binary tail.
const BINARY_FLAG = 0x8000_0000;
const MAX_METHOD_LENGTH = 64;
const MAX_JSON_DEPTH = 32;
const METHOD = /^[a-z][A-Za-z0-9]*(?:\.[a-z][A-Za-z0-9]*)*$/;
const utf8 = new TextDecoder("utf-8", { fatal: true });

function setupGroupMessage(group: "dialIn" | "devices") {
  return `Isolated extension setup failed. ctx.${group} is unavailable in isolation. Do not read it during setup. Read it only when needed inside in-process provider methods.` as const;
}

const messages = {
  draining: "The isolated extension generation is draining",
  closed: "Isolated RPC channel closed",
  invalid: "Invalid isolated RPC frame",
  overloaded: "Isolated RPC budget exhausted",
  deadline: "Isolated RPC deadline exceeded",
  cancelled: "Isolated RPC call cancelled",
  refused: "Isolated RPC call refused",
  e2b_template_pin: "Cannot verify the original E2B sandbox template",
  failed: "Isolated RPC handler failed",
  initialization_failed: "Isolated extension initialization failed",
  setup_failed: "Isolated extension setup failed",
  setup_dial_in_unavailable: setupGroupMessage("dialIn"),
  setup_devices_unavailable: setupGroupMessage("devices"),
  // Reported by the child (only diagnostic: the extension could pick it for any setup failure;
  // it carries no child string and grants nothing)
  contract_refused:
    "Isolated extension setup refused a provider method its extension point does not define",
} as const;

export type IsolatedRpcErrorCode = keyof typeof messages;

// A child can claim either code. Only select local diagnostic text, never authority or retry policy.
export function setupGroupReason(code: IsolatedRpcErrorCode | undefined) {
  return code === "setup_dial_in_unavailable" || code === "setup_devices_unavailable"
    ? messages[code]
    : undefined;
}

export class IsolatedRpcError extends Error {
  constructor(readonly code: IsolatedRpcErrorCode) {
    super(messages[code]);
    this.name = "IsolatedRpcError";
  }
}

/** Only constructed by the local supervisor. Decoding a wire error never creates one. */
export class LocalLaneDrain extends IsolatedRpcError {
  constructor() {
    super("draining");
  }
}
/** Local evidence from the pre-authorization barrier only. Never decoded from RPC. */
export class SupersededBeforeAdmission extends LocalLaneDrain {
  constructor(
    readonly source: object,
    readonly deadline?: number,
  ) {
    super();
  }
}
export type CancelReason = "draining" | "deadline" | "refused" | "invalid" | "cancelled";

/** The longest sanitized child error message the kernel logs. */
export const CHILD_ERROR_DETAIL_MAX = 300;
/** The longest `detail` an error frame may carry (the receiver sanitizes it again). */
const FRAME_DETAIL_MAX = 1_024;
/**
 * The codes an error frame may carry a child's `detail` with: a `failed` call, and a failed
 * `initialize` (the reason the extension could not start, for the kernel's warn log and the
 * isolation load harness's lane start probe, #2245).
 */
export const DETAIL_CODES: ReadonlySet<IsolatedRpcErrorCode> = new Set([
  "failed",
  "initialization_failed",
]);

/**
 * The child's own error message of a `failed` call or a failed `initialize`, kept beside the
 * error and never in it: the
 * error's message and enumerable fields stay the closed code's, so nothing that returns, records
 * or serializes the error (a caller's answer, an event, an audit record, the logger's error
 * fields) carries child text. Only the kernel's warn log reads it ({@link childErrorDetail}).
 */
const childDetails = new WeakMap<IsolatedRpcError, string>();

/** The child's sanitized message of a `failed` call, for the kernel's warn log only. */
export function childErrorDetail(error: unknown): string | undefined {
  return error instanceof IsolatedRpcError ? childDetails.get(error) : undefined;
}

/**
 * Child error text as the kernel's warn log may hold it: the first line only, control and format
 * characters removed, at most {@link CHILD_ERROR_DETAIL_MAX} characters. Undefined when nothing
 * is left.
 */
export function sanitizeChildErrorDetail(text: unknown): string | undefined {
  if (typeof text !== "string") return undefined;
  const [first = ""] = text.split(/\r\n|[\r\n\u2028\u2029\u0085]/u, 1);
  const clean = first.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "").trim();
  if (clean === "") return undefined;
  const chars = [...clean];
  return chars.length > CHILD_ERROR_DETAIL_MAX
    ? `${chars.slice(0, CHILD_ERROR_DETAIL_MAX - 1).join("")}…`
    : clean;
}

function failedWithDetail(code: IsolatedRpcErrorCode, detail: unknown): IsolatedRpcError {
  const error = new IsolatedRpcError(code);
  const clean = DETAIL_CODES.has(code) ? sanitizeChildErrorDetail(detail) : undefined;
  if (clean !== undefined) childDetails.set(error, clean);
  return error;
}

/** The error an `error` frame rejects its call with: its code, and a sanitized detail if any. */
export function frameError(frame: { code: IsolatedRpcErrorCode; detail?: string }) {
  return failedWithDetail(frame.code, frame.detail);
}

/** One pull response or granted write. Stream owners account for credit per handle. */
export class RpcByteChunk<T = unknown> {
  constructor(
    readonly metadata: T,
    readonly bytes: Uint8Array,
  ) {}
}

type Message = { v: typeof VERSION; id: number };
export type RpcRequest = Message & {
  t: "request";
  method: string;
  payload: unknown;
  timeoutMs: number;
  hardMs?: number;
};
export type RpcFrame =
  | RpcRequest
  | (Message & { t: "data"; payload: RpcByteChunk<number> })
  | (Message & { t: "credit"; bytes: number; events: number })
  /**
   * `pgAcquire`, `pgAcquireFailed` and `pgAcquireDropped` (reply and error): the connection
   * checkout waits of the request's handler, ok and failed, and how many it left out, from the
   * child only when the request asked for them (#1519, {@link RpcTerminal}). `frameCoding` (reply
   * and error): the child's own frame encodes and decodes for a traced request
   * ({@link RpcFrameCodingReport}), diagnostics only.
   */
  | (Message & {
      t: "reply";
      payload: unknown;
      pgAcquire?: number[];
      pgAcquireFailed?: number[];
      pgAcquireDropped?: number;
      frameCoding?: RpcFrameCodingReport;
    })
  /**
   * `detail`: only from a peer configured to send it (the child), only on `failed`: the sanitized
   * message of its handler's own error, for the receiver's warn log (see `childErrorDetail`).
   */
  | (Message & {
      t: "error";
      code: IsolatedRpcErrorCode;
      detail?: string;
      pgAcquire?: number[];
      pgAcquireFailed?: number[];
      pgAcquireDropped?: number;
      frameCoding?: RpcFrameCodingReport;
    })
  | (Message & { t: "cancel"; code?: CancelReason })
  /**
   * A lease renewal (see `IsolatedRpcPeer`): the granting peer extends its leased outgoing
   * request `id` by `timeoutMs` (at most the unary ceiling) from now.
   */
  | (Message & { t: "renew"; timeoutMs: number });

export const isId = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

export const isMethod = (value: unknown): value is string =>
  typeof value === "string" && value.length <= MAX_METHOD_LENGTH && METHOD.test(value);

/** A terminal frame's checkout waits: 1 to {@link PG_ACQUIRE_SAMPLE_LIMIT} bounded seconds. */
const isPgAcquire = (value: unknown): value is number[] =>
  Array.isArray(value) &&
  value.length > 0 &&
  value.length <= PG_ACQUIRE_SAMPLE_LIMIT &&
  value.every(
    (seconds) =>
      typeof seconds === "number" &&
      Number.isFinite(seconds) &&
      seconds >= 0 &&
      seconds <= PG_ACQUIRE_MAX_SECONDS,
  );

/**
 * What a handler attaches to its request's terminal frame, whatever ends it (#1519): its answer,
 * its error, or the cancellation or deadline error the peer answers once it has exited.
 */
export interface RpcTerminal {
  /** The waits of the call's checkouts that got a connection, in seconds (bounded on decode). */
  pgAcquire?: number[];
  /**
   * The waits of its checkouts that failed. Both lists together hold at most
   * {@link PG_ACQUIRE_SAMPLE_LIMIT} samples (one reservoir).
   */
  pgAcquireFailed?: number[];
  /**
   * How many waits the call left out: beyond its reservoir, plus, added by the peer, the ones it
   * could not fit on an answer near the frame limit. An integer from 0 to
   * {@link PG_ACQUIRE_DROPPED_MAX}; anything else fails the frame on decode.
   */
  pgAcquireDropped?: number;
}

/**
 * The child's own frame coding for a traced request (#1519, diagnostics only), on its terminal
 * frame: the time its peer spent encoding and decoding the request's frames (the request, its
 * callbacks and their answers, its stream records and the terminal frame itself), how many, and
 * for a stream the time up to and including its first record's encode.
 */
export interface RpcFrameCodingReport {
  ms: number;
  frames: number;
  firstDataMs?: number;
  /** The request's brokered callbacks that got an answer, and where their time went (#2307). */
  callbacks?: RpcCallbackHops;
  /** The request's own way through the child up to its handler's end (#2307). */
  request?: RpcRequestHop;
}

/**
 * The child's side of a traced request itself (#2307, diagnostics only): `arrivedAt`, on the host
 * wall clock, when the chunk that completed the request arrived; `readMs` from there to its
 * decode, `decodeMs` the decode, `dispatchMs` from the decode to the handler's call and `handleMs`
 * the handler up to its settling. The terminal frame's encode and write follow it.
 */
export interface RpcRequestHop {
  arrivedAt: number;
  readMs: number;
  decodeMs: number;
  dispatchMs: number;
  handleMs: number;
}

export const REQUEST_HOP_FIELDS = ["readMs", "decodeMs", "dispatchMs", "handleMs"] as const;

/**
 * The child's side of a traced request's brokered callbacks (#2307, diagnostics only), summed over
 * those that got an answer. Each callback is timed on the child's clock from the call's entry:
 * `preMs` to its request's encode, `writeMs` from that encode to the write's return, `waitMs` from
 * there to the arrival of the chunk that completed its answer (the kernel's turnaround and the
 * transit both ways), `readMs` from that arrival to the answer's decode and `resumeMs` from the
 * decode to the caller's continuation. The encode and decode themselves are in `ms`.
 */
export interface RpcCallbackHops {
  count: number;
  preMs: number;
  writeMs: number;
  waitMs: number;
  readMs: number;
  resumeMs: number;
}

export const CALLBACK_HOP_FIELDS = ["preMs", "writeMs", "waitMs", "readMs", "resumeMs"] as const;

/** Bounds of a {@link RpcFrameCodingReport} on decode. */
export const FRAME_CODING_MAX_MS = 600_000;
export const FRAME_CODING_MAX_FRAMES = 1_000_000;

const isCodingMs = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= FRAME_CODING_MAX_MS;

const isCallbackHops = (value: unknown): value is RpcCallbackHops =>
  isRecord(value) &&
  Object.keys(value).length === CALLBACK_HOP_FIELDS.length + 1 &&
  Number.isSafeInteger(value.count) &&
  (value.count as number) >= 1 &&
  (value.count as number) <= FRAME_CODING_MAX_FRAMES &&
  CALLBACK_HOP_FIELDS.every((field) => isCodingMs(value[field]));

const isRequestHop = (value: unknown): value is RpcRequestHop =>
  isRecord(value) &&
  Object.keys(value).length === REQUEST_HOP_FIELDS.length + 1 &&
  typeof value.arrivedAt === "number" &&
  Number.isFinite(value.arrivedAt) &&
  value.arrivedAt >= 0 &&
  REQUEST_HOP_FIELDS.every((field) => isCodingMs(value[field]));

const isFrameCoding = (value: unknown): value is RpcFrameCodingReport =>
  isRecord(value) &&
  Object.keys(value).length ===
    2 +
      Number(Object.hasOwn(value, "firstDataMs")) +
      Number(Object.hasOwn(value, "callbacks")) +
      Number(Object.hasOwn(value, "request")) &&
  isCodingMs(value.ms) &&
  Number.isSafeInteger(value.frames) &&
  (value.frames as number) >= 1 &&
  (value.frames as number) <= FRAME_CODING_MAX_FRAMES &&
  (!Object.hasOwn(value, "firstDataMs") || isCodingMs(value.firstDataMs)) &&
  (!Object.hasOwn(value, "callbacks") || isCallbackHops(value.callbacks)) &&
  (!Object.hasOwn(value, "request") || isRequestHop(value.request));

/** A frame's dropped wait count, saturated at {@link PG_ACQUIRE_DROPPED_MAX}. */
export function pgAcquireDropped(count: number): number {
  return Math.min(PG_ACQUIRE_DROPPED_MAX, count);
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export function validateDecoded(value: unknown, depth = 0): void {
  if (depth > MAX_JSON_DEPTH || (typeof value === "number" && !Number.isFinite(value))) {
    throw new IsolatedRpcError("invalid");
  }
  if (value === null || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index++) {
      validateDecoded(value[index], depth + 1);
    }
    return;
  }
  const record = value as Record<string, unknown>;
  for (const key in record) {
    if (Object.hasOwn(record, key)) validateDecoded(record[key], depth + 1);
  }
}

function extractTerminalAttachments(value: Record<string, unknown>): {
  attached: {
    pgAcquire?: number[];
    pgAcquireFailed?: number[];
    pgAcquireDropped?: number;
    frameCoding?: RpcFrameCodingReport;
  };
  attachedCount: number;
} {
  const terminal = value.t === "reply" || value.t === "error";
  const waits = terminal && Object.hasOwn(value, "pgAcquire");
  const failed = terminal && Object.hasOwn(value, "pgAcquireFailed");
  const dropped = terminal && Object.hasOwn(value, "pgAcquireDropped");
  const coded = terminal && Object.hasOwn(value, "frameCoding");
  if (
    (coded && !isFrameCoding(value.frameCoding)) ||
    (waits && !isPgAcquire(value.pgAcquire)) ||
    (failed && !isPgAcquire(value.pgAcquireFailed)) ||
    (waits &&
      failed &&
      (value.pgAcquire as number[]).length + (value.pgAcquireFailed as number[]).length >
        PG_ACQUIRE_SAMPLE_LIMIT) ||
    (dropped &&
      !(
        Number.isSafeInteger(value.pgAcquireDropped) &&
        (value.pgAcquireDropped as number) >= 0 &&
        (value.pgAcquireDropped as number) <= PG_ACQUIRE_DROPPED_MAX
      ))
  )
    throw new IsolatedRpcError("invalid");
  const attached = {
    ...(waits && { pgAcquire: value.pgAcquire as number[] }),
    ...(failed && { pgAcquireFailed: value.pgAcquireFailed as number[] }),
    ...(dropped && { pgAcquireDropped: value.pgAcquireDropped as number }),
    ...(coded && { frameCoding: value.frameCoding as RpcFrameCodingReport }),
  };
  const attachedCount = (waits ? 1 : 0) + (failed ? 1 : 0) + (dropped ? 1 : 0) + (coded ? 1 : 0);
  return { attached, attachedCount };
}

function decodeRequestFrame(
  common: { readonly v: typeof VERSION; readonly id: number },
  value: Record<string, unknown>,
  payload: unknown,
  count: number,
  timeoutMs: number,
  transfers?: ReadonlyMap<string, number>,
): RpcFrame | undefined {
  if (!isMethod(value.method) || !Object.hasOwn(value, "payload") || !isId(value.timeoutMs))
    return undefined;
  const ceiling = transfers?.get(value.method);
  if (ceiling !== undefined) {
    if (
      count !== 7 ||
      !isId(value.hardMs) ||
      value.hardMs > ceiling ||
      value.timeoutMs > value.hardMs
    )
      return undefined;
    return {
      ...common,
      t: "request",
      method: value.method,
      payload,
      timeoutMs: value.timeoutMs,
      hardMs: value.hardMs,
    };
  }
  if (count === 6 && value.timeoutMs <= timeoutMs) {
    return {
      ...common,
      t: "request",
      method: value.method,
      payload,
      timeoutMs: value.timeoutMs,
    };
  }
  return undefined;
}

function decodeErrorFrame(
  common: { readonly v: typeof VERSION; readonly id: number },
  value: Record<string, unknown>,
  binary: boolean,
  count: number,
  attached: ReturnType<typeof extractTerminalAttachments>["attached"],
): RpcFrame | undefined {
  if (binary || typeof value.code !== "string" || !Object.hasOwn(messages, value.code))
    return undefined;
  const validDetail =
    count === 5 &&
    DETAIL_CODES.has(value.code as IsolatedRpcErrorCode) &&
    typeof value.detail === "string" &&
    value.detail.length <= FRAME_DETAIL_MAX;
  if (count !== 4 && !validDetail) return undefined;
  return {
    ...common,
    t: "error",
    code: value.code as IsolatedRpcErrorCode,
    ...(count === 5 && { detail: value.detail as string }),
    ...attached,
  };
}

function decodeCancelFrame(
  common: { readonly v: typeof VERSION; readonly id: number },
  value: Record<string, unknown>,
  binary: boolean,
  count: number,
): RpcFrame | undefined {
  if (binary) return undefined;
  if (count === 3) return { ...common, t: "cancel" };
  if (
    count === 4 &&
    (value.code === "draining" ||
      value.code === "deadline" ||
      value.code === "refused" ||
      value.code === "invalid" ||
      value.code === "cancelled")
  )
    return { ...common, t: "cancel", code: value.code };
  return undefined;
}

function splitFrameBody(
  body: Buffer,
  binary: boolean,
): { json: Buffer; binaryPayload: Buffer | undefined } {
  if (!binary) return { json: body, binaryPayload: undefined };
  if (body.length <= HEADER_BYTES) throw new IsolatedRpcError("invalid");
  const end = body.readUInt32BE() + HEADER_BYTES;
  if (end > body.length) throw new IsolatedRpcError("invalid");
  return { json: body.subarray(HEADER_BYTES, end), binaryPayload: body.subarray(end) };
}

function decodeDataFrame(
  common: { readonly v: typeof VERSION; readonly id: number },
  value: Record<string, unknown>,
  binaryPayload: Buffer | undefined,
  count: number,
): RpcFrame | undefined {
  if (
    count === 4 &&
    isId(value.payload) &&
    binaryPayload?.length &&
    binaryPayload.length <= STREAM_FRAME_BYTES
  ) {
    return { ...common, t: "data", payload: new RpcByteChunk(value.payload, binaryPayload) };
  }
  return undefined;
}

function decodeCreditFrame(
  common: { readonly v: typeof VERSION; readonly id: number },
  value: Record<string, unknown>,
  binary: boolean,
  count: number,
): RpcFrame | undefined {
  if (!binary && count === 5 && isId(value.bytes) && (value.events === 0 || isId(value.events))) {
    return { ...common, t: "credit", bytes: value.bytes, events: value.events };
  }
  return undefined;
}

export function decodeFrame(
  body: Buffer,
  binary: boolean,
  timeoutMs: number,
  transfers?: ReadonlyMap<string, number>,
): RpcFrame {
  const { json, binaryPayload } = splitFrameBody(body, binary);
  const value: unknown = JSON.parse(utf8.decode(json));
  validateDecoded(value);
  if (!isRecord(value) || value.v !== VERSION || !isId(value.id)) {
    throw new IsolatedRpcError("invalid");
  }
  const { attached, attachedCount } = extractTerminalAttachments(value);
  // the frame's own fields, apart from the terminal waits and frame coding
  const count = Object.keys(value).length - attachedCount;
  const common = { v: VERSION, id: value.id } as const;
  const payload = binaryPayload ? new RpcByteChunk(value.payload, binaryPayload) : value.payload;
  let frame: RpcFrame | undefined;
  switch (value.t) {
    case "data":
      frame = decodeDataFrame(common, value, binaryPayload, count);
      break;
    case "credit":
      frame = decodeCreditFrame(common, value, binary, count);
      break;
    case "request":
      frame = decodeRequestFrame(common, value, payload, count, timeoutMs, transfers);
      break;
    case "reply":
      if (count === 4 && Object.hasOwn(value, "payload")) {
        frame = { ...common, t: "reply", payload, ...attached };
      }
      break;
    case "error":
      frame = decodeErrorFrame(common, value, binary, count, attached);
      break;
    case "cancel":
      frame = decodeCancelFrame(common, value, binary, count);
      break;
    case "renew":
      if (!binary && count === 4 && isId(value.timeoutMs) && value.timeoutMs <= timeoutMs) {
        frame = { ...common, t: "renew", timeoutMs: value.timeoutMs };
      }
      break;
  }
  if (!frame) throw new IsolatedRpcError("invalid");
  return frame;
}

function isPlainAscii(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code > 0x7e || code === 0x22 || code === 0x5c) return false;
  }
  return true;
}

function stringBytes(value: string, limit: number): number {
  if (value.length + 2 > limit) throw new IsolatedRpcError("invalid");
  if (isPlainAscii(value)) return value.length + 2;
  // Avoid allocating a second serialized copy of large strings that need no JSON
  // escaping. Unicode mode distinguishes lone surrogates from valid pairs.
  if (value.length >= 1024 && !/["\\\p{Cc}\p{Cs}]/u.test(value))
    return Buffer.byteLength(value) + 2;
  return Buffer.byteLength(JSON.stringify(value));
}

function arrayJsonBytes(value: unknown[], limit: number, depth: number): number {
  if (value.length > limit) throw new IsolatedRpcError("invalid");
  if (Object.getPrototypeOf(value) !== Array.prototype || Object.hasOwn(value, "toJSON")) {
    throw new IsolatedRpcError("invalid");
  }
  let bytes = 2;
  for (let index = 0; index < value.length; index++) {
    if (index !== 0) bytes++;
    const property = Object.getOwnPropertyDescriptor(value, index);
    if (property && !Object.hasOwn(property, "value")) throw new IsolatedRpcError("invalid");
    bytes += jsonBytes(property?.value, limit - bytes, depth + 1);
  }
  return bytes;
}

function objectJsonBytes(value: object, limit: number, depth: number): number {
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== null && prototype !== Object.prototype) throw new IsolatedRpcError("invalid");
  if (Object.hasOwn(value, "toJSON")) throw new IsolatedRpcError("invalid");
  let bytes = 2;
  for (const key of Object.keys(value)) {
    const property = Object.getOwnPropertyDescriptor(value, key);
    if (!property || !Object.hasOwn(property, "value")) throw new IsolatedRpcError("invalid");
    if (property.value === undefined) continue;
    if (bytes !== 2) bytes++;
    bytes += stringBytes(key, limit - bytes) + 1;
    bytes += jsonBytes(property.value, limit - bytes, depth + 1);
  }
  return bytes;
}

/** Refuse deep, cyclic or oversized values before producing a frame-sized string. */
export function jsonBytes(value: unknown, limit: number, depth = 0): number {
  if (depth > MAX_JSON_DEPTH || limit < 1) throw new IsolatedRpcError("invalid");
  if (value === null || value === undefined) return 4;
  switch (typeof value) {
    case "string":
      return stringBytes(value, limit);
    case "boolean":
      return value ? 4 : 5;
    case "number":
      if (!Number.isFinite(value)) throw new IsolatedRpcError("invalid");
      return String(value).length;
    case "object":
      return Array.isArray(value)
        ? arrayJsonBytes(value, limit, depth)
        : objectJsonBytes(value, limit, depth);
    default:
      throw new IsolatedRpcError("invalid");
  }
}

/** Bound the serialized snapshot before copying any event into the stream. */
export function encodeRecord(value: unknown, limit: number) {
  if (jsonBytes(value, limit) > limit) throw new IsolatedRpcError("invalid");
  const json = JSON.stringify(value);
  const length = Buffer.byteLength(json);
  if (length > limit) throw new IsolatedRpcError("invalid");
  const record = Buffer.allocUnsafe(length + 4);
  record.writeUInt32BE(length);
  record.write(json, 4);
  return record;
}

export function readFrameHeader(header: Buffer): { length: number; binary: boolean } {
  const encoded = header.readUInt32BE();
  const binary = encoded >= BINARY_FLAG;
  return { length: binary ? encoded - BINARY_FLAG : encoded, binary };
}

export function encodeFrame(frame: RpcFrame, maxBytes: number, remaining: number): Buffer {
  const binary =
    "payload" in frame && frame.payload instanceof RpcByteChunk ? frame.payload : undefined;
  if (binary && !(binary.bytes instanceof Uint8Array)) throw new IsolatedRpcError("invalid");
  const frameForJson = binary ? { ...frame, payload: binary.metadata ?? null } : frame;
  const binaryBytes = binary ? HEADER_BYTES + binary.bytes.byteLength : 0;
  if (jsonBytes(frameForJson, maxBytes - binaryBytes) + binaryBytes > maxBytes) {
    throw new IsolatedRpcError("invalid");
  }
  const json = JSON.stringify(frameForJson);
  const jsonLength = Buffer.byteLength(json);
  const length = jsonLength + binaryBytes;
  if (length > maxBytes) throw new IsolatedRpcError("invalid");
  if (length > remaining) throw new IsolatedRpcError("overloaded");
  const bytes = Buffer.allocUnsafe(HEADER_BYTES + length);
  bytes.writeUInt32BE(length + (binary ? BINARY_FLAG : 0), 0);
  const jsonStart = binary ? HEADER_BYTES * 2 : HEADER_BYTES;
  if (binary) bytes.writeUInt32BE(jsonLength, HEADER_BYTES);
  bytes.write(json, jsonStart, jsonLength, "utf8");
  if (binary) bytes.set(binary.bytes, jsonStart + jsonLength);
  return bytes;
}
