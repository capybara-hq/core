import type { ChildProcess } from "node:child_process";
import { acquireSealedRuntime, type SealedRuntime, stagePrivateSource } from "../runtime-source.js";
import { forkWorker, spareKey, workerAlive, workerMessage } from "./ipc.js";

/**
 * A spare operation worker: a fresh worker process that has imported the sealed sandbox runtime
 * (and checked its patches) and nothing else. It holds no configuration, no proxy, no command and
 * no rules; the next sandboxed command of the same runtime takes it and initializes the sandbox
 * with its own rules, exactly as a worker forked for it would. One worker still serves one command
 * and then ends, so nothing of a command (its rules, network grants, proxy or processes) carries
 * over to the next: only the process start and the runtime's import move off the command's path.
 */
interface SpareWorker {
  key: string;
  child: ChildProcess;
  loaded: Promise<boolean>;
  timer: NodeJS.Timeout;
}

/** How long an unused spare worker waits for a command before it ends. */
export const SPARE_WORKER_IDLE_MS = 120_000;
/**
 * How long a command waits for a spare worker still importing the runtime before it forks its
 * own: a fresh worker would take about as long.
 */
export const SPARE_LOAD_WAIT_MS = 1_000;

let spare: SpareWorker | undefined;
/** A spare worker being started: a command arriving meanwhile waits for it rather than racing it. */
let warming: Promise<void> | undefined;
/** Moved by every discard: a spare whose start began before it is never kept. */
let spareEpoch = 0;

/**
 * Test seam: once any spare start has settled, whether a spare is kept (undefined: none) and
 * whether it loaded the runtime.
 */
export async function spareWorkerLoaded(): Promise<boolean | undefined> {
  await warming;
  return spare ? spare.loaded : undefined;
}

/**
 * Ends the spare worker, if any, and any spare still starting (a superseded backend, a test's
 * clean-up). The end is decided at once; the returned promise settles once a start that was in
 * flight has stopped touching the state directory (it may still be staging the worker's source
 * there), so a caller that removes the directory awaits it first.
 */
export function discardSpareWorker(): Promise<void> {
  spareEpoch++;
  const s = spare;
  spare = undefined;
  if (s) {
    clearTimeout(s.timer);
    if (s.child.exitCode === null && s.child.signalCode === null) s.child.kill("SIGKILL");
  }
  // a start in flight keeps nothing now: it checks the epoch after every step (startSpareWorker)
  return warming ?? Promise.resolve();
}

/**
 * The spare worker for `key` once it has loaded the runtime, or undefined (none, another key, or
 * one that failed or ended): a spare is taken once, whatever the answer.
 */
export async function takeSpareWorker(
  key: string,
  signal: AbortSignal,
): Promise<ChildProcess | undefined> {
  // a spare still starting or loading is waited for briefly (and never past an abort); one that
  // is not ready by then is ended and the command forks its own
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  const bound = new Promise<false>((r) => {
    timer = setTimeout(() => r(false), SPARE_LOAD_WAIT_MS);
    onAbort = () => r(false);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    if (warming) await Promise.race([warming, bound]);
    const s = spare;
    if (!s || signal.aborted) return undefined;
    spare = undefined;
    clearTimeout(s.timer);
    const ok = s.key === key && (await Promise.race([s.loaded, bound]));
    if (ok && !signal.aborted && workerAlive(s.child)) return s.child;
    if (s.child.exitCode === null && s.child.signalCode === null) s.child.kill("SIGKILL");
    return undefined;
  } finally {
    clearTimeout(timer);
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

/**
 * Starts a spare worker for the sealed runtime `runtimeHash` (best effort, never throws): the
 * runtime is acquired (so a runtime that changed since its verification is refused here too) and
 * released once the worker imported it, as a command's own worker does.
 */
export function warmSpareWorker(
  workerSource: string,
  runtimeHash: string | undefined,
  stateDir: string,
  cwd: string | undefined,
  wanted: () => boolean,
): void {
  if (spare || warming || !wanted()) return;
  warming = startSpareWorker(workerSource, runtimeHash, stateDir, cwd, wanted).finally(() => {
    warming = undefined;
  });
}

async function startSpareWorker(
  workerSource: string,
  runtimeHash: string | undefined,
  stateDir: string,
  cwd: string | undefined,
  wanted: () => boolean,
): Promise<void> {
  // a discard or the backend's dispose during any step below ends the start: nothing is forked
  // after it, and nothing is kept
  const epoch = spareEpoch;
  const live = () => epoch === spareEpoch && wanted();
  let sealed: SealedRuntime | undefined;
  try {
    sealed = await acquireSealedRuntime(runtimeHash);
    if (!live()) return;
    const source = await stagePrivateSource(stateDir, "mac-worker.mjs", workerSource);
    if (!live()) return;
    const key = spareKey(source, sealed.entry, cwd);
    const child = forkWorker(source, cwd);
    child.on("error", () => {});
    const held = sealed;
    const loaded = workerMessage(child, "loaded").then(
      () => true,
      () => false,
    );
    void loaded.finally(() => held.release());
    sealed = undefined;
    child.send({ type: "load", runtime: held.entry }, () => {});
    const timer = setTimeout(() => {
      if (spare?.child === child) void discardSpareWorker();
    }, SPARE_WORKER_IDLE_MS);
    timer.unref();
    // an idle spare never keeps this program alive
    child.unref();
    (child as unknown as { channel?: { unref(): void } }).channel?.unref();
    child.once("exit", () => {
      if (spare?.child === child) {
        clearTimeout(spare.timer);
        spare = undefined;
      }
    });
    // forked and recorded in one step (no await since the last check): a later discard ends it
    spare = { key, child, loaded, timer };
  } catch {
    // no spare: the next command forks its own worker
  } finally {
    sealed?.release();
  }
}
