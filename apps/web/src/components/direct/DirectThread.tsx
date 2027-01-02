"use client";

import {
  ToolRow,
  useDesignT,
  useTimeZone,
  useToast,
  WorkspaceListControl,
  WorkspaceThread,
  type WorkspaceThreadEntry,
} from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useState } from "react";
import { useRouter } from "../../i18n/navigation";
import { findModel } from "../../lib/agents";
import { deviceName } from "../../lib/devices";
import { readDirectDraft, saveDirectDraft } from "../../lib/direct-draft";
import { devicesQuery } from "../../lib/query/devices";
import type { TimelineEntry } from "../../lib/timeline";
import { ApprovalCard } from "../ApprovalCard";
import { ConnectCard } from "../ConnectCard";
import { newClientMessageId } from "../conversation/ComposerBar";
import { useConversationTimeline } from "../conversation/conversation-view/useConversationTimeline";
import { LeftoverBubbles } from "../conversation/PendingBubbles";
import { useConversationPermission } from "../conversation/PermissionPicker";
import { useComposerUsage } from "../conversation/useComposerUsage";
import { type ConversationState, useConversation } from "../conversation/useConversation";
import { QuestionCard } from "../QuestionCard";
import { useSession } from "../shell/session";
import { firstDraftKey } from "./use-direct-draft";
import { useDirectOptions } from "./use-direct-options";
import { useDirectReply } from "./use-direct-reply";

type Timeline = ReturnType<typeof useConversationTimeline>;
type Context = {
  orgId: string;
  id: string;
  timeline: Timeline;
  conv: ConversationState;
  details(): void;
};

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
function useEntries({ orgId, id, timeline, details, conv }: Context) {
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
  const [expanded, setExpanded] = useState<string[]>([]);
  const t = useDesignT();
  const labels = useTranslations();
  const toast = useToast();
  const time = new Intl.DateTimeFormat(useLocale(), {
    hour: "2-digit",
    minute: "2-digit",
    timeZone: useTimeZone(),
  });
  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      toast.success(t("ws.thread.copied"));
    } catch {
      toast.error(labels("direct.copyFailed"));
    }
  }
  function entry(e: TimelineEntry): WorkspaceThreadEntry[] {
    const key = e.key;
    const card = { id: key, kind: "action" as const };
    switch (e.kind) {
      case "user":
        return [
          {
            id: key,
            kind: "user",
            text: [visibleMessage(e), ...e.files.map((f) => f.name)].filter(Boolean).join("\n"),
            needsComputer: refused.has(e.seq),
            onComputer:
              conv.conversation?.devicePolicy === "none" && e.authorAccountId === account
                ? () => handoff(e)
                : undefined,
          },
        ];
      case "prose":
        return [
          {
            id: key,
            kind: "assistant",
            text: e.text,
            replyRef: timeline.read?.seq === e.responseSeq ? timeline.read?.ref : undefined,
            footerTime: e.at !== undefined ? time.format(new Date(e.at)) : undefined,
            onCopy: e.streaming ? undefined : () => void copy(e.text),
          },
        ];
      case "tools":
        return [
          {
            id: key,
            kind: "tool",
            tool: {
              id: key,
              steps: [],
              label: labels("direct.steps", { count: e.rows.length }),
              expanded: expanded.includes(key),
              onToggle: () =>
                setExpanded((prev) =>
                  prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key],
                ),
              details: e.rows.map((tool) => <ToolRow key={tool.callId} row={tool.row} />),
            },
          },
        ];
      case "approval":
        return [
          {
            ...card,
            content: (
              <ApprovalCard
                orgId={orgId}
                conversationId={id}
                item={e.item}
                info={timeline.info.get(e.item.toolKey)}
              />
            ),
          },
        ];
      case "question":
        return [{ ...card, content: <QuestionCard orgId={orgId} item={e.item} /> }];
      case "connect":
        return [
          { ...card, content: <ConnectCard orgId={orgId} item={e.item} allowRetry={false} /> },
        ];
      case "run":
        if (e.status === "stopped")
          return [{ ...card, content: <WorkspaceListControl label={labels("direct.stopped")} /> }];
        if (e.status === "failed")
          return [
            { ...card, action: { id: key, label: labels("direct.runError"), onClick: details } },
          ];
        return [];
      default:
        return [];
    }
  }
  return timeline.entries.flatMap(entry);
}

function visibleMessage(e: Extract<TimelineEntry, { kind: "user" }>) {
  const text =
    e.segments?.map((s) => (typeof s === "string" ? s : `@${s.label}`)).join("") ?? e.text;
  return text;
}

function History({ conv }: { conv: ConversationState }) {
  const t = useTranslations();
  if (conv.loading || conv.history?.state === "loading")
    return <WorkspaceListControl label={t("common.loading")} />;
  if (!conv.history || conv.history.state === "start") return null;
  return (
    <WorkspaceListControl
      label={conv.history.state === "failed" ? t("common.retry") : t("direct.earlier")}
      onClick={conv.history.loadEarlier}
    />
  );
}

export function DirectThread({ orgId, id }: { orgId: string; id: string }) {
  const session = useSession();
  const t = useDesignT();
  const labels = useTranslations();
  const router = useRouter();
  const accountId = session.me.account.id;
  const conv = useConversation(orgId, id, accountId);
  const deviceId = conv.conversation?.deviceId;
  const devices = useQuery({ ...devicesQuery(orgId), enabled: !!deviceId });
  const device = devices.data?.items.find((d) => d.id === deviceId && d.ownerKind === "personal");
  const deviceLabel = device && deviceName(device, labels("devices.personal"));
  const placement = useConversationPermission({
    orgId,
    conversationId: id,
    row: deviceId ? conv.conversation : undefined,
    events: conv.events,
    deviceLabel,
  });
  const options = useDirectOptions(orgId, conv.conversation, { picker: placement.picker });
  const reply = useDirectReply(orgId, id, conv, options);
  const timeline = useConversationTimeline({
    orgId,
    conversationId: id,
    conv,
    accountId,
    isExternal: false,
    external: null,
    externalState: "idle",
  });
  const { contextPct } = useComposerUsage({
    conv,
    orgId,
    conversationId: id,
    session,
    deviceId: conv.conversation?.deviceId ?? undefined,
    busy: timeline.active,
    contextWindowOf: (m) => findModel(options.providers ?? [], m)?.contextWindow,
    onCompact: undefined,
  });
  const details = () => router.push(`/chat/${encodeURIComponent(id)}?classic=1`);
  const entries = useEntries({ orgId, id, timeline, details, conv });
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
  const state = conv.waiting ? "wait" : "run";
  return (
    <WorkspaceThread
      entries={entries}
      follow
      above={<History conv={conv} />}
      below={
        <>
          {placement.notice}
          <LeftoverBubbles
            orgId={orgId}
            conversationId={id}
            readOnly={false}
            events={conv.events}
          />
        </>
      }
      status={
        timeline.active
          ? { kind: state, text: conv.waiting ? t("ws.status.waiting") : t("ws.status.working") }
          : undefined
      }
      notice={reply.notice ?? options.notice}
      composer={{
        ...options.controls,
        ...reply.editor,
        extras,
        placeholder: t("ws.composer.placeholder"),
        contextPercent: contextPct ?? undefined,
        running: timeline.active,
        onStop: conv.stop,
      }}
    />
  );
}
