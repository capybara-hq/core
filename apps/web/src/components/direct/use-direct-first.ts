"use client";

import type { WorkspaceModelNotice } from "@capybara-hq/design";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { useLayoutEffect, useRef, useState } from "react";
import { useRouter, useSearchParams } from "../../i18n/navigation";
import { submitFirstMessage } from "../../lib/conversations";
import { messageBody } from "../../lib/conversations/messages";
import { readDirectDraft } from "../../lib/direct-draft";
import { seedNewConversation } from "../../lib/query/conversation";
import { keys } from "../../lib/query/keys";
import { useAppMutation } from "../../lib/query/mutation";
import { useErrorMessage } from "../../lib/use-error-message";
import { newClientMessageId } from "../conversation/ComposerBar";
import type { PendingSend } from "../conversation/PendingBubbles";
import { deliveryUnknown } from "../conversation/send-failure";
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
  const handoff = useSearchParams().has("computer");
  const lock = useRef(false);
  const [pending, setPending] = useState<Attempt>();
  const [error, setError] = useState<string>();
  const [navigating, setNavigating] = useState(false);
  const files = useDirectFiles(orgId, !!pending);
  useLayoutEffect(() => setPending(readAttempt(key)), [key]);
  useLayoutEffect(() => {
    const recover = (event: Event) => {
      if ((event as CustomEvent).detail !== key) return;
      const attempt = readAttempt(key);
      setPending(attempt);
      if (!attempt) draft.change(readDirectDraft(draft.key).join(""));
    };
    window.addEventListener("direct-first-settled", recover);
    return () => window.removeEventListener("direct-first-settled", recover);
  });
  const send = useAppMutation({
    failOffline: true,
    fn: (body: string) => submitFirstMessage(orgId, body),
    invalidates: () => [],
  });
  async function deliver(attempt: Attempt) {
    if (lock.current || !attempt.body || options.blocked) return;
    if (!storeAttempt(key, attempt)) {
      setError(t("direct.storage"));
      return;
    }
    lock.current = true;
    setError(undefined);
    setPending(attempt);
    const id = attempt.message.clientMessageId;
    try {
      const answer = await send.mutateAsync(attempt.body);
      // Sign-out or another completed attempt may already have cleared this key.
      if (!ownsAttempt(key, id)) return;
      const { conversation } = answer;
      seedNewConversation(qc, orgId, conversation, answer);
      draft.transfer(conversation.id);
      forgetAttempt(key, id);
      const k = keys.org(orgId);
      for (const queryKey of [k.conversationGroupsAll(), k.conversationList("recent")])
        void qc.invalidateQueries({ queryKey });
      if (!draft.mounted.current) return;
      files.sent();
      setNavigating(true);
      const href = `/chat/${encodeURIComponent(conversation.id)}`;
      if (handoff) router.replace(href);
      else router.push(href);
    } catch (e) {
      lock.current = false;
      if (deliveryUnknown(e) || !ownsAttempt(key, id)) return;
      const rejected = { ...attempt, refusal: message(e) };
      storeAttempt(key, rejected);
      if (draft.mounted.current) {
        files.failed(e);
        setPending(rejected);
      }
      void qc.invalidateQueries({ queryKey: keys.org(orgId).directChat() });
      void qc.invalidateQueries({ queryKey: keys.org(orgId).readiness() });
    } finally {
      if (!draft.mounted.current)
        window.dispatchEvent(new CustomEvent("direct-first-settled", { detail: key }));
    }
  }
  function create(text: string, ids?: string[]): Attempt {
    const message = messageBody({
      text,
      clientMessageId: newClientMessageId(),
      ...options.pick,
      ...(ids && { files: ids }),
    });
    const body = JSON.stringify({
      direct: true,
      devicePolicy: options.deviceId ? "selected" : "none",
      deviceId: options.deviceId,
      permission: options.permission,
      message,
    });
    return { body, message, ...files.display };
  }
  function submit() {
    const text = draft.current.current;
    if (lock.current || pending || files.blocked(text) || options.blocked) return;
    const next = create(text, files.message.files);
    void deliver(next);
    if (lock.current) draft.change("");
  }
  let notice: WorkspaceModelNotice | undefined;
  const sending = send.isPending || navigating;
  if (error && !options.notice) notice = { message: error };
  function restore() {
    if (!pending) return;
    draft.change(restoredText(pending.message.text, draft.current.current));
    if (pending.message.files?.length && !files.display.files.length)
      setError(t("direct.reattach"));
    forgetAttempt(key, pending.message.clientMessageId);
    setPending(undefined);
  }
  function retry() {
    if (!pending) return;
    if (!pending.refusal) return void deliver(pending);
    const next = create(pending.message.text, pending.message.files);
    void deliver({ ...next, files: pending.files });
  }
  const bubble: PendingSend | undefined = pending && {
    clientMessageId: pending.message.clientMessageId,
    text: pending.message.text,
    files: pending.files,
    ...(!sending && { retry }),
    ...(pending.refusal && {
      rejected: { reason: pending.refusal, dismiss: restore, restore: true },
    }),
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
