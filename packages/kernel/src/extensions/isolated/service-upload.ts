import type { Invocation } from "./lanes.js";
import { RpcByteChunk } from "./rpc-frame.js";

/**
 * The bytes of one upload or answer of an invocation (5.1e PR 2b), reserved whole in the
 * replica's codec sink budget and its lane's share (the transfer budget) before any byte is
 * kept. It counts toward the transfer limit until the call that took it settled, when
 * it was read to the end, refused or closed, or when the invocation ends. A call that misses its
 * deadline or is aborted releases its upload at once, while the backend may still hold the body
 * until its own timeout (clamped to the same deadline): a bounded overlap.
 */
export interface Transfer {
  kind: "files" | "message" | "answer";
  data: Uint8Array;
  offset: number;
  /** Taken by a call: no longer writable or takeable, still counted and reserved. */
  taken: boolean;
  release: () => undefined;
}

export const transfers = new WeakMap<Invocation, Map<string, Transfer>>();

/** Only an invocation's own unconsumed service upload is eligible. The broker still
 * validates the actual request after the wait. This lookup grants no authority. */
export function serviceUploadSignal(
  invocations: ReadonlyMap<string, Invocation>,
  method: string,
  payload: unknown,
): AbortSignal | undefined {
  if (!method.startsWith("broker.deviceAccess.")) return;
  const binary = payload instanceof RpcByteChunk;
  const frame = binary ? payload.metadata : payload;
  if (
    !frame ||
    typeof frame !== "object" ||
    !("invocation" in frame) ||
    typeof frame.invocation !== "string" ||
    !("args" in frame) ||
    !Array.isArray(frame.args)
  )
    return;
  const scope = invocations.get(frame.invocation);
  if (!scope?.signal || scope.signal.aborted) return;
  const [first] = frame.args;
  if (method === "broker.deviceAccess.openUpload")
    return !binary && first?.files === true ? scope.signal : undefined;
  let id: unknown;
  if (
    (method === "broker.deviceAccess.write" && binary) ||
    (method === "broker.deviceAccess.close" && !binary)
  )
    id = first;
  else if (
    !binary &&
    (method === "broker.deviceAccess.ensureService" ||
      method === "broker.deviceAccess.ensureHostService")
  )
    id = first?.upload;
  if (typeof id !== "string") return;
  const entry = transfers.get(scope)?.get(id);
  return entry?.kind === "files" && !entry.taken ? scope.signal : undefined;
}
