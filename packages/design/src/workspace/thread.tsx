import { Fragment } from "react";
import { guardActivation } from "../controls/activation";
import { useDesignT } from "../provider";
import { WorkspaceComposer } from "./composer";
import { HitArea, WaitingMark, WorkingMark, WorkspaceIcon } from "./glyphs";
import type { WorkspaceThreadEntry, WorkspaceThreadProps } from "./types";

function InlineProse({ text }: { text: string }) {
  const parts: { offset: number; text: string; code: boolean }[] = [];
  let cursor = 0;
  for (const segment of text.split(/(`[^`]+`)/g)) {
    const isCode = segment.startsWith("`") && segment.endsWith("`") && segment.length > 2;
    parts.push({
      offset: cursor,
      text: isCode ? segment.slice(1, -1) : segment,
      code: isCode,
    });
    cursor += segment.length;
  }
  return (
    <p data-part="prose" className="cb-ws-p">
      <span className="cb-ws-msg-text">
        {parts.map((part) =>
          part.code ? (
            <code key={part.offset} className="cb-ws-mono">
              {part.text}
            </code>
          ) : (
            <Fragment key={part.offset}>{part.text}</Fragment>
          ),
        )}
      </span>
    </p>
  );
}

function ThreadEntryItem({ entry }: { entry: WorkspaceThreadEntry }) {
  if (entry.kind === "user") {
    return (
      <div data-part="bubble" className="cb-ws-u">
        <span className="cb-ws-msg-text">{entry.text ?? ""}</span>
      </div>
    );
  }
  if (entry.kind === "assistant") {
    return <InlineProse text={entry.text ?? ""} />;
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
          <div className="cb-ws-steps">
            {tool.steps.map((step) => (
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
export function WorkspaceThread({
  entries,
  footerTime,
  onCopy,
  status,
  composer,
}: WorkspaceThreadProps) {
  return (
    <>
      <div data-part="thread" className="cb-ws-thread">
        <div className="cb-ws-col">
          {entries.map((entry) => (
            <ThreadEntryItem key={entry.id} entry={entry} />
          ))}
          <ThreadFooter status={status} footerTime={footerTime} onCopy={onCopy} />
        </div>
      </div>
      <WorkspaceComposer {...composer} />
    </>
  );
}
