import type { JSX } from "react";
import { useDesignLocale, useDesignT } from "../../provider";
import { resultFacts, ToolResultFacts } from "../result-facts";
import { fillCopy, streamProgressText, waitingText } from "../tool-copy";
import { completedAction, keyArgPreview } from "../tool-label";
import { isWaiting, partialOutput, type ToolRowData } from "./types";

function resolvePreview(row: ToolRowData): string | undefined {
  if (row.kind === "command" && row.description) return row.description;
  if (row.keyArg) return keyArgPreview(row.keyArg);
  return undefined;
}

function resolveToolName(row: ToolRowData, t: ReturnType<typeof useDesignT>): string {
  if (row.kind === "question") return t("tool.verb.question");
  if (row.tool) return `${row.name} [${row.tool}]`;
  return row.name;
}

/**
 * "**name [tool]** preview · extra" plus the error dot and the error's first line, one line with
 * an ellipsis (§6.16.9). The
 * status words are {@link ToolMeta}, drawn after it.
 */
export function ToolLabel({ row }: { row: ToolRowData }): JSX.Element {
  const t = useDesignT();
  const preview = resolvePreview(row);
  const extra =
    row.added !== undefined || row.removed !== undefined
      ? `+${row.added ?? 0} −${row.removed ?? 0}`
      : row.extra;
  const name = resolveToolName(row, t);
  const action = completedAction(row, preview, extra);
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
        {action ? t(action) : name}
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
      {extra && !action ? <span className="cb-muted">{` · ${extra}`}</span> : null}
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

function formatAutoGranted(
  row: ToolRowData,
  loopbackPort: number | undefined,
  t: ReturnType<typeof useDesignT>,
): string {
  if (loopbackPort !== undefined) {
    const key =
      row.approvedBy === "review-model"
        ? "tool.autoGranted.loopbackReview"
        : "tool.autoGranted.loopback";
    return fillCopy(t(key), { port: loopbackPort });
  }
  if (row.autoGranted === undefined) return "";
  return t("tool.autoGranted").replace("{kind}", t(`tool.crossing.${row.autoGranted}`));
}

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
    row.status === "unknown" ||
    row.status === "cancelled";
  if (!any) return null;
  const showApprovedBy = ended && row.approvedBy && loopbackPort === undefined;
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
      {ended && row.outsideSandbox ? (
        <span className="cb-muted" data-part="sandbox-word">
          {` · ${t("tool.outsideSandbox")}`}
        </span>
      ) : null}
      {ended && row.autoGranted ? (
        <span className="cb-muted" data-part="auto-granted-word">
          {` · ${formatAutoGranted(row, loopbackPort, t)}`}
        </span>
      ) : null}
      {showApprovedBy ? (
        <span className="cb-muted" data-part="approved-by-word">
          {` · ${t(row.approvedBy === "auto" ? "tool.approvedBy.auto" : "tool.approvedBy.reviewModel")}`}
        </span>
      ) : null}
      {row.status === "unknown" ? (
        <span className="cb-muted">{` · ${t("tool.unconfirmed")}`}</span>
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
