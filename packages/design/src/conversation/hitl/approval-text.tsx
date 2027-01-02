import { type ReactNode, useLayoutEffect, useRef, useState } from "react";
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
  // The original threshold still gates the action. Never use a raw JSON slice
  // for the visible preview, and count decoded newlines in edits as well.
  const preview = previewOf(
    rows ? rows.map((r) => [r.label, r.value].filter(Boolean).join("\n")).join("\n") : text,
    !!local || !!rows,
  );
  const long = preview !== undefined || (!!rows && !!previewOf(text));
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

function ExternalText({ rows }: { rows: ReviewRow[] }) {
  return rows.map(({ offset, label, value, depth }) => (
    <div data-part="review-field" key={offset} data-depth={depth}>
      {label && <span className="cb-muted">{visibleCommand(label)}</span>}
      {value && (
        <pre
          dir="ltr"
          onCopy={(event) => {
            // Keep visible control markers for review, but copy a fully selected value verbatim.
            const selection = window.getSelection();
            if (
              selection?.rangeCount !== 1 ||
              selection.getRangeAt(0).toString() !== event.currentTarget.textContent
            )
              return;
            event.clipboardData.setData("text/plain", value);
            event.preventDefault();
          }}
        >
          {visibleCommand(value, true)}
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
      {external && !preview && <ExternalText rows={external} />}
      {(!external || preview) &&
        (review.text === "" ? (
          <span className="cb-muted cb-small">{t("hitl.emptyCommand")}</span>
        ) : (
          <CodeBlock
            text={preview?.head ?? visibleCommand(review.text, review.keepTabs)}
            framed={false}
            {...(expanded && !incomplete ? { copyable: true, copyText: review.text } : {})}
            {...(title ? { title } : {})}
          />
        ))}
      {preview && (
        <>
          <div className="cb-small cb-approval-omission" data-part="command-omission">
            {fillCopy(t(preview.omitted === 1 ? "hitl.omittedOne" : "hitl.omitted"), {
              count: preview.omitted,
            })}
          </div>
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
