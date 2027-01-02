"use client";

import type { WorkspaceModelNotice } from "@capybara-hq/design";
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { MessageInput } from "../../lib/conversations";
import { useErrorMessage } from "../../lib/use-error-message";
import { newClientMessageId } from "../conversation/ComposerBar";
import type { useConversationTimeline } from "../conversation/conversation-view/useConversationTimeline";
import type { ConversationState } from "../conversation/useConversation";
import { useDirectDraft } from "./use-direct-draft";
import { useDirectFiles } from "./use-direct-files";
import type { useDirectOptions } from "./use-direct-options";

function readAttempt(key: string): MessageInput | undefined {
  try {
    const saved = JSON.parse(sessionStorage.getItem(key) ?? "null");
    if (typeof saved?.text === "string" && typeof saved.clientMessageId === "string") return saved;
  } catch {}
}

export function useDirectReply(
  orgId: string,
  id: string,
  conv: ConversationState,
  options: ReturnType<typeof useDirectOptions>,
  tl: ReturnType<typeof useConversationTimeline>,
) {
  const draft = useDirectDraft(orgId, id);
  const key = `${draft.key}:reply`;
  const [pending, setPending] = useState<MessageInput>();
  const busy = useRef(false);
  const [sending, setSending] = useState(false);
  const explain = useErrorMessage();
  const files = useDirectFiles(orgId, !!pending);
  const { add, drop } = tl.pending;
  const clear = useCallback(
    (id: string) => {
      drop(id);
      setPending(undefined);
      try {
        sessionStorage.removeItem(key);
      } catch {}
    },
    [key, drop],
  );
  const restore = useRef(post);
  useLayoutEffect(() => {
    restore.current = post;
  });
  useLayoutEffect(() => {
    const saved = readAttempt(key);
    setPending(saved);
    if (saved) add(saved, () => void restore.current(saved));
  }, [key, add]);
  const confirmed =
    pending &&
    conv.events.some(
      (e) => e.type === "user_message" && e.payload.clientMessageId === pending.clientMessageId,
    );
  useLayoutEffect(() => {
    if (!confirmed || !pending) return;
    clear(pending.clientMessageId);
    files.sent();
  }, [confirmed, pending, clear, files.sent]);

  async function post(message: MessageInput) {
    if (busy.current) return;
    busy.current = true;
    setSending(true);
    const id = message.clientMessageId;
    tl.sentHere.set(id, Date.now());
    const visible = { ...message, display: files.display };
    add(visible);
    const result = await conv.send(message, "pending");
    if (!draft.mounted.current) return;
    busy.current = false;
    setSending(false);
    // Only the event (from POST or SSE) replaces the optimistic row. A
    // successful request can resolve before the query observer repaints.
    if (result.ok) return;
    tl.sentHere.delete(id);
    add(
      visible,
      () => void restore.current(message),
      result.unconfirmed
        ? undefined
        : {
            reason: result.reason ?? explain(result.error),
            dismiss: () => clear(id),
          },
    );
  }
  const onSend = () => {
    const text = draft.current.current;
    if (files.blocked(text) || busy.current || pending || options.blocked) return;
    const message = {
      text,
      clientMessageId: newClientMessageId(),
      ...options.pick,
      ...files.message,
    };
    try {
      sessionStorage.setItem(key, JSON.stringify(message));
    } catch {
      // The in-memory attempt can still be reconciled from the live event log.
    }
    setPending(message);
    draft.change("");
    void post(message);
  };
  let notice: WorkspaceModelNotice | undefined;
  if (conv.error && !options.notice) notice = { message: conv.error };
  return {
    notice,
    editor: {
      ...files.editor,
      onSend,
      value: draft.text,
      onChange: draft.change,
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
