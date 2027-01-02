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
import type { PendingSend } from "../conversation/PendingBubbles";
import { deliveryUnknown } from "../conversation/send-failure";
import { useDirectDraft } from "./use-direct-draft";
import { useDirectFiles } from "./use-direct-files";
import type { useDirectOptions } from "./use-direct-options";

type Attempt = PendingSend & { body: string };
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
      return {
        clientMessageId: parsed.message.clientMessageId,
        text: parsed.message.text,
        files: [],
        body,
      };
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
  function forget() {
    try {
      sessionStorage.removeItem(key);
    } catch {}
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
      forget();
      setNavigating(true);
      void qc.invalidateQueries({ queryKey: keys.org(orgId).conversationGroupsAll() });
      router.push(`/chat/${encodeURIComponent(conversation.id)}`);
    } catch (e) {
      if (!draft.mounted.current) return;
      lock.current = false;
      if (deliveryUnknown(e)) return;
      files.failed(e);
      setError(message(e));
      void qc.invalidateQueries({ queryKey: keys.org(orgId).directChat() });
      void qc.invalidateQueries({ queryKey: keys.org(orgId).readiness() });
    }
  }
  function submit() {
    const text = draft.current.current;
    if (lock.current || pending || files.blocked(text) || options.blocked) return;
    const clientMessageId = newClientMessageId();
    const body = JSON.stringify({
      direct: true,
      devicePolicy: options.deviceId ? "selected" : "none",
      deviceId: options.deviceId,
      permission: options.permission,
      message: messageBody({
        text,
        clientMessageId,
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
    const next = { text, body, clientMessageId, ...files.display };
    setPending(next);
    draft.change("");
    void deliver(next);
  }
  let notice: WorkspaceModelNotice | undefined;
  const sending = send.isPending || navigating;
  if (!pending && error && !options.notice) notice = { message: error };
  const dismiss = () => {
    forget();
    setPending(undefined);
    setError(undefined);
  };
  const bubble: PendingSend | undefined = pending && {
    ...pending,
    ...(!sending && { retry: () => void deliver(pending) }),
    ...(error && { rejected: { reason: error, dismiss } }),
  };
  return {
    bubble,
    sending,
    notice,
    editor: {
      ...files.editor,
      value: draft.text,
      onChange: (text: string) => {
        if (!pending) setError(undefined);
        draft.change(text);
      },
      onSend: submit,
      sendDisabled: options.blocked || !!pending || navigating || files.blocked(draft.text),
    },
  };
}
