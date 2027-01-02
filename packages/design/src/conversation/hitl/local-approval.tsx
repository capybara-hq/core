import { useEffect, useRef } from "react";
import { isCompositionKey } from "../../controls/activation";
import { Button } from "../../controls/button";
import { Avatar } from "../../display/avatar";
import { Icon } from "../../icons/icon";
import { useHaptics } from "../../native";
import { useDesignT } from "../../provider";
import { useClassForm } from "../../shell/class-forms";
import { ApprovalFooter } from "./approval-footer";
import { ApprovalCode, reviewActions, useApprovalText, visibleCommand } from "./approval-text";
import type { ApprovalBlockProps } from "./approval-types";
import { reviewFields } from "./review-fields";
import { stackActions } from "./shared";

const pending = '[data-part="approval-block"][data-pending]';

function shortcutTarget(event: KeyboardEvent, card: HTMLElement) {
  const doc = card.ownerDocument;
  if (
    event.defaultPrevented ||
    event.repeat ||
    isCompositionKey(event) ||
    doc.visibilityState === "hidden" ||
    event.shiftKey ||
    event.altKey ||
    event.ctrlKey
  )
    return;
  const allow = event.metaKey && event.key === "Enter";
  if (!allow && (event.metaKey || event.key !== "Escape")) return;
  const target = event.target instanceof Element ? event.target : doc.activeElement;
  if (
    target?.closest(
      'input, textarea, select, [contenteditable], [role="textbox"], [role="menu"], [role="dialog"]',
    )
  )
    return;
  if (card.closest('[inert], [aria-hidden="true"]') || doc.querySelector('[aria-modal="true"]'))
    return;
  const focused = target?.closest(pending) ?? doc.activeElement?.closest(pending);
  if (focused ? focused !== card : doc.querySelectorAll(pending).length !== 1) return;
  return allow ? "allow" : "deny";
}

function useShortcuts() {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const card = ref.current;
    if (!card) return;
    const doc = card.ownerDocument;
    function key(event: KeyboardEvent) {
      if (!card) return;
      const action = shortcutTarget(event, card);
      if (!action) return;
      const button = card.querySelector<HTMLButtonElement>(`button[data-local-key="${action}"]`);
      // Suppress the browser's Enter on a focused reject/expand control too.
      event.preventDefault();
      // Use the actual control so replacement and stale gesture guards still apply.
      button?.click();
    }
    doc.addEventListener("keydown", key);
    return () => doc.removeEventListener("keydown", key);
  }, []);
  return ref;
}

export function LocalApproval({
  approval,
  actions,
  busy,
}: {
  approval: ApprovalBlockProps;
  actions: NonNullable<ApprovalBlockProps["actions"]>;
  busy: boolean;
}) {
  const t = useDesignT();
  const root = useShortcuts();
  const wide = useClassForm() === "wide";
  const haptics = useHaptics();
  const { local, externalReview, tool, summary } = approval;
  const text = externalReview?.text ?? "";
  const { title, rows } = reviewFields(text, local?.title ?? "", tool, t, local?.projectPath);
  const review = useApprovalText(text, externalReview?.id, local, rows);
  const reject = actions.filter((a) => a.kind === "reject");
  const deny = reject.find((a) => a.deny) ?? reject[0];
  const grants = actions.filter((a) => a.kind !== "reject");
  const primary = grants.find((a) => a.kind === "once") ?? grants.find((a) => a.kind === "turn");
  grants.sort((a, b) => Number(b === primary) - Number(a === primary));
  const buttons = reviewActions(
    review,
    grants.map((action) => {
      const main = action === primary;
      return (
        <Button
          key={action.id}
          data-approval-grant=""
          variant={main ? "primary" : "default"}
          data-local-key={main ? "allow" : undefined}
          aria-label={action.label}
          {...(main ? { shortcut: "⌘↵", "aria-keyshortcuts": "Meta+Enter" } : {})}
          disabled={busy || action.disabled === true}
          onClick={() => {
            haptics("success");
            action.onSelect();
          }}
        >
          {action.label}
        </Button>
      );
    }),
    true,
  );
  return (
    // biome-ignore lint/a11y/useSemanticElements: same group semantics as the shared approval block
    <div
      ref={root}
      className="cb-hcard cb-local-approval"
      data-part="approval-block"
      data-pending="true"
      role="group"
      aria-label={title}
    >
      <div className="cb-hcard-head">
        {local?.avatar && <Avatar value={local.avatar} size={16} name={tool} />}
        <strong className="cb-hcard-strong" data-part="card-title">
          {title}
        </strong>
      </div>
      {externalReview && <ApprovalCode review={review} external={rows} />}
      {local?.status && <div className="cb-local-warning">{local.status}</div>}
      {summary && (
        <div className="cb-local-warning cb-muted" data-part="summary">
          <Icon name="triangle-alert" size={14} /> <span>{summary}</span>
        </div>
      )}
      <ApprovalFooter subject={title} hideSingleContext>
        <div className="cb-local-bar">
          {local?.place && (
            <span data-part="command-location" className="cb-small cb-faint">
              {visibleCommand(local.place)}
            </span>
          )}
          <div
            className="cb-hcard-actions"
            data-stack={stackActions(buttons.length + reject.length)}
          >
            {reject.map((action) => (
              <Button
                key={action.id}
                variant={wide && action.deny ? "ghost" : "default"}
                disabled={busy || action.disabled === true}
                aria-label={action.label}
                {...(action === deny
                  ? { shortcut: "Esc", "aria-keyshortcuts": "Escape", "data-local-key": "deny" }
                  : {})}
                onClick={action.onSelect}
              >
                {action.label}
              </Button>
            ))}
            {buttons}
          </div>
        </div>
      </ApprovalFooter>
    </div>
  );
}
