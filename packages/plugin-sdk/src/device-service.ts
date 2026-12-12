/**
 * The device service socket protocol: how a device provider (or the machine program serving a
 * dial-in device) talks to a service it started with `DeviceProvider.ensureService`. Every
 * provider and every service speaks it, so a service runs the same on every provider.
 *
 * The provider starts the service with {@link DEVICE_SERVICE_SOCKET_ENV} naming the unix socket
 * the service listens on and {@link DEVICE_SERVICE_STATE_ENV} naming its state directory (the
 * only place it may write besides the workspace downloads). The spec's files are written before
 * start into the service's code directory: a directory the service can only read where the
 * provider can separate code from state, else the state directory. On a connection,
 * both sides exchange length-prefixed messages ({@link encodeServiceMessage}). The first message
 * from the provider is JSON whose `kind` is one of {@link SERVICE_CONNECTION_KINDS}:
 *
 * - A {@link ServiceRequestEnvelope}: the next provider message is the request body; the service
 *   answers with exactly one message and closes the connection.
 * - `{"kind":"stream"}`: both sides keep exchanging messages until either side closes.
 *
 * **Viewer streams.** On a stream the kernel opens for a viewer (a person's panel, through a
 * viewer ticket), the first stream message after `{"kind":"stream"}` is written by the kernel, not
 * the panel: the viewer context {@link DeviceServiceViewerContext},
 * `{"kind":"viewer","conversationId":"<id>","rootConversationId":"<id>"}`, naming the ticket's
 * conversation (checked at mint to be owned by the viewing person) and the root of its
 * conversation tree (the conversation itself outside sub-agents). The panel's own messages
 * follow, unchanged and in order. A service reads only that first message as context
 * ({@link parseViewerContext}); a later message of the same shape comes from the panel and is
 * never context. Providers and the device program pass the viewer context through like any
 * stream message.
 *
 * **Service events.** A host service may also emit events: it connects to the unix socket named
 * by {@link DEVICE_SERVICE_EVENT_SOCKET_ENV} and writes frames ({@link encodeServiceEventFrame}),
 * each a length-prefixed JSON message `{"seq":<int>,"body":"<base64>"}`. The device reports them
 * to the kernel as `service.event` messages; the kernel stores them and delivers them to the
 * extension's `onServiceEvent` handler.
 * The service can also send a {@link ServiceVerifyFrame} on this socket. The machine answers
 * with a {@link ServiceVerifiedFrame} carrying the same id.
 *
 * **Event seqs.** The seq an event is delivered with is the device's: it numbers the events of a
 * service in the order it accepts them, starting at 1 and rising by exactly 1 per (device,
 * service), kept across restarts of the service and across a stop and start of it. The seq a
 * service writes in its frame is not relayed. The device keeps each event until the provider
 * acknowledges it (`{ op: "service.event.ack", name, seq }`, sent once `ctx.devices.serviceEvent`
 * resolved) and resends what is unacknowledged; the kernel stores each seq once and delivers in
 * seq order, waiting for a missing seq at most a few minutes before it skips past it with a
 * warning.
 *
 * **Kernel requests.** Besides the extension's own requests (`ctx.deviceAccess.request`), the
 * kernel sends two request bodies of its own: the roll check ({@link DEVICE_SERVICE_ROLL_CHECK})
 * and the conversation-deleted notice ({@link encodeConversationDeleted}).
 */

import { DEVICE_SERVICE_ID_RE, LOOPBACK_MAX_PORTS_PER_SERVICE } from "./device-provider.js";
import { OPERATION_RULES_MAX_APPROVALS } from "./device-rules.js";
import {
  parseSignedApproval,
  SIGNING_KEY_ID_RE,
  type SignedApproval,
  STATEMENT_DIGEST_ID_RE,
  scopeIssue,
  VERIFY_REASONS,
  type VerifyReason,
} from "./device-signed-approval.js";
import type { JsonValue } from "./ui.js";

/**
 * The network a device service runs under (`service.ensure`): the device's network setting plus
 * the service's live loopback port grants, which let it reach the loopback grant hosts
 * (`LOOPBACK_GRANT_HOSTS`) on exactly those ports. The set is always sent whole, so an absent or
 * empty one closes every loopback port again.
 */
export interface DeviceServiceNetwork {
  kind: "open-public" | "allowlist";
  hosts: string[];
  /**
   * Live granted loopback ports, sorted ascending, unique, 1–65535, at most
   * {@link LOOPBACK_MAX_PORTS_PER_SERVICE}.
   */
  loopbackPorts?: number[];
}

/**
 * Strictly parses a set of loopback ports ({@link DeviceServiceNetwork.loopbackPorts}): an array
 * of unique integers 1–65535, at most {@link LOOPBACK_MAX_PORTS_PER_SERVICE}; returns a sorted
 * copy. Throws a `TypeError` naming `what` otherwise.
 */
export function parseLoopbackPorts(value: unknown, what: string): number[] {
  if (!Array.isArray(value)) throw new TypeError(`${what} must be an array of ports`);
  if (value.length > LOOPBACK_MAX_PORTS_PER_SERVICE)
    throw new TypeError(`${what} lists at most ${LOOPBACK_MAX_PORTS_PER_SERVICE} ports`);
  const seen = new Set<number>();
  for (const p of value) {
    if (typeof p !== "number" || !Number.isInteger(p) || p < 1 || p > 65535)
      throw new TypeError(`${what} must list integer ports from 1 to 65535`);
    if (seen.has(p)) throw new TypeError(`${what} lists port ${p} twice`);
    seen.add(p);
  }
  return [...seen].sort((a, b) => a - b);
}

/**
 * The request body the kernel sends a running service before restarting it on new files (an
 * upgraded extension, {@link DeviceServiceRollCheck}). A service that answers
 * `{"busy":true,"reason":"…"}` is kept running (a person is using it); the kernel asks again at a
 * later ensure. Any other answer, an error or no answer within a few seconds lets the restart go
 * ahead, so a service that does not know the check is restarted as before. Every service gets
 * this body on its request connection, so a service must ignore a request body it does not know
 * (answer an error, act on nothing), never treat an arbitrary body as a command.
 */
export const DEVICE_SERVICE_ROLL_CHECK = '{"capybara":"roll-check"}';

/** A service's answer to {@link DEVICE_SERVICE_ROLL_CHECK}. */
export interface DeviceServiceRollCheck {
  /** True while restarting now would lose something a person is doing (a takeover, a handoff). */
  busy: boolean;
  /** What keeps it busy, for the kernel's log. */
  reason?: string;
}

/** Whether `body` is the kernel's {@link DEVICE_SERVICE_ROLL_CHECK} request. */
export function isRollCheck(body: Uint8Array | string): boolean {
  const text = typeof body === "string" ? body : new TextDecoder().decode(body);
  try {
    const v = JSON.parse(text) as unknown;
    return (
      typeof v === "object" && v !== null && (v as { capybara?: unknown }).capybara === "roll-check"
    );
  } catch {
    return false;
  }
}

/** Reads a service's answer to the roll check: busy only for `{"busy":true}` (never throws). */
export function parseRollCheck(body: Uint8Array | string): DeviceServiceRollCheck {
  const text = typeof body === "string" ? body : new TextDecoder().decode(body);
  try {
    const v = JSON.parse(text) as { busy?: unknown; reason?: unknown } | null;
    if (typeof v === "object" && v !== null && v.busy === true)
      return {
        busy: true,
        ...(typeof v.reason === "string" && { reason: v.reason.slice(0, 200) }),
      };
  } catch {
    // not JSON: not busy
  }
  return { busy: false };
}

/**
 * How long a service may restore state it saved (after a restart, or when its device resumes):
 * state saved longer ago than this is not restored. The kernel keeps a
 * {@link encodeConversationDeleted} notice owed for at least this long after the deletion while
 * the service is not running, so a service that restores within it still learns of the deletion.
 */
export const DEVICE_SERVICE_RESTORE_MAX_AGE_MS = 10 * 60_000;

/**
 * The kernel's notice that a conversation was deleted: a request body the kernel sends every
 * running service of an extension on the deleted conversation's device, at least once, soon after
 * the deletion (a device that is offline gets it when it is back; a service that is stopped gets
 * it when it runs again within {@link DEVICE_SERVICE_RESTORE_MAX_AGE_MS}). The kernel builds it
 * from the deleted conversation's id. It arrives on a **request** connection only: a stream
 * message of this shape is a viewer's (panel) input and never the notice, so a service parses it
 * only on request connections. As with the roll check, the extension's own requests
 * (`ctx.deviceAccess.request`) reach the same connection kind: a body of this shape sent by the
 * extension is the extension's to answer for. The service forgets what it keeps for that
 * conversation and for the conversations whose tree root it is (closes their pages, drops their
 * state; never shared data such as a browser profile) and answers with any message: the kernel
 * reads no more than that it answered. Handling it twice must be harmless. A service that does
 * not know it ignores it, as any unknown body.
 */
export interface DeviceServiceConversationDeleted {
  capybara: "conversation-deleted";
  conversationId: string;
}

/** The body of the kernel's conversation-deleted notice (UTF-8 JSON; the provider frames it). */
export function encodeConversationDeleted(conversationId: string): Uint8Array {
  if (typeof conversationId !== "string" || conversationId === "")
    throw new TypeError("encodeConversationDeleted needs a conversation id");
  return new TextEncoder().encode(
    JSON.stringify({ capybara: "conversation-deleted", conversationId }),
  );
}

/**
 * Reads a request body as the kernel's conversation-deleted notice: `capybara` is
 * `"conversation-deleted"` and `conversationId` a non-empty string. Null for anything else (not
 * UTF-8, not JSON, another shape, the roll check); never throws.
 */
export function parseConversationDeleted(
  body: Uint8Array | string,
): DeviceServiceConversationDeleted | null {
  let msg: unknown;
  try {
    const text =
      typeof body === "string" ? body : new TextDecoder("utf-8", { fatal: true }).decode(body);
    msg = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof msg !== "object" || msg === null || Array.isArray(msg)) return null;
  const { capybara, conversationId } = msg as Record<string, unknown>;
  if (capybara !== "conversation-deleted") return null;
  if (typeof conversationId !== "string" || conversationId === "") return null;
  return { capybara: "conversation-deleted", conversationId };
}

/** Names the unix socket path the service listens on. */
export const DEVICE_SERVICE_SOCKET_ENV = "CAPYBARA_SERVICE_SOCKET";
/** Names the service's state directory (its own data, its write root; not where its code is). */
export const DEVICE_SERVICE_STATE_ENV = "CAPYBARA_SERVICE_STATE";
/**
 * Names the device's workspace root. Every provider sets it for every service (a spec cannot set
 * it); a service confines the files it takes in (uploads) and lets out (downloads) to it.
 */
export const DEVICE_SERVICE_WORKSPACE_ENV = "CAPYBARA_SERVICE_WORKSPACE";
/**
 * Names the service's install directory, where the provider gives it one (device-local does;
 * absent elsewhere): a place for what the service fetches once and then only runs, such as a
 * browser, apart from its state. The service may write it until it creates the regular file
 * {@link DEVICE_SERVICE_INSTALL_SEAL} in it; from its next start on the directory is read only
 * for the service, so nothing the service later runs (a compromised browser included) can
 * replace what was installed. The provider empties it at every start that does not find it
 * sealed under the service's current files (unsealed, or a plugin upgrade since; under its
 * {@link DEVICE_SERVICE_INSTALL_KEY_FILE} where the service ships one), so a service
 * installs afresh while unsealed and never trusts what it finds there. The process that seals
 * keeps its write access until it exits, so a service runs no untrusted input (no web page) while
 * unsealed, seals only a complete install and then exits; the next start, reviewed again, runs it
 * read only.
 */
export const DEVICE_SERVICE_INSTALL_ENV = "CAPYBARA_SERVICE_INSTALL";
/** The file that seals a service's install directory ({@link DEVICE_SERVICE_INSTALL_ENV}). */
export const DEVICE_SERVICE_INSTALL_SEAL = ".sealed";
/**
 * A service file naming what its install directory holds ({@link DEVICE_SERVICE_INSTALL_ENV}): one
 * line matching {@link DEVICE_SERVICE_INSTALL_KEY_RE}, such as the browser revision. capybara-device
 * (the device-local provider's machine program, capybara-hq/plugins#311) keeps such installs in a
 * machine-wide cache of the OS user and keys them by it instead of by the service's files, so a
 * plugin upgrade that keeps the key reuses the sealed install, and so do the other devices of the
 * same deployment (its URL's origin and path) on that machine. Services of other deployments,
 * platforms or launch environments never see it. The provider still hands an unsealed install out
 * empty and private to one start, publishes it only once the service exits sealed (every link
 * inside it, no hard link, no special file) and verifies it before every reuse. It assumes the
 * unsealed install is the service's own code running no untrusted input, as the seal does: a
 * child that left its process group could still write through an open file after the digest
 * (the next reuse's verification catches it). Absent (or malformed): the install is keyed by the
 * files.
 */
export const DEVICE_SERVICE_INSTALL_KEY_FILE = "capybara-install-key";
/** What {@link DEVICE_SERVICE_INSTALL_KEY_FILE} holds: lower case, so it is one name on every file system. */
export const DEVICE_SERVICE_INSTALL_KEY_RE = /^[a-z0-9][a-z0-9._+-]{0,127}$/;
/**
 * Names the Mach service allowances the provider's sandbox gives the service (macOS: device-local
 * sets it, a spec cannot). Its value {@link DEVICE_SERVICE_MACH_CHROMIUM} means the full Chromium
 * build can start there (its `MachPortRendezvousServer` check-in is allowed); absent, a service
 * must not count on it (an older capybara-device refuses it).
 */
export const DEVICE_SERVICE_MACH_ENV = "CAPYBARA_SERVICE_MACH";
/** {@link DEVICE_SERVICE_MACH_ENV}'s value for the full Chromium build's Mach services. */
export const DEVICE_SERVICE_MACH_CHROMIUM = "chromium";
/** The largest message body, in bytes, either side may send on a service connection. */
export const DEVICE_SERVICE_MAX_MESSAGE = 8 * 1024 * 1024;
/** The kinds a connection's first message may name. */
export const SERVICE_CONNECTION_KINDS = ["request", "stream"] as const;

/** A service connection kind ({@link SERVICE_CONNECTION_KINDS}). */
export type ServiceConnectionKind = (typeof SERVICE_CONNECTION_KINDS)[number];

const HEADER = 4;

/**
 * Frames one message: a 4-byte big-endian length followed by `body`. Throws a `RangeError` for a
 * body above {@link DEVICE_SERVICE_MAX_MESSAGE}.
 */
export function encodeServiceMessage(body: Uint8Array): Uint8Array {
  if (body.byteLength > DEVICE_SERVICE_MAX_MESSAGE)
    throw new RangeError(
      `service message of ${body.byteLength} bytes exceeds ${DEVICE_SERVICE_MAX_MESSAGE} bytes`,
    );
  const out = new Uint8Array(HEADER + body.byteLength);
  new DataView(out.buffer).setUint32(0, body.byteLength);
  out.set(body, HEADER);
  return out;
}

/**
 * Splits a byte stream into the messages {@link encodeServiceMessage} framed, whatever the chunk
 * boundaries. `push` returns the messages completed by `chunk` (copies, safe to keep). A declared
 * length above {@link DEVICE_SERVICE_MAX_MESSAGE} throws a `RangeError` as soon as the header is
 * read; the connection should then be closed (the decoder is not usable afterwards).
 */
export class ServiceMessageDecoder {
  // unread bytes, oldest first from index `first`; `pending` is their total length
  private chunks: Uint8Array[] = [];
  private first = 0;
  private pending = 0;
  // the declared length of the message being read, once its header is complete
  private need: number | null = null;

  push(chunk: Uint8Array): Uint8Array[] {
    if (chunk.byteLength > 0) {
      this.chunks.push(chunk.slice());
      this.pending += chunk.byteLength;
    }
    const out: Uint8Array[] = [];
    for (;;) {
      if (this.need === null) {
        if (this.pending < HEADER) break;
        const header = this.take(HEADER);
        const len = new DataView(header.buffer, header.byteOffset, HEADER).getUint32(0);
        if (len > DEVICE_SERVICE_MAX_MESSAGE)
          throw new RangeError(
            `service message of ${len} bytes exceeds ${DEVICE_SERVICE_MAX_MESSAGE} bytes`,
          );
        this.need = len;
      }
      if (this.pending < this.need) break;
      out.push(this.take(this.need));
      this.need = null;
    }
    return out;
  }

  /** Removes the first `n` (at most `pending`) bytes into one new array, copying each byte once. */
  private take(n: number): Uint8Array {
    const out = new Uint8Array(n);
    let at = 0;
    while (at < n) {
      // never undefined: callers take at most `pending` bytes
      const head = this.chunks[this.first];
      if (head === undefined) break;
      const k = Math.min(head.byteLength, n - at);
      out.set(head.subarray(0, k), at);
      at += k;
      if (k === head.byteLength) this.first++;
      else this.chunks[this.first] = head.subarray(k);
    }
    // drop consumed chunks in one go (no per-chunk shift)
    if (this.first > 64 || this.first === this.chunks.length) {
      this.chunks = this.chunks.slice(this.first);
      this.first = 0;
    }
    this.pending -= n;
    return out;
  }
}

/**
 * The first stream message of a viewer stream, written by the kernel (see the protocol above):
 * the ticket's conversation and the root of its conversation tree.
 */
export interface DeviceServiceViewerContext {
  kind: "viewer";
  conversationId: string;
  rootConversationId: string;
}

/** The body of the viewer context stream message (UTF-8 JSON; the provider frames it). */
export function encodeViewerContext(ctx: DeviceServiceViewerContext): Uint8Array {
  return new TextEncoder().encode(
    JSON.stringify({
      kind: "viewer",
      conversationId: ctx.conversationId,
      rootConversationId: ctx.rootConversationId,
    }),
  );
}

/**
 * Reads a stream message body as the viewer context: `kind` is `"viewer"` and both ids are
 * non-empty strings; only those three fields are returned. Null for anything else (not UTF-8,
 * not JSON, another shape).
 */
export function parseViewerContext(body: Uint8Array | string): DeviceServiceViewerContext | null {
  let msg: unknown;
  try {
    const text =
      typeof body === "string" ? body : new TextDecoder("utf-8", { fatal: true }).decode(body);
    msg = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof msg !== "object" || msg === null || Array.isArray(msg)) return null;
  const { kind, conversationId, rootConversationId } = msg as Record<string, unknown>;
  if (kind !== "viewer") return null;
  if (typeof conversationId !== "string" || conversationId === "") return null;
  if (typeof rootConversationId !== "string" || rootConversationId === "") return null;
  return { kind: "viewer", conversationId, rootConversationId };
}

/** The environment variable naming the unix socket for host service events and verification. */
export const DEVICE_SERVICE_EVENT_SOCKET_ENV = "CAPYBARA_SERVICE_EVENT_SOCKET";

/** The largest event body a frame carries. */
export const DEVICE_SERVICE_EVENT_MAX_BODY = 256 * 1024;

/** Limits for verifying approvals on the event socket. */
export const HOST_SERVICE_VERIFY_LIMITS = Object.freeze({
  /** UTF-8 bytes of a full SignedApproval as compact JSON. The statement itself is at most 16,384 bytes. */
  approvalBytes: 20_480,
  /** UTF-8 bytes of the statement as compact JSON. */
  statementBytes: 16_384,
  /** Attempts per second per service. The machine replies `rate_limited` above this rate. */
  verifiesPerSecond: 20,
});

/** The first message on a request connection. The service verifies approvals on its event socket. */
export interface ServiceRequestEnvelope {
  kind: "request";
  approvals?: SignedApproval[];
}

/** A service event, with its service-local sequence and decoded body. */
export interface ServiceEventFrame {
  seq: number;
  body: Uint8Array;
}

/** A service's verification request. Its correlation id matches `^[A-Za-z0-9_-]{1,128}$`. */
export interface ServiceVerifyFrame {
  op: "verify";
  id: string;
  approval: SignedApproval;
}

/**
 * A machine verdict. Compare `digest` with the approval's statement digest before using the
 * claims. A refusal may omit the digest if the machine could not compute it. A delegation's
 * scope is its entry for the calling service, when present.
 */
export type ServiceVerifyResult =
  | { valid: false; reason: ServiceVerifyRefusal; digest?: string }
  | ({
      valid: true;
      digest: string;
      service: string;
      issuedAt: number;
      expiresAt: number;
      conversationId?: string;
      taskId?: string;
      keyId: string;
      clientName: string;
    } & (
      | { kind: "host-call"; scope: JsonValue; lifetime: "call" }
      | { kind: "delegation"; scope?: JsonValue; lifetime: "conversation" | "device" }
    ));

/**
 * Why the machine refused a service's verification: a {@link VerifyReason}, or `rate_limited`
 * (more than {@link HOST_SERVICE_VERIFY_LIMITS} `verifiesPerSecond` attempts: not checked).
 */
export type ServiceVerifyRefusal = VerifyReason | "rate_limited";

/** The machine's answer to a {@link ServiceVerifyFrame}, echoing its id. */
export interface ServiceVerifiedFrame {
  op: "verified";
  id: string;
  result: ServiceVerifyResult;
}

const SERVICE_TEXT = new TextEncoder();
const SERVICE_JSON = new TextDecoder("utf-8", { fatal: true });
const encodeServiceJson = (value: unknown): Uint8Array =>
  SERVICE_TEXT.encode(JSON.stringify(value));
const readServiceJson = (body: Uint8Array): unknown => JSON.parse(SERVICE_JSON.decode(body));

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function onlyFields(value: Record<string, unknown>, fields: readonly string[]): boolean {
  return Object.keys(value).every((key) => fields.includes(key));
}

function parseServiceApproval(value: unknown): SignedApproval {
  const approval = parseSignedApproval(value);
  if (encodeServiceJson(approval).length > HOST_SERVICE_VERIFY_LIMITS.approvalBytes)
    throw new RangeError("Service approval exceeds the envelope byte limit");
  if (encodeServiceJson(approval.statement).length > HOST_SERVICE_VERIFY_LIMITS.statementBytes)
    throw new RangeError("Service approval exceeds the statement byte limit");
  return approval;
}

function parseRequestEnvelope(value: unknown): ServiceRequestEnvelope {
  if (!record(value) || value.kind !== "request" || !onlyFields(value, ["kind", "approvals"]))
    throw new TypeError("Invalid service request envelope");
  if (value.approvals === undefined) return { kind: "request" };
  if (!Array.isArray(value.approvals) || value.approvals.length > OPERATION_RULES_MAX_APPROVALS)
    throw new TypeError(
      `Service request needs an array of at most ${OPERATION_RULES_MAX_APPROVALS} approvals`,
    );
  return { kind: "request", approvals: value.approvals.map(parseServiceApproval) };
}

/** Encodes the request envelope as UTF-8 JSON, ready for {@link encodeServiceMessage}. */
export function encodeServiceRequestEnvelope(envelope: ServiceRequestEnvelope): Uint8Array {
  return encodeServiceJson(parseRequestEnvelope(envelope));
}

/** Reads an unframed request envelope. Returns null for malformed JSON, fields or approvals. */
export function parseServiceRequestEnvelope(body: Uint8Array): ServiceRequestEnvelope | null {
  if (body.byteLength > DEVICE_SERVICE_MAX_MESSAGE) return null;
  try {
    return parseRequestEnvelope(readServiceJson(body));
  } catch {
    return null;
  }
}

/** Encodes a complete length-prefixed verification request. */
export function encodeServiceVerifyFrame(frame: ServiceVerifyFrame): Uint8Array {
  if (!isFrameId(frame.id)) throw new TypeError("Invalid service verification id");
  return encodeServiceMessage(
    encodeServiceJson({
      op: "verify",
      id: frame.id,
      approval: parseServiceApproval(frame.approval),
    }),
  );
}

/** Encodes a complete length-prefixed verification answer. Throws for a malformed answer. */
export function encodeServiceVerifiedFrame(frame: ServiceVerifiedFrame): Uint8Array {
  const parsed = parseVerifiedFrame(frame);
  if (!parsed) throw new TypeError("Invalid service verification answer");
  return encodeServiceMessage(encodeServiceJson(parsed));
}

const VERIFIED_FIELDS = [
  "valid",
  "digest",
  "kind",
  "service",
  "scope",
  "lifetime",
  "issuedAt",
  "expiresAt",
  "conversationId",
  "taskId",
  "keyId",
  "clientName",
];

const FRAME_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const isFrameId = (value: unknown): value is string =>
  typeof value === "string" && FRAME_ID_RE.test(value);
const isStatementDigest = (value: unknown): value is string =>
  typeof value === "string" && STATEMENT_DIGEST_ID_RE.test(value);
const timestamp = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function parseVerifyResult(value: unknown): ServiceVerifyResult | null {
  if (!record(value)) return null;
  const { digest } = value;
  if (value.valid === false) {
    const reason = ([...VERIFY_REASONS, "rate_limited"] as const).find(
      (reason) => reason === value.reason,
    );
    if (!reason || !onlyFields(value, ["valid", "reason", "digest"])) return null;
    if (digest !== undefined && !isStatementDigest(digest)) return null;
    return { valid: false, reason, ...(digest !== undefined && { digest }) };
  }
  if (value.valid !== true || !onlyFields(value, VERIFIED_FIELDS)) return null;
  const {
    kind,
    service,
    lifetime,
    issuedAt,
    expiresAt,
    conversationId,
    taskId,
    keyId,
    clientName,
  } = value;
  const scope = value.scope as JsonValue | undefined;
  if (
    !isStatementDigest(digest) ||
    typeof service !== "string" ||
    !DEVICE_SERVICE_ID_RE.test(service) ||
    !timestamp(issuedAt) ||
    !timestamp(expiresAt) ||
    expiresAt <= issuedAt ||
    (conversationId !== undefined && !isFrameId(conversationId)) ||
    (taskId !== undefined && !isFrameId(taskId)) ||
    typeof keyId !== "string" ||
    !SIGNING_KEY_ID_RE.test(keyId) ||
    typeof clientName !== "string" ||
    clientName.length === 0 ||
    clientName.length > 200 ||
    (scope !== undefined && scopeIssue(scope))
  )
    return null;
  const claims = {
    valid: true as const,
    digest,
    service,
    issuedAt,
    expiresAt,
    ...(conversationId !== undefined && { conversationId }),
    ...(taskId !== undefined && { taskId }),
    keyId,
    clientName,
  };
  if (kind === "host-call" && lifetime === "call" && scope !== undefined)
    return { ...claims, kind, lifetime, scope };
  if (kind === "delegation" && (lifetime === "conversation" || lifetime === "device"))
    return { ...claims, kind, lifetime, ...(scope !== undefined && { scope }) };
  return null;
}

/**
 * Frames one service event: a length-prefixed JSON message `{ seq, body }` with the body in
 * base64. The `seq` is the service's own count (the device numbers relayed events itself). Throws a `RangeError` for a `seq` that is not a non-negative safe integer or a body
 * above {@link DEVICE_SERVICE_EVENT_MAX_BODY}.
 */
export function encodeServiceEventFrame(e: { seq: number; body: Uint8Array }): Uint8Array {
  if (!Number.isSafeInteger(e.seq) || e.seq < 0)
    throw new RangeError("service event seq must be a non-negative safe integer");
  if (e.body.byteLength > DEVICE_SERVICE_EVENT_MAX_BODY)
    throw new RangeError(
      `service event body of ${e.body.byteLength} bytes exceeds ${DEVICE_SERVICE_EVENT_MAX_BODY} bytes`,
    );
  const json = JSON.stringify({ seq: e.seq, body: Buffer.from(e.body).toString("base64") });
  return encodeServiceMessage(new TextEncoder().encode(json));
}

function readServiceFrame(b: Uint8Array): Record<string, unknown> | null {
  if (b.byteLength < HEADER) return null;
  const len = new DataView(b.buffer, b.byteOffset, b.byteLength).getUint32(0);
  if (len !== b.byteLength - HEADER || len > DEVICE_SERVICE_MAX_MESSAGE) return null;
  try {
    const msg = readServiceJson(b.subarray(HEADER));
    return record(msg) ? msg : null;
  } catch {
    return null;
  }
}

/** Reads an event or verification request from the service. Requires one complete frame. */
export function parseServiceFrameFromService(
  b: Uint8Array,
): ServiceEventFrame | ServiceVerifyFrame | null {
  const msg = readServiceFrame(b);
  if (!msg) return null;
  if (onlyFields(msg, ["seq", "body"])) return parseEvent(msg);
  const { op, id } = msg;
  if (op !== "verify" || !isFrameId(id) || !onlyFields(msg, ["op", "id", "approval"])) return null;
  try {
    return { op, id, approval: parseServiceApproval(msg.approval) };
  } catch {
    return null;
  }
}

function parseVerifiedFrame(msg: unknown): ServiceVerifiedFrame | null {
  if (!record(msg) || !onlyFields(msg, ["op", "id", "result"])) return null;
  const { op, id } = msg;
  if (op !== "verified" || !isFrameId(id)) return null;
  const result = parseVerifyResult(msg.result);
  return result ? { op, id, result } : null;
}

/** Reads a verification answer from the machine. Requires one complete frame. */
export function parseServiceFrameFromMachine(b: Uint8Array): ServiceVerifiedFrame | null {
  return parseVerifiedFrame(readServiceFrame(b));
}

function parseEvent({ seq, body }: Record<string, unknown>): ServiceEventFrame | null {
  if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 0) return null;
  if (
    typeof body !== "string" ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(body)
  )
    return null;
  const bytes = new Uint8Array(Buffer.from(body, "base64"));
  if (bytes.byteLength > DEVICE_SERVICE_EVENT_MAX_BODY) return null;
  return { seq, body: bytes };
}
