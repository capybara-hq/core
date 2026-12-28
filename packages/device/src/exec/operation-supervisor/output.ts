import {
  type ExecTail,
  SandboxOperationOutcomeUnknownError,
  SandboxScopeDeniedError,
} from "@capybara-hq/plugin-sdk";
import { readCommandTail } from "../command-tail.js";
import { ManagedOutputSpool, validateOutputRange } from "../output-spool.js";
import { expireRetained, persist, scheduleControl } from "./journal.js";
import type { SupervisorState } from "./state.js";
import { type Entry, JournalCommitUncertainError, type Live, type StopResult } from "./types.js";

function dispatchFaultCancellation(state: SupervisorState, entry: Entry, live: Live): void {
  const worker = live.worker;
  if (!worker || state.cancellations.has(entry.tag) || entry.stop?.outcome === "stopped") return;
  const attempt = new Promise<void>((resolve) => setImmediate(resolve))
    .then(async (): Promise<StopResult> => {
      try {
        await worker.cancel("Managed output collection failed", 0);
      } catch {
        return { outcome: "cancel-pending" };
      }
      entry.stop = { outcome: "stopped" };
      if (entry.output) entry.output.interruptedCancellation = false;
      state.faultOwners.delete(entry.tag);
      state.notifyOwned();
      scheduleControl(state, entry);
      return entry.stop;
    })
    .finally(() => {
      state.cancellations.delete(entry.tag);
      state.notifyOwned();
    });
  state.cancellations.set(entry.tag, attempt);
  state.notifyOwned();
}

export function collectorFault(
  state: SupervisorState,
  entry: Entry,
  live: Live,
  cause?: unknown,
): void {
  if (!entry.output) return;
  if (entry.output.state !== "fault")
    entry.output.state =
      cause instanceof JournalCommitUncertainError ||
      (cause === undefined && entry.output.state === "uncertain")
        ? "uncertain"
        : "fault";
  entry.output.interruptedCancellation = entry.stop?.outcome !== "stopped";
  entry.state = "unknown";
  delete entry.result;
  entry.revoked = true;
  if (entry.stop?.outcome !== "stopped") entry.stop = { outcome: "cancel-pending" };
  // Latch exact ownership before doing any new storage work. The next event-loop turn
  // lets the rejected output callback release its failure credit before dispatching cancel.
  if (entry.stop.outcome !== "stopped") state.faultOwners.set(entry.tag, live);
  if (!live.worker) return;
  dispatchFaultCancellation(state, entry, live);
  // Register after cancel's dispatch turn. Neither this write nor its journal fallback
  // is awaited by append, failure credit or cancellation; a failed write remains retryable.
  scheduleControl(state, entry);
}

async function openRetainedSpool(
  state: SupervisorState,
  entry: Entry,
  cleanup = false,
): Promise<{ spool: ManagedOutputSpool; temporary: boolean }> {
  const live = state.spools.get(entry.tag);
  if (live) return { spool: live, temporary: false };
  if (!entry.output) throw Error("Retained output lost");
  const spool = await ManagedOutputSpool.openExisting({
    privateRoot: state.outputDir,
    artifactRoot: state.outputDir,
    outputPath: "unused",
    tag: entry.tag,
    locator: entry.output.locator,
    cleanup,
    helpers: state.helpers,
    publish: async () => {
      throw Error("Recovered output cannot append");
    },
    barrier: state.options.outputBarrier,
  });
  return { spool, temporary: true };
}

export async function readOperationOutput(
  state: SupervisorState,
  tag: string,
  opts: { offset: number; maxBytes: number; signal: AbortSignal },
): Promise<
  | { data: Uint8Array; offset: number; nextOffset: number; totalBytes: number }
  | { unavailable: "lost" | "expired" }
> {
  opts = { offset: opts.offset, maxBytes: opts.maxBytes, signal: opts.signal };
  validateOutputRange(opts.offset, opts.maxBytes);
  opts.signal.throwIfAborted();
  const entry = state.validate(tag);
  if (!entry?.output || entry.output.unavailable) return { unavailable: "lost" };
  if (entry.retainUntilMs <= state.now() || entry.output.expired) {
    await expireOperationOutput(state, tag).catch(() => {});
    return { unavailable: "expired" };
  }
  const reading = (async () => {
    let retained: Awaited<ReturnType<typeof openRetainedSpool>> | undefined;
    try {
      retained = await openRetainedSpool(state, entry);
      return await retained.spool.read(opts);
    } catch {
      opts.signal.throwIfAborted();
      return { unavailable: "lost" as const };
    } finally {
      if (retained?.temporary) {
        const closing = retained.spool.close();
        if (opts.signal.aborted) void closing.catch(() => {});
        else await closing;
      }
    }
  })();
  let readers = state.outputReads.get(tag);
  if (!readers) {
    readers = new Set();
    state.outputReads.set(tag, readers);
  }
  readers.add(reading);
  try {
    return await reading;
  } finally {
    readers.delete(reading);
    if (!readers.size) state.outputReads.delete(tag);
  }
}

function persistOutputFlag(
  state: SupervisorState,
  entry: Entry,
  flag: "expired" | "cleaned",
): Promise<void> {
  return state.serial(() => {
    const previous = entry.output;
    if (previous) entry.output = { ...previous, [flag]: true };
    try {
      persist(state);
    } catch (error) {
      if (previous) entry.output = previous;
      throw error;
    }
  });
}

export async function expireOperationOutput(state: SupervisorState, tag: string): Promise<void> {
  const entry = state.validate(tag);
  if (
    !entry?.output ||
    entry.output.cleaned ||
    entry.retainUntilMs > state.now() ||
    state.live.has(tag) ||
    state.cancellations.has(tag) ||
    entry.stop?.outcome === "cancel-pending" ||
    entry.output.interruptedCancellation
  )
    return;
  await Promise.allSettled([...(state.outputReads.get(tag) ?? [])]);
  const { spool } = await openRetainedSpool(state, entry, entry.output.expired === true);
  try {
    await spool.expire(
      () => persistOutputFlag(state, entry, "expired"),
      () => persistOutputFlag(state, entry, "cleaned"),
    );
  } finally {
    await spool.close();
  }
}

export async function readOperationTail(
  state: SupervisorState,
  tag: string,
  opts: { fromByte: number; maxBytes: number; signal: AbortSignal },
): Promise<ExecTail> {
  opts.signal.throwIfAborted();
  const e = state.validate(tag);
  validateOutputRange(opts.fromByte, opts.maxBytes);
  const result = { stdout: "", stderr: "", nextByte: opts.fromByte, truncated: false };
  if (!e) return result;
  if (e.output?.unavailable || e.tailFailed || (e.background && !e.output && e.state === "unknown"))
    throw new SandboxOperationOutcomeUnknownError("Retained output is uncertain");
  if (e.retainUntilMs <= state.now() && !state.owns(tag)) {
    await expireOperationOutput(state, tag);
    expireRetained(state);
    return result;
  }
  try {
    return readCommandTail(
      state.tailFile(tag),
      e.tailBytes ?? 0,
      e.truncated === true,
      opts.fromByte,
      opts.maxBytes,
    );
  } catch (cause) {
    if (cause instanceof SandboxScopeDeniedError) throw cause;
    throw new SandboxOperationOutcomeUnknownError("Retained output is uncertain", { cause });
  }
}
