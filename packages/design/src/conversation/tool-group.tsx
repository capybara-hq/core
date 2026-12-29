import { Fragment, type JSX, type ReactNode, useCallback, useId, useRef, useState } from "react";
import { formatDuration } from "../display/duration";
import { Icon } from "../icons/icon";
import { useDesignLocale } from "../provider";
import { useClock } from "./clock";
import { Spinner } from "./prose";
import { summaryParts } from "./tool-copy";
import {
  type CommandPreview,
  ErrorDot,
  hasDetail,
  isLive,
  isStreaming,
  isWaiting,
  plainCommand,
  StreamMark,
  StreamProgress,
  ToolBox,
  ToolDetail,
  ToolFacts,
  ToolLabel,
  ToolLink,
  ToolMeta,
  ToolRow,
  type ToolRowData,
  useRowOpen,
  WaitingWord,
} from "./tool-row";

export type ToolGroupProps = {
  /** Supplied only by the process rail, independently of how many earlier steps are visible. */
  recent?: boolean;
  /** Manual-only inputs and saved choices follow each call across changes in group size. */
  commandPreviewFor?(rowId: string): CommandPreview;
  /** Consecutive calls (one call renders as a single tool line). */
  rows: ToolRowData[];
  /**
   * Controlled open state; a running group is always open. Uncontrolled, a single call's line is
   * open while its detail is live until the person toggles it (§6.16.9 "Opens by itself").
   */
  open?: boolean;
  onToggle?(): void;
  /** Rows open at first (uncontrolled; the other rows open while their detail is live). */
  defaultOpenRows?: string[];
  onViewAll?(rowId: string): void;
  onCopy?(rowId: string): void;
  /** A result image's thumbnail on a row was clicked (its index in the row's `detail.images`). */
  onOpenImage?(rowId: string, index: number): void;
  /** A row's thumbnail failed to load. */
  onImageError?(id: string): void;
  /** The clock for running rows (the caller re-renders each second). */
  now?: number;
  /** Replaces the rows inside the box. */
  children?: ReactNode;
  /**
   * Drawn as a step of a process rail (§6.16.8a): the rail's gutter shows the step's kind icon and
   * the block's head the spinner, so a single running line and a running group header draw no
   * spinner of their own (they say it in words and the time); rows inside a group keep theirs,
   * telling the concurrent calls apart.
   */
  inRail?: boolean;
};

/** Live and not waiting for a person: the calls that draw a spinner and a timer. */
const isRunning = (r: ToolRowData) => isLive(r) && !isWaiting(r);

type RowCallbacksFn = (rowId: string) => {
  onViewAll?: () => void;
  onCopy?: () => void;
  onOpenImage?: (i: number) => void;
  onImageError?: (id: string) => void;
};

function singleToolLead(running: boolean, inRail: boolean | undefined, streaming: boolean) {
  if (running && !inRail) return <Spinner size={16} />;
  if (streaming) return <StreamMark />;
  return null;
}

function SingleToolHeader({
  single,
  expandable,
  streaming,
  isOpen,
  id,
  lineButton,
  toggle,
  label,
}: {
  single: ToolRowData;
  expandable: boolean;
  streaming: boolean;
  isOpen: boolean;
  id: string;
  lineButton: { current: HTMLButtonElement | null };
  toggle(): void;
  label: JSX.Element;
}): JSX.Element {
  const chevron = <Icon name={isOpen ? "chevron-down" : "chevron-right"} size={12} />;
  if (single.link) {
    // a call with a link (§6.16.9): the toggle and the link side by side, never nested
    return (
      <div
        className="cb-tool-line"
        data-part="tool-line"
        data-linked="true"
        aria-busy={streaming ? true : undefined}
      >
        {expandable ? (
          <button
            type="button"
            ref={lineButton}
            className="cb-tool-toggle"
            aria-expanded={isOpen}
            aria-controls={isOpen ? id : undefined}
            onClick={toggle}
          >
            {label}
            {chevron}
          </button>
        ) : (
          <span className="cb-tool-toggle">{label}</span>
        )}
        <ToolLink link={single.link} />
      </div>
    );
  }
  if (expandable) {
    return (
      <button
        type="button"
        ref={lineButton}
        className="cb-tool-line"
        data-part="tool-line"
        aria-busy={streaming ? true : undefined}
        aria-expanded={isOpen}
        aria-controls={isOpen ? id : undefined}
        onClick={toggle}
      >
        {label}
        {chevron}
      </button>
    );
  }
  return (
    <div className="cb-tool-line" data-part="tool-line" aria-busy={streaming ? true : undefined}>
      {label}
    </div>
  );
}

function SingleToolGroup({
  single,
  isOpen,
  id,
  inRail,
  clock,
  animate,
  eligible,
  commandPreview,
  lineButton,
  rememberFocus,
  restoreFocus,
  toggle,
  rowCallbacks,
}: {
  single: ToolRowData;
  isOpen: boolean;
  id: string;
  inRail?: boolean | undefined;
  clock: number;
  animate: boolean;
  eligible: boolean;
  commandPreview?: CommandPreview | undefined;
  lineButton: { current: HTMLButtonElement | null };
  rememberFocus: (el: HTMLDivElement | null) => (() => void) | undefined;
  restoreFocus: (box: HTMLDivElement | null) => (() => void) | undefined;
  toggle(): void;
  rowCallbacks: RowCallbacksFn;
}): JSX.Element {
  const locale = useDesignLocale();
  const expandable = hasDetail(single);
  const running = isRunning(single) && !isStreaming(single);
  const streaming = isStreaming(single);
  const label = (
    <>
      {singleToolLead(running, inRail, streaming)}
      <ToolLabel row={single} />
      <ToolMeta row={single} />
      {running && single.startedAt !== undefined ? (
        <span className="cb-faint" data-part="tool-time" aria-hidden="true">
          {` · ${formatDuration(clock - single.startedAt, locale, { live: true })}`}
        </span>
      ) : null}
      <WaitingWord row={single} lead=" · " />
      {streaming ? <StreamProgress row={single} lead=" · " /> : null}
    </>
  );
  return (
    <div key="single" ref={rememberFocus} className="cb-tool-group" data-single="true">
      <SingleToolHeader
        single={single}
        expandable={expandable}
        streaming={streaming}
        isOpen={isOpen}
        id={id}
        lineButton={lineButton}
        toggle={toggle}
        label={label}
      />
      <ToolFacts row={single} />
      {expandable && isOpen ? (
        <ToolBox ref={restoreFocus}>
          <ToolDetail
            preview={commandPreview}
            previewCommand={eligible}
            row={single}
            id={id}
            animate={animate}
            {...rowCallbacks(single.id)}
          />
        </ToolBox>
      ) : null}
    </div>
  );
}

function renderSummaryParts(rows: ToolRowData[], locale: ReturnType<typeof useDesignLocale>) {
  return summaryParts(rows, locale).map((p, i) => {
    if (p.errors) {
      // a space, then the error dot and the count; the dot names it, so the count is read once
      return (
        // biome-ignore lint/suspicious/noArrayIndexKey: the runs are positional
        <Fragment key={i}>
          {" "}
          <span className="cb-tool-errors" data-part="tool-errors">
            <ErrorDot label={p.errors.label} />
            <span aria-hidden="true">{p.errors.count}</span>
          </span>
        </Fragment>
      );
    }
    const toneClass = p.tone ? `cb-${p.tone === "accent" ? "accent-word" : p.tone}` : undefined;
    return (
      <span
        // biome-ignore lint/suspicious/noArrayIndexKey: the runs are positional
        key={i}
        className={toneClass}
        data-part={p.part}
      >
        {p.text}
      </span>
    );
  });
}

function MultiToolGroup({
  rows,
  open,
  own,
  focusInside,
  setFocusInside,
  id,
  inRail,
  animate,
  now,
  defaultOpenRows,
  commandPreviewFor,
  receiveFocus,
  toggle,
  rowCallbacks,
  children,
}: {
  rows: ToolRowData[];
  open?: boolean | undefined;
  own: boolean;
  focusInside: boolean;
  setFocusInside: (v: boolean) => void;
  id: string;
  inRail?: boolean | undefined;
  animate: boolean;
  now?: number | undefined;
  defaultOpenRows?: string[] | undefined;
  commandPreviewFor?: ToolGroupProps["commandPreviewFor"];
  receiveFocus: (button: HTMLButtonElement | null) => void;
  toggle(): void;
  rowCallbacks: RowCallbacksFn;
  children?: ReactNode;
}): JSX.Element {
  const locale = useDesignLocale();
  // A group with a live call stays open; its header spins only while a call is not waiting, and
  // never in a rail (the head spins there, and each running row inside).
  const live = rows.some(isLive);
  const running = rows.some(isRunning);
  // Finishing the last call must not unmount a focused rail child.
  const isOpen = live || (open ?? (own || focusInside));
  const parts = renderSummaryParts(rows, locale);
  const box = isOpen ? (
    <ToolBox>
      {children ??
        rows.map((r, index) => (
          <ToolRow
            ref={index === 0 ? receiveFocus : undefined}
            commandPreview={commandPreviewFor?.(r.id)}
            key={r.id}
            row={r}
            defaultOpen={defaultOpenRows?.includes(r.id) === true}
            {...rowCallbacks(r.id)}
            {...(now === undefined ? {} : { now })}
          />
        ))}
    </ToolBox>
  ) : null;
  return (
    <div className="cb-tool-group">
      {live ? (
        <div className="cb-tool-line" data-part="tool-line">
          {running && !inRail ? <Spinner size={16} /> : null}
          <span className="cb-tool-label">{parts}</span>
        </div>
      ) : (
        <button
          type="button"
          className="cb-tool-line"
          data-part="tool-line"
          aria-expanded={isOpen}
          aria-controls={isOpen ? id : undefined}
          onClick={toggle}
        >
          <span className="cb-tool-label">{parts}</span>
          <Icon name={isOpen ? "chevron-down" : "chevron-right"} size={12} />
        </button>
      )}
      {box ? (
        <div
          id={id}
          className="cb-expand"
          data-animate={animate ? "true" : undefined}
          onFocusCapture={() => {
            if (inRail) setFocusInside(true);
          }}
          onBlurCapture={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget)) setFocusInside(false);
          }}
        >
          {box}
        </div>
      ) : null}
    </div>
  );
}

/** Consecutive tool calls (§6.16.8): one line for one call, else a summary over a tool box. */
export function ToolGroup({
  rows,
  recent,
  commandPreviewFor,
  open,
  onToggle,
  defaultOpenRows,
  onViewAll,
  onCopy,
  onOpenImage,
  onImageError,
  now,
  children,
  inRail,
}: ToolGroupProps): JSX.Element {
  const [own, setOwn] = useState(false);
  const [animate, setAnimate] = useState(false);
  const id = useId();
  const single = rows.length === 1 ? rows[0] : undefined;
  const commandPreview = single && commandPreviewFor?.(single.id);
  const [focusInside, setFocusInside] = useState(false);
  // The first call moves from the single line to a child row when a sibling
  // streams in. Capture focus before React removes the old subtree.
  const transfer = useRef(false);
  const rememberFocus = useCallback((el: HTMLDivElement | null) => {
    if (!el) return;
    return () => {
      transfer.current = el.contains(el.ownerDocument.activeElement);
    };
  }, []);
  const receiveFocus = useCallback((button: HTMLButtonElement | null) => {
    if (button && transfer.current) {
      transfer.current = false;
      button.focus({ preventScroll: true });
    }
  }, []);
  // Metadata changes the default, never the reader's explicit choice for this call.
  const rail = inRail === true && recent !== undefined && single !== undefined;
  const eligible = rail && !commandPreview?.manual && plainCommand(single);
  const automatic =
    rail && (commandPreview?.manual || single.kind === "command") ? recent && eligible : undefined;
  const line = useRowOpen(single, { automatic, choice: commandPreview?.choices?.open });
  const lineButton = useRef<HTMLButtonElement>(null);
  // An extra argument can close an automatic preview while its disclosure has focus.
  const restoreFocus = useCallback((box: HTMLDivElement | null) => {
    if (!box) return;
    return () => {
      if (box.contains(box.ownerDocument.activeElement))
        lineButton.current?.focus({ preventScroll: true });
    };
  }, []);
  const toggle = () => {
    setAnimate(true);
    if (open === undefined) {
      if (single) {
        line.toggle();
        commandPreview?.onChange?.({ open: !line.open });
      } else setOwn((o) => !o);
    }
    onToggle?.();
  };
  const rowCallbacks: RowCallbacksFn = (rowId: string) => ({
    ...(onViewAll ? { onViewAll: () => onViewAll(rowId) } : {}),
    ...(onCopy ? { onCopy: () => onCopy(rowId) } : {}),
    ...(onOpenImage ? { onOpenImage: (i: number) => onOpenImage(rowId, i) } : {}),
    ...(onImageError ? { onImageError } : {}),
  });

  const clock = useClock(
    // a streaming call shows no time: it never ticks
    single !== undefined &&
      isRunning(single) &&
      !isStreaming(single) &&
      single.startedAt !== undefined,
    now,
  );
  if (single) {
    return (
      <SingleToolGroup
        single={single}
        isOpen={open ?? line.open}
        id={id}
        inRail={inRail}
        clock={clock}
        animate={animate}
        eligible={eligible}
        commandPreview={commandPreview}
        lineButton={lineButton}
        rememberFocus={rememberFocus}
        restoreFocus={restoreFocus}
        toggle={toggle}
        rowCallbacks={rowCallbacks}
      />
    );
  }

  return (
    <MultiToolGroup
      rows={rows}
      open={open}
      own={own}
      focusInside={focusInside}
      setFocusInside={setFocusInside}
      id={id}
      inRail={inRail}
      animate={animate}
      now={now}
      defaultOpenRows={defaultOpenRows}
      commandPreviewFor={commandPreviewFor}
      receiveFocus={receiveFocus}
      toggle={toggle}
      rowCallbacks={rowCallbacks}
    >
      {children}
    </MultiToolGroup>
  );
}
