import {
  type JSX,
  type MouseEvent,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { IconButton } from "../controls/button";
import { Icon } from "../icons/icon";
import { useDesignT } from "../provider";

/**
 * Keeps a scrolling viewport at its bottom while `active` and the reader is there: a scroll up
 * stops following, a scroll back to the bottom resumes it (§6.16.10 tail-follow). `change`
 * is what grows (the lines drawn).
 */
export function useTailFollow(
  ref: RefObject<HTMLElement | null>,
  active: boolean,
  change: unknown,
): () => void {
  const follow = useRef(true);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `change` re-runs it as the text grows
  useLayoutEffect(() => {
    const el = ref.current;
    if (!active || !el || !follow.current) return;
    el.scrollTop = el.scrollHeight;
  }, [active, change, ref]);
  return () => {
    const el = ref.current;
    if (!el) return;
    follow.current = el.scrollTop + el.clientHeight >= el.scrollHeight - 1;
  };
}

type CommandAnchor = { start: number; line: number; top: number };

/** A line's position within the scroller, including wrapping above it. */
function commandGeometry(el: HTMLElement) {
  const text = el.lastChild;
  if (!(text instanceof Text)) return;
  const range = el.ownerDocument.createRange();
  if (!range.getBoundingClientRect) return;
  const edge = el.getBoundingClientRect().top;
  return {
    value: text.data,
    top(offset: number) {
      range.setStart(text, offset);
      range.collapse(true);
      return range.getBoundingClientRect().top - edge;
    },
  };
}

/** Only the bounded stream is indexed. Prefer a visible line start over a wrapped fragment. */
function pausedCommand(el: HTMLElement, start: number): CommandAnchor | undefined {
  const geometry = commandGeometry(el);
  if (!geometry) return;
  const offsets = [0];
  for (let i = geometry.value.indexOf("\n"); i >= 0; i = geometry.value.indexOf("\n", i + 1)) {
    if (i + 1 < geometry.value.length) offsets.push(i + 1);
  }
  let low = 0,
    high = offsets.length - 1;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (geometry.top(offsets[mid] ?? 0) < 0) low = mid + 1;
    else high = mid;
  }
  const line = low > 0 && geometry.top(offsets[low] ?? 0) >= el.clientHeight ? low - 1 : low;
  return { start, line, top: geometry.top(offsets[line] ?? 0) };
}

function useFoldFocus(ref: RefObject<HTMLElement | null>, expanded: boolean, toggle: () => void) {
  const keyboardToggle = useRef<HTMLButtonElement | null>(null);
  useLayoutEffect(() => {
    const button = keyboardToggle.current;
    keyboardToggle.current = null;
    const output = ref.current;
    if (!button || !output || button !== document.activeElement) return;
    const bounds = button.getBoundingClientRect();
    const viewport = output.getBoundingClientRect();
    if (bounds.top >= viewport.top && bounds.bottom <= viewport.bottom) return;
    if (expanded) {
      // The disclosure moved below the last line. Start at the first line even
      // if a wrapped preview was scrolled, with collapse next in the tab order.
      output.scrollTop = 0;
      // A bottom-anchored thread can otherwise hide the first lines above its top edge.
      output.scrollIntoView({ block: "start", inline: "nearest" });
      output.focus({ preventScroll: true });
    } else {
      // A wrapped tail can push the focused disclosure above the collapsed view.
      button.scrollIntoView({ block: "nearest" });
    }
  }, [expanded, ref]);
  return {
    tabIndex: expanded ? -1 : undefined,
    onClick(event: MouseEvent<HTMLButtonElement>) {
      keyboardToggle.current = event.detail === 0 ? event.currentTarget : null;
      toggle();
    },
  };
}

export type DetailViewportLabels = { expand?: string; collapse?: string };

/**
 * The tool detail viewport (§6.16.9 "Detail viewport"): one scroll box of a tool's detail (a diff,
 * an output, the IN command or inputs, a prompt), at most `layout.tool-detail` high. When its
 * content overflows, an expand icon button in its top corner ("Expand", then "Collapse",
 * `aria-expanded`) grows it to the tall cap (70% of the viewport height), where it
 * still scrolls. `live` follows the tail in both heights.
 */
export function DetailViewport({
  as = "div",
  className,
  part,
  live = false,
  change,
  textStart = 0,
  labels,
  preview,
  choice,
  onChoice,
  children,
}: {
  /** The scroll element's tag: `pre` for an output, `div` for the rest. */
  as?: "div" | "pre";
  /** The scroll element's own class (its ground, padding and type). */
  className: string;
  /** The scroll element's `data-part`. */
  part: string;
  /** The content is still growing: follow its tail (`data-live` on the scroll element). */
  live?: boolean;
  /** What grows while `live` (re-runs the tail-follow). */
  change?: unknown;
  /** Offset of a live tail in the complete text rendered as the viewport's last text node. */
  textStart?: number | undefined;
  /** The control's names, when a caller overrides the design copy. */
  labels?: DetailViewportLabels;
  /** A logical fold uses the same expanded state as visual overflow. */
  preview?: { head: ReactNode; tail?: string; label: string } | undefined;
  choice?: boolean | undefined;
  onChoice?: ((expanded: boolean) => void) | undefined;
  children: ReactNode;
}): JSX.Element {
  const t = useDesignT();
  const ref = useRef<HTMLElement | null>(null);
  const wrap = useRef<HTMLDivElement>(null);
  const [own, setOwn] = useState<boolean>();
  const anchor = useRef<CommandAnchor | undefined>(undefined);
  const [paused, setPaused] = useState(false);
  // A reader who paused the stream keeps both the full text and their chosen height.
  const tall = choice ?? own ?? false;
  const expanded = tall || (paused && !!preview);
  const gap = preview?.tail !== undefined;
  const toggle = () => {
    anchor.current = undefined;
    setPaused(false);
    setOwn(!expanded);
    onChoice?.(!expanded);
  };
  const fold = useFoldFocus(ref, gap && expanded, toggle);
  const [overflow, setOverflow] = useState(false);
  const id = useId();
  const onScroll = useTailFollow(ref, live, `${String(change)}:${expanded}`);
  useLayoutEffect(() => {
    const el = ref.current;
    const saved = anchor.current;
    if (!el || !saved) return;
    if (live) {
      if (saved.start !== textStart) anchor.current = pausedCommand(el, textStart);
      return;
    }
    anchor.current = undefined;
    const geometry = commandGeometry(el);
    if (!geometry) return;
    // Each live line may have been cut independently. Count newlines from the retained
    // source offset rather than adding the number of displayed characters.
    let offset = saved.start;
    for (let i = 0; i < saved.line; i++) {
      offset = geometry.value.indexOf("\n", offset) + 1;
      if (!offset) return;
    }
    if (offset < geometry.value.length) el.scrollTop += geometry.top(offset) - saved.top;
  }, [live, textStart]);
  const measure = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    const next = el.scrollHeight > el.clientHeight + 1;
    setOverflow((o) => (o === next ? o : next));
    // the control stands clear of a classic scrollbar
    const bar = Math.max(0, el.offsetWidth - el.clientWidth);
    wrap.current?.style.setProperty("--cb-viewport-bar", `${bar}px`);
  }, []);
  // every render may have grown the content
  useLayoutEffect(measure);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [measure]);
  const Tag = as;
  // an expanded box keeps its control when its content fits the tall cap, so it can be folded
  const control = overflow || expanded || !!preview;
  return (
    <div
      ref={wrap}
      className="cb-viewport"
      data-part="detail-viewport"
      data-expanded={tall ? "true" : undefined}
    >
      <Tag
        ref={ref as RefObject<HTMLDivElement & HTMLPreElement>}
        id={id}
        className={className}
        data-part={part}
        data-viewport=""
        tabIndex={fold.tabIndex}
        data-expanded={tall ? "" : undefined}
        data-live={live ? "" : undefined}
        onScroll={(event) => {
          onScroll();
          if (live) {
            const el = event.currentTarget;
            const detached = el.scrollTop + el.clientHeight < el.scrollHeight - 1;
            setPaused(detached);
            anchor.current =
              detached && part === "tool-command" ? pausedCommand(el, textStart) : undefined;
          }
        }}
      >
        {preview && !expanded ? preview.head : children}
        {preview && gap ? (
          <button
            className="cb-tool-fold cb-link-btn"
            type="button"
            aria-expanded={expanded}
            aria-controls={id}
            onClick={fold.onClick}
          >
            {expanded ? (labels?.collapse ?? t("tool.detailCollapse")) : preview.label}
          </button>
        ) : null}
        {preview && !expanded ? preview.tail : null}
      </Tag>
      {control && !gap ? (
        <IconButton
          className="cb-viewport-toggle"
          part="detail-expand"
          density="dense"
          label={
            expanded
              ? (labels?.collapse ?? t("tool.detailCollapse"))
              : (labels?.expand ?? t("tool.detailExpand"))
          }
          icon={<Icon name={expanded ? "minimize-2" : "maximize-2"} size={12} />}
          aria-expanded={expanded}
          aria-controls={id}
          onClick={toggle}
        />
      ) : null}
    </div>
  );
}
