import type { AvatarValue, ToolGroupProps } from "@capybara-hq/design";
import type { ReactNode, RefCallback } from "react";
import type { ModelRef, ToolInfo } from "../../../lib/conversations";
import type { ModelConfigViewer } from "../../../lib/model-config";
import type { PeopleMap } from "../../../lib/people";
import type { ProcessEntry, ProcessStep, ThreadEntry } from "../../../lib/process";
import type { CompactionProgress } from "../../../lib/stream";
import type { FailedRun, TimelineEntry } from "../../../lib/timeline";
import { attachmentDownloadUrl, fileDownloadUrl } from "../../../lib/uploads";
import type { QuestionPanel } from "../../QuestionCard";

/** The people map of a thread given none (a record without a log read). */
export const NO_PEOPLE: PeopleMap = {};

export const modelName = (m: ModelRef | null) => (m === null ? "—" : m.model);

export type ThreadProps = {
  orgId: string;
  conversationId: string;
  localName?: string | undefined;
  localAvatar?: AvatarValue | undefined;
  localPlace?: string | undefined;
  localTargetKey?: string | undefined;
  localProjectPath?: string | undefined;
  /** The timeline after `groupProcess` (lib/process.ts): a run's process is one `process` entry. */
  entries: ThreadEntry[];
  read?: { seq: number; ref: RefCallback<HTMLDivElement> } | undefined;
  latestPrompt?: { key: string; rowKey: string };
  info: ReadonlyMap<string, ToolInfo>;
  reasoningOf(m: ModelRef): boolean | undefined;
  /** Retry on the failed run row (the last failure only, while no run is going). */
  onRetry?(d: FailedRun): void;
  /**
   * The main thread's run rows link out (spec §6.16.23): View trajectory for the roles the kernel
   * lets read the trajectory (the agent's owner decides for members), Configure model services for
   * super admins. Absent (a sub-agent's record), the rows link nowhere. `trajectory: false` (a
   * sub-agent conversation, whose trajectory the kernel gates on the parent's agent) drops View
   * trajectory.
   */
  runLinks?: { agentOwnerId: string | undefined; trajectory?: boolean; deviceId?: string | null };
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
export type EntryCallbacks = {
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

export type ToolChoices = NonNullable<
  ReturnType<NonNullable<ToolGroupProps["commandPreviewFor"]>>["choices"]
>;

/** The person's choices for one process block. */
export type BlockUi = {
  /** Their open toggle, kept while the block's state is the one it was made in. */
  open?: { value: boolean; state: ProcessEntry["state"] };
  /** Show all steps instead of the live prefix or the completed block's recent steps. */
  all?: boolean;
  /** Their toggles of the rail's sections, by section key (a done item's starts closed). */
  sections?: Readonly<Record<string, boolean>>;
};

/** What every entry reads besides itself; a new object only when one of these changes. */
export type EntryContext = {
  orgId: string;
  conversationId: string;
  localName?: string | undefined;
  localAvatar?: AvatarValue | undefined;
  localPlace?: string | undefined;
  localTargetKey?: string | undefined;
  localProjectPath?: string | undefined;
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
  lastConnection: string | undefined;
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
  links: {
    deviceId: string | null;
    trajectory: boolean;
    configureModels: ModelConfigViewer | null;
  };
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

/**
 * Two passes' blocks (or pending lists) that draw the same: the same steps and pinned cards. The
 * timeline's entries are reused between passes; the steps `groupProcess` wraps are compared by
 * what they hold.
 */
export function sameBlock(a: ThreadEntry, b: ThreadEntry): boolean {
  if (a.kind === "pending" && b.kind === "pending") {
    return (
      a.key === b.key &&
      a.items.length === b.items.length &&
      a.items.every((x, i) => x === b.items[i])
    );
  }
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

export function sameStep(x: ProcessStep, y: ProcessStep | undefined): boolean {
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
export const clockMs = (clock: ProcessEntry["clock"], now: number): number | null => {
  if (clock === null) return null;
  const liveDelta = clock.resumedAt === null ? 0 : Math.max(0, now - clock.resumedAt);
  return clock.workedMs + liveDelta;
};

export const hasCards = (b: ProcessEntry) =>
  b.pinned.length > 0 || b.steps.some((s) => s.kind === "card");

/** The query a retry adds after a failed load (it asks again past the cache). */
export function retryQuery(c: EntryContext, id: string, url: string): string {
  if (!c.retried.has(id)) return url;
  const sep = url.includes("?") ? "&" : "?";
  return `${url}${sep}retry=1`;
}

/** A message file's image as the thread loads it: inline, since the plain URL presigns as a download. */
export const imageSrcOf = (c: EntryContext, id: string) =>
  retryQuery(c, id, fileDownloadUrl(c.orgId, id, { inline: true }));

/** A tool result's image (a `read` copy, an attachment route) as the thread loads it. */
export const toolImageSrcOf = (c: EntryContext, id: string) =>
  retryQuery(c, id, attachmentDownloadUrl(c.orgId, id));
