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
import { useLocale, useTranslations } from "next-intl";
import { useState } from "react";
import { useRouter } from "../../i18n/navigation";
import { findModel } from "../../lib/agents";
import type { TimelineEntry } from "../../lib/timeline";
import { ApprovalCard } from "../ApprovalCard";
import { ConnectCard } from "../ConnectCard";
import { useConversationTimeline } from "../conversation/conversation-view/useConversationTimeline";
import { LeftoverBubbles } from "../conversation/PendingBubbles";
import { useComposerUsage } from "../conversation/useComposerUsage";
import { type ConversationState, useConversation } from "../conversation/useConversation";
import { QuestionCard } from "../QuestionCard";
import { useSession } from "../shell/session";
import { useDirectOptions } from "./use-direct-options";
import { useDirectReply } from "./use-direct-reply";

type Timeline = ReturnType<typeof useConversationTimeline>;
type Context = { orgId: string; id: string; timeline: Timeline; details(): void };

function useEntries({ orgId, id, timeline, details }: Context) {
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
        return [{ id: key, kind: "user", text: visibleMessage(e) }];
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
  return text || e.files.map((f) => f.name).join(", ");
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
  const options = useDirectOptions(orgId, conv.conversation);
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
  const entries = useEntries({ orgId, id, timeline, details });
  const extras = [
    {
      id: "computer",
      label:
        conv.conversation?.devicePolicy === "none"
          ? t("ws.computer.none")
          : labels("direct.computer"),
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
        <LeftoverBubbles orgId={orgId} conversationId={id} readOnly={false} events={conv.events} />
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
