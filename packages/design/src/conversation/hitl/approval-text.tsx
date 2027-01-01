import { type ReactNode, useState } from "react";
import { Button } from "../../controls/button";
import { CodeBlock } from "../../display/chat";
import { useDesignT } from "../../provider";
import { fillCopy } from "../tool-copy";

const HALF = 150;

/** The preview and its only positive action share one identity and one source string. */
export function useApprovalText(text: string, id = "") {
  const t = useDesignT();
  const [opened, setOpened] = useState<{ id: string; text: string }>();
  if (opened && (opened.id !== id || opened.text !== text)) setOpened(undefined);
  const chars = Array.from(text);
  const omitted = chars.length - HALF * 2;
  const long = omitted > 0;
  const collapsed = long && !(opened?.id === id && opened.text === text);
  const count = fillCopy(t(omitted === 1 ? "hitl.omittedOne" : "hitl.omitted"), { count: omitted });
  const shown = collapsed
    ? [chars.slice(0, HALF).join(""), `… ${count} …`, chars.slice(-HALF).join("")].join("\n")
    : text;
  return {
    shown,
    long,
    collapsed,
    expand: { label: t("hitl.viewFull"), onSelect: () => setOpened({ id, text }) },
  };
}

export type ApprovalText = ReturnType<typeof useApprovalText>;

export function ApprovalCode({
  review,
  title,
}: {
  review: ApprovalText;
  title?: string | undefined;
}) {
  return (
    <div
      className="cb-hcard-command"
      data-part="command-text"
      data-preview={review.collapsed || undefined}
    >
      <CodeBlock
        text={review.shown}
        framed={false}
        copyable={review.long && !review.collapsed}
        {...(title ? { title } : {})}
      />
    </div>
  );
}

export function reviewActions(review: ApprovalText, grants: ReactNode[]): ReactNode[] {
  if (!review.collapsed || grants.length === 0) return grants;
  return [
    <Button key="expand" variant="primary" aria-expanded={false} onClick={review.expand.onSelect}>
      {review.expand.label}
    </Button>,
  ];
}
