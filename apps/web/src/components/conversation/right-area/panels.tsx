"use client";

import { RightPanel, type RightPanelSwitcher, TextPreview } from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import type { useTranslations } from "next-intl";
import type { ReactNode } from "react";
import type { BackgroundTaskView, ModelRef, SubagentView } from "../../../lib/conversations";
import type { FileOutput } from "../../../lib/files";
import { toolOutputQuery } from "../../../lib/query/conversation";
import type { RightTarget } from "../../../lib/right-area";
import type { TimelineEntry, TimelineTool } from "../../../lib/timeline";
import { toolLabelText } from "../../../lib/tool-label";
import { ICON_OF, type UiContributionItem, uiKey } from "../../../lib/ui";
import { useErrorMessage } from "../../../lib/use-error-message";
import { BackgroundListPanel, BackgroundTaskPanel } from "../BackgroundSection";
import type { RightAreaSlot } from "../ConversationView";
import { FilePanel } from "../FilePanel";
import { SubagentPanel } from "../SubagentPanel";
import { NO_SUBAGENTS, NO_TASKS } from "./hooks";
import type { SubtreeStops } from "./subtree-stops";

type ChatTranslator = ReturnType<typeof useTranslations<"chat">>;

type OutputState =
  | { kind: "loading" }
  | { kind: "ready"; text: string; complete: boolean }
  | { kind: "error"; reason: string };

function resolveOutputState(
  outputId: string | null,
  tool: TimelineTool,
  data: { text: string; complete: boolean } | undefined,
  error: unknown,
  errorMessage: (e: unknown) => string,
): OutputState {
  if (outputId === null) {
    return { kind: "ready", text: tool.row.detail?.output ?? "", complete: true };
  }
  if (data !== undefined) return { kind: "ready", ...data };
  if (error !== null) return { kind: "error", reason: errorMessage(error) };
  return { kind: "loading" };
}

/** The full archived output of a call (replaces the old Run tab's "View full output"). */
function OutputPanel({
  orgId,
  conversationId,
  tool,
  title,
  onClose,
  onFullscreen,
}: {
  orgId: string;
  conversationId: string;
  tool: TimelineTool;
  title: string;
  onClose(): void;
  onFullscreen(): void;
}) {
  const errorMessage = useErrorMessage();
  const outputId = tool.outputId;
  // An output that was not archived is the row's own text: nothing to read.
  const q = useQuery({
    ...toolOutputQuery(orgId, conversationId, outputId ?? ""),
    enabled: outputId !== null,
  });
  const state = resolveOutputState(outputId, tool, q.data, q.error, errorMessage);
  return (
    <RightPanel
      title={title}
      meta={toolLabelText({
        name: tool.row.name,
        ...(tool.row.tool !== undefined ? { tool: tool.row.tool } : {}),
      })}
      body="flush"
      onClose={onClose}
      onFullscreen={onFullscreen}
      state={state.kind === "error" ? "failed" : state.kind}
      {...(state.kind === "error" ? { failure: { reason: state.reason } } : {})}
      onRetry={() => void q.refetch()}
    >
      {state.kind === "ready" ? (
        <TextPreview text={state.text} truncated={!state.complete} />
      ) : null}
    </RightPanel>
  );
}

function switcherCurrentId(
  target: RightTarget | null,
  fileOf: (id: string) => FileOutput | undefined,
): string {
  if (target?.kind === "panel") return `panel:${uiKey(target.plugin, target.contribution)}`;
  // the hash may name an older version: check its file (m9)
  if (target?.kind === "file") return `file:${fileOf(target.id)?.id ?? target.id}`;
  return "";
}

export function buildSwitcher({
  panels,
  files,
  target,
  locale,
  t,
  fileOf,
  openFile,
  open,
}: {
  panels: readonly UiContributionItem[];
  files: readonly FileOutput[];
  target: RightTarget | null;
  locale: "zh" | "en";
  t: ChatTranslator;
  fileOf(id: string): FileOutput | undefined;
  openFile(id: string): void;
  open(t: RightTarget | null): void;
}): RightPanelSwitcher | undefined {
  if (panels.length + files.length <= 1) return undefined;
  return {
    groups: [
      ...(panels.length > 0
        ? [
            {
              label: t("panelExtensions"),
              items: panels.map((c) => ({
                id: `panel:${uiKey(c.plugin, c.id)}`,
                label: c.title[locale],
                icon: ICON_OF[c.icon] ?? "extension",
              })),
            },
          ]
        : []),
      ...(files.length > 0
        ? [
            {
              label: t("files"),
              items: files.map((f) => ({
                id: `file:${f.id}`,
                label: f.name,
                ...(f.origin === "uploaded" ? { tag: t("fileUploaded") } : {}),
              })),
            },
          ]
        : []),
    ],
    current: switcherCurrentId(target, fileOf),
    onSwitch: (id) => {
      if (id.startsWith("file:")) {
        openFile(id.slice(5));
        return;
      }
      const c = panels.find((x) => `panel:${uiKey(x.plugin, x.id)}` === id);
      if (c) open({ kind: "panel", plugin: c.plugin, contribution: c.id });
    },
  };
}

export function renderTargetPanel({
  target,
  orgId,
  conversationId,
  files,
  tools,
  entries,
  subagents,
  subtree,
  background,
  lastLines,
  hasSubagents,
  fromList,
  t,
  fileOf,
  openFile,
  openTask,
  open,
  openAgent,
  openMap,
  back,
  close,
  fullscreen,
  contextWindowOf,
  reasoningOf,
}: {
  target: RightTarget | null;
  orgId: string;
  conversationId: string;
  files: FileOutput[];
  tools: ReadonlyMap<string, TimelineTool>;
  entries: readonly TimelineEntry[];
  subtree: SubtreeStops;
  subagents: SubagentView[] | undefined;
  background: {
    tasks: BackgroundTaskView[] | undefined;
    pending: boolean;
    stopping: ReadonlySet<string>;
    stop(taskId: string): void;
  };
  lastLines: ReadonlyMap<string, string>;
  hasSubagents: boolean;
  fromList: boolean;
  t: ChatTranslator;
  fileOf(id: string): FileOutput | undefined;
  openFile(id: string): void;
  openTask(taskId: string): void;
  open(t: RightTarget | null): void;
  openAgent(id: string, transcript?: boolean): void;
  openMap(): void;
  back(): void;
  close(): void;
  fullscreen(): void;
  contextWindowOf(m: ModelRef): number | undefined;
  reasoningOf(m: ModelRef): boolean | undefined;
}): ReactNode {
  if (target === null) return undefined;
  switch (target.kind) {
    case "file": {
      const f = fileOf(target.id);
      if (!f) return undefined;
      return (
        <FilePanel
          key={f.id}
          orgId={orgId}
          conversationId={f.from?.conversationId ?? conversationId}
          file={f}
          files={files}
          onSwitch={openFile}
          onClose={close}
          onFullscreen={fullscreen}
        />
      );
    }
    case "output": {
      const tool = tools.get(target.callId);
      if (!tool) return undefined;
      return (
        <OutputPanel
          key={target.callId}
          orgId={orgId}
          conversationId={conversationId}
          tool={tool}
          title={t("fullOutput")}
          onClose={close}
          onFullscreen={fullscreen}
        />
      );
    }
    case "subagent": {
      // The task name from the list, else from the dispatch rows.
      const description =
        subagents?.find((v) => v.id === target.id)?.description ??
        entries
          .flatMap((e) => (e.kind === "subagents" ? e.rows : []))
          .find((r) => r.row.id === target.id)?.row.description;
      return (
        <SubagentPanel
          subtree={subtree}
          key={target.id}
          orgId={orgId}
          parentId={conversationId}
          subagentId={target.id}
          {...(description ? { description } : {})}
          contextWindowOf={contextWindowOf}
          reasoningOf={reasoningOf}
          {...(hasSubagents ? { onOpenAgent: openAgent, onOpenAgentMap: openMap } : {})}
          onBack={back}
          onClose={close}
          onFullscreen={fullscreen}
        />
      );
    }
    case "backgroundList":
      return (
        <BackgroundListPanel
          subtree={subtree}
          views={subagents ?? NO_SUBAGENTS}
          tasks={background.tasks ?? NO_TASKS}
          loading={background.pending}
          onOpen={(item) =>
            item.kind === "task" ? openTask(item.id) : open({ kind: "subagent", id: item.id })
          }
          onClose={close}
          onFullscreen={fullscreen}
        />
      );
    case "background":
      return (
        <BackgroundTaskPanel
          key={target.taskId}
          orgId={orgId}
          conversationId={conversationId}
          taskId={target.taskId}
          task={background.tasks?.find((x) => x.id === target.taskId)}
          loading={background.pending}
          lastLines={lastLines.get(target.taskId)}
          stopping={background.stopping.has(target.taskId)}
          onStop={() => background.stop(target.taskId)}
          {...(fromList ? { onBack: back } : {})}
          onClose={close}
          onFullscreen={fullscreen}
        />
      );
    default:
      return undefined;
  }
}

export function resolveRightLoading({
  target,
  filesPending,
  contributionsPending,
  filesTitle,
}: {
  target: RightTarget | null;
  filesPending: boolean;
  contributionsPending: boolean;
  filesTitle: string;
}): RightAreaSlot["loading"] {
  if (target?.kind === "file" && filesPending) return { title: filesTitle };
  if (target?.kind === "panel" && contributionsPending) return true;
  if (target?.kind === "properties" && (contributionsPending || filesPending)) return true;
  return undefined;
}

export function resolveRightKind(
  target: RightTarget | null,
  panelNode: ReactNode,
  loading: RightAreaSlot["loading"],
): RightAreaSlot["right"] {
  if (target?.kind === "properties") return "properties";
  if (panelNode || loading !== undefined) return "panel";
  return "none";
}
