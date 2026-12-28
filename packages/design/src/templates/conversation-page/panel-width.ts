import {
  type KeyboardEvent,
  type PointerEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";

/** `layout.panel-min`, `layout.panel`, `layout.chat-min` (tokens.json). */
export const PANEL_MIN = 360;
export const PANEL_DEFAULT = 560;
export const CHAT_MIN = 480;
/** One arrow-key step of the resize handle. */
export const PANEL_STEP = 16;
/** The per-viewer panel width (spec §6.16.18). */
export const PANEL_WIDTH_KEY = "cap.chat.panelWidth";

/** The panel width clamped to [`layout.panel-min`, content − `layout.chat-min`]. */
export function clampPanelWidth(width: number, contentWidth: number): number {
  const max =
    contentWidth > 0 ? Math.max(PANEL_MIN, contentWidth - CHAT_MIN) : Number.POSITIVE_INFINITY;
  return Math.round(Math.min(max, Math.max(PANEL_MIN, width)));
}

function readWidth(): number {
  try {
    const raw = globalThis.localStorage?.getItem(PANEL_WIDTH_KEY);
    const n = raw == null ? Number.NaN : Number(raw);
    return Number.isFinite(n) && n > 0 ? n : PANEL_DEFAULT;
  } catch {
    return PANEL_DEFAULT;
  }
}

function writeWidth(n: number) {
  try {
    globalThis.localStorage?.setItem(PANEL_WIDTH_KEY, String(n));
  } catch {
    // Storage may be blocked (private windows); the width then lasts for this page only.
  }
}

export function usePanelResize(root: { readonly current: HTMLDivElement | null }) {
  const [content, setContent] = useState(0);
  const [width, setWidth] = useState(PANEL_DEFAULT);
  const [dragging, setDragging] = useState(false);

  useEffect(() => setWidth(readWidth()), []);
  useEffect(() => {
    const el = root.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    // the page's border box: from 600 up its padding and the gap between the papers come out of
    // the middle column (its minimum is chat-min less them, conversation-page.css), so the panel
    // clamps against the whole page width, as it did before the papers
    const ro = new ResizeObserver((e) => {
      const w = e[0]?.borderBoxSize?.[0]?.inlineSize ?? e[0]?.contentRect.width;
      if (w !== undefined) setContent(w);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [root]);

  const shown = clampPanelWidth(width, content);
  const resize = useCallback(
    (next: number) => {
      // End can arrive before the first ResizeObserver delivery.
      const measured = content || root.current?.getBoundingClientRect().width || 0;
      const w = clampPanelWidth(next, measured);
      if (!Number.isFinite(w)) return;
      setWidth(w);
      writeWidth(w);
    },
    [content, root],
  );

  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    // The handle sits on the panel's left edge: ← widens the panel, → narrows it.
    if (e.key === "ArrowLeft") resize(shown + PANEL_STEP);
    else if (e.key === "ArrowRight") resize(shown - PANEL_STEP);
    else if (e.key === "Home") resize(PANEL_MIN);
    else if (e.key === "End") resize(Number.POSITIVE_INFINITY);
    else return;
    e.preventDefault();
  };
  const drag = useRef<{ x: number; w: number } | null>(null);
  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    drag.current = { x: e.clientX, w: shown };
    e.currentTarget.setPointerCapture(e.pointerId);
    setDragging(true);
  };
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (d) resize(d.w + (d.x - e.clientX));
  };
  const onPointerUp = () => {
    drag.current = null;
    setDragging(false);
  };

  return { content, shown, dragging, onKey, onPointerDown, onPointerMove, onPointerUp };
}
