import { randomUUID } from "node:crypto";
import {
  DEVICE_SERVICE_MAX_MESSAGE,
  DeviceAccessError,
  type DeviceAccessScope,
  type DevicePersonScope,
  type ToolCallContext,
} from "@capybara-hq/plugin-sdk";
import { type KernelExtensionContext, routeDeviceAccessOf } from "../../ctx/create-ctx.js";
import { personOf } from "../../device-access/person-handles.js";
import { ApiError } from "../../errors.js";
import { linkSignals } from "../../linked-signal.js";
import { serviceRequestTimeout } from "../../sandbox/service-request-budget.js";
import { liveCallIdentity } from "../../tools/call-scope.js";
import {
  BLOCKED_HOST_LIMITS,
  DEVICE_TRANSFER_CHUNK,
  DEVICE_TRANSFERS_PER_CALL,
  type DeviceAccessReply,
  type DeviceCallIdentity,
  type DevicePersonAt,
  type DeviceRouteMethod,
  type DeviceRouteScope,
  INVOCATION_PERSON,
  parseBlockedHostsReport,
  parseEnsureService,
  parseHostEnsure,
  parseHostRequest,
  parseLoopbackGrantResult,
  parseLoopbackPortsToolRequest,
  parsePersonalDevices,
  parsePersonalDevicesRequest,
  parseRouteFrame,
  parseServiceRequest,
  parseServiceStatus,
  parseSiteAccessRequest,
  parseSiteGrantsRequest,
  parseSiteGrantsResult,
  parseStreamTicketResult,
  parseTransferHandle,
  parseTransferOffset,
  parseUploadOpen,
  routeApiFailure,
} from "./codecs/device-access.js";
import { encodeDeviceBrokerError } from "./codecs/device-provider-errors.js";
import { type CodecScope, CodecSinkBudget } from "./codecs/index.js";
import type { Invocation } from "./lanes.js";
import { createListingHost } from "./listing-host.js";
import {
  LISTING_CALL_FIELDS,
  type ListingCall,
  type ListingEmbedCaller,
  type ListingFacts,
  type ListingOutcome,
  type ListingSource,
  LoopbackListing,
} from "./loopback-listing.js";
import { IsolatedRpcError, RpcByteChunk } from "./rpc.js";

// The tool-scoped device access methods of an isolated child (5.1e PR 2, wiring design
// docs/superpowers/specs/2026-12-19-isolated-device-access-wiring-design.md). The child sends only
// data and the identity of the call it passed. The host runs the revision's own
// `ctx.deviceAccess` (declarations, the permission lease, owner-only backend checks) with the
// invocation's original tool call, or a scope derived from it, in place of anything the child
// sent. A call the child built itself does not match the invocation's call and is refused.

function refuse(): never {
  throw new IsolatedRpcError("refused");
}

type Dispatch = (
  args: unknown[],
  org: string,
  scope: Invocation,
  signal: AbortSignal,
  requester?: CodecScope,
) => unknown;

interface LiveCall {
  call: ToolCallContext;
  identity: NonNullable<ReturnType<typeof liveCallIdentity>>;
}

/**
 * The invocation's own tool call, live, matching the identity the child passed, in the invocation's
 * org. A route, target or setup invocation has no tool call: tool-scoped methods refuse there. A
 * watcher invocation carries its call as `watchCall`; only `request` (`watch`) accepts it.
 */
function liveCall(
  scope: Invocation,
  org: string,
  sent: DeviceCallIdentity,
  watch: "refuse" | "accept" = "refuse",
): LiveCall {
  const watcher = scope.toolCall === undefined && watch === "accept";
  const call = (watcher ? scope.watchCall : scope.toolCall) as ToolCallContext | undefined;
  if (call === undefined || call === null || typeof call !== "object") return refuse();
  const identity = liveCallIdentity(call);
  if (
    identity === undefined ||
    (watcher && !identity.watch) ||
    identity.orgId !== org ||
    call.callId !== sent.callId ||
    identity.conversationId !== sent.conversationId
  )
    return refuse();
  return { call, identity };
}

/**
 * The kernel's own person of a person invocation (5.1e PR 4p), for the reference the child sent:
 * a conversation target call's `PersonReference` (resolved in the dispatch's own lane scope, to
 * the device the dispatch restricts it to), or an org UI action's or query's handle (the child
 * names it {@link INVOCATION_PERSON}). Never in a tool, watcher or route invocation, never in
 * another org, and only while the handle is live. The backend checks the person's own device.
 */
function personUse(
  scope: Invocation,
  org: string,
  requester: CodecScope | undefined,
  sent: DevicePersonAt,
): DevicePersonScope {
  if (
    scope.toolCall !== undefined ||
    scope.watchCall !== undefined ||
    scope.route !== undefined ||
    scope.mode !== "org"
  )
    return refuse();
  let handle: DevicePersonScope["person"];
  if (scope.target !== undefined) {
    if (requester === undefined || requester.orgId !== org || scope.person !== undefined)
      return refuse();
    handle = scope.target.person(requester, sent.person, sent.deviceId);
  } else if (scope.person !== undefined && sent.person === INVOCATION_PERSON) {
    if (!(scope.person.deadline > performance.now())) return refuse();
    handle = scope.person.handle;
  } else return refuse();
  const owner = personOf(handle);
  if (owner === null || owner.orgId !== org) return refuse();
  return { person: handle, deviceId: sent.deviceId };
}

/** The org and account a person invocation runs for (`personalDevices` reads only theirs). */
function personOwner(
  scope: Invocation,
  org: string,
  requester: CodecScope | undefined,
): { orgId: string; accountId: string } {
  if (
    scope.toolCall !== undefined ||
    scope.watchCall !== undefined ||
    scope.route !== undefined ||
    scope.mode !== "org"
  )
    return refuse();
  let owner: { orgId: string; accountId: string } | null;
  if (scope.target !== undefined) {
    if (requester === undefined || requester.orgId !== org || scope.person !== undefined)
      return refuse();
    owner = scope.target.owner(requester);
  } else if (scope.person !== undefined && scope.person.deadline > performance.now()) {
    owner = personOf(scope.person.handle);
  } else return refuse();
  if (owner === null || owner.orgId !== org) return refuse();
  return { orgId: owner.orgId, accountId: owner.accountId };
}

/** The remaining time of the invocation's trusted deadline (`performance.now()` clock). */
function remainingMs(scope: Invocation): number {
  // a unary route's device access budget bounds it too (5.1e PR 3b), and a UI call's limit
  // (5.1e PR 4p)
  const deadline = Math.min(
    scope.deadline ?? Infinity,
    scope.route?.deadline ?? Infinity,
    scope.person?.deadline ?? Infinity,
  );
  if (!Number.isFinite(deadline)) return refuse();
  const left = Math.floor(deadline - performance.now());
  return left > 0 ? left : refuse();
}

/**
 * Runs one backend call under the invocation's deadline and signal. A `DeviceAccessError` crosses
 * in its fixed broker form. Every other failure, a missed deadline or an abort refuses with no
 * detail. A late answer is dropped.
 */
async function answer(
  scope: Invocation,
  signal: AbortSignal,
  run: () => Promise<unknown> | unknown,
  /** A route method: its allowlisted `ApiError` codes cross with their status (5.1e PR 3b). */
  method?: DeviceRouteMethod,
): Promise<DeviceAccessReply> {
  const ms = remainingMs(scope);
  signal.throwIfAborted();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stop: (() => void) | undefined;
  const ended = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new IsolatedRpcError("refused")), ms);
    stop = () => reject(new IsolatedRpcError("refused"));
    signal.addEventListener("abort", stop, { once: true });
  });
  ended.catch(() => {});
  try {
    const value = await Promise.race([Promise.resolve().then(run), ended]);
    return value === undefined ? { ok: true } : { ok: true, value };
  } catch (error) {
    if (error instanceof DeviceAccessError) {
      const failure = encodeDeviceBrokerError(error);
      if (failure.kind === "access") return { ok: false, error: failure };
    }
    if (method !== undefined && error instanceof ApiError) {
      const failure = routeApiFailure(method, error.code);
      if (failure) return { ok: false, error: failure };
    }
    return refuse();
  } finally {
    clearTimeout(timer);
    if (stop) signal.removeEventListener("abort", stop);
  }
}

/** Per invocation: the `reportBlockedHosts` frames and hosts taken so far. */
const reported = new WeakMap<Invocation, { frames: number; hosts: number }>();

/**
 * The bytes of one upload or answer of an invocation (5.1e PR 2b), reserved whole in the
 * replica's codec sink budget and its lane's share ({@link TransferBudget}) before any byte is
 * kept. It counts toward
 * {@link DEVICE_TRANSFERS_PER_CALL} until it is released: when the call that took it settled, when
 * it was read to the end, refused or closed, or when the invocation ends. A call that misses its
 * deadline or is aborted releases its upload at once, while the backend may still hold the body
 * until its own timeout (clamped to the same deadline): a bounded overlap.
 */
interface Transfer {
  kind: "files" | "message" | "answer";
  data: Uint8Array;
  offset: number;
  /** Taken by a call: no longer writable or takeable, still counted and reserved. */
  taken: boolean;
  release: () => undefined;
}

const transfers = new WeakMap<Invocation, Map<string, Transfer>>();

/**
 * The bytes one lane's device access uploads and answers may hold together: a quarter of the
 * replica's codec sink budget. One maximum-size file upload can fill this share, or it can
 * hold eight maximum-size messages. Other lanes still have room in the replica budget.
 */
export const DEVICE_ACCESS_LANE_BYTES = 64 * 1024 * 1024;

/**
 * Where a transfer's bytes are reserved: the replica's codec sink budget and its lane's share
 * of it (one revision's broker: the invocation's mode and org name the lane). A lane's entry goes
 * once it holds nothing, so the map stays as large as the lanes with transfers in flight.
 */
export class TransferBudget {
  private readonly lanes = new Map<string, CodecSinkBudget>();

  constructor(
    private readonly replica: CodecSinkBudget | undefined,
    private readonly laneBytes: number = DEVICE_ACCESS_LANE_BYTES,
  ) {}

  /** Reserves `size` in both, or in neither. */
  reserve(scope: Invocation, size: number): boolean {
    if (!this.replica) return false;
    const key = laneOf(scope);
    const lane = this.lanes.get(key) ?? new CodecSinkBudget(this.laneBytes);
    if (!lane.reserve(size)) return false;
    if (!this.replica.reserve(size)) {
      lane.release(size);
      if (lane.usedBytes === 0) this.lanes.delete(key);
      return false;
    }
    this.lanes.set(key, lane);
    return true;
  }

  release(scope: Invocation, size: number): void {
    this.replica?.release(size);
    const key = laneOf(scope);
    const lane = this.lanes.get(key);
    if (!lane) return;
    lane.release(size);
    if (lane.usedBytes === 0) this.lanes.delete(key);
  }
}

const laneOf = (scope: Invocation) => `${scope.mode}:${scope.orgId ?? ""}`;

/** `data` is built only after its size was reserved, so a refused transfer allocates nothing. */
function openTransfer(
  scope: Invocation,
  kind: Transfer["kind"],
  size: number,
  data: () => Uint8Array,
  budget: TransferBudget,
): string {
  let entries = transfers.get(scope);
  if (!entries) {
    entries = new Map();
    transfers.set(scope, entries);
  }
  if (scope.signal?.aborted || entries.size >= DEVICE_TRANSFERS_PER_CALL) return refuse();
  if (!budget.reserve(scope, size)) throw new IsolatedRpcError("overloaded");
  const id = randomUUID();
  const held = entries;
  // A paused child cannot close its upload through an aborted invocation. Return the reservation
  // immediately, unless the backend has already taken the files and may still hold their views.
  const waiting = kind === "files" ? scope.signal : undefined;
  const onAbort = () => {
    if (!held.get(id)?.taken) release();
  };
  let released = false;
  const release = (): undefined => {
    if (released) return;
    released = true;
    waiting?.removeEventListener("abort", onAbort);
    held.delete(id);
    scope.cleanup?.delete(release);
    budget.release(scope, size);
  };
  held.set(id, { kind, data: data(), offset: 0, taken: false, release });
  scope.cleanup?.add(release);
  waiting?.addEventListener("abort", onAbort, { once: true });
  return id;
}

function transfer(scope: Invocation, id: unknown, kind: "upload" | "answer"): Transfer {
  const entry = transfers.get(scope)?.get(parseTransferHandle(id));
  if (!entry || (entry.kind === "answer") !== (kind === "answer") || entry.taken) return refuse();
  return entry;
}

/**
 * Whether the invocation has room for one more transfer besides `own` (the upload this call took
 * and releases before it opens an answer). Checked before dispatch, so a call refused for the cap
 * never reaches the backend.
 */
function roomBesides(scope: Invocation, own: Transfer | undefined): boolean {
  let held = 0;
  for (const entry of transfers.get(scope)?.values() ?? []) if (entry !== own) held++;
  return held < DEVICE_TRANSFERS_PER_CALL;
}

/** A complete upload, marked taken; the caller releases it once the call settled. */
function takeUpload(scope: Invocation, id: string, size?: number): Transfer {
  const upload = transfer(scope, id, "upload");
  if (
    upload.kind !== (size === undefined ? "message" : "files") ||
    upload.offset !== upload.data.byteLength ||
    (size !== undefined && upload.data.byteLength !== size)
  ) {
    upload.release();
    return refuse();
  }
  upload.taken = true;
  return upload;
}

/**
 * A service's answer: empty, one chunk beside the reply, or an answer transfer of the invocation
 * read back in chunks. Past dispatch, `overloaded` does not mean the request was not sent.
 */
function bytesReply(
  scope: Invocation,
  out: unknown,
  budget: TransferBudget,
): DeviceAccessReply | RpcByteChunk {
  if (!(out instanceof Uint8Array) || out.byteLength > DEVICE_SERVICE_MAX_MESSAGE) return refuse();
  if (out.byteLength === 0) return { ok: true } satisfies DeviceAccessReply;
  if (out.byteLength <= DEVICE_TRANSFER_CHUNK)
    return new RpcByteChunk({ ok: true }, Uint8Array.from(out));
  const response = openTransfer(
    scope,
    "answer",
    out.byteLength,
    () => Uint8Array.from(out),
    budget,
  );
  return { ok: true, value: { response, size: out.byteLength } } satisfies DeviceAccessReply;
}

/** The org embed caller of a unary route, as the kernel's route guard built it. */
interface RouteEmbedCaller {
  access: "embed";
  scope: "org";
  orgId: string;
  accountId: string;
  role: ListingEmbedCaller["role"];
  contribution: string;
  conversationId: string;
  exp: number;
}

interface RouteUse {
  own: DeviceRouteScope;
  caller: RouteEmbedCaller;
  route: NonNullable<Invocation["route"]>;
}

/**
 * A viewer method's admission (routes design, "Admission"): only a unary route invocation, with
 * no tool or watcher call, whose guard caller is an org embed of a conversation in the
 * invocation's org (Browser's `scopeOf`), before its budget ends. The scope is the host's, from
 * that caller: any field the child sent that differs refuses the call.
 */
function routeUse(scope: Invocation, org: string, sent: DeviceRouteScope): RouteUse {
  const route = scope.route;
  if (
    route === undefined ||
    scope.toolCall !== undefined ||
    scope.watchCall !== undefined ||
    scope.mode !== "org" ||
    !(route.deadline > performance.now())
  )
    return refuse();
  const caller = route.caller as Partial<RouteEmbedCaller>;
  if (
    caller.access !== "embed" ||
    caller.scope !== "org" ||
    caller.orgId !== org ||
    typeof caller.accountId !== "string" ||
    caller.accountId === "" ||
    typeof caller.conversationId !== "string" ||
    caller.conversationId === "" ||
    typeof caller.contribution !== "string" ||
    typeof caller.role !== "string" ||
    typeof caller.exp !== "number" ||
    // the embed token's expiry at the point of use, not only at the guard (#2275 F4)
    !(caller.exp * 1000 > Date.now())
  )
    return refuse();
  const own = {
    orgId: caller.orgId,
    accountId: caller.accountId,
    conversationId: caller.conversationId,
  };
  if (
    sent.orgId !== own.orgId ||
    sent.accountId !== own.accountId ||
    sent.conversationId !== own.conversationId
  )
    return refuse();
  return { own, caller: caller as RouteEmbedCaller, route };
}

/**
 * Per invocation: its one loopback listing (5.1e PR 3a), bound to the first service it reads. The
 * map is keyed by the host's own invocation object, so no other invocation or lane can reach it;
 * its id stands for both the invocation and the lane in the listing's facts.
 */
const listings = new WeakMap<
  Invocation,
  { listing: LoopbackListing; facts: ListingFacts; reference: Promise<string> }
>();

/** How one invocation's listing binds: the host's own source object and the facts it verified. */
interface ListingBinding {
  entry: "tool" | "http-unary";
  origin: object;
  orgId: string;
  accountId: string;
  conversationId: string;
  /** The root the source names (a tool call's own); a route's comes from the host's live read. */
  root?: string;
  /** The embed facts of a unary route source. */
  embed?: Pick<ListingFacts, "contribution" | "viewerRole" | "viewerExpiresAt">;
  source: (rootConversationId: string) => ListingSource;
}

/**
 * One `loopbackPorts` read through the invocation's LoopbackListing, bound on the first read to
 * the host's source, the owner's conversation, its root and the root's bound device (read by the
 * host; the listing rechecks it). A refused bind stays cached: the invocation fails closed.
 */
async function readListing(
  ctx: KernelExtensionContext,
  scope: Invocation,
  signal: AbortSignal,
  service: string,
  binding: ListingBinding,
): Promise<DeviceAccessReply> {
  const support = ctx.loopbackListing;
  if (!support || (scope.role !== "api" && scope.role !== "worker")) return refuse();
  // the listing is sealed when the invocation ends: without both hooks that would hold only
  // through garbage collection, so the listing is not bound at all (#2271 F4)
  const { cleanup, signal: parent } = scope;
  if (cleanup === undefined || parent === undefined) return refuse();
  const role = scope.role;
  return answer(scope, signal, async () => {
    let entry = listings.get(scope);
    if (entry === undefined) {
      const live = await support.live({
        orgId: binding.orgId,
        conversationId: binding.conversationId,
      });
      const deviceId = live.root?.deviceId;
      const root = binding.root ?? live.conversation?.rootConversationId;
      if (typeof deviceId !== "string" || typeof root !== "string") return refuse();
      entry = listings.get(scope);
      if (entry === undefined) {
        const id = randomUUID();
        const facts: ListingFacts = {
          entry: binding.entry,
          origin: binding.origin,
          invocation: id,
          lane: id,
          role,
          mode: "org",
          extension: support.extension,
          revision: support.revision,
          orgId: binding.orgId,
          accountId: binding.accountId,
          ownerAccountId: binding.accountId,
          conversationId: binding.conversationId,
          rootConversationId: root,
          deviceId,
          service,
          action: "loopbackPorts",
          deadline: Date.now() + remainingMs(scope),
          ...binding.embed,
        };
        const listing = new LoopbackListing(createListingHost(support, service), facts, parent);
        cleanup.add(() => {
          listing.seal();
          return undefined;
        });
        const reference = listing.bind(binding.source(root));
        reference.catch(() => {});
        entry = { listing, facts, reference };
        listings.set(scope, entry);
      }
    }
    const { listing, facts } = entry;
    const reference = await entry.reference;
    const callFacts = Object.fromEntries(
      LISTING_CALL_FIELDS.map((field) => [field, facts[field]]),
    ) as unknown as ListingCall;
    let outcome: ListingOutcome | undefined;
    // the call's signal and its deadline, released when the read settles
    const linked = linkSignals([signal]);
    linked.deadline(remainingMs(scope));
    try {
      await listing.read(
        { method: "loopbackPorts", reference, service },
        callFacts,
        linked.signal,
        (published) => {
          outcome = published;
        },
      );
    } finally {
      linked.dispose();
    }
    if (outcome === undefined) return refuse();
    if (!outcome.ok) throw outcome.error;
    return outcome.views;
  });
}

/** `deviceAccess.*` broker methods for the revision's kernel ctx (merged into the dispatch table). */
export function deviceAccessDispatch(
  ctx: KernelExtensionContext,
  replica: CodecSinkBudget | undefined,
): Record<string, Dispatch> {
  const budget = new TransferBudget(replica);
  const api = () => {
    const deviceAccess = ctx.deviceAccess;
    if (!deviceAccess) return refuse();
    return deviceAccess;
  };
  return {
    "deviceAccess.openUpload": (args, org, scope, _signal, requester) => {
      if (args.length !== 1) return refuse();
      const open = parseUploadOpen(args[0]);
      if ("call" in open) liveCall(scope, org, open.call, "accept");
      // a host service call's body or files: the invocation's person, resolved again at use
      else personUse(scope, org, requester, open.at);
      return openTransfer(
        scope,
        "files" in open ? "files" : "message",
        open.size,
        () => new Uint8Array(open.size),
        budget,
      );
    },
    // One chunk at the upload's next offset: full chunks, the last one may be shorter.
    "deviceAccess.write": (args, _org, scope) => {
      if (args.length !== 3) return refuse();
      const upload = transfer(scope, args[0], "upload");
      const offset = parseTransferOffset(args[1], upload.kind === "files");
      const chunk = args[2];
      const end = offset + (chunk instanceof Uint8Array ? chunk.byteLength : 0);
      if (
        !(chunk instanceof Uint8Array) ||
        offset !== upload.offset ||
        chunk.byteLength === 0 ||
        chunk.byteLength > DEVICE_TRANSFER_CHUNK ||
        end > upload.data.byteLength ||
        (chunk.byteLength !== DEVICE_TRANSFER_CHUNK && end !== upload.data.byteLength)
      ) {
        upload.release();
        return refuse();
      }
      upload.data.set(chunk, offset);
      upload.offset = end;
      return null;
    },
    // The answer's next chunk; the last one releases it.
    "deviceAccess.read": (args, _org, scope) => {
      if (args.length !== 2) return refuse();
      const pending = transfer(scope, args[0], "answer");
      if (parseTransferOffset(args[1]) !== pending.offset) {
        pending.release();
        return refuse();
      }
      const end = Math.min(pending.data.byteLength, pending.offset + DEVICE_TRANSFER_CHUNK);
      const chunk = pending.data.slice(pending.offset, end);
      pending.offset = end;
      const done = end === pending.data.byteLength;
      if (done) pending.release();
      return new RpcByteChunk({ done }, chunk);
    },
    "deviceAccess.close": (args, _org, scope) => {
      if (args.length !== 1) return refuse();
      transfers.get(scope)?.get(parseTransferHandle(args[0]))?.release();
      return null;
    },
    "deviceAccess.request": async (args, org, scope, signal) => {
      if (args.length < 1 || args.length > 2) return refuse();
      const frame = parseServiceRequest(args[0]);
      const { call, identity } = liveCall(scope, org, frame.call, "accept");
      // A watcher only reads a running service (the backend runs its requests so too).
      if (identity.watch && frame.ifRunning !== true) return refuse();
      let body: Uint8Array = new Uint8Array(0);
      let upload: Transfer | undefined;
      if (frame.upload !== undefined) {
        if (args.length !== 1) return refuse();
        upload = takeUpload(scope, frame.upload);
        body = upload.data;
      } else if (args.length === 2) {
        const inline = args[1];
        if (
          !(inline instanceof Uint8Array) ||
          inline.byteLength === 0 ||
          inline.byteLength > DEVICE_TRANSFER_CHUNK
        )
          return refuse();
        body = Uint8Array.from(inline);
      }
      // Room for the answer is checked before dispatch. Past dispatch, `overloaded` (the
      // replica's budget cannot hold the answer) does not mean the request was not sent.
      if (!roomBesides(scope, upload)) {
        upload?.release();
        return refuse();
      }
      try {
        const reply = await answer(scope, signal, () =>
          api().request(call, {
            service: frame.service,
            body,
            // never past the invocation's own deadline
            timeoutMs: serviceRequestTimeout(frame.timeoutMs, remainingMs(scope)),
            ...(frame.ifRunning !== undefined && { ifRunning: frame.ifRunning }),
          }),
        );
        // the backend settled: its body is no longer held
        // frees the transfer's sink budget before the answer reserves its own (idempotent; the
        // finally below covers the throwing paths)
        upload?.release();
        if (!reply.ok) return reply;
        return bytesReply(scope, reply.value, budget);
      } finally {
        upload?.release();
      }
    },
    "deviceAccess.ensureService": async (args, org, scope, signal) => {
      if (args.length !== 1) return refuse();
      const frame = parseEnsureService(args[0]);
      const { call, identity } = liveCall(scope, org, frame.call);
      // a watcher never starts a service (a second line: its scope carries no tool call)
      if (identity.watch) return refuse();
      const total = frame.spec.files.reduce((sum, [, size]) => sum + size, 0);
      if ((total === 0) !== (frame.upload === undefined)) return refuse();
      const upload =
        frame.upload === undefined ? undefined : takeUpload(scope, frame.upload, total);
      try {
        const files: Record<string, Uint8Array> = Object.create(null);
        let offset = 0;
        for (const [path, size] of frame.spec.files) {
          // views of the reserved upload: nothing writes to it once it is taken
          files[path] = (upload?.data ?? new Uint8Array(0)).subarray(offset, offset + size);
          offset += size;
        }
        const reply = await answer(scope, signal, () =>
          api().ensureService(call, { ...frame.spec, files }),
        );
        if (!reply.ok) return reply;
        return { ok: true, value: parseServiceStatus(reply.value) } satisfies DeviceAccessReply;
      } finally {
        upload?.release();
      }
    },
    "deviceAccess.reportBlockedHosts": async (args, org, scope, signal) => {
      if (args.length !== 1) return refuse();
      const report = parseBlockedHostsReport(args[0]);
      const { call, identity } = liveCall(scope, org, report.call);
      const taken = reported.get(scope) ?? { frames: 0, hosts: 0 };
      reported.set(scope, taken);
      taken.frames += 1;
      // A frame past a limit is dropped: a report is an observation, never a result or a grant.
      if (
        taken.frames > BLOCKED_HOST_LIMITS.frames ||
        taken.hosts + report.hosts.length > BLOCKED_HOST_LIMITS.hosts
      )
        return { ok: true } satisfies DeviceAccessReply;
      taken.hosts += report.hosts.length;
      // A watcher's reports reach no call result, as in process.
      if (identity.watch) return { ok: true } satisfies DeviceAccessReply;
      return answer(scope, signal, () => api().reportBlockedHosts(call, report.hosts, report.opts));
    },
    "deviceAccess.requestSiteAccess": async (args, org, scope, signal) => {
      if (args.length !== 1) return refuse();
      const request = parseSiteAccessRequest(args[0]);
      const { call, identity } = liveCall(scope, org, request.call);
      if (identity.watch) return refuse();
      return answer(scope, signal, () => api().requestSiteAccess(call, request.ask));
    },
    "deviceAccess.siteGrants": async (args, org, scope, signal) => {
      if (args.length !== 1) return refuse();
      const request = parseSiteGrantsRequest(args[0]);
      const { identity } = liveCall(scope, org, request.call);
      if (identity.watch) return refuse();
      // The acting account and the exact conversation of the live call, never the scheduling
      // owner and never a field the child sent.
      const reply = await answer(scope, signal, () =>
        api().siteGrants({
          orgId: identity.orgId,
          accountId: identity.accountId,
          conversationId: identity.conversationId,
          service: request.service,
        }),
      );
      if (!reply.ok) return reply;
      return { ok: true, value: parseSiteGrantsResult(reply.value ?? null) };
    },
    // Through the invocation's LoopbackListing: bound once to the live call (its own object), the
    // owner's conversation, root and bound device, then every read compared, rechecked and
    // published only while all of it still holds (isolated browser device listing design).
    "deviceAccess.loopbackPorts": async (args, org, scope, signal) => {
      if (args.length !== 1) return refuse();
      const request = parseLoopbackPortsToolRequest(args[0]);
      const { call, identity } = liveCall(scope, org, request.call);
      if (identity.watch) return refuse();
      return readListing(ctx, scope, signal, request.service, {
        entry: "tool",
        origin: call,
        orgId: identity.orgId,
        accountId: identity.accountId,
        conversationId: identity.conversationId,
        source: () => ({
          kind: "tool",
          origin: call,
          toolCall: {
            orgId: identity.orgId,
            accountId: identity.accountId,
            conversationId: identity.conversationId,
            rootConversationId: identity.rootConversationId,
          },
        }),
        root: identity.rootConversationId,
      });
    },
    ...personMethods(api, budget),
    ...routeMethods(ctx, budget),
  };
}

/**
 * The host service methods of a person invocation (5.1e PR 4p): each runs the revision's own
 * `ctx.deviceAccess` with the kernel's person handle in place of the child's reference
 * ({@link personUse}); the backend runs its full host admission (declared host service, enabled
 * extension, live personal device, consent, the revision's grant). A call that outlives its
 * invocation is refused with it: nothing here is detached.
 */
function personMethods(
  api: () => NonNullable<KernelExtensionContext["deviceAccess"]>,
  budget: TransferBudget,
): Record<string, Dispatch> {
  return {
    "deviceAccess.personalDevices": async (args, org, scope, signal, requester) => {
      if (args.length !== 1) return refuse();
      const sent = parsePersonalDevicesRequest(args[0]);
      const owner = personOwner(scope, org, requester);
      // only the invocation's own person (wiring design, "Methods and scopes")
      if (sent.orgId !== owner.orgId || sent.accountId !== owner.accountId) return refuse();
      const reply = await answer(scope, signal, () => api().personalDevices(owner));
      if (!reply.ok) return reply;
      return { ok: true, value: parsePersonalDevices(reply.value) } satisfies DeviceAccessReply;
    },
    "deviceAccess.ensureHostService": async (args, org, scope, signal, requester) => {
      if (args.length !== 1) return refuse();
      const frame = parseHostEnsure(args[0]);
      const at = personUse(scope, org, requester, frame.at);
      const total = frame.spec.files.reduce((sum, [, size]) => sum + size, 0);
      if ((total === 0) !== (frame.upload === undefined)) return refuse();
      const upload =
        frame.upload === undefined ? undefined : takeUpload(scope, frame.upload, total);
      try {
        const files: Record<string, Uint8Array> = Object.create(null);
        let offset = 0;
        for (const [path, size] of frame.spec.files) {
          files[path] = (upload?.data ?? new Uint8Array(0)).subarray(offset, offset + size);
          offset += size;
        }
        const reply = await answer(scope, signal, () =>
          api().ensureHostService(at, { ...frame.spec, files }),
        );
        if (!reply.ok) return reply;
        return { ok: true, value: parseServiceStatus(reply.value) } satisfies DeviceAccessReply;
      } finally {
        upload?.release();
      }
    },
    "deviceAccess.hostRequest": async (args, org, scope, signal, requester) => {
      if (args.length < 1 || args.length > 2) return refuse();
      const frame = parseHostRequest(args[0]);
      const at = personUse(scope, org, requester, frame.at);
      let body: Uint8Array = new Uint8Array(0);
      let upload: Transfer | undefined;
      if (frame.upload !== undefined) {
        if (args.length !== 1) return refuse();
        upload = takeUpload(scope, frame.upload);
        body = upload.data;
      } else if (args.length === 2) {
        const inline = args[1];
        if (
          !(inline instanceof Uint8Array) ||
          inline.byteLength === 0 ||
          inline.byteLength > DEVICE_TRANSFER_CHUNK
        )
          return refuse();
        body = Uint8Array.from(inline);
      }
      if (!roomBesides(scope, upload)) {
        upload?.release();
        return refuse();
      }
      try {
        const reply = await answer(scope, signal, () =>
          api().hostRequest(at, {
            service: frame.service,
            body,
            timeoutMs: serviceRequestTimeout(frame.timeoutMs, remainingMs(scope)),
            ...(frame.ifRunning !== undefined && { ifRunning: frame.ifRunning }),
          }),
        );
        upload?.release();
        if (!reply.ok) return reply;
        return bytesReply(scope, reply.value, budget);
      } finally {
        upload?.release();
      }
    },
  };
}

/**
 * The viewer methods of a unary route invocation (5.1e PR 3b): each runs the revision's
 * `ctx.deviceAccess` for this route (`routeDeviceAccessOf`) with the route's viewer snapshot and
 * deadline, on the host's scope from the guard caller.
 */
function routeMethods(
  ctx: KernelExtensionContext,
  budget: TransferBudget,
): Record<string, Dispatch> {
  const apiFor = (use: RouteUse, signal?: AbortSignal) => {
    const access = routeDeviceAccessOf(ctx)?.({
      viewer: use.route.viewer,
      deadline: use.route.deadline,
      ...(signal && { signal }),
    });
    if (!access) return refuse();
    return access;
  };
  const one = <M extends DeviceRouteMethod>(
    method: M,
    run: (
      frame: ReturnType<typeof parseRouteFrame<M>>,
      use: RouteUse,
      scope: Invocation,
      signal: AbortSignal,
      args: unknown[],
    ) => Promise<unknown>,
    arity = 1,
  ): [string, Dispatch] => [
    `deviceAccess.route.${method}`,
    async (args, org, scope, signal) => {
      if (args.length < 1 || args.length > arity) return refuse();
      const frame = parseRouteFrame(method, args[0]);
      return run(frame, routeUse(scope, org, frame.scope), scope, signal, args);
    },
  ];
  return Object.fromEntries([
    one("streamTicket", async (frame, use, scope, signal) => {
      const reply = await answer(
        scope,
        signal,
        () => apiFor(use).streamTicket({ ...use.own, service: frame.service }),
        "streamTicket",
      );
      if (!reply.ok) return reply;
      return { ok: true, value: parseStreamTicketResult(reply.value ?? null) };
    }),
    one("addNetworkHosts", async (frame, use, scope, signal) =>
      answer(
        scope,
        signal,
        async () => {
          await apiFor(use).addNetworkHosts({ ...use.own, hosts: frame.hosts });
        },
        "addNetworkHosts",
      ),
    ),
    one("answerHandoff", async (frame, use, scope, signal) =>
      answer(
        scope,
        signal,
        async () => {
          await apiFor(use).answerHandoff({
            ...use.own,
            callId: frame.callId,
            handoffConversationId: frame.handoffConversationId,
            done: frame.done,
          });
        },
        "answerHandoff",
      ),
    ),
    // a panel click only: routeUse already refuses an invocation carrying a tool or watcher call
    one("grantLoopbackPort", async (frame, use, scope, signal) => {
      const reply = await answer(
        scope,
        signal,
        () =>
          apiFor(use).grantLoopbackPort({ ...use.own, service: frame.service, port: frame.port }),
        "grantLoopbackPort",
      );
      if (!reply.ok) return reply;
      return { ok: true, value: parseLoopbackGrantResult(reply.value ?? null) };
    }),
    one("revokeLoopbackPort", async (frame, use, scope, signal) =>
      answer(
        scope,
        signal,
        async () => {
          await apiFor(use).revokeLoopbackPort({
            ...use.own,
            service: frame.service,
            port: frame.port,
          });
        },
        "revokeLoopbackPort",
      ),
    ),
    // Through the invocation's LoopbackListing, bound to the guard's own caller object as the
    // verified exchange of this unary embed route.
    one("loopbackPorts", async (frame, use, scope, signal) =>
      readListing(ctx, scope, signal, frame.service, {
        entry: "http-unary",
        origin: use.route.caller,
        orgId: use.own.orgId,
        accountId: use.own.accountId,
        conversationId: use.own.conversationId,
        embed: {
          contribution: use.caller.contribution,
          viewerRole: use.caller.role,
          viewerExpiresAt: use.caller.exp * 1000,
        },
        source: () => ({
          kind: "embed",
          origin: use.route.caller,
          caller: {
            access: "embed",
            scope: "org",
            orgId: use.caller.orgId,
            accountId: use.caller.accountId,
            role: use.caller.role,
            contribution: use.caller.contribution,
            conversationId: use.caller.conversationId,
            exp: use.caller.exp,
          },
        }),
      }),
    ),
    one("siteGrants", async (frame, use, scope, signal) => {
      const reply = await answer(
        scope,
        signal,
        () => apiFor(use).siteGrants({ ...use.own, service: frame.service }),
        "siteGrants",
      );
      if (!reply.ok) return reply;
      return { ok: true, value: parseSiteGrantsResult(reply.value ?? null) };
    }),
    one("revokeSiteGrant", async (frame, use, scope, signal) =>
      answer(
        scope,
        signal,
        async () => {
          await apiFor(use).revokeSiteGrant({
            ...use.own,
            service: frame.service,
            origin: frame.origin,
            action: frame.action,
          });
        },
        "revokeSiteGrant",
      ),
    ),
    // A panel request (routes design, "Viewer request"): only with the route's verified viewer,
    // forced ifRunning, the body at most one chunk beside the frame. The backend runs it on the
    // host's own scope for this route, checked against caller.viewer and its deadline.
    one(
      "request",
      async (frame, use, scope, signal, args) => {
        if (use.route.viewer === null) return refuse();
        const inline = args[1];
        if (
          args.length === 2 &&
          (!(inline instanceof Uint8Array) ||
            inline.byteLength === 0 ||
            inline.byteLength > DEVICE_TRANSFER_CHUNK)
        )
          return refuse();
        const body = inline instanceof Uint8Array ? Uint8Array.from(inline) : new Uint8Array(0);
        if (!roomBesides(scope, undefined)) return refuse();
        // the viewer scope form (5.1e PR 3b'): the backend checks it against caller.viewer, as
        // it does in process
        const at: DeviceAccessScope = Object.freeze({ ...use.own });
        const reply = await answer(
          scope,
          signal,
          () =>
            apiFor(use, signal).request(at, {
              service: frame.service,
              body,
              timeoutMs: serviceRequestTimeout(frame.timeoutMs, remainingMs(scope)),
              ifRunning: true,
            }),
          "request",
        );
        if (!reply.ok) return reply;
        return bytesReply(scope, reply.value, budget);
      },
      2,
    ),
  ]);
}
