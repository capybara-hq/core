"use client";

import type { ComposerUsage } from "@capybara-hq/design";
import { useMemo } from "react";
import { COMPACTION_DEFAULTS } from "../../lib/compaction";
import type { ModelRef } from "../../lib/conversations";
import { localContextWindow } from "../../lib/local-context";
import { latestModel, latestUsage, usedTokens } from "../../lib/timeline";
import type { Session } from "../shell/session";
import type { ConversationState } from "./useConversation";

// A notice carries no measurement and does not trigger a row reload. Require
// coverage of the last substantive event even when the log is ahead of the row.
function coveredByRow(conv: ConversationState, lastSeq: number) {
  if (lastSeq === conv.state.lastSeq) return true;
  if (!Number.isSafeInteger(lastSeq) || lastSeq > conv.state.lastSeq) return false;
  const latest = conv.events.findLast((event) => event.type !== "external_notice");
  return latest !== undefined && latest.seq <= lastSeq;
}

// A reconnect can expose the refreshed row before the corresponding events. A
// historical measurement never supplies device identity or permission to resume.
function canShowLocalContext(
  conv: ConversationState,
  session: Session,
  orgId: string,
  conversationId: string,
  deviceId: string | undefined,
) {
  const row = conv.conversation;
  if (session.switching || !conv.readsSettled || conv.error || conv.stopping) return false;
  if (row?.kind !== "external" || row.parentConversationId) return false;
  if (session.me.currentOrgId !== orgId || row.orgId !== orgId || row.id !== conversationId)
    return false;
  if (!deviceId || row.deviceId !== deviceId || row.accountId !== session.me.account.id)
    return false;
  const target = row.external;
  return (
    target?.extension === "local-agents" &&
    typeof target.targetKey === "string" &&
    target.targetKey.trim() !== "" &&
    (target.state === "idle" || target.state === "ended") &&
    row.activity === null &&
    coveredByRow(conv, row.lastSeq) &&
    Object.keys(conv.state.externalDrafts).length === 0
  );
}

export function useComposerUsage({
  conv,
  orgId,
  conversationId,
  session,
  deviceId,
  busy,
  contextWindowOf,
  onCompact,
}: {
  conv: ConversationState;
  orgId: string;
  conversationId: string;
  session: Session;
  deviceId: string | undefined;
  busy: boolean;
  contextWindowOf(model: ModelRef): number | undefined;
  onCompact: ComposerUsage["onCompact"];
}) {
  const native = conv.conversation !== undefined && conv.conversation.kind !== "external";
  const local = !busy && canShowLocalContext(conv, session, orgId, conversationId, deviceId);
  const { events } = conv;
  const reading = useMemo(
    () => (local ? localContextWindow(conversationId, events) : undefined),
    [local, conversationId, events],
  );

  // Native conversations use the latest step call's usage against its model's window.
  const usage = useMemo(() => (native ? latestUsage(events) : null), [native, events]);
  const lastModel = useMemo(() => (native ? latestModel(events) : null), [native, events]);
  const usageModel: ModelRef | null = useMemo(
    () => (usage ? { provider: usage.provider, model: usage.model } : lastModel),
    [usage, lastModel],
  );
  const window_ = usageModel ? contextWindowOf(usageModel) : undefined;
  const contextPct =
    usage && window_ && window_ > 0 ? Math.round((usedTokens(usage) / window_) * 100) : null;
  let composerUsage: ComposerUsage | undefined;
  if (reading) composerUsage = { context: { ...reading, lastResponse: true } };
  else if (contextPct !== null) {
    // Members cannot read the org's own compaction threshold.
    composerUsage = {
      context: { pct: contextPct, over: contextPct >= COMPACTION_DEFAULTS.threshold * 100 },
      ...(onCompact ? { onCompact } : {}),
    };
  }
  return { usageModel, contextPct, composerUsage };
}
