"use client";
import { useDesignT, useToast, WorkspaceHandoff, WorkspaceThread } from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import { useRef } from "react";
import { useRouter } from "../../i18n/navigation";
import { readDirectDraft, saveDirectDraft } from "../../lib/direct-draft";
import type { TimelineEntry } from "../../lib/timeline";
import { type ComposerControl, newClientMessageId } from "../conversation/ComposerBar";
import { useConversationPage } from "../conversation/ConversationView";
import { WorkspaceActions } from "../conversation/thread/WorkspaceActions";
import type { ConversationState } from "../conversation/useConversation";
import { useSession } from "../shell/session";
import { firstDraftKey } from "./use-direct-draft";
import { useDirectOptions } from "./use-direct-options";
import { useDirectReply } from "./use-direct-reply";

function refusalMessages(events: ConversationState["events"]) {
  const refused = new Set<number>();
  // A message can arrive while the model is already calling a tool. Only
  // consider messages the corresponding step actually saw.
  const absorbed = new Map<string, number>();
  const messages: number[] = [];
  for (const event of events) {
    if (event.type === "user_message") messages.push(event.seq);
    if (event.type === "model_call")
      absorbed.set(`${event.runId}/${event.payload.step}`, event.payload.request.absorbedUpToSeq);
    if (
      event.type !== "tool_result" ||
      event.payload.deviceRefusal?.action !== "start_new_chat_with_device"
    )
      continue;
    const upto = absorbed.get(`${event.runId}/${event.payload.step}`);
    if (upto === undefined) continue;
    const original = messages.findLast((seq) => seq <= upto);
    if (original !== undefined) refused.add(original);
  }
  return refused;
}
function useHandoff(orgId: string, conv: ConversationState) {
  const labels = useTranslations();
  const toast = useToast();
  const account = useSession().me.account.id;
  const router = useRouter();
  const refused = refusalMessages(conv.events);
  function handoff(e: Extract<TimelineEntry, { kind: "user" }>) {
    const next = newClientMessageId();
    const draftKey = firstDraftKey(account, orgId, next);
    const text = visibleMessage(e);
    const refs =
      e.segments ||
      e.files.length ||
      e.attachments.length ||
      e.conversationRefs?.length ||
      e.projectFiles?.length ||
      e.skill;
    saveDirectDraft(draftKey, text ? [text] : []);
    if (text && readDirectDraft(draftKey)[0] !== text) {
      toast.error(labels("direct.storage"));
      return;
    }
    router.push(`/?new=${encodeURIComponent(next)}&computer=1${refs ? "&references=1" : ""}`);
  }

  return (e: Extract<TimelineEntry, { kind: "user" }>) =>
    conv.conversation?.devicePolicy === "none" && e.authorAccountId === account ? (
      <WorkspaceHandoff needsComputer={refused.has(e.seq)} onComputer={() => handoff(e)} />
    ) : null;
}

function visibleMessage(e: Extract<TimelineEntry, { kind: "user" }>) {
  const text =
    e.segments?.map((s) => (typeof s === "string" ? s : `@${s.label}`)).join("") ?? e.text;
  return text;
}

export function DirectThread({ orgId, id }: { orgId: string; id: string }) {
  const t = useDesignT();
  const labels = useTranslations();
  const router = useRouter();
  const composer = useRef<ComposerControl>(null);
  const { conv, tl, permission, deviceLabel, contextPct, page, dialogs, actions } =
    useConversationPage(orgId, id, composer);
  const options = useDirectOptions(orgId, conv.conversation, {
    picker: conv.conversation?.deviceId ? permission.picker : undefined,
  });
  const reply = useDirectReply(orgId, id, conv, options, tl);
  const afterUser = useHandoff(orgId, conv);
  const details = () => router.push(`/chat/${encodeURIComponent(id)}?classic=1`);

  const extras = [
    {
      id: "computer",
      label:
        conv.conversation?.devicePolicy === "none"
          ? t("ws.computer.none")
          : (deviceLabel ?? labels("direct.computer")),
    },
    ...options.extras,
    { id: "details", label: labels("direct.details"), onClick: details },
  ];
  return (
    <WorkspaceActions.Provider
      value={{
        blocked: options.blocked,
        pending: tl.pending.shown,
        conversationId: id,
        afterUser,
        retry: (run) => actions.retry(run, options.pick),
      }}
    >
      <WorkspaceThread
        conversation={page}
        above={permission.notice}
        notice={reply.notice ?? options.notice}
        composer={{
          ...options.controls,
          ...reply.editor,
          extras,
          placeholder: t("ws.composer.placeholder"),
          contextPercent: contextPct ?? undefined,
          running: conv.running || conv.waiting,
          onStop: conv.stop,
        }}
      />
      {dialogs}
    </WorkspaceActions.Provider>
  );
}
