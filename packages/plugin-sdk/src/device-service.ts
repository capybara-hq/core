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
 * - A {@link ServiceControlEnvelope} from the kernel. Reply with one JSON acknowledgement
 *   and close. Never interpret plugin request bytes as a control.
 * - A `ServiceNetworkEnvelope` from the supervisor. Close retired contexts before
 *   replying with the matching receipt. Keep proxy credentials on this socket only.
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
 * stream message. Select a private context only by this exact conversation, never its root.
 * Browser also requires the kernel-written browserScopeId. Close viewer connections on retirement.
 *
 * **Service events.** A host service may also emit events: it connects to the unix socket named
 * by {@link DEVICE_SERVICE_EVENT_SOCKET_ENV} and writes frames ({@link encodeServiceEventFrame}),
 * each a length-prefixed JSON message `{"seq":<int>,"body":"<base64>"}`. The device reports them
 * to the kernel as `service.event` messages; the kernel stores them and delivers them to the
 * extension's `onServiceEvent` handler.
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

import {
  type AnswerDecision,
  EXTERNAL_OPTION_ID_RE,
  parsePendingAnswer,
  parseTargetLaunch,
  type TargetLaunch,
} from "./conversation-target.js";
import { controlId, memberCount, strictRecord } from "./device-control-fields.js";
import { parseTreeStop, type TreeStop } from "./device-controls.js";
import { validateSandboxPathShape } from "./device-provider.js";
import { parseServiceNetworkRoute, type ServiceNetworkRoute } from "./service-network.js";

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
 * The trusted active placement ID set by the supervisor on host daemon startup.
 * Preserve it across ordinary restarts. Refuse tree work if it is missing or mismatched.
 * A plugin environment, admission or control message can never select or rotate a placement.
 */
export const DEVICE_SERVICE_PLACEMENT_ENV = "CAPYBARA_SERVICE_PLACEMENT";
/**
 * Maximum distinct tree IDs in one local-agents placement. Reserve each ID before launch.
 * Include pending, live and stopped trees, including stops received before launch. At the
 * limit durably seal against new launches and request replacement without evicting entries
 * or stopping live siblings. Continue controls and cleanup. A sealed placement can acknowledge
 * an unrecorded stop without allocating a row only when it can prove the tree absent.
 */
export const LOCAL_AGENT_PLACEMENT_TREE_LIMIT = 4096;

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
/**
 * Maximum combined file size in one service spec (10 MiB). A cold dial-in start must fit
 * the base64 files and metadata in maxFrameBytes (16 MiB by default). The isolated child
 * paces file uploads to the default RPC request rate. Lower or shared limits can still
 * prevent delivery. See #2485.
 */
export const DEVICE_SERVICE_FILES_MAX_BYTES = 10 * 1024 * 1024;
/** The largest message body, in bytes, either side may send on a service connection. */
export const DEVICE_SERVICE_MAX_MESSAGE = 8 * 1024 * 1024;
/** The kinds a connection's first message may name. */
export const SERVICE_CONNECTION_KINDS = ["request", "stream", "stopTree", "network"] as const;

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
  /**
   * Required own field for browser.browser only. The kernel rechecks after openStream
   * and sends this before either pump starts. Null explicitly selects shared browsing.
   * A private viewer requires the exact live scope UUID for this conversation.
   * Browser must refuse missing or mismatched bindings before forwarding any frames,
   * pin the target for the whole stream and close on retirement. Omit for other services.
   */
  browserScopeId?: string | null;
}

function viewerBinding(
  value: object,
  conversationId: string,
): Pick<DeviceServiceViewerContext, "browserScopeId"> {
  const field = Object.getOwnPropertyDescriptor(value, "browserScopeId");
  if (!field) return {};
  if (!("value" in field)) throw new TypeError("Expected a Browser binding data property");
  if (field.value === null) return { browserScopeId: null };
  const route = parseServiceNetworkRoute({ conversationId, scopeId: field.value });
  return { browserScopeId: route.scopeId };
}

/** The body of the viewer context stream message (UTF-8 JSON; the provider frames it). */
export function encodeViewerContext(ctx: DeviceServiceViewerContext): Uint8Array {
  const { conversationId, rootConversationId } = ctx;
  return new TextEncoder().encode(
    JSON.stringify({
      kind: "viewer",
      conversationId,
      rootConversationId,
      ...viewerBinding(ctx, conversationId),
    }),
  );
}

/**
 * Decode the kernel's first viewer message. Missing browserScopeId stays absent.
 * The receiver knows the service and must enforce whether the field is required.
 * Malformed bindings invalidate the whole message.
 */
export function parseViewerContext(body: Uint8Array | string): DeviceServiceViewerContext | null {
  try {
    const text =
      typeof body === "string" ? body : new TextDecoder("utf-8", { fatal: true }).decode(body);
    const msg: unknown = JSON.parse(text);
    if (typeof msg !== "object" || msg === null || Array.isArray(msg)) return null;
    const { kind, conversationId, rootConversationId } = msg as Record<string, unknown>;
    if (kind !== "viewer") return null;
    if (typeof conversationId !== "string" || conversationId === "") return null;
    if (typeof rootConversationId !== "string" || rootConversationId === "") return null;
    // A bound viewer message has exactly four scalar fields. Reject overwritten keys.
    if (Object.hasOwn(msg, "browserScopeId") && memberCount(text) !== 4) return null;
    return { kind, conversationId, rootConversationId, ...viewerBinding(msg, conversationId) };
  } catch {
    return null;
  }
}

/** The environment variable naming the unix socket for host service events. */
export const DEVICE_SERVICE_EVENT_SOCKET_ENV = "CAPYBARA_SERVICE_EVENT_SOCKET";

/** The largest event body a frame carries. */
export const DEVICE_SERVICE_EVENT_MAX_BODY = 256 * 1024;

/**
 * Trusted first-message context. Only the kernel constructs this after authorization.
 * Match every field against the authenticated placement and exact requested action.
 * A new tree needs fresh admission, including resume and queued relaunch. On each agent
 * turn check the live tree's delegation again before delivery. Treat the plugin body and
 * mirrored events as untrusted. Reject any initiator or admission supplied there.
 */
export interface ServiceAdmission extends TreeStop, TargetLaunch {
  /** SHA-256 of the versioned kind, mode, tier and native mapping. The daemon checks its actual mapping. */
  modeDigest: string;
  service: "local-agents.agents";
  orgId: string;
  accountId: string;
  deviceId: string;
  conversationId: string;
  taskId?: string;
  initiator: "person" | "agent";
  root: string;
  cwd: string;
  /** In-place set-mode is reserved and refused. Fence the old tree and re-admit a new launch. */
  action:
    | { kind: "launch" | "turn" | "set-mode"; messageId: string }
    | {
        kind: "answer";
        requestId: string;
        optionId: string;
        turnId: string;
        decision: AnswerDecision;
        route: "web" | "im";
      };
}

function admissionAction(
  value: unknown,
  initiator: ServiceAdmission["initiator"],
): ServiceAdmission["action"] {
  const o = strictRecord(
    value,
    ["kind", "messageId", "requestId", "optionId", "turnId", "decision", "route"],
    "action",
  );
  if (o.kind === "answer") {
    if (initiator !== "person" || "messageId" in o)
      throw new TypeError("Only an owner may answer a pending request");
    const { decision } = parsePendingAnswer({ decision: o.decision });
    if (o.route !== "web" && !(o.route === "im" && decision === "deny"))
      throw new TypeError("Only owner denial may use IM");
    if (typeof o.optionId !== "string" || !EXTERNAL_OPTION_ID_RE.test(o.optionId))
      throw new TypeError("Invalid optionId");
    return Object.freeze({
      kind: o.kind,
      requestId: controlId(o.requestId, "requestId"),
      optionId: o.optionId,
      turnId: controlId(o.turnId, "turnId"),
      decision,
      route: o.route,
    });
  }
  if ((o.kind !== "launch" && o.kind !== "turn") || Object.keys(o).length !== 2)
    throw new TypeError("Invalid admission action");
  return Object.freeze({ kind: o.kind, messageId: controlId(o.messageId, "messageId") });
}

/** The daemon expands home, checks canonical paths, rejects links and enforces containment. */
function admissionPath(value: unknown): string {
  if (typeof value !== "string") throw new TypeError("Expected a root and cwd");
  const path = value === "~" || value.startsWith("~/") ? `/home${value.slice(1)}` : value;
  if (validateSandboxPathShape(path).length)
    throw new TypeError("Expected an absolute or home-relative path");
  return value;
}

/** Validates shape only. The caller verifies owner, route, grant and live tree. */
export function parseServiceAdmission(value: unknown): ServiceAdmission {
  const o = strictRecord(
    value,
    [
      "service",
      "placementId",
      "treeId",
      "orgId",
      "accountId",
      "deviceId",
      "conversationId",
      "taskId",
      "initiator",
      "agent",
      "mode",
      "modeDigest",
      "root",
      "cwd",
      "action",
    ],
    "admission",
  );
  const { service, placementId, treeId, initiator } = o;
  if (typeof o.modeDigest !== "string" || !/^[a-f0-9]{64}$/.test(o.modeDigest))
    throw new TypeError("Invalid modeDigest");
  if (service !== "local-agents.agents") throw new TypeError("Unknown admission service");
  if (initiator !== "person" && initiator !== "agent") throw new TypeError("Unknown initiator");
  if (initiator === "person" && o.taskId !== undefined)
    throw new TypeError("Person work cannot use an automation task");
  return Object.freeze({
    ...parseTreeStop({ service, placementId, treeId }),
    service,
    modeDigest: o.modeDigest,
    ...parseTargetLaunch({ agent: o.agent, mode: o.mode }),
    orgId: controlId(o.orgId, "orgId"),
    accountId: controlId(o.accountId, "accountId"),
    deviceId: controlId(o.deviceId, "deviceId"),
    conversationId: controlId(o.conversationId, "conversationId"),
    ...(o.taskId !== undefined && { taskId: controlId(o.taskId, "taskId") }),
    initiator,
    root: admissionPath(o.root),
    cwd: admissionPath(o.cwd),
    action: admissionAction(o.action, initiator),
  });
}

/** A tree stop on the service socket carries no plugin request body. */
export type ServiceControlEnvelope = { kind: "stopTree" } & TreeStop;

/** Cooperative connection marker in the service state directory, not a security boundary. */
export const SERVICE_DISPATCH_GENERATION_FILE = ".capybara-dispatch-generation";

/** The first message on a request connection. */
export interface ServiceRequestEnvelope {
  kind: "request";
  /** Device-generated connection UUID. Required exactly when admission is present.
   * Verify against the current device state at receipt and again before dispatch. */
  dispatchGeneration?: string;
  admission?: ServiceAdmission;
  /** Only a matching live sandbox scope can serve this route. No fallback to shared state. */
  route?: ServiceNetworkRoute;
}

/** A service event, with its service-local sequence and decoded body. */
export interface ServiceEventFrame {
  seq: number;
  body: Uint8Array;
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

function parseRequestEnvelope(value: unknown): ServiceRequestEnvelope {
  const o = strictRecord(
    value,
    ["kind", "admission", "dispatchGeneration", "route"],
    "service request envelope",
  );
  if (o.kind !== "request" || (o.route !== undefined && o.admission !== undefined))
    throw new TypeError("Invalid service request envelope");
  const generation = o.dispatchGeneration;
  if (
    o.admission === undefined
      ? generation !== undefined
      : typeof generation !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(generation)
  )
    throw new TypeError("Invalid admission dispatch generation");
  return {
    kind: "request",
    ...(typeof generation === "string" && { dispatchGeneration: generation }),
    ...(o.route !== undefined && { route: parseServiceNetworkRoute(o.route) }),
    ...(o.admission !== undefined && { admission: parseServiceAdmission(o.admission) }),
  };
}

function controlEnvelope(value: unknown): ServiceControlEnvelope {
  const { kind, ...fields } = strictRecord(
    value,
    ["kind", "service", "placementId", "treeId"],
    "service control envelope",
  );
  if (kind === "stopTree") return { kind, ...parseTreeStop(fields) };
  throw new TypeError("Invalid service control envelope");
}

/** UTF-8 JSON ready for {@link encodeServiceMessage}. */
export function encodeServiceControlEnvelope(envelope: ServiceControlEnvelope): Uint8Array {
  return encodeServiceJson(controlEnvelope(envelope));
}

/** Read only the first message on a connection. Reject malformed and mixed controls. */
export function parseServiceControlEnvelope(body: Uint8Array): ServiceControlEnvelope | null {
  if (body.byteLength > DEVICE_SERVICE_MAX_MESSAGE) return null;
  try {
    return controlEnvelope(readServiceJson(body));
  } catch {
    return null;
  }
}

/** Encodes the request envelope as UTF-8 JSON, ready for {@link encodeServiceMessage}. */
export function encodeServiceRequestEnvelope(envelope: ServiceRequestEnvelope): Uint8Array {
  return encodeServiceJson(parseRequestEnvelope(envelope));
}

/** Reads an unframed request envelope. Returns null for malformed JSON or unknown fields. */
export function parseServiceRequestEnvelope(body: Uint8Array): ServiceRequestEnvelope | null {
  if (body.byteLength > DEVICE_SERVICE_MAX_MESSAGE) return null;
  try {
    const text = SERVICE_JSON.decode(body);
    const envelope = parseRequestEnvelope(JSON.parse(text));
    // A routed request has exactly kind, route, conversationId and scopeId.
    if (envelope.route && memberCount(text) !== 4) return null;
    return envelope;
  } catch {
    return null;
  }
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

/** Reads a single complete event frame from the service. */
export function parseServiceFrameFromService(b: Uint8Array): ServiceEventFrame | null {
  const msg = readServiceFrame(b);
  return msg && onlyFields(msg, ["seq", "body"]) ? parseEvent(msg) : null;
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
