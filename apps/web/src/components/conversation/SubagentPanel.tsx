"use client";

import {
  Button,
  formatDuration,
  RightPanel,
  Spinner,
  SubagentTask,
  subagentWaitingLabel,
  Text,
  ThreadHistory,
  useNow,
} from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useEffect, useMemo } from "react";
import type { ConversationEvent, ModelRef } from "../../lib/conversations";
import { groupProcess } from "../../lib/process";
import { conversationQuery } from "../../lib/query/conversation";
import { useWhoWaits } from "../../lib/query/who-waits";
import { subagentToolKeys, toolsLine } from "../../lib/subagents";
import {
  buildTimeline,
  latestModel,
  latestUsage,
  runStats,
  toolKeysOf,
  usedTokens,
  workedMsAt,
} from "../../lib/timeline";
import { useToolInfo } from "../../lib/tool-info";
import type { SubtreeStops } from "./right-area/subtree-stops";
import { Thread } from "./Thread";
import { useConversation } from "./useConversation";

type Started = Extract<ConversationEvent, { type: "subagent_started" }>["payload"];

export type SubagentPanelProps = {
  subtree: SubtreeStops;
  orgId: string;
  /** The conversation the panel opens in: only its own sub-agents are shown. */
  parentId: string;
  subagentId: string;
  /** The task name from the parent (dispatch or list); the panel's title. */
  description?: string;
  contextWindowOf(m: ModelRef): number | undefined;
  reasoningOf(m: ModelRef): boolean | undefined;
  /**
   * Opens an agent in the agent map (the record's own `Agent` calls: its sub-agents, and a
   * nested wait's transcript); absent: those calls have no open action.
   */
  onOpenAgent?(id: string, transcript?: boolean): void;
  /** Opens the agent map (the record's sub-agent groups' header link); absent: no link. */
  onOpenAgentMap?(): void;
  /** Back: what the right area showed before (e.g. the properties panel), else close. */
  onBack(): void;
  onClose(): void;
  onFullscreen(): void;
};

/**
 * A sub-agent opened on the right (`#subagent=<id>`, spec §5.6): its record read-only. The id comes
 * from the address bar, so it opens only a sub-agent of this conversation (the kernel authorizes
 * every read; this keeps another conversation from showing here with Stop).
 */
export function SubagentPanel(p: SubagentPanelProps) {
  const t = useTranslations("subagents.view");
  // The child's row (the record shares it): only a child of this conversation opens.
  const row = useQuery({ ...conversationQuery(p.orgId, p.subagentId), retry: false });
  let check: "pending" | "ok" | "failed" = "pending";
  if (row.data !== undefined) {
    check = row.data.parentConversationId === p.parentId ? "ok" : "failed";
  } else if (row.error !== null) {
    check = "failed";
  }
  if (check === "ok") return <ChildRecord {...p} />;
  return (
    <RightPanel
      title={p.description || t("title")}
      label={check === "failed" ? t("title") : p.description || t("title")}
      onBack={p.onBack}
      onClose={p.onClose}
      onFullscreen={p.onFullscreen}
      state={check === "failed" ? "failed" : "loading"}
      failure={{ name: t("title"), reason: t("loadFailed") }}
    />
  );
}

function contextPercentOf(
  events: readonly ConversationEvent[],
  contextWindowOf: (m: ModelRef) => number | undefined,
): number | null {
  const usage = latestUsage(events);
  if (!usage) return null;
  const window_ = contextWindowOf({ provider: usage.provider, model: usage.model });
  if (!window_ || window_ <= 0) return null;
  return Math.round((usedTokens(usage) / window_) * 100);
}

function renderChildMeta(params: {
  ms: number | undefined;
  waitingFor: Parameters<typeof subagentWaitingLabel>[0] | null;
  locale: "zh" | "en";
  duration: string;
  contextText: string | null;
  running: boolean;
}) {
  const { ms, waitingFor, locale, duration, contextText, running } = params;
  if (ms === undefined) return contextText ?? undefined;
  if (waitingFor !== null) {
    // waiting for a person: the waiting word instead of the spinner, the time stopped
    const suffix = contextText === null ? "" : ` · ${contextText}`;
    return `${subagentWaitingLabel(waitingFor, locale)} · ${duration}${suffix}`;
  }
  return (
    <>
      {running ? <Spinner /> : null}
      {duration}
      {contextText === null ? null : ` · ${contextText}`}
    </>
  );
}

/**
 * The child's record: header (back, task name, spinner and time, Stop while it runs), the task and
 * the "agent · subagent · model · tools" line, its own thread through the same events, stream and
 * timeline as any conversation, no composer (that says it is read-only) and no footer.
 */
function ChildRecord({
  subtree,
  orgId,
  subagentId,
  description,
  contextWindowOf,
  reasoningOf,
  onOpenAgent,
  onOpenAgentMap,
  onBack,
  onClose,
  onFullscreen,
}: SubagentPanelProps) {
  const t = useTranslations("subagents.view");
  const tc = useTranslations("chat");
  const locale = useLocale() === "zh" ? "zh" : "en";
  const child = useConversation(orgId, subagentId);
  const { observe } = subtree;
  useEffect(() => observe(subagentId, child.events), [observe, subagentId, child.events]);
  const stopping = subtree.ids.has(subagentId);
  const keys = useMemo(() => toolKeysOf(child.events), [child.events]);
  const info = useToolInfo(orgId, subagentId, keys);
  const whoWaits = useWhoWaits(child.people);
  // the latest run's working time (waits for a person left out, as the rounds line counts it)
  const stats = useMemo(() => runStats(child.events), [child.events]);
  // a run's process as one block (process blocks spec §1), as the conversation draws it
  const entries = useMemo(
    () =>
      groupProcess(
        buildTimeline(child.events, child.state.drafts, info, locale, { whoWaits }),
        stats,
      ),
    [child.events, child.state.drafts, info, locale, whoWaits, stats],
  );
  const started = child.events.find(
    (e): e is Extract<ConversationEvent, { type: "subagent_started" }> =>
      e.type === "subagent_started",
  )?.payload as Started | undefined;
  const model = latestModel(child.events);
  const active = child.running || child.waiting || stopping || subtree.unconfirmed.has(subagentId);
  // the header's elapsed time ticks each second only while the child works and stops at a wait
  const now = useNow(stats.resumedAt !== null ? 1000 : 0);
  const ms = workedMsAt(stats, now) ?? undefined;
  const duration =
    ms === undefined ? "" : formatDuration(ms, locale, { live: stats.endedAt === null });
  const waitingFor = child.waiting ? stats.waitingFor : null;
  const pct = contextPercentOf(child.events, contextWindowOf);
  // the context used joins the head's meta (no footer: layered shell spec §6)
  const contextText = pct === null ? null : tc("contextPct", { n: pct });
  const title = description || started?.agentType || t("title");
  // an org agent (not a template): its name links to the agent's page
  const orgAgentId = started?.template.source === "agent" ? started.template.id : undefined;
  const meta = renderChildMeta({
    ms,
    waitingFor,
    locale,
    duration,
    contextText,
    running: child.running,
  });
  return (
    <RightPanel
      title={title}
      onBack={onBack}
      meta={meta}
      actions={
        active ? (
          <Button
            aria-label={t("stop")}
            title={t("stopScope", { name: title })}
            aria-description={t("stopScope", { name: title })}
            onClick={() => subtree.stop(subagentId)}
            disabled={stopping}
          >
            {tc("stop")}
          </Button>
        ) : undefined
      }
      onClose={onClose}
      onFullscreen={onFullscreen}
      body="subagent"
    >
      {active && (
        <div role="status">
          <Text variant="small" tone="muted">
            {stopping ? tc("stopRequested") : t("stopScope", { name: title })}
          </Text>
        </div>
      )}
      {child.history ? (
        <ThreadHistory state={child.history.state} onLoadEarlier={child.history.loadEarlier} />
      ) : null}
      <Thread
        live={false}
        orgId={orgId}
        conversationId={subagentId}
        entries={entries}
        info={info}
        people={child.people}
        reasoningOf={reasoningOf}
        {...(onOpenAgent ? { onOpenAgent } : {})}
        {...(onOpenAgentMap ? { onOpenAgentMap } : {})}
        renderTask={(e) => (
          <SubagentTask
            text={e.text}
            agent={started?.definition.name ?? ""}
            {...(orgAgentId ? { agentHref: `/agents/${encodeURIComponent(orgAgentId)}` } : {})}
            model={model?.model ?? ""}
            tools={toolsLine(subagentToolKeys(child.events), t("toolsNone"))}
          />
        )}
      />
    </RightPanel>
  );
}
