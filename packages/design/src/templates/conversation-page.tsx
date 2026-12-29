import { type HTMLAttributes, type ReactNode, useCallback, useRef, useState } from "react";
import { IconButton } from "../controls/button";
import { ThreadHistory } from "../conversation/thread-history";
import { NewTitleBar, TitleBar } from "../conversation/title-bar";
import { WorkingLine } from "../conversation/working-line";
import { SkeletonGroup } from "../display/skeleton";
import { Icon } from "../icons/icon";
import { useFocusReturn } from "../overlays/focus-return";
import { useDesignT } from "../provider";
import { useViewportSegments } from "../shell/segments";
import { useHasShell, useRegisterShellPage } from "../shell/shell-page";
import { INLINE_RIGHT_AREA_BELOW, useSizeClass } from "../shell/size-class";
import { useMediaQuery } from "../shell/use-media-query";
import { useEscapeKey, useFullSlotBounds, useInlineFocus } from "./conversation-page/focus";
import { NewConversationCenter } from "./conversation-page/new-conversation-body";
import { usePanelResize } from "./conversation-page/panel-width";
import { LoadingThread, PromptPreview } from "./conversation-page/prompt-preview";
import {
  PropertiesSheetHead,
  RightAreaPanelSlot,
  RightAreaPushed,
  RightAreaSheet,
  useRightAreaNodes,
} from "./conversation-page/right-sheet";
import type { ConversationPageProps } from "./conversation-page/types";
import { useFollowBottom } from "./follow-bottom";

// The conversation page (T7, design spec §5.4): the middle column (title bar, thread, composer)
// and one right area: the properties panel inside the middle column, or one right
// panel beside it, full height and resizable. Below a 1280 window the right area is a sheet.

export {
  CHAT_MIN,
  clampPanelWidth,
  PANEL_DEFAULT,
  PANEL_MIN,
  PANEL_STEP,
  PANEL_WIDTH_KEY,
} from "./conversation-page/panel-width";
export type { ConversationPageProps } from "./conversation-page/types";

function useComposerHeight() {
  // The composer's height as `--cb-composer-h` on the center column: on touch the composer floats
  // over the thread's bottom, and the thread's bottom padding clears it even with a grown
  // (up to 8-line) textarea, so the newest lines are never hidden under it.
  const observer = useRef<ResizeObserver | null>(null);
  return useCallback((el: HTMLDivElement | null) => {
    observer.current?.disconnect();
    observer.current = null;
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
    observer.current = ro;
  }, []);
}

function getMainInertProps(
  pushed: boolean,
  inShell: boolean,
): HTMLAttributes<HTMLDivElement> & { inert?: boolean; "data-covered"?: string } {
  if (!pushed) return {};
  // covered by the pushed page: out of the tab order and the reading order. In a shell it
  // stays laid out under the pushed section (`data-covered`, not `hidden`), so the thread
  // keeps its scroll position when the right area closes.
  if (inShell) return { inert: true, "aria-hidden": true, "data-covered": "true" };
  return { inert: true };
}

function ConversationThreadCenter({
  thread,
  latestPrompt,
  history,
  working,
  queue,
  loadingThread,
  composerNode,
}: {
  thread: ReactNode;
  latestPrompt: ConversationPageProps["latestPrompt"];
  history: ConversationPageProps["history"];
  working: ConversationPageProps["working"];
  queue: ReactNode;
  loadingThread: boolean;
  composerNode: ReactNode;
}) {
  const t = useDesignT();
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
  const composerBox = useComposerHeight();
  // One tap on the latest button: to the bottom (a reversed column's origin, scrollTop 0, is the
  // bottom); the scroll event lets the hook resume following and hide the button.
  const toLatest = () => {
    const el = scrollEl.current;
    if (!el) return;
    el.scrollTop = getComputedStyle(el).flexDirection === "column-reverse" ? 0 : el.scrollHeight;
  };
  return (
    <div className="cb-conv-center">
      <div ref={scroll} className="cb-conv-scroll">
        <div
          className="cb-conv-thread"
          data-part="thread"
          data-cap-part="thread"
          aria-busy={loadingThread ? true : undefined}
        >
          {loadingThread ? (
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
      {latestPrompt && !loadingThread ? (
        <PromptPreview
          unseen={unseen}
          key={latestPrompt.key}
          prompt={latestPrompt}
          scroll={scrollEl}
        />
      ) : null}
    </div>
  );
}

function resolveRightLayout({
  layout,
  narrowWindow,
  compact,
  right,
  rightNode,
  rightFull,
}: {
  layout: NonNullable<ConversationPageProps["layout"]>;
  narrowWindow: boolean;
  compact: boolean;
  right: ConversationPageProps["right"];
  rightNode: ReactNode;
  rightFull: boolean | undefined;
}) {
  const sheetLayout = layout === "sheet" || (layout === "auto" && narrowWindow);
  const open = rightNode != null && right !== "none";
  const full = rightFull === true && right === "panel" && open;
  // On a phone (auto layout) the open right area is a page pushed over the conversation, full
  // screen, kept by the URL hash the page owns: back closes it.
  const pushed = layout === "auto" && compact && open;
  const sheet = sheetLayout && !pushed;
  // The open panel beside the thread, or maximised: one slot element either way, so a full-mode
  // switch keeps the panel's DOM (an embed's iframe and its document survive; moving an iframe in
  // the DOM would reload it). Maximised, the slot leaves the flow and lies over the content area
  // under the title bar, which the empty `panel-full` element holds in the column; its box is
  // measured onto the slot. A sheet is a dialog in a portal: entering or leaving full mode from
  // one moves the panel between documents' places, so there the panel mounts again.
  const slotted = !pushed && right === "panel" && open && (full || !sheet);
  const inlineArea = open ? right : "none";
  const focusTarget: "none" | "sheet" | "properties" | "panel" =
    open && !full && sheet ? "sheet" : inlineArea;
  return { open, full, pushed, sheet, slotted, focusTarget };
}

function isAnyLoading(
  loading: ConversationPageProps["loading"],
  loadingRight: boolean,
  hasNewConversation: boolean,
): boolean {
  if (loading?.thread || loading?.title || loadingRight) return true;
  return hasNewConversation && loading?.agents === true;
}

function ConversationTitleBar({
  newConversation,
  titleBar,
  loadingTitle,
}: {
  newConversation: ConversationPageProps["newConversation"];
  titleBar: ConversationPageProps["titleBar"];
  loadingTitle: boolean;
}) {
  if (newConversation) return <NewTitleBar />;
  return <TitleBar {...titleBar} {...(loadingTitle ? { loading: true } : {})} />;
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
  const root = useRef<HTMLDivElement>(null);
  const focusReturn = useFocusReturn();
  const resize = usePanelResize(root);

  const composerNode =
    typeof composer === "function"
      ? composer({ sendDisabled: loading?.thread === true })
      : composer;

  const { loadingRight, propertiesNode, panelNode, rightNode } = useRightAreaNodes({
    right,
    properties,
    panel,
    loadingRightArea: loading?.rightArea,
    onCloseRight,
  });
  const anyLoading = isAnyLoading(loading, loadingRight, newConversation !== undefined);
  const { open, full, pushed, sheet, slotted, focusTarget } = resolveRightLayout({
    layout,
    narrowWindow,
    compact,
    right,
    rightNode,
    rightFull,
  });

  const closeRight = useRef(onCloseRight);
  closeRight.current = onCloseRight;
  const pushedBack = useCallback(() => closeRight.current(), []);
  // Inside an AppShell the shell's floating row is the one back and the right
  // area sits in normal flow under it; without one the page draws its own cover and back bar.
  const inShell = useHasShell();
  const pushedTitle = right === "properties" ? t("props.label") : t("panel.label");
  useRegisterShellPage(pushed ? { onBack: pushedBack, title: pushedTitle } : {});
  useEscapeKey(pushed, pushedBack);
  const rememberOpener = useInlineFocus(root, focusTarget);

  const slot = useRef<HTMLDivElement | null>(null);
  const fullArea = useRef<HTMLDivElement | null>(null);
  useFullSlotBounds(slotted && full, slot, fullArea, root);
  const exitFull = useCallback(() => onRightFullChange?.(false), [onRightFullChange]);
  useEscapeKey(full && onRightFullChange !== undefined, exitFull);

  const center = newConversation ? (
    <NewConversationCenter
      newConversation={newConversation}
      loadingAgents={loading?.agents === true}
      composerNode={composerNode}
    />
  ) : (
    <ConversationThreadCenter
      thread={thread}
      latestPrompt={latestPrompt}
      history={history}
      working={working}
      queue={queue}
      loadingThread={loading?.thread === true}
      composerNode={composerNode}
    />
  );

  const showInlineProperties = !sheet && !pushed && right === "properties";
  const showFullPlaceholder = full && !pushed;
  const sheetHead =
    right === "properties" ? <PropertiesSheetHead onClose={onCloseRight} /> : undefined;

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
          {...getMainInertProps(pushed, inShell)}
        >
          <ConversationTitleBar
            newConversation={newConversation}
            titleBar={titleBar}
            loadingTitle={loading?.title === true}
          />
          <div className="cb-conv-cols">
            {showFullPlaceholder ? (
              // the content area the maximised panel slot lies over (below)
              <div ref={fullArea} className="cb-conv-panel-full" data-part="panel-full" />
            ) : (
              center
            )}
            {showInlineProperties ? propertiesNode : null}
          </div>
          {announce !== undefined ? (
            <span className="cb-sr-only" role="status" data-part="run-announce">
              {announce}
            </span>
          ) : null}
        </div>
        {slotted ? (
          <RightAreaPanelSlot
            slotRef={slot}
            full={full}
            shown={resize.shown}
            content={resize.content}
            dragging={resize.dragging}
            onKey={resize.onKey}
            onPointerDown={resize.onPointerDown}
            onPointerMove={resize.onPointerMove}
            onPointerUp={resize.onPointerUp}
            panelNode={panelNode}
          />
        ) : null}
        {pushed ? (
          <RightAreaPushed
            inShell={inShell}
            right={right}
            onCloseRight={onCloseRight}
            rightNode={rightNode}
          />
        ) : null}
        {sheet ? (
          <RightAreaSheet
            open={open}
            full={full}
            reference={reference}
            focusReturn={focusReturn}
            head={sheetHead}
            onCloseRight={onCloseRight}
            rightNode={rightNode}
          />
        ) : null}
      </SkeletonGroup>
    </div>
  );
}
