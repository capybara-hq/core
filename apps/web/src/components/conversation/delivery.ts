import type { useTranslations } from "next-intl";
import { ApiClientError } from "../../lib/api";
import type { Conversation, ConversationEvent, MessageInput } from "../../lib/conversations";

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

/** Only an ordinary local follow-up has this context. Request answers use their own route. */
export function stopPending(row: Conversation | undefined, events: readonly ConversationEvent[]) {
  if (row?.external?.extension !== "local-agents") return false;
  if (row.localStop || row.localTurn?.state === "stopped") return true;
  const latest = events.findLast(
    (e) => e.type === "external_turn" || e.type === "external_user_message",
  );
  return (
    latest?.type === "external_turn" &&
    latest.payload.state === "failed" &&
    latest.payload.code === "stopped"
  );
}

export type SendAttempt = { m: MessageInput; checking: (() => void) | undefined; again: boolean };

export function localRefusal(
  closed: boolean,
  message: MessageInput,
  extension: string | undefined,
  unconfirmedRevision: number | undefined,
  afterStop: boolean,
  t: ReturnType<typeof useTranslations<"chat">>,
  owner: ReturnType<typeof useTranslations<"owner">>,
) {
  if (!closed) return;
  if (message.expectedLocalModeRevision !== undefined) return owner("stale");
  if (extension !== "local-agents" || unconfirmedRevision !== undefined) return;
  return afterStop ? t("sendAfterStop") : t("localSendClosed");
}
