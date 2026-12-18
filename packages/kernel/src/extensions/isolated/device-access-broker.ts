import { randomUUID } from "node:crypto";
import {
  DEVICE_SERVICE_MAX_MESSAGE,
  DeviceAccessError,
  type ToolCallContext,
} from "@capybara-hq/plugin-sdk";
import type { KernelExtensionContext } from "../../ctx/create-ctx.js";
import { linkSignals } from "../../linked-signal.js";
import { liveCallIdentity } from "../../tools/call-scope.js";
import {
  BLOCKED_HOST_LIMITS,
  DEVICE_TRANSFER_CHUNK,
  DEVICE_TRANSFERS_PER_CALL,
  type DeviceAccessReply,
  type DeviceCallIdentity,
  parseBlockedHostsReport,
  parseEnsureService,
  parseLoopbackPortsToolRequest,
  parseServiceRequest,
  parseServiceStatus,
  parseSiteAccessRequest,
  parseSiteGrantsRequest,
  parseSiteGrantsResult,
  parseTransferHandle,
  parseTransferOffset,
  parseUploadOpen,
} from "./codecs/device-access.js";
import { encodeDeviceBrokerError } from "./codecs/device-provider-errors.js";
import type { CodecSinkBudget } from "./codecs/index.js";
import type { Invocation } from "./lanes.js";
import { createListingHost } from "./listing-host.js";
import {
  LISTING_CALL_FIELDS,
  type ListingCall,
  type ListingFacts,
  type ListingOutcome,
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

type Dispatch = (args: unknown[], org: string, scope: Invocation, signal: AbortSignal) => unknown;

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

/** The remaining time of the invocation's trusted deadline (`performance.now()` clock). */
function remainingMs(scope: Invocation): number {
  const deadline = scope.deadline;
  if (deadline === undefined) return refuse();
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
 * replica's codec sink budget before any byte is kept. It counts toward
 * {@link DEVICE_TRANSFERS_PER_CALL} until it is released: when the call that took it settled, when
 * it was read to the end, refused or closed, or when the invocation ends. A call that misses its
 * deadline or is aborted releases its upload at once, while the backend may still hold the body
 * until its own timeout (clamped to the same deadline): a bounded overlap.
 */
interface Transfer {
  kind: "upload" | "answer";
  data: Uint8Array;
  offset: number;
  /** Taken by a call: no longer writable or takeable, still counted and reserved. */
  taken: boolean;
  release: () => undefined;
}

const transfers = new WeakMap<Invocation, Map<string, Transfer>>();

/** `data` is built only after its size was reserved, so a refused transfer allocates nothing. */
function openTransfer(
  scope: Invocation,
  kind: Transfer["kind"],
  size: number,
  data: () => Uint8Array,
  budget: CodecSinkBudget | undefined,
): string {
  let entries = transfers.get(scope);
  if (!entries) {
    entries = new Map();
    transfers.set(scope, entries);
  }
  if (scope.signal?.aborted || entries.size >= DEVICE_TRANSFERS_PER_CALL) return refuse();
  if (!budget?.reserve(size)) throw new IsolatedRpcError("overloaded");
  const id = randomUUID();
  const held = entries;
  let released = false;
  const release = (): undefined => {
    if (released) return;
    released = true;
    held.delete(id);
    scope.cleanup?.delete(release);
    budget.release(size);
  };
  held.set(id, { kind, data: data(), offset: 0, taken: false, release });
  scope.cleanup?.add(release);
  return id;
}

function transfer(scope: Invocation, id: unknown, kind: Transfer["kind"]): Transfer {
  const entry = transfers.get(scope)?.get(parseTransferHandle(id));
  if (!entry || entry.kind !== kind || entry.taken) return refuse();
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
 * Per invocation: its one loopback listing (5.1e PR 3a), bound to the first service it reads. The
 * map is keyed by the host's own invocation object, so no other invocation or lane can reach it;
 * its id stands for both the invocation and the lane in the listing's facts.
 */
const listings = new WeakMap<
  Invocation,
  { listing: LoopbackListing; facts: ListingFacts; reference: Promise<string> }
>();

/** `deviceAccess.*` broker methods for the revision's kernel ctx (merged into the dispatch table). */
export function deviceAccessDispatch(
  ctx: KernelExtensionContext,
  budget: CodecSinkBudget | undefined,
): Record<string, Dispatch> {
  const api = () => {
    const deviceAccess = ctx.deviceAccess;
    if (!deviceAccess) return refuse();
    return deviceAccess;
  };
  return {
    "deviceAccess.openUpload": (args, org, scope) => {
      if (args.length !== 1) return refuse();
      const open = parseUploadOpen(args[0]);
      liveCall(scope, org, open.call, "accept");
      return openTransfer(scope, "upload", open.size, () => new Uint8Array(open.size), budget);
    },
    // One chunk at the upload's next offset: full chunks, the last one may be shorter.
    "deviceAccess.write": (args, _org, scope) => {
      if (args.length !== 3) return refuse();
      const upload = transfer(scope, args[0], "upload");
      const offset = parseTransferOffset(args[1]);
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
            timeoutMs: Math.min(frame.timeoutMs, remainingMs(scope)),
            ...(frame.ifRunning !== undefined && { ifRunning: frame.ifRunning }),
          }),
        );
        // the backend settled: its body is no longer held
        upload?.release();
        if (!reply.ok) return reply;
        const out = reply.value;
        if (!(out instanceof Uint8Array) || out.byteLength > DEVICE_SERVICE_MAX_MESSAGE)
          return refuse();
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
      const support = ctx.loopbackListing;
      if (identity.watch || !support || (scope.role !== "api" && scope.role !== "worker"))
        return refuse();
      // the listing is sealed when the invocation ends: without both hooks that would hold only
      // through garbage collection, so the listing is not bound at all (#2271 F4)
      const { cleanup, signal: parent } = scope;
      if (cleanup === undefined || parent === undefined) return refuse();
      const role = scope.role;
      return answer(scope, signal, async () => {
        let entry = listings.get(scope);
        if (entry === undefined) {
          // the bound device is the root's live one, read by the host; the listing rechecks it
          const live = await support.live({
            orgId: identity.orgId,
            conversationId: identity.conversationId,
          });
          const deviceId = live.root?.deviceId;
          if (typeof deviceId !== "string") return refuse();
          entry = listings.get(scope);
          if (entry === undefined) {
            const id = randomUUID();
            const facts: ListingFacts = {
              entry: "tool",
              origin: call,
              invocation: id,
              lane: id,
              role,
              mode: "org",
              extension: support.extension,
              revision: support.revision,
              orgId: identity.orgId,
              accountId: identity.accountId,
              ownerAccountId: identity.accountId,
              conversationId: identity.conversationId,
              rootConversationId: identity.rootConversationId,
              deviceId,
              service: request.service,
              action: "loopbackPorts",
              deadline: Date.now() + remainingMs(scope),
            };
            const listing = new LoopbackListing(
              createListingHost(support, request.service),
              facts,
              parent,
            );
            cleanup.add(() => {
              listing.seal();
              return undefined;
            });
            const reference = listing.bind({
              kind: "tool",
              origin: call,
              toolCall: {
                orgId: identity.orgId,
                accountId: identity.accountId,
                conversationId: identity.conversationId,
                rootConversationId: identity.rootConversationId,
              },
            });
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
            { method: "loopbackPorts", reference, service: request.service },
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
    },
  };
}
