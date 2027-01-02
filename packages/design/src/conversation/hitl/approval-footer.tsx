import { type ReactNode, useLayoutEffect, useRef, useState } from "react";
import { Button } from "../../controls/button";
import { useDesignT } from "../../provider";
import { useClassForm } from "../../shell/class-forms";
import { fillCopy } from "../tool-copy";
import { compactCommand } from "./approval-text";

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
        <strong className="cb-small">{compactCommand(subject)}</strong>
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

type Position = Pick<ApprovalPosition, "index" | "total">;
const positions = new WeakMap<Element, (position: Position) => void>();
const scheduled = new WeakSet<Element>();

// Each log needs only one DOM-order scan after all mounts and removals in a commit.
function schedulePositions(log: Element) {
  if (scheduled.has(log)) return;
  scheduled.add(log);
  queueMicrotask(() => {
    scheduled.delete(log);
    const cards = Array.from(log.querySelectorAll('[data-part="approval-footer"]')).filter(
      (card) => positions.has(card) && card.closest('[role="log"]') === log,
    );
    for (const [index, card] of cards.entries()) {
      positions.get(card)?.({ index: index + 1, total: cards.length });
    }
  });
}

/** Count only the pending approvals in this log, including nested tool groups.
 * The footer is sticky within its own card, so it leaves with that request. */
export function ApprovalFooter({
  subject,
  children,
  hideSingleContext,
}: {
  subject: string;
  children: ReactNode;
  hideSingleContext?: boolean;
}) {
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
    return () => {
      observer.disconnect();
      footer.removeAttribute("data-pinned");
    };
  }, [compact]);
  const [position, setPosition] = useState({ index: 1, total: 1 });
  useLayoutEffect(() => {
    const root = ref.current;
    const log = root?.closest('[role="log"]');
    if (!compact || !log || !root) return;
    positions.set(root, (next) =>
      setPosition((previous) =>
        previous.index === next.index && previous.total === next.total ? previous : next,
      ),
    );
    schedulePositions(log);
    return () => {
      positions.delete(root);
      schedulePositions(log);
    };
  }, [compact]);
  // Preserve the parent of the focused action across every size-class transition.
  return (
    <div
      className="cb-approval-footer"
      ref={ref}
      data-part="approval-footer"
      data-compact={compact || undefined}
    >
      {hideSingleContext && position.total === 1 ? null : (
        <ApprovalContext subject={subject} {...position} />
      )}
      {children}
    </div>
  );
}
