"use client";
import { useDesignT, useToast, WorkspaceHandoff, WorkspaceThread } from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import { useLayoutEffect, useMemo, useRef } from "react";
import { useRouter } from "../../i18n/navigation";
import { readDirectDraft, saveDirectDraft } from "../../lib/direct-draft";

import type { FailedRun, TimelineEntry } from "../../lib/timeline";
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
  const origins = new Map<string, number>();
  const replies = new Map<number, number>();
  // A message can arrive while the model is already calling a tool. Only
  // consider messages the corresponding step actually saw.
  const absorbed = new Map<string, number>();
  const messages: number[] = [];
  for (const event of events) {
    if (event.type === "user_message") messages.push(event.seq);
    if (event.type === "assistant_message" && event.runId) {
      const seq = origins.get(event.runId);
      if (seq !== undefined && seq === messages.at(-1) && event.payload.stopReason === "end_turn")
        replies.set(event.seq, seq);
    }
    if (event.type === "model_call")
      absorbed.set(`${event.runId}/${event.payload.step}`, event.payload.request.absorbedUpToSeq);
    if (
      event.type !== "tool_result" ||
      !event.payload.isError ||
      event.payload.deviceRefusal?.reason !== "device_policy_none" ||
      event.payload.deviceRefusal.action !== "start_new_chat_with_device"
    )
      continue;
    const upto = absorbed.get(`${event.runId}/${event.payload.step}`);
    if (upto === undefined) continue;
    const original = messages.findLast((seq) => seq <= upto);
    if (original !== undefined) {
      refused.add(original);
      if (event.runId) origins.set(event.runId, original);
    }
  }
  return { refused, replies };
}
function useHandoff(orgId: string, conv: ConversationState, entries: readonly TimelineEntry[]) {
  const labels = useTranslations();
  const toast = useToast();
  const account = useSession().me.account.id;
  const router = useRouter();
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

  const open = useRef(handoff);
  useLayoutEffect(() => {
    open.current = handoff;
  });
  const events = conv.events;
  const policy = conv.conversation?.devicePolicy;
  return useMemo(() => {
    const { refused, replies } = refusalMessages(events);
    const users = new Map<number, Extract<TimelineEntry, { kind: "user" }>>();
    // A process can close on prose before the run itself succeeds.
    const finished = new Set(events.filter((e) => e.type === "run_finished").map((e) => e.runId));
    const placed = new Set<number>();
    const handoffAnswers = new Map<string, number>();
    const eligible = (e: Extract<TimelineEntry, { kind: "user" }>) =>
      policy === "none" && e.authorAccountId === account;
    for (const e of entries) {
      if (e.kind === "user") users.set(e.seq, e);
      if (
        e.kind !== "prose" ||
        e.responseSeq === undefined ||
        e.streaming ||
        e.narration ||
        e.at === undefined ||
        !e.text.trim()
      )
        continue;
      const original = replies.get(e.responseSeq);
      const user = original === undefined ? undefined : users.get(original);
      if (!user || !eligible(user)) continue;
      placed.add(user.seq);
      if (e.step && finished.has(e.step.runId)) handoffAnswers.set(e.step.runId, e.responseSeq);
    }
    function button(e: Extract<TimelineEntry, { kind: "user" }>) {
      return eligible(e) ? (
        <WorkspaceHandoff needsComputer={refused.has(e.seq)} onComputer={() => open.current(e)} />
      ) : null;
    }
    return {
      handoffAnswers,
      afterUser: (e: Extract<TimelineEntry, { kind: "user" }>) =>
        placed.has(e.seq) ? null : button(e),
      afterReply: (seq: number) => {
        const original = replies.get(seq);
        const e = original === undefined ? undefined : users.get(original);
        return e ? button(e) : null;
      },
    };
  }, [events, entries, account, policy]);
}

function visibleMessage(e: Extract<TimelineEntry, { kind: "user" }>) {
  const text =
    e.segments?.map((s) => (typeof s === "string" ? s : `@${s.label}`)).join("") ?? e.text;
  return text;
}

export function DirectThread({ orgId, id }: { orgId: string; id: string }) {
  const t = useDesignT();
  const labels = useTranslations();
  const composer = useRef<ComposerControl>(null);
  const { conv, tl, permission, deviceLabel, contextPct, page, dialogs, actions } =
    useConversationPage(orgId, id, composer);
  const options = useDirectOptions(orgId, conv.conversation, {
    picker: conv.conversation?.deviceId ? permission.picker : undefined,
    blocked: permission.saving || conv.stopping,
  });
  const reply = useDirectReply(orgId, id, conv, options, tl);
  const handoff = useHandoff(orgId, conv, tl.base.entries);
  const retry = useRef({ actions, pick: options.pick });
  useLayoutEffect(() => {
    retry.current = { actions, pick: options.pick };
  });
  const blocked = options.blocked;
  const pending = tl.pending.shown;
  const workspace = useMemo(
    () => ({
      blocked,
      pending,
      conversationId: id,
      ...handoff,
      retry: (run: FailedRun) => retry.current.actions.retry(run, retry.current.pick),
    }),
    [id, blocked, pending, handoff],
  );
  const noComputer = conv.conversation?.devicePolicy === "none";

  const extras = [
    {
      id: "computer",
      icon: noComputer ? ("circle-dashed" as const) : ("laptop" as const),
      label:
        conv.conversation?.devicePolicy === "none"
          ? t("ws.computer.none")
          : (deviceLabel ?? labels("direct.computer")),
    },
    ...options.extras,
  ];
  return (
    <WorkspaceActions.Provider value={workspace}>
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
          stopping: conv.stopping,
          onStop: conv.stop,
        }}
      />
      {dialogs}
    </WorkspaceActions.Provider>
  );
}
