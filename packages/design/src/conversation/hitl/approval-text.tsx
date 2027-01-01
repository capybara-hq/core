import { type ReactNode, useLayoutEffect, useRef, useState } from "react";
import { Button } from "../../controls/button";
import { CodeBlock } from "../../display/chat";
import { useDesignT } from "../../provider";
import { fillCopy } from "../tool-copy";

const HALF = 150;
const LINES = 5;

/** Escape directional controls and invisible formatting only for presentation.
 * Keep the raw request as the identity used for review and submission. */
export function visibleCommand(text: string) {
  return text.replace(
    /[\p{Default_Ignorable_Code_Point}\p{Cf}]/gu,
    (c) => `⟦U+${c.codePointAt(0)?.toString(16).toUpperCase().padStart(4, "0")}⟧`,
  );
}

function previewOf(text: string) {
  const chars = Array.from(text);
  const breaks = Array.from(text.matchAll(/\r\n|[\r\n\u2028\u2029]/gu));
  if (chars.length <= HALF * 2 && breaks.length < LINES * 2) return undefined;
  const left = breaks.length >= LINES * 2 ? breaks[LINES - 1] : undefined;
  const right = breaks.length >= LINES * 2 ? breaks.at(-LINES) : undefined;
  const head = Array.from(text.slice(0, left?.index)).slice(0, HALF);
  const tail = Array.from(text.slice(right ? right.index + right[0].length : 0)).slice(-HALF);
  return {
    head: visibleCommand(head.join("")),
    tail: visibleCommand(tail.join("")),
    omitted: chars.length - head.length - tail.length,
  };
}

/** The preview and its only positive action share one identity and one source string. */
export function useApprovalText(text: string, id = "") {
  const t = useDesignT();
  const [opened, setOpened] = useState<{ id: string; text: string }>();
  const focus = useRef(false);
  const expanded = opened?.id === id && opened.text === text;
  if (opened && !expanded) setOpened(undefined);
  const preview = previewOf(text);
  const long = preview !== undefined;
  const collapsed = long && !expanded;
  return {
    text,
    preview: collapsed ? preview : undefined,
    focus,
    long,
    collapsed,
    expand: {
      approvalExpand: true,
      label: t("hitl.viewFull"),
      onSelect: () => {
        focus.current = true;
        setOpened({ id, text });
      },
    },
  };
}

export type ApprovalText = ReturnType<typeof useApprovalText>;

export function ApprovalCode({
  review,
  title,
  incomplete = false,
}: {
  review: ApprovalText;
  title?: string | undefined;
  incomplete?: boolean;
}) {
  const t = useDesignT();
  const root = useRef<HTMLDivElement>(null);
  const preview = incomplete ? undefined : review.preview;
  const expanded = review.long && !preview;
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
        ? { role: "group", tabIndex: -1, "aria-label": t("hitl.fullCommand") }
        : {})}
    >
      {incomplete && (
        <div className="cb-small cb-approval-warning" role="status">
          {t("hitl.incompleteCommand")}
        </div>
      )}
      {review.text === "" ? (
        <span className="cb-muted cb-small">{t("hitl.emptyCommand")}</span>
      ) : (
        <CodeBlock
          text={preview?.head ?? visibleCommand(review.text)}
          framed={false}
          copyable={expanded && !incomplete}
          {...(title ? { title } : {})}
        />
      )}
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

export function reviewActions(review: ApprovalText, grants: ReactNode[]): ReactNode[] {
  if (!review.collapsed || grants.length === 0) return grants;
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
