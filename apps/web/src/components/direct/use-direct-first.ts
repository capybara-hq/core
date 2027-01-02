"use client";

import type { WorkspaceModelNotice } from "@capybara-hq/design";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useLayoutEffect, useRef, useState } from "react";
import { useRouter } from "../../i18n/navigation";
import { submitFirstMessage } from "../../lib/conversations";
import { messageBody } from "../../lib/conversations/messages";
import { seedNewConversation } from "../../lib/query/conversation";
import { keys } from "../../lib/query/keys";
import { useAppMutation } from "../../lib/query/mutation";
import { useErrorMessage } from "../../lib/use-error-message";
import { newClientMessageId } from "../conversation/ComposerBar";
import { deliveryUnknown } from "../conversation/send-failure";
import { useDirectDraft } from "./use-direct-draft";
import { useDirectFiles } from "./use-direct-files";
import type { useDirectOptions } from "./use-direct-options";

type Attempt = { text: string; body: string };
function recover(key: string): Attempt | undefined {
  try {
    const body = sessionStorage.getItem(key);
    if (!body) return;
    const parsed = JSON.parse(body);
    if (
      parsed.direct === true &&
      typeof parsed.message?.text === "string" &&
      typeof parsed.message.clientMessageId === "string"
    )
      return { text: parsed.message.text, body };
  } catch {}
}

// Keep the submitted bytes separate from whatever the person types next.
// Only explicit retry replays the same client ID, even after a page reload.
export function useDirectFirst(
  orgId: string,
  id: string,
  options: ReturnType<typeof useDirectOptions>,
) {
  const draft = useDirectDraft(orgId, id, true);
  const key = `${draft.key}:first`;
  const t = useTranslations();
  const message = useErrorMessage();
  const qc = useQueryClient();
  const router = useRouter();
  const lock = useRef(false);
  const [pending, setPending] = useState<Attempt>();
  const [error, setError] = useState<string>();
  const [navigating, setNavigating] = useState(false);
  const files = useDirectFiles(orgId, !!pending);
  useLayoutEffect(() => setPending(recover(key)), [key]);
  const send = useAppMutation({
    failOffline: true,
    fn: (body: string) => submitFirstMessage(orgId, body),
    invalidates: () => [],
  });
  function clear() {
    try {
      sessionStorage.removeItem(key);
    } catch {}
    setPending(undefined);
  }
  async function deliver(attempt: Attempt) {
    if (lock.current) return;
    lock.current = true;
    setError(undefined);
    try {
      const answer = await send.mutateAsync(attempt.body);
      if (!draft.mounted.current) return;
      const { conversation } = answer;
      seedNewConversation(qc, orgId, conversation, answer);
      files.sent();
      draft.transfer(conversation.id);
      clear();
      setNavigating(true);
      void qc.invalidateQueries({ queryKey: keys.org(orgId).conversationGroupsAll() });
      router.push(`/chat/${encodeURIComponent(conversation.id)}`);
    } catch (e) {
      if (!draft.mounted.current) return;
      lock.current = false;
      if (deliveryUnknown(e)) return;
      clear();
      files.failed(e);
      draft.change([attempt.text, draft.current.current].filter(Boolean).join("\n"));
      setError(message(e));
      void qc.invalidateQueries({ queryKey: keys.org(orgId).directChat() });
      void qc.invalidateQueries({ queryKey: keys.org(orgId).readiness() });
    }
  }
  function submit() {
    const text = draft.current.current;
    if (lock.current || pending || files.blocked(text) || options.blocked) return;
    const body = JSON.stringify({
      direct: true,
      devicePolicy: options.deviceId ? "selected" : "none",
      deviceId: options.deviceId,
      permission: options.permission,
      message: messageBody({
        text,
        clientMessageId: newClientMessageId(),
        ...options.pick,
        ...files.message,
      }),
    });
    try {
      sessionStorage.setItem(key, body);
    } catch {
      setError(t("direct.storage"));
      return;
    }
    const next = { text, body };
    setPending(next);
    draft.change("");
    void deliver(next);
  }
  let notice: WorkspaceModelNotice | undefined;
  if (send.isPending || navigating) notice = { message: t("direct.sending") };
  else if (pending)
    notice = {
      retryText: true,
      message: t("direct.retryFirst", { text: pending.text }),
      actionLabel: t("common.retry"),
      onAction: () => void deliver(pending),
    };
  else if (error && !options.notice) notice = { message: error };
  return {
    notice,
    editor: {
      ...files.editor,
      value: draft.text,
      onChange: (text: string) => {
        setError(undefined);
        draft.change(text);
      },
      onSend: submit,
      sendDisabled: options.blocked || !!pending || navigating || files.blocked(draft.text),
    },
  };
}
