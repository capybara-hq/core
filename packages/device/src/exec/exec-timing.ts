/**
 * Phase timings of one command (an exec or a background start), in whole milliseconds. Debug
 * output only: `CAPYBARA_DEVICE_DEBUG_TIMINGS=1` prints one line per command to stderr, and the
 * command log carries them as `timings`. They never reach the deployment (no protocol field) and
 * carry no command text, paths or output.
 *
 * - `prepare`: the trusted process's work before the worker is asked (sealed runtime, homes, temp)
 * - `worker`: the operation worker's start until it is ready: its process (`spawn`, a fresh one
 *   only), the runtime's import (`import`) and the sandbox's initialization (`initialize`)
 * - `wrap`: the sandbox profile and launch script for this command
 * - `launch`: from the wrapped script to the command's spawn
 * - `firstOutput`: from the spawn to its first output, when any
 * - `run`: from the spawn to the command's exit
 * - `merge`: Linux, vetting and merging the command's writes
 * - `teardown`: ending the worker (or returning it to the pool) and the clean-up after the command
 * - `total`: the whole command in this process
 */
export type ExecTimings = Partial<
  Record<
    | "prepare"
    | "worker"
    | "spawn"
    | "import"
    | "initialize"
    | "wrap"
    | "launch"
    | "firstOutput"
    | "run"
    | "merge"
    | "teardown"
    | "total",
    number
  >
> & { reused?: boolean };

const attached = new WeakMap<object, ExecTimings>();

/** Keeps `timings` with the command's result object (the command log reads them back). */
export function attachExecTimings(result: object, timings: ExecTimings): void {
  attached.set(result, timings);
  if (process.env.CAPYBARA_DEVICE_DEBUG_TIMINGS === "1")
    process.stderr.write(`[capybara-device] exec timings ${JSON.stringify(timings)}\n`);
}

/** The timings recorded with a command's result, if any. */
export function execTimingsOf(result: unknown): ExecTimings | undefined {
  return result !== null && typeof result === "object" ? attached.get(result) : undefined;
}

/** A recorder of a command's phases: `mark(phase)` ends the phase started at the previous mark. */
export function phaseClock(now: () => number = () => performance.now()) {
  const started = now();
  let last = started;
  const timings: ExecTimings = {};
  return {
    timings,
    /** Ends `phase` here (adds to it when marked again). */
    mark(phase: Exclude<keyof ExecTimings, "reused" | "total">): void {
      const at = now();
      timings[phase] = Math.round((timings[phase] ?? 0) + (at - last));
      last = at;
    },
    /** Records `ms` as `phase` without moving the clock (a phase measured elsewhere). */
    set(phase: Exclude<keyof ExecTimings, "reused" | "total">, ms: number): void {
      if (Number.isFinite(ms) && ms >= 0) timings[phase] = Math.round(ms);
    },
    /** Moves the clock without recording (time already counted elsewhere). */
    skip(): void {
      last = now();
    },
    finish(): ExecTimings {
      timings.total = Math.round(now() - started);
      return timings;
    },
  };
}
