import * as RD from "@radix-ui/react-dialog";
import {
  type CSSProperties,
  type HTMLAttributes,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
  type Ref,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { IconButton } from "../controls/button";
import { AgentRowLoading } from "../conversation/agent-row";
import { Lake, LakeSky } from "../conversation/lake";
import { PropertiesPanel, PropertySection, RightPanel } from "../conversation/panels";
import { RightFullContext, RightPushedContext } from "../conversation/right-full";
import { ThreadHistory, type ThreadHistoryProps } from "../conversation/thread-history";
import { NewTitleBar, TitleBar, type TitleBarProps } from "../conversation/title-bar";
import { WorkingLine } from "../conversation/working-line";
import { SkeletonGroup, SkeletonText } from "../display/skeleton";
import { Icon } from "../icons/icon";
import { BoxScope } from "../layout/box";
import { useDragDismiss } from "../overlays/drag";
import { useFocusReturn } from "../overlays/focus-return";
import { useBrand, useDesignT } from "../provider";
import { DragFill } from "../shell/drag-fill";
import { useViewportSegments } from "../shell/segments";
import { useHasShell, useRegisterShellPage } from "../shell/shell-page";
import { INLINE_RIGHT_AREA_BELOW, useSizeClass } from "../shell/size-class";
import { useMediaQuery } from "../shell/use-media-query";
import { useFollowBottom } from "./follow-bottom";

// The conversation page (T7, design spec §5.4): the middle column (title bar, thread, composer)
// and one right area: the properties panel inside the middle column, or one right
// panel beside it, full height and resizable. Below a 1280 window the right area is a sheet.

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

export type ConversationPageProps = {
  titleBar: TitleBarProps;
  /**
   * A new conversation (nothing created yet; spec §5.4, agent profile design §4): top to bottom
   * the greeting (else the agent's name and description), the agents row and the composer (the
   * selected agent's quick actions stay in flow on compact). The complete group can scroll when
   * the keyboard or a long draft leaves too little room to center it.
   */
  newConversation?: {
    /** Disable the built-in lake for theme plugins, including palette-only themes. */
    scene?: boolean;
    agentName?: string;
    description?: string;
    /** `Greeting` (§6.16.25); replaces the name and description. */
    greeting?: ReactNode;
    /** `AgentRow` (§6.16.26), under the greeting. */
    agents?: ReactNode;
    /**
     * `QuickActionList` (§6.16.27): the selected agent's quick actions listed between the agents
     * row and the composer, below 600 only (a phone, where the composer has no `zap` button);
     * 600 and up the composer's `zap` menu offers them. Absent when the agent has none.
     */
    quickActions?: ReactNode;
  };
  /** The thread; it follows the bottom while the reader is at the bottom. */
  thread?: ReactNode;
  /** Plain display text and the conversation-scoped data-prompt-key of its original row. */
  latestPrompt?: { key: string; text: string };
  /**
   * The thread's top edge while its history loads in pages (`ThreadHistory`, §5.4 "Thread
   * scrolling"): above the thread, absent when the whole history is shown without paging.
   */
  history?: ThreadHistoryProps;
  /**
   * The working line (§6.16.24) after the thread, where the run's first output will appear. The
   * page decides when (from the log and its pending messages); at most one per conversation.
   */
  working?: boolean;
  /** The queued messages (§6.16.14), after the thread and the working line. */
  queue?: ReactNode;
  /**
   * The composer. A function receives `{ sendDisabled }`, true while the thread loads: the
   * composer stays mounted and editable, and only sending is blocked (pass it to the composer's
   * `send.disabled`).
   */
  composer: ReactNode | ((state: { sendDisabled: boolean }) => ReactNode);
  /**
   * The run state in words (idle / running / waiting / stopped / failed), announced politely: a
   * visually hidden `role="status"` in the middle column, the page's one live status (the thread
   * itself announces messages). None on a new conversation.
   */
  announce?: string;
  /** Shown when `right` is "properties". */
  properties?: ReactNode;
  /** Shown when `right` is "panel". */
  panel?: ReactNode;
  right: "none" | "properties" | "panel";
  onCloseRight(): void;
  /**
   * The open right panel is maximised inside the page (spec §6.16.18): it takes the content area
   * under the title bar (the thread, the composer and the properties give way; the app sidebar
   * and the title bar stay), in either layout. Its full-screen button then reads
   * "退出全屏" / "Exit full screen", and Esc asks `onRightFullChange(false)`. Only with
   * `right="panel"`.
   */
  rightFull?: boolean;
  onRightFullChange?(full: boolean): void;
  /**
   * The right area as a sheet ("sheet") or beside the thread ("inline"); "auto" (default) follows
   * the window: a sheet below 1280.
   */
  layout?: "auto" | "sheet" | "inline";
  /**
   * Parts whose data is on the way (spec §5.4, §7.1). `thread`: three placeholder turns in the
   * thread column; the composer stays real and editable, only sending is blocked (see `composer`).
   * `title`: a bar in the title's place (the path and every icon stay real). `rightArea` (`true`,
   * or `{ title }`, the open panel's title): the open right area draws its own loading state (the
   * right panel's `loading`, or one loading Context section) instead of `panel` / `properties`; a closed area stays closed. One announcement
   * for all of it. `agents` (a new conversation only): `AgentRowLoading` in the row's place.
   */
  loading?: {
    thread?: boolean;
    title?: boolean;
    rightArea?: boolean | { title?: string };
    /** A new conversation's agents are on the way: the row draws its placeholder chips. */
    agents?: boolean;
  };
  /** The reference set only: the sheet drawn in its positioned box, not over the window. */
  reference?: boolean;
};

/** The thread's placeholder turns (spec §5.4): a user bubble, then a prose block of two lines. */
function LoadingThread() {
  return (
    <>
      <div className="cb-user-msg" data-part="loading-turn">
        <div className="cb-bubble-slot" data-part="loading-bubble">
          <SkeletonText width="100%" size="prose" />
        </div>
      </div>
      <div data-part="loading-turn">
        <SkeletonText width="100%" size="prose" />
      </div>
      <div data-part="loading-turn">
        <SkeletonText width="70%" size="prose" />
      </div>
    </>
  );
}

// The overflow's modal focus scope and the shell Back button can outlive a panel change
// until the next frame. Hand off focus once they release it, without interrupting a new focus.
function focusArea(target: HTMLElement, from: Element | null) {
  target.focus({ preventScroll: true });
  if (target === document.activeElement) return;
  const frame = requestAnimationFrame(() => {
    if (
      target.isConnected &&
      (document.activeElement === document.body || document.activeElement === from)
    ) {
      target.focus({ preventScroll: true });
    }
  });
  return () => cancelAnimationFrame(frame);
}

/**
 * Focus for the inline right area (m11; the sheet has Radix's): when it opens or changes (Back
 * to the properties panel), the new area takes focus unless focus is already inside it, and when
 * it closes focus returns to what opened it, so × and Back never drop focus to the page.
 */
function useInlineFocus(
  root: { readonly current: HTMLElement | null },
  shown: "none" | "sheet" | "properties" | "panel",
) {
  const opener = useRef<HTMLElement | null>(null);
  const last = useRef(shown);
  const fallback = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (last.current === shown) return;
    last.current = shown;
    if (shown === "sheet") {
      opener.current = null;
      fallback.current = null;
      return;
    }
    if (shown === "none") {
      const el = opener.current?.isConnected ? opener.current : fallback.current;
      fallback.current = null;
      opener.current = null;
      // only when focus was lost with the area (not when the person moved it elsewhere)
      const focus = document.activeElement;
      const lost = !focus || focus === document.body || focus.closest('[data-lead="back"]');
      if (el?.isConnected && lost) return focusArea(el, focus);
      return;
    }
    const active = document.activeElement;
    if (opener.current === null && active instanceof HTMLElement && active !== document.body) {
      opener.current = active;
    }
    // A compact overflow item lives in a portal and disappears on selection. Its trigger
    // survives underneath the detail view, even when the browser has already blurred the item.
    if (root.current?.dataset.right === "pushed") {
      const buttons = root.current.querySelectorAll<HTMLElement>('[data-part="title-more"]');
      fallback.current =
        Array.from(buttons).find((b) => b.getClientRects().length > 0) ?? buttons[0] ?? null;
      if (!root.current.contains(opener.current)) opener.current = null;
    }
    const area = root.current?.querySelector<HTMLElement>(
      shown === "panel"
        ? '[data-part="panel-slot"] > aside, [data-part="panel-full"] > aside, [data-part="pushed-body"] > aside'
        : '[data-part="properties"]',
    );
    if (area && !area.contains(document.activeElement)) return focusArea(area, active);
  }, [root, shown]);
  // WebKit does not focus a tapped button. Capture the button before the conversation
  // becomes inert. A portal menu item will instead return to the surviving overflow button.
  return (event: MouseEvent<HTMLDivElement>) => {
    if (shown !== "none") return;
    const button =
      event.target instanceof Element ? event.target.closest<HTMLElement>("button, a[href]") : null;
    opener.current = button && event.currentTarget.contains(button) ? button : null;
  };
}

// The focus-visible outline and its offset are each 2px (base.css, spec §2.5).
const FOCUS_CLEARANCE = 4;

function PromptPreview({
  unseen,
  prompt,
  scroll,
}: {
  unseen: boolean;
  prompt: NonNullable<ConversationPageProps["latestPrompt"]>;
  scroll: { current: HTMLDivElement | null };
}) {
  const box = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  useLayoutEffect(() => {
    const el = scroll.current;
    const preview = box.current;
    const row = el?.querySelector("[data-prompt-key]");
    const center = el?.parentElement;
    if (!el || !center || !preview || !row || row.getAttribute("data-prompt-key") !== prompt.key)
      return;
    // Latest floats above the composer without changing the composer's dimensions.
    const latest = unseen ? el.nextElementSibling?.querySelector(".cb-conv-latest") : null;
    let disposed = false;
    let frame: number | undefined;
    const measure = () => {
      if (disposed) return;
      const view = el.getBoundingClientRect();
      const source = row.getBoundingClientRect();
      const strip = preview.getBoundingClientRect();
      const composer = el.nextElementSibling?.getBoundingClientRect();
      const end =
        composer && composer.height > 0 ? Math.min(view.bottom, composer.top) : view.bottom;
      const focus = document.activeElement;
      const overlaps = (node: Element | null | undefined) => {
        if (!node) return false;
        const rect = node.getBoundingClientRect();
        return (
          rect.top < strip.bottom + FOCUS_CLEARANCE &&
          rect.bottom > strip.top - FOCUS_CLEARANCE &&
          rect.left < strip.right + FOCUS_CLEARANCE &&
          rect.right > strip.left - FOCUS_CLEARANCE
        );
      };
      setVisible(
        el.contains(row) &&
          source.height > 0 &&
          source.width > 0 &&
          source.bottom <= view.top &&
          view.width > 0 &&
          strip.width > 0 &&
          strip.height > 0 &&
          end - strip.top >= strip.height * 2 &&
          !overlaps(latest) &&
          !(center.contains(focus) && overlaps(focus)),
      );
    };
    const schedule = () => {
      if (frame === undefined)
        frame = requestAnimationFrame(() => {
          frame = undefined;
          measure();
        });
    };
    // A jump can skip the viewport entirely. Observe the wrapper too for history and rail growth.
    const resize = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(measure);
    for (const node of [el, el.firstElementChild, el.nextElementSibling, row, preview, latest])
      if (node) resize?.observe(node);
    const crossing =
      typeof IntersectionObserver === "undefined"
        ? undefined
        : new IntersectionObserver(measure, { root: el });
    crossing?.observe(row);
    // Nested output scrolling can move a focused control without bubbling or resizing.
    el.addEventListener("scroll", schedule, true);
    center.addEventListener("focusin", measure);
    center.addEventListener("focusout", schedule);
    measure();
    return () => {
      disposed = true;
      resize?.disconnect();
      crossing?.disconnect();
      el.removeEventListener("scroll", schedule, true);
      center.removeEventListener("focusin", measure);
      center.removeEventListener("focusout", schedule);
      if (frame !== undefined) cancelAnimationFrame(frame);
    };
  }, [scroll, prompt.key, unseen]);
  return (
    <div ref={box} className="cb-conv-prompt" aria-hidden="true">
      {visible ? prompt.text : null}
    </div>
  );
}

// iOS shrinks the available column after the editor receives focus. Keep the whole tray
// in sight if it fits, without scrolling the outer shell or taking over a long draft.
function keepNewComposerVisible(view: HTMLDivElement | null) {
  const tray = view?.querySelector<HTMLElement>('[data-part="new-composer"]');
  if (!view || !tray || typeof ResizeObserver === "undefined") return;
  const observer = new ResizeObserver(() => {
    if (!tray.contains(document.activeElement) || tray.offsetHeight > view.clientHeight) return;
    if (tray.getBoundingClientRect().bottom > view.getBoundingClientRect().bottom) {
      view.scrollTop = view.scrollHeight;
    }
  });
  observer.observe(view);
  observer.observe(tray);
  return () => observer.disconnect();
}

export function ConversationPage({
  titleBar,
  newConversation,
  thread,
  latestPrompt,
  history,
  working,
  queue,
  composer,
  announce,
  properties,
  panel,
  right,
  onCloseRight,
  rightFull,
  onRightFullChange,
  layout = "auto",
  loading,
  reference,
}: ConversationPageProps) {
  const t = useDesignT();
  const segments = useViewportSegments();
  // Two segments: the right area is the second segment's pane, whatever the window's width.
  const narrowWindow = useMediaQuery(INLINE_RIGHT_AREA_BELOW) && !segments;
  const compact = useSizeClass() === "compact";
  const sheetLayout = layout === "sheet" || (layout === "auto" && narrowWindow);
  const [unseen, setUnseen] = useState(false);
  const follow = useFollowBottom<HTMLDivElement>(setUnseen);
  const scrollEl = useRef<HTMLDivElement | null>(null);
  const scroll = useCallback(
    (el: HTMLDivElement | null) => {
      scrollEl.current = el;
      return follow(el);
    },
    [follow],
  );
  // The composer's height as `--cb-composer-h` on the center column: on touch the composer floats
  // over the thread's bottom, and the thread's bottom padding clears it even with a grown
  // (up to 8-line) textarea, so the newest lines are never hidden under it.
  const composerObserver = useRef<ResizeObserver | null>(null);
  const composerBox = useCallback((el: HTMLDivElement | null) => {
    composerObserver.current?.disconnect();
    composerObserver.current = null;
    const center = el?.parentElement ?? null;
    if (el === null || center === null || typeof ResizeObserver === "undefined") return;
    const write = () => {
      const h = Math.ceil(el.getBoundingClientRect().height);
      center.style.setProperty("--cb-composer-h", `${h}px`);
    };
    write();
    const ro = new ResizeObserver(write);
    // Opening the keyboard can change only the safe-area padding.
    ro.observe(el, { box: "border-box" });
    composerObserver.current = ro;
  }, []);
  // One tap on the latest button: to the bottom (a reversed column's origin, scrollTop 0, is the
  // bottom); the scroll event lets the hook resume following and hide the button.
  const toLatest = () => {
    const el = scrollEl.current;
    if (!el) return;
    el.scrollTop = getComputedStyle(el).flexDirection === "column-reverse" ? 0 : el.scrollHeight;
  };
  const root = useRef<HTMLDivElement>(null);
  const [content, setContent] = useState(0);
  const [width, setWidth] = useState(PANEL_DEFAULT);
  const [dragging, setDragging] = useState(false);
  const focusReturn = useFocusReturn();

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
  }, []);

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
    [content],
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

  const composerNode =
    typeof composer === "function"
      ? composer({ sendDisabled: loading?.thread === true })
      : composer;
  const brand = useBrand();
  const lake = newConversation?.greeting != null && newConversation.scene !== false && !brand;
  const center = newConversation ? (
    <div className="cb-conv-center">
      {lake ? <Lake /> : null}
      <div ref={keepNewComposerVisible} className="cb-conv-scroll" data-center="true">
        {lake ? <LakeSky /> : null}
        <div
          className="cb-conv-new"
          data-part="new-conversation-body"
          data-start={
            newConversation.greeting || newConversation.agents || loading?.agents
              ? "true"
              : undefined
          }
          data-quick={newConversation.quickActions ? "true" : undefined}
        >
          {newConversation.greeting ?? (
            <>
              {newConversation.agentName ? (
                <h2 className="cb-conv-new-name">{newConversation.agentName}</h2>
              ) : null}
              {newConversation.description ? (
                <p className="cb-conv-new-desc">{newConversation.description}</p>
              ) : null}
            </>
          )}
          {loading?.agents ? <AgentRowLoading /> : (newConversation.agents ?? null)}
          {newConversation.quickActions ? (
            <div className="cb-conv-new-quick" data-part="new-quick-actions">
              {newConversation.quickActions}
            </div>
          ) : null}
          <div className="cb-conv-new-composer" data-part="new-composer">
            {lake ? (
              <span className="cb-lake-mascot" data-part="lake-mascot" aria-hidden="true" />
            ) : null}
            {composerNode}
          </div>
        </div>
      </div>
    </div>
  ) : (
    <div className="cb-conv-center">
      <div ref={scroll} className="cb-conv-scroll">
        <div
          className="cb-conv-thread"
          data-part="thread"
          data-cap-part="thread"
          aria-busy={loading?.thread ? true : undefined}
        >
          {loading?.thread ? (
            <LoadingThread />
          ) : (
            <>
              {history ? <ThreadHistory {...history} /> : null}
              {thread}
              {/* kept mounted (its live region) once the page uses it */}
              {working !== undefined ? <WorkingLine active={working} /> : null}
              {queue}
            </>
          )}
        </div>
      </div>
      <div ref={composerBox} className="cb-conv-composer">
        {unseen ? (
          <div className="cb-conv-latest" data-part="latest">
            <IconButton
              label={t("conv.latest")}
              icon={<Icon name="arrow-down" size={16} />}
              onClick={toLatest}
            />
          </div>
        ) : null}
        {composerNode}
      </div>
      {latestPrompt && !loading?.thread ? (
        <PromptPreview
          unseen={unseen}
          key={latestPrompt.key}
          prompt={latestPrompt}
          scroll={scrollEl}
        />
      ) : null}
    </div>
  );

  const loadingRight = loading?.rightArea !== undefined && loading.rightArea !== false;
  const rightTitle =
    typeof loading?.rightArea === "object" && loading.rightArea.title !== undefined
      ? loading.rightArea.title
      : t("panel.label");
  const propertiesNode = loadingRight ? (
    <PropertiesPanel>
      <PropertySection title={t("props.context")} state="loading" />
    </PropertiesPanel>
  ) : (
    properties
  );
  const panelNode = loadingRight ? (
    <RightPanel title={rightTitle} state="loading" onClose={onCloseRight} />
  ) : (
    panel
  );
  // In a sheet the properties panel has its own head with ×: on a phone the sheet covers the window,
  // so there is no scrim to tap and the title bar's toggle is hidden under it.
  const propertiesHead = (
    <header className="cb-rpanel-head cb-conv-sheet-head" data-part="sheet-head">
      <span className="cb-rpanel-title-text cb-rpanel-title-plain">{t("props.label")}</span>
      <span className="cb-rpanel-grow" />
      <IconButton
        label={t("overlay.close")}
        icon={<Icon name="x" size={16} />}
        onClick={onCloseRight}
      />
    </header>
  );
  const rightNode = right === "properties" ? propertiesNode : right === "panel" ? panelNode : null;
  const anyLoading =
    loading?.thread === true ||
    loading?.title === true ||
    loadingRight ||
    (newConversation !== undefined && loading?.agents === true);
  const open = rightNode != null && right !== "none";
  const full = rightFull === true && right === "panel" && open;
  // On a phone (auto layout) the open right area is a page pushed over the conversation, full
  // screen, kept by the URL hash the page owns: back closes it.
  const pushed = layout === "auto" && compact && open;
  const sheet = sheetLayout && !pushed;
  const closeRight = useRef(onCloseRight);
  closeRight.current = onCloseRight;
  const pushedBack = useCallback(() => closeRight.current(), []);
  // Inside an AppShell the shell's floating row is the one back and the right
  // area sits in normal flow under it; without one the page draws its own cover and back bar.
  const inShell = useHasShell();
  useRegisterShellPage(
    pushed
      ? { onBack: pushedBack, title: right === "properties" ? t("props.label") : t("panel.label") }
      : {},
  );
  useEffect(() => {
    if (!pushed) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) closeRight.current();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [pushed]);
  const inlineArea = open ? right : "none";
  const rememberOpener = useInlineFocus(root, open && !full && sheet ? "sheet" : inlineArea);
  // The open panel beside the thread, or maximised: one slot element either way, so a full-mode
  // switch keeps the panel's DOM (an embed's iframe and its document survive; moving an iframe in
  // the DOM would reload it). Maximised, the slot leaves the flow and lies over the content area
  // under the title bar, which the empty `panel-full` element holds in the column; its box is
  // measured onto the slot. A sheet is a dialog in a portal: entering or leaving full mode from
  // one moves the panel between documents' places, so there the panel mounts again.
  const slotted = !pushed && right === "panel" && open && (full || !sheet);
  const slot = useRef<HTMLDivElement | null>(null);
  const fullArea = useRef<HTMLDivElement | null>(null);
  const slotFull = slotted && full;
  useLayoutEffect(() => {
    const el = slot.current;
    const area = fullArea.current;
    const page = root.current;
    if (!slotFull || !el || !area || !page) return;
    const write = () => {
      const a = area.getBoundingClientRect();
      const p = page.getBoundingClientRect();
      el.style.setProperty("--cb-conv-full-top", `${a.top - p.top}px`);
      el.style.setProperty("--cb-conv-full-left", `${a.left - p.left}px`);
      el.style.setProperty("--cb-conv-full-w", `${a.width}px`);
      el.style.setProperty("--cb-conv-full-h", `${a.height}px`);
    };
    write();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(write);
    ro.observe(area);
    ro.observe(page);
    return () => ro.disconnect();
  }, [slotFull]);
  useEffect(() => {
    if (!full || !onRightFullChange) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      // a menu or dialog inside the panel closes first (it handles and prevents its own Esc)
      if (e.key === "Escape" && !e.defaultPrevented) onRightFullChange(false);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [full, onRightFullChange]);

  return (
    <div
      ref={root}
      className="cb-template cb-conv-page"
      data-template="ConversationPage"
      data-right={pushed ? "pushed" : right}
      data-right-full={full ? "true" : undefined}
      data-layout={layout}
      data-segments={segments ? "2" : undefined}
      data-sheet={sheet ? "true" : undefined}
      data-shell={pushed && inShell ? "true" : undefined}
    >
      <SkeletonGroup label={t("table.loading")} active={anyLoading}>
        <div
          className="cb-conv-main"
          data-part="conv-main"
          onClickCapture={rememberOpener}
          // covered by the pushed page: out of the tab order and the reading order. In a shell it
          // stays laid out under the pushed section (`data-covered`, not `hidden`), so the thread
          // keeps its scroll position when the right area closes.
          {...(pushed
            ? inShell
              ? { inert: true, "aria-hidden": true, "data-covered": "true" }
              : { inert: true }
            : {})}
        >
          {newConversation ? (
            <NewTitleBar />
          ) : (
            <TitleBar {...titleBar} {...(loading?.title ? { loading: true } : {})} />
          )}
          <div className="cb-conv-cols">
            {full && !pushed ? (
              // the content area the maximised panel slot lies over (below)
              <div ref={fullArea} className="cb-conv-panel-full" data-part="panel-full" />
            ) : (
              center
            )}
            {!sheet && !pushed && right === "properties" ? propertiesNode : null}
          </div>
          {announce !== undefined ? (
            <span className="cb-sr-only" role="status" data-part="run-announce">
              {announce}
            </span>
          ) : null}
        </div>
        {slotted ? (
          <div
            ref={slot}
            className="cb-conv-panel"
            data-part="panel-slot"
            data-full={full ? "true" : undefined}
            style={{ "--cb-conv-panel-w": `${shown}px` } as CSSProperties}
          >
            {/* Children keep their places in both modes (null while maximised): the panel after
                them is never mounted again by a full-mode switch. */}
            {full ? null : (
              // biome-ignore lint/a11y/useSemanticElements: a focusable, adjustable splitter, not an <hr>
              <div
                className="cb-conv-resize"
                role="separator"
                aria-orientation="vertical"
                aria-label={t("panel.resize")}
                aria-valuemin={PANEL_MIN}
                aria-valuemax={content > 0 ? Math.max(PANEL_MIN, content - CHAT_MIN) : undefined}
                aria-valuenow={shown}
                tabIndex={0}
                data-dragging={dragging ? "true" : undefined}
                onKeyDown={onKey}
                onPointerDown={onPointerDown}
                onPointerMove={onPointerMove}
                onPointerUp={onPointerUp}
                onPointerCancel={onPointerUp}
              />
            )}
            {/* The strip above the panel when end window controls take the top row (none on
                macOS): a drag filler, as high as that row. Maximised, the panel is under the
                title bar. */}
            {full ? null : <DragFill />}
            <RightFullContext.Provider value={full}>{panelNode}</RightFullContext.Provider>
          </div>
        ) : null}
        {pushed ? (
          <section
            className="cb-conv-pushed"
            data-part="pushed"
            data-shell={inShell ? "true" : undefined}
            aria-label={t("panel.label")}
          >
            {inShell ? null : (
              <div className="cb-conv-pushed-bar" data-part="pushed-bar">
                <IconButton
                  label={t("panel.back")}
                  icon={<Icon name="chevron-left" size={16} />}
                  density="default"
                  onClick={onCloseRight}
                />
                {right === "properties" ? (
                  <span className="cb-rpanel-title-text cb-rpanel-title-plain">
                    {t("props.label")}
                  </span>
                ) : null}
              </div>
            )}
            <div className="cb-conv-pushed-body" data-part="pushed-body">
              <RightPushedContext.Provider value={true}>{rightNode}</RightPushedContext.Provider>
            </div>
          </section>
        ) : null}
        {sheet ? (
          // Kept mounted in sheet mode so closing runs Radix's close path (focus goes back to the
          // title-bar icon that opened it).
          <RD.Root
            open={open && !full}
            modal={!reference}
            onOpenChange={(o) => {
              if (!o) onCloseRight();
            }}
          >
            {!open ? null : reference ? (
              <>
                <div className="cb-conv-scrim" data-inline="true" data-part="scrim" />
                <SheetContent
                  inline
                  label={t("panel.label")}
                  focusReturn={focusReturn}
                  head={right === "properties" ? propertiesHead : undefined}
                >
                  {rightNode}
                </SheetContent>
              </>
            ) : (
              <RD.Portal>
                <DraggableRightSheet
                  label={t("panel.label")}
                  focusReturn={focusReturn}
                  head={right === "properties" ? propertiesHead : undefined}
                  onDismiss={onCloseRight}
                >
                  {rightNode}
                </DraggableRightSheet>
              </RD.Portal>
            )}
          </RD.Root>
        ) : null}
      </SkeletonGroup>
    </div>
  );
}

/**
 * The right area as a side sheet (spec §6.7): the scrim and the sheet, which follows the finger
 * to the right; a release past 40 % of its width closes it, the scrim fading as it goes.
 */
function DraggableRightSheet({
  label,
  focusReturn,
  head,
  onDismiss,
  children,
}: {
  label: string;
  focusReturn: ReturnType<typeof useFocusReturn>;
  head?: ReactNode;
  onDismiss(): void;
  children?: ReactNode;
}) {
  const sheet = useRef<HTMLDivElement | null>(null);
  const drag = useDragDismiss({
    axis: "x",
    size: () => sheet.current?.offsetWidth ?? 0,
    onDismiss,
  });
  return (
    <>
      <RD.Overlay className="cb-conv-scrim" data-part="scrim" {...drag.scrimProps} />
      <SheetContent
        label={label}
        focusReturn={focusReturn}
        head={head}
        contentRef={sheet}
        {...drag.handleProps}
        {...drag.panelProps}
      >
        {children}
      </SheetContent>
    </>
  );
}

function SheetContent({
  inline,
  label,
  focusReturn,
  head,
  contentRef,
  children,
  ...rest
}: HTMLAttributes<HTMLDivElement> & {
  inline?: boolean;
  contentRef?: Ref<HTMLDivElement>;
  label: string;
  focusReturn: ReturnType<typeof useFocusReturn>;
  /** A head row drawn above the content (the properties sheet's title and ×). */
  head?: ReactNode;
}) {
  return (
    <RD.Content
      {...rest}
      ref={contentRef}
      className="cb-conv-sheet"
      data-part="sheet"
      data-inline={inline ? "true" : undefined}
      aria-describedby={undefined}
      // Drawn in place for the reference set: never steal focus or close on outside clicks.
      {...(inline
        ? {
            onOpenAutoFocus: (e: Event) => e.preventDefault(),
            onInteractOutside: (e: Event) => e.preventDefault(),
          }
        : { onOpenAutoFocus: focusReturn.capture, onCloseAutoFocus: focusReturn.restore })}
    >
      <RD.Title className="cb-sr-only">{label}</RD.Title>
      {head}
      {/* The sheet is a box: the properties sections inside draw as heading and hairline groups
          (a RightPanel resets this: a full-height pane holds content like a page). */}
      <BoxScope kind="properties-sheet">{children}</BoxScope>
    </RD.Content>
  );
}
