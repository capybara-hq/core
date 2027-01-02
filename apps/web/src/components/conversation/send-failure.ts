import { ApiClientError } from "../../lib/api";

export function refreshAfterRefusal(error: unknown, extension: string | undefined) {
  if (!(error instanceof ApiClientError)) return false;
  return (
    error.code === "conversation.direct_disabled" ||
    (extension === "local-agents" && error.code === "conversation.request_closed")
  );
}

// A proxy can lose a committed response, and a notification can fail after commit.
export function deliveryUnknown(error: unknown) {
  if (!(error instanceof ApiClientError)) return true;
  return error.status === 0 || error.status === 408 || error.status >= 500;
}

export type ConversationFailure =
  | string
  | { revision: number }
  | { draftError: string }
  | undefined;

export function failureText(
  failure: ConversationFailure,
  revision: number | undefined,
  reconfirm: string,
) {
  if (typeof failure !== "object") return failure;
  if ("draftError" in failure) return failure.draftError;
  return failure.revision === revision ? reconfirm : undefined;
}

export function isDraftError(failure: ConversationFailure) {
  return typeof failure === "object" && "draftError" in failure;
}

export function draftFailure(fromDraft: boolean, reason: string) {
  return fromDraft ? { draftError: reason } : reason;
}
