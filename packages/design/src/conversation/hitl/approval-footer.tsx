import { type ReactNode, useLayoutEffect, useRef, useState } from "react";
import { Button } from "../../controls/button";
import { useDesignT } from "../../provider";
import { useClassForm } from "../../shell/class-forms";
import { fillCopy } from "../tool-copy";
import { visibleCommand } from "./approval-text";
import { middleClip } from "./shared";

export type ApprovalPosition = { subject: string; index: number; total: number };

export function ApprovalContext({
  subject,
  index,
  total,
  onBack,
}: ApprovalPosition & { onBack?: (() => void) | undefined }) {
  const t = useDesignT();
  const form = useClassForm();
  if (form !== "compact") return null;
  return (
    <div className="cb-approval-context" data-part="approval-context">
      <div role="status" aria-atomic="true">
        <div className="cb-muted cb-small">{fillCopy(t("hitl.position"), { index, total })}</div>
        <strong className="cb-small">
          {visibleCommand(middleClip(subject.replace(/[ \t\r\n]+/g, " "), 40))}
        </strong>
      </div>
      <Button
        variant="ghost"
        onClick={(e) => {
          if (onBack) {
            onBack();
            return;
          }
          const card = e.currentTarget.closest<HTMLElement>(
            '[data-part="approval-block"],[data-role="approval"]',
          );
          if (card) {
            card.tabIndex = -1;
            card.focus({ preventScroll: true });
            card.scrollIntoView({ block: "start", behavior: "instant" });
          }
        }}
      >
        {t(onBack ? "hitl.backList" : "hitl.backRequest")}
      </Button>
    </div>
  );
}

const CHANGE = "capybara-approval-list-change";

/** Count only the pending approvals in this log, including nested tool groups.
 * The footer is sticky within its own card, so it leaves with that request. */
export function ApprovalFooter({ subject, children }: { subject: string; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const compact = useClassForm() === "compact";
  // A sticky footer on a card entering from below can cover that card's own
  // heading. Pin only once the heading has scrolled out of the reading area.
  useLayoutEffect(() => {
    const footer = ref.current;
    const head = footer?.closest('[data-part="approval-block"]')?.firstElementChild;
    if (!compact || !footer || !head || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry)
          footer.toggleAttribute(
            "data-pinned",
            !entry.isIntersecting &&
              entry.boundingClientRect.bottom <= (entry.rootBounds?.top ?? 0),
          );
      },
      { root: footer.closest(".cb-conv-scroll") },
    );
    observer.observe(head);
    return () => observer.disconnect();
  }, [compact]);
  const [position, setPosition] = useState({ index: 1, total: 1 });
  useLayoutEffect(() => {
    const root = ref.current;
    const log = root?.closest('[role="log"]');
    if (!compact || !log || !root) return;
    const refresh = () => {
      const cards = Array.from(log.querySelectorAll('[data-part="approval-footer"]')).filter(
        (c) => c.closest('[role="log"]') === log,
      );
      const index = cards.indexOf(root) + 1;
      if (index) setPosition({ index, total: cards.length });
    };
    log.addEventListener(CHANGE, refresh);
    log.dispatchEvent(new Event(CHANGE));
    return () => {
      log.removeEventListener(CHANGE, refresh);
      queueMicrotask(() => log.dispatchEvent(new Event(CHANGE)));
    };
  }, [compact]);
  if (!compact) return children;
  return (
    <div className="cb-approval-footer" ref={ref} data-part="approval-footer">
      <ApprovalContext subject={subject} {...position} />
      {children}
    </div>
  );
}
