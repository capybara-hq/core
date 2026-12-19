import {
  type DeviceProvider,
  deviceExecTagTime,
  type ExecStatus,
  type SandboxHandle,
} from "@capybara-hq/plugin-sdk";
import { parseOpResult } from "@capybara-hq/plugin-sdk/device-protocol";
import type { BackgroundExecution } from "../db/kernel-schema.js";
import { WORKER_AUTHORITY } from "../sandbox/device-call-authority.js";
import type { IfRunningResult, SandboxService } from "../sandbox/sandbox.service.js";
import type { BackgroundFinish } from "./finish.js";
import {
  lastLinesOf,
  MANAGED_READ_MAX_BYTES,
  ManagedOutputUnavailableError,
  type OutputReader,
} from "./managed-output.js";
import type { BackgroundTaskRow } from "./store.js";

type Supervision = Pick<DeviceProvider, "backgroundTail" | "backgroundStatus" | "kill">;

/** The task's recorded ref or generation is malformed or inconsistent: it is never used. */
export class ManagedRefError extends Error {
  constructor(taskId: string) {
    super(
      `Background task ${taskId}'s recorded execution reference is malformed or inconsistent; it cannot be read or stopped`,
    );
    this.name = "ManagedRefError";
  }
}

/** The device's held instance is not the one the task's ref names (a failed read, not a denial). */
export class ManagedInstanceMismatchError extends Error {
  constructor() {
    super("The device's instance does not match the task's recorded execution");
    this.name = "ManagedInstanceMismatchError";
  }
}

/** Validate the bound task tag and exact instance before looking up any output or process. */
export function exactRefOf(task: BackgroundTaskRow): {
  ref: BackgroundExecution;
  deviceId: string;
  generation: number;
} {
  const bad = () => new ManagedRefError(task.id);
  if (
    task.executionRef === null ||
    task.operationId === null ||
    task.instanceId === null ||
    task.instanceGeneration === null ||
    task.deviceId === null ||
    !/^[0-9]{1,16}$/.test(task.instanceGeneration)
  )
    throw bad();
  const ref = task.executionRef;
  const generation = Number(task.instanceGeneration);
  if (
    !Number.isSafeInteger(generation) ||
    ref.tag !== task.taskTag ||
    deviceExecTagTime(ref.tag) === null ||
    ref.instanceId !== task.instanceId ||
    (task.sandboxCreatedAt !== null && task.sandboxCreatedAt.getTime() !== generation)
  )
    throw bad();
  return { ref, deviceId: task.deviceId, generation };
}

/**
 * Runs `fn` with the provider's background supervision on the task's exact recorded instance
 * only: `not_running` / `other_instance` otherwise (never resumed, never another instance's
 * files). The held handle must be the one the ref names.
 */
export async function onManagedInstance<T>(
  ifRunning: SandboxService["ifRunning"],
  task: BackgroundTaskRow,
  fn: (
    bg: Supervision,
    h: SandboxHandle,
    ref: BackgroundExecution,
    signal: AbortSignal,
  ) => Promise<T>,
  signal?: AbortSignal,
): Promise<IfRunningResult<T>> {
  const { ref, deviceId, generation } = exactRefOf(task);
  return ifRunning(
    deviceId,
    { createdAt: new Date(generation), maintenance: true, authority: WORKER_AUTHORITY },
    async (p, h, sig) => {
      if (h.id !== ref.instanceId) throw new ManagedInstanceMismatchError();
      return fn(p, h, ref, sig);
    },
    signal,
  );
}

/** The provider lost supervision of the execution: lost, with the uncertainty retained. */
export const SUPERVISION_LOST: BackgroundFinish = {
  status: "lost",
  lostReason: "supervision_lost",
};

export async function commandStatus(
  bg: Supervision,
  h: SandboxHandle,
  ref: BackgroundExecution,
  signal: AbortSignal,
) {
  return parseOpResult("backgroundStatus", await bg.backgroundStatus(h, { tag: ref.tag }, signal));
}

export function statusEnd(s: ExecStatus): BackgroundFinish | null {
  if (s.state === "running") return null;
  if (s.state !== "exited") return SUPERVISION_LOST;
  const { state: _, exitCode, timedOut, network: _network, ...merge } = s;
  const report = Object.keys(merge).length ? { merge } : {};
  if (timedOut && exitCode === null) return { status: "timed_out", exitCode: 124, ...report };
  if (exitCode == null) return SUPERVISION_LOST;
  return { status: exitCode === 0 ? "completed" : "failed", exitCode, ...report };
}

/**
 * What a finish summary keeps when the exact tail could not be read: labelled, never mistaken for
 * a task that wrote nothing.
 */
export const LAST_LINES_UNAVAILABLE =
  "[Last lines unavailable: the task's retained output could not be read.]";

/**
 * A finish or stop summary: the exact tail's last 20 lines; null when the retained output is
 * unavailable (lost or expired) or the tail read failed.
 */
export async function lastLinesByRef(
  bg: Supervision,
  h: SandboxHandle,
  ref: BackgroundExecution,
  signal: AbortSignal,
): Promise<string | null> {
  try {
    return lastLinesOf((await snapshot(bg, h, ref, signal)).bytes);
  } catch {
    // the end the caller already established stands; only its last lines are missing
    signal.throwIfAborted();
    return null;
  }
}

/** {@link lastLinesByRef}'s answer as a finish event keeps it. */
export const summaryLines = (lines: string | null): string => lines ?? LAST_LINES_UNAVAILABLE;

/**
 * Managed launches retain at most 64 KiB. Read the bounded snapshot once for history,
 * suffix and fresh output. The transport may split it over several UTF-8 windows.
 */
async function snapshot(
  bg: Supervision,
  h: SandboxHandle,
  ref: BackgroundExecution,
  signal: AbortSignal,
) {
  const chunks: Buffer[] = [];
  let fromByte = 0;
  let truncated = false;
  while (fromByte < MANAGED_READ_MAX_BYTES) {
    signal.throwIfAborted();
    const maxBytes = Math.max(4, MANAGED_READ_MAX_BYTES - fromByte);
    const r = parseOpResult(
      "backgroundTail",
      await bg.backgroundTail(h, { tag: ref.tag, fromByte, maxBytes }, signal),
    );
    truncated ||= r.truncated;
    const bytes = Buffer.from(r.stdout + r.stderr);
    if (r.nextByte !== fromByte + bytes.length || r.nextByte > MANAGED_READ_MAX_BYTES)
      throw new ManagedOutputUnavailableError(
        "mismatch",
        "The device returned an inconsistent output position",
      );
    if (!bytes.length) break;
    chunks.push(bytes);
    fromByte = r.nextByte;
  }
  if (!fromByte) {
    const status = await commandStatus(bg, h, ref, signal);
    if (status.state === "unknown" || status.state === "too_old")
      throw new ManagedOutputUnavailableError(
        status.state === "too_old" ? "expired" : "lost",
        "The device no longer retains this task",
      );
  }
  return { bytes: Buffer.concat(chunks), truncated };
}

export function readerOf(
  bg: Supervision,
  h: SandboxHandle,
  ref: BackgroundExecution,
  signal: AbortSignal,
): OutputReader {
  let retained: Awaited<ReturnType<typeof snapshot>> | undefined;
  return async (offset, maxBytes) => {
    retained ??= await snapshot(bg, h, ref, signal);
    const { bytes, truncated } = retained;
    const data = bytes.subarray(offset, offset + maxBytes);
    return { data, offset, nextOffset: offset + data.length, totalBytes: bytes.length, truncated };
  };
}
