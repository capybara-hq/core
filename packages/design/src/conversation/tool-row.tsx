import { type JSX, type ReactNode, type Ref, useCallback, useId, useRef, useState } from "react";
import { formatBytes, isSafeAttachmentHref } from "../display/attachments";
import { DetailViewport } from "../display/detail-viewport";
import { formatDuration } from "../display/duration";
import { Icon } from "../icons/icon";
import { useDesignLocale, useDesignT } from "../provider";
import { useClock } from "./clock";
import { DiffBlock, type DiffBlockLive, type DiffData } from "./diff-block";
import { Spinner } from "./prose";
import { resultFacts, ToolResultFacts } from "./result-facts";
import {
  fillCopy,
  streamProgressText,
  type ToolAutoGranted,
  type ToolGuard,
  type ToolKind,
  type ToolNotice,
  type ToolStatus,
  type ToolStreamProgress,
  type ToolWaiting,
  waitingText,
} from "./tool-copy";

export type ToolRowData = {
  id: string;
  kind: ToolKind;
  /**
   * The bold name (§6.16.9): a builtin's tool name as is ("Bash", "Read"), or the connector's /
   * plugin's display name ("Acme 工单") of a connector or extension tool.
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
  /** Extra information after " · " ("42 条", "第 1–120 行"). */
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
   * Who the call waits for when that is not the viewer: a member's name, or a role ("管理员") for
   * an approval escalated by role; absent = the viewer ("等待你批准").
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
   * "已拦下：需先重新读取" / "Blocked: read the file again first" in `muted` (§6.16.9).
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
   * A link at the row's end (§6.16.9): a background `Bash` call's task, "查看「…」的输出" /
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

const utf8 = (s: string) => new TextEncoder().encode(s).length;

/** The key argument preview's length before it is cut with "…". */
export const KEY_ARG_MAX = 80;

/** The key argument as the row previews it: its first line, at most {@link KEY_ARG_MAX} characters. */
export function keyArgPreview(s: string): string {
  const nl = s.indexOf("\n");
  const first = nl < 0 ? s : s.slice(0, nl);
  // a long line is cut before it is split into code points (a streaming command can be 512 KB)
  const chars = [...first.slice(0, 2 * KEY_ARG_MAX + 1)];
  if (chars.length > KEY_ARG_MAX) return `${chars.slice(0, KEY_ARG_MAX).join("")}…`;
  return nl >= 0 ? `${first}…` : first;
}

/**
 * "**name [tool]** preview · extra" plus the error dot and the error's first line, one line with
 * an ellipsis (§6.16.9). The
 * status words are {@link ToolMeta}, drawn after it.
 */
export function ToolLabel({ row }: { row: ToolRowData }): JSX.Element {
  const t = useDesignT();
  const preview =
    row.kind === "command" && row.description
      ? row.description
      : row.keyArg
        ? keyArgPreview(row.keyArg)
        : undefined;
  const extra =
    row.added !== undefined || row.removed !== undefined
      ? `+${row.added ?? 0} −${row.removed ?? 0}`
      : row.extra;
  const reason = row.blockedBy
    ? fillCopy(t("tool.blockedBy"), { name: row.blockedBy })
    : row.error?.split("\n")[0]?.trim();
  return (
    <span
      className="cb-tool-label"
      data-part="tool-label"
      {...(row.tooltip ? { title: row.tooltip } : {})}
    >
      <span className="cb-tool-name" data-part="tool-name">
        {row.kind === "question"
          ? t("tool.verb.question")
          : row.tool
            ? `${row.name} [${row.tool}]`
            : row.name}
      </span>
      {preview ? (
        <>
          {" "}
          {row.keyArgGuess && row.keyArg ? (
            <span className="cb-muted" data-part="key-arg-guess">
              {t("tool.keyArgGuess")}
            </span>
          ) : null}
          <span data-part="key-arg">{preview}</span>
        </>
      ) : null}
      {extra ? <span className="cb-faint">{` · ${extra}`}</span> : null}
      {row.status === "failed" ? (
        <>
          {" "}
          <ErrorDot label={t("tool.errorMark")} />
          {reason ? <span className="cb-muted">{` · ${reason}`}</span> : null}
        </>
      ) : null}
    </span>
  );
}

/**
 * The error dot (§6.16.9): a small `fail` dot after a call that returned an error, a status mark
 * and not a word, so an ordinary step the agent corrects next does not read as an alarm. Never
 * colour alone: `label` is its accessible name and its tooltip; the error text stays beside it.
 */
export function ErrorDot({ label }: { label: string }): JSX.Element {
  return (
    <span
      className="cb-error-dot"
      data-part="error-dot"
      role="img"
      aria-label={label}
      title={label}
    />
  );
}

/**
 * The stream mark (§6.16.9): three `accent` dots pulsing in turn where the spinner would stand,
 * still under reduced motion. Decorative: the progress word says the state.
 */
export function StreamMark(): JSX.Element {
  return (
    <span className="cb-stream-mark" data-part="stream-mark" aria-hidden="true">
      <span className="cb-stream-dot" data-part="stream-dot" />
      <span className="cb-stream-dot" data-part="stream-dot" />
      <span className="cb-stream-dot" data-part="stream-dot" />
    </span>
  );
}

/** A streaming call's progress, "Writing · 86 lines · 2.7 KB" (§6.16.9), in `faint`. */
export function StreamProgress({ row, lead }: { row: ToolRowData; lead?: string }): JSX.Element {
  const locale = useDesignLocale();
  return (
    <span className="cb-stream-progress cb-faint" data-part="stream-progress">
      {`${lead ?? ""}${streamProgressText(row.progress ?? { bytes: 0 }, locale)}`}
    </span>
  );
}

/** The model is still writing the call's input (§6.16.9). */
export const isStreaming = (row: ToolRowData): boolean => row.status === "streaming";

/**
 * The row's meta (§6.16.9): the status words after the label (a guard, a notice, ran outside the
 * sandbox, approved automatically, cancelled), in their own element that never shrinks or wraps,
 * so a long description yields with the ellipsis and the words stay whole. Null without one.
 */
export function ToolMeta({ row }: { row: ToolRowData }): JSX.Element | null {
  const t = useDesignT();
  const ended = row.status === "done" || row.status === "failed";
  const exit = ended && row.exitCode !== undefined && row.exitCode !== 0 ? row.exitCode : null;
  // a loopback port grant names its port, and who allowed it, in one phrase
  const loopbackPort = row.autoGranted === "loopback-port" ? row.autoGrantedPort : undefined;
  const any =
    exit !== null ||
    (row.status === "done" && (row.guard || row.notice)) ||
    (ended && (row.outsideSandbox || row.autoGranted || row.approvedBy)) ||
    row.status === "cancelled";
  if (!any) return null;
  return (
    <span className="cb-tool-meta" data-part="tool-meta">
      {exit !== null ? (
        <span className="cb-fail-word" data-part="exit-code">
          {` · ${fillCopy(t("tool.exitCode"), { code: exit })}`}
        </span>
      ) : null}
      {row.status === "done" && row.guard ? (
        <span className="cb-muted" data-part="guard-word">
          {` · ${t(`tool.guard.${row.guard}`)}`}
        </span>
      ) : null}
      {row.status === "done" && row.notice ? (
        <span className="cb-muted" data-part="notice-word" data-notice={row.notice}>
          {` · ${t(`tool.notice.${row.notice}`)}`}
        </span>
      ) : null}
      {(row.status === "done" || row.status === "failed") && row.outsideSandbox ? (
        <span className="cb-muted" data-part="sandbox-word">
          {` · ${t("tool.outsideSandbox")}`}
        </span>
      ) : null}
      {(row.status === "done" || row.status === "failed") && row.autoGranted ? (
        <span className="cb-muted" data-part="auto-granted-word">
          {` · ${
            loopbackPort !== undefined
              ? fillCopy(
                  t(
                    row.approvedBy === "review-model"
                      ? "tool.autoGranted.loopbackReview"
                      : "tool.autoGranted.loopback",
                  ),
                  { port: loopbackPort },
                )
              : t("tool.autoGranted").replace("{kind}", t(`tool.crossing.${row.autoGranted}`))
          }`}
        </span>
      ) : null}
      {(row.status === "done" || row.status === "failed") &&
      row.approvedBy &&
      loopbackPort === undefined ? (
        <span className="cb-muted" data-part="approved-by-word">
          {` · ${t(row.approvedBy === "auto" ? "tool.approvedBy.auto" : "tool.approvedBy.reviewModel")}`}
        </span>
      ) : null}
      {row.status === "cancelled" ? (
        <span className="cb-muted">{` · ${t("tool.cancelled")}`}</span>
      ) : null}
    </span>
  );
}

/** The row's link (§6.16.9), a link button after the toggle. */
export function ToolLink({ link }: { link: NonNullable<ToolRowData["link"]> }): JSX.Element {
  return (
    <button
      type="button"
      className="cb-link-btn cb-tool-link"
      data-part="tool-link"
      onClick={link.onOpen}
    >
      {link.label}
    </button>
  );
}

/** The call is live: streaming, pending or running (a waiting call is live too). */
export const isLive = (row: ToolRowData): boolean =>
  row.status === "running" || row.status === "pending" || row.status === "streaming";

/** The live call waits for a person (§6.16.9): no spinner, no timer, the waiting word. */
export const isWaiting = (row: ToolRowData): boolean =>
  isLive(row) && !isStreaming(row) && row.waiting !== undefined;

/** The waiting word of a live call that waits for a person, in `accent` (§6.16.9). */
export function WaitingWord({
  row,
  lead,
}: {
  row: ToolRowData;
  lead?: string;
}): JSX.Element | null {
  const locale = useDesignLocale();
  if (!isWaiting(row) || row.waiting === undefined) return null;
  return (
    <span className="cb-accent-word" data-part="waiting-word">
      {`${lead ?? ""}${waitingText(row.waiting, row.waitingFor, locale)}`}
    </span>
  );
}

/**
 * The facts table under a finished connector or extension tool's line (§6.16.9 "Result table"):
 * the result's output when it is one small JSON object, else nothing. Never for a command, a
 * read, an edit, a search, a question or a meta or task call, nor for a cut output.
 */
export function ToolFacts({ row }: { row: ToolRowData }): JSX.Element | null {
  if (row.status !== "done" || (row.kind !== "connector" && row.kind !== "tool")) return null;
  const d = row.detail;
  if (d?.output === undefined || partialOutput(d)) return null;
  const facts = resultFacts(d.output);
  return facts === null ? null : <ToolResultFacts facts={facts} />;
}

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

/** The thumbnails of a result's images (`tool-images`), each a button that opens the image. */
function ToolImages({
  images,
  onOpenImage,
  onImageError,
}: {
  images: ToolRowImage[];
  onOpenImage?(index: number): void;
  onImageError?(id: string): void;
}): JSX.Element {
  return (
    <div className="cb-tool-images" data-part="tool-images">
      {images.map((img, i) => (
        <button
          key={img.id}
          type="button"
          className="cb-tool-thumb"
          data-part="thumb"
          aria-label={img.name}
          title={img.name}
          onClick={() => onOpenImage?.(i)}
        >
          {isSafeAttachmentHref(img.src) ? (
            <img
              src={img.src}
              alt=""
              loading="lazy"
              referrerPolicy="no-referrer"
              {...(onImageError ? { onError: () => onImageError(img.id) } : {})}
            />
          ) : null}
        </button>
      ))}
    </div>
  );
}

export type CommandChoices = Partial<Record<"open" | "command" | "output", boolean>>;
export type CommandPreview = {
  /** Unknown metadata and special results require a manual open, even during streaming. */
  manual?: boolean;
  choices?: CommandChoices | undefined;
  onChange?: ((patch: CommandChoices) => void) | undefined;
};

function partialOutput(d: NonNullable<ToolRowData["detail"]>) {
  return (
    d.partial ||
    (d.outputBytes !== undefined && d.outputBytes > (d.outputShownBytes ?? utf8(d.output ?? "")))
  );
}

/** Never promote the input map, a special result or an archived prefix into a preview. */
export function plainCommand(row: ToolRowData) {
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

function folded(text: string, tail: 0 | 3) {
  const lines = text.replaceAll("\r\n", "\n").replace(/\n$/, "").split("\n");
  const hidden = lines.length - 3 - tail;
  // Replacing one output line with a disclosure would not save any space.
  return hidden > (tail ? 1 : 0)
    ? {
        head: lines.slice(0, 3).join("\n"),
        tail: tail ? lines.slice(-tail).join("\n") : "",
        hidden,
      }
    : undefined;
}

/** The expanded detail: inputs, `$ command`, output, footer; or the diff of an edit. */
export function ToolDetail({
  ref,
  preview,
  previewCommand = preview !== undefined,
  row,
  id,
  onViewAll,
  onCopy,
  onOpenImage,
  onImageError,
  animate,
}: {
  ref?: Ref<HTMLDivElement> | undefined;
  row: ToolRowData;
  /** Keep disclosure choices even for calls that never qualify for a command preview. */
  preview?: CommandPreview | undefined;
  previewCommand?: boolean;
  id?: string;
  onViewAll?(): void;
  onCopy?(): void;
  /** A result image's thumbnail was clicked (its index in `detail.images`). */
  onOpenImage?(index: number): void;
  /** A thumbnail failed to load (the caller may refresh the session and change `src`). */
  onImageError?(id: string): void;
  /** Grow in over `motion.expand` (set when the viewer opened it, not on first paint). */
  animate?: boolean;
}): JSX.Element | null {
  const t = useDesignT();
  const locale = useDesignLocale();
  const d = row.detail;
  if (!d) return null;
  if (row.kind === "question") {
    if (!hasDetail(row)) return null;
    return (
      <div
        id={id}
        className="cb-tool-detail cb-expand"
        data-part="tool-detail"
        data-animate={animate ? "true" : undefined}
      >
        {d.answers !== undefined ? (
          <ToolAnswerList answers={d.answers} />
        ) : (
          <IoSection label={t("tool.out")} which="out">
            <DetailViewport as="pre" className="cb-tool-output" part="tool-output">
              {d.errorText}
            </DetailViewport>
          </IoSection>
        )}
      </div>
    );
  }
  const streaming = isStreaming(row);
  // A live diff stays in its live forms until the result's diff replaces it: with the caret while
  // the input streams, without it once the call is logged (pending or running); an ended call
  // whose diff was only live shows its inputs and output instead (§6.16.10 Live).
  const liveDiff = streaming || (d.live !== undefined && isLive(row));
  if (d.diff && (d.live === undefined || liveDiff)) {
    return (
      <div id={id} className="cb-tool-diff cb-expand" data-animate={animate ? "true" : undefined}>
        <DiffBlock
          diff={d.diff}
          {...(onViewAll && !liveDiff ? { onViewAll } : {})}
          {...(liveDiff ? { live: true, caret: streaming, ...d.live } : {})}
        />
      </div>
    );
  }
  const out = row.status === "failed" ? (d.errorText ?? d.output) : d.output;
  const large = partialOutput(d);
  const command = previewCommand && !streaming && d.command ? folded(d.command, 0) : undefined;
  const result = !large && !isLive(row) && out ? folded(out, 3) : undefined;
  const foot: ReactNode[] = [];
  // a command's exit code, zero too: the row names only a non-zero one (§6.16.9)
  if (row.exitCode !== undefined) {
    foot.push(
      <span key="exit" data-part="tool-exit">
        {fillCopy(t("tool.exitCode"), { code: row.exitCode })}
      </span>,
    );
  }
  if (large) {
    foot.push(
      <span key="size">
        {d.partial
          ? t("tool.partial")
          : fillCopy(t("tool.largeOutput"), {
              total: formatBytes(d.outputBytes ?? 0),
              shown: formatBytes(d.outputShownBytes ?? utf8(d.output ?? "")),
            })}
      </span>,
    );
    if (onViewAll) {
      foot.push(
        <button key="all" type="button" className="cb-link-btn" onClick={onViewAll}>
          {t("tool.viewAll")}
        </button>,
      );
    }
  } else if (row.durationMs !== undefined) {
    foot.push(<span key="dur">{formatDuration(row.durationMs, locale)}</span>);
  }
  // Copy the supplied text, never the folded preview. A hook denial has no duration.
  if ((!large || d.partial) && row.durationMs !== undefined && onCopy && out !== undefined) {
    foot.push(
      <button key="copy" type="button" className="cb-link-btn" onClick={onCopy}>
        {d.partial ? t("tool.copyPartial") : t("tool.copyOutput")}
      </button>,
    );
  }
  const hasIn = d.command !== undefined || (d.input !== undefined && d.input.length > 0);
  const images = d.images !== undefined && d.images.length > 0 ? d.images : undefined;
  const hasOut = out !== undefined || foot.length > 0 || images !== undefined;
  return (
    <div
      ref={ref}
      id={id}
      className="cb-tool-detail cb-expand"
      data-part="tool-detail"
      data-animate={animate ? "true" : undefined}
    >
      {hasIn ? (
        <IoSection label={t("tool.in")} which="in">
          {d.command !== undefined ? (
            <DetailViewport
              className="cb-tool-command"
              part="tool-command"
              choice={preview?.choices?.command}
              onChoice={(value) => preview?.onChange?.({ open: true, command: value })}
              labels={
                previewCommand
                  ? { expand: t("tool.showCommand"), collapse: t("tool.hideCommand") }
                  : {}
              }
              preview={
                command
                  ? {
                      head: (
                        <>
                          <span className="cb-faint">$</span> {command.head}
                        </>
                      ),
                      label: t("tool.showCommand"),
                    }
                  : undefined
              }
              live={streaming}
              textStart={d.commandStart}
              change={d.command.length}
            >
              <span className="cb-faint">$</span> {d.command}
            </DetailViewport>
          ) : (
            <DetailViewport
              className="cb-kv"
              part="kv"
              live={streaming}
              change={(d.input ?? []).reduce((n, [k, v]) => n + k.length + v.length, 0)}
            >
              {(d.input ?? []).map(([k, v], i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: input keys may repeat; order is stable
                <span key={i} className="cb-kv-pair">
                  <span className="cb-kv-key" data-part="kv-key">
                    {k}
                  </span>
                  <span className="cb-kv-value" data-part="kv-value">
                    {v}
                  </span>
                </span>
              ))}
            </DetailViewport>
          )}
        </IoSection>
      ) : null}
      {hasOut ? (
        <IoSection label={t("tool.out")} which="out">
          {out !== undefined ? (
            // a live call's output (an `Agent` prompt being written, a running command's output)
            // follows its tail; the streaming cursor only while the input is written (§6.16.9)
            <DetailViewport
              as="pre"
              className="cb-tool-output"
              part="tool-output"
              choice={preview?.choices?.output}
              onChoice={(value) => preview?.onChange?.({ open: true, output: value })}
              labels={
                previewCommand || result
                  ? { expand: t("tool.showOutput"), collapse: t("tool.hideOutput") }
                  : {}
              }
              preview={
                result
                  ? {
                      ...result,
                      label: fillCopy(t("tool.showLines"), { n: result.hidden }),
                    }
                  : undefined
              }
              live={isLive(row)}
              // the input's size grows on after the text stops at the web's cap
              change={`${row.progress?.bytes ?? 0}:${out.length}`}
            >
              {out}
              {streaming ? <span className="cb-cursor" aria-hidden="true" /> : null}
            </DetailViewport>
          ) : null}
          {images !== undefined ? (
            <ToolImages
              images={images}
              {...(onOpenImage ? { onOpenImage } : {})}
              {...(onImageError ? { onImageError } : {})}
            />
          ) : null}
          {foot.length > 0 ? (
            <div className="cb-tool-footer" data-part="tool-footer">
              {foot}
            </div>
          ) : null}
        </IoSection>
      ) : null}
    </div>
  );
}

/**
 * A question row's answers (§6.16.9, part `tool-answers`): each question in `muted`, its answer
 * under it in `ink`, or the word for no answer in `faint`.
 */
function ToolAnswerList({ answers }: { answers: ToolAnswers }): JSX.Element {
  const t = useDesignT();
  const none = t(answers.outcome === "skipped" ? "tool.answer.skipped" : "tool.answer.none");
  return (
    <div className="cb-tool-answers" data-part="tool-answers" data-outcome={answers.outcome}>
      {answers.pairs.map((p, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: questions keep their order
        <div key={i} className="cb-tool-answer" data-part="tool-answer">
          <span className="cb-tool-question" data-part="tool-question">
            {p.question}
          </span>
          {p.answer !== null ? (
            <span className="cb-tool-answer-text" data-part="tool-answer-text">
              {p.answer}
            </span>
          ) : (
            <span className="cb-tool-answer-none" data-part="tool-answer-none">
              {none}
            </span>
          )}
        </div>
      ))}
    </div>
  );
}

/** One labelled block of the expanded detail: "IN" / "OUT" beside its body (§6.16.9). */
function IoSection({
  label,
  which,
  children,
}: {
  label: string;
  which: "in" | "out";
  children: ReactNode;
}): JSX.Element {
  return (
    <div className="cb-tool-io" data-part="tool-io" data-io={which}>
      <span className="cb-tool-io-label" data-part="tool-io-label">
        {label}
      </span>
      <div className="cb-tool-io-body">{children}</div>
    </div>
  );
}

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

/** One call inside a tool box (§6.16.9). */
export function ToolRow({
  ref,
  commandPreview,
  row,
  open,
  defaultOpen = false,
  onToggle,
  onViewAll,
  onCopy,
  onOpenImage,
  onImageError,
  now,
}: ToolRowProps): JSX.Element {
  const locale = useDesignLocale();
  // Keep the normal live defaults for parallel calls. Raw input maps and
  // manual-only results still require the reader's choice on the rail.
  const rawInput = row.detail?.input?.length && !row.detail.command && !row.detail.diff;
  const manual = commandPreview && (commandPreview.manual || rawInput);
  const choices = commandPreview?.choices;
  const own = useRowOpen(row, {
    initial: defaultOpen,
    choice: choices?.open,
    automatic: manual ? false : undefined,
  });
  const [animate, setAnimate] = useState(false);
  const id = useId();
  const isOpen = open ?? own.open;
  const expandable = hasDetail(row);
  const waiting = isWaiting(row);
  const streaming = isStreaming(row);
  const running = isLive(row) && !waiting && !streaming;
  const clock = useClock(running && row.startedAt !== undefined, now);
  const end = streaming ? (
    // no timer and no actions while the input is written: the progress, then the chevron
    <span className="cb-tool-end">
      <StreamProgress row={row} />
      {expandable ? <Icon name={isOpen ? "chevron-down" : "chevron-right"} size={12} /> : null}
    </span>
  ) : waiting ? (
    <span className="cb-tool-end">
      <WaitingWord row={row} />
    </span>
  ) : running ? (
    row.startedAt !== undefined ? (
      // a ticking timer: hidden from screen readers so the live thread does not chatter (I2)
      <span className="cb-tool-end cb-faint" aria-hidden="true">
        {formatDuration(clock - row.startedAt, locale, { live: true })}
      </span>
    ) : null
  ) : expandable ? (
    <span className="cb-tool-end">
      <Icon name={isOpen ? "chevron-down" : "chevron-right"} size={12} />
    </span>
  ) : null;
  const inner = (
    <>
      {running ? <Spinner size={16} /> : streaming ? <StreamMark /> : null}
      <ToolLabel row={row} />
      <ToolMeta row={row} />
      {end}
    </>
  );
  const toggle = () => {
    setAnimate(true);
    if (open === undefined) {
      own.toggle();
      commandPreview?.onChange?.({ open: !isOpen });
    }
    onToggle?.();
  };
  const button = useRef<HTMLButtonElement>(null);
  const setButton = useCallback(
    (el: HTMLButtonElement | null) => {
      button.current = el;
      if (typeof ref === "function") return ref(el);
      if (ref) ref.current = el;
    },
    [ref],
  );
  // An extra argument or a result can close a live child's detail mid-Tab.
  // Check focus before React detaches the detail and the browser clears it.
  const restoreFocus = useCallback((el: HTMLDivElement | null) => {
    if (!el) return;
    return () => {
      if (el.contains(el.ownerDocument.activeElement))
        button.current?.focus({ preventScroll: true });
    };
  }, []);
  const detail =
    expandable && isOpen ? (
      <ToolDetail
        ref={commandPreview ? restoreFocus : undefined}
        preview={commandPreview}
        previewCommand={choices?.command !== undefined && !manual && plainCommand(row)}
        row={row}
        id={id}
        animate={animate}
        {...(onViewAll ? { onViewAll } : {})}
        {...(onCopy ? { onCopy } : {})}
        {...(onOpenImage ? { onOpenImage } : {})}
        {...(onImageError ? { onImageError } : {})}
      />
    ) : null;
  if (row.link) {
    // a row with a link: the toggle (or the label) and the link side by side, never nested
    return (
      <div className="cb-tool-item" data-open={expandable && isOpen ? "true" : undefined}>
        <div
          className="cb-tool-row"
          data-part="tool-row"
          data-cap-part="tool-row"
          data-status={row.status}
          data-waiting={waiting ? row.waiting : undefined}
          aria-busy={streaming ? true : undefined}
          data-linked="true"
        >
          {expandable ? (
            <button
              ref={setButton}
              type="button"
              className="cb-tool-toggle"
              aria-expanded={isOpen}
              aria-controls={isOpen ? id : undefined}
              onClick={toggle}
            >
              {inner}
            </button>
          ) : (
            <span className="cb-tool-toggle">{inner}</span>
          )}
          <ToolLink link={row.link} />
        </div>
        <ToolFacts row={row} />
        {detail}
      </div>
    );
  }
  return (
    <div className="cb-tool-item" data-open={expandable && isOpen ? "true" : undefined}>
      {expandable ? (
        <button
          ref={setButton}
          type="button"
          className="cb-tool-row"
          data-part="tool-row"
          data-cap-part="tool-row"
          data-status={row.status}
          data-waiting={waiting ? row.waiting : undefined}
          aria-busy={streaming ? true : undefined}
          aria-expanded={isOpen}
          aria-controls={isOpen ? id : undefined}
          onClick={toggle}
        >
          {inner}
        </button>
      ) : (
        <div
          className="cb-tool-row"
          data-part="tool-row"
          data-cap-part="tool-row"
          data-status={row.status}
          data-waiting={waiting ? row.waiting : undefined}
          aria-busy={streaming ? true : undefined}
        >
          {inner}
        </div>
      )}
      <ToolFacts row={row} />
      {detail}
    </div>
  );
}

/** The tool box (§6.16.8): `panel` ground, radius `md`, rows divided by `line-soft`. */
export function ToolBox({
  children,
  ref,
}: {
  children?: ReactNode;
  ref?: Ref<HTMLDivElement>;
}): JSX.Element {
  return (
    <div ref={ref} className="cb-tool-box" data-part="tool-box">
      {children}
    </div>
  );
}
