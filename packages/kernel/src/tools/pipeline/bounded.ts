import { linkSignals } from "../../linked-signal.js";
import { toolCallDeadlines } from "../call-deadline.js";
import { Stopped } from "./types.js";

/**
 * Runs `work` with timeout and run-abort racing: links the run signal and a timeout signal for
 * `work`, and races against them so even handlers that ignore `signal` settle on time. Returns
 * `{ value }`, `"timeout"`, or `"aborted"`; errors thrown by `work` propagate as-is.
 */
export async function runBounded<T>(
  runSignal: AbortSignal,
  work: (signal: AbortSignal) => Promise<T>,
  /** Additional signal to race against (not forwarded to `work`): throws `Stopped` on abort. */
  interrupt: AbortSignal | undefined,
  /** Timeout limit in milliseconds. */
  timeoutMs: number,
): Promise<{ value: T } | "timeout" | "aborted"> {
  if (runSignal.aborted) return "aborted";
  const deadline = performance.now() + timeoutMs;
  const timeout = new AbortController();
  // Local call timer, always cleared in finally.
  const timer = setTimeout(() => timeout.abort(), timeoutMs);
  // The run outlives the call (2.7a-4 measured 20 runs of 1,000 tool calls: about 1 s of cleanup
  // after a major collection): linked signals, detached when the call ends.
  const call = linkSignals([runSignal, timeout.signal]);
  const signal = call.signal;
  toolCallDeadlines.set(signal, deadline);
  let onAbort: () => void = () => {};
  const raced = interrupt ? linkSignals([signal, interrupt]) : undefined;
  const race = raced?.signal ?? signal;
  const stopped = new Promise<never>((_, reject) => {
    onAbort = () => reject(new Stopped());
    race.addEventListener("abort", onAbort, { once: true });
  });
  stopped.catch(() => {});
  try {
    const p = (async () => work(signal))();
    p.catch(() => {});
    return { value: await Promise.race([p, stopped]) };
  } catch (e) {
    if (signal.aborted) return runSignal.aborted ? "aborted" : "timeout";
    throw e;
  } finally {
    clearTimeout(timer);
    toolCallDeadlines.delete(signal);
    race.removeEventListener("abort", onAbort);
    raced?.dispose();
    call.dispose();
  }
}
