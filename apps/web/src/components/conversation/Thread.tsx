"use client";

import {
  type BubbleAttachment,
  BubbleAttachments,
  type ComposerTokenData,
  Disclosure,
  FileOutputs,
  formatBytes,
  type IconName,
  ImageOutput,
  ImagePlaceholder,
  ImageViewer,
  MAX_PROCESS_CHIPS,
  type PendingAction,
  PendingActions,
  ProcessBlock,
  type ProcessBlockProps,
  Prose,
  type RailRow,
  RailSection,
  RailStep,
  type RailStepProps,
  RailText,
  Reply,
  RunDivider,
  RunRow,
  Stack,
  SubagentGroup,
  Text,
  ThinkingRow,
  ToolGroup,
  type ToolGroupProps,
  type ToolRowData,
  typeBadge,
  UserBubble,
  useNow,
  useTimeZone,
  useToast,
  waitingText,
} from "@capybara-hq/design";
import { useQueries, useQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import {
  Fragment,
  memo,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { ApiClientError, ensureSession } from "../../lib/api";
import { artifactDownloadUrl } from "../../lib/artifacts";
import { orgIconUrl } from "../../lib/catalog";
import type { ModelRef, ToolInfo } from "../../lib/conversations";
import { type ModelConfigViewer, modelConfigViewer } from "../../lib/model-config";
import { withNode } from "../../lib/node-slot";
import { PeopleContext, type PeopleMap, usePersonLookup } from "../../lib/people";
import {
  type PendingEntry,
  type ProcessEntry,
  type ProcessStep,
  type RailItem,
  railItems,
  sectionRail,
  type ThreadEntry,
} from "../../lib/process";
import { toolOutputSizeQuery } from "../../lib/query/conversation";
import { uiViewQuery } from "../../lib/query/ui";
import { canViewTrajectory, configureModelsHref, runParts } from "../../lib/run-row";
import type { CompactionProgress } from "../../lib/stream";
import { shortTime } from "../../lib/time";
import {
  type CommandAskRow,
  type FailedRun,
  isCallKey,
  type TimelineEntry,
  type TimelineSubagent,
  type TimelineTool,
} from "../../lib/timeline";
import { uiLocale } from "../../lib/ui";
import { attachmentDownloadUrl, fileDownloadUrl } from "../../lib/uploads";
import { useErrorMessage } from "../../lib/use-error-message";
import { ApprovalCard } from "../ApprovalCard";
import { ConnectCard, useConnectConnector } from "../ConnectCard";
import { DeviceCodeCard } from "../DeviceCodeCard";
import { ExternalRequestCard } from "../ExternalRequestCard";
import { useSlotContributions } from "../extension-ui/ExtensionSlot";
import { InitialPasswordReveal } from "../InitialPasswordReveal";
import { InvitationLinkReveal } from "../InvitationLinkReveal";
import { Person } from "../Person";
import { QuestionCard, type QuestionPanel } from "../QuestionCard";
import { useOpenDownload } from "../SessionFilePreview";
import { useSession } from "../shell/session";
import { CompactingRow } from "./CompactingRow";
import { NetworkFacts } from "./NetworkFacts";
import { SubagentWait } from "./SubagentWait";

/** Sizes of archived outputs (`outputId` → characters), read once each for "View all". */
function useOutputSizes(
  orgId: string,
  conversationId: string,
  ids: readonly string[],
): ReadonlyMap<string, number> {
  const results = useQueries({
    queries: ids.map((id) => toolOutputSizeQuery(orgId, conversationId, id)),
  });
  // One map per set of answers: the entries re-render only when one arrives.
  const answered = ids.map((id, i) => `${id}=${results[i]?.data ?? ""}`).join("\n");
  // biome-ignore lint/correctness/useExhaustiveDependencies: the answers are represented by `answered`
  return useMemo(() => {
    const sizes = new Map<string, number>();
    ids.forEach((id, i) => {
      const n = results[i]?.data;
      if (n !== undefined) sizes.set(id, n);
    });
    return sizes;
  }, [answered]);
}

/** The people map of a thread given none (a record without a log read). */
const NO_PEOPLE: PeopleMap = {};

const modelName = (m: ModelRef | null) => (m === null ? "—" : m.model);

export type ThreadProps = {
  orgId: string;
  conversationId: string;
  /** The timeline after `groupProcess` (lib/process.ts): a run's process is one `process` entry. */
  entries: ThreadEntry[];
  latestPrompt?: { key: string; rowKey: string };
  info: ReadonlyMap<string, ToolInfo>;
  reasoningOf(m: ModelRef): boolean | undefined;
  /** Retry on the failed run row (the last failure only, while no run is going). */
  onRetry?(d: FailedRun): void;
  /**
   * The main thread's run rows link out (spec §6.16.23): 查看轨迹 for the roles the kernel lets
   * read the trajectory (the agent's owner decides for members), 去配置模型服务 for super
   * admins. Absent (a sub-agent's record), the rows link nowhere. `trajectory: false` (a
   * sub-agent conversation, whose trajectory the kernel gates on the parent's agent) drops 查看轨迹.
   */
  runLinks?: { agentOwnerId: string | undefined; trajectory?: boolean };
  /** Opens a file output in the right panel. */
  onOpenFile?(id: string): void;
  /** Opens the Files section (the "N more files" card). */
  onMoreFiles?(): void;
  /** Opens a call's full archived output in the right panel. */
  onOpenOutput?(callId: string): void;
  /** The file open in the right panel. */
  selectedFile?: string;
  /** Files whose object is gone (decision 8). */
  removedFiles?: ReadonlySet<string>;
  /**
   * Ids of the files the right panel can open (every listed file's id and version ids): a sent
   * attachment opens there once listed, and downloads until then.
   */
  listedFiles?: ReadonlySet<string>;
  /** Paths (and names) of the conversation's files: prose chips for them. */
  filePaths?: ReadonlyMap<string, string>;
  /** Renders an inline card (Task 20's extension slot); rendered after the thread items. */
  renderCard?(e: Extract<TimelineEntry, { kind: "card" }>): ReactNode;
  /** The panel a question names (`InputRequired.open`) as its card's action. */
  questionPanel?: QuestionPanel;
  /** The sub-agent open in the right panel. */
  openSubagent?: string;
  /** Opens a sub-agent in the right panel (`#subagent=`): a waiting sub-agent's line. */
  onOpenSubagent?(id: string): void;
  /**
   * Opens a sub-agent in the agent map: level 2 (`#agents=<id>`) from an `Agent` call block's
   * action and a delivery row without text; its transcript (`transcript`, `#agents=<id>/transcript`,
   * where its approval, question or connection card is) from a nested agent's wait.
   */
  onOpenAgent?(id: string, transcript?: boolean): void;
  /** Opens the agent map (`#agents`): the sub-agent groups' header action. */
  onOpenAgentMap?(): void;
  /** Opens a background task's output in the right panel (`#bg-<taskId>`). */
  onOpenTask?(taskId: string): void;
  /** Renders a sub-agent's task message (the sub-agent panel); nothing without it. */
  renderTask?(e: Extract<TimelineEntry, { kind: "task" }>): ReactNode;
  /**
   * Whether the thread announces new entries (default true). The sub-agent panel's record passes
   * false, so the page has one live thread (I2).
   */
  live?: boolean;
  /**
   * The running compaction's progress (ephemeral, context compaction spec §4.6), shown as a row at
   * the end of the thread until the compaction's event replaces it.
   */
  compaction?: CompactionProgress | null;
  /** The running compaction is an idle compact run (its row says it works in the background). */
  compactionIdle?: boolean;
  /**
   * The accounts the log names, by id (the events response's `people`): who stopped a run, decided
   * or answered a card, wrote a message. The cards inside the thread read it from its context.
   */
  people?: PeopleMap;
};

/** The callbacks an entry calls, read through a ref so they never re-render the entries. */
type EntryCallbacks = {
  [K in
    | "onRetry"
    | "onOpenFile"
    | "onMoreFiles"
    | "onOpenOutput"
    | "onOpenSubagent"
    | "onOpenAgent"
    | "onOpenAgentMap"
    | "onOpenTask"
    | "renderCard"
    | "questionPanel"
    | "renderTask"]?: ThreadProps[K] | undefined;
};

/** What every entry reads besides itself; a new object only when one of these changes. */
type EntryContext = {
  orgId: string;
  conversationId: string;
  info: ReadonlyMap<string, ToolInfo>;
  reasoningOf(m: ModelRef): boolean | undefined;
  sizes: ReadonlyMap<string, number>;
  openSummaries: ReadonlySet<string>;
  toggleSummary(key: string): void;
  toolChoices: ReadonlyMap<string, ToolChoices>;
  setToolChoice(key: string, patch: ToolChoices): void;
  /** The person's choices per process block (by its key): open or closed, steps drawn. */
  blockUi: ReadonlyMap<string, BlockUi>;
  setBlockUi(key: string, f: (u: BlockUi) => BlockUi): void;
  retried: ReadonlySet<string>;
  onImageError(id: string): void;
  lastFailed: string | null;
  paths: ReadonlySet<string>;
  filePaths: ReadonlyMap<string, string> | undefined;
  selectedFile: string | undefined;
  removedFiles: ReadonlySet<string> | undefined;
  listedFiles: ReadonlySet<string> | undefined;
  openSubagent: string | undefined;
  /** The accounts the log names (who stopped a run, who wrote a message). */
  people: PeopleMap;
  /** The run rows' links this reader may follow. */
  /** `configureModels`: who reads, for the model-setup fix of a failed run (null: no run links). */
  links: { trajectory: boolean; configureModels: ModelConfigViewer | null };
  /** Which callbacks are given (an absent one hides its control). */
  has: {
    retry: boolean;
    openFile: boolean;
    moreFiles: boolean;
    openSubagent: boolean;
    openAgent: boolean;
    openAgentMap: boolean;
    openTask: boolean;
  };
  cb: { readonly current: EntryCallbacks };
};

// A page of older history can extend a block backwards, changing its first step and
// therefore its timeline key. Match the previous first step inside the extended block.
// The timeline key still handles a draft being replaced by its logged first step.
// Consecutive calls share a timeline entry. Its key changes when an older call
// joins it, but each row keeps its own run-scoped identity.
function* blockAnchors(block: ProcessEntry): Generator<string, undefined> {
  for (const step of block.steps) {
    if (step.kind === "tools") {
      for (const tool of step.rows) yield `tool:${tool.row.id}`;
    } else yield step.key;
  }
}

type BlockIdentity = { first: string | undefined; key: string };
function useBlockKeys(entries: ThreadEntry[], orgId: string, conversationId: string) {
  const scope = JSON.stringify([orgId, conversationId]);
  const [previous, setPrevious] = useState(() => ({
    scope,
    blocks: new Map<string, BlockIdentity>(),
    next: 0,
  }));
  const blocks = entries.filter((entry): entry is ProcessEntry => entry.kind === "process");
  if (
    previous.scope === scope &&
    previous.blocks.size === blocks.length &&
    blocks.every(
      (b) =>
        previous.blocks.has(b.key) &&
        previous.blocks.get(b.key)?.first === blockAnchors(b).next().value,
    )
  ) {
    return previous.blocks;
  }

  const prior = previous.scope === scope ? previous.blocks : new Map<string, BlockIdentity>();
  const byStep = new Map<string, string>();
  for (const { first, key } of prior.values()) if (first !== undefined) byStep.set(first, key);
  const identities = new Map<string, BlockIdentity>();
  // Reserve continuing steps first. A newly loaded sibling in the same run can
  // take over an old timeline key when groupProcess numbers duplicate keys.
  const claimed = new Set<string>();
  for (const block of blocks) {
    for (const anchor of blockAnchors(block)) {
      const key = byStep.get(anchor);
      if (key === undefined || claimed.has(key)) continue;
      identities.set(block.key, { first: blockAnchors(block).next().value, key });
      claimed.add(key);
      break;
    }
  }
  let next = previous.next;
  for (const block of blocks) {
    if (identities.has(block.key)) continue;
    const fallback = prior.get(block.key)?.key;
    const key = fallback !== undefined && !claimed.has(fallback) ? fallback : `process:${next++}`;
    identities.set(block.key, { first: blockAnchors(block).next().value, key });
  }
  setPrevious({ scope, blocks: identities, next });
  return identities;
}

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
      lastFailed,
      paths,
      filePaths,
      selectedFile,
      removedFiles,
      listedFiles,
      openSubagent,
      people,
      links: { trajectory, configureModels },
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
                key={e.key}
                e={e}
                c={ctx}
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
  }: {
    e: ThreadEntry;
    c: EntryContext;
    promptKey: string | undefined;
  }) {
    const node = <EntryNode e={e} c={c} />;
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
    a.c === b.c &&
    (a.e === b.e || sameBlock(a.e, b.e)) &&
    a.e.kind !== "card" &&
    a.e.kind !== "task" &&
    // the pinned cards and process cards inside a block render from the page's state too
    !(a.e.kind === "process" && hasCards(a.e)),
);

/**
 * Two passes' blocks (or pending lists) that draw the same: the same steps and pinned cards. The
 * timeline's entries are reused between passes; the steps `groupProcess` wraps are compared by
 * what they hold.
 */
function sameBlock(a: ThreadEntry, b: ThreadEntry): boolean {
  if (a.kind === "pending" && b.kind === "pending")
    return (
      a.key === b.key &&
      a.items.length === b.items.length &&
      a.items.every((x, i) => x === b.items[i])
    );
  if (a.kind !== "process" || b.kind !== "process") return false;
  return (
    a.key === b.key &&
    a.state === b.state &&
    a.runId === b.runId &&
    a.durationMs === b.durationMs &&
    a.clock?.workedMs === b.clock?.workedMs &&
    a.clock?.resumedAt === b.clock?.resumedAt &&
    a.backgroundRunning === b.backgroundRunning &&
    a.steps.length === b.steps.length &&
    a.steps.every((x, i) => sameStep(x, b.steps[i])) &&
    a.pinned.length === b.pinned.length &&
    a.pinned.every((x, i) => x === b.pinned[i]) &&
    a.taskLists.latest === b.taskLists.latest &&
    a.taskLists.cards.length === b.taskLists.cards.length &&
    a.taskLists.cards.every((x, i) => x === b.taskLists.cards[i])
  );
}

function sameStep(x: ProcessStep, y: ProcessStep | undefined): boolean {
  if (x === y) return true;
  if (y === undefined || x.kind !== y.kind || x.key !== y.key) return false;
  switch (x.kind) {
    case "narration":
      return y.kind === "narration" && x.text === y.text && x.streaming === y.streaming;
    case "subagent":
      return y.kind === "subagent" && x.row === y.row;
    case "decided":
      return y.kind === "decided" && x.entry === y.entry;
    case "note":
      // a note's divider is copied from the same timeline entry: its key says which
      return true;
    default:
      return false;
  }
}

/**
 * A live head's elapsed time (spec §1.3): the run's working time since `run_started`, counting on
 * while it works; null on a block without the clock (an earlier block of the run: no time).
 */
const clockMs = (clock: ProcessEntry["clock"], now: number): number | null =>
  clock === null
    ? null
    : clock.workedMs + (clock.resumedAt === null ? 0 : Math.max(0, now - clock.resumedAt));

const hasCards = (b: ProcessEntry) => b.pinned.length > 0 || b.steps.some((s) => s.kind === "card");

// Commands are fixed display hints. Neither the device nor the event supplies a command.
const localAgentSteps = {
  claude: { agent: "Claude Code", login: "claude", package: "@anthropic-ai/claude-code" },
  codex: { agent: "Codex", login: "codex login", package: "@openai/codex" },
  copilot: { agent: "GitHub Copilot CLI", login: "copilot login", package: "@github/copilot" },
  kimi: { agent: "Kimi Code CLI", login: "kimi login", package: "@moonshot-ai/kimi-code" },
  qwen: { agent: "Qwen Code", login: "qwen", package: "@qwen-code/qwen-code" },
  agy: { agent: "Antigravity", login: "agy", package: null },
} as const;

function externalFailure(e: FailedRun, t: ReturnType<typeof useTranslations<"chat">>): string {
  const { failureCode: code, localAgent: kind } = e;
  if (!code) return t("external.turnFailed");
  if (
    kind &&
    Object.hasOwn(localAgentSteps, kind) &&
    (code === "not_logged_in" || code === "not_installed" || code === "outdated")
  ) {
    const step = localAgentSteps[kind as keyof typeof localAgentSteps];
    if (code === "not_logged_in")
      return kind === "qwen"
        ? t("external.setup.qwenLogin")
        : t("external.setup.not_logged_in", { agent: step.agent, command: step.login });
    if (!step.package)
      return code === "not_installed"
        ? t("external.setup.agyInstall")
        : t("external.setup.agyUpdate");
    const command =
      code === "not_installed"
        ? `npm install -g ${step.package}`
        : kind === "claude"
          ? "claude update"
          : `npm install -g ${step.package}@latest`;
    return t(`external.setup.${code}`, { agent: step.agent, command });
  }
  return t(`external.failures.${code}`);
}

function EntryNode({ e, c }: { e: ThreadEntry; c: EntryContext }): ReactNode {
  const t = useTranslations("chat");
  const tb = useTranslations("background");
  const te = useTranslations("errors");
  const tp = useTranslations("people");
  const locale = useLocale();
  const timeZone = useTimeZone();
  const { me } = useSession();
  const errorMessage = useErrorMessage();
  const openDownload = useOpenDownload();
  const {
    orgId,
    conversationId,
    info,
    retried,
    onImageError,
    lastFailed,
    paths,
    filePaths,
    selectedFile,
    removedFiles,
    listedFiles,
  } = c;
  /** The image this entry's viewer shows (§5.6): a thumbnail click sets it, closing clears it. */
  const [zoomId, setZoomId] = useState<string | null>(null);
  // Callbacks go through the ref at call time: a memoized entry never calls a stale one.
  const cb = c.cb;
  const onRetry = c.has.retry ? (d: FailedRun) => cb.current.onRetry?.(d) : undefined;
  const onOpenFile = c.has.openFile ? (id: string) => cb.current.onOpenFile?.(id) : undefined;
  const onMoreFiles = c.has.moreFiles ? () => cb.current.onMoreFiles?.() : undefined;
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

  const person = usePersonLookup(c.people);
  // who stopped a run: the system, or a person with their avatar (the viewer reads "You")
  const whoStopped = (id: string | null): ReactNode =>
    id === null ? t("system") : <Person person={person(id)} size={16} viewerId={me.account.id} />;

  const imageSrc = (id: string) => imageSrcOf(c, id);

  const run = (e: Extract<TimelineEntry, { kind: "run" }>): ReactNode => {
    const n = (v: number) => v.toLocaleString(locale);
    const parts = runParts(e, locale, (v) => t("run.tokens", { n: v }));
    // a manual compaction's row says so instead of naming an ordinary step run
    const label = e.compact === true ? t("compactionRun") : undefined;
    const facts = e.tokens
      ? [
          t("run.tokenSplit", {
            input: n(e.tokens.input),
            output: n(e.tokens.output),
            cacheRead: n(e.tokens.cacheRead),
            cacheWrite: n(e.tokens.cacheWrite),
          }),
        ]
      : [];
    const links =
      e.origin !== "target" && c.links.trajectory
        ? [
            {
              label: t("run.trajectory"),
              href: `/trajectories/${encodeURIComponent(conversationId)}`,
            },
          ]
        : [];
    if (e.status === "ok" && e.limit !== undefined)
      return (
        <RunRow
          status="warning"
          {...(label !== undefined ? { label } : {})}
          parts={parts}
          statusText={t(`run.limit.${e.limit}`)}
          facts={facts}
          links={links}
        />
      );
    if (e.status === "ok")
      return (
        <RunRow
          status="ok"
          {...(label !== undefined ? { label } : {})}
          parts={parts}
          facts={facts}
          links={links}
        />
      );
    if (e.status === "stopped") {
      return (
        <RunRow
          status="stopped"
          {...(label !== undefined ? { label } : {})}
          parts={parts}
          statusText={
            e.origin === "target"
              ? t(e.unhandled ? "external.failures.stopped" : "external.stopped")
              : withNode(
                  (who) => t("run.stopped", { who, time: shortTime(e.at, locale, timeZone) }),
                  whoStopped(e.byAccountId),
                )
          }
          facts={facts}
          links={links}
        />
      );
    }
    const summary =
      e.origin === "target"
        ? externalFailure(e, t)
        : e.hook !== null
          ? e.hook.plugin !== null
            ? te("run.hook_denied", { plugin: e.hook.plugin })
            : te("run.hook_denied_unknown")
          : errorMessage(new ApiClientError(0, e.code, e.code, [], e.budget ? [e.budget] : []));
    const detail = e.hook?.reason ?? e.message;
    if (e.localAgent && (e.failureCode === "quota" || e.failureCode === "rate_limit"))
      links.push({ label: t("external.viewQuota"), href: "/p/local-agents/agents" });
    const canRetry =
      !e.retried && e.retry !== null && e.hook === null && e.key === lastFailed && onRetry;
    const fixHref =
      e.origin !== "target" && c.links.configureModels !== null
        ? configureModelsHref(c.links.configureModels, e.code)
        : null;
    const fix = fixHref !== null ? [{ label: t("run.configureModels"), href: fixHref }] : [];
    return (
      <RunRow
        status="failed"
        {...(label !== undefined ? { label } : {})}
        parts={parts}
        {...(e.retried ? { statusText: t("run.failedRetried"), defaultOpen: false } : {})}
        error={{ summary, ...(detail !== "" ? { detail } : {}) }}
        facts={facts}
        {...(canRetry ? { onRetry: () => onRetry(e) } : {})}
        links={[...fix, ...links]}
      />
    );
  };

  const files = (e: Extract<TimelineEntry, { kind: "files" }>): ReactNode => {
    const rest = e.others;
    const open = (id: string) => onOpenFile?.(id);
    return (
      <Stack gap={8}>
        {e.images.map((slot) =>
          slot.kind === "image" ? (
            <ImageOutput
              key={slot.file.id}
              src={artifactDownloadUrl(orgId, conversationId, slot.file.id, { inline: true })}
              name={slot.file.name}
              size={slot.file.size}
              {...(slot.ratio !== null ? { ratio: slot.ratio } : {})}
              onOpen={() => open(slot.file.id)}
              onDownload={() =>
                openDownload(artifactDownloadUrl(orgId, conversationId, slot.file.id))
              }
            />
          ) : (
            <ImagePlaceholder
              key={slot.key}
              ratio={slot.ratio}
              index={slot.index}
              count={slot.count}
            />
          ),
        )}
        {rest.length > 0 ? (
          <FileOutputs
            files={rest.map((f) => ({
              id: f.id,
              name: f.name,
              contentType: f.contentType,
              size: f.size,
              ...(removedFiles?.has(f.id) ? { removed: { reason: t("fileRemoved") } } : {}),
            }))}
            {...(selectedFile !== undefined ? { selected: selectedFile } : {})}
            onOpen={open}
            {...(onMoreFiles ? { onMore: onMoreFiles } : {})}
          />
        ) : null}
      </Stack>
    );
  };

  const entry = (e: ThreadEntry): ReactNode => {
    switch (e.kind) {
      case "user": {
        const srcOf = imageSrc;
        const atts: BubbleAttachment[] = [
          ...e.files.map(
            (f): BubbleAttachment => ({
              id: f.attachmentId,
              kind: f.kind === "image" ? "image" : "file",
              name: f.name,
              type: typeBadge(f.name, f.mediaType),
              ...(f.size !== undefined ? { size: formatBytes(f.size) } : {}),
              ...(f.kind === "image" ? { src: srcOf(f.attachmentId) } : {}),
            }),
          ),
          // referenced project files: named by their path, nothing to open or download
          ...(e.projectFiles ?? []).map(
            (path): BubbleAttachment => ({
              id: `project:${path}`,
              kind: "file",
              name: path,
              type: typeBadge(path, ""),
              downloadable: false,
            }),
          ),
          // referenced conversations: link chips to their pages (a gone one opens the route's
          // not-found or archived page); an empty title draws "Untitled conversation"
          ...(e.conversationRefs ?? []).map(
            (ref): BubbleAttachment => ({
              id: `conversation:${ref.id}`,
              kind: "conversation",
              name: ref.title ?? "",
              href: `/chat/${encodeURIComponent(ref.id)}`,
            }),
          ),
          ...e.attachments.map(
            (a): BubbleAttachment => ({
              id: `@${a.appId}:${a.uri}`,
              kind: "file",
              name: `@${a.name} · ${a.appName}`,
              downloadable: false,
            }),
          ),
        ];
        // The message's images, all navigable in the viewer; the one it shows is `zoomId`.
        const pictures = e.files.filter((f) => f.kind === "image");
        const zoomIndex = pictures.findIndex((f) => f.attachmentId === zoomId);
        const shown = pictures[zoomIndex];
        const status =
          e.waitsFor !== undefined
            ? t("skillWaits", { skill: e.waitsFor })
            : e.interjection === "included"
              ? t("interjectionIncluded")
              : e.interjection === "uncovered"
                ? t(e.pending ? "interjectionPending" : "interjectionUncovered")
                : undefined;
        const details =
          e.instructions !== undefined || status !== undefined ? (
            <>
              {e.instructions !== undefined ? (
                <Disclosure summary={t("skillInstructions")}>
                  <Text variant="small" tone="muted" pre>
                    {e.instructions}
                  </Text>
                </Disclosure>
              ) : null}
              {status !== undefined ? (
                <Text variant="small" tone="muted">
                  {status}
                </Text>
              ) : null}
            </>
          ) : undefined;
        // The circle names who wrote it: the viewer's own messages need none; an author who left
        // gets the departed avatar (the initial of "Former member").
        const writer =
          e.authorAccountId === undefined || e.authorAccountId === me.account.id
            ? undefined
            : person(e.authorAccountId);
        const author =
          writer === undefined
            ? undefined
            : { name: writer?.name ?? tp("departed"), avatarUrl: writer?.avatarUrl ?? null };
        return (
          <>
            <UserBubble
              {...(e.segments !== undefined
                ? {
                    segments: e.segments,
                    // a referenced conversation opens its page, a library file as an upload's
                    // chip does (the right panel once listed, else a download)
                    tokenAction: (tok: ComposerTokenData) =>
                      tok.kind === "conversation"
                        ? { href: `/chat/${encodeURIComponent(tok.id)}` }
                        : tok.kind === "file"
                          ? {
                              onOpen: () => {
                                if (onOpenFile && listedFiles?.has(tok.id)) onOpenFile(tok.id);
                                else openDownload(fileDownloadUrl(orgId, tok.id));
                              },
                            }
                          : undefined,
                  }
                : { text: e.text })}
              {...(author !== undefined ? { author } : {})}
              {...(e.interjection ? { interjection: e.interjection } : {})}
              {...(e.sender ? { sender: e.sender.name ?? t("parentAgent") } : {})}
              {...(e.skill ? { skill: e.skill.label } : {})}
              {...(details !== undefined ? { details } : {})}
              {...(atts.length > 0
                ? {
                    attachments: (
                      <BubbleAttachments
                        items={atts}
                        onImageError={onImageError}
                        onOpen={(id) => {
                          const file = e.files.find((f) => f.attachmentId === id);
                          // An image zooms in the page; another upload opens in the right panel
                          // once the files list has it (downloads otherwise: before the list is
                          // read again, past its cap, or with no panel); a resource mention or
                          // a project file (not an upload) does nothing.
                          if (file?.kind === "image") setZoomId(id);
                          else if (!id.startsWith("@") && !id.startsWith("project:")) {
                            if (onOpenFile && listedFiles?.has(id)) onOpenFile(id);
                            else openDownload(fileDownloadUrl(orgId, id));
                          }
                        }}
                        onDownload={(id) => {
                          if (id.startsWith("@") || id.startsWith("project:")) return;
                          openDownload(fileDownloadUrl(orgId, id));
                        }}
                      />
                    ),
                  }
                : {})}
            />
            {pictures.length > 0 ? (
              <ImageViewer
                open={zoomIndex >= 0}
                onOpenChange={(open) => {
                  if (!open) setZoomId(null);
                }}
                images={pictures.map((f) => ({
                  src: srcOf(f.attachmentId),
                  name: f.name,
                  ...(f.size !== undefined ? { size: formatBytes(f.size) } : {}),
                }))}
                index={Math.max(zoomIndex, 0)}
                onIndexChange={(i) => {
                  const next = pictures[i];
                  if (next) setZoomId(next.attachmentId);
                }}
                onDownload={(i) => {
                  const p = pictures[i];
                  if (p) openDownload(fileDownloadUrl(orgId, p.attachmentId));
                }}
                // `inline`: the plain URL presigns as an attachment, which would download.
                onOpenInNewTab={(i) => {
                  const p = pictures[i];
                  if (p) openDownload(fileDownloadUrl(orgId, p.attachmentId, { inline: true }));
                }}
                // One retry per image (a session refresh, then its retry token): none left, no button
                {...(shown !== undefined && !retried.has(shown.attachmentId)
                  ? { onRetry: () => onImageError(shown.attachmentId) }
                  : {})}
              />
            ) : null}
          </>
        );
      }
      case "prose": {
        const prose = (
          <div data-cap-part="message.assistant" aria-busy={e.streaming ? "true" : undefined}>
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
          <Reply markdown={e.text} at={e.at}>
            {prose}
          </Reply>
        ) : (
          prose
        );
      }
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
        const open = e.deep
          ? onOpenAgent && ((id: string) => onOpenAgent(id, true))
          : onOpenSubagent;
        return (
          <SubagentWait orgId={orgId} wait={e} info={info} {...(open ? { onOpen: open } : {})} />
        );
      }
      case "task":
        return e.skills === undefined ? (
          (renderTask?.(e) ?? null)
        ) : (
          <>
            {renderTask?.(e) ?? null}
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
        return <ConnectCard orgId={orgId} item={e.item} />;
      case "external-request":
        return <ExternalRequestCard orgId={orgId} conversationId={conversationId} item={e.item} />;
      case "external-notice":
        return (
          <RunRow
            status="warning"
            parts={[]}
            statusText={t(`external.notices.${e.code}`)}
            facts={[]}
            links={[]}
          />
        );
      case "card":
        return renderCard?.(e) ?? null;
      case "device-code":
        return <DeviceCodeCard url={e.url} code={e.code} />;
      case "files":
        return files(e);
      case "divider":
        return <DividerView e={e} c={c} />;
      case "process":
        return <ProcessView b={e} c={c} />;
      case "pending":
        return <PendingView e={e} c={c} />;
      case "background":
        return (
          <RunDivider
            kind="notice"
            text={
              e.status === "end_unknown"
                ? tb("noticeEndUnknown", { description: e.description })
                : e.exitCode === null
                  ? tb("noticeNoCode", {
                      description: e.description,
                      status: tb(`status.${e.status}`),
                    })
                  : tb("notice", {
                      description: e.description,
                      status: tb(`status.${e.status}`),
                      code: e.exitCode,
                    })
            }
            {...(onOpenTask
              ? { action: { label: tb("open"), onClick: () => onOpenTask(e.taskId) } }
              : {})}
          />
        );
      case "run":
        return run(e);
    }
  };

  return entry(e);
}

/** A fallback or compaction divider (a thread entry, or a note step in a process block's rail). */
function DividerView({
  e,
  c,
}: {
  e: Extract<TimelineEntry, { kind: "divider" }>;
  c: EntryContext;
}): ReactNode {
  const t = useTranslations("chat");
  const errorMessage = useErrorMessage();
  /** An effort's label in the reader's language (an unknown value as it was logged). */
  const effortName = (v: string) => (t.has(`effort.${v}`) ? t(`effort.${v}`) : v);
  switch (e.divider) {
    case "compacted": {
      const open = c.openSummaries.has(e.key);
      return (
        <RunDivider
          kind="compacted"
          text={
            e.idle === true
              ? // the idle divider carries its help line (where to turn it off) after the count
                `${
                  e.savedTokens !== null
                    ? t("divider.compactedIdle", { n: e.savedTokens })
                    : t("divider.compactedIdleNoCount")
                } · ${t("divider.compactedIdleHelp")}`
              : e.savedTokens !== null
                ? t("divider.compactedSaved", { n: e.savedTokens })
                : t("divider.compacted")
          }
          action={{
            expanded: open,
            onClick: () => c.toggleSummary(e.key),
          }}
        >
          {open ? e.summary : undefined}
        </RunDivider>
      );
    }
    // a manual compaction's other outcomes are quiet notices, never alarming (§6.16.7)
    case "compact-skipped":
      return <RunDivider kind="notice" text={t("divider.compactSkipped")} />;
    case "compact-failed":
      return (
        <RunDivider
          kind="notice"
          text={t("divider.compactFailed", {
            reason: e.budgetError
              ? errorMessage(
                  new ApiClientError(0, e.budgetError.code, e.reason, [], [e.budgetError.budget]),
                )
              : e.reason,
          })}
        />
      );
    case "compact-stopped":
      return <RunDivider kind="notice" text={t("divider.compactStopped")} />;
    case "switched": {
      const model = e.model === null ? t("divider.agentModel") : e.model.model;
      return (
        <RunDivider
          kind="notice"
          text={
            e.effort === null
              ? t("divider.switched", { model })
              : t("divider.switchedEffort", { model, effort: effortName(e.effort) })
          }
        />
      );
    }
    case "fallback":
      return (
        <RunDivider
          kind="fallback"
          text={t("divider.fallback", { from: modelName(e.from), to: modelName(e.to) })}
        />
      );
  }
}

/** The query a retry adds after a failed load (it asks again past the cache). */
const retryQuery = (c: EntryContext, id: string, url: string) =>
  c.retried.has(id) ? `${url}${url.includes("?") ? "&" : "?"}retry=1` : url;

/** A message file's image as the thread loads it: inline, since the plain URL presigns as a download. */
const imageSrcOf = (c: EntryContext, id: string) =>
  retryQuery(c, id, fileDownloadUrl(c.orgId, id, { inline: true }));

/** A tool result's image (a `read` copy, an attachment route) as the thread loads it. */
const toolImageSrcOf = (c: EntryContext, id: string) =>
  retryQuery(c, id, attachmentDownloadUrl(c.orgId, id));

/** What a command ask on a row asks, in the page language (`chat.askRow.*`). */
function askRowText(a: CommandAskRow, t: ReturnType<typeof useTranslations<"chat">>): string {
  const { key, ...values } = a;
  return t(`askRow.${key}`, values);
}

/** A tool row as the thread draws it: its line range or background label, images, output size. */
function rowOf(
  r: TimelineTool,
  c: EntryContext,
  t: ReturnType<typeof useTranslations<"chat">>,
  tb: ReturnType<typeof useTranslations<"background">>,
): ToolRowData {
  const cb = c.cb;
  const taskId = r.background?.taskId;
  const base = r.lines
    ? { ...r.row, extra: t("toolLines", r.lines) }
    : r.background
      ? {
          ...r.row,
          extra: tb("inBackground"),
          ...(taskId && c.has.openTask
            ? {
                link: {
                  label: tb("openTask", { name: r.row.description ?? taskId }),
                  onOpen: () => cb.current.onOpenTask?.(taskId),
                },
              }
            : {}),
        }
      : r.ask !== undefined && r.row.extra === undefined
        ? { ...r.row, extra: askRowText(r.ask, t) }
        : r.row;
  // the images the call's result carried (shown to the agent): thumbnails on the row
  const withImages: ToolRowData =
    r.images !== undefined && r.images.length > 0
      ? {
          ...base,
          detail: {
            ...base.detail,
            images: r.images.map((m) => ({
              id: m.attachmentId,
              name: m.name,
              src: toolImageSrcOf(c, m.attachmentId),
            })),
          },
        }
      : base;
  const total = r.outputId ? c.sizes.get(r.outputId) : undefined;
  const out = withImages.detail?.output;
  if (r.outputId === null || out === undefined) return withImages;
  return {
    ...withImages,
    detail: {
      ...withImages.detail,
      partial: true,
      ...(total === undefined ? {} : { outputBytes: total, outputShownBytes: out.length }),
    },
  };
}

/**
 * One model step's tool calls (a rail step's row, spec §1.2–§1.3): one call as a single tool
 * line, a parallel burst as a tool group; their result images are navigable in one viewer.
 */
function ToolStep({
  tools,
  c,
  recent,
}: {
  tools: TimelineTool[];
  c: EntryContext;
  recent: boolean;
}): ReactNode {
  const t = useTranslations("chat");
  const tb = useTranslations("background");
  const toast = useToast();
  const openDownload = useOpenDownload();
  const [zoomId, setZoomId] = useState<string | null>(null);
  const cb = c.cb;
  const keyFor = (id: string | undefined) => JSON.stringify([c.orgId, c.conversationId, id]);
  const byRow = new Map(tools.map((tool) => [tool.row.id, tool]));
  const pictures = tools.flatMap((r) => r.images ?? []);
  const zoomIndex = pictures.findIndex((m) => m.attachmentId === zoomId);
  const shown = pictures[zoomIndex];
  return (
    <div
      // the step's calls for tests and e2e (the block's own attributes list all of its calls)
      data-tool-step-keys={tools.map((r) => r.toolKey).join(" ")}
      data-tool-step-status={tools.map((r) => r.row.status).join(" ")}
    >
      <ToolGroup
        inRail
        key={keyFor(tools[0]?.row.id)}
        recent={recent}
        commandPreviewFor={(id) => {
          const key = keyFor(id);
          return {
            manual: byRow.get(id)?.preview === "manual",
            choices: c.toolChoices.get(key),
            onChange: (patch) => c.setToolChoice(key, patch),
          };
        }}
        rows={tools.map((r) => rowOf(r, c, t, tb))}
        onViewAll={(rowId) => {
          const r = byRow.get(rowId);
          if (r) cb.current.onOpenOutput?.(r.callId);
        }}
        onCopy={(rowId) => {
          const text = byRow.get(rowId)?.row.detail?.output;
          if (text === undefined) return;
          navigator.clipboard?.writeText(text).then(
            () => toast.success(t("copied")),
            () => {},
          );
        }}
        onOpenImage={(rowId, i) => {
          const m = byRow.get(rowId)?.images?.[i];
          if (m) setZoomId(m.attachmentId);
        }}
        onImageError={c.onImageError}
      />
      {pictures.length > 0 ? (
        <ImageViewer
          open={zoomIndex >= 0}
          onOpenChange={(open) => {
            if (!open) setZoomId(null);
          }}
          images={pictures.map((m) => ({
            src: toolImageSrcOf(c, m.attachmentId),
            name: m.name,
            size: formatBytes(m.size),
          }))}
          index={Math.max(zoomIndex, 0)}
          onIndexChange={(i) => {
            const next = pictures[i];
            if (next) setZoomId(next.attachmentId);
          }}
          onDownload={(i) => {
            const p = pictures[i];
            if (p) openDownload(attachmentDownloadUrl(c.orgId, p.attachmentId));
          }}
          onOpenInNewTab={(i) => {
            const p = pictures[i];
            if (p) openDownload(attachmentDownloadUrl(c.orgId, p.attachmentId));
          }}
          {...(shown !== undefined && !c.retried.has(shown.attachmentId)
            ? { onRetry: () => c.onImageError(shown.attachmentId) }
            : {})}
        />
      ) : null}
    </div>
  );
}

// ── Process blocks (conversation process blocks spec §1.3, §4, §7) ──────────

type ToolChoices = NonNullable<
  ReturnType<NonNullable<ToolGroupProps["commandPreviewFor"]>>["choices"]
>;
/** The person's choices for one process block. */
type BlockUi = {
  /** Their open toggle, kept while the block's state is the one it was made in. */
  open?: { value: boolean; state: ProcessEntry["state"] };
  /** Show all steps instead of the live prefix or the completed block's recent steps. */
  all?: boolean;
  /** Their toggles of the rail's sections, by section key (a done item's starts closed). */
  sections?: Readonly<Record<string, boolean>>;
};

/** Steps a running, waiting, stopped or failed block draws before its fold row (spec §1.3). */
const LIVE_STEPS = 4;
/** How often at most the running head announces a new step (spec §7, accessibility). */
const ANNOUNCE_MS = 3000;
/**
 * While the current call still streams its input, its visible label (path, description) follows
 * sooner; what is announced (the live region) keeps {@link ANNOUNCE_MS}.
 */
const STREAM_ANNOUNCE_MS = 300;

type Extra = Extract<ProcessStep, { kind: "network-facts" | "card" }>;

/** The kind icon of a tool row whose info is not read yet (the tools read is on its way). */
const ROW_KIND_ICON: Record<ToolRowData["kind"], IconName> = {
  command: "terminal",
  read: "file-text",
  edit: "square-pen",
  search: "search",
  connector: "connector",
  meta: "extension",
  task: "agent",
  tool: "extension",
  question: "extension",
};

type Kind = ProcessBlockProps["kinds"][number];

/** A tool's mark (`ToolInfo.icon`, spec §2): a named icon, or its catalog item's icon. */
function toolKind(
  info: ToolInfo | undefined,
  rowKind: ToolRowData["kind"],
  orgId: string,
  label: (name: IconName) => string,
  locale: "zh" | "en",
): Kind {
  const icon = info?.icon;
  if (icon?.kind === "catalog") {
    const src = info?.source;
    return {
      key: `catalog:${icon.itemId}`,
      icon: { src: orgIconUrl(orgId, icon.itemId) },
      label:
        src?.kind === "extension"
          ? src.displayName[locale]
          : src?.kind === "connector"
            ? src.name
            : (info?.title ?? info?.key ?? icon.itemId),
    };
  }
  const name: IconName = icon?.kind === "name" ? icon.name : ROW_KIND_ICON[rowKind];
  return { key: name, icon: { name }, label: label(name) };
}

/** A live call: running, pending, or still streaming its input. */
const isLiveRow = (r: ToolRowData) =>
  r.status === "running" || r.status === "pending" || r.status === "streaming";

/**
 * A call as the running head names it (spec §1.3): a command by its description when it has one
 * (the words the model gave it, never the raw command line), else by the tool and its first line.
 */
const stepLabel = (r: ToolRowData): string => {
  if (r.kind === "command" && r.description) return r.description;
  return [r.name, r.keyArg?.split("\n")[0]].filter(Boolean).join(" ");
};

/**
 * A value that follows `value` at most every `ms`: the first change shows at once, later ones
 * wait out the interval since the last shown change. The running head's step label, so the live
 * region does not chatter (spec §7).
 */
function useThrottled<T>(value: T, ms: number): T {
  const [shown, setShown] = useState(value);
  // 0: no change shown yet, so the first one is not held back
  const last = useRef(0);
  useEffect(() => {
    if (Object.is(value, shown)) return;
    const show = () => {
      last.current = Date.now();
      setShown(value);
    };
    const wait = last.current + ms - Date.now();
    if (wait <= 0) {
      show();
      return;
    }
    const id = setTimeout(show, wait);
    return () => clearTimeout(id);
  }, [value, shown, ms]);
  return shown;
}

/**
 * The head's pinned summary (spec §1.3: "Todos 4/4"): the first pinned card's title (its
 * contribution's) and badge. The badge is its view's in the query cache when the card has been
 * drawn, else the one the tool recorded on its result (`card.badge`), so a finished run read
 * after a reload shows it without reading every old card; with neither, nothing.
 */
function usePinnedSummary(
  orgId: string,
  conversationId: string,
  card: Extract<TimelineEntry, { kind: "card" }> | undefined,
): { title: string; badge?: string } | undefined {
  const locale = uiLocale(useLocale());
  const { items } = useSlotContributions(
    orgId,
    "conversation.tool-result.card",
    card !== undefined,
  );
  const q = uiViewQuery(
    orgId,
    {
      plugin: card?.plugin ?? "",
      id: card?.view ?? "",
      card: {
        callId: card?.callId ?? "",
        ...(card?.cardKey !== undefined ? { key: card.cardKey } : {}),
      },
    },
    { conversationId, locale },
  );
  const view = useQuery({ ...q, enabled: false }).data;
  if (card === undefined) return undefined;
  const c = items.find((x) => x.plugin === card.plugin && x.id === card.view);
  if (c === undefined) return undefined;
  if (view === undefined)
    return card.badge === undefined ? undefined : { title: c.title[locale], badge: card.badge };
  const badge = view.badge ?? card.badge;
  return { title: c.title[locale], ...(badge !== undefined ? { badge } : {}) };
}

/**
 * A run's process as one block (spec §1.3): open while running or waiting (its first four
 * steps and a count of remaining steps), closed once finished, open on its last steps when
 * stopped or failed; a person's toggle holds until the block's state changes. The pinned cards sit
 * under the head while the run goes; finished, the first one's title and badge join the summary.
 */
function ProcessView({ b, c }: { b: ProcessEntry; c: EntryContext }): ReactNode {
  const t = useTranslations("chat");
  const locale = useLocale() === "zh" ? "zh" : "en";
  const live = b.state === "running" || b.state === "waiting";
  // the run's working clock (its latest block only): ticks while the run works, stops at a wait
  const now = useNow(live && b.clock?.resumedAt != null ? 1000 : 0);
  const ui = c.blockUi.get(b.key);
  // The fold button has focus inside the rail too, even though it has no row key.
  const [focused, setFocused] = useState<string | null>();

  const open =
    ui?.open !== undefined && ui.open.state === b.state
      ? ui.open.value
      : b.state !== "finished" || focused !== undefined;
  const cb = c.cb;
  const { renderCard } = cb.current;

  const { items, byCall } = useMemo(() => railItems(b, c.reasoningOf), [b, c.reasoningOf]);
  const kindLabel = (name: IconName) =>
    (
      ({
        terminal: t("process.kind.terminal"),
        "file-text": t("process.kind.file-text"),
        "square-pen": t("process.kind.square-pen"),
        search: t("process.kind.search"),
        globe: t("process.kind.globe"),
        skills: t("process.kind.skills"),
        agent: t("process.kind.agent"),
        "list-checks": t("process.kind.list-checks"),
        connector: t("process.kind.connector"),
      }) as Partial<Record<IconName, string>>
    )[name] ?? t("process.kind.extension");
  const kindOf = (r: TimelineTool) =>
    toolKind(c.info.get(r.toolKey), r.row.kind, c.orgId, kindLabel, locale);

  // the head: kinds in first-use order, counts, the latest step's label
  const kinds: Kind[] = [];
  const seen = new Set<string>();
  const addKind = (k: Kind) => {
    if (seen.has(k.key)) return;
    seen.add(k.key);
    kinds.push(k);
  };
  let thoughts = 0;
  let tools = 0;
  let errors = 0;
  let current: string | null = null;
  let currentStreaming = false;
  let waitingWords: string | null = null;
  for (const it of items) {
    if (it.kind === "thinking") {
      thoughts++;
      addKind({ key: "thinking", icon: { name: "lightbulb" }, label: t("process.kind.thinking") });
      current = t("process.thinking");
      currentStreaming = false;
    } else if (it.kind === "tool") {
      for (const tool of it.tools) {
        const r = tool.row;
        tools++;
        if (r.status === "failed") errors++;
        addKind(kindOf(tool));
        current = stepLabel(r);
        currentStreaming = r.status === "streaming";
        if (isLiveRow(r) && r.waiting !== undefined)
          waitingWords ??= waitingText(r.waiting, r.waitingFor, locale);
      }
      // several commands running side by side: the first one's words and how many more
      const liveCommands = it.tools.filter((x) => x.row.kind === "command" && isLiveRow(x.row));
      const first = liveCommands[0];
      if (first !== undefined && liveCommands.length > 1) {
        current = t("process.moreCommands", {
          first: stepLabel(first.row),
          n: liveCommands.length,
          more: liveCommands.length - 1,
        });
        currentStreaming = liveCommands.some((x) => x.row.status === "streaming");
      }
    } else if (it.kind === "subagent") {
      const r = it.row.row;
      tools++;
      if (r.status === "failed") errors++;
      addKind({ key: "agent", icon: { name: "agent" }, label: t("process.kind.agent") });
      current = `${t("process.subagent")} ${r.description}`;
      currentStreaming = false;
      if (r.status === "waiting")
        waitingWords ??= waitingText(r.waiting ?? "approval", undefined, locale);
    }
  }
  const label = useThrottled(current, currentStreaming ? STREAM_ANNOUNCE_MS : ANNOUNCE_MS);
  const announced = useThrottled(current, ANNOUNCE_MS);
  const pinnedSummary = usePinnedSummary(c.orgId, c.conversationId, b.pinned[0]);

  // Keep a stable live prefix while the head reports current work. Completed blocks
  // open on recent steps, so a failure or stop remains easy to find.
  const foldedSteps = Math.max(0, items.length - LIVE_STEPS);
  const from = ui?.all || live ? 0 : foldedSteps;
  const until = ui?.all || !live ? items.length : LIVE_STEPS;
  const held = focused == null ? -1 : items.findIndex((item) => item.key === focused);
  const sections = useMemo(() => sectionRail(items, b.taskLists), [items, b.taskLists]);

  // a step's kind icon, live or not: the head spins, a live row says its state in words (§1.3)
  const stepIcon = (it: RailItem): RailStepProps["icon"] => {
    switch (it.kind) {
      case "thinking":
        return { name: "lightbulb" };
      case "narration":
        return "dot";
      case "tool":
        return it.tools[0] !== undefined ? kindOf(it.tools[0]).icon : { name: "extension" };
      case "subagent":
        return { name: "agent" };
      case "note":
        return { name: it.step.note === "compacted" ? "archive" : "refresh" };
      case "decided": {
        if (it.e.kind === "subagent-wait") return { name: "agent" };
        const callId = it.e.kind === "device-code" ? it.e.callId : it.e.item.callId;
        const call = byCall.get(callId)?.tools.find((x) => x.callId === callId);
        return call !== undefined ? kindOf(call).icon : { name: "check" };
      }
      case "extra":
        return { name: it.extra.kind === "card" ? "extension" : "globe" };
    }
  };

  /** The call a folded device code came from (its status says whether the code was used). */
  const callOf = (e: Extract<RailItem, { kind: "decided" }>["e"]) =>
    e.kind === "device-code"
      ? byCall.get(e.callId)?.tools.find((x) => x.callId === e.callId)
      : undefined;

  const extra = (x: Extra): ReactNode =>
    x.kind === "card" ? (
      (renderCard?.(x) ?? null)
    ) : (
      <NetworkFacts orgId={c.orgId} conversationId={c.conversationId} hosts={x.hosts} />
    );

  const recentTools = new Set(items.slice(-LIVE_STEPS).map((item) => item.key));
  const stepBody = (it: RailItem): ReactNode => {
    switch (it.kind) {
      case "thinking":
        return <ThinkingRow seconds={it.e.seconds} text={it.e.text} live={it.e.live} inRail />;
      case "narration":
        return <RailText>{it.text}</RailText>;
      case "tool":
        return (
          <>
            <ToolStep
              recent={recentTools.has(it.key) && !it.extras.length}
              tools={it.tools}
              c={c}
            />
            {it.extras.map((x) => (
              <Fragment key={x.key}>{extra(x)}</Fragment>
            ))}
          </>
        );
      case "subagent":
        return <SubagentStep row={it.row} c={c} />;
      case "note":
        return <DividerView e={{ kind: "divider", key: it.key, ...it.step.divider }} c={c} />;
      case "decided":
        return <DecidedStep e={it.e} c={c} call={callOf(it.e)} />;
      case "extra":
        return extra(it.extra);
    }
  };

  // the rail's rows: each section's header (when it ran under a task list item) and, while the
  // section is open, its visible steps plus any row still holding focus
  const rows: RailRow[] = [];
  for (const sec of sections) {
    const end = sec.start + sec.items.length;
    const hasFocus = held >= sec.start && held < end;
    if ((end <= from || sec.start >= until) && !hasFocus && sec.key !== focused) continue;
    const task = sec.task;
    const secOpen = task === null || (ui?.sections?.[sec.key] ?? (hasFocus || !task.done));
    if (task !== null) {
      const steps = sec.items.length;
      rows.push({
        key: sec.key,
        render: () => (
          <RailSection
            title={task.label}
            done={task.done}
            steps={steps}
            open={secOpen}
            onToggle={() =>
              c.setBlockUi(b.key, (u) => ({
                ...u,
                sections: { ...u.sections, [sec.key]: !secOpen },
              }))
            }
          />
        ),
      });
    }
    if (!secOpen) continue;
    for (const [index, it] of sec.items.entries()) {
      // History prepends and run completion must not evict a focused row.
      const position = sec.start + index;
      if ((position < from || position >= until) && position !== held) continue;
      rows.push({
        key: it.key,
        render: () => <RailStep icon={stepIcon(it)}>{stepBody(it)}</RailStep>,
      });
    }
  }

  const toggle = () =>
    c.setBlockUi(b.key, (u) => ({ ...u, open: { value: !open, state: b.state } }));
  const pinned =
    live && b.pinned.length > 0 ? (
      <Stack gap={8}>
        {b.pinned.map((p) => (
          <Fragment key={p.key}>{renderCard?.(p) ?? null}</Fragment>
        ))}
      </Stack>
    ) : undefined;

  return (
    <ProcessBlock
      state={b.state}
      {...(label !== null ? { current: label } : {})}
      {...(announced !== null ? { announce: announced } : {})}
      {...(b.state === "waiting" ? { waiting: waitingWords ?? t("process.waiting") } : {})}
      elapsedMs={live ? clockMs(b.clock, now) : b.durationMs}
      summary={{
        thoughts,
        tools,
        errors,
        ...(pinnedSummary !== undefined ? { pinned: pinnedSummary } : {}),
      }}
      kinds={kinds.slice(0, MAX_PROCESS_CHIPS)}
      open={open}
      onToggle={toggle}
      foldedSteps={foldedSteps}
      allStepsOpen={ui?.all === true}
      onRailFocusChange={setFocused}
      onToggleSteps={() => c.setBlockUi(b.key, (u) => ({ ...u, all: !u.all }))}
      {...(pinned !== undefined ? { pinned } : {})}
      backgroundRunning={b.backgroundRunning}
      rows={rows}
      planning={b.planning === true}
    />
  );
}

const noop = () => {};

/**
 * A planning block of its own (spec §1.3): a message only this view knows of (sent, not logged,
 * no run yet) gets the block's head and the planning row right away, after its bubble; the logged
 * run's block takes over at the same place.
 */
export function PlanningBlock(): ReactNode {
  return (
    <ProcessBlock
      state="running"
      elapsedMs={null}
      summary={{ thoughts: 0, tools: 0, errors: 0 }}
      kinds={[]}
      open
      onToggle={noop}
      rows={[]}
      planning
    />
  );
}

/**
 * A single synchronous sub-agent in the rail (spec §10.3): one tool line, "Sub-agent · <task> ·
 * N tools", whose link opens it in the agent panel.
 */
function SubagentStep({ row, c }: { row: TimelineSubagent; c: EntryContext }): ReactNode {
  const t = useTranslations("chat");
  const r = row.row;
  const cb = c.cb;
  // A call refused before any dispatch keeps its call key as id: no agent to open.
  const openable = r.openable !== false && !isCallKey(r.id);
  const onOpen = !openable
    ? undefined
    : c.has.openSubagent
      ? () => cb.current.onOpenSubagent?.(r.id)
      : c.has.openAgent
        ? () => cb.current.onOpenAgent?.(r.id)
        : undefined;
  const status: ToolRowData["status"] =
    r.status === "running" || r.status === "waiting"
      ? "running"
      : r.status === "queued"
        ? "pending"
        : r.status === "failed"
          ? "failed"
          : r.status === "aborted"
            ? "cancelled"
            : "done";
  const line: ToolRowData = {
    id: r.id,
    kind: "task",
    name: t("process.subagent"),
    keyArg: r.description,
    extra: t("process.subagentTools", { n: r.toolCalls }),
    status,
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
function DecidedStep({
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
    case "device-code":
      return (
        <DeviceCodeCard
          url={e.url}
          code={e.code}
          ended={call?.row.status === "done" ? "used" : "expired"}
        />
      );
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

/**
 * Adjacent handoffs and reveals (spec §4, must see, non-blocking), where their calls ended the
 * process block: the handoffs as one list (a link opens its page; a connector's connection starts
 * here, as its connect card does), then what a call shows the run's person once.
 */
function PendingView({ e, c }: { e: PendingEntry; c: EntryContext }): ReactNode {
  const t = useTranslations("chat.handoff");
  const { connect, busy } = useConnectConnector(c.orgId);
  const actions: PendingAction[] = [];
  const reveals: Extract<TimelineEntry, { kind: "reveal" }>[] = [];
  for (const it of e.items) {
    if (it.kind === "reveal") {
      reveals.push(it);
      continue;
    }
    const target = it.target;
    actions.push(
      target.type === "link"
        ? {
            key: it.key,
            icon: { name: "external-link" },
            title: it.title,
            description: t("linkBody"),
            action: { label: t("open"), href: target.url },
          }
        : {
            key: it.key,
            icon: { name: "connector" },
            title: it.title,
            description: t("connectBody"),
            action: {
              label: t("connect"),
              onClick: () => void connect(target.connectorId),
              busy: busy === target.connectorId,
            },
          },
    );
  }
  return (
    <Stack gap={8}>
      <PendingActions items={actions} />
      {reveals.map((r) => (
        <RevealEntry key={r.key} orgId={c.orgId} conversationId={c.conversationId} entry={r} />
      ))}
    </Stack>
  );
}

/**
 * What a call's result shows its run's person once (the initial password, the invitation link),
 * read by call. Anyone else sees nothing: the kernel refuses them anyway.
 */
export function RevealEntry({
  orgId,
  conversationId,
  entry,
}: {
  orgId: string;
  conversationId: string;
  entry: Extract<TimelineEntry, { kind: "reveal" }>;
}): ReactNode {
  const { me } = useSession();
  if (entry.starterAccountId !== me.account.id) return null;
  const call = { conversationId, runId: entry.runId, callId: entry.callId };
  return entry.reveal === "initial_password" ? (
    <InitialPasswordReveal orgId={orgId} call={call} />
  ) : (
    <InvitationLinkReveal orgId={orgId} call={call} />
  );
}

/**
 * A sub-agent's delivery in its parent (agent map spec §4.5): one notice line ("Scan docs handed
 * back a report"); its text (the report, the note, a finish's reply or error) opens under it, and
 * a delivery without text opens the agent in the map.
 */
function DeliveryRow({
  e,
  onOpen,
}: {
  e: Extract<TimelineEntry, { kind: "delivery" }>;
  onOpen: ((id: string) => void) | undefined;
}): ReactNode {
  const t = useTranslations("chat.delivery");
  const [open, setOpen] = useState(false);
  const text = t(e.delivery === "finished" ? (e.status ?? "completed") : e.delivery, {
    name: e.name,
  });
  if (e.text === "") {
    return (
      <RunDivider
        kind="notice"
        text={text}
        {...(onOpen ? { action: { onClick: () => onOpen(e.subagentId) } } : {})}
      />
    );
  }
  return (
    <RunDivider
      kind="notice"
      text={text}
      action={{
        label: t(open ? "hide" : "show"),
        expanded: open,
        onClick: () => setOpen((o) => !o),
      }}
    >
      {open ? <Prose markdown={e.text} streaming={false} /> : undefined}
    </RunDivider>
  );
}
