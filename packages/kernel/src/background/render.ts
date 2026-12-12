import type { EventPayload } from "../conversations/events.js";
import { mergeNotes } from "../tools/builtins/sandbox/merge-notes.js";

/** `42s`, `2m05s`, `1h02m05s`. */
export function formatElapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const pad = (n: number) => String(n).padStart(2, "0");
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m${pad(s % 60)}s`;
  return `${Math.floor(s / 3600)}h${pad(Math.floor((s % 3600) / 60))}m${pad(s % 60)}s`;
}

const LOST_REASONS: Readonly<Record<string, string>> = {
  sandbox_suspended: "the sandbox was suspended",
  sandbox_gone: "the sandbox is gone",
  sandbox_recreated: "the sandbox was recreated",
  process_gone: "its processes ended without an exit code",
  launch_abandoned: "its launch was interrupted",
  stop_confirmed:
    "the device later confirmed the command ended; its original exit status is unavailable",
  stop_unconfirmed:
    "its final state is unknown. Ask the device owner to check whether the command is still running on the device",
  supervision_lost: "its supervision was lost",
  launch_unknown:
    "whether its launch started could not be confirmed; any process it started is being stopped",
  launch_revoked:
    "its launch was revoked before its start was confirmed; any process it started is being stopped",
};

/** Why a task was lost, as the model reads it (an unknown reason as is). */
export const lostReasonText = (reason: string): string => LOST_REASONS[reason] ?? reason;

export const taskReasonText = (task: { lostReason: string | null }): string =>
  lostReasonText(task.lostReason ?? "");

type Finished = EventPayload<"background_task_finished">;

const statusWord = (status: Finished["status"]): string =>
  status === "timed_out" ? "timed out" : status;

/**
 * The model-visible text of a `background_task_finished` event, rendered as a system message (spec
 * 2026-11-05-background-bash-design §2.4):
 *
 * ```
 * Background task bt_k3f9a2 ("Run the test suite") completed with exit code 1 after 4m12s.
 * Last lines:
 * …
 * Full output: /workspace/.capybara/tasks/bt_k3f9a2.out
 * ```
 *
 * Without an exit code the first line has no "with exit code"; without output the last lines are
 * `Last lines: (none)`. What the command's writes became on the machine, when its device reported
 * it (`merge`), follows as the same notes a `Bash` result ends with (`mergeNotes`). A finish a tool
 * call already reported (`reported`) is one short line.
 * Read only from the payload, so a replay renders it identically.
 */
export function renderBackgroundFinished(p: Finished): string {
  const head = `Background task ${p.taskId} (${JSON.stringify(p.description)}) ${statusWord(p.status)}`;
  if (p.reported) return `${head}; already reported.`;
  const lost = p.lostReason === undefined ? "" : ` (${lostReasonText(p.lostReason)})`;
  const exit = p.exitCode === null ? "" : ` with exit code ${p.exitCode}`;
  const lines = p.lastLines.replace(/\n+$/, "");
  return [
    `${head}${lost}${exit} after ${formatElapsed(p.elapsedMs)}.`,
    lines === "" ? "Last lines: (none)" : `Last lines:\n${lines}`,
    `Full output: ${p.outputPath}`,
    ...(p.merge === undefined ? [] : mergeNotes(p.merge)),
  ].join("\n");
}
