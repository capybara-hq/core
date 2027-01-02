"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useMemo } from "react";
import { connectorIconUrl } from "../../../lib/connectors";
import type { ExternalConversationView, ExternalDisplayState } from "../../../lib/conversations";
import { groupProcess } from "../../../lib/process";
import { ownsAgentMap, sentHereOf } from "../../../lib/query/conversation";
import { useWhoWaits } from "../../../lib/query/who-waits";
import { runParts } from "../../../lib/run-row";
import {
  dispatchedAny,
  useSubagents,
  useTreeLookup,
  useUsageWithSubagents,
} from "../../../lib/subagents";
import {
  awaitedMessage,
  buildEventTimeline,
  composerWait,
  type EventTimeline,
  runStats,
  streamedToolKeys,
  toolKeysOf,
  withDrafts,
  workingLineVisible,
} from "../../../lib/timeline";
import {
  buildExternalTimeline,
  settleExternalBlocks,
  withExternalDrafts,
} from "../../../lib/timeline-external";
import { useToolInfo } from "../../../lib/tool-info";
import { latestPromptOf } from "../latest-prompt";
import { usePendingSends } from "../PendingBubbles";
import { useDeviceRefresh } from "../PropertiesSections";
import { useLocalSendWaits } from "../use-local-send-waits";
import { useBackgroundLive } from "../useBackgroundLive";
import type { useConversation } from "../useConversation";
import { useReadPosition } from "../useReadPosition";
import { useAwaitBackstop } from "./useConversationActions";

export function useConversationTimeline(opts: {
  orgId: string;
  conversationId: string;
  conv: ReturnType<typeof useConversation>;
  accountId: string;
  isExternal: boolean;
  external: ExternalConversationView | null;
  externalState: ExternalDisplayState;
}) {
  const { orgId, conversationId, conv, accountId, isExternal, external, externalState } = opts;
  const localSendWaits = useLocalSendWaits(
    orgId,
    conversationId,
    accountId,
    conv.conversation,
    conv.events,
  );
  const t = useTranslations("chat");
  const locale = useLocale() === "zh" ? "zh" : "en";

  // a streaming call's tool too: its row shows what the tool's `inputView` declares (spec §6.4)
  const logKeys = useMemo(() => toolKeysOf(conv.events), [conv.events]);
  const streamed = useMemo(() => streamedToolKeys(conv.state.drafts), [conv.state.drafts]);
  const keys = useMemo(
    () => (streamed.length === 0 ? logKeys : [...new Set([...logKeys, ...streamed])]),
    [logKeys, streamed],
  );
  const info = useToolInfo(orgId, conversationId, keys);
  useDeviceRefresh(orgId, conversationId, conv.events);
  const subagents = useSubagents(
    orgId,
    conversationId,
    conv.events,
    conv.state.progress,
    conv.seedProgress,
  );
  const usageAll = useUsageWithSubagents(orgId, conversationId, conv.events);
  const views = useMemo(
    () => (subagents.views ? new Map(subagents.views.map((v) => [v.id, v])) : undefined),
    [subagents.views],
  );
  const whoWaits = useWhoWaits(conv.people);
  const backgroundTasks = useBackgroundLive(orgId, conversationId, conv.events);
  // the tree is a root's (a sub-agent's page, or one still loading, reads none)
  const isRoot =
    conv.conversation !== undefined && !conv.conversation.parentConversationId && !isExternal;
  const ownsRoot = ownsAgentMap(conv.conversation, accountId);
  const tree = useTreeLookup(orgId, conversationId, conv.events, ownsRoot);

  // The log's timeline is rebuilt when the log changes; a delta frame only adds the drafts (I3).
  const waitStatus = conv.conversation?.localSendResuming ? "sending" : "waiting";
  const base = useMemo<EventTimeline>(
    () =>
      isExternal
        ? {
            entries: buildExternalTimeline(
              conv.events,
              external?.extension === "local-agents" ? external.targetKey : undefined,
              externalState,
              conv.conversation?.localReadOnly,
              localSendWaits,
              conv.conversation?.localStop === "online" ? "stopping" : waitStatus,
            ),
            modelOf: () => null,
            info,
            locale,
          }
        : buildEventTimeline(conv.events, info, locale, {
            progress: conv.state.progress,
            ...(views ? { views } : {}),
            whoWaits,
            ...(tree ?? {}),
            ...(backgroundTasks ? { backgroundTasks } : {}),
            // a bubble's connector token leads with the connector's icon, as in the composer
            connectorIcon: (connectorId) => connectorIconUrl(orgId, connectorId),
          }),
    [
      conv.events,
      externalState,
      conv.conversation?.localReadOnly,
      conv.conversation?.localStop,
      waitStatus,
      localSendWaits,
      external?.extension,
      external?.targetKey,
      info,
      locale,
      conv.state.progress,
      views,
      whoWaits,
      tree,
      backgroundTasks,
      orgId,
      isExternal,
    ],
  );
  const entries = useMemo(
    () =>
      isExternal
        ? withExternalDrafts(base.entries, conv.state.externalDrafts)
        : withDrafts(base, conv.state.drafts),
    [base, conv.state.drafts, conv.state.externalDrafts, isExternal],
  );

  // the window's runs after those started above it (history paging spec §5)
  const windowStats = useMemo(() => runStats(conv.events), [conv.events]);
  const pending = usePendingSends(conv.events);
  const sendingCount = pending.shown.filter((p) => !p.retry).length;
  const qc = useQueryClient();
  const sentHere = sentHereOf(qc, orgId, conversationId);
  // Keep the composer active across submission and receipt, even before the run starts.
  const awaited = awaitedMessage(conv.events, sentHere);
  const awaitAt = useAwaitBackstop(
    awaited?.type === "user_message" && awaited.payload.clientMessageId !== undefined
      ? sentHere.get(awaited.payload.clientMessageId)
      : undefined,
  );
  const showLine =
    !isExternal &&
    workingLineVisible(conv.events, conv.state.drafts, {
      waiting: conv.waiting,
      pending: sendingCount,
      sentHere,
      now: awaitAt,
    });
  const planningInThread = showLine && conv.running;
  const delivering = showLine && !conv.running;
  const deliveryLabel = sendingCount > 0 ? t("status.sending") : t("interjectionPending");
  // the going run's clock times its latest block's head from the run's start (spec §1.3)
  const threadEntries = useMemo(
    () =>
      isExternal
        ? // A confirmed stop or loss of evidence also settles live clocks.
          settleExternalBlocks(groupProcess(entries), externalState)
        : groupProcess(entries, windowStats, planningInThread),
    [entries, windowStats, planningInThread, isExternal, externalState],
  );
  const read = useReadPosition(orgId, conversationId, conv, threadEntries);
  const latestPrompt = useMemo(
    () =>
      conv.loading || isExternal || conv.conversation?.id !== conversationId
        ? undefined
        : latestPromptOf(threadEntries, conv.events, orgId, conversationId),
    [
      conv.loading,
      isExternal,
      conv.conversation?.id,
      conversationId,
      threadEntries,
      conv.events,
      orgId,
    ],
  );
  // Display activity is independent of the safety stop offered for an uncertain turn.
  const externalWorking = isExternal && externalState === "running";
  const externalWaiting = isExternal && externalState === "waiting";
  const submitting = sendingCount > 0 && !conv.conversation?.localTurn;
  const running = isExternal ? externalWorking || submitting : conv.running;
  const active = isExternal ? running || externalWaiting : running || conv.waiting || delivering;
  // what a message does while the run waits for a person: skips the viewer's question, or waits
  const waitHint = useMemo(
    () => (conv.waiting && !isExternal ? composerWait(conv.events, accountId) : null),
    [conv.waiting, conv.events, accountId, isExternal],
  );
  const stats = useMemo(
    () =>
      windowStats.turns > 0 || conv.turnsBefore > 0
        ? { ...windowStats, turns: windowStats.turns + conv.turnsBefore }
        : windowStats,
    [windowStats, conv.turnsBefore],
  );
  const hasSubagents = dispatchedAny(conv.events) || (subagents.views?.length ?? 0) > 0;

  return {
    info,
    subagents,
    usageAll,
    isRoot,
    ownsRoot,
    base,
    entries,
    pending,
    sentHere,
    delivery: delivering ? deliveryLabel : null,
    threadEntries,
    read,
    latestPrompt,
    externalWaiting,
    running,
    active,
    waitHint,
    stats,
    hasSubagents,
  };
}

export function useLastRunParts(
  base: EventTimeline,
  usageModelName: string | undefined,
  locale: "zh" | "en",
) {
  const t = useTranslations("chat");
  // The properties panel's last-run row (spec §6.16.17): the newest run row's parts, its model
  // only when it differs from the Model row's.
  return useMemo(() => {
    const r = base.entries.findLast((e) => e.kind === "run");
    if (r?.kind !== "run") return undefined;
    const sameModel = r.model !== null && r.model.model === usageModelName;
    const parts = runParts(sameModel ? { ...r, model: null } : r, locale, (n) =>
      t("run.tokens", { n }),
    );
    return parts.length > 0 ? parts : undefined;
  }, [base, locale, t, usageModelName]);
}
