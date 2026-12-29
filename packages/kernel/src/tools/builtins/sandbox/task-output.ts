import { setTimeout as sleep } from "node:timers/promises";
import { isSandboxGoneError, ToolError, type ToolSpec } from "@capybara-hq/plugin-sdk";
import { type BackgroundFinish, finishedEventKey } from "../../../background/finish.js";
import { TASK_ID_RE } from "../../../background/launch.js";
import {
  commandStatus,
  exactRefOf,
  lastLinesByRef,
  ManagedRefError,
  onManagedInstance,
  readerOf,
  statusEnd,
  summaryLines,
} from "../../../background/managed.js";
import {
  assembleTaskOutput,
  ManagedOutputCapacityError,
  ManagedOutputUnavailableError,
  type TaskOutputAssembly,
} from "../../../background/managed-output.js";
import { formatElapsed, taskReasonText } from "../../../background/render.js";
import { notRunningAs, RECREATED } from "../../../background/stop.js";
import type { BackgroundTaskRow } from "../../../background/store.js";
import type { IfRunningResult, SandboxService } from "../../../sandbox/sandbox.service.js";
import type { BuiltinCallContext, BuiltinResult, BuiltinTool } from "../../registry.js";
import {
  clip,
  display,
  mapSandboxError,
  runTimeLeftMs,
  type SandboxToolDeps,
  sandboxBaseTimeoutMs,
  sandboxConversationOf,
  sandboxUnusableError,
  unavailableWhenNoSandbox,
} from "./common.js";
import { type DeviceCode, parseDeviceCode } from "./device-code.js";
import { assertDeviceOfRunAccount } from "./device-owner.js";
import { mergeNotes } from "./merge-notes.js";

/** How long `TaskOutput` waits with `block` when `timeout` is not given (ms). */
export const TASK_OUTPUT_DEFAULT_TIMEOUT_MS = 30_000;
/** The longest `TaskOutput` wait (ms). */
export const TASK_OUTPUT_MAX_TIMEOUT_MS = 600_000;
/** How often a blocking `TaskOutput` checks the task (each check an exact status read). */
export const TASK_CHECK_INTERVAL_MS = 2000;

const SPEC: ToolSpec = {
  name: "TaskOutput",
  // Display only (the tool row; not in the fingerprint, never sent to the model).
  keyArgs: ["task_id"],
  description:
    "Read the status and new output of a background task started with Bash and run_in_background: " +
    "the status (running, completed, failed, stopped, timed out or lost), the exit code and the " +
    "elapsed time, then the output the task wrote since the last TaskOutput call for it (a " +
    "bounded slice; the task's whole output file, whose path is in the Bash result, can also be " +
    "read with Read). Use it to check a server's or watcher's log (is it up, did it print an " +
    "error) with block false, or to collect a task's output once you were told it finished. " +
    "With block (the default) it waits until the task finishes or timeout milliseconds pass, " +
    "checking every 2 seconds; a task that never finishes (a server, a watcher) always takes the " +
    "whole timeout, so pass block false for those. A background task that waits for a person (an " +
    "interactive login, a prompt) prints its prompt here; read it while the task waits. Stop a " +
    "task you no longer need with TaskStop.",
  inputSchema: {
    type: "object",
    properties: {
      task_id: {
        type: "string",
        minLength: 1,
        description: "The id of the background task (bt_...) that Bash returned.",
      },
      block: {
        type: "boolean",
        description: "Whether to wait for the task to finish. Default true.",
      },
      timeout: {
        type: "number",
        minimum: 0,
        maximum: TASK_OUTPUT_MAX_TIMEOUT_MS,
        description: `Milliseconds to wait at most when block is true. Default ${TASK_OUTPUT_DEFAULT_TIMEOUT_MS}, at most ${TASK_OUTPUT_MAX_TIMEOUT_MS}; never past the run's own time limit.`,
      },
    },
    required: ["task_id"],
    additionalProperties: false,
  },
};

interface TaskOutputInput {
  task_id: string;
  block?: boolean;
  /** Milliseconds. */
  timeout?: number;
}

// ---- shared with TaskStop ----

/** What `TaskOutput` and `TaskStop` work with. */
export interface TaskEnv {
  store: NonNullable<SandboxToolDeps["background"]>;
  tasks: NonNullable<SandboxToolDeps["tasks"]>;
  ifRunning: SandboxService["ifRunning"];
  devices: SandboxToolDeps["devices"];
  log: SandboxToolDeps["log"];
  subagents?: SandboxToolDeps["subagents"];
}

/**
 * The task tools' dependencies; throws the tool's error when they are missing, or when the
 * conversation's device cannot run (its provider off in the org, or no provider on there: ruling
 * R8, {@link sandboxUnusableError}).
 */
export async function taskEnv(deps: SandboxToolDeps, ctx: BuiltinCallContext): Promise<TaskEnv> {
  const unusable = await sandboxUnusableError(deps, ctx.orgId, sandboxConversationOf(ctx));
  if (unusable !== null) throw unusable;
  const { background, tasks } = deps;
  if (!background || !tasks || !deps.sandbox.ifRunning) {
    throw new ToolError(
      "Background tasks are not available here; use Bash without run_in_background instead.",
    );
  }
  return {
    store: background,
    tasks,
    ifRunning: deps.sandbox.ifRunning.bind(deps.sandbox),
    devices: deps.devices,
    log: deps.log,
    ...(deps.subagents !== undefined && { subagents: deps.subagents }),
  };
}

const notFound = (id: string): ToolError =>
  new ToolError(
    `No background task ${clip(id, 40)} in this conversation. Pass a task id that Bash with run_in_background returned in this conversation; call TaskList to see this conversation's tasks.`,
  );

/**
 * A sub-agent's agentId passed as a task id (as Claude Code's TaskOutput allows for background
 * agents): its report arrives on its own as a notification.
 */
export const subagentNotTaskText = (id: string): string =>
  `${clip(id, 40)} is a sub-agent, not a background task. Its report arrives in this conversation as a notification when it hands back or finishes. Use SendMessage to give it more instructions.`;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Whether `id` is the agentId of a sub-agent in the caller's tree (not a task id). */
async function isSubagentId(env: TaskEnv, ctx: BuiltinCallContext, id: string): Promise<boolean> {
  const trimmed = id.trim();
  return (
    !TASK_ID_RE.test(id) &&
    env.subagents !== undefined &&
    UUID_RE.test(trimmed) &&
    (await env.subagents.inTree(sandboxConversationOf(ctx), trimmed.toLowerCase()))
  );
}

/** {@link notFound}, or {@link subagentNotTaskText} when `id` is a sub-agent of the caller's tree. */
async function missingTask(env: TaskEnv, ctx: BuiltinCallContext, id: string): Promise<ToolError> {
  if (await isSubagentId(env, ctx, id)) return new ToolError(subagentNotTaskText(id.trim()));
  return notFound(id);
}

/**
 * The task `id` when it belongs to the calling conversation; a task of another conversation (a
 * sub-agent's, when called from its parent) is not found, the same as an unknown id. A sub-agent's
 * agentId gets its own text ({@link subagentNotTaskText}).
 */
export async function ownedTask(
  env: TaskEnv,
  ctx: BuiltinCallContext,
  id: string,
): Promise<BackgroundTaskRow> {
  if (!TASK_ID_RE.test(id)) throw await missingTask(env, ctx, id);
  const task = await env.store.get(id);
  if (!task || task.conversationId !== ctx.conversationId) throw notFound(id);
  return task;
}

/**
 * The per-call access re-check of every sandbox tool (`inToolSandbox`): the conversation's
 * device may still be used by its owner. The task tools read a task's own instance without
 * `inToolSandbox`, so they check here first; errors become the tools' errors.
 */
export async function recheckDevice(env: TaskEnv, ctx: BuiltinCallContext): Promise<void> {
  try {
    await env.devices.forTool(ctx.orgId, sandboxConversationOf(ctx));
  } catch (e) {
    throw mapSandboxError(e, env.log);
  }
}

/**
 * The task's status line: `Status: running (2m05s)`, `Status: failed, exit code 3, after 4m12s`,
 * `Status: stopped after 1m00s`, `Status: lost (the sandbox was suspended) after 3s`.
 */
export function statusLine(task: BackgroundTaskRow, now = new Date()): string {
  const end = task.status === "running" ? now : (task.finishedAt ?? now);
  const elapsed = formatElapsed(end.getTime() - task.startedAt.getTime());
  if (task.status === "running") return `Status: running (${elapsed})`;
  let s = `Status: ${task.status === "timed_out" ? "timed out" : task.status}`;
  if (task.lostReason !== null) s += ` (${taskReasonText(task)})`;
  if (task.exitCode !== null) return `${s}, exit code ${task.exitCode}, after ${elapsed}`;
  return `${s} after ${elapsed}`;
}

/** Why the output cannot be read: the task's sandbox instance is not running. */
export function unavailableText(task: BackgroundTaskRow, r: IfRunningResult<unknown>): string {
  if (r.kind === "not_running" && r.status === "suspended") {
    return `[Output unavailable: the sandbox is suspended. Read ${task.outputPath} resumes it and reads what the task wrote.]`;
  }
  return "[Output unavailable: the sandbox that ran this task is gone, and its output with it.]";
}

/** How a running task ended, as the poller would finish it. */
interface End {
  to: BackgroundFinish;
  lastLines: string;
}

/**
 * Finishes the task as `end` says, marked reported: called only once nothing can fail before the
 * result reaches the model, so a reported finish is one the model saw. A task a stop claimed is
 * left to the stop. Returns the task's row afterwards.
 */
async function settle(
  env: TaskEnv,
  task: BackgroundTaskRow,
  end: End | null,
): Promise<BackgroundTaskRow> {
  if (end === null) return task;
  await env.tasks.finisher.finish(task, end.to, end.lastLines, true, { unclaimed: true });
  return (await env.store.get(task.id)) ?? task;
}

/**
 * Built-in `TaskOutput` (spec 2026-11-05-background-bash-design §2.2): a task's status and the
 * output since this conversation's last read of it, by the task's exact ref only (no exec, no
 * path) through `SandboxService.ifRunning` on the task's own instance: it never creates or
 * resumes a sandbox, so a suspended or rebuilt one means the task is lost (its output
 * unavailable). With `block`, checks every {@link TASK_CHECK_INTERVAL_MS}, each under a lease of
 * its own, until the task ends or the wait (at most `timeout` and the run's time left) is over.
 * The output read is capped at `tools.outputSpillChars` bytes; the pipeline spills the result
 * beyond that.
 */
export function taskOutputTool(deps: SandboxToolDeps): BuiltinTool {
  return {
    spec: SPEC,
    defaultPolicy: "allow",
    unavailable: unavailableWhenNoSandbox(deps),
    timeoutMs: (input) => {
      const { block, timeout } = input as TaskOutputInput;
      const wait =
        block === false
          ? 0
          : Math.min(timeout ?? TASK_OUTPUT_DEFAULT_TIMEOUT_MS, TASK_OUTPUT_MAX_TIMEOUT_MS);
      return wait + sandboxBaseTimeoutMs(deps.config.get());
    },
    async run(input, ctx) {
      const { task_id, block = true, timeout } = input as TaskOutputInput;
      // another account's run never reads or stops on the owner's device (activated)
      assertDeviceOfRunAccount(ctx);
      const env = await taskEnv(deps, ctx);
      // A sub-agent's agentId is answered, not refused: where its report arrives is the answer
      // (acceptance 2026-11-13: guidance the model is expected to follow is not a failed call).
      // TaskStop keeps the error: it cannot stop a sub-agent.
      if (await isSubagentId(env, ctx, task_id)) {
        const id = clip(task_id.trim(), 40);
        return {
          content: [{ type: "text" as const, text: subagentNotTaskText(task_id.trim()) }],
          isError: false,
          display: display(`查看子智能体：${id}`, `Checked sub-agent: ${id}`),
        };
      }
      const task = await ownedTask(env, ctx, task_id);
      await recheckDevice(env, ctx);
      return managedTaskOutput(deps, env, ctx, task, block, timeout);
    },
  };
}

/** A managed task's ref or provider failure as the tool's error (never a fallback read). */
function managedReadError(env: TaskEnv, task: BackgroundTaskRow, e: unknown): unknown {
  if (e instanceof ManagedRefError) {
    return new ToolError(
      `Background task ${task.id}'s recorded execution reference is malformed or inconsistent, so its output cannot be read; call TaskList to see its status, or Read ${task.outputPath}.`,
    );
  }
  if (e instanceof ManagedOutputCapacityError) {
    return new ToolError(`Background task ${task.id}'s output could not be read: ${e.message}.`);
  }
  if (e instanceof ToolError) return e;
  const mapped = mapSandboxError(e, env.log);
  if (mapped instanceof ToolError) return mapped;
  const why = e instanceof Error ? e.message : String(e);
  return new ToolError(
    `Background task ${task.id}'s output could not be read (${clip(why, 300)}); nothing was consumed. Retry TaskOutput.`,
  );
}

/** Why a managed task's retained output cannot be read (the cursor never moves for it). */
function retainedUnavailableText(e: ManagedOutputUnavailableError): string {
  if (e.reason === "expired")
    return "[Output unavailable: the task's retained output has expired.]";
  if (e.reason === "mismatch") {
    return "[Output unavailable: the read position is past the task's retained output.]";
  }
  return "[Output unavailable: the task's retained output was lost.]";
}

/** What one exact-ref look at a managed task saw. */
interface ManagedSeen {
  end: BackgroundFinish | null;
  read: TaskOutputAssembly | ManagedOutputUnavailableError;
  lastLines: string;
}

/**
 * `TaskOutput` of a managed task (permission runtime cutover phase 8.3): status, positional
 * reads and the finish's tail by its exact ref on its exact instance (never resumed, no exec, no
 * path). The output is the bytes from the persisted cursor on, assembled through bounded reads
 * with a 4,096-byte parser history; the cursor advances only by the raw bytes delivered as text.
 * A live incomplete trailing character is left for a later read; at a verified terminal end
 * (status established before the read) every remaining byte is delivered with replacement
 * decoding. Unavailable retained output moves nothing and, for a finished task, shows its labelled
 * finish summary, never invented bytes.
 */
function unstartedTaskReason(task: BackgroundTaskRow): string {
  if (task.status === "running") {
    return task.launchState === "cancel-pending"
      ? "[No output: the task was stopped while it was starting.]"
      : "[The task is still starting; no output yet.]";
  }
  if (task.lostReason === "stop_unconfirmed") {
    return "[No output: the device did not confirm the command's final state.]";
  }
  if (task.lostReason === "stop_confirmed") {
    return "[No output: the device confirmed the command ended.]";
  }
  if (task.lostReason === "launch_unknown") {
    return "[No output: whether the command started could not be confirmed.]";
  }
  if (task.status === "stopped" && task.instanceGeneration !== null) {
    // dispatched (its instance recorded), then stopped by its operation revoke unconfirmed
    return "[No output: the task was stopped before its start was confirmed.]";
  }
  return "[No output: the command never started.]";
}

async function waitForManagedTask(
  env: TaskEnv,
  ctx: BuiltinCallContext,
  first: BackgroundTaskRow,
  timeout: number | undefined,
): Promise<BackgroundTaskRow> {
  let task = first;
  const wait = Math.max(
    0,
    Math.min(
      timeout ?? TASK_OUTPUT_DEFAULT_TIMEOUT_MS,
      TASK_OUTPUT_MAX_TIMEOUT_MS,
      runTimeLeftMs(ctx.runDeadline),
    ),
  );
  const until = Date.now() + wait;
  while (task.status === "running" && Date.now() < until) {
    let r: Awaited<ReturnType<typeof onManagedInstance<BackgroundFinish | null>>>;
    try {
      r = await onManagedInstance(
        env.ifRunning,
        task,
        async (bg, h, ref, sig) => statusEnd(await commandStatus(bg, h, ref, sig)),
        ctx.signal,
      );
    } catch (e) {
      throw managedReadError(env, task, e);
    }
    if (r.kind !== "ran" || r.value !== null) break;
    const left = until - Date.now();
    if (left <= 0) break;
    await sleep(Math.min(TASK_CHECK_INTERVAL_MS, left), undefined, { signal: ctx.signal });
    task = (await env.store.get(task.id)) ?? task;
  }
  return task;
}

async function settleManagedEnd(
  env: TaskEnv,
  ctx: BuiltinCallContext,
  t: BackgroundTaskRow,
  cancelling: boolean,
  end: { to: BackgroundFinish; lastLines: string } | null,
): Promise<BackgroundTaskRow> {
  if (end === null || t.status !== "running") return t;
  if (!cancelling) return settle(env, t, end);
  try {
    return await env.tasks.stopper.stop(t, "revoked", ctx.signal, { reported: true });
  } catch (e) {
    // the owed stop stays with the poller; this read still answers
    env.log?.warn("cannot settle a cancelled background task from TaskOutput", {
      taskId: t.id,
      err: e,
    });
    return (await env.store.get(t.id)) ?? t;
  }
}

async function readManagedSnapshot(
  env: TaskEnv,
  cur: BackgroundTaskRow,
  budget: number,
  cancelling: boolean,
  signal: AbortSignal,
): Promise<Awaited<ReturnType<typeof onManagedInstance<ManagedSeen>>>> {
  return onManagedInstance(
    env.ifRunning,
    cur,
    async (bg, h, ref, sig): Promise<ManagedSeen> => {
      // terminal collection is established before the metadata snapshot, never after it
      const end = cur.status === "running" ? statusEnd(await commandStatus(bg, h, ref, sig)) : null;
      let read: ManagedSeen["read"];
      try {
        read = await assembleTaskOutput(readerOf(bg, h, ref, sig), {
          offset: cur.readOffset,
          budget,
          terminal: cur.status !== "running" || end !== null,
          signal: sig,
        });
      } catch (e) {
        if (!(e instanceof ManagedOutputUnavailableError)) throw e;
        read = e;
      }
      // a cancellation's end is settled by the exact stop below, which reads its own tail
      const lastLines =
        end === null || cancelling ? "" : summaryLines(await lastLinesByRef(bg, h, ref, sig));
      return { end, read, lastLines };
    },
    signal,
  );
}

async function offlineEndedResult(
  deps: SandboxToolDeps,
  task: BackgroundTaskRow,
): Promise<BuiltinResult> {
  const summary = await finishSummary(deps, task);
  return result(task, [
    statusLine(task),
    "[Output unavailable: the machine that ran this task is offline or was signed out, so its output cannot be read.]",
    ...(summary === null
      ? []
      : [`Last lines recorded when the task finished (not new output):\n${summary}`]),
    ...(await finishedMergeNotes(deps, task)),
  ]);
}

async function retainedUnavailableResult(
  deps: SandboxToolDeps,
  env: TaskEnv,
  ctx: BuiltinCallContext,
  task: BackgroundTaskRow,
  cancelling: boolean,
  end: BackgroundFinish | null,
  lastLines: string,
  read: ManagedOutputUnavailableError,
): Promise<BuiltinResult> {
  const settled = await settleManagedEnd(
    env,
    ctx,
    task,
    cancelling,
    end === null ? null : { to: end, lastLines },
  );
  const lines = [statusLine(settled), retainedUnavailableText(read)];
  const summary = settled.status === "running" ? null : await finishSummary(deps, settled);
  if (summary !== null) {
    lines.push(`Last lines recorded when the task finished (not new output):\n${summary}`);
  }
  return result(settled, [...lines, ...(await finishedMergeNotes(deps, settled))]);
}

async function managedTaskOutput(
  deps: SandboxToolDeps,
  env: TaskEnv,
  ctx: BuiltinCallContext,
  first: BackgroundTaskRow,
  block: boolean,
  timeout: number | undefined,
): Promise<BuiltinResult> {
  let task = first;
  if (task.executionRef === null) {
    return result(task, [statusLine(task), unstartedTaskReason(task)]);
  }
  try {
    exactRefOf(task);
  } catch (e) {
    throw managedReadError(env, task, e);
  }
  if (block && task.status === "running") {
    task = await waitForManagedTask(env, ctx, task, timeout);
  }
  const budget = deps.config.get().tools.outputSpillChars;
  const cur = task;
  // A stop was asked for: the SDK status has no stopped state (an applied cancellation reads as an
  // exit), so the end is settled only by the provider's atomically claimed stop outcome.
  const cancelling = cur.launchState === "cancel-pending" || cur.cancelRequestedAt !== null;
  let seen: Awaited<ReturnType<typeof onManagedInstance<ManagedSeen>>>;
  try {
    seen = await readManagedSnapshot(env, cur, budget, cancelling, ctx.signal);
  } catch (e) {
    if (isSandboxGoneError(e)) seen = { kind: "other_instance" };
    // an aborted call ends as aborted, never as an answer
    else if (ctx.signal.aborted) throw e;
    else if (task.status !== "running") {
      // an ended task's status stands when its device cannot be read (offline, signed out)
      return offlineEndedResult(deps, task);
    } else throw managedReadError(env, task, e);
  }
  if (seen.kind !== "ran") {
    if (task.status === "running") {
      const to = seen.kind === "not_running" ? notRunningAs(seen.status) : RECREATED;
      task = await settleManagedEnd(env, ctx, task, cancelling, { to, lastLines: "" });
    }
    return result(task, [statusLine(task), unavailableText(task, seen)]);
  }
  const { end, read, lastLines } = seen.value;
  if (read instanceof ManagedOutputUnavailableError) {
    return retainedUnavailableResult(deps, env, ctx, task, cancelling, end, lastLines, read);
  }
  const used = read.delivered.length;
  if (used > 0) await env.store.advanceOffset(task.id, read.nextOffset);
  task = await settleManagedEnd(
    env,
    ctx,
    task,
    cancelling,
    end === null ? null : { to: end, lastLines },
  );
  const parts: string[] = [];
  if (read.remaining > 0) {
    parts.push(
      `[${read.remaining} more bytes of output after this; call TaskOutput again to read them, or Read ${task.outputPath}.]`,
    );
  }
  parts.push(used === 0 ? "[No new output.]" : read.text);
  // the parser sees the re-read history plus the new bytes, so a prompt split across reads matches
  const loginCode = used > 0 ? parseDeviceCode(read.parserText) : null;
  return result(
    task,
    [statusLine(task), ...parts, ...(await finishedMergeNotes(deps, task))],
    loginCode,
  );
}

/** The task's finished event, or undefined when there is none (or no event log). */
async function finishedEvent(deps: SandboxToolDeps, task: BackgroundTaskRow) {
  const ev = await deps.eventLog.findByIdem?.(task.conversationId, finishedEventKey(task.id));
  return ev?.type === "background_task_finished" ? ev : undefined;
}

/** The last lines the task's finished event kept; null when there is none (or no event log). */
async function finishSummary(
  deps: SandboxToolDeps,
  task: BackgroundTaskRow,
): Promise<string | null> {
  const ev = await finishedEvent(deps, task);
  return ev === undefined ? null : ev.payload.lastLines.replace(/\n$/, "") || "(none)";
}

/** The line before merge notes the completion notice carries too (not news to the model). */
export const MERGE_NOTES_RECORDED =
  "File changes recorded when the task finished (also in its completion notice; not new):";

/**
 * What an ended task's writes became on the machine, as its finish logged them (`mergeNotes`, the
 * notes a `Bash` result ends with): empty while it runs, or when its device reported nothing.
 * When the finish was not reported by a tool call, its completion notice carries the same notes,
 * so they come under {@link MERGE_NOTES_RECORDED}. Shared with `TaskStop`.
 */
export async function finishedMergeNotes(
  deps: SandboxToolDeps,
  task: BackgroundTaskRow,
): Promise<string[]> {
  if (task.status === "running") return [];
  const payload = (await finishedEvent(deps, task))?.payload;
  if (payload?.merge === undefined) return [];
  const notes = mergeNotes(payload.merge);
  return notes.length > 0 && !payload.reported ? [MERGE_NOTES_RECORDED, ...notes] : notes;
}

function result(task: BackgroundTaskRow, lines: string[], loginCode: DeviceCode | null = null) {
  const d = clip(task.description, 120);
  return {
    content: [{ type: "text" as const, text: lines.join("\n") }],
    isError: false,
    display: display(`读取后台任务输出：${d}`, `Read background task output: ${d}`),
    // kernel-internal (see `BuiltinResult.loginCode`): never part of the content above
    ...(loginCode !== null && { loginCode }),
  };
}
