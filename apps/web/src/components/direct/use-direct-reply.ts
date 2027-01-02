"use client";

import type { WorkspaceModelNotice } from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { useErrorMessage } from "../../lib/use-error-message";
import { newClientMessageId } from "../conversation/ComposerBar";
import type { useConversationTimeline } from "../conversation/conversation-view/useConversationTimeline";
import type { ConversationState } from "../conversation/useConversation";
import {
  type Attempt,
  forgetAttempt,
  ownsAttempt,
  readAttempt,
  restoredText,
  storeAttempt,
} from "./direct-attempt";
import { useDirectDraft } from "./use-direct-draft";
import { useDirectFiles } from "./use-direct-files";
import type { useDirectOptions } from "./use-direct-options";
export function useDirectReply(
  orgId: string,
  conversationId: string,
  conv: ConversationState,
  options: ReturnType<typeof useDirectOptions>,
  tl: ReturnType<typeof useConversationTimeline>,
) {
  const draft = useDirectDraft(orgId, conversationId);
  const key = `${draft.key}:reply`;
  const [pending, setPending] = useState<Attempt>();
  const received = useRef<(() => void) | undefined>(undefined);
  const busy = useRef(false);
  const [sending, setSending] = useState(false);
  const explain = useErrorMessage();
  const files = useDirectFiles(orgId, !!pending);
  const { add, drop } = tl.pending;
  const [hint, setHint] = useState<string>();
  const t = useTranslations();
  const clear = useCallback(
    (id: string) => {
      drop(id);
      setPending(undefined);
      forgetAttempt(key, id);
    },
    [key, drop],
  );

  function restore(attempt: Attempt) {
    draft.change(restoredText(attempt.message.text, draft.current.current));
    if (attempt.message.files?.length && !files.display.files.length) setHint(t("direct.reattach"));
    clear(attempt.message.clientMessageId);
  }
  function retry(attempt: Attempt) {
    if (options.blocked) return;
    if (!attempt.refusal) return void post(attempt, true);
    const { text, files: ids } = attempt.message;
    const message = {
      text,
      clientMessageId: newClientMessageId(),
      ...(ids && { files: ids }),
      ...options.pick,
    };
    // Retrying the exact same selection need not change its idempotency key.
    if (
      JSON.stringify(attempt.message) ===
      JSON.stringify({ ...message, clientMessageId: attempt.message.clientMessageId })
    )
      message.clientMessageId = attempt.message.clientMessageId;
    void post({ message, files: attempt.files });
  }
  const actions = useRef({ restore, retry });
  useLayoutEffect(() => {
    actions.current = { restore, retry };
  });
  const show = useCallback(
    (attempt: Attempt) => {
      add(
        { ...attempt.message, display: { files: attempt.files } },
        () => actions.current.retry(attempt),
        attempt.refusal
          ? {
              reason: attempt.refusal,
              restore: true,
              dismiss: () => actions.current.restore(attempt),
            }
          : undefined,
      );
    },
    [add],
  );
  useLayoutEffect(() => {
    const saved = readAttempt(key);
    setPending(saved);
    if (saved) show(saved);
  }, [key, show]);
  const id = pending?.message.clientMessageId;
  const confirmed =
    id && conv.events.some((e) => e.type === "user_message" && e.payload.clientMessageId === id);
  useLayoutEffect(() => {
    if (!confirmed || !id) return;
    received.current?.();
    received.current = undefined;
    clear(id);
    files.sent();
  }, [confirmed, id, clear, files.sent]);

  async function post(attempt: Attempt, replaying = false) {
    if (busy.current) return;
    if (!storeAttempt(key, attempt)) {
      setHint(t("direct.storage"));
      return;
    }
    if (!replaying) received.current = options.sent;
    busy.current = true;
    setPending(attempt);
    setSending(true);
    const { message } = attempt;
    const id = message.clientMessageId;
    if (pending && pending.message.clientMessageId !== id) drop(pending.message.clientMessageId);
    tl.sentHere.set(id, Date.now());
    add({ ...message, display: { files: attempt.files } });
    const result = await conv.send(message, "pending");
    busy.current = false;
    if (draft.mounted.current) setSending(false);
    if (result.ok || !ownsAttempt(key, id)) return;
    tl.sentHere.delete(id);
    const failed = result.unconfirmed
      ? attempt
      : { ...attempt, refusal: result.reason ?? explain(result.error) };
    storeAttempt(key, failed);
    if (!draft.mounted.current) return;
    if (!result.unconfirmed) files.failed(result.error);
    setPending(failed);
    show(failed);
  }
  const onSend = () => {
    const text = draft.current.current;
    if (files.blocked(text) || busy.current || pending || options.blocked || conv.stopping) return;
    const message = {
      text,
      clientMessageId: newClientMessageId(),
      ...files.message,
      ...options.pick,
    };
    void post({ message, ...files.display });
    if (busy.current) draft.change("");
  };
  let notice: WorkspaceModelNotice | undefined;
  if (hint) notice = { message: hint };
  if (conv.error && !options.notice) notice = { message: conv.error };
  return {
    notice,
    editor: {
      ...files.editor,
      onSend,
      value: draft.text,
      onChange: (text: string) => {
        setHint(undefined);
        draft.change(text);
      },
      sendDisabled:
        options.blocked ||
        sending ||
        !!pending ||
        conv.loading ||
        conv.stopping ||
        files.blocked(draft.text),
    },
  };
}
