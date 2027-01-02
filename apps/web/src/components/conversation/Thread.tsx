"use client";

import {
  Disclosure,
  Prose,
  Reply,
  RunRow,
  Stack,
  SubagentGroup,
  Text,
  UserBubble,
} from "@capybara-hq/design";
import { useTranslations } from "next-intl";
import {
  memo,
  type ReactNode,
  type RefCallback,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
} from "react";
import { ensureSession } from "../../lib/api";
import { modelConfigViewer } from "../../lib/model-config";
import { PeopleContext } from "../../lib/people";
import type { ThreadEntry } from "../../lib/process";
import { canViewTrajectory } from "../../lib/run-row";
import { isCallKey, type TimelineEntry } from "../../lib/timeline";
import { ApprovalCard } from "../ApprovalCard";
import { ConnectCard } from "../ConnectCard";
import { DeviceCodeCard } from "../DeviceCodeCard";
import { ExternalRequestCard } from "../ExternalRequestCard";
import { QuestionCard } from "../QuestionCard";
import { useSession } from "../shell/session";
import { CompactingRow } from "./CompactingRow";
import { SubagentWait } from "./SubagentWait";
import { DividerView } from "./thread/DividerView";
import { useBlockKeys, useOutputSizes } from "./thread/hooks";
import { BackgroundEntry, DeliveryRow, PendingView } from "./thread/PendingView";
import { ProcessView } from "./thread/ProcessView";
import { FilesEntry, RunEntry } from "./thread/RunEntry";
import {
  type BlockUi,
  type EntryCallbacks,
  type EntryContext,
  hasCards,
  NO_PEOPLE,
  sameBlock,
  type ThreadProps,
  type ToolChoices,
} from "./thread/types";
import { UserEntry } from "./thread/UserEntry";
import { WorkspaceActions } from "./thread/WorkspaceActions";

export { RevealEntry } from "./thread/PendingView";
export { PlanningBlock } from "./thread/ProcessView";
export type { ThreadProps } from "./thread/types";

/**
 * The conversation thread (spec §5.5–§5.8): plain data from `lib/timeline.ts` into the design
 * blocks. Human-in-the-loop entries keep their containers (they call the API). Each entry is a
 * `data-entry` element for tests and e2e. Entries are memoized (final review I3): a delta frame
 * re-renders only the streaming entry, since the log's entry objects stay the same between frames.
 */
export function Thread({
  orgId,
  conversationId,
  entries,
  read,
  latestPrompt,
  info,
  reasoningOf,
  onRetry,
  onOpenFile,
  onMoreFiles,
  onOpenOutput,
  selectedFile,
  removedFiles,
  listedFiles,
  filePaths,
  renderCard,
  questionPanel,
  openSubagent,
  onOpenSubagent,
  onOpenAgent,
  onOpenAgentMap,
  onOpenTask,
  live = true,
  renderTask,
  runLinks,
  compaction,
  compactionIdle = false,
  people = NO_PEOPLE,
}: ThreadProps) {
  const t = useTranslations("chat");
  const [openSummaries, setOpenSummaries] = useState<ReadonlySet<string>>(new Set());
  /** Thumbnails reloaded once after a failed load (the session may have expired). */
  const [retried, setRetried] = useState<ReadonlySet<string>>(new Set());
  const tried = useRef(new Set<string>());
  const onImageError = useCallback((id: string) => {
    if (tried.current.has(id)) return;
    tried.current.add(id);
    // query-exempt: a session refresh before reloading a thumbnail, not a kernel read
    ensureSession().then(
      () => setRetried((s) => new Set(s).add(id)),
      () => {
        // Signed out for real: the broken thumbnail stays.
      },
    );
  }, []);
  const toggleSummary = useCallback(
    (key: string) =>
      setOpenSummaries((s) => {
        const next = new Set(s);
        if (!next.delete(key)) next.add(key);
        return next;
      }),
    [],
  );
  // Prepending history can change a process block key without changing any call identity.
  const [toolChoices, setToolChoices] = useState<ReadonlyMap<string, ToolChoices>>(new Map());
  const setToolChoice = useCallback((key: string, patch: ToolChoices) => {
    setToolChoices((m) => new Map(m).set(key, { ...m.get(key), ...patch }));
  }, []);
  const [blockUi, setBlockUiMap] = useState<ReadonlyMap<string, BlockUi>>(new Map());
  const setBlockUi = useCallback(
    (key: string, f: (u: BlockUi) => BlockUi) =>
      setBlockUiMap((m) => new Map(m).set(key, f(m.get(key) ?? {}))),
    [],
  );
  const archived = useMemo(
    () =>
      entries.flatMap((e) =>
        e.kind === "process"
          ? e.steps.flatMap((s) =>
              s.kind === "tools" ? s.rows.flatMap((r) => (r.outputId ? [r.outputId] : [])) : [],
            )
          : [],
      ),
    [entries],
  );
  const sizes = useOutputSizes(orgId, conversationId, archived);
  // Never suggest retrying a request from an earlier turn.
  const lastConnection = useMemo(() => {
    const last = entries.findLast((e) => e.kind === "user" || e.kind === "connect");
    return last?.kind === "connect" ? last.key : undefined;
  }, [entries]);
  const lastFailed = useMemo(() => {
    for (let i = entries.length - 1; i >= 0; i--) {
      const e = entries[i];
      if (e?.kind === "user") return null;
      if (e?.kind === "run" && e.status === "failed") return e.key;
    }
    return null;
  }, [entries]);
  const paths = useMemo(() => new Set(filePaths?.keys() ?? []), [filePaths]);
  const { me } = useSession();
  const cb = useRef<EntryCallbacks>({});
  cb.current = {
    onRetry,
    onOpenFile,
    onMoreFiles,
    onOpenOutput,
    onOpenSubagent,
    onOpenAgent,
    onOpenAgentMap,
    onOpenTask,
    renderCard,
    questionPanel,
    renderTask,
  };
  const trajectory =
    runLinks !== undefined &&
    runLinks.trajectory !== false &&
    canViewTrajectory(me, runLinks.agentOwnerId);
  const { superAdmin, orgAdmin } = modelConfigViewer(me);
  const hasRunLinks = runLinks !== undefined;
  const configureModels = useMemo(
    () => (hasRunLinks ? { superAdmin, orgAdmin } : null),
    [hasRunLinks, superAdmin, orgAdmin],
  );
  const hasRetry = onRetry !== undefined;
  const hasOpenFile = onOpenFile !== undefined;
  const hasMoreFiles = onMoreFiles !== undefined;
  const hasOpenSubagent = onOpenSubagent !== undefined;
  const hasOpenAgent = onOpenAgent !== undefined;
  const hasOpenAgentMap = onOpenAgentMap !== undefined;
  const hasOpenTask = onOpenTask !== undefined;
  const ctx = useMemo<EntryContext>(
    () => ({
      orgId,
      conversationId,
      info,
      reasoningOf,
      sizes,
      openSummaries,
      toggleSummary,
      toolChoices,
      setToolChoice,
      blockUi,
      setBlockUi,
      retried,
      onImageError,
      lastConnection,
      lastFailed,
      paths,
      filePaths,
      selectedFile,
      removedFiles,
      listedFiles,
      openSubagent,
      people,
      links: { trajectory, configureModels, deviceId: runLinks?.deviceId ?? null },
      has: {
        retry: hasRetry,
        openFile: hasOpenFile,
        moreFiles: hasMoreFiles,
        openSubagent: hasOpenSubagent,
        openAgent: hasOpenAgent,
        openAgentMap: hasOpenAgentMap,
        openTask: hasOpenTask,
      },
      cb,
    }),
    [
      orgId,
      conversationId,
      info,
      reasoningOf,
      sizes,
      openSummaries,
      toggleSummary,
      toolChoices,
      setToolChoice,
      blockUi,
      setBlockUi,
      retried,
      onImageError,
      lastConnection,
      lastFailed,
      paths,
      filePaths,
      selectedFile,
      removedFiles,
      listedFiles,
      openSubagent,
      people,
      trajectory,
      configureModels,
      runLinks?.deviceId,
      hasRetry,
      hasOpenFile,
      hasMoreFiles,
      hasOpenSubagent,
      hasOpenAgent,
      hasOpenAgentMap,
      hasOpenTask,
    ],
  );

  const blockKeys = useBlockKeys(entries, orgId, conversationId);
  if (entries.length === 0 && !compaction) return null;

  return (
    <PeopleContext.Provider value={people}>
      <div role="log" aria-live={live ? "polite" : "off"} aria-label={t("timeline")}>
        <Stack gap={12}>
          {entries.map((entry) => {
            const e =
              entry.kind === "process"
                ? { ...entry, key: blockKeys.get(entry.key)?.key ?? entry.key }
                : entry;
            return (
              <EntryView
                key={e.kind === "user" && e.clientMessageId ? `client:${e.clientMessageId}` : e.key}
                e={e}
                c={ctx}
                replyRef={
                  read && e.kind === "prose" && read.seq === e.responseSeq ? read.ref : undefined
                }
                promptKey={
                  e.kind === "user" && latestPrompt?.rowKey === e.key ? latestPrompt.key : undefined
                }
              />
            );
          })}
          {compaction ? <CompactingRow progress={compaction} idle={compactionIdle} /> : null}
        </Stack>
      </div>
    </PeopleContext.Provider>
  );
}

/**
 * One entry and its `data-entry` wrapper. Re-renders only when its entry object or the shared
 * context changes; inline cards and task lines render from the page's state, so they always do. A
 * process block is rebuilt by every pass of `groupProcess`: it re-renders when what it draws
 * changed ({@link sameBlock}), so a delta frame re-renders only the block that streams.
 */
const EntryView = memo(
  function EntryView({
    e,
    c,
    promptKey,
    replyRef,
  }: {
    e: ThreadEntry;
    c: EntryContext;
    promptKey: string | undefined;
    replyRef: RefCallback<HTMLDivElement> | undefined;
  }) {
    const node = <EntryNode e={e} c={c} replyRef={replyRef} />;
    const rows =
      e.kind === "process" ? e.steps.flatMap((s) => (s.kind === "tools" ? s.rows : [])) : [];
    return (
      <div
        data-entry={e.kind}
        data-prompt-key={promptKey}
        {...(e.kind === "divider" ? { "data-divider": e.divider } : {})}
        {...(e.kind === "run" ? { "data-run-status": e.status } : {})}
        {...(e.kind === "prose" && e.streaming
          ? // busy until it settles: the live thread announces the reply once, not per token
            { "data-streaming": "true", "aria-busy": true }
          : {})}
        {...(e.kind === "process"
          ? {
              "data-state": e.state,
              // the rail is not announced; the block's head is its own live region (spec §7)
              "aria-live": "off" as const,
              "data-tool-keys": rows.map((r) => r.toolKey).join(" "),
              "data-tool-status": rows.map((r) => r.row.status).join(" "),
              // per call, in log order, for tests and e2e: the block may be closed
              "data-tool-calls": rows.map((r) => `${r.toolKey}:${r.row.status}`).join(" "),
            }
          : {})}
      >
        {node}
      </div>
    );
  },
  (a, b) =>
    a.promptKey === b.promptKey &&
    a.replyRef === b.replyRef &&
    a.c === b.c &&
    (a.e === b.e || sameBlock(a.e, b.e)) &&
    a.e.kind !== "card" &&
    a.e.kind !== "task" &&
    // the pinned cards and process cards inside a block render from the page's state too
    !(a.e.kind === "process" && hasCards(a.e)),
);

function ProseEntry({
  e,
  c,
  replyRef,
  onOpenFile,
}: {
  e: Extract<TimelineEntry, { kind: "prose" }>;
  c: EntryContext;
  replyRef: RefCallback<HTMLDivElement> | undefined;
  onOpenFile: ((id: string) => void) | undefined;
}): ReactNode {
  const scope = useContext(WorkspaceActions);
  const workspace = scope?.conversationId === c.conversationId ? scope : null;
  const { paths, filePaths } = c;
  const prose = (
    <div
      ref={replyRef}
      data-cap-part="message.assistant"
      aria-busy={e.streaming ? "true" : undefined}
    >
      <Prose
        markdown={e.text}
        streaming={e.streaming}
        {...(paths.size > 0 ? { paths } : {})}
        {...(onOpenFile && filePaths
          ? {
              onOpenPath: (p: string) => {
                const id = filePaths.get(p);
                if (id !== undefined) onOpenFile(id);
              },
            }
          : {})}
      />
    </div>
  );
  // Keep the timestamp and controls outside the assistant message's copy boundary.
  return !e.narration && !e.streaming && e.at !== undefined && e.text.trim() !== "" ? (
    <Reply markdown={e.text} at={e.at} workspace={!!workspace}>
      {prose}
      {e.responseSeq !== undefined && workspace?.afterReply(e.responseSeq)}
    </Reply>
  ) : (
    prose
  );
}

function EntryNode({
  e,
  c,
  replyRef,
}: {
  e: ThreadEntry;
  c: EntryContext;
  replyRef: RefCallback<HTMLDivElement> | undefined;
}): ReactNode {
  const t = useTranslations("chat");
  const { orgId, conversationId, info, cb } = c;
  // Callbacks go through the ref at call time: a memoized entry never calls a stale one.
  const onOpenFile = c.has.openFile ? (id: string) => cb.current.onOpenFile?.(id) : undefined;
  const onOpenSubagent = c.has.openSubagent
    ? (id: string) => cb.current.onOpenSubagent?.(id)
    : undefined;
  const onOpenAgent = c.has.openAgent
    ? (id: string, transcript?: boolean) => cb.current.onOpenAgent?.(id, transcript)
    : undefined;
  const onOpenAgentMap = c.has.openAgentMap ? () => cb.current.onOpenAgentMap?.() : undefined;
  const onOpenTask = c.has.openTask
    ? (taskId: string) => cb.current.onOpenTask?.(taskId)
    : undefined;
  const { renderCard, renderTask, questionPanel } = cb.current;

  switch (e.kind) {
    case "user":
      return <UserEntry e={e} c={c} />;
    case "prose":
      return <ProseEntry e={e} c={c} replyRef={replyRef} onOpenFile={onOpenFile} />;
    case "subagents":
      return (
        <SubagentGroup
          // without a way to open an agent (no agent map here) the blocks have no action
          rows={e.rows.map((r) => (onOpenAgent ? r.row : { ...r.row, openable: false }))}
          onOpen={(id) => {
            // A call refused before any dispatch keeps its call key as id: no agent to open.
            if (!isCallKey(id)) onOpenAgent?.(id);
          }}
          {...(onOpenAgentMap ? { onOpenMap: onOpenAgentMap } : {})}
        />
      );
    case "subagent-wait": {
      // an agent below the conversation's children opens in the map, never the right panel: its
      // transcript, whose thread holds the card to decide, answer or connect
      const open = e.deep ? onOpenAgent && ((id: string) => onOpenAgent(id, true)) : onOpenSubagent;
      return (
        <SubagentWait orgId={orgId} wait={e} info={info} {...(open ? { onOpen: open } : {})} />
      );
    }
    case "task":
      if (e.skills === undefined) return renderTask?.(e) ?? <UserBubble text={e.text} />;
      return (
        <>
          {renderTask?.(e) ?? <UserBubble text={e.text} />}
          {e.skills.map((s) => (
            <Disclosure key={s.label} summary={t("templateSkill", { skill: s.label })}>
              <Text variant="small" tone="muted" pre>
                {s.instructions}
              </Text>
            </Disclosure>
          ))}
        </>
      );
    case "delivery":
      return <DeliveryRow e={e} onOpen={onOpenAgent} />;
    case "skill-report":
      return (
        <Disclosure summary={t("skillReport")}>
          <Prose markdown={e.text} streaming={false} />
        </Disclosure>
      );
    case "approval":
      return (
        <ApprovalCard
          orgId={orgId}
          conversationId={conversationId}
          item={e.item}
          info={info.get(e.item.toolKey)}
        />
      );
    case "question":
      return (
        <QuestionCard
          orgId={orgId}
          item={e.item}
          {...(questionPanel !== undefined ? { panel: questionPanel } : {})}
        />
      );
    case "connect":
      return (
        <ConnectCard
          orgId={orgId}
          item={e.item}
          allowRetry={c.has.retry && e.key === c.lastConnection}
        />
      );
    case "external-request":
      return <ExternalRequestCard orgId={orgId} conversationId={conversationId} item={e.item} />;
    case "external-notice":
      return (
        <RunRow
          status="warning"
          parts={[]}
          statusText={
            e.code === "local_send"
              ? t(`external.send.${e.outcome}`)
              : t(`external.notices.${e.code}`)
          }
          facts={[]}
          links={[]}
        />
      );
    case "card":
      return renderCard?.(e) ?? null;
    case "device-code":
      return <DeviceCodeCard url={e.url} code={e.code} />;
    case "files":
      return <FilesEntry e={e} c={c} />;
    case "divider":
      return <DividerView e={e} c={c} />;
    case "process":
      return <ProcessView b={e} c={c} />;
    case "pending":
      return <PendingView e={e} c={c} />;
    case "background":
      return <BackgroundEntry e={e} onOpenTask={onOpenTask} />;
    case "run":
      return <RunEntry e={e} c={c} />;
    default: {
      const unreachable: never = e;
      return unreachable;
    }
  }
}
