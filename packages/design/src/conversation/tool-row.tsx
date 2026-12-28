import { type JSX, type ReactNode, type Ref, useCallback, useId, useRef, useState } from "react";
import { formatDuration } from "../display/duration";
import { Icon } from "../icons/icon";
import { useDesignLocale } from "../provider";
import { useClock } from "./clock";
import { Spinner } from "./prose";
import { ToolDetail } from "./tool-row/detail";
import {
  StreamMark,
  StreamProgress,
  ToolFacts,
  ToolLabel,
  ToolLink,
  ToolMeta,
  WaitingWord,
} from "./tool-row/parts";
import {
  hasDetail,
  isLive,
  isStreaming,
  isWaiting,
  plainCommand,
  type ToolRowData,
  type ToolRowProps,
  useRowOpen,
} from "./tool-row/types";

export { KEY_ARG_MAX, keyArgPreview } from "./tool-label";
export { ToolDetail } from "./tool-row/detail";
export {
  ErrorDot,
  StreamMark,
  StreamProgress,
  ToolFacts,
  ToolLabel,
  ToolLink,
  ToolMeta,
  WaitingWord,
} from "./tool-row/parts";
export {
  type CommandChoices,
  type CommandPreview,
  hasDetail,
  isDetailLive,
  isLive,
  isStreaming,
  isWaiting,
  plainCommand,
  type ToolAnswers,
  type ToolRowData,
  type ToolRowImage,
  type ToolRowProps,
  useRowOpen,
} from "./tool-row/types";

function ToolRowLeading({
  running,
  streaming,
}: {
  running: boolean;
  streaming: boolean;
}): JSX.Element | null {
  if (running) return <Spinner size={16} />;
  if (streaming) return <StreamMark />;
  return null;
}

function ToolRowEnd({
  row,
  streaming,
  waiting,
  running,
  expandable,
  isOpen,
  clock,
  locale,
}: {
  row: ToolRowData;
  streaming: boolean;
  waiting: boolean;
  running: boolean;
  expandable: boolean;
  isOpen: boolean;
  clock: number;
  locale: ReturnType<typeof useDesignLocale>;
}): JSX.Element | null {
  if (streaming) {
    // no timer and no actions while the input is written: the progress, then the chevron
    return (
      <span className="cb-tool-end">
        <StreamProgress row={row} />
        {expandable ? <Icon name={isOpen ? "chevron-down" : "chevron-right"} size={12} /> : null}
      </span>
    );
  }
  if (waiting) {
    return (
      <span className="cb-tool-end">
        <WaitingWord row={row} />
      </span>
    );
  }
  if (running) {
    if (row.startedAt === undefined) return null;
    // a ticking timer: hidden from screen readers so the live thread does not chatter (I2)
    return (
      <span className="cb-tool-end cb-faint" aria-hidden="true">
        {formatDuration(clock - row.startedAt, locale, { live: true })}
      </span>
    );
  }
  if (expandable) {
    return (
      <span className="cb-tool-end">
        <Icon name={isOpen ? "chevron-down" : "chevron-right"} size={12} />
      </span>
    );
  }
  return null;
}

function LinkedToolRow({
  row,
  link,
  expandable,
  isOpen,
  waiting,
  streaming,
  id,
  setButton,
  toggle,
  inner,
  detail,
}: {
  row: ToolRowData;
  link: NonNullable<ToolRowData["link"]>;
  expandable: boolean;
  isOpen: boolean;
  waiting: boolean;
  streaming: boolean;
  id: string;
  setButton(el: HTMLButtonElement | null): void;
  toggle(): void;
  inner: ReactNode;
  detail: ReactNode;
}): JSX.Element {
  // a row with a link: the toggle (or the label) and the link side by side, never nested
  return (
    <div className="cb-tool-item" data-open={expandable && isOpen ? "true" : undefined}>
      <div
        className="cb-tool-row"
        data-part="tool-row"
        data-cap-part="tool-row"
        data-status={row.status}
        data-waiting={waiting ? row.waiting : undefined}
        aria-busy={streaming ? true : undefined}
        data-linked="true"
      >
        {expandable ? (
          <button
            ref={setButton}
            type="button"
            className="cb-tool-toggle"
            aria-expanded={isOpen}
            aria-controls={isOpen ? id : undefined}
            onClick={toggle}
          >
            {inner}
          </button>
        ) : (
          <span className="cb-tool-toggle">{inner}</span>
        )}
        <ToolLink link={link} />
      </div>
      <ToolFacts row={row} />
      {detail}
    </div>
  );
}

function PlainToolRow({
  row,
  expandable,
  isOpen,
  waiting,
  streaming,
  id,
  setButton,
  toggle,
  inner,
  detail,
}: {
  row: ToolRowData;
  expandable: boolean;
  isOpen: boolean;
  waiting: boolean;
  streaming: boolean;
  id: string;
  setButton(el: HTMLButtonElement | null): void;
  toggle(): void;
  inner: ReactNode;
  detail: ReactNode;
}): JSX.Element {
  return (
    <div className="cb-tool-item" data-open={expandable && isOpen ? "true" : undefined}>
      {expandable ? (
        <button
          ref={setButton}
          type="button"
          className="cb-tool-row"
          data-part="tool-row"
          data-cap-part="tool-row"
          data-status={row.status}
          data-waiting={waiting ? row.waiting : undefined}
          aria-busy={streaming ? true : undefined}
          aria-expanded={isOpen}
          aria-controls={isOpen ? id : undefined}
          onClick={toggle}
        >
          {inner}
        </button>
      ) : (
        <div
          className="cb-tool-row"
          data-part="tool-row"
          data-cap-part="tool-row"
          data-status={row.status}
          data-waiting={waiting ? row.waiting : undefined}
          aria-busy={streaming ? true : undefined}
        >
          {inner}
        </div>
      )}
      <ToolFacts row={row} />
      {detail}
    </div>
  );
}

/** One call inside a tool box (§6.16.9). */
export function ToolRow({
  ref,
  commandPreview,
  row,
  open,
  defaultOpen = false,
  onToggle,
  onViewAll,
  onCopy,
  onOpenImage,
  onImageError,
  now,
}: ToolRowProps): JSX.Element {
  const locale = useDesignLocale();
  // Keep the normal live defaults for parallel calls. Raw input maps and
  // manual-only results still require the reader's choice on the rail.
  const rawInput = row.detail?.input?.length && !row.detail.command && !row.detail.diff;
  const manual = commandPreview && (commandPreview.manual || rawInput);
  const choices = commandPreview?.choices;
  const own = useRowOpen(row, {
    initial: defaultOpen,
    choice: choices?.open,
    automatic: manual ? false : undefined,
  });
  const [animate, setAnimate] = useState(false);
  const id = useId();
  const isOpen = open ?? own.open;
  const expandable = hasDetail(row);
  const waiting = isWaiting(row);
  const streaming = isStreaming(row);
  const running = isLive(row) && !waiting && !streaming;
  const clock = useClock(running && row.startedAt !== undefined, now);
  const inner = (
    <>
      <ToolRowLeading running={running} streaming={streaming} />
      <ToolLabel row={row} />
      <ToolMeta row={row} />
      <ToolRowEnd
        row={row}
        streaming={streaming}
        waiting={waiting}
        running={running}
        expandable={expandable}
        isOpen={isOpen}
        clock={clock}
        locale={locale}
      />
    </>
  );
  const toggle = () => {
    setAnimate(true);
    if (open === undefined) {
      own.toggle();
      commandPreview?.onChange?.({ open: !isOpen });
    }
    onToggle?.();
  };
  const button = useRef<HTMLButtonElement>(null);
  const setButton = useCallback(
    (el: HTMLButtonElement | null) => {
      button.current = el;
      if (typeof ref === "function") return ref(el);
      if (ref) ref.current = el;
    },
    [ref],
  );
  // An extra argument or a result can close a live child's detail mid-Tab.
  // Check focus before React detaches the detail and the browser clears it.
  const restoreFocus = useCallback((el: HTMLDivElement | null) => {
    if (!el) return;
    return () => {
      if (el.contains(el.ownerDocument.activeElement))
        button.current?.focus({ preventScroll: true });
    };
  }, []);
  const detail =
    expandable && isOpen ? (
      <ToolDetail
        ref={commandPreview ? restoreFocus : undefined}
        preview={commandPreview}
        previewCommand={choices?.command !== undefined && !manual && plainCommand(row)}
        row={row}
        id={id}
        animate={animate}
        {...(onViewAll ? { onViewAll } : {})}
        {...(onCopy ? { onCopy } : {})}
        {...(onOpenImage ? { onOpenImage } : {})}
        {...(onImageError ? { onImageError } : {})}
      />
    ) : null;
  if (row.link) {
    return (
      <LinkedToolRow
        row={row}
        link={row.link}
        expandable={expandable}
        isOpen={isOpen}
        waiting={waiting}
        streaming={streaming}
        id={id}
        setButton={setButton}
        toggle={toggle}
        inner={inner}
        detail={detail}
      />
    );
  }
  return (
    <PlainToolRow
      row={row}
      expandable={expandable}
      isOpen={isOpen}
      waiting={waiting}
      streaming={streaming}
      id={id}
      setButton={setButton}
      toggle={toggle}
      inner={inner}
      detail={detail}
    />
  );
}

/** The tool box (§6.16.8): `panel` ground, radius `md`, rows divided by `line-soft`. */
export function ToolBox({
  children,
  ref,
}: {
  children?: ReactNode;
  ref?: Ref<HTMLDivElement>;
}): JSX.Element {
  return (
    <div ref={ref} className="cb-tool-box" data-part="tool-box">
      {children}
    </div>
  );
}
