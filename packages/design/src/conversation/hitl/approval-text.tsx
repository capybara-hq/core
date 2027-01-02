import { type ClipboardEvent, type ReactNode, useLayoutEffect, useRef, useState } from "react";
import { Button } from "../../controls/button";
import { CodeBlock } from "../../display/chat";
import { useDesignT } from "../../provider";
import { fillCopy } from "../tool-copy";
import type { ApprovalBlockProps } from "./approval-types";
import type { ReviewRow } from "./review-fields";

const HALF = 150;
const LINES = 5;

// Match only standardized emoji sequences before escaping format characters.
// Older engines without Unicode string properties must still expose every control.
const controls = /([\p{Default_Ignorable_Code_Point}\p{Cf}\p{Cc}\u00a0\u2028\u2029])/u;
function commandTokens() {
  const pattern = controls.source;
  try {
    return new RegExp(`\\p{RGI_Emoji}|\\r\\n|${pattern}`, "gv");
  } catch {
    return new RegExp(`\\r\\n|${pattern}`, "gu");
  }
}
const tokens = commandTokens();

export function visibleCommand(text: string, keepTabs = false, scalar = false) {
  return text.replace(tokens, (token, control: string | undefined) => {
    // Never present an embedded line break in a JSON string as a field boundary.
    if (scalar && token === "\r\n") return "⟦U+000D⟧⟦U+000A⟧\n";
    if (scalar && token === "\n") return "⟦U+000A⟧\n";
    if (control === undefined || token === "\n" || (keepTabs && token === "\t")) return token;
    const point = token.codePointAt(0)?.toString(16).toUpperCase().padStart(4, "0");
    return `⟦U+${point}⟧${/[\r\u2028\u2029]/u.test(token) ? "\n" : ""}`;
  });
}

const segmenter = typeof Intl.Segmenter === "function" ? new Intl.Segmenter() : undefined;

// Keep the code-point limit, moving a cut inward if it falls inside a grapheme.
function ends(text: string, head: string, tail: string) {
  const segments = segmenter?.segment(text);
  const first = segments?.containing(head.length);
  const last = segments?.containing(text.length - tail.length);
  if (first && first.index < head.length) head = text.slice(0, first.index);
  if (last && last.index < text.length - tail.length)
    tail = text.slice(last.index + last.segment.length);
  return { head, tail };
}

export function compactCommand(text: string) {
  const line = text.replace(/\r?\n| +/g, " ");
  const chars = Array.from(line);
  if (chars.length <= 40) return visibleCommand(line);
  const { head, tail } = ends(line, chars.slice(0, 15).join(""), chars.slice(-24).join(""));
  return `${visibleCommand(head)}…${visibleCommand(tail)}`;
}

function previewOf(text: string, keepTabs = false) {
  const chars = Array.from(text);
  const breaks = Array.from(text.matchAll(/\r\n|[\r\n\u2028\u2029]/gu));
  if (chars.length <= HALF * 2 && breaks.length < LINES * 2) return undefined;
  const left = breaks.length >= LINES * 2 ? breaks[LINES - 1] : undefined;
  const right = breaks.length >= LINES * 2 ? breaks.at(-LINES) : undefined;
  const { head, tail } = ends(
    text,
    Array.from(text.slice(0, left?.index)).slice(0, HALF).join(""),
    Array.from(text.slice(right ? right.index + right[0].length : 0))
      .slice(-HALF)
      .join(""),
  );
  return {
    head: visibleCommand(head, keepTabs),
    tail: visibleCommand(tail, keepTabs),
    omitted: chars.length - Array.from(head).length - Array.from(tail).length,
  };
}

// Omission notices are separate from the evidence. They cannot be mistaken
// for selected command text, even when several lines need shortening.
type Omission = { omitted: number; lines?: boolean };
type PreviewPart = ReviewRow | (Omission & { offset: number });

function previewLine(row: ReviewRow, limit: number): PreviewPart[] {
  const key = row.label ? "label" : "value";
  const text = row[key];
  const chars = Array.from(text);
  if (chars.length <= limit) return [row];
  const half = Math.floor(limit / 2);
  const { head, tail } = ends(text, chars.slice(0, half).join(""), chars.slice(-half).join(""));
  return [
    { ...row, [key]: head },
    {
      offset: row.offset,
      omitted: chars.length - Array.from(head).length - Array.from(tail).length,
    },
    { ...row, [key]: tail, offset: -row.offset - 1 },
  ];
}

function reviewLines(rows: ReviewRow[]) {
  const lines: ReviewRow[] = [];
  let length = 0;
  for (const row of rows) {
    for (const key of ["label", "value"] as const) {
      const part = row[key];
      if (!part) continue;
      if (lines.length) length++;
      length += Array.from(part).length;
      // Keep standalone separators on the preceding line for the same
      // visible marker and copy mapping as the expanded text.
      const parts = part.split(/(\r\n|[\r\n\u2028\u2029])/u);
      for (let i = 0; i < parts.length; i += 2) {
        const separator = parts[i + 1];
        const mark = separator && (row.scalar || !separator.endsWith("\n")) ? separator : "";
        lines.push({ ...row, label: "", value: "", offset: lines.length, [key]: parts[i] + mark });
      }
    }
  }
  return { lines, length };
}

function localPreview(text: string, rows?: ReviewRow[]): PreviewPart[] | undefined {
  const { lines, length } = reviewLines(rows ?? [{ offset: 0, label: "", value: text, depth: 0 }]);
  const limit = HALF * 2;
  if (lines.length <= 2 * LINES && length <= limit) return;
  const bounded = (line: ReviewRow) => previewLine(line, limit);
  if (lines.length > 2 * LINES) {
    return [
      ...lines.slice(0, LINES).flatMap(bounded),
      { lines: true, offset: LINES, omitted: lines.length - 2 * LINES },
      ...lines.slice(-LINES).flatMap(bounded),
    ];
  }
  const parts = lines.flatMap(bounded);
  if (parts.length > lines.length) return parts;
  // The total exceeds the limit but each line fits. Preserve both ends,
  // including the last value of a two-line label/value pair.
  if (lines.length === 2) return lines.flatMap((line) => previewLine(line, HALF - 1));
  const middle = Math.floor(lines.length / 2);
  return [
    ...lines.slice(0, middle),
    { lines: true, offset: middle, omitted: 1 },
    ...lines.slice(middle + 1),
  ];
}

/** The preview and its only positive action share one identity and one source string. */
export function useApprovalText(
  text: string,
  id = "",
  local?: ApprovalBlockProps["local"],
  rows?: ReviewRow[],
) {
  const t = useDesignT();
  const [opened, setOpened] = useState<{ id: string; text: string }>();
  const focus = useRef(false);
  const expanded = local?.expanded ?? (opened?.id === id && opened.text === text);
  if (opened && !expanded) setOpened(undefined);
  const preview = local || rows ? localPreview(text, rows) : previewOf(text);
  const long = preview !== undefined;
  const collapsed = long && !expanded;
  return {
    text,
    keepTabs: !!local,
    preview: collapsed ? preview : undefined,
    focus,
    long,
    collapsed,
    expand: {
      approvalExpand: true,
      label: t(local || rows ? "local.viewFull" : "hitl.viewFull"),
      onSelect: () => {
        focus.current = true;
        if (local) local.onExpand();
        else setOpened({ id, text });
      },
    },
  };
}

export type ApprovalText = ReturnType<typeof useApprovalText>;

// Chromium counts a literal CRLF as an extra selection position on a triple
// click. Render one line break and restore the original pair on copy.
function localText(value: string, scalar = false) {
  return visibleCommand(value, true, scalar).replaceAll("\r\n", "\n");
}

// Map DOM offsets back through generated markers. Literal strings such as
// "⟦U+200B⟧" are ordinary text. Treat a partially selected marker as one token.
function originalOffset(value: string, offset: number, end: boolean, scalar: boolean) {
  let extra = 0;
  for (const match of value.matchAll(tokens)) {
    const start = match.index + extra;
    if (offset <= start) break;
    const token = match[0];
    const width = localText(token, scalar).length;
    if (width === token.length) continue;
    if (offset < start + width) return match.index + (end ? token.length : 0);
    extra += width - token.length;
  }
  return offset - extra;
}

function copySelection(event: ClipboardEvent<HTMLElement>, value: string, scalar = false) {
  const selection = event.currentTarget.ownerDocument.getSelection();
  if (selection?.rangeCount !== 1 || selection.isCollapsed) return;
  const range = selection.getRangeAt(0);
  const pre = event.target instanceof Element ? event.target.closest("pre") : null;
  if (!pre?.contains(range.startContainer)) return;
  // Chromium can finish a triple click just after the last line's block.
  // Leave selections that include text from another field to the browser.
  if (!pre.contains(range.endContainer)) {
    const rest = range.cloneRange();
    rest.setEndAfter(pre);
    if (rest.toString() !== range.toString()) return;
  }
  const prefix = range.cloneRange();
  prefix.selectNodeContents(pre);
  prefix.setEnd(range.startContainer, range.startOffset);
  const start = prefix.toString().length;
  const end = start + range.toString().length;
  const original = value.slice(
    originalOffset(value, start, false, scalar),
    originalOffset(value, end, true, scalar),
  );
  event.clipboardData.setData("text/plain", original);
  event.preventDefault();
}

function Omitted({ omitted, lines }: Omission) {
  const t = useDesignT();
  let message = t(omitted === 1 ? "hitl.omittedOne" : "hitl.omitted");
  if (lines) message = t(omitted === 1 ? "local.lineOmitted" : "local.linesOmitted");
  return (
    <div className="cb-small cb-approval-omission" data-part="command-omission">
      {fillCopy(message, { count: omitted })}
    </div>
  );
}

function ExternalText({ rows }: { rows: PreviewPart[] }) {
  return rows.map((part) => {
    if ("omitted" in part) return <Omitted key={`gap-${part.offset}`} {...part} />;
    const { offset, label, value, depth, prose } = part;
    return (
      <div data-part="review-field" key={offset} data-depth={depth}>
        {label && <span className="cb-muted">{localText(label)}</span>}
        {value && prose && <div>{localText(value)}</div>}
        {value && !prose && (
          <pre dir="ltr" onCopy={(event) => copySelection(event, value, part.scalar)}>
            {localText(value, part.scalar)}
          </pre>
        )}
      </div>
    );
  });
}

export function ApprovalCode({
  review,
  title,
  external,
  incomplete = false,
}: {
  review: ApprovalText;
  title?: string | undefined;
  external?: ReviewRow[] | undefined;
  incomplete?: boolean;
}) {
  const t = useDesignT();
  const root = useRef<HTMLDivElement>(null);
  const preview = incomplete ? undefined : review.preview;
  const content = Array.isArray(preview) ? preview : (preview?.head ?? external);
  const renderText = review.keepTabs ? localText : visibleCommand;
  const expanded = review.long && (incomplete || !review.collapsed);
  const focus = review.focus;
  useLayoutEffect(() => {
    if (expanded && focus.current) {
      focus.current = false;
      root.current?.focus();
    }
  }, [expanded, focus]);
  return (
    <div
      ref={root}
      onCopy={
        review.keepTabs && !external && !preview
          ? (event) => copySelection(event, review.text)
          : undefined
      }
      className="cb-hcard-command"
      data-part="command-text"
      data-expanded={expanded || undefined}
      {...(expanded && !incomplete
        ? {
            role: "group",
            tabIndex: -1,
            "aria-label": t(external ? "hitl.fullReview" : "hitl.fullCommand"),
          }
        : {})}
    >
      {incomplete && (
        <div className="cb-small cb-approval-warning" role="status">
          {t("hitl.incompleteCommand")}
        </div>
      )}
      {Array.isArray(content) && <ExternalText rows={content} />}
      {!Array.isArray(content) &&
        (review.text === "" ? (
          <span className="cb-muted cb-small">{t("hitl.emptyCommand")}</span>
        ) : (
          <CodeBlock
            text={content ?? renderText(review.text)}
            framed={false}
            {...(expanded && !incomplete ? { copyable: true, copyText: review.text } : {})}
            {...(title ? { title } : {})}
          />
        ))}
      {preview && !Array.isArray(preview) && (
        <>
          <Omitted omitted={preview.omitted} />
          <CodeBlock text={preview.tail} framed={false} />
        </>
      )}
    </div>
  );
}

export function reviewActions(
  review: ApprovalText,
  grants: ReactNode[],
  expandWithoutGrants = false,
): ReactNode[] {
  if (!review.collapsed || (!expandWithoutGrants && grants.length === 0)) return grants;
  return [
    <Button
      data-approval-expand=""
      key="expand"
      variant="primary"
      aria-expanded={false}
      onClick={review.expand.onSelect}
    >
      {review.expand.label}
    </Button>,
  ];
}
