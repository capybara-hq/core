import { type JSX, type ReactNode, useEffect, useState } from "react";
import { useNow, useTimeZone } from "../clock";
import { guardActivation } from "../controls/activation";
import { IconButton } from "../controls/button";
import { formatClockTime, formatDateTime } from "../display/date-time";
import { Icon } from "../icons/icon";
import { useDesignLocale, useDesignT } from "../provider";
import { workspaceTimeFormatter } from "../workspace/copy";
import { HitArea, WorkspaceIcon } from "../workspace/glyphs";

// An agent reply's actions (spec §6.16.4a): copy and the reply's time under an answer, shown on
// hover or focus within, always on touch.

export type ReplyActionsProps = {
  /** The reply's Markdown source: what Copy writes to the clipboard. */
  markdown: string;
  /** When the reply was written. */
  at: Date | number | string;
  /** Pins the look of the catalog and reference blocks: drawn as on hover. */
  shown?: boolean;
  workspace?: boolean;
  /** Pins the confirmation look (a check and "Copied"). */
  copied?: boolean;
};

/**
 * The row under a reply: a dense ghost icon button "Copy" (after it writes the Markdown source the
 * icon is a check and the name "Copied" for two seconds; a refused clipboard shows the alert icon
 * and the manual-copy hint instead), then the time, `HH:mm` in the viewer's zone
 * with the full date and time as its tooltip.
 */
const COPY_LABEL_KEY = {
  idle: "copy.copy",
  copied: "copy.copied",
  manual: "copy.manual",
} as const;

const COPY_ICON_NAME = {
  idle: "copy",
  copied: "check",
  manual: "circle-alert",
} as const;

function WorkspaceTime({ date }: { date: Date }) {
  const zone = useTimeZone();
  const format = workspaceTimeFormatter(useDesignLocale(), useNow(), zone);
  return (
    <time
      data-part="reply-time"
      className="cb-ws-ma-time"
      title={formatDateTime(date, "full", zone)}
      dateTime={Number.isFinite(date.getTime()) ? date.toISOString() : undefined}
    >
      {format(date)}
    </time>
  );
}

export function ReplyActions({
  markdown,
  at,
  workspace,
  shown,
  copied: pinned,
}: ReplyActionsProps): JSX.Element {
  const t = useDesignT();
  const timeZone = useTimeZone();
  const [own, setOwn] = useState<"idle" | "copied" | "manual">("idle");
  const state = pinned ? "copied" : own;
  useEffect(() => {
    if (own === "idle") return;
    const timer = setTimeout(() => setOwn("idle"), 2000);
    return () => clearTimeout(timer);
  }, [own]);
  const copy = async () => {
    try {
      if (typeof navigator === "undefined" || navigator.clipboard === undefined) {
        throw new Error("no clipboard");
      }
      await navigator.clipboard.writeText(markdown);
      setOwn("copied");
    } catch {
      setOwn("manual");
    }
  };
  const date = new Date(at);
  const valid = !Number.isNaN(date.getTime());
  const label = t(COPY_LABEL_KEY[state]);
  if (workspace)
    return (
      <div data-part="reply-actions" className="cb-ws-ma">
        <button
          data-part="reply-copy"
          type="button"
          className="cb-ws-ib"
          aria-label={label}
          title={label}
          onKeyDownCapture={guardActivation}
          onClick={() => void copy()}
        >
          <WorkspaceIcon name={COPY_ICON_NAME[state]} size={16} />
          <HitArea />
        </button>
        <WorkspaceTime date={date} />
      </div>
    );
  return (
    <div
      className="cb-reply-actions"
      data-part="reply-actions"
      data-shown={shown ? "true" : undefined}
    >
      <IconButton
        part="reply-copy"
        density="dense"
        label={label}
        icon={<Icon name={COPY_ICON_NAME[state]} size={14} />}
        onClick={() => void copy()}
      />
      <time
        className="cb-reply-time"
        data-part="reply-time"
        {...(valid ? { dateTime: date.toISOString() } : {})}
        title={formatDateTime(date, "full", timeZone)}
      >
        {formatClockTime(date, timeZone)}
      </time>
    </div>
  );
}

/** An agent reply with its actions under it, shown while the reply is hovered or has focus. */
export function Reply({
  children,
  ...actions
}: { children: ReactNode } & ReplyActionsProps): JSX.Element {
  return (
    <div className="cb-reply" data-part="reply">
      {children}
      <ReplyActions {...actions} />
    </div>
  );
}
