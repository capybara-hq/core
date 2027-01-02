"use client";

import type { WorkspaceModelNotice } from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import { useLayoutEffect, useRef, useState } from "react";
import type { MessageInput } from "../../lib/conversations";
import { newClientMessageId } from "../conversation/ComposerBar";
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
) {
  const draft = useDirectDraft(orgId, id);
  const key = `${draft.key}:reply`;
  const [pending, setPending] = useState<MessageInput>();
  const busy = useRef(false);
  const [sending, setSending] = useState(false);
  const labels = useTranslations();
  const files = useDirectFiles(orgId, !!pending);
  useLayoutEffect(() => setPending(readAttempt(key)), [key]);
  const confirmed =
    pending &&
    conv.events.some(
      (e) => e.type === "user_message" && e.payload.clientMessageId === pending.clientMessageId,
    );
  useLayoutEffect(() => {
    if (!confirmed) return;
    setPending(undefined);
    try {
      sessionStorage.removeItem(key);
    } catch {}
  }, [confirmed, key]);

  async function post(message: MessageInput) {
    if (busy.current) return;
    busy.current = true;
    setSending(true);
    const result = await conv.send(message);
    if (!draft.mounted.current) return;
    busy.current = false;
    setSending(false);
    if (result.ok || !result.unconfirmed) {
      setPending(undefined);
      try {
        sessionStorage.removeItem(key);
      } catch {}
      if (result.ok) files.sent();
      else draft.change([message.text, draft.current.current].filter(Boolean).join("\n"));
    }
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
  if (sending) notice = { message: labels("direct.sending") };
  else if (pending)
    notice = {
      retryText: true,
      message: labels("direct.unknown", { text: pending.text }),
      actionLabel: labels("common.retry"),
      onAction: () => void post(pending),
    };
  else if (conv.error && !options.notice) notice = { message: conv.error };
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
