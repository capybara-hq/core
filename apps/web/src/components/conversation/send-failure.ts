import type { useTranslations } from "next-intl";
import { ApiClientError } from "../../lib/api";
import type { MessageInput } from "../../lib/conversations";

export function refreshAfterRefusal(error: unknown, extension: string | undefined) {
  if (!(error instanceof ApiClientError)) return false;
  return (
    error.code === "conversation.direct_disabled" ||
    (extension === "local-agents" && error.code === "conversation.request_closed")
  );
}

// A proxy can lose a committed response, and a notification can fail after commit.
export function deliveryUnknown(error: unknown, retry = false) {
  if (!(error instanceof ApiClientError)) return true;
  // A disabled retry says nothing about the original submission.
  if (retry && error.code === "conversation.direct_disabled") return true;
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

function draftFailure(fromDraft: boolean, reason: string) {
  return fromDraft ? { draftError: reason } : reason;
}

export type SendAttempt = { m: MessageInput; checking: (() => void) | undefined; again: boolean };

function localRefusal(
  closed: ApiClientError | undefined,
  message: MessageInput,
  extension: string | undefined,
  unconfirmedRevision: number | undefined,
  retry: boolean,
  t: ReturnType<typeof useTranslations<"chat">>,
  owner: ReturnType<typeof useTranslations<"owner">>,
) {
  if (!closed || extension !== "local-agents") return;
  const reason = closed.details[0]?.reason;
  if (reason === "stopping") return t("sendAfterStop");
  if (reason === "device_unavailable") return t("localDeviceUnavailable");
  if (message.expectedLocalModeRevision !== undefined) return owner("stale");
  // The composer tracks the revision until confirmation. A retry owns its own inline notice.
  if (unconfirmedRevision !== undefined) return retry ? t("reconfirmMode") : undefined;
  return reason === "permission_revoked" ? t("localPermissionRevoked") : t("localSendClosed");
}

/** A refused retry owns its feedback. Only a composer notice follows a mode revision. */
export function sendFailure(input: {
  error: unknown;
  message: MessageInput;
  extension: string | undefined;
  unconfirmedRevision: number | undefined;
  fromDraft: boolean;
  retry: boolean;
  t: ReturnType<typeof useTranslations<"chat">>;
  owner: ReturnType<typeof useTranslations<"owner">>;
  errorMessage: (error: unknown) => string;
}) {
  const {
    error,
    message,
    extension,
    unconfirmedRevision,
    fromDraft,
    retry,
    t,
    owner,
    errorMessage,
  } = input;
  const closed =
    error instanceof ApiClientError && error.code === "conversation.request_closed"
      ? error
      : undefined;
  const reason = localRefusal(closed, message, extension, unconfirmedRevision, retry, t, owner);
  const notice =
    !reason && closed && unconfirmedRevision !== undefined
      ? { revision: unconfirmedRevision }
      : draftFailure(fromDraft, reason ?? errorMessage(error));
  return { refresh: refreshAfterRefusal(error, extension), notice, reason };
}
