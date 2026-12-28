import { createHash } from "node:crypto";
import {
  outsideSandboxConsentOf,
  SandboxOperationOutcomeUnknownError,
  SandboxScopeDeniedError,
  ToolError,
} from "@capybara-hq/plugin-sdk";
import type { ExecutionClaim } from "../../runtime/run-execution.js";
import { replayedNetworkNotSent } from "../network-republish.js";
import { outsideSandboxConsentText } from "../outside-consent-text.js";
import { DeviceRequestNotSentError } from "../request-not-sent.js";
import type { OperationFailure, OperationFailureKind, OperationInvocation } from "./types.js";

export function operationIdFor(
  i: Pick<OperationInvocation, "callId" | "ordinal"> & { claim: Pick<ExecutionClaim, "runId"> },
): string {
  return createHash("sha256")
    .update(JSON.stringify([i.claim.runId, i.callId, i.ordinal]))
    .digest("hex");
}

/**
 * Why a managed background start was refused, as `background_tasks.lost_reason` keeps it after
 * `launch refused: ` (TaskOutput, TaskList, the HTTP task view and the Platform tool show it):
 * kernel text by the failure's kind only, never the provider's own message, which stays in the
 * operation's recorded result and the dispatcher's log.
 */
export function launchRefusedText(
  kind: OperationFailureKind | undefined,
  message?: string,
): string {
  // the machine owner's consent refusal: its reason's text, read from the head only (#1556 e2)
  const denial =
    kind === "denied" && message !== undefined ? new SandboxScopeDeniedError(message) : undefined;
  const consent = outsideSandboxConsentOf(denial);
  if (consent) return outsideSandboxConsentText(consent);
  switch (kind) {
    case "not_sent":
      return "the device's machine reconnected before the start was sent; retry the call";
    case "denied":
      return "the command or its output file is outside what this conversation may use on the device; choose a working directory this conversation may write to";
    case "unsupported":
      return "the device refused it because it cannot enforce its sandbox limits; ask the device's owner to update its device program (or a super admin to update its device plugin), or continue without the device";
    case "failed":
      return "the device answered that the start failed; check the command and its working directory, then retry the call";
    default:
      return "the device refused the start; check that the device is connected, then retry the call";
  }
}

export function operationResult(value: unknown): unknown {
  if (value && typeof value === "object" && "$expired" in value)
    throw new SandboxOperationOutcomeUnknownError(
      "The retained operation result has expired; this consumed identity cannot run again",
    );
  if (value && typeof value === "object" && "$failure" in value) {
    const f = (value as { $failure: OperationFailure }).$failure;
    if (f.kind === "denied") {
      const refused = new SandboxScopeDeniedError(f.message);
      throw refused;
    }
    if (f.kind === "not_sent")
      throw replayedNetworkNotSent(f.message) ?? new DeviceRequestNotSentError(f.message);
    if (f.kind === "unsupported") throw new SandboxScopeDeniedError(f.message);
    if (f.kind === "failed") throw new ToolError(f.message, { kind: f.toolKind ?? "error" });
  }
  return hydrateOperationBytes(value);
}

function hydrateOperationBytes(value: unknown): unknown {
  if (value instanceof Uint8Array) return value;
  if (Array.isArray(value)) return value.map(hydrateOperationBytes);
  if (value && typeof value === "object") {
    if ("$bytes" in value && typeof value.$bytes === "string" && Object.keys(value).length === 1)
      return new Uint8Array(Buffer.from(value.$bytes, "base64"));
    return Object.fromEntries(
      Object.entries(value).map(([key, v]) => [key, hydrateOperationBytes(v)]),
    );
  }
  return value;
}
