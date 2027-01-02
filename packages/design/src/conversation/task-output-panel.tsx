import type { JSX } from "react";
import { IconButton } from "../controls/button";
import { CodeBlock } from "../display/chat";
import { Icon } from "../icons/icon";
import { useDesignT } from "../provider";
import type { BackgroundTaskStatus, StopWaiting } from "./subagents";
import { fillCopy } from "./tool-copy";

export type TaskOutputPanelProps = {
  /** The task's description: names the region and its stop button. */
  description: string;
  command: string;
  status: BackgroundTaskStatus;
  /** The formatted elapsed time. */
  elapsed: string;
  /** The last lines of the output; empty draws the muted "No output" line, never an empty box. */
  text: string;
  /**
   * `sandbox`: read from the environment now. `event`: the output cannot be read now and the text
   * is the tail the finish event carried. `none`: nothing could be read (no text).
   */
  source: "sandbox" | "event" | "none";
  /** Why the output cannot be read now (with `event` and `none`): the note above the text. */
  unavailable?: TaskOutputUnavailable;
  /**
   * A stop is under way (the task view's `stopping`, or this page's stop in flight): the task still
   * runs, the stop button gives way to "正在停止…" / "Stopping…", announced politely.
   */
  stopping?: boolean;
  /**
   * With `stopping`: the stop is recorded and waits for the device, saying why instead of
   * "Stopping…": `recorded` (the device has not applied it yet), `unreachable` (the device did not
   * answer), `failed` (the device's stop failed; it is attempted again).
   */
  stopWaiting?: StopWaiting;
  onStop(): void;
};

/**
 * Why a task's output cannot be read now (the kernel's reason): `starting`, `not_started` (the
 * launch failed; `detail` says why), `device_offline`, `suspended`, `rebuilt` (the instance and
 * its files are gone), `output_missing`, `no_access`, `unavailable` (the provider is not loaded),
 * `read_failed`.
 */
export type TaskOutputUnavailableReason =
  | "starting"
  | "not_started"
  | "device_offline"
  | "suspended"
  | "rebuilt"
  | "output_missing"
  | "no_access"
  | "unavailable"
  | "read_failed";

export type TaskOutputUnavailable = {
  reason: TaskOutputUnavailableReason;
  /** Where the task ran: a local `device` (its machine) or a cloud `sandbox`; names it in the note. */
  environment: "device" | "sandbox";
  /** A diagnostic line under the note (the failed launch's reason, as the kernel wrote it). */
  detail?: string;
};

const STATUS_COPY = {
  running: "conv.running",
  completed: "background.done",
  failed: "background.failed",
  stopped: "background.stopped",
  timed_out: "background.timedOut",
  lost: "background.lost",
  end_unknown: "background.endUnknown",
} as const;

/**
 * A background task's output in the right panel's body: the command in the design's monospace,
 * the status and elapsed time with a stop button while it runs ("Stopping…" once a stop is under
 * way), the note saying why the output cannot be read now (naming the device or the sandbox),
 * and the last lines in a `CodeBlock`, or the muted "No output" line when there are none. A task
 * that never started has no output line at all.
 */
export function TaskOutputPanel({
  description,
  command,
  status,
  elapsed,
  text,
  source,
  unavailable,
  stopping,
  stopWaiting,
  onStop,
}: TaskOutputPanelProps): JSX.Element {
  const t = useDesignT();
  const failed = status === "failed" || status === "timed_out";
  const env = unavailable ? t(`background.env.${unavailable.environment}`) : "";
  let note: string | null = null;
  if (source !== "sandbox") {
    if (unavailable) {
      const suffix = source === "event" && text !== "" ? ` ${t("background.lastLines")}` : "";
      note = fillCopy(t(`background.unavailable.${unavailable.reason}`), { env }) + suffix;
    } else {
      note = t("background.unavailable.read_failed");
    }
  }
  const never = unavailable?.reason === "not_started" || unavailable?.reason === "starting";
  return (
    <section className="cb-task-output" data-part="task-output" aria-label={description}>
      <div className="cb-task-output-head">
        <span className={failed ? "cb-fail-word" : "cb-muted"} data-part="task-output-status">
          {t(STATUS_COPY[status])}
        </span>
        <span className="cb-faint">{elapsed}</span>
        {status === "running" && stopping === true ? (
          <span
            className="cb-muted cb-task-output-stopping"
            data-part="task-output-stopping"
            role="status"
            aria-live="polite"
          >
            {t(stopWaiting ? `background.stopWaiting.${stopWaiting}` : "background.stopping")}
          </span>
        ) : null}
        {status === "running" && stopping !== true ? (
          <IconButton
            density="dense"
            label={fillCopy(t("background.stop"), { name: description })}
            title={fillCopy(t("background.stopTask"), { name: description })}
            aria-description={fillCopy(t("background.stopTask"), { name: description })}
            icon={<Icon name="square" size={12} />}
            onClick={onStop}
          />
        ) : null}
      </div>
      {status === "running" && !stopping && (
        <div className="cb-muted cb-task-output-note">
          {fillCopy(t("background.stopTask"), { name: description })}
        </div>
      )}
      <div className="cb-task-command" data-part="task-command">
        {command}
      </div>
      {status === "end_unknown" ? (
        <div className="cb-muted cb-task-output-note" data-part="task-output-end-unknown">
          {t("background.checkDevice")}
        </div>
      ) : null}
      {note !== null ? (
        <div className="cb-muted cb-task-output-note" data-part="task-output-note">
          {note}
        </div>
      ) : null}
      {unavailable?.detail ? (
        <div className="cb-faint cb-task-output-detail" data-part="task-output-detail">
          {unavailable.detail}
        </div>
      ) : null}
      {text !== "" ? <CodeBlock text={text} /> : null}
      {text === "" && !never ? (
        <div className="cb-muted cb-task-output-empty" data-part="task-output-empty">
          {t("background.noOutput")}
        </div>
      ) : null}
    </section>
  );
}
