import { type JSX, type ReactNode, useId, useLayoutEffect, useRef, useState } from "react";
import { IconButton } from "../../controls/button";
import { formatDuration } from "../../display/duration";
import type { Locale } from "../../i18n";
import { Icon } from "../../icons/icon";
import { useDesignLocale, useDesignT } from "../../provider";
import { type AgentMapStatus, agentMapTokens, StatusDot } from "../agent-status";
import { fillCopy } from "../tool-copy";
import { endedMs, isSubagentActive, type SubagentRowData, type SubagentStatus } from "./types";

// ── Sub-agent row ───────────────────────────────────────────────────────────

/** What the row's end shows (the tree and `subagent_progress` feed it). */
export type AgentCallState = {
  status: AgentMapStatus;
  /** The child's current tool summary while it works (e.g. "Bash running check script"). */
  current?: string;
  /** The child's time, shown once it has ended. */
  durationMs?: number;
  /** The child's tokens, shown once it has ended. */
  tokens?: number;
  /** The child runs in the background (default); false: the neutral "Running" copy. */
  background?: boolean;
  /** Why the call was refused before any child ran: shown after "Failed" instead of time. */
  refusal?: string;
};

export type SubagentRowProps = {
  /** The child's kind tag ("Explore"). */
  agentType: string;
  /** The task name (the dispatch's `description`). */
  description: string;
  /** The dispatch prompt (none: the name is a plain label, there is nothing to open). */
  prompt?: string;
  state: AgentCallState;
  /** Opens the child in the agent map (level 2); absent (no child): no button. */
  onOpen?: () => void;
  /** The prompt starts open (uncontrolled). */
  defaultExpanded?: boolean;
};

function finishStatusWord(
  status: Exclude<AgentMapStatus, "running" | "waiting">,
  t: ReturnType<typeof useDesignT>,
): ReactNode {
  switch (status) {
    case "failed":
      return (
        <span className="cb-fail-word" data-part="fail-word">
          {t("tool.failed")}
        </span>
      );
    case "limit":
      return (
        <span className="cb-warn-word" data-part="limit-word">
          {t("agentMap.status.limit")}
        </span>
      );
    case "aborted":
      return t("subagent.stopped");
    default:
      return t("agentMap.status.completed");
  }
}

/** The row's end: the latest action while the child works, the end state words once it ended. */
function stateText(
  state: AgentCallState,
  t: ReturnType<typeof useDesignT>,
  locale: Locale,
): ReactNode {
  const { status } = state;
  if (status === "running" || status === "waiting") {
    const key = state.background === false ? (`${status}Fg` as const) : status;
    return state.current !== undefined && state.current !== ""
      ? fillCopy(t(`agentMap.call.${key}`), { current: state.current })
      : t(`agentMap.call.${key}Idle`);
  }
  const word = finishStatusWord(status, t);
  const rest =
    state.refusal !== undefined
      ? [state.refusal.split("\n")[0] ?? ""]
      : [
          ...(state.durationMs !== undefined ? [formatDuration(state.durationMs, locale)] : []),
          ...(state.tokens !== undefined ? [agentMapTokens(state.tokens, locale)] : []),
        ];
  return (
    <>
      {word}
      {rest.length > 0 ? ` · ${rest.join(" · ")}` : null}
    </>
  );
}

/**
 * One sub-agent in the stream as one row (§6.16.15): the status dot of the agent map, "kind · name"
 * as the toggle of the task prompt (a chevron after it), the latest action at the end and a dense
 * button opening the child in the agent map. Open, the prompt stands under the row in one `panel`
 * box: its label, the text clamped to four lines (measured, again on resize) with "Show more /
 * Show less", and the map link. Below 600 the action takes a second line under the name.
 */
export function SubagentRow({
  agentType,
  description,
  prompt,
  state,
  onOpen,
  defaultExpanded,
}: SubagentRowProps): JSX.Element {
  const t = useDesignT();
  const locale = useDesignLocale();
  const [open, setOpen] = useState(defaultExpanded === true);
  const [more, setMore] = useState(false);
  const [overflows, setOverflows] = useState(false);
  const textRef = useRef<HTMLParagraphElement>(null);
  const id = useId();
  const hasPrompt = prompt !== undefined && prompt !== "";
  const shown = hasPrompt && open;
  // "Show more" appears only when the four clamped lines hide something (measured, and again on
  // resize); an expanded prompt keeps it so it can fold back.
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new prompt must be measured again
  useLayoutEffect(() => {
    const el = textRef.current;
    if (!el || more) return;
    const measure = () => setOverflows(el.scrollHeight > el.clientHeight + 1);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [prompt, more, shown]);

  const { status } = state;
  const action = stateText(state, t, locale);
  const label = (
    <span className="cb-subline-text" data-part="subagent-name">
      <span className="cb-subline-kind" data-part="subagent-kind">
        {agentType}
      </span>
      <span className="cb-subline-sep"> · </span>
      <span className="cb-subline-name" data-part="subagent-desc">
        {description}
      </span>
    </span>
  );
  const openLabel = t("agentMap.call.open");
  return (
    <div
      className="cb-subline-item"
      data-part="subagent-row"
      data-status={status}
      data-open={shown ? "true" : undefined}
    >
      <div className="cb-subline" data-part="subagent-line" data-status={status}>
        <StatusDot status={status} />
        {hasPrompt ? (
          <button
            type="button"
            className="cb-subline-label cb-subline-toggle"
            data-part="subagent-toggle"
            aria-expanded={open}
            aria-controls={open ? `${id}-prompt` : undefined}
            onClick={() => setOpen((o) => !o)}
          >
            {label}
            <Icon name={open ? "chevron-up" : "chevron-down"} size={12} />
          </button>
        ) : (
          <span className="cb-subline-label">{label}</span>
        )}
        <span
          className="cb-subline-action"
          data-part="subagent-action"
          {...(state.refusal !== undefined ? { title: state.refusal } : {})}
        >
          {action}
        </span>
        {onOpen ? (
          <IconButton
            part="subagent-open"
            density="dense"
            label={openLabel}
            icon={<Icon name="file-text" size={14} />}
            onClick={onOpen}
          />
        ) : null}
      </div>
      {shown ? (
        <div id={`${id}-prompt`} className="cb-subline-prompt" data-part="subagent-prompt">
          <span className="cb-subline-prompt-label" data-part="subagent-prompt-label">
            {t("agentMap.call.prompt")}
          </span>
          <p
            ref={textRef}
            id={`${id}-text`}
            className="cb-subline-prompt-text"
            data-part="subagent-prompt-text"
            data-clamped={more ? "false" : "true"}
          >
            {prompt}
          </p>
          <div className="cb-subline-prompt-foot">
            {more || overflows ? (
              <button
                type="button"
                className="cb-link-btn"
                data-part="subagent-prompt-more"
                aria-expanded={more}
                aria-controls={`${id}-text`}
                onClick={() => setMore((m) => !m)}
              >
                {t(more ? "agentMap.call.less" : "agentMap.call.more")}
                <Icon name={more ? "chevron-up" : "chevron-down"} size={12} />
              </button>
            ) : null}
            <span className="cb-grow" />
            {onOpen ? (
              <button
                type="button"
                className="cb-link-btn"
                data-part="subagent-prompt-open"
                onClick={onOpen}
              >
                {openLabel}
              </button>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  );
}

/** A sub-agent row as its state: a queued child already works in the background. */
export function callState(r: SubagentRowData): AgentCallState {
  const background = r.background === false ? { background: false } : {};
  if (isSubagentActive(r)) {
    return {
      status: r.status === "waiting" ? "waiting" : "running",
      ...(r.current !== undefined ? { current: r.current } : {}),
      ...background,
    };
  }
  const ms = endedMs(r);
  return {
    status: r.status as Exclude<SubagentStatus, "queued" | "running" | "waiting">,
    ...(ms !== undefined ? { durationMs: ms } : {}),
    ...(r.tokens !== undefined ? { tokens: r.tokens } : {}),
    ...(r.refusal !== undefined ? { refusal: r.refusal } : {}),
    ...background,
  };
}
