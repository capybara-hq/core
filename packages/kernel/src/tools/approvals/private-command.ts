import { sha256Hex } from "../../identity/hash.js";
import type { CommandNetworkAskDetail, NetworkAskDetail, NetworkAskView } from "./types.js";

const MAX_COMMAND_BYTES = 64 * 1024;

export function isPrivateCommand<T extends NetworkAskView | null>(
  detail: T,
): detail is T & Omit<CommandNetworkAskDetail, "result"> & { class: "private" } {
  return (
    detail !== null && "class" in detail && detail.class === "private" && detail.kind !== "service"
  );
}

// JSON escaping counts towards the wire budget. Reject lone surrogates before UTF-8
// replacement and NUL before PostgreSQL jsonb can reject the entire pending request.
function capture(command: unknown) {
  if (
    typeof command !== "string" ||
    !/[^\p{White_Space}\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/u.test(command) ||
    command.includes("\0") ||
    /[\uD800-\uDFFF]/u.test(command)
  ) {
    return { complete: false, reason: "capture_failed" } as const;
  }
  if (Buffer.byteLength(JSON.stringify(command), "utf8") - 2 > MAX_COMMAND_BYTES) {
    return { complete: false, reason: "too_large" } as const;
  }
  return { complete: true, reason: null, command, digest: sha256Hex(command) } as const;
}

/** Only the writer mints evidence. Failed captures retain the result, never a prefix. */
export function captureNetworkDetail(detail: NetworkAskDetail): NetworkAskDetail {
  if (!isPrivateCommand(detail)) return detail;
  const { command, digest: _digest, complete: _complete, reason: _reason, ...rest } = detail;
  // Match EventLog's jsonb handling for display text only. Never rewrite command evidence.
  if (typeof rest.description === "string")
    rest.description = rest.description.replaceAll("\0", "\uFFFD");
  return { ...rest, ...capture(command) };
}

/** The single read and both decision paths verify the exact saved string. */
export function privateCommandReview(detail: CommandNetworkAskDetail) {
  if (detail.complete === false && detail.reason === "too_large")
    return { complete: false, reason: "too_large" } as const;
  const review = capture(detail.command);
  if (
    (detail.kind !== "command" && detail.kind !== undefined) ||
    detail.complete !== true ||
    detail.reason !== null ||
    !review.complete ||
    review.digest !== detail.digest
  ) {
    return { complete: false, reason: "capture_failed" } as const;
  }
  return review;
}
