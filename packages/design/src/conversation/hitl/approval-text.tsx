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
const controls = /([\p{Default_Ignorable_Code_Point}\p{Cf}\p{Cc}])/u;
function commandTokens() {
  try {
    return new RegExp(`\\p{RGI_Emoji}|\\r\\n|${controls.source}`, "gv");
  } catch {
    return new RegExp(`\\r\\n|${controls.source}`, "gu");
  }
}
const tokens = commandTokens();

export function visibleCommand(text: string, keepTabs = false) {
  return text.replace(tokens, (token, control: string | undefined) => {
    // LF and CRLF already have a visible line break. Preserve it for review.
    if (control === undefined || token === "\n" || (keepTabs && token === "\t")) return token;
    const point = token.codePointAt(0)?.toString(16).toUpperCase().padStart(4, "0");
    return `⟦U+${point}⟧${token === "\r" ? "\n" : ""}`;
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

// Only the displayed rows count. A pretty-printed transport envelope must
// never require a disclosure click that reveals nothing.
type Preview = {
  head: string | ReviewRow[];
  tail: string | ReviewRow[];
  omitted: number;
  lines?: boolean;
};

function localPreview(text: string, rows?: ReviewRow[]): Preview | undefined {
  const source = rows ?? [{ offset: 0, label: "", value: text, depth: 0 }];
  const lines: ReviewRow[] = [];
  let length = 0;
  for (const row of source) {
    for (const key of ["label", "value"] as const) {
      const part = row[key];
      if (!part) continue;
      if (lines.length) length++;
      length += Array.from(part).length;
      for (const line of part.split(/\r\n|[\r\n\u2028\u2029]/u)) {
        lines.push({ ...row, label: "", value: "", offset: lines.length, [key]: line });
      }
    }
  }
  if (lines.length <= 2 * LINES && length <= 2 * HALF) return;
  const single = lines[0];
  if (single && lines.length === 1) {
    const key = single.label ? "label" : "value";
    const chars = Array.from(single[key]);
    const { head, tail } = ends(
      single[key],
      chars.slice(0, HALF).join(""),
      chars.slice(-HALF).join(""),
    );
    return {
      omitted: chars.length - Array.from(head).length - Array.from(tail).length,
      head: [{ ...single, [key]: head }],
      tail: [{ ...single, [key]: tail }],
    };
  }
  const count = Math.min(LINES * 2, lines.length - 1);
  const start = Math.ceil(count / 2);
  const end = lines.length - Math.floor(count / 2);
  return {
    lines: true,
    head: lines.slice(0, start),
    tail: lines.slice(end),
    omitted: end - start,
  };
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
  const preview: Preview | undefined = local || rows ? localPreview(text, rows) : previewOf(text);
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
function localText(value: string) {
  return visibleCommand(value, true).replaceAll("\r\n", "\n");
}

// Map DOM offsets back through generated markers. Literal strings such as
// "⟦U+200B⟧" are ordinary text. Treat a partially selected marker as one token.
function originalOffset(value: string, offset: number, end: boolean) {
  let extra = 0;
  for (const match of value.matchAll(tokens)) {
    const start = match.index + extra;
    if (offset <= start) break;
    const token = match[0];
    const width = localText(token).length;
    if (width === token.length) continue;
    if (offset < start + width) return match.index + (end ? token.length : 0);
    extra += width - token.length;
  }
  return offset - extra;
}

function copySelection(event: ClipboardEvent<HTMLElement>, value: string) {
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
    originalOffset(value, start, false),
    originalOffset(value, end, true),
  );
  event.clipboardData.setData("text/plain", original);
  event.preventDefault();
}

function ExternalText({ rows }: { rows: ReviewRow[] }) {
  return rows.map(({ offset, label, value, depth, prose }) => (
    <div data-part="review-field" key={offset} data-depth={depth}>
      {label && <span className="cb-muted">{visibleCommand(label)}</span>}
      {value && prose && <div>{visibleCommand(value)}</div>}
      {value && !prose && (
        <pre dir="ltr" onCopy={(event) => copySelection(event, value)}>
          {localText(value)}
        </pre>
      )}
    </div>
  ));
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
  const content = preview?.head ?? external;
  const renderText = review.keepTabs ? localText : visibleCommand;
  const expanded = review.long && (incomplete || !review.collapsed);
  const focus = review.focus;
  function omission(p: Preview) {
    if (p.lines) return t(p.omitted === 1 ? "local.lineOmitted" : "local.linesOmitted");
    return t(p.omitted === 1 ? "hitl.omittedOne" : "hitl.omitted");
  }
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
      {preview && (
        <>
          <div className="cb-small cb-approval-omission" data-part="command-omission">
            {fillCopy(omission(preview), {
              count: preview.omitted,
            })}
          </div>
          {Array.isArray(preview.tail) ? (
            <ExternalText rows={preview.tail} />
          ) : (
            <CodeBlock text={preview.tail} framed={false} />
          )}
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
