import type { JSX, ReactNode, Ref } from "react";
import { formatBytes, isSafeAttachmentHref } from "../../display/attachments";
import { DetailViewport } from "../../display/detail-viewport";
import { formatDuration } from "../../display/duration";
import { Text } from "../../layout/index";
import { useDesignLocale, useDesignT } from "../../provider";
import { DiffBlock } from "../diff-block";
import { fillCopy } from "../tool-copy";
import {
  type CommandPreview,
  hasDetail,
  isLive,
  isStreaming,
  partialOutput,
  type ToolAnswers,
  type ToolRowData,
  type ToolRowImage,
  utf8,
} from "./types";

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

function buildDetailFoot({
  row,
  d,
  large,
  out,
  onViewAll,
  onCopy,
  t,
  locale,
}: {
  row: ToolRowData;
  d: NonNullable<ToolRowData["detail"]>;
  large: boolean;
  out: string | undefined;
  onViewAll?: (() => void) | undefined;
  onCopy?: (() => void) | undefined;
  t: ReturnType<typeof useDesignT>;
  locale: ReturnType<typeof useDesignLocale>;
}): ReactNode[] {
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
  return foot;
}

function ToolDetailInput({
  d,
  preview,
  previewCommand,
  streaming,
}: {
  d: NonNullable<ToolRowData["detail"]>;
  preview?: CommandPreview | undefined;
  previewCommand: boolean;
  streaming: boolean;
}): JSX.Element {
  const t = useDesignT();
  const command = previewCommand && !streaming && d.command ? folded(d.command, 0) : undefined;
  return (
    <IoSection label={t("tool.in")} which="in">
      {d.command !== undefined ? (
        <DetailViewport
          className="cb-tool-command"
          part="tool-command"
          choice={preview?.choices?.command}
          onChoice={(value) => preview?.onChange?.({ open: true, command: value })}
          labels={
            previewCommand ? { expand: t("tool.showCommand"), collapse: t("tool.hideCommand") } : {}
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
  );
}

function QuestionDetail({
  id,
  animate,
  d,
}: {
  id: string | undefined;
  animate: boolean | undefined;
  d: NonNullable<ToolRowData["detail"]>;
}): JSX.Element {
  const t = useDesignT();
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

function ToolDetailOutput({
  row,
  out,
  notice,
  images,
  foot,
  preview,
  previewCommand,
  streaming,
  result,
  onOpenImage,
  onImageError,
}: {
  row: ToolRowData;
  out: string | undefined;
  notice: string | undefined;
  images: ToolRowImage[] | undefined;
  foot: ReactNode[];
  preview?: CommandPreview | undefined;
  previewCommand: boolean;
  streaming: boolean;
  result: ReturnType<typeof folded>;
  onOpenImage?: ((index: number) => void) | undefined;
  onImageError?: ((id: string) => void) | undefined;
}): JSX.Element {
  const t = useDesignT();
  const labels =
    previewCommand || result
      ? { expand: t("tool.showOutput"), collapse: t("tool.hideOutput") }
      : {};
  const previewConfig = result
    ? {
        ...result,
        label: fillCopy(t("tool.showLines"), { n: result.hidden }),
      }
    : undefined;
  return (
    <IoSection label={t("tool.out")} which="out">
      {notice ? (
        <Text variant="prose" tone="muted" pre>
          {notice}
        </Text>
      ) : null}
      {out !== undefined ? (
        // a live call's output (an `Agent` prompt being written, a running command's output)
        // follows its tail; the streaming cursor only while the input is written (§6.16.9)
        <DetailViewport
          as="pre"
          className="cb-tool-output"
          part="tool-output"
          choice={preview?.choices?.output}
          onChoice={(value) => preview?.onChange?.({ open: true, output: value })}
          labels={labels}
          preview={previewConfig}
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
  );
}

function ToolIoDetail({
  ref,
  row,
  d,
  id,
  animate,
  streaming,
  preview,
  previewCommand,
  onViewAll,
  onCopy,
  onOpenImage,
  onImageError,
}: {
  ref?: Ref<HTMLDivElement> | undefined;
  row: ToolRowData;
  d: NonNullable<ToolRowData["detail"]>;
  id: string | undefined;
  animate: boolean | undefined;
  streaming: boolean;
  preview?: CommandPreview | undefined;
  previewCommand: boolean;
  onViewAll?: (() => void) | undefined;
  onCopy?: (() => void) | undefined;
  onOpenImage?: ((index: number) => void) | undefined;
  onImageError?: ((id: string) => void) | undefined;
}): JSX.Element {
  const t = useDesignT();
  const locale = useDesignLocale();
  const out = row.status === "failed" ? (d.errorText ?? d.output) : d.output;
  const large = partialOutput(d);
  const commandOutput =
    row.kind === "command" && row.status === "done" && !large && out !== undefined
      ? d.commandOutput
      : undefined;
  const body = commandOutput?.body ?? out;
  const result = !large && !isLive(row) && body ? folded(body, 3) : undefined;
  const foot = buildDetailFoot({ row, d, large, out, onViewAll, onCopy, t, locale });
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
        <ToolDetailInput
          d={d}
          preview={preview}
          previewCommand={previewCommand}
          streaming={streaming}
        />
      ) : null}
      {hasOut ? (
        <ToolDetailOutput
          row={row}
          out={body}
          notice={commandOutput?.notice}
          images={images}
          foot={foot}
          preview={preview}
          previewCommand={previewCommand}
          streaming={streaming}
          result={result}
          onOpenImage={onOpenImage}
          onImageError={onImageError}
        />
      ) : null}
    </div>
  );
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
  const d = row.detail;
  if (!d) return null;
  if (row.kind === "question") {
    return hasDetail(row) ? <QuestionDetail id={id} animate={animate} d={d} /> : null;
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
  return (
    <ToolIoDetail
      ref={ref}
      row={row}
      d={d}
      id={id}
      animate={animate}
      streaming={streaming}
      preview={preview}
      previewCommand={previewCommand}
      onViewAll={onViewAll}
      onCopy={onCopy}
      onOpenImage={onOpenImage}
      onImageError={onImageError}
    />
  );
}
