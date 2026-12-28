import { DEFAULT_SANDBOX_ROOTS, type ExecResult } from "@capybara-hq/plugin-sdk";
import type { OutsideSandboxExec } from "../../../../background/launch.js";
import {
  backgroundMaxSeconds,
  managedTaskArtifactPath,
  newTaskId,
} from "../../../../background/launch.js";
import type { KernelConfig } from "../../../../config/schema.js";
import type { ExecPresentation } from "../../../../sandbox/held-operations.js";
import type { SANDBOX_ESCALATED } from "../../../../sandbox/review/permission-candidate.js";
import { clip, display, runBudgetNote, runTimeLeftMs, withNotices } from "../common.js";
import { mergeNotes } from "../merge-notes.js";

/** The command timeout in seconds when `timeout` is not given, at most `sandbox.limits.maxCommandSeconds`. */
export const BASH_DEFAULT_TIMEOUT_SECONDS = 120;
/** The longest `description` (the shell row shows it instead of the command). */
export const BASH_DESCRIPTION_MAX_CHARS = 120;
/** Spill bash output to the output archive once it exceeds this many characters (paged with ReadToolOutput). */
export const BASH_SPILL_CHARS = 30_000;
/** Maximum output bytes collected per command (stdout + stderr); excess is dropped and noted in the result. */
export const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

export interface BashInput {
  command: string;
  /** Required since UI refresh B; calls recorded before it have none. */
  description?: string;
  /** Milliseconds. */
  timeout?: number;
  run_in_background?: boolean;
  /** `escalated`: run this one call outside the OS sandbox once approved. */
  sandbox?: typeof SANDBOX_ESCALATED;
  justification?: string;
}

/** This command's timeout in milliseconds: the given value or the default, at most the maximum. */
export const msFor = (input: BashInput, maxSeconds: number): number =>
  Math.min(input.timeout ?? BASH_DEFAULT_TIMEOUT_SECONDS * 1000, maxSeconds * 1000);

export function backgroundTimeoutMs(input: BashInput, config: KernelConfig): number {
  const maxMs = backgroundMaxSeconds(config) * 1000;
  return Math.max(1, Math.ceil(Math.min(input.timeout ?? maxMs, maxMs) / 1000)) * 1000;
}

/** Resolve the effect fields before asking for an outside-sandbox approval.
 * Bash has no environment input. Owner-device Bash sends no env override in either launch mode.
 */
export function planOutsideExec(
  input: BashInput,
  cwd: string,
  config: KernelConfig,
  runDeadline?: number,
): OutsideSandboxExec {
  if (!input.run_in_background)
    return {
      command: input.command,
      cwd,
      timeoutMs: Math.max(
        1000,
        Math.min(
          msFor(input, config.sandbox.limits.maxCommandSeconds),
          Math.floor(runTimeLeftMs(runDeadline) / 1000) * 1000,
        ),
      ),
    };
  const taskId = newTaskId();
  const timeoutMs = backgroundTimeoutMs(input, config);
  return {
    command: input.command,
    cwd,
    timeoutMs,
    background: {
      taskId,
      outputPath: managedTaskArtifactPath(cwd, taskId),
      retainUntilMs: Date.now() + timeoutMs + config.tools.outputRetentionDays * 86_400_000,
    },
  };
}

/**
 * Format command output as text for the model. `budgetClamped`: the run's deadline clamped the
 * timeout to `seconds` (Ruling M20), so the timeout note points to `runtime.maxRunSeconds` instead
 * of asking the model for a larger timeout. `workspace`: the instance's workspace root.
 */
export function formatExec(
  r: ExecResult,
  seconds: number,
  budgetClamped = false,
  workspace: string = DEFAULT_SANDBOX_ROOTS.workspace,
): string {
  const parts: string[] = [];
  if (r.stdout !== "") parts.push(r.stdout.replace(/\n$/, ""));
  if (r.stderr !== "") parts.push(`[stderr]\n${r.stderr.replace(/\n$/, "")}`);
  if (r.truncated)
    parts.push(`[Output truncated: only the first ${MAX_OUTPUT_BYTES} bytes were kept.]`);
  if (r.timedOut && budgetClamped) {
    parts.push(
      `[timedOut: the command did not finish within ${seconds}s and was stopped. ${runBudgetNote(seconds)} The sandbox is still usable; split the work into shorter steps that save progress to files under ${workspace}, or run long jobs in the background and check on them in a later run.]`,
    );
  } else if (r.timedOut) {
    parts.push(
      `[timedOut: the command did not finish within ${seconds}s and was stopped. The sandbox is still usable; pass a larger timeout in milliseconds (up to the deployment maximum), or split the work into shorter steps that save progress to files under ${workspace}.]`,
    );
  } else if (r.exitCode === null) {
    parts.push(
      "[The command was stopped before it finished; its effects may be partial. Check the sandbox state before retrying.]",
    );
  } else {
    parts.push(`[exit code: ${r.exitCode}]`);
    if (budgetClamped) parts.push(`[${runBudgetNote(seconds)}]`);
  }
  parts.push(...mergeNotes(r));
  return parts.join("\n");
}

export function commandView(description: string | undefined, r: ExecResult) {
  return {
    kind: "command" as const,
    ...(description !== undefined && { description }),
    exitCode: r.exitCode,
    timedOut: r.timedOut,
  };
}

export function commandDisplay(command: string, r: ExecResult, seconds: number) {
  const shown = clip(command, 120);
  if (r.timedOut) {
    return display(
      `命令超时（${seconds} 秒）：${shown}`,
      `Command timed out (${seconds}s): ${shown}`,
    );
  }
  if (r.exitCode === null) {
    return display(`命令被中止：${shown}`, `Command stopped: ${shown}`);
  }
  return display(
    `运行命令（退出码 ${r.exitCode}）：${shown}`,
    `Ran command (exit ${r.exitCode}): ${shown}`,
  );
}

export function timeoutReduction(requested: number | undefined, maxMs: number) {
  return requested !== undefined && requested > maxMs
    ? `\n[timeout ${requested} ms is over the deployment maximum; it was lowered to ${maxMs} ms.]`
    : "";
}

/** Rebuild the text and display of an already-finished command without running the tool. */
export function recoveredBashResult(
  input: BashInput,
  recorded: {
    result: ExecResult;
    workspace: string;
    timeoutMs: number | undefined;
    presentation?: ExecPresentation | undefined;
  },
  maxSeconds: number,
) {
  const asked = msFor(input, maxSeconds);
  const ms = recorded.timeoutMs ?? asked;
  const r = recorded.result;
  const saved = recorded.presentation;
  const lowered = saved?.lowered ?? timeoutReduction(input.timeout, maxSeconds * 1000);
  return {
    text: withNotices(
      saved?.notices ?? [],
      formatExec(r, ms / 1000, saved?.clamped ?? ms < asked, recorded.workspace) +
        lowered +
        (saved?.deferHint ? "" : (saved?.hint ?? "")),
    ),
    deferredHint: saved?.deferHint ? saved.hint : "",
    isError: r.timedOut || r.exitCode === null || saved?.projectRefusal !== undefined,
    view: commandView(input.description, r),
    display: commandDisplay(input.command, r, ms / 1000),
  };
}
