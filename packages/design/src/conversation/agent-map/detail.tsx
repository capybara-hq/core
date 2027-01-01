import type { JSX, ReactNode } from "react";
import { Button } from "../../controls/button";
import { formatDuration } from "../../display/duration";
import { EmptyState } from "../../display/empty-state";
import { BoxScope } from "../../layout/box";
import { useDesignLocale, useDesignT } from "../../provider";
import { StatusDot } from "../agent-status";
import { useClock } from "../clock";
import { Prose } from "../prose";
import { fillCopy } from "../tool-copy";
import {
  AgentMapHead,
  DetailSection,
  ParentLink,
  StopButton,
  TaskRows,
  useMeta,
  withParent,
} from "./shared";
import type { AgentMapBackground, AgentMapNode, AgentToolCallRow, Spawner } from "./types";

export type AgentDetailProps = {
  onOpenTask?: (id: string) => void;
  node: AgentMapNode;
  agentType: string;
  /**
   * The agent runs in the background (default); a fork skill's child is foreground and its kind
   * line omits the background label.
   */
  inBackground?: boolean;
  /** The agent that dispatched this one (a link to its node). */
  spawnedBy: Spawner;
  /** The agent's latest text. */
  latestText: string;
  /** The dispatch prompt. */
  task: string;
  /** The agent's own background tasks. */
  background: AgentMapBackground[];
  /** In call order, oldest first: listed newest first. */
  toolCalls: AgentToolCallRow[];
  onBack(): void;
  onClose(): void;
  onOpenParent(id: string): void;
  onOpenTranscript(): void;
  /** Absent: the agent has finished and "Open transcript" fills the footer. */
  onStop?: () => void;
  /**
   * A stop is under way (from the click until the agent's terminal event, or the request fails):
   * Stop stays, in the Button's loading state (disabled, busy), even without `onStop`.
   */
  stopping?: boolean;
  /** The clock for the running call and tasks (default: the time now, ticking while one runs). */
  now?: number;
};

/**
 * Level 2 of the agent map (§6.16.28): one agent's summary, live at the granularity of tool
 * summaries. The head (back, status, description, close; the kind line, then spawner and
 * cost), the current action (the running call, while the agent works), the latest text, the collapsible task, background tasks and tool calls (newest first,
 * the running one with a pulsing dot and a clock), and the footer: "Open transcript" and, while
 * running, Stop.
 */
export function AgentDetail({
  onOpenTask,
  node,
  agentType,
  inBackground = true,
  spawnedBy,
  latestText,
  task,
  background,
  toolCalls,
  onBack,
  onClose,
  onOpenParent,
  onOpenTranscript,
  onStop,
  stopping = false,
  now,
}: AgentDetailProps): JSX.Element {
  const t = useDesignT();
  const locale = useDesignLocale();
  const meta = useMeta(node, agentType, inBackground);
  const clock = useClock(
    toolCalls.some((c) => c.running) || background.some((b) => b.status === "running"),
    now,
  );
  const parent = <ParentLink spawnedBy={spawnedBy} onOpen={onOpenParent} />;
  // what it does now: the running call, while the agent works
  const running = node.status === "running" || node.status === "waiting";
  const runningCall = running ? toolCalls.findLast((c) => c.running) : undefined;
  const current =
    runningCall === undefined
      ? ""
      : [runningCall.tool, runningCall.summary].filter((x) => x !== "").join(" · ");
  return (
    <>
      <AgentMapHead
        title={node.description}
        status={node.status}
        onBack={onBack}
        onClose={onClose}
        meta={
          <>
            <p className="cb-amap-meta" data-part="agent-meta">
              {meta.kind}
            </p>
            <p className="cb-amap-meta" data-part="agent-meta">
              <span data-part="agent-spawned-by">
                {withParent(t("agentMap.spawnedBy"), parent)}
              </span>
              {` · ${meta.cost}`}
            </p>
          </>
        }
      />
      <div className="cb-amap-detail" data-part="agent-detail">
        {current !== "" ? (
          <p className="cb-amap-current" data-part="agent-current" title={current}>
            {current}
          </p>
        ) : null}
        {latestText !== "" ? (
          // the agent's own text is Markdown, rendered like the stream's prose (acceptance 2026-11-07)
          <div className="cb-amap-latest" data-part="agent-latest">
            <Prose markdown={latestText} />
          </div>
        ) : null}
        <DetailSection title={t("agentMap.section.task")} defaultOpen={true}>
          <p className="cb-amap-prompt" data-part="agent-prompt">
            {task}
          </p>
        </DetailSection>
        <DetailSection
          title={t("agentMap.section.background")}
          count={background.length}
          defaultOpen={false}
        >
          {background.length > 0 ? (
            <TaskRows onOpenTask={onOpenTask} tasks={background} now={clock} />
          ) : (
            <EmptyState size="compact" text={t("agentMap.backgroundEmpty")} />
          )}
        </DetailSection>
        <DetailSection
          title={t("agentMap.section.toolCalls")}
          count={toolCalls.length}
          defaultOpen={true}
        >
          <ul className="cb-amap-calls">
            {[...toolCalls].reverse().map((c) => (
              <li
                key={c.id}
                className="cb-amap-call"
                data-part="agent-call"
                data-running={c.running ? "true" : undefined}
              >
                <span className="cb-amap-call-slot">
                  {c.running ? <StatusDot status="running" /> : null}
                </span>
                <span className="cb-amap-call-tool" data-part="agent-call-tool">
                  {c.tool}
                </span>
                <span className="cb-amap-call-summary" data-part="agent-call-summary">
                  {c.summary}
                </span>
                {c.range !== undefined ? (
                  <span className="cb-amap-call-end" data-part="agent-call-range">
                    {c.range}
                  </span>
                ) : null}
                {c.running && c.startedAt !== undefined ? (
                  // a ticking clock: hidden from screen readers so the live list does not chatter
                  <span
                    className="cb-amap-call-end"
                    data-part="agent-call-clock"
                    aria-hidden="true"
                  >
                    {formatDuration(clock - c.startedAt, locale, { live: true })}
                  </span>
                ) : null}
              </li>
            ))}
          </ul>
        </DetailSection>
      </div>
      <StopScope name={node.description} stopping={stopping} onStop={onStop} />
      <div className="cb-amap-foot" data-part="agent-detail-foot">
        <Button onClick={onOpenTranscript}>{t("agentMap.openTranscript")}</Button>
        <StopButton name={node.description} onStop={onStop} stopping={stopping} />
      </div>
    </>
  );
}

export type TranscriptFrameProps = {
  node: AgentMapNode;
  agentType: string;
  /**
   * The agent runs in the background (default); a fork skill's child is foreground and its kind
   * line omits the background label.
   */
  inBackground?: boolean;
  spawnedBy: Spawner;
  /** Opens the spawning agent's node (level 2); absent: its name is plain text. */
  onOpenParent?: (id: string) => void;
  /** Context use, 0–100, shown in the status line while known. */
  contextPercent?: number;
  onBack(): void;
  onClose(): void;
  /** Absent: the agent has finished (no Stop). */
  onStop?: () => void;
  /** A stop is under way: Stop stays, in the Button's loading state (as {@link AgentDetail}). */
  stopping?: boolean;
  /** The thread: the conversation's timeline components, built like every timeline. */
  children: ReactNode;
};

/**
 * Level 3 of the agent map (§6.16.28): the agent's transcript as the conversation page draws its
 * thread, framed by the head (one meta line) and, instead of a composer, a status line with the
 * context use and Stop (none when it has neither).
 */
export function TranscriptFrame({
  node,
  agentType,
  inBackground = true,
  spawnedBy,
  onOpenParent,
  contextPercent,
  onBack,
  onClose,
  onStop,
  stopping = false,
  children,
}: TranscriptFrameProps): JSX.Element {
  const t = useDesignT();
  const meta = useMeta(node, agentType, inBackground);
  const stop = onStop !== undefined || stopping;
  return (
    <>
      <AgentMapHead
        title={node.description}
        status={node.status}
        onBack={onBack}
        onClose={onClose}
        meta={
          <p className="cb-amap-meta" data-part="agent-meta">
            {`${meta.kind} · `}
            {withParent(
              t("agentMap.spawnedBy"),
              <ParentLink spawnedBy={spawnedBy} onOpen={onOpenParent} />,
            )}
            {` · ${meta.cost}`}
          </p>
        }
      />
      {/* a pane, like RightPanel: the thread renders exactly as in the main chat (spec §1) */}
      <div className="cb-amap-transcript" data-part="agent-transcript">
        <BoxScope kind={null}>
          <div className="cb-conv-thread" data-part="thread">
            {children}
          </div>
        </BoxScope>
      </div>
      <StopScope name={node.description} stopping={stopping} onStop={onStop} />
      {contextPercent !== undefined || stop ? (
        <div className="cb-amap-status" data-part="agent-transcript-status">
          {contextPercent !== undefined ? (
            <span data-part="agent-context">
              {fillCopy(t("agentMap.context"), { n: Math.round(contextPercent) })}
            </span>
          ) : null}
          <StopButton name={node.description} onStop={onStop} stopping={stopping} density="dense" />
        </div>
      ) : null}
    </>
  );
}

function StopScope({
  name,
  stopping,
  onStop,
}: {
  name: string;
  stopping: boolean;
  onStop: (() => void) | undefined;
}) {
  const t = useDesignT();
  if (!onStop && !stopping) return null;
  const scope = fillCopy(t("background.stopSubtree"), { name });
  return (
    <div className="cb-amap-stop-scope" role="status" title={scope}>
      {stopping ? t("background.requested") : scope}
    </div>
  );
}
