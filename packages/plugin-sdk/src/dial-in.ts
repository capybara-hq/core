/**
 * The dial-in channel: the kernel's generic way for a machine to connect to a deployment and
 * serve one device of a `device-provider@2` extension that declares `permissions.dialIn`. The
 * kernel signs the machine in, holds its socket on the gateway role, bounds every frame by the
 * negotiated size and relays the frames' opaque `body` between the machine and the device's
 * provider. The gateway consumes reserved network access observations itself on
 * authenticated device connections. Never forward those observations to a plugin.
 */

import { z } from "zod";
import { memberCount } from "./device-control-fields.js";
import { DEVICE_DIAL_IN_PROTOCOL, parseDeviceFrame } from "./device-protocol.js";
import { DEVICE_SERVICE_ID_RE, type DeviceStream, deviceExecTagTime } from "./device-provider.js";
import { DialInProtocolError } from "./dial-in-error.js";
import {
  LOCAL_SESSION_READ_MAX_FRAME_BYTES,
  type LocalSessionReadReply,
  type LocalSessionReadRequest,
  parseLocalSessionReadReply,
  parseLocalSessionReadRequest,
} from "./local-session-read.js";
import {
  type ServiceNetworkAccessAck,
  serviceNetworkAccessAckSchema,
} from "./service-network-access.js";

export { DialInProtocolError };

/**
 * A dial-in protocol: `<name>/<major>`, a lower-case name of 1 to 41 characters and a major
 * version from 1 to 9999 (for example `capybara-device/10`). A machine's hello must name exactly
 * the protocol of the provider serving its device.
 */
export const DIAL_IN_PROTOCOL_RE = /^[a-z][a-z0-9-]{0,40}\/[1-9][0-9]{0,3}$/;

/**
 * The credit, in messages, each side of a dial-in stream starts with for the other: a side sends a
 * `stream-data` only while it holds credit, and grants more with `stream-credit` as it consumes
 * messages, so one stream cannot fill the connection and starve the machine's other frames.
 */
export const DIAL_IN_STREAM_INITIAL_CREDIT = 8;

/**
 * The stream frames both sides send ({@link DialInChannel.openStream}). `data` is one whole message
 * in standard base64; the frame, like every frame, fits the connection's `maxFrameBytes`. On a
 * connection whose hello and ready both set `binaryStreamData`, both sides send `stream-data` as
 * a binary WebSocket message instead ({@link encodeDialInStreamData}: no base64, no JSON).
 */
export type DialInStreamFrame =
  | { type: "stream-data"; streamId: string; data: string }
  /** Grants the peer `messages` more `stream-data` frames on the stream. */
  | { type: "stream-credit"; streamId: string; messages: number }
  /** Either side ends the stream; no frame of it follows. */
  | { type: "stream-close"; streamId: string; reason: string };

/** A command tag, installed service or tree from the original enrollment. */
export type DebtWork = { tag: string } | { service: string; placementId: string; treeId?: string };
/** A fresh, bounded challenge. A reboot covers the locked snapshot without enumerating work. */
export interface DebtChallenge {
  type: "debt.settle";
  attempt: string;
  machineId: string;
  newMachineId: string;
  bootId: string;
  currentBootId: string;
  work: DebtWork[];
}
/** Individually proven exits in challenge order, or reboot with an empty list. */
export interface DebtEvidence {
  type: "debt.settled";
  attempt: string;
  machineId: string;
  ok: true;
  mode: "reboot" | "exact";
  bootId: string;
  work: DebtWork[];
}
/** The proof is a lowercase hex Ed25519 signature over debtProofBytes. */
export type DebtReceipt =
  | { type: "debt.settled"; attempt: string; machineId: string; ok: false }
  | (DebtEvidence & { proof: string });

/** A frame from the machine. The kernel checks the envelope; `body` is the provider's. */
export type DialInMachineFrame =
  | DebtReceipt
  | {
      /** The first frame after the socket opens. */
      type: "hello";
      /** Must equal the serving provider's `permissions.dialIn.protocol`. */
      protocol: string;
      /** Random per run of the machine's program, the same on each of its connections. */
      programRunId: string;
      program: {
        version: string;
        os: string;
        arch: string;
        bootId?: string;
        /** Raw Ed25519 public key in lowercase hex, pinned for settlement only. */
        debtCommitment?: string;
        /** At most 16 prior machine IDs with local evidence. Hints only. */
        debtOrigins?: string[];
        /**
         * Display only. Absence means unknown. This report never authorizes a start or
         * proves an exit. Linux tries a systemd user scope, then a writable, owned cgroup
         * v2 subtree. Otherwise it tracks the process group, session, PID and start time
         * as on macOS. A live fallback reports a containment event.
         */
        containment?: "cgroup" | "process-group";
      };
      /**
       * The largest frame, in UTF-8 bytes, the machine accepts; `binaryStreamData`: the machine
       * sends and accepts binary `stream-data` ({@link encodeDialInStreamData}) once the kernel's
       * ready says so too.
       */
      transport: { maxFrameBytes: number; binaryStreamData?: true };
      body: unknown;
    }
  /**
   * Protocol 10 receipt for this connection's outstanding `settle` only. Echo both UUIDs.
   * Only a reboot settles: it covers the original enrollment's exact snapshot. On the same boot
   * the answer is `ok: false` (legacy work recorded no containment, so no exit is provable).
   * Never resume legacy work.
   */
  | { type: "settled"; fence: string; challenge: string; ok: false }
  | { type: "settled"; fence: string; challenge: string; ok: true; proof: "reboot"; bootId: string }
  /** Connection-local registration or reply. Never forward to a provider or store as an RPC result. */
  | { type: "local-session-read"; body: LocalSessionReadReply }
  /** The answer to the kernel's `req` with the same `id`. */
  | { type: "res"; id: string; body: unknown }
  /** An unsolicited frame, handed to {@link DialInHandler.onFrame}. */
  | { type: "event"; body: unknown }
  /** The answer to the kernel's `stream-open`: the machine opened the stream, or why not. */
  | { type: "stream-opened"; streamId: string; ok: boolean; error?: string }
  | DialInStreamFrame;

/**
 * Check the current envelope from {@link parseDialInMachineFrame} against its authenticated
 * provider. The transport offer is lost when the provider normalizes device features.
 * Negotiation alone never authorizes service access or establishes process state.
 */
export function offersLocalObservationV1(provider: string, frame: DialInMachineFrame): boolean {
  return offersHostFeature(provider, frame, "localObservationV1");
}

/** Check this authenticated hello only. A transport offer grants no access to a session. */
export function offersLocalSessionReadV1(provider: string, frame: DialInMachineFrame): boolean {
  return offersHostFeature(provider, frame, "localSessionReadV1");
}

function offersHostFeature(
  provider: string,
  frame: DialInMachineFrame,
  feature: "localObservationV1" | "localSessionReadV1",
): boolean {
  if (
    provider !== "device-local" ||
    frame.type !== "hello" ||
    frame.protocol !== DEVICE_DIAL_IN_PROTOCOL
  )
    return false;
  const body = frame.body;
  if (!body || typeof body !== "object" || !("features" in body)) return false;
  const features = body.features;
  if (
    !Array.isArray(features) ||
    !features.includes(feature) ||
    !features.every((f) => typeof f === "string")
  )
    return false;
  try {
    const hello = parseDeviceFrame(body, "hello");
    return hello.consent.hostServices && hello.features?.includes("hostServices") === true;
  } catch {
    return false;
  }
}

/** A frame from the kernel to the machine. */
export type DialInKernelFrame =
  | DebtChallenge
  /** Only a final committed proof permits deleting the corresponding local key. */
  | { type: "debt.complete"; attempt: string; machineId: string; newMachineId: string }
  /**
   * Protocol 10 only, after hello validation and before provider admission or `ready`.
   * The kernel supplies the enrollment fence and a fresh challenge for this attempt.
   * Failed, missing, late or mismatched replies keep the machine unavailable.
   */
  | {
      type: "settle";
      fence: string;
      challenge: string;
      evidence: { bootId: string; operationIds: string[] };
    }
  /**
   * The kernel accepted the hello (the provider's `onHello` answered ok). `maxFrameBytes` is the
   * connection's effective frame capacity: the smaller of the machine's `transport.maxFrameBytes`
   * and the kernel's limit. Neither side sends a larger frame on this connection.
   */
  | {
      type: "ready";
      /** Authenticated enrollment for the protocol 10 settlement key. */
      machineId?: string;
      connectionId: string;
      maxFrameBytes: number;
      /**
       * Set when the machine's hello offered it: from now on both sides send `stream-data` only
       * as binary messages ({@link encodeDialInStreamData}).
       */
      binaryStreamData?: true;
      /** Only for this authenticated connection after {@link offersLocalObservationV1} succeeds. */
      localObservationV1?: true;
      /** Only for this authenticated connection after {@link offersLocalSessionReadV1} succeeds. */
      localSessionReadV1?: true;
    }
  /** Read or check on this connection only, after session read negotiation. */
  | { type: "local-session-read"; body: LocalSessionReadRequest }
  /**
   * A provider request. `deadlineMs` is the RPC timeout. Only the kernel sets
   * `transportBoundMs` at send from this connection's conservative timing bound.
   * Refuse service network leases without a reliable bound or sufficient remaining budget.
   */
  | { type: "req"; id: string; deadlineMs: number; transportBoundMs?: number; body: unknown }
  /** The kernel no longer waits for request `id` (aborted or timed out). */
  | { type: "cancel"; id: string }
  /** The machine should finish its work and disconnect (`drain`) or stop at once (`stop`). */
  | { type: "stop"; reason: "drain" | "stop" }
  /** Opens a stream on the machine; `body` names the target in the provider's protocol. */
  | { type: "stream-open"; streamId: string; body: unknown }
  | ServiceNetworkAccessAck
  | DialInStreamFrame;

/** Ids, `programRunId` and `bootId`: 1 to 128 letters, digits, `.`, `_`, `:` and `-`. */
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const id = z.string().regex(ID_RE);
const label = z.string().min(1).max(64);
// Both values are generated by the server. Require the canonical lowercase RFC UUID form.
const settlementId = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
const settlement = { fence: settlementId, challenge: settlementId };
const osBoot = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
const workId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const debtWork = z.union([
  z.strictObject({ tag: z.string().refine((tag) => deviceExecTagTime(tag) !== null) }),
  z.strictObject({
    service: z.string().regex(DEVICE_SERVICE_ID_RE),
    placementId: workId,
    treeId: workId.optional(),
  }),
]);
function workKey(item: z.infer<typeof debtWork>) {
  return JSON.stringify(
    "tag" in item ? [item.tag] : [item.service, item.placementId, item.treeId ?? null],
  );
}
// Zod array size checks run after member parsing. Reject by length before
// allocating an output entry or a validation issue for each untrusted item.
function boundedList<T extends z.ZodType>(element: T, limit: number) {
  return z.preprocess(
    (value) => (Array.isArray(value) && value.length <= limit ? value : null),
    z.array(element),
  );
}
const workList = boundedList(debtWork, 4096).refine(
  (items) => new Set(items.map(workKey)).size === items.length,
);
const debtIds = { attempt: settlementId, machineId: settlementId };
const debtPair = { ...debtIds, newMachineId: settlementId };
const debtChallenge = z
  .strictObject({
    type: z.literal("debt.settle"),
    ...debtPair,
    bootId: osBoot,
    currentBootId: osBoot,
    work: workList,
  })
  .refine(
    (c) =>
      c.machineId !== c.newMachineId &&
      (c.bootId.toLowerCase() === c.currentBootId.toLowerCase()) === c.work.length > 0,
  );
const debtResponse = { type: z.literal("debt.settled"), ...debtIds };
const debtSuccess = {
  ...debtResponse,
  ok: z.literal(true),
  mode: z.enum(["reboot", "exact"]),
  bootId: osBoot,
  work: workList,
};
const debtReceipt = z.union([
  z.strictObject({ ...debtResponse, ok: z.literal(false) }),
  z
    .strictObject({ ...debtSuccess, proof: z.string().regex(/^[a-f0-9]{128}$/) })
    .refine((r) => (r.mode === "exact") === r.work.length > 0),
]);

/**
 * Domain-separated bytes for the settlement-only Ed25519 key. Bind both
 * enrollments, both boots, the single-use attempt and the ordered work sets.
 * Never sign an unverified exit. The caller checks local proof or the pinned key.
 */
export function debtProofBytes(challenge: DebtChallenge, evidence: DebtEvidence): Uint8Array {
  const c = debtChallenge.parse(challenge);
  const e = z
    .strictObject({
      ...debtSuccess,
      proof: z
        .string()
        .regex(/^[a-f0-9]{128}$/)
        .optional(),
    })
    .parse(evidence);
  if (
    e.attempt !== c.attempt ||
    e.machineId !== c.machineId ||
    e.bootId.toLowerCase() !== c.currentBootId.toLowerCase() ||
    (e.mode === "exact") !== c.work.length > 0 ||
    (e.mode === "exact") !== e.work.length > 0
  )
    throw new TypeError("Debt evidence does not match challenge");
  const keys = c.work.map(workKey);
  let index = 0;
  for (const item of e.work) {
    const key = workKey(item);
    while (index < keys.length && keys[index] !== key) index++;
    if (index++ === keys.length) throw new TypeError("Debt evidence must be an ordered subset");
  }
  return new TextEncoder().encode(
    JSON.stringify([
      `${DEVICE_DIAL_IN_PROTOCOL}/debt.settled`,
      c.attempt,
      c.machineId,
      c.newMachineId,
      c.bootId,
      c.currentBootId,
      keys,
      e.mode,
      e.bootId,
      e.work.map(workKey),
    ]),
  );
}

const operationIds = z
  .array(id)
  .max(4096)
  .refine((ids) => new Set(ids).size === ids.length);
const receipt = { type: z.literal("settled"), ...settlement };
const settledFrame = z.union([
  z.strictObject({ ...receipt, ok: z.literal(false) }),
  z.strictObject({ ...receipt, ok: z.literal(true), proof: z.literal("reboot"), bootId: osBoot }),
]);

// a frame without a body is malformed (JSON has no undefined, so this is a missing key)
const body = z.unknown().refine((v) => v !== undefined, "body is required");
// standard base64, padded; empty is an empty message
const base64 = z
  .string()
  .regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/, "data must be base64");
const reason = z.string().max(500);
const streamFrames = [
  z.strictObject({ type: z.literal("stream-data"), streamId: id, data: base64 }),
  z.strictObject({
    type: z.literal("stream-credit"),
    streamId: id,
    messages: z.number().int().min(1).max(1_000_000),
  }),
  z.strictObject({ type: z.literal("stream-close"), streamId: id, reason }),
] as const;

function sessionReadFrame<T>(decode: (value: unknown) => T | undefined) {
  return z.strictObject({
    type: z.literal("local-session-read"),
    body: z
      .unknown()
      .transform(decode)
      .refine((value) => value !== undefined),
  });
}

const machineFrame = z.discriminatedUnion("type", [
  sessionReadFrame(parseLocalSessionReadReply),
  z.strictObject({
    type: z.literal("hello"),
    protocol: z
      .string()
      .regex(DIAL_IN_PROTOCOL_RE)
      .refine(
        (value) => !value.startsWith("capybara-device/") || value === DEVICE_DIAL_IN_PROTOCOL,
      ),
    programRunId: id,
    program: z.strictObject({
      version: label,
      os: label,
      arch: label,
      bootId: id.optional(),
      debtCommitment: z
        .string()
        .regex(/^[a-f0-9]{64}$/)
        .optional(),
      debtOrigins: boundedList(settlementId, 16)
        .refine((ids) => new Set(ids).size === ids.length)
        .optional(),
      containment: z.enum(["cgroup", "process-group"]).optional(),
    }),
    transport: z.strictObject({
      maxFrameBytes: z.number().int().min(1024).max(Number.MAX_SAFE_INTEGER),
      binaryStreamData: z.literal(true).optional(),
    }),
    body,
  }),
  z.strictObject({ type: z.literal("res"), id, body }),
  z.strictObject({ type: z.literal("event"), body }),
  z.strictObject({
    type: z.literal("stream-opened"),
    streamId: id,
    ok: z.boolean(),
    error: reason.optional(),
  }),
  ...streamFrames,
]);

/**
 * Strictly parses one machine frame: the text must be at most `maxBytes` UTF-8 bytes (checked
 * before `JSON.parse`), an object of a known `type` with exactly that type's keys. Session read
 * bodies are normalized. Provider bodies stay opaque. Throws {@link DialInProtocolError}.
 * A `maxBytes` that is not a positive integer throws a `RangeError`.
 */
export function parseDialInMachineFrame(text: string, maxBytes: number): DialInMachineFrame {
  const frame = parseFrame(machineFrame, text, maxBytes) as DialInMachineFrame;
  if (
    frame.type === "event" &&
    typeof frame.body === "object" &&
    frame.body !== null &&
    "type" in frame.body &&
    frame.body.type === "service.network.access" &&
    memberCount(text) !== 2 + Object.keys(frame.body).length
  )
    throw new DialInProtocolError("Invalid network access event members");
  // A successful host stop is a flat three-field receipt in {ok,result}.
  // Reject duplicate keys before the relay can mistake the last value for proof.
  if (
    frame.type === "res" &&
    typeof frame.body === "object" &&
    frame.body !== null &&
    "result" in frame.body
  ) {
    const result = frame.body.result;
    if (
      typeof result === "object" &&
      result !== null &&
      "machineId" in result &&
      "placementId" in result &&
      "service" in result &&
      Object.keys(result).length === 3 &&
      Object.keys(frame.body).length === 2 &&
      memberCount(text) !== 8
    )
      throw new DialInProtocolError("Invalid host stop receipt members");
  }
  return frame;
}

const STRICT_MEMBER_KINDS = new Set([
  "local-session-read",
  "debt.settled",
  "debt.settle",
  "debt.complete",
  "ready",
  "hello",
]);

function selectFrameSchema(schema: z.ZodType, kind: unknown): z.ZodType {
  if (schema === machineFrame && kind === "settled") return settledFrame;
  if (schema === machineFrame && kind === "debt.settled") return debtReceipt;
  return schema;
}

function countObjectMembers(root: unknown): number {
  const stack: unknown[] = [root];
  let members = 0;
  while (stack.length) {
    const value = stack.pop();
    if (value === null || typeof value !== "object") continue;
    if (!Array.isArray(value)) members += Object.keys(value).length;
    for (const child of Object.values(value))
      if (child !== null && typeof child === "object") stack.push(child);
  }
  return members;
}

function parseFrame(schema: z.ZodType, text: string, maxBytes: number): unknown {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1)
    throw new RangeError(`maxBytes must be a positive integer, got ${maxBytes}`);
  // a UTF-16 code unit is at least one UTF-8 byte: the length alone may already decide it
  if (text.length > maxBytes) throw new DialInProtocolError(`frame exceeds ${maxBytes} bytes`);
  const bytes = new TextEncoder().encode(text).byteLength;
  if (bytes > maxBytes) throw new DialInProtocolError(`frame exceeds ${maxBytes} bytes`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new DialInProtocolError("frame is not valid JSON");
  }
  const kind =
    typeof parsed === "object" && parsed !== null && "type" in parsed ? parsed.type : undefined;
  if (kind === "local-session-read" && bytes > LOCAL_SESSION_READ_MAX_FRAME_BYTES)
    throw new DialInProtocolError("Session read frame too large");
  const r = selectFrameSchema(schema, kind).safeParse(parsed);
  if (typeof kind === "string" && STRICT_MEMBER_KINDS.has(kind)) {
    if (!r.success) throw new DialInProtocolError("Invalid dial-in frame");
    if (memberCount(text) !== countObjectMembers(parsed))
      throw new DialInProtocolError("Duplicate dial-in member");
  }
  if (!r.success) {
    const issue = r.error.issues[0];
    const at = issue?.path.length ? ` at ${issue.path.join(".")}` : "";
    throw new DialInProtocolError(`invalid dial-in frame${at}: ${issue?.message ?? "malformed"}`);
  }
  if (
    parsed !== null &&
    typeof parsed === "object" &&
    "type" in parsed &&
    (parsed.type === "settle" || parsed.type === "settled")
  ) {
    if (memberCount(text) !== Object.keys(parsed).length + (parsed.type === "settle" ? 2 : 0))
      throw new DialInProtocolError("duplicate settlement member");
  }
  return r.data;
}

const kernelFrame = z.discriminatedUnion("type", [
  sessionReadFrame(parseLocalSessionReadRequest),
  debtChallenge,
  z
    .strictObject({ type: z.literal("debt.complete"), ...debtPair })
    .refine((c) => c.machineId !== c.newMachineId),
  z.strictObject({
    type: z.literal("settle"),
    ...settlement,
    evidence: z.strictObject({ bootId: osBoot, operationIds }),
  }),
  z.strictObject({
    type: z.literal("ready"),
    machineId: settlementId.optional(),
    connectionId: id,
    maxFrameBytes: z.number().int().min(1024).max(Number.MAX_SAFE_INTEGER),
    binaryStreamData: z.literal(true).optional(),
    localObservationV1: z.literal(true).optional(),
    localSessionReadV1: z.literal(true).optional(),
  }),
  z.strictObject({
    type: z.literal("req"),
    id,
    deadlineMs: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
    transportBoundMs: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
    body,
  }),
  z.strictObject({ type: z.literal("cancel"), id }),
  z.strictObject({ type: z.literal("stop"), reason: z.enum(["drain", "stop"]) }),
  z.strictObject({ type: z.literal("stream-open"), streamId: id, body }),
  serviceNetworkAccessAckSchema,
  ...streamFrames,
]);

/**
 * The machine's side of {@link parseDialInMachineFrame}: strictly parses one kernel frame, at most
 * `maxBytes` UTF-8 bytes (checked before `JSON.parse`), an object of a known `type` with exactly
 * that type's keys. Session read bodies are normalized.
 * Provider bodies stay opaque. Throws {@link DialInProtocolError}; a `maxBytes`
 * that is not a positive integer throws a `RangeError`.
 */
export function parseDialInKernelFrame(text: string, maxBytes: number): DialInKernelFrame {
  const frame = parseFrame(kernelFrame, text, maxBytes) as DialInKernelFrame;
  if (
    frame.type === "service.network.access.ack" &&
    memberCount(text) !== Object.keys(frame).length
  )
    throw new DialInProtocolError("Duplicate network access receipt member");
  return frame;
}

/** The first byte of a binary `stream-data` message. */
export const DIAL_IN_STREAM_DATA_TAG = 1;

/**
 * One `stream-data` as a binary WebSocket message, for a connection whose hello and ready set
 * `binaryStreamData`: the tag {@link DIAL_IN_STREAM_DATA_TAG}, the stream id's length in bytes (one
 * byte), the id in ASCII, then the message's bytes as they are. Like every frame it must fit the
 * connection's `maxFrameBytes` (its byte length). Throws a `RangeError` for an id that is not a
 * dial-in id.
 */
export function encodeDialInStreamData(streamId: string, data: Uint8Array): Uint8Array {
  if (!ID_RE.test(streamId)) throw new RangeError(`not a dial-in stream id: ${streamId}`);
  const out = new Uint8Array(2 + streamId.length + data.byteLength);
  out[0] = DIAL_IN_STREAM_DATA_TAG;
  out[1] = streamId.length;
  for (let i = 0; i < streamId.length; i++) out[2 + i] = streamId.charCodeAt(i);
  out.set(data, 2 + streamId.length);
  return out;
}

/**
 * Reads a binary `stream-data` message ({@link encodeDialInStreamData}); `data` is a view into
 * `message`. Throws {@link DialInProtocolError} for anything else: another tag, a truncated
 * header, an id that is not a dial-in id.
 */
export function decodeDialInStreamData(message: Uint8Array): {
  streamId: string;
  data: Uint8Array;
} {
  if (message.byteLength < 2 || message[0] !== DIAL_IN_STREAM_DATA_TAG)
    throw new DialInProtocolError("binary frame is not stream-data");
  const len = message[1] as number;
  if (message.byteLength < 2 + len)
    throw new DialInProtocolError("binary stream-data is truncated");
  let streamId = "";
  for (let i = 0; i < len; i++) streamId += String.fromCharCode(message[2 + i] as number);
  if (!ID_RE.test(streamId)) throw new DialInProtocolError("binary stream-data has an invalid id");
  return { streamId, data: message.subarray(2 + len) };
}

/**
 * The provider's side of the dial-in channel: `DeviceProvider.dialIn`, required when the extension
 * declares `permissions.dialIn = { protocol: "<name>/<major>" }`.
 */
export interface DialInHandler {
  /**
   * Called on the gateway replica after authentication and any required settlement.
   * `connection` names the authenticated organization, machine and connection.
   */
  onHello(
    deviceId: string,
    hello: unknown,
    signal: AbortSignal,
    connection: DialInConnectionInfo,
  ): Promise<{ ok: true } | { ok: false; code: string; message: string }>;
  /** Unsolicited frames from the machine (not responses to requests), with their connection. */
  onFrame?(deviceId: string, frame: unknown, connection: DialInConnectionInfo): Promise<void>;
  /**
   * The connection whose hello this provider accepted closed. `connection` is that connection's,
   * so a `replaced` close names the old machine, never the one that replaced it.
   * Resolve after cleanup. The gateway releases the lease before awaiting this notification.
   */
  onClose?(
    deviceId: string,
    reason: "offline" | "replaced" | "revoked" | "deleted",
    connection: DialInConnectionInfo,
  ): Promise<void>;
}

/** The authenticated identity for a {@link DialInHandler} call. */
export interface DialInConnectionInfo {
  /** The organization resolved from the device credential. Use it to own the first hello row. */
  orgId: string;
  /**
   * The kernel's id of the signed-in machine (its credential): a machine signing in again to the
   * same device, or another machine replacing it, gets another id.
   */
  machineId: string;
  /** The connection id, the same the kernel sends to the machine in `ready`. */
  connectionId: string;
}

/**
 * `ctx.dialIn` (requires `permissions.dialIn`): talks to the machines serving this extension's
 * devices. Each call checks that the device is served by the calling extension.
 *
 * For requests and stream opens, `expectedConnectionId` is an optional restriction to
 * the exact UUID received as `connection.connectionId` in {@link DialInHandler.onHello}.
 * Resolve the holder normally. Reject malformed values and refuse to send or open if
 * the current connection differs, including after a reconnect. This check can only
 * narrow delivery. Never use it to select a connection or bypass other fences.
 */
export interface DialInChannel {
  /**
   * Sends `frame` as the body of a `req` and resolves the body of the machine's `res`. Throws
   * {@link DeviceOfflineError} when no machine holds the device within the reconnect grace,
   * {@link DialInAnswerTimeoutError} when the machine stayed connected but sent no answer within
   * `timeoutMs` plus a short margin (the outcome is unknown), and `DeviceRequestNotSentError` when
   * the request provably never reached the machine (given up while still queued).
   */
  request(
    deviceId: string,
    frame: unknown,
    opts: { timeoutMs: number; signal?: AbortSignal; expectedConnectionId?: string },
  ): Promise<unknown>;
  online(deviceId: string): Promise<boolean>;
  /**
   * The negotiated frame capacity of the machine's current connection: the `maxFrameBytes` the
   * kernel sent in that connection's `ready` (the smaller of the machine's announced
   * `transport.maxFrameBytes` and the deployment's limit). A provider sizes its request bodies
   * and the answers it asks for by it: a `req` frame larger than this is refused. Null when no
   * machine holds the device now. Read from shared state at every call, so a reconnect with
   * another capacity shows at once; it can change between this call and a later request.
   */
  capacity(deviceId: string): Promise<{ maxFrameBytes: number } | null>;
  stop(deviceId: string, reason: "drain" | "stop"): Promise<void>;
  /**
   * Opens a stream to the machine serving the device: sends `stream-open` with `body` (the
   * target, in the provider's protocol) and resolves once the machine answers `stream-opened` ok.
   * Stream frames go straight over the machine's socket, never through shared state, so this
   * works only on the gateway replica holding that socket: elsewhere it throws
   * {@link DialInStreamElsewhereError}. Throws {@link DeviceOfflineError} when no machine holds the
   * device. Each message must fit the connection's frame capacity once base64-encoded in a
   * `stream-data` frame. `signal` bounds the opening only.
   */
  openStream(
    deviceId: string,
    body: unknown,
    opts: { signal: AbortSignal; expectedConnectionId?: string },
  ): Promise<DeviceStream>;
}

/**
 * {@link DialInChannel.openStream} was called on a replica that does not hold the machine's
 * socket: the caller must reach the holding gateway replica instead.
 */
export class DialInStreamElsewhereError extends Error {
  readonly code = "device.stream_elsewhere";

  constructor(deviceId: string, opts?: { cause?: unknown }) {
    super(
      `Device ${deviceId}'s machine is connected to another gateway replica; open the stream there.`,
      opts && "cause" in opts ? { cause: opts.cause } : undefined,
    );
    this.name = "DialInStreamElsewhereError";
  }
}

/**
 * `ctx.devices` (requires `provides: ["device-provider@2"]`): what a device provider tells the
 * kernel about its devices.
 */
export interface DevicesCtx {
  /**
   * The device's report (`DeviceProvider.report`) may have changed: the kernel reads the report
   * again and stores it. When the revision changed, it invalidates what was approved against the
   * old one; when only display text changed under the same revision, the new text is stored and no
   * approval is invalidated.
   */
  reportChanged(deviceId: string): Promise<void>;
  /**
   * A host service on the device emitted an event (a `service.event` message of the dial-in
   * protocol). Resolves once the kernel stored it; the provider acks the device only then
   * (`{ op: "service.event.ack", name, seq }`), and a rejected call is not acked (the device resends
   * it). `seq` is the device's numbering (from 1, rising by 1 per device and service).
   */
  serviceEvent(args: {
    deviceId: string;
    service: string;
    seq: number;
    body: Uint8Array;
  }): Promise<void>;
}

/** No machine serves the device (it is not connected, and did not reconnect within the grace). */
export class DeviceOfflineError extends Error {
  readonly code = "device.offline";

  constructor(deviceId: string, opts?: { cause?: unknown }) {
    super(
      `Device ${deviceId} is offline: no machine is connected for it. Reconnect the machine and retry.`,
      opts && "cause" in opts ? { cause: opts.cause } : undefined,
    );
    this.name = "DeviceOfflineError";
  }
}

/** Recognizes {@link DeviceOfflineError} by name and code, so another SDK copy's error matches. */
export function isDeviceOfflineError(e: unknown): e is DeviceOfflineError {
  return (
    e instanceof Error &&
    e.name === "DeviceOfflineError" &&
    (e as { code?: unknown }).code === "device.offline"
  );
}

/**
 * The machine stayed connected but sent no answer within the request's deadline plus a short
 * margin (`ctx.dialIn.request`): it may have run the request, so the outcome is unknown. A cancel
 * was queued for it.
 */
export class DialInAnswerTimeoutError extends Error {
  readonly code = "device.answer_timeout";

  constructor(deadlineMs: number, opts?: { cause?: unknown }) {
    super(
      `The connected machine did not answer within the request's deadline of ${Math.ceil(deadlineMs / 1000)} s; the outcome is unknown, check the device and retry`,
      opts && "cause" in opts ? { cause: opts.cause } : undefined,
    );
    this.name = "DialInAnswerTimeoutError";
  }
}

/** Recognizes {@link DialInAnswerTimeoutError} by name and code, so another SDK copy's error matches. */
export function isDialInAnswerTimeoutError(e: unknown): e is DialInAnswerTimeoutError {
  return (
    e instanceof Error &&
    e.name === "DialInAnswerTimeoutError" &&
    (e as { code?: unknown }).code === "device.answer_timeout"
  );
}
