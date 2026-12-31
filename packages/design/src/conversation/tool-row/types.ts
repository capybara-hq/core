import { type Ref, useState } from "react";
import type { DiffBlockLive, DiffData } from "../diff-block";
import type {
  ToolAutoGranted,
  ToolGuard,
  ToolKind,
  ToolNotice,
  ToolStatus,
  ToolStreamProgress,
  ToolWaiting,
} from "../tool-copy";

export type ToolRowData = {
  id: string;
  kind: ToolKind;
  /**
   * The bold name (§6.16.9): a builtin's tool name as is ("Bash", "Read"), or the connector's /
   * plugin's display name ("Acme Tickets") of a connector or extension tool.
   */
  name: string;
  /** The local tool name of a connector or extension tool, shown in brackets after the name. */
  tool?: string;
  /** The declared title, shown as the row's tooltip (never in the brackets). */
  tooltip?: string;
  /** The key argument preview (first line, cut at {@link KEY_ARG_MAX} with "…"). */
  keyArg?: string;
  /**
   * The key argument is a guess the input has not confirmed yet (a streaming `Write` whose
   * content came before its path): the preview carries the muted `tool.keyArgGuess` prefix (§6.16.9).
   */
  keyArgGuess?: boolean;
  /** Extra information after " · " ("42 items", "lines 1–120"). */
  extra?: string;
  /** A shell row's `description` from the model, shown instead of the key argument. */
  description?: string;
  /** `streaming`: the model is still writing the input (§6.16.9); nothing runs yet. */
  status: ToolStatus;
  /** A streaming call's progress: lines when the input view counts them, and the size. */
  progress?: ToolStreamProgress;
  /**
   * The live call waits for a person (a pending approval, question or connection): the row shows
   * the waiting word instead of the spinner and the timer (§6.16.9). Ignored once it ends.
   */
  waiting?: ToolWaiting;
  /**
   * Who the call waits for when that is not the viewer: a member's name, or a role ("Admin") for
   * an approval escalated by role; absent = the viewer ("Waiting for your approval").
   */
  waitingFor?: string;
  startedAt?: number;
  durationMs?: number;
  /**
   * A finished command's exit code: the row names it only when it is not zero (in `fail`, after
   * the label); the expanded detail always shows it, under the command (§6.16.9).
   */
  exitCode?: number;
  /** Lines added / removed by an edit ("+a −b"). */
  added?: number;
  removed?: number;
  /**
   * A done call a guard refused (the read-before-write check): the row adds the neutral word
   * "Blocked: read the file again first" in `muted` (§6.16.9).
   */
  guard?: ToolGuard;
  /**
   * A done call with a protocol notice: the row adds the neutral word in `muted` (§6.16.9),
   * `tool.notice.not_loaded` ("Load the tool first": the tool was not loaded) or
   * `tool.notice.reconciling` ("Confirming whether it started": a background start the kernel
   * sent but has not confirmed yet).
   */
  notice?: ToolNotice;
  /**
   * A command the command review admitted to run outside the OS sandbox (a per-call escalation):
   * a done or failed row adds the neutral word "Ran outside the sandbox" (`tool.outsideSandbox`)
   * in `muted` (§6.16.9).
   */
  outsideSandbox?: boolean;
  /**
   * A boundary crossing Auto granted by itself (`tool_result.review.decisionSource:
   * "full-access"` with a `crossing`): a done or failed row adds the neutral words "Approved
   * automatically: <kind>" (`tool.autoGranted`) in `muted` (§6.16.9).
   */
  autoGranted?: ToolAutoGranted;
  /**
   * The port of a `loopback-port` crossing: the row says "Allowed access to local port <port>
   * automatically (this conversation, 24 hours)" (`tool.autoGranted.loopback`), or, with
   * `approvedBy: "review-model"`, that the review model allowed it (`tool.autoGranted.loopbackReview`)
   * in place of the separate approved-by words.
   */
  autoGrantedPort?: number;
  /**
   * Who approved the call without asking the person (`tool_ask_decided`): "auto" (the Auto profile)
   * or "review-model" (Approve for me). A done or failed row adds the neutral words "Approved
   * automatically" / "Approved by the review model" (`tool.approvedBy.*`) in `muted` (§6.16.9).
   */
  approvedBy?: "auto" | "review-model";
  /** The error; its first line is shown after the error dot. */
  error?: string;
  /** The extension whose policy hook denied the call. */
  blockedBy?: string;
  /**
   * A link at the row's end (§6.16.9): a background `Bash` call's task,
   * "View output of …", which opens the task's output on the right. The row's toggle and the link
   * are two buttons side by side.
   */
  link?: { label: string; onOpen(): void };
  detail?: {
    input?: [string, string][];
    command?: string;
    /** Source offset of the first character in a bounded live command. */
    commandStart?: number;
    /** The output, or a prefix of it when `outputBytes` is larger. */
    output?: string;
    /** Validated display slices of a complete command result. Copy always reads `output`. */
    commandOutput?: { notice?: string; body: string };
    /** An archive exists even when its size is unknown or the notice exceeds the result. */
    partial?: boolean;
    /** Size of the whole output (the archive), when `output` may be a prefix. */
    outputBytes?: number;
    /** Size of the prefix shown; defaults to the UTF-8 size of `output`. */
    outputShownBytes?: number;
    /** The full error text of a failure (shown in the output box). */
    errorText?: string;
    diff?: DiffData;
    /**
     * The live forms of a streaming call's diff (§6.16.10): read while the call is live (streaming,
     * then pending or running without the caret); once it ended, a diff with them is not drawn
     * (the detail falls back to its inputs and output).
     */
    live?: DiffBlockLive;
    /**
     * Images the call's result carried (shown to the agent): thumbnails under the output, each
     * opening `onOpenImage` with its index.
     */
    images?: ToolRowImage[];
    /**
     * A question row's answers (kind `question`, §6.16.9): its only detail, the questions and the
     * answers in plain text. A question row never shows its input or output.
     */
    answers?: ToolAnswers;
  };
};

/**
 * The questions of an ended question call and how they were answered (§6.16.9): each question,
 * then its answer as the person gave it (the chosen option labels, the Other text), or the word for
 * no answer: "Skipped" when a message was sent instead, else "Not answered".
 */
export type ToolAnswers = {
  /** `skipped`: the person sent a message instead; `none`: expired, cancelled or ended. */
  outcome: "answered" | "skipped" | "none";
  /** Each question with its answer; `null`: this question has none (the outcome's word). */
  pairs: { question: string; answer: string | null }[];
};

/** One image of a call's result on its row: a thumbnail source (http(s) or same-origin path). */
export type ToolRowImage = { id: string; name: string; src: string };

export type CommandChoices = Partial<Record<"open" | "command" | "output", boolean>>;

export type CommandPreview = {
  /** Unknown metadata and special results require a manual open, even during streaming. */
  manual?: boolean;
  choices?: CommandChoices | undefined;
  onChange?: ((patch: CommandChoices) => void) | undefined;
};

export type ToolRowProps = {
  ref?: Ref<HTMLButtonElement> | undefined;
  commandPreview?: CommandPreview | undefined;
  row: ToolRowData;
  /**
   * Controlled open state; uncontrolled when omitted: open while the detail is live until the
   * person toggles it (§6.16.9 "Opens by itself").
   */
  open?: boolean;
  /** Uncontrolled: open at first, as if the person had opened it. */
  defaultOpen?: boolean;
  onToggle?(): void;
  onViewAll?(): void;
  onCopy?(): void;
  /** A result image's thumbnail was clicked (its index in `detail.images`). */
  onOpenImage?(index: number): void;
  onImageError?(id: string): void;
  /** The clock for the running elapsed time (the caller re-renders each second). */
  now?: number;
};

export const utf8 = (s: string) => new TextEncoder().encode(s).length;

export function partialOutput(d: NonNullable<ToolRowData["detail"]>): boolean {
  return (
    d.partial ||
    (d.outputBytes !== undefined && d.outputBytes > (d.outputShownBytes ?? utf8(d.output ?? "")))
  );
}

/** The model is still writing the call's input (§6.16.9). */
export const isStreaming = (row: ToolRowData): boolean => row.status === "streaming";

/** The call is live: streaming, pending or running (a waiting call is live too). */
export const isLive = (row: ToolRowData): boolean =>
  row.status === "running" || row.status === "pending" || row.status === "streaming";

/** The live call waits for a person (§6.16.9): no spinner, no timer, the waiting word. */
export const isWaiting = (row: ToolRowData): boolean =>
  isLive(row) && !isStreaming(row) && row.waiting !== undefined;

export function hasDetail(row: ToolRowData): boolean {
  const d = row.detail;
  // a question row (§6.16.9): its card is the question, so it has no detail while it waits; once
  // ended, the answers (or a failed call's error)
  if (row.kind === "question")
    return (
      d !== undefined &&
      (d.answers !== undefined || (row.status === "failed" && d.errorText !== undefined))
    );
  return (
    d !== undefined &&
    (d.input !== undefined ||
      d.command !== undefined ||
      d.output !== undefined ||
      d.errorText !== undefined ||
      d.diff !== undefined ||
      (d.images !== undefined && d.images.length > 0))
  );
}

/**
 * The row's detail is live and opens by itself (§6.16.9 "Opens by itself"): the call is streaming
 * its input, or it is live (pending, waiting, running) with a live diff or a growing output, or it
 * streamed in this view and is still live (`streamed`), so it never folds between its streaming and
 * its logged form.
 */
export function isDetailLive(row: ToolRowData, streamed = false): boolean {
  if (!hasDetail(row)) return false;
  if (isStreaming(row)) return true;
  if (!isLive(row)) return false;
  return streamed || row.detail?.live !== undefined || row.detail?.output !== undefined;
}

/**
 * A reader's saved or local choice wins over the rail default. Other rows follow live detail.
 * `streamed` remembers that the row streamed in this view.
 */
export function useRowOpen(
  row: ToolRowData | undefined,
  {
    initial,
    automatic,
    choice,
  }: {
    initial?: boolean;
    automatic?: boolean | undefined;
    choice?: boolean | undefined;
  },
): {
  open: boolean;
  /** Flips the open state as the person sees it. */
  toggle(): void;
} {
  const [own, setOwn] = useState<boolean | null>(initial ? true : null);
  const streaming = row !== undefined && isStreaming(row);
  const [streamed, setStreamed] = useState(streaming);
  if (streaming && !streamed) setStreamed(true);
  const open = choice ?? own ?? automatic ?? (row !== undefined && isDetailLive(row, streamed));
  return { open, toggle: () => setOwn(!open) };
}

/** Never promote the input map, a special result or an archived prefix into a preview. */
export function plainCommand(row: ToolRowData): boolean {
  const d = row.detail;
  return (
    row.kind === "command" &&
    (row.status === "done" || isLive(row)) &&
    !!d?.command?.trim() &&
    !row.waiting &&
    !row.error &&
    !row.blockedBy &&
    !row.notice &&
    !row.guard &&
    !row.link &&
    !row.exitCode &&
    row.added === undefined &&
    row.removed === undefined &&
    !row.approvedBy &&
    !row.autoGranted &&
    !row.outsideSandbox &&
    !d.errorText &&
    !d.diff &&
    !d.live &&
    !d.images &&
    !d.answers &&
    !partialOutput(d)
  );
}
