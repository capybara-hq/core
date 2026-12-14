import { ApiError } from "../../../errors.js";
import { IsolatedRpcError } from "../rpc-frame.js";
import { modelError, transportFailure } from "./model-events.js";

export function checkModelCancellation(signal: AbortSignal) {
  if (!signal.aborted) return;
  const reason: unknown = signal.reason;
  // Only a trusted cancellation source can withdraw authority. A credential refusal
  // from dispatch still follows the authentication error path.
  if (reason instanceof ApiError) throw reason;
  if (reason instanceof IsolatedRpcError && reason.code !== "refused")
    throw transportFailure(reason);
  throw modelError(
    reason instanceof DOMException && reason.name === "TimeoutError" ? "timeout" : "aborted",
  );
}
