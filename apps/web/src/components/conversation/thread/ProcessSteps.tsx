"use client";

import { ToolGroup, type ToolRowData } from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import type { ReactNode } from "react";
import type { ProcessStep } from "../../../lib/process";
import { isCallKey, type TimelineSubagent, type TimelineTool } from "../../../lib/timeline";
import { ApprovalCard } from "../../ApprovalCard";
import { ConnectCard } from "../../ConnectCard";
import { DeviceCodeCard } from "../../DeviceCodeCard";
import { QuestionCard } from "../../QuestionCard";
import { NetworkFacts } from "../NetworkFacts";
import { SubagentWait } from "../SubagentWait";
import type { Extra } from "./process-helpers";
import type { EntryCallbacks, EntryContext } from "./types";

function subagentOpenHandler(
  row: TimelineSubagent["row"],
  c: EntryContext,
): (() => void) | undefined {
  // A call refused before any dispatch keeps its call key as id: no agent to open.
  const openable = row.openable !== false && !isCallKey(row.id);
  if (!openable) return undefined;
  if (c.has.openSubagent) return () => c.cb.current.onOpenSubagent?.(row.id);
  if (c.has.openAgent) return () => c.cb.current.onOpenAgent?.(row.id);
  return undefined;
}

function subagentRowStatus(status: TimelineSubagent["row"]["status"]): ToolRowData["status"] {
  if (status === "running" || status === "waiting") return "running";
  if (status === "queued") return "pending";
  if (status === "failed") return "failed";
  if (status === "aborted") return "cancelled";
  return "done";
}

/**
 * A single synchronous sub-agent in the rail (spec §10.3): one tool line, "Sub-agent · <task> ·
 * N tools", whose link opens it in the agent panel.
 */
export function SubagentStep({ row, c }: { row: TimelineSubagent; c: EntryContext }): ReactNode {
  const t = useTranslations("chat");
  const r = row.row;
  const onOpen = subagentOpenHandler(r, c);
  const line: ToolRowData = {
    id: r.id,
    kind: "task",
    name: t("process.subagent"),
    keyArg: r.description,
    extra: t("process.subagentTools", { n: r.toolCalls }),
    status: subagentRowStatus(r.status),
    ...(r.status === "waiting" && r.waiting !== undefined ? { waiting: r.waiting } : {}),
    ...(r.startedAt !== undefined ? { startedAt: r.startedAt } : {}),
    ...(r.startedAt !== undefined && r.finishedAt !== undefined
      ? { durationMs: r.finishedAt - r.startedAt }
      : {}),
    ...(onOpen !== undefined ? { link: { label: t("process.openSubagent"), onOpen } } : {}),
  };
  return <ToolGroup inRail rows={[line]} />;
}

/**
 * A decided approval, question or connect in the rail: the card's one-line decided form; a used or
 * expired device code and an ended sub-agent wait likewise (#926).
 */
export function DecidedStep({
  e,
  c,
  call,
}: {
  e: Extract<ProcessStep, { kind: "decided" }>["entry"];
  c: EntryContext;
  /** A device code's call (its status: the code used, or expired / failed). */
  call: TimelineTool | undefined;
}): ReactNode {
  const { questionPanel, onOpenAgent, onOpenSubagent } = c.cb.current;
  switch (e.kind) {
    case "device-code": {
      const foreground = call?.row.status === "done" ? "used" : "expired";
      return (
        <DeviceCodeCard url={e.url} code={e.code} ended={e.taskEnded ? "ended" : foreground} />
      );
    }
    case "subagent-wait": {
      const open = e.deep ? onOpenAgent && ((id: string) => onOpenAgent(id, true)) : onOpenSubagent;
      return (
        <SubagentWait orgId={c.orgId} wait={e} info={c.info} {...(open ? { onOpen: open } : {})} />
      );
    }
    case "approval":
      return (
        <ApprovalCard
          orgId={c.orgId}
          conversationId={c.conversationId}
          item={e.item}
          info={c.info.get(e.item.toolKey)}
        />
      );
    case "question":
      return (
        <QuestionCard
          orgId={c.orgId}
          item={e.item}
          {...(questionPanel !== undefined ? { panel: questionPanel } : {})}
        />
      );
    case "connect":
      return <ConnectCard orgId={c.orgId} item={e.item} />;
  }
}

export function ExtraStep({
  extra,
  c,
  renderCard,
}: {
  extra: Extra;
  c: EntryContext;
  renderCard: EntryCallbacks["renderCard"];
}): ReactNode {
  if (extra.kind === "card") return renderCard?.(extra) ?? null;
  return <NetworkFacts orgId={c.orgId} conversationId={c.conversationId} hosts={extra.hosts} />;
}
