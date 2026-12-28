"use client";

import { type AgentMapStatus, subagentStatusOfFinish } from "@capybara-hq/design";
import { useQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { type ReactNode, useCallback, useEffect, useMemo } from "react";
import {
  abortRun,
  type ConversationEvent,
  type ModelRef,
  type SubagentView,
} from "../../lib/conversations";
import { retryOnMountOf } from "../../lib/query/client";
import { filesQuery } from "../../lib/query/conversation";
import { useAppMutation } from "../../lib/query/mutation";
import type { RightTarget } from "../../lib/right-area";
import { agentsSummary, dispatchedAny, useAgentTree } from "../../lib/subagents";
import type { TimelineEntry, TimelineTool } from "../../lib/timeline";
import { ICON_OF, type UiContributionItem, type UiOpen, uiKey, uiLocale } from "../../lib/ui";
import { useOfferedContributions } from "../extension-ui/ClientComponentBlock";
import { ExtensionSlot, useSlotContributions } from "../extension-ui/ExtensionSlot";
import { AgentMap } from "./AgentMap";
import { taskItem } from "./BackgroundSection";
import type { RightAreaSlot } from "./ConversationView";
import { PropertiesSections } from "./PropertiesSections";
import {
  NO_FILES,
  NO_SUBAGENTS,
  NO_TASKS,
  useAskedPanels,
  useBackgroundTasks,
} from "./right-area/hooks";
import {
  buildSwitcher,
  renderTargetPanel,
  resolveRightKind,
  resolveRightLoading,
} from "./right-area/panels";
import { useRightArea } from "./right-area/use-right-area";

export { useRightArea };

function renderExtensionPanel({
  target,
  panels,
  orgId,
  conversationId,
  switcher,
  close,
  fullscreen,
  setFull,
  onOpenTarget,
}: {
  target: Extract<RightTarget, { kind: "panel" }>;
  panels: readonly UiContributionItem[];
  orgId: string;
  conversationId: string;
  switcher: ReturnType<typeof buildSwitcher>;
  close(): void;
  fullscreen(): void;
  setFull(full: boolean): void;
  onOpenTarget(plugin: string, o: UiOpen): void;
}): ReactNode {
  const c = panels.find((x) => x.plugin === target.plugin && x.id === target.contribution);
  if (!c) return undefined;
  return (
    <ExtensionSlot
      key={`${uiKey(c.plugin, c.id)}/${target.item ?? ""}`}
      slot="conversation.panel"
      args={{
        orgId,
        conversationId,
        ...(target.item !== undefined ? { item: target.item } : {}),
      }}
      select={{ plugin: c.plugin, id: c.id }}
      host={{
        ...(switcher ? { switcher } : {}),
        onClose: close,
        onFullscreen: fullscreen,
        onPanelMode: setFull,
        onOpenTarget,
      }}
    />
  );
}

/**
 * The right area of the conversation page (Task 20): the title-bar panel icons (Files, then the
 * extensions' panels), the properties panel (Context, Files, the extensions' sections) or one right
 * panel (an extension panel, a file, a call's full output, a background task's output), inline
 * cards for the thread, and the file wiring of the thread (chips, cards, "View all").
 */
export function useRightAreaSlot(p: {
  orgId: string;
  conversationId: string;
  events: readonly ConversationEvent[];
  entries: readonly TimelineEntry[];
  model: ModelRef | null;
  contextPct: number | null;
  /** The Context section's last-run line (model, duration, tokens), once a run ended. */
  lastRun?: readonly string[] | undefined;
  /** The Context section's rounds line ("Turn N · … elapsed"), once the conversation had a run. */
  rounds?: ReactNode;
  /** The conversation's sub-agents (`GET …/subagents`), once there are any. */
  subagents?: SubagentView[] | undefined;
  /** The Context section's tokens-with-sub-agents line. */
  total?: string | undefined;
  /** The stream's sub-agent progress by agent id (any depth): the agent map reads again on it. */
  progress: Readonly<Record<string, { step: number; lastToolKey?: string }>>;
  /** The conversation's name while it has no title (the agent map's root). */
  untitled: string;
  /** The log is loaded (`events` is the whole log, not the empty list of a pending read). */
  eventsLoaded: boolean;
  /**
   * Whether the conversation is a root (not a sub-agent's); undefined while its row loads. Only a
   * root has an agent map (`GET …/agent-tree` is 404 for a sub-agent conversation).
   */
  root: boolean | undefined;
  contextWindowOf(m: ModelRef): number | undefined;
  reasoningOf(m: ModelRef): boolean | undefined;
}): RightAreaSlot {
  const t = useTranslations("chat");
  const locale = uiLocale(useLocale());
  const {
    target: hashTarget,
    open,
    back,
    closeMap,
    beneath,
    full,
    setFull,
    fromList,
  } = useRightArea();
  /** The panel's full-screen button: maximise inside the page, or restore (never the browser's). */
  const fullscreen = useCallback(() => setFull(!full), [full, setFull]);
  // The agent map is a dialog over the page: the right area keeps showing what was open under it
  const target = hashTarget?.kind === "agents" ? beneath : hashTarget;
  // The extensions' contributions (enabled and loaded only) and the conversation's file outputs.
  // A failed read (R5: not read again on mount) shows none: no extension blocks, no files.
  // Sub-agents cannot deliver files (`Deliver` is removed for children), so their lists
  // are not read (Task 22 ruling, final review I5).
  const { items: listedPanels, pending: contributionsPending } = useSlotContributions(
    p.orgId,
    "conversation.panel",
  );
  // A component panel is offered only while the document's client code delivers it (none in safe
  // mode or under the kill switch; client extensions spec §10).
  const panels = useOfferedContributions(listedPanels);
  const filesQ = filesQuery(p.orgId, p.conversationId);
  const filesR = useQuery({ ...filesQ, retryOnMount: retryOnMountOf(filesQ.queryKey) });
  const files = filesR.data ?? NO_FILES;
  const close = useCallback(() => open(null), [open]);
  const openFile = useCallback((id: string) => open({ kind: "file", id }), [open]);
  const onOpenTarget = useCallback(
    (plugin: string, o: UiOpen) =>
      open({
        kind: "panel",
        plugin,
        contribution: o.contribution,
        ...(o.item !== undefined ? { item: o.item } : {}),
      }),
    [open],
  );
  useAskedPanels({
    conversationId: p.conversationId,
    events: p.events,
    eventsLoaded: p.eventsLoaded,
    panels,
    panelsPending: contributionsPending,
    shown: target,
    open,
  });
  const background = useBackgroundTasks(p.orgId, p.conversationId, p.events);
  /** The finish events' last lines by task (the panel's text when the output is unreadable). */
  const lastLines = useMemo(() => {
    const m = new Map<string, string>();
    for (const e of p.events) {
      if (e.type === "background_task_finished") m.set(e.payload.taskId, e.payload.lastLines);
    }
    return m;
  }, [p.events]);
  const openTask = useCallback((taskId: string) => open({ kind: "background", taskId }), [open]);
  // The agent map (agent map spec §9): its entries (the sub-agent group's link and the composer's
  // agents chip, AC3) show once a root conversation dispatched a sub-agent (a sub-agent
  // conversation's page has none: the tree is its root's).
  // the log names one, or the list does (a window that does not start at the log's beginning
  // may have the dispatch above it, history paging spec §5)
  const dispatched = useMemo(() => dispatchedAny(p.events), [p.events]);
  const listed = (p.subagents?.length ?? 0) > 0;
  const hasSubagents = (dispatched || listed) && p.root === true;
  const eligible = p.root === true;
  const rootTasks = useMemo(
    () =>
      (background.tasks ?? NO_TASKS)
        .filter((task) => task.subagentId === null)
        .map((task) => taskItem(task, background.stopping)),
    [background.tasks, background.stopping],
  );
  const openMap = useCallback(() => open({ kind: "agents" }), [open]);
  const openAgent = useCallback(
    (id: string, transcript?: boolean) =>
      open({ kind: "agents", id, ...(transcript ? { transcript: true } : {}) }),
    [open],
  );
  const mapTarget = hashTarget?.kind === "agents" ? hashTarget : null;
  const tree = useAgentTree(p.orgId, p.conversationId, p.events, p.progress, {
    enabled: eligible,
    hasSubagents,
    open: mapTarget !== null && eligible,
  });
  const staleMap = p.root === false && mapTarget !== null;
  useEffect(() => {
    if (staleMap) closeMap();
  }, [staleMap, closeMap]);
  // how the conversation's own children's latest runs ended, as the stream words them (the tree
  // says `idle` for a run that ended on a limit)
  const finishes = useMemo(() => {
    const m = new Map<string, AgentMapStatus>();
    for (const e of p.events) {
      if (e.type === "subagent_finished") {
        m.set(e.payload.subagentId, subagentStatusOfFinish(e.payload.status) as AgentMapStatus);
      }
    }
    return m;
  }, [p.events]);
  const tools = useMemo(() => {
    const m = new Map<string, TimelineTool>();
    for (const e of p.entries) {
      if (e.kind === "tools") for (const r of e.rows) m.set(r.callId, r);
    }
    return m;
  }, [p.entries]);

  // The file the hash names may be any version's id: find its file.
  const fileOf = (id: string) =>
    files.find((f) => f.id === id || f.versions.some((v) => v.id === id));

  const switcher = buildSwitcher({ panels, files, target, locale, t, fileOf, openFile, open });
  const panelNode =
    target?.kind === "panel"
      ? renderExtensionPanel({
          target,
          panels,
          orgId: p.orgId,
          conversationId: p.conversationId,
          switcher,
          close,
          fullscreen,
          setFull,
          onOpenTarget,
        })
      : renderTargetPanel({
          target,
          orgId: p.orgId,
          conversationId: p.conversationId,
          files,
          tools,
          entries: p.entries,
          subagents: p.subagents,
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
          contextWindowOf: p.contextWindowOf,
          reasoningOf: p.reasoningOf,
        });

  // The open area whose read is still on its way draws its own loading state (spec §7.1): a file
  // while the files load, an extension panel or the properties while the contributions do.
  const filesPending = filesR.data === undefined && filesR.error === null;
  const loading = resolveRightLoading({
    target,
    filesPending,
    contributionsPending,
    filesTitle: t("files"),
  });
  const right = resolveRightKind(target, panelNode, loading);
  // A sub-agent's terminal event reaches the parent through its stream: nothing to invalidate.
  const { mutate: stopSubagent } = useAppMutation({
    fn: (id: string) => abortRun(p.orgId, id),
    invalidates: () => [],
  });

  const filePaths = useMemo(() => {
    const m = new Map<string, string>();
    // the parent's own files win a path a sub-agent delivered too
    for (const f of [...files].sort((a, b) => Number(!a.from) - Number(!b.from))) {
      // a path in prose names what the agent delivered, never what a person sent
      if (f.status === "removed" || f.origin === "uploaded") continue;
      m.set(f.sourcePath, f.id);
      m.set(f.name, f.id);
    }
    return m;
  }, [files]);
  const listedIds = useMemo(
    () => new Set(files.flatMap((f) => [f.id, ...f.versions.map((v) => v.id)])),
    [files],
  );
  const removed = useMemo(
    () =>
      new Set(
        files.flatMap((f) =>
          f.status === "removed" ? [f.id, ...f.versions.map((v) => v.id)] : [],
        ),
      ),
    [files],
  );

  // The composer's agents chip (AC3): the whole tree (read above), the list, the log, progress.
  const agents = useMemo(
    () =>
      hasSubagents
        ? agentsSummary({
            events: p.events,
            views: p.subagents,
            progress: p.progress,
            tree: tree.root,
          })
        : undefined,
    [hasSubagents, p.events, p.subagents, p.progress, tree.root],
  );

  const agentMap =
    mapTarget !== null && eligible ? (
      <AgentMap
        orgId={p.orgId}
        target={mapTarget}
        root={tree.root}
        failed={tree.failed}
        background={rootTasks}
        untitled={p.untitled}
        finishes={finishes}
        progress={p.progress}
        contextWindowOf={p.contextWindowOf}
        reasoningOf={p.reasoningOf}
        onNavigate={(next) => (next === null ? closeMap() : open(next))}
      />
    ) : undefined;

  return {
    titleBarPanels: [
      // Files opens the newest file (its panel switches to the others); without a file there is
      // no Files button: it would have to open something else (the properties panel).
      ...files.slice(0, 1).map((first) => ({
        id: "files",
        label: t("files"),
        icon: "file-text" as const,
        pressed: target?.kind === "file",
        onOpen: () => openFile(first.id),
      })),
      ...panels.map((c) => ({
        id: `panel:${uiKey(c.plugin, c.id)}`,
        label: c.title[locale],
        icon: ICON_OF[c.icon] ?? "extension",
        pressed:
          target?.kind === "panel" && target.plugin === c.plugin && target.contribution === c.id,
        onOpen: () => open({ kind: "panel", plugin: c.plugin, contribution: c.id }),
      })),
    ],
    properties: {
      pressed: target?.kind === "properties",
      onToggle: () => open(target?.kind === "properties" ? null : { kind: "properties" }),
    },
    right,
    propertiesNode: (
      <PropertiesSections
        orgId={p.orgId}
        conversationId={p.conversationId}
        onOpenTarget={onOpenTarget}
        events={p.events}
        model={p.model}
        contextPct={p.contextPct}
        lastRun={p.lastRun}
        {...(p.rounds !== undefined ? { rounds: p.rounds } : {})}
        files={files}
        onOpenFile={openFile}
        background={
          p.subagents || background.tasks
            ? {
                views: p.subagents ?? NO_SUBAGENTS,
                tasks: background.tasks ?? NO_TASKS,
                stopping: background.stopping,
                onStop: (item) =>
                  item.kind === "task" ? background.stop(item.id) : stopSubagent(item.id),
                onOpen: (item) =>
                  item.kind === "task"
                    ? openTask(item.id)
                    : open({ kind: "subagent", id: item.id }),
                onOpenCompleted: () => open({ kind: "backgroundList" }),
              }
            : undefined
        }
        total={p.total}
      />
    ),
    ...(panelNode ? { panelNode } : {}),
    ...(agentMap ? { agentMap } : {}),
    ...(eligible
      ? {
          agents: {
            count: 0,
            running: 0,
            waiting: 0,
            ...agents,
            taskCount: rootTasks.length,
            onOpen: openMap,
          },
        }
      : {}),
    ...(loading !== undefined ? { loading } : {}),
    onCloseRight: close,
    rightFull: full && right === "panel",
    onRightFullChange: setFull,
    thread: {
      onOpenFile: openFile,
      onMoreFiles: () => open({ kind: "properties" }),
      onOpenOutput: (callId) => open({ kind: "output", callId }),
      ...(target?.kind === "file" ? { selectedFile: target.id } : {}),
      removedFiles: removed,
      listedFiles: listedIds,
      filePaths,
      ...(target?.kind === "subagent" ? { openSubagent: target.id } : {}),
      onOpenSubagent: (id) => open({ kind: "subagent", id }),
      ...(hasSubagents ? { onOpenAgentMap: openMap, onOpenAgent: openAgent } : {}),
      onOpenTask: openTask,
      questionPanel: (o) => {
        const c = panels.find((x) => x.plugin === o.plugin && x.id === o.contribution);
        if (c === undefined) return null;
        return {
          label: c.title[locale],
          icon: ICON_OF[c.icon] ?? "extension",
          onOpen: () =>
            open({
              kind: "panel",
              plugin: o.plugin,
              contribution: o.contribution,
              ...(o.item !== undefined ? { item: o.item } : {}),
            }),
        };
      },
      renderCard: (e) => (
        <ExtensionSlot
          slot="conversation.tool-result.card"
          args={{
            orgId: p.orgId,
            conversationId: p.conversationId,
            card: { callId: e.callId, ...(e.cardKey !== undefined ? { key: e.cardKey } : {}) },
          }}
          select={{ plugin: e.plugin, id: e.view }}
          host={{ onOpenTarget }}
        />
      ),
    },
  };
}
