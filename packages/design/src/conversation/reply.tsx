import { type JSX, type ReactNode, useEffect, useState } from "react";
import { useTimeZone } from "../clock";
import { IconButton } from "../controls/button";
import { formatClockTime, formatDateTime } from "../display/date-time";
import { Icon } from "../icons/icon";
import { useDesignT } from "../provider";

// An agent reply's actions (spec §6.16.4a): copy and the reply's time under an answer, shown on
// hover or focus within, always on touch.

export type ReplyActionsProps = {
  /** The reply's Markdown source: what Copy writes to the clipboard. */
  markdown: string;
  /** When the reply was written. */
  at: Date | number | string;
  /** Pins the look of the catalog and reference blocks: drawn as on hover. */
  shown?: boolean;
  /** Pins the confirmation look (a check and "Copied"). */
  copied?: boolean;
};

/**
 * The row under a reply: a dense ghost icon button "Copy" (after it writes the Markdown source the
 * icon is a check and the name "Copied" for two seconds; a refused clipboard shows the alert icon
 * and the manual-copy hint instead), a flexible space and the time, `HH:mm` in the viewer's zone
 * with the full date and time as its tooltip.
 */
export function ReplyActions({
  markdown,
  at,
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
  const label = t(
    state === "copied" ? "copy.copied" : state === "manual" ? "copy.manual" : "copy.copy",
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
        icon={
          <Icon
            name={state === "copied" ? "check" : state === "manual" ? "circle-alert" : "copy"}
            size={14}
          />
        }
        onClick={() => void copy()}
      />
      <span className="cb-grow" />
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
