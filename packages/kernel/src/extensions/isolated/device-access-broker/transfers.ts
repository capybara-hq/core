import { randomUUID } from "node:crypto";
import { DEVICE_SERVICE_MAX_MESSAGE } from "@capybara-hq/plugin-sdk";
import {
  DEVICE_TRANSFER_CHUNK,
  DEVICE_TRANSFERS_PER_CALL,
  type DeviceAccessReply,
  parseTransferHandle,
  parseTransferOffset,
  parseUploadOpen,
} from "../codecs/device-access.js";
import { CodecSinkBudget } from "../codecs/index.js";
import type { Invocation } from "../lanes.js";
import { IsolatedRpcError, RpcByteChunk } from "../rpc.js";
import { type Transfer, transfers } from "../service-upload.js";
import { type Dispatch, liveCall, personUse, refuse } from "./common.js";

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
export function openTransfer(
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

export function transfer(scope: Invocation, id: unknown, kind: "upload" | "answer"): Transfer {
  const entry = transfers.get(scope)?.get(parseTransferHandle(id));
  if (!entry || (entry.kind === "answer") !== (kind === "answer") || entry.taken) return refuse();
  return entry;
}

/**
 * Whether the invocation has room for one more transfer besides `own` (the upload this call took
 * and releases before it opens an answer). Checked before dispatch, so a call refused for the cap
 * never reaches the backend.
 */
export function roomBesides(scope: Invocation, own: Transfer | undefined): boolean {
  let held = 0;
  for (const entry of transfers.get(scope)?.values() ?? []) if (entry !== own) held++;
  return held < DEVICE_TRANSFERS_PER_CALL;
}

/** A complete upload, marked taken; the caller releases it once the call settled. */
export function takeUpload(scope: Invocation, id: string, size?: number): Transfer {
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
export function bytesReply(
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

export function transferMethods(budget: TransferBudget): Record<string, Dispatch> {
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
  };
}
