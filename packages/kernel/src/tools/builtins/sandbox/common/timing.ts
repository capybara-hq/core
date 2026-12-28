import { DEFAULT_SANDBOX_ROOTS, type SandboxRoots } from "@capybara-hq/plugin-sdk";
import type { KernelConfig } from "../../../../config/schema.js";
import { clip } from "../text.js";

// ---- Model-visible notices (English) ----

/**
 * This conversation's first use of its device. The working directory is the instance's workspace,
 * or a bound project's root (`workingRoot`, project root spec §4.3).
 */
export const sandboxStartedNotice = (
  roots: SandboxRoots,
  workingRoot: string = roots.workspace,
): string =>
  workingRoot === roots.workspace
    ? `Device started (first use in this conversation); the working directory is ${roots.workspace}, shared with the device's other conversations.`
    : `Device started (first use in this conversation); the working directory is ${workingRoot}, the project's root, on a device shared with other conversations.`;

/** {@link sandboxStartedNotice} of an instance with the default roots. */
export const SANDBOX_STARTED_NOTICE = sandboxStartedNotice(DEFAULT_SANDBOX_ROOTS);

/** A new instance came up on the device's kept files. */
export const SANDBOX_RESTARTED_NOTICE =
  "The device's instance was restarted; files are kept, running processes are gone and temporary files may be gone.";

/**
 * The device's files were reset (on request, or after they were lost) since this conversation
 * last used it.
 */
export const sandboxFilesResetNotice = (roots: SandboxRoots): string =>
  `The device's files were reset; earlier files in ${roots.workspace} and running processes are gone and temporary files may be gone, so recreate anything you still need.`;

/** {@link sandboxFilesResetNotice} of an instance with the default roots. */
export const SANDBOX_FILES_RESET_NOTICE = sandboxFilesResetNotice(DEFAULT_SANDBOX_ROOTS);

/**
 * Extra margin (ms) on top of a sandbox tool's time limit: creating / resuming the sandbox, and the
 * fallback for stopping a command after its timeout (when the E2B kill script does not finish, the
 * sandbox is restarted: up to about 20 s to kill, plus pause and a cold connect of up to 120 s, about
 * 160 s). Pulling the image on first creation is not included (deployments pre-pull
 * `sandbox.image`; see the sandbox-docker plugin's README in capybara-hq/plugins).
 */
export const SANDBOX_SETUP_MARGIN_MS = 180_000;

/**
 * Base timeout for sandbox tools: `tools.timeoutMs` + lock wait (`sandbox.lockWaitSeconds`) +
 * {@link SANDBOX_SETUP_MARGIN_MS}.
 */
export const sandboxBaseTimeoutMs = (cfg: KernelConfig): number =>
  cfg.tools.timeoutMs + cfg.sandbox.lockWaitSeconds * 1000 + SANDBOX_SETUP_MARGIN_MS;

/**
 * Margin (ms) reserved before the run deadline for stopping a timed-out command and writing the
 * tool result (Ruling M20).
 */
export const RUN_DEADLINE_MARGIN_MS = 30_000;

/**
 * Remaining time (ms) the run allows a sandbox command to execute: deadline minus
 * {@link RUN_DEADLINE_MARGIN_MS}, or Infinity when there is no deadline. May be negative near the
 * deadline; callers clamp to their own floor.
 */
export function runTimeLeftMs(runDeadline: number | undefined, now = Date.now()): number {
  return runDeadline === undefined ? Infinity : runDeadline - RUN_DEADLINE_MARGIN_MS - now;
}

/**
 * Command timeout for glob / grep: at most `tools.timeoutMs`, fitting within the remaining call
 * budget (measured from `startedAt` minus {@link SANDBOX_SETUP_MARGIN_MS} for timeout cleanup) and
 * the remaining run budget ({@link runTimeLeftMs}). Lock wait and sandbox resume time are deducted
 * so the command times out first with an actionable message. At least 1 second.
 */
export function searchTimeoutMs(
  cfg: KernelConfig,
  startedAt: number,
  now = Date.now(),
  runDeadline?: number,
): number {
  const left = startedAt + sandboxBaseTimeoutMs(cfg) - SANDBOX_SETUP_MARGIN_MS - now;
  return Math.max(1000, Math.min(cfg.tools.timeoutMs, left, runTimeLeftMs(runDeadline, now)));
}

/** Model-facing note (English) when the run time budget clamped the command timeout. */
export const runBudgetNote = (seconds: number): string =>
  `This run's time budget limits commands to ${seconds} seconds (configurable via runtime.maxRunSeconds).`;

/** Display summary (zh and en, each clipped to 200 code points; UI only). */
export function display(zh: string, en: string): { summary: { zh: string; en: string } } {
  return { summary: { zh: clip(zh, 200), en: clip(en, 200) } };
}

export { clip };

/** Prepend sandbox status notices to a tool result body. */
export function withNotices(notices: readonly string[], text: string): string {
  return [...notices, text].join("\n\n");
}
