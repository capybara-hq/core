import { useEffect, useLayoutEffect, useRef } from "react";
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

const overlays = [
  '[aria-modal="true"]',
  '[role="dialog"]',
  '[role="alertdialog"]',
  "dialog[open]",
  '[role="menu"]',
  '[role="listbox"]',
  '[data-part="composer-picker-panel"]',
  '[data-part="principal-picker-panel"]',
].join(",");
function visible(element: Element) {
  if (element.closest("[hidden], dialog:not([open])") || element.matches('[data-state="closed"]'))
    return false;
  if (element.checkVisibility)
    return element.checkVisibility({ visibilityProperty: true, opacityProperty: true });
  for (let node: Element | null = element; node; node = node.parentElement) {
    const style = getComputedStyle(node);
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0")
      return false;
  }
  return true;
}

function shortcutAction(event: KeyboardEvent) {
  if (
    event.defaultPrevented ||
    event.repeat ||
    isCompositionKey(event) ||
    event.shiftKey ||
    event.altKey ||
    event.ctrlKey
  )
    return;
  const allow = event.metaKey && event.key === "Enter";
  if (!allow && (event.metaKey || event.key !== "Escape")) return;
  return allow ? "allow" : "deny";
}

function shortcutTarget(event: KeyboardEvent, card: HTMLElement) {
  const action = shortcutAction(event);
  if (!action) return;
  const doc = card.ownerDocument;
  if (
    !card.isConnected ||
    doc.visibilityState === "hidden" ||
    card.closest('[inert], [aria-hidden="true"]') ||
    !visible(card)
  )
    return;
  if (Array.from(doc.querySelectorAll(overlays)).some(visible)) return;
  const focus = doc.activeElement;
  if (focus && focus !== doc.body && focus !== doc.documentElement) {
    if (!card.contains(focus)) return;
  } else {
    if (Array.from(doc.querySelectorAll("[data-conversation-panel]")).some(visible)) return;
    if (Array.from(doc.querySelectorAll(pending)).filter(visible).length !== 1) return;
  }
  const button = card.querySelector<HTMLButtonElement>(`button[data-local-key="${action}"]`);
  if (!button || button.disabled || !visible(button)) return;
  return { action, button, focus, content: card.textContent };
}

function useShortcuts(review: ApprovalBlockProps["externalReview"]) {
  const ref = useRef<HTMLDivElement>(null);
  // Even identical-looking text may belong to different verified evidence.
  const revision = useRef({ id: review?.id, text: review?.text });
  useLayoutEffect(() => {
    revision.current = { id: review?.id, text: review?.text };
  }, [review?.id, review?.text]);
  useEffect(() => {
    const card = ref.current;
    const win = card?.ownerDocument.defaultView;
    if (!card || !win) return;
    const targets = new WeakMap<
      KeyboardEvent,
      NonNullable<ReturnType<typeof shortcutTarget>> & { revision: typeof revision.current }
    >();
    function capture(event: KeyboardEvent) {
      if (!card || isCompositionKey(event)) return;
      const target = shortcutTarget(event, card);
      if (target) targets.set(event, { ...target, revision: revision.current });
      else if (
        event.metaKey &&
        event.key === "Enter" &&
        event.target instanceof Element &&
        card.contains(event.target) &&
        event.target.closest("button")
      )
        event.preventDefault();
    }
    function key(event: KeyboardEvent) {
      const before = targets.get(event);
      if (!card || !before) return;
      const after = shortcutTarget(event, card);
      // Block native Enter activation on a focused button even when a layer
      // opened or the evidence changed during this key press.
      if (before.action === "allow") event.preventDefault();
      if (
        !after ||
        before.revision !== revision.current ||
        before.action !== after.action ||
        before.button !== after.button ||
        before.focus !== after.focus ||
        before.content !== after.content
      )
        return;
      event.preventDefault();
      after.button.click();
    }
    win.addEventListener("keydown", capture, true);
    win.addEventListener("keydown", key);
    return () => {
      win.removeEventListener("keydown", capture, true);
      win.removeEventListener("keydown", key);
    };
  }, []);
  return ref;
}

export function LocalApproval({
  approval,
  local,
  actions: offered,
  busy,
}: {
  approval: Pick<ApprovalBlockProps, "externalReview" | "summary" | "tool">;
  local: NonNullable<ApprovalBlockProps["local"]>;
  actions: NonNullable<ApprovalBlockProps["actions"]>;
  busy: boolean;
}) {
  const t = useDesignT();
  const root = useShortcuts(approval.externalReview);
  const wide = useClassForm() === "wide";
  const haptics = useHaptics();
  const { externalReview, tool, summary } = approval;
  const text = externalReview?.text ?? "";
  const { title, rows, actions } = reviewFields(text, tool, t, offered, local);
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
        {local.avatar && <Avatar value={local.avatar} size={16} name={tool} />}
        <strong className="cb-hcard-strong" data-part="card-title">
          {title}
        </strong>
      </div>
      {externalReview && <ApprovalCode review={review} external={rows} />}
      {local.status && <div className="cb-local-warning">{local.status}</div>}
      {summary && (
        <div className="cb-local-warning cb-muted" data-part="summary">
          <Icon name="triangle-alert" size={14} /> <span>{summary}</span>
        </div>
      )}
      <ApprovalFooter subject={title} hideSingleContext>
        <div className="cb-local-bar">
          {local.place && (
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
