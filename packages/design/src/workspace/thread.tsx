import { useLayoutEffect, useRef } from "react";
import { guardActivation } from "../controls/activation";
import { Markdown } from "../display/markdown";
import { useDesignT } from "../provider";
import { ConversationPage } from "../templates/conversation-page";
import type { ConversationPageProps } from "../templates/conversation-page/types";
import { WorkspaceComposer } from "./composer";
import { HitArea, WaitingMark, WorkingMark, WorkspaceIcon } from "./glyphs";
import { WorkspaceNotice } from "./home";
import type { WorkspaceThreadEntry, WorkspaceThreadProps } from "./types";

function InlineProse({
  text,
  replyRef,
}: Pick<WorkspaceThreadEntry, "replyRef"> & { text: string }) {
  return (
    <Markdown
      text={text}
      paragraph={(content) => (
        <p ref={replyRef} data-part="prose" className="cb-ws-p">
          <span className="cb-ws-msg-text">{content}</span>
        </p>
      )}
    />
  );
}

export function WorkspaceHandoff({
  onComputer,
  needsComputer,
}: {
  onComputer: () => void;
  needsComputer: boolean | undefined;
}) {
  const t = useDesignT();
  return (
    <button
      type="button"
      data-part="handoff"
      className="cb-ws-btn cb-ws-handoff"
      data-variant={needsComputer ? "outline" : undefined}
      onKeyDownCapture={guardActivation}
      onClick={onComputer}
    >
      <WorkspaceIcon name={needsComputer ? "laptop" : "monitor-smartphone"} size={14} />
      {t("ws.thread.newWithComputer")}
      <HitArea />
    </button>
  );
}

function ThreadEntryItem({ entry }: { entry: WorkspaceThreadEntry }) {
  if (entry.content) return <>{entry.content}</>;
  if (entry.kind === "user") {
    return (
      <>
        <div data-part="bubble" className="cb-ws-u">
          <span className="cb-ws-msg-text">{entry.text ?? ""}</span>
        </div>
        {entry.onComputer && (
          <WorkspaceHandoff onComputer={entry.onComputer} needsComputer={entry.needsComputer} />
        )}
      </>
    );
  }
  if (entry.kind === "assistant") {
    return (
      <>
        <InlineProse text={entry.text ?? ""} replyRef={entry.replyRef} />
        {entry.onCopy && <ThreadFooter onCopy={entry.onCopy} footerTime={entry.footerTime} />}
      </>
    );
  }
  if (entry.kind === "tool" && entry.tool) {
    const { tool } = entry;
    return (
      <>
        <button
          type="button"
          data-part="tool-row"
          className="cb-ws-tool"
          aria-expanded={tool.expanded}
          onKeyDownCapture={guardActivation}
          onClick={tool.onToggle}
        >
          <WorkspaceIcon name="chevron-right" size={14} />
          <span className="cb-ws-cut">{tool.label}</span>
          {tool.meta ? <span className="cb-ws-hide">· {tool.meta}</span> : null}
          <HitArea />
        </button>
        {tool.expanded ? (
          <div className={tool.details ? "cb-ws-details" : "cb-ws-steps"}>
            {tool.details ??
              tool.steps.map((step) => (
                <div key={step.id}>
                  <WorkspaceIcon name={step.icon} size={14} />
                  <code className="cb-ws-cut cb-ws-mono">{step.code}</code>
                  {step.meta ? <span className="cb-ws-hide">{step.meta}</span> : null}
                </div>
              ))}
          </div>
        ) : null}
      </>
    );
  }
  if (entry.kind === "action" && entry.action) {
    const { action } = entry;
    return (
      <div>
        <button
          type="button"
          data-part="button"
          className="cb-ws-btn"
          data-variant="outline"
          onKeyDownCapture={guardActivation}
          onClick={action.onClick}
        >
          {action.icon ? <WorkspaceIcon name={action.icon} size={14} /> : null}
          {action.label}
          <HitArea />
        </button>
      </div>
    );
  }
  return null;
}

function ThreadFooter({
  status,
  footerTime,
  onCopy,
}: Pick<WorkspaceThreadProps, "status" | "footerTime" | "onCopy">) {
  const t = useDesignT();
  if (status) {
    return (
      <div data-part="status" className="cb-ws-status">
        {status.kind === "wait" ? <WaitingMark /> : <WorkingMark />}
        {status.text}
      </div>
    );
  }
  if (footerTime === undefined) return null;
  return (
    <div className="cb-ws-ma">
      <button
        type="button"
        data-part="icon-button"
        className="cb-ws-ib"
        aria-label={t("ws.thread.copy")}
        title={t("ws.thread.copy")}
        onKeyDownCapture={guardActivation}
        onClick={onCopy}
      >
        <WorkspaceIcon name="copy" size={16} />
        <HitArea />
      </button>
      <span className="cb-ws-ma-time">{footerTime}</span>
    </div>
  );
}

/** Shared V2 direct conversation thread + composer. */
type ConversationThreadProps = Pick<WorkspaceThreadProps, "composer" | "notice" | "above"> & {
  conversation: ConversationPageProps;
};
export function WorkspaceThread(props: WorkspaceThreadProps | ConversationThreadProps) {
  if ("conversation" in props) {
    return (
      <ConversationPage
        {...props.conversation}
        workspace
        composer={
          <>
            {props.above}
            {props.notice && <WorkspaceNotice modelNotice={props.notice} />}
            <WorkspaceComposer {...props.composer} />
          </>
        }
      />
    );
  }
  return <WorkspaceEntries {...props} />;
}

function WorkspaceEntries({
  entries,
  footerTime,
  onCopy,
  status,
  composer,
  above,
  below,
  notice,
  follow,
}: WorkspaceThreadProps) {
  const viewport = useRef<HTMLDivElement>(null);
  const tracking = useRef(true);
  const tail = entries.at(-1);
  useLayoutEffect(() => {
    const node = viewport.current;
    if (follow && node && tracking.current && tail) node.scrollTop = node.scrollHeight;
  }, [tail, follow]);
  return (
    <>
      <div
        data-part="thread"
        className="cb-ws-thread"
        ref={viewport}
        onScroll={(e) => {
          const node = e.currentTarget;
          tracking.current = node.scrollHeight - node.clientHeight - node.scrollTop < 48;
        }}
      >
        <div className="cb-ws-col">
          {above}
          {entries.map((entry) => (
            <ThreadEntryItem key={entry.id} entry={entry} />
          ))}
          {below}
          <ThreadFooter status={status} footerTime={footerTime} onCopy={onCopy} />
        </div>
      </div>
      {notice && <WorkspaceNotice modelNotice={notice} />}
      <WorkspaceComposer {...composer} />
    </>
  );
}
