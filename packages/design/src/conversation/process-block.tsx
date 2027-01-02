import { type JSX, type ReactNode, useId, useState } from "react";
import { guardActivation } from "../controls/activation";
import { formatDuration } from "../display/duration";
import { Markdown } from "../display/markdown";
import { Icon } from "../icons/icon";
import type { IconName } from "../icons/paths";
import { useDesignLink, useDesignLocale, useDesignT } from "../provider";
import { HitArea, WorkspaceIcon } from "../workspace/glyphs";
import { RailList, type RailRow, useRailRow } from "./process-rail";
import { Spinner } from "./prose";
import { fillCopy } from "./tool-copy";
import { ErrorDot } from "./tool-row";
import { RailPlanning } from "./working-line";

// The process block (conversation process blocks spec §1.3, §3, §4; design spec §6.16.8a): one
// run's thinking, tool calls and narration as a head (kind chips, one summary line), a rail of
// steps and a fold row; the cards that used to sit inside it are drawn outside (PendingActions).

/** A kind's mark: a line icon of the set, or an image a plugin brings. */
export type ProcessIcon = { name: IconName } | { src: string };

export type ProcessBlockProps = {
  workspace?: boolean;
  singleTool?: { extra?: ReactNode; durationMs?: number | null } | undefined;
  state: "unknown" | "running" | "waiting" | "finished" | "stopped" | "failed";
  /** A split run can close blocks before its end. Keep their statuses empty until
   * the final block can announce and the others fall silent. Defaults to announce. */
  completion?: "pending" | "silent" | "announce";
  /** Running / waiting: the current step's label. */
  current?: ReactNode;
  /**
   * Running only (ignored while waiting): the label assistive technology hears, when `current` follows a streaming call faster
   * than it should be announced. The visible `current` is then hidden from the live region and this
   * (throttled by the page) is read instead.
   */
  announce?: ReactNode;
  /** The waiting words ("Waiting for your approval") drawn in `accent` before the current step. */
  waiting?: ReactNode;
  /** Elapsed time of the run; null when unknown. */
  elapsedMs: number | null;
  summary: {
    thoughts: number;
    tools: number;
    errors: number;
    needsComputer?: boolean;
    /** False when an ended run includes pending, cancelled or interrupted calls. */
    allDone?: boolean;
    pinned?: { title: string; badge?: string };
  };
  /** The kinds the block used, first-use order; at most six are drawn as chips. */
  kinds: { key: string; icon: ProcessIcon; label: string }[];
  open: boolean;
  onToggle(): void;
  /** Number of steps outside the initial window, including when revealed. */
  foldedSteps?: number;
  allStepsOpen?: boolean;
  /** A row key, null for the fold button, undefined when focus leaves the rail. */
  onRailFocusChange?(key: string | null | undefined): void;
  onToggleSteps?(): void;
  /** The pinned state card, under the head. */
  pinned?: ReactNode;
  /** Background tasks still running after the run ended. */
  backgroundRunning?: number;
  /**
   * The rail's rows (`RailStep` / `RailSection` elements, each drawn when mounted): windowed once
   * there are many (#925). Takes the place of `children`.
   */
  rows?: readonly RailRow[];
  /** `RailStep` elements, all mounted (a short rail drawn by hand). */
  children?: ReactNode;
  /**
   * Running and no step is live (the model plans the next one): the rail ends in the planning row
   * (the capybara and the rotating caption, {@link RailPlanning}), shown even when the rail is
   * otherwise empty (the block stands from the run's start); the head reads only "Running" and
   * the time. Ignored unless `state` is `running`.
   */
  planning?: boolean;
  /** The planning row's still form (the reference set, screenshots). */
  planningStill?: boolean;
};

/** The most kind chips a head draws. */
export const MAX_PROCESS_CHIPS = 6;

/** A kind mark at `size` (14 on rails, 12 scaled to 11 in chips). */
function ProcessMark({ icon, size }: { icon: ProcessIcon; size: 12 | 14 }): JSX.Element {
  if ("src" in icon) {
    return <img className="cb-process-img" src={icon.src} alt="" width={size} height={size} />;
  }
  return <Icon name={icon.name} size={size} />;
}

function foldLabelKey(live: boolean, allStepsOpen: boolean) {
  if (live) return allStepsOpen ? "process.hideMore" : "process.more";
  return allStepsOpen ? "process.hideEarlier" : "process.earlier";
}

function buildSummaryParts(
  completed: boolean,
  unknown: boolean,
  duration: string | null,
  summary: ProcessBlockProps["summary"],
  t: ReturnType<typeof useDesignT>,
): string[] {
  const parts: string[] = [];
  if (!completed && !unknown) {
    parts.push(
      duration === null
        ? t("process.workedNoTime")
        : fillCopy(t("process.worked"), { time: duration }),
    );
  } else if (duration) {
    parts.push(duration);
  }
  if (summary.pinned) {
    parts.push([summary.pinned.title, summary.pinned.badge].filter(Boolean).join(" "));
  }
  if (summary.thoughts > 0) {
    parts.push(
      summary.thoughts === 1
        ? t("process.thoughts1")
        : fillCopy(t("process.thoughts"), { n: summary.thoughts }),
    );
  }
  if (!completed && summary.tools > 0) {
    parts.push(
      summary.tools === 1
        ? t("process.tools1")
        : fillCopy(t("process.tools"), { n: summary.tools }),
    );
  }
  return parts;
}

function ProcessLiveLine({
  state,
  waiting,
  step,
  heard,
  errors,
  elapsedMs,
}: {
  state: "running" | "waiting";
  waiting?: ReactNode;
  step?: ReactNode;
  heard?: ReactNode;
  errors: JSX.Element | null;
  elapsedMs: number | null;
}): JSX.Element {
  const t = useDesignT();
  const locale = useDesignLocale();
  return (
    <div className="cb-tool-line" data-part="tool-line">
      {state === "waiting" ? (
        <span className="cb-process-lead cb-accent-word" data-part="process-lead">
          <Icon name="hand" size={16} />
        </span>
      ) : (
        <Spinner size={16} />
      )}
      <span
        className="cb-tool-label"
        data-part="process-summary"
        aria-hidden={heard !== undefined && state === "running" ? true : undefined}
      >
        {state === "waiting" ? (
          <>
            <span className="cb-accent-word" data-part="process-waiting">
              {waiting}
            </span>
            {step ? ` · ` : null}
          </>
        ) : (
          <>
            {t("process.running")}
            {step ? ` · ` : null}
          </>
        )}
        {step}
      </span>
      {heard !== undefined && state === "running" ? (
        <span className="cb-sr-only" data-part="process-announce">
          {t("process.running")}
          {heard ? ` · ` : null}
          {heard}
        </span>
      ) : null}
      {errors}
      {elapsedMs === null ? null : (
        // a ticking timer: hidden from assistive technology so the live head does not chatter
        <span className="cb-process-time cb-faint" data-part="process-time" aria-hidden="true">
          {formatDuration(elapsedMs, locale, { live: true })}
        </span>
      )}
    </div>
  );
}

function WorkspaceProcessLine({
  tool,
  elapsedMs,
  label,
  open,
  railId,
  onToggle,
  errors,
}: {
  tool: ProcessBlockProps["singleTool"];
  elapsedMs: number | null;
  label: string;
  open: boolean;
  railId: string;
  onToggle(): void;
  errors: JSX.Element | null;
}) {
  const locale = useDesignLocale();
  const ms = tool?.durationMs ?? elapsedMs;
  const meta = ms === null ? undefined : formatDuration(ms, locale, { live: ms >= 1000 });
  const name = typeof tool?.extra === "string" && !errors ? tool.extra : undefined;
  return (
    <button
      type="button"
      className="cb-ws-tool"
      data-part="tool-row"
      aria-expanded={open}
      aria-controls={open ? railId : undefined}
      onKeyDownCapture={guardActivation}
      onClick={onToggle}
    >
      <WorkspaceIcon name="chevron-right" size={14} />
      <span className="cb-ws-cut">{name || label}</span>
      {meta && <span className="cb-ws-hide">· {meta}</span>}
      {errors}
      <HitArea />
    </button>
  );
}

function ProcessIdleLine({
  workspace,
  tool,
  elapsedMs,
  summary,
  state,
  kinds,
  open,
  railId,
  onToggle,
  completedLabel,
  stateWord,
  parts,
  errors,
}: {
  workspace: boolean | undefined;
  tool: ProcessBlockProps["singleTool"];
  elapsedMs: number | null;
  summary: ProcessBlockProps["summary"];
  state: "unknown" | "finished" | "stopped" | "failed";
  kinds: ProcessBlockProps["kinds"];
  open: boolean;
  railId: string;
  onToggle(): void;
  completedLabel: string;
  stateWord: string;
  parts: string[];
  errors: JSX.Element | null;
}): JSX.Element {
  const t = useDesignT();
  if (workspace && state === "finished" && summary.tools > 0) {
    const parts = buildSummaryParts(true, false, null, summary, t);
    const count =
      summary.tools === 1
        ? t("process.tools1")
        : fillCopy(t("process.tools"), { n: summary.tools });
    return (
      <WorkspaceProcessLine
        tool={tool}
        label={[completedLabel || count, ...parts].join(" · ")}
        elapsedMs={elapsedMs}
        open={open}
        railId={railId}
        onToggle={onToggle}
        errors={errors}
      />
    );
  }
  const chips = kinds.slice(0, MAX_PROCESS_CHIPS);
  return (
    <button
      type="button"
      className="cb-tool-line"
      data-part="tool-line"
      aria-live="off"
      aria-expanded={open}
      aria-controls={open ? railId : undefined}
      onClick={onToggle}
    >
      {chips.length > 0 ? (
        <span className="cb-process-chips" data-part="process-chips">
          {chips.map((k) => (
            <span
              key={k.key}
              className="cb-process-chip"
              data-part="process-chip"
              data-kind={k.key}
              role="img"
              aria-label={k.label}
              title={k.label}
            >
              <ProcessMark icon={k.icon} size={12} />
            </span>
          ))}
        </span>
      ) : null}
      <span className="cb-tool-label" data-part="process-summary">
        {completedLabel && <span className="cb-process-completed">{completedLabel}</span>}
        {completedLabel && parts.length > 0 ? " · " : null}
        {parts.join(" · ")}
      </span>
      {errors}
      {state === "stopped" || state === "unknown" ? (
        <span className="cb-process-word cb-muted" data-part="process-state-word">
          {stateWord}
        </span>
      ) : null}
      {state === "failed" ? (
        <span className="cb-process-word cb-fail-word" data-part="process-state-word">
          {stateWord}
        </span>
      ) : null}
      <Icon name={open ? "chevron-down" : "chevron-right"} size={12} />
    </button>
  );
}

function ProcessRailSection({
  railId,
  open,
  live,
  plans,
  planningStill,
  foldedSteps,
  allStepsOpen,
  onRailFocusChange,
  onToggleSteps,
  rows,
  children,
}: {
  railId: string;
  open: boolean;
  live: boolean;
  plans: boolean;
  planningStill?: boolean | undefined;
  foldedSteps?: number | undefined;
  allStepsOpen: boolean;
  onRailFocusChange?: ProcessBlockProps["onRailFocusChange"];
  onToggleSteps?: ProcessBlockProps["onToggleSteps"];
  rows?: readonly RailRow[] | undefined;
  children?: ReactNode;
}): JSX.Element {
  const t = useDesignT();
  const foldLabel = foldLabelKey(live, allStepsOpen);
  const railRows =
    rows !== undefined && plans
      ? [
          ...(open ? rows : []),
          {
            key: "planning",
            render: () => <RailPlanning still={planningStill === true} />,
          },
        ]
      : rows;
  return (
    <div
      id={railId}
      className="cb-process-rail"
      data-part="process-rail"
      onFocusCapture={(event) =>
        onRailFocusChange?.(
          event.target.closest("[data-rail-key]")?.getAttribute("data-rail-key") ?? null,
        )
      }
      onBlurCapture={(event) => {
        // When moving within the rail, let the next focus event choose the row.
        if (!event.currentTarget.contains(event.relatedTarget)) onRailFocusChange?.(undefined);
      }}
    >
      {open && foldedSteps !== undefined && foldedSteps > 0 ? (
        <button
          type="button"
          className="cb-process-fold"
          data-part="process-fold"
          aria-expanded={allStepsOpen}
          onClick={onToggleSteps}
        >
          <span className="cb-rail-gutter" aria-hidden="true">
            <Icon name={allStepsOpen !== live ? "chevron-down" : "chevron-up"} size={12} />
          </span>
          <span>
            {foldedSteps === 1
              ? t(`${foldLabel}1`)
              : fillCopy(t(foldLabel), {
                  n: foldedSteps,
                })}
          </span>
        </button>
      ) : null}
      {railRows !== undefined ? (
        <RailList rows={railRows} />
      ) : (
        <>
          {open ? children : null}
          {plans ? <RailPlanning still={planningStill === true} /> : null}
        </>
      )}
    </div>
  );
}

function terminalLabels(
  state: ProcessBlockProps["state"],
  completed: boolean,
  tools: number,
  t: ReturnType<typeof useDesignT>,
) {
  let completedLabel = "";
  if (completed) {
    completedLabel =
      tools === 1 ? t("process.completed1") : fillCopy(t("process.completed"), { n: tools });
  }
  let stateWord = "";
  if (state === "unknown") stateWord = t("process.unknown");
  if (state === "stopped") stateWord = t("process.stopped");
  if (state === "failed") stateWord = t("run.failed");
  return { completedLabel, stateWord };
}

// Firefox and Orca can skip the live line when a disclosure button replaces it.
// Orca can coalesce simultaneous status changes across blocks, so use a
// polite, atomic live region without role="status". Announce only the first terminal
// summary. If it changes, retire the stale copy until the next run.
function useCompletionAnnouncement(
  live: boolean,
  completion: ProcessBlockProps["completion"],
  words: string[],
) {
  const [phase, setPhase] = useState<"history" | "live" | { message: string | null }>(
    live ? "live" : "history",
  );
  if (live) {
    if (phase !== "live") setPhase("live");
  } else if (phase !== "history") {
    if (phase === "live" && completion === "pending")
      return { headLive: "off", message: "" } as const;
    const message = completion === "announce" ? words.filter(Boolean).join(" · ") : null;
    if (phase === "live") setPhase({ message });
    else if (phase.message !== null && phase.message !== message) setPhase({ message: null });
  }
  if (phase === "live") return { headLive: "polite", message: "" } as const;
  if (phase === "history") return { headLive: "polite", message: null } as const;
  return { headLive: "off", message: phase.message } as const;
}

export function ProcessBlock({
  workspace,
  singleTool,
  state,
  completion = "announce",
  current,
  announce,
  waiting,
  elapsedMs,
  summary,
  kinds,
  open,
  onToggle,
  foldedSteps,
  allStepsOpen = false,
  onRailFocusChange,
  onToggleSteps,
  pinned,
  backgroundRunning,
  rows,
  children,
  planning,
  planningStill,
}: ProcessBlockProps): JSX.Element {
  const t = useDesignT();
  const locale = useDesignLocale();
  const railId = useId();
  const live = state === "running" || state === "waiting";
  // the planning row is the rail's last row; while it stands the head names no step
  const plans = planning === true && state === "running";
  const step = plans ? undefined : current;
  const heard = plans ? undefined : announce;

  const completed =
    state === "finished" && summary.tools > 0 && summary.errors === 0 && summary.allDone !== false;
  const duration = elapsedMs === null ? null : formatDuration(elapsedMs, locale);
  const parts = buildSummaryParts(completed, state === "unknown", duration, summary, t);

  const errorLabel =
    summary.errors === 1
      ? t("tool.errorCount1")
      : fillCopy(t("tool.errorCount"), { n: summary.errors });

  const errors =
    summary.errors > 0 ? (
      <span className="cb-tool-errors" data-part="tool-errors">
        <ErrorDot label={errorLabel} />
        <span aria-hidden="true">{summary.errors}</span>
        {summary.needsComputer && <span>{t("tool.computerRequired")}</span>}
      </span>
    ) : null;

  const { completedLabel, stateWord } = terminalLabels(state, completed, summary.tools, t);
  const announcement = useCompletionAnnouncement(live, completion, [
    completedLabel,
    ...parts,
    summary.errors > 0 ? errorLabel : "",
    stateWord,
  ]);

  const line = live ? (
    <ProcessLiveLine
      state={state}
      waiting={waiting}
      step={step}
      heard={heard}
      errors={errors}
      elapsedMs={elapsedMs}
    />
  ) : (
    <ProcessIdleLine
      workspace={workspace}
      tool={singleTool}
      elapsedMs={elapsedMs}
      summary={summary}
      state={state}
      kinds={kinds}
      open={open}
      railId={railId}
      onToggle={onToggle}
      completedLabel={completedLabel}
      stateWord={stateWord}
      parts={parts}
      errors={errors}
    />
  );

  return (
    <div className="cb-process" data-part="process-block" data-state={state}>
      <div className="cb-process-head" data-part="process-head" aria-live={announcement.headLive}>
        {line}
      </div>
      {announcement.message !== null && (
        <span
          className="cb-sr-only"
          data-part="process-completion"
          aria-live="polite"
          aria-atomic="true"
        >
          {announcement.message}
        </span>
      )}
      {backgroundRunning !== undefined && backgroundRunning > 0 ? (
        <div className="cb-process-bg cb-faint" data-part="process-background">
          {backgroundRunning === 1
            ? t("process.background1")
            : fillCopy(t("process.background"), { n: backgroundRunning })}
        </div>
      ) : null}
      {pinned ? (
        <div className="cb-process-pinned" data-part="process-pinned">
          {pinned}
        </div>
      ) : null}
      {open || plans ? (
        <ProcessRailSection
          railId={railId}
          open={open}
          live={live}
          plans={plans}
          planningStill={planningStill}
          foldedSteps={foldedSteps}
          allStepsOpen={allStepsOpen}
          onRailFocusChange={onRailFocusChange}
          onToggleSteps={onToggleSteps}
          rows={rows}
        >
          {children}
        </ProcessRailSection>
      ) : null}
    </div>
  );
}

export type RailStepProps = {
  /**
   * The step's mark in the gutter: its kind icon, or a bare dot (narration). Always the kind, live
   * or not: the block's head carries the spinner and a live row says its state in words (§6.16.8a).
   */
  icon: ProcessIcon | "dot";
  children: ReactNode;
};

/** One step of the rail: a 20 px gutter holding the icon on the rule, and the step's row. */
export function RailStep({ icon, children }: RailStepProps): JSX.Element {
  // its place on the rail, when a RailList draws it
  const row = useRailRow();
  const mark =
    icon === "dot" ? (
      <span className="cb-rail-dot" data-part="rail-dot" />
    ) : (
      <ProcessMark icon={icon} size={14} />
    );
  return (
    <div className="cb-rail-step" data-part="rail-step" {...row}>
      <span className="cb-rail-gutter" data-part="rail-gutter" aria-hidden="true">
        {mark}
      </span>
      <div className="cb-rail-body">{children}</div>
    </div>
  );
}

/**
 * A narration step's text (§1.3): `prose-small` in `muted`, the dot in the gutter holds the place.
 * A string is the model's Markdown, rendered compactly (inline code, bold, links, lists).
 */
export function RailText({ children }: { children: ReactNode }): JSX.Element {
  return (
    <div className="cb-rail-say" data-part="rail-text">
      {typeof children === "string" ? <Markdown text={children} /> : children}
    </div>
  );
}

export type PendingAction = {
  key: string;
  icon: ProcessIcon;
  title: string;
  description?: string;
  /** A link to the page where it is done, or a button that starts it here (`busy` while it runs). */
  action: { label: string; href: string } | { label: string; onClick(): void; busy?: boolean };
};

/**
 * Things that need the person but do not block the run (handoffs; spec §4): one box under the
 * block, rows divided by hairlines; with two or more a first line says the run carried on. Each
 * row's action is a link to its page, or a button that starts it in place (a connection).
 */
export function PendingActions({ items }: { items: PendingAction[] }): JSX.Element | null {
  const t = useDesignT();
  // the app's link: a page link navigates on the client, like every other design link
  const Link = useDesignLink();
  if (items.length === 0) return null;
  return (
    <div className="cb-pending" data-part="pending-actions">
      {items.length >= 2 ? (
        <div className="cb-pending-many" data-part="pending-many">
          {fillCopy(t("pending.many"), { n: items.length })}
        </div>
      ) : null}
      <ul className="cb-pending-list">
        {items.map((it) => (
          <li key={it.key} className="cb-pending-item" data-part="pending-item">
            <span className="cb-pending-icon" aria-hidden="true">
              <ProcessMark icon={it.icon} size={14} />
            </span>
            <span className="cb-pending-text">
              <span className="cb-pending-title" data-part="pending-title">
                {it.title}
              </span>
              {it.description ? (
                <span className="cb-pending-desc" data-part="pending-desc">
                  {it.description}
                </span>
              ) : null}
            </span>
            {"href" in it.action ? (
              <Link className="cb-pending-action" data-part="pending-action" href={it.action.href}>
                {it.action.label}
              </Link>
            ) : (
              <button
                type="button"
                className="cb-pending-action"
                data-part="pending-action"
                disabled={it.action.busy === true}
                aria-busy={it.action.busy === true ? true : undefined}
                onClick={it.action.onClick}
              >
                {it.action.label}
              </button>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}
