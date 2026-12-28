import {
  CLOCK_SKEW_MS,
  deviceExecTagTime,
  SandboxOperationOutcomeUnknownError,
  SandboxScopeDeniedError,
  SandboxWorkUnsettledError,
} from "@capybara-hq/plugin-sdk";
import { fenceStarts, persist, persistControl, recordStop, scheduleControl } from "./journal.js";
import { parseJournal } from "./journal-codec.js";
import { settleOrphans } from "./orphans.js";
import { collectorFault, expireOperationOutput } from "./output.js";
import type { SupervisorState } from "./state.js";
import {
  covered,
  DrainPendingError,
  type Entry,
  exitOf,
  type Live,
  mergeOf,
  type StopResult,
  type SupervisorOwnership,
} from "./types.js";

function isOutputFaultOrUnavailable(entry: Entry): boolean {
  return (
    entry.output?.state === "fault" ||
    entry.output?.state === "uncertain" ||
    entry.output?.unavailable === true
  );
}

function stopUnownedEntry(state: SupervisorState, e: Entry): StopResult {
  // The worker can only be released after the identity commit. Absence
  // proves no release only in a verified journal. A consumed predecessor
  // with an uncertain successor cannot certify a stop.
  if ((!state.journalBlocked && e.identity === undefined) || e.state === "completed") {
    e.revoked = true;
    e.stop = { outcome: "stopped" };
    persistControl(state, e);
    try {
      persist(state);
    } catch {}
    return e.stop;
  }
  // a lost process's stop is owed until `settleOrphans` proves it gone: nothing new to record
  if (e.revoked && e.stop?.outcome === "cancel-pending") return { outcome: "cancel-pending" };
  e.revoked = true;
  e.stop = { outcome: "cancel-pending" };
  recordStop(state, e);
  return { outcome: "cancel-pending" };
}

function reconcileCancelPendingOnExit(state: SupervisorState, e: Entry): void {
  if (
    e.stop?.outcome === "cancel-pending" &&
    e.output?.state !== "fault" &&
    e.output?.state !== "uncertain" &&
    e.state === "completed" &&
    e.result &&
    "exitCode" in e.result
  ) {
    e.stop = { outcome: "already-exited", ...exitOf(e.result) };
    persist(state);
  }
}

function dispatchLiveStop(
  state: SupervisorState,
  e: Entry,
  live: Live,
  graceMs: number,
): Promise<StopResult> {
  const tag = e.tag;
  e.revoked = true;
  e.stop = { outcome: "cancel-pending" };
  // Dispatch before any synchronous filesystem work. The cancellation is owned
  // until exit, even when neither durable store accepts the stop intent.
  const dispatched = (async () => {
    if (live.worker) await live.worker.cancel("Stopped", graceMs);
    else live.controller.abort("Stopped");
  })();
  const attempt = dispatched
    .then(
      async (): Promise<StopResult> => {
        await live.completion.catch(() => {});
        await live.finished;
        await state.serial(() => {
          if (e.stop?.outcome === "cancel-pending") {
            // the killed command's writes were merged as it ended: its report goes with the stop
            e.stop = { outcome: "stopped", ...mergeOf(e.result) };
            if (e.output) e.output.interruptedCancellation = false;
            state.faultOwners.delete(tag);
            state.notifyOwned();
            recordStop(state, e);
          }
        });
        return state.dirtyControls.has(tag)
          ? { outcome: "cancel-pending" }
          : (e.stop ?? { outcome: "cancel-pending" });
      },
      (): StopResult => ({ outcome: "cancel-pending" }),
    )
    .finally(async () => {
      await state.serial(() => {
        state.cancellations.delete(tag);
        state.notifyOwned();
        reconcileCancelPendingOnExit(state, e);
      });
    });
  state.cancellations.set(tag, attempt);
  recordStop(state, e);
  return attempt;
}

function resolveStopInSerial(
  state: SupervisorState,
  e: Entry,
  graceMs: number,
): StopResult | Promise<StopResult> {
  const tag = e.tag;
  if (isOutputFaultOrUnavailable(e)) {
    const live = state.live.get(tag) ?? state.faultOwners.get(tag);
    if (live) collectorFault(state, e, live);
    return e.stop?.outcome === "stopped" ? e.stop : { outcome: "cancel-pending" };
  }
  const active = state.cancellations.get(tag);
  if (active) return active;
  if (e.stop && e.stop.outcome !== "cancel-pending") {
    if (state.dirtyControls.has(tag) && !recordStop(state, e)) return { outcome: "cancel-pending" };
    return e.stop;
  }
  if (e.state === "completed" && e.result && "exitCode" in e.result) {
    e.stop = { outcome: "already-exited", ...exitOf(e.result) };
    if (!state.journalBlocked) persist(state);
    return e.stop;
  }
  const live = state.live.get(tag);
  if (!live) return stopUnownedEntry(state, e);
  return dispatchLiveStop(state, e, live, graceMs);
}

export async function stopOperation(
  state: SupervisorState,
  tag: string,
  opts: { graceMs: number; signal: AbortSignal },
): Promise<StopResult> {
  opts.signal.throwIfAborted();
  if (!Number.isFinite(opts.graceMs) || opts.graceMs < 0 || opts.graceMs > 30000)
    throw new SandboxScopeDeniedError("Invalid stop grace");
  const e = state.validate(tag);
  if (!e) return { outcome: "lost" };
  if (isOutputFaultOrUnavailable(e)) {
    if (e.stop?.outcome === "stopped") {
      if (state.dirtyControls.has(e.tag)) scheduleControl(state, e);
      return e.stop;
    }
    const live = state.live.get(tag) ?? state.faultOwners.get(tag);
    if (live) collectorFault(state, e, live);
    return { outcome: "cancel-pending" };
  }
  let outcome: StopResult | Promise<StopResult> = { outcome: "cancel-pending" };
  await state.serial(() => {
    outcome = resolveStopInSerial(state, e, opts.graceMs);
  });
  return outcome;
}

export function validateKillTags(state: SupervisorState, tags: string[]): void {
  if (tags.length > 1000) throw new SandboxScopeDeniedError("Too many command tags");
  for (const tag of tags) {
    state.validate(tag);
    if (state.has(tag) || covered(tag, state.watermark)) continue;
    const issued = deviceExecTagTime(tag);
    if (issued === null || issued > state.now() + CLOCK_SKEW_MS)
      throw new SandboxScopeDeniedError("Invalid or future command tag");
  }
}

function verifyAndCommitKill(
  state: SupervisorState,
  unique: string[],
  results: (string | undefined)[],
  signal: AbortSignal,
): { killed: string[]; stopped: string[] } {
  signal.throwIfAborted();
  const records = unique.map((tag) => state.entries.get(tag));
  for (const [i, tag] of unique.entries()) {
    const entry = records[i];
    if (
      state.owns(tag) ||
      (entry
        ? !state.settledEntry(entry)
        : !state.history.has(tag) && !covered(tag, state.watermark))
    )
      throw new SandboxWorkUnsettledError("A tagged command has not stopped yet");
  }
  if (state.journalBlocked) {
    // An independent control file can still confirm an owned stop against a
    // previously committed launch. No inference from an uncertain journal.
    const committed = new Set(parseJournal(state.verifiedJournal).entries.map((e) => e.tag));
    for (const entry of records) {
      if (!entry || !committed.has(entry.tag) || entry.stop?.outcome !== "stopped")
        throw new SandboxOperationOutcomeUnknownError("Command journal is uncertain");
      persistControl(state, entry);
    }
  } else persist(state);
  return { killed: results.filter((tag): tag is string => tag !== undefined), stopped: unique };
}

export async function killOperations(
  state: SupervisorState,
  tags: string[],
  signal: AbortSignal,
): Promise<{ killed: string[]; stopped: string[] }> {
  signal.throwIfAborted();
  validateKillTags(state, tags);
  const unique = [...new Set(tags)];
  const fenced = state.serial(() => fenceStarts(state, unique));
  // An earlier lost worker may have finished since the previous stop request.
  const recovery = unique.some(
    (tag) => state.entries.get(tag)?.state === "unknown" && state.entries.get(tag)?.identity,
  )
    ? settleOrphans(state)
    : undefined;
  // Dispatch every exact cancellation, even when the shared journal or a sibling
  // fails. Only durable settlement counts as a stop acknowledgment.
  const attempts = unique.map(async (tag) => {
    const entry = state.validate(tag);
    const live = state.owns(tag);
    if (!live && entry?.identity && recovery) await recovery;
    if (!entry || (!live && state.settledEntry(entry))) return;
    const stop = await stopOperation(state, tag, { graceMs: 0, signal });
    if (stop.outcome === "cancel-pending")
      throw new SandboxWorkUnsettledError("A tagged command has not stopped yet");
    if (live && stop.outcome === "stopped") return tag;
  });
  const [, results] = await Promise.all([fenced, Promise.all(attempts)]);
  return state.serial(() => verifyAndCommitKill(state, unique, results, signal));
}

export async function stopOutsideOperations(
  state: SupervisorState,
  signal: AbortSignal,
  current?: string,
): Promise<void> {
  const tags = [...state.entries.values()]
    .filter(
      (e) =>
        e.outside &&
        (!current || e.outsideBinding !== current) &&
        (!state.settledEntry(e) || state.dirtyControls.has(e.tag)),
    )
    .map((e) => e.tag);
  const batches = [];
  for (let i = 0; i < tags.length; i += 1000)
    batches.push(killOperations(state, tags.slice(i, i + 1000), signal));
  await Promise.all(batches);
}

/**
 * Exact-stops every operation this supervisor owns live (a live or faulted worker), each by its
 * recorded tag, never a PID or marker scan; `backgroundOnly` limits it to live background tasks.
 * Resolves with each outcome once its attempt settled or `signal` aborted: an attempt that has
 * not settled by then reports `cancel-pending` and stays owned (and journaled as pending).
 */
export async function stopOwnedOperations(
  state: SupervisorState,
  opts: {
    backgroundOnly: boolean;
    graceMs: number;
    signal: AbortSignal;
  },
): Promise<{ tag: string; result: StopResult }[]> {
  const ids = opts.backgroundOnly
    ? [...state.live.keys()].filter((tag) => state.entries.get(tag)?.background)
    : new Set([...state.live.keys(), ...state.faultOwners.keys()]);
  const pending = (): StopResult => ({ outcome: "cancel-pending" });
  const aborted = new Promise<StopResult>((resolve) => {
    if (opts.signal.aborted) resolve(pending());
    else opts.signal.addEventListener("abort", () => resolve(pending()), { once: true });
  });
  return Promise.all(
    [...ids].flatMap((tag) => {
      const entry = state.entries.get(tag);
      if (!entry) return [];
      const attempt = opts.signal.aborted
        ? Promise.resolve(pending())
        : stopOperation(state, entry.tag, { graceMs: opts.graceMs, signal: opts.signal }).catch(
            pending,
          );
      return [Promise.race([attempt, aborted]).then((result) => ({ tag, result }))];
    }),
  );
}

function isOwnershipEmpty(o: SupervisorOwnership): boolean {
  return o.workers + o.cancellations + o.collectors + o.persistence === 0;
}

function collectOwnedWaits(
  state: SupervisorState,
  aborted: Promise<void>,
  ownership: SupervisorOwnership,
): Promise<unknown>[] {
  const waits: Promise<unknown>[] = [state.queue.catch(() => {})];
  // only failed persistence is left: nothing to wait for but the drain's end
  if (
    ownership.workers + ownership.cancellations + ownership.collectors === 0 &&
    state.controlWrites.size === 0 &&
    state.outputReads.size === 0
  )
    waits.push(aborted);
  for (const live of [...state.live.values(), ...state.faultOwners.values()])
    waits.push(
      live.completion.catch(() => {}),
      live.finished?.catch(() => {}) ?? live.completion,
    );
  waits.push(...state.cancellations.values(), ...state.controlWrites.values());
  for (const readers of state.outputReads.values()) waits.push(...readers);
  return waits;
}

/**
 * Waits until nothing is owned: acknowledged workers (whatever happened to their start RPC),
 * collectors, pending exact cancellations and deferred persistence. Status, reads, tails, stops
 * and reconciliation keep working meanwhile. When `signal` aborts first it throws
 * {@link DrainPendingError} with what is still owned; it never declares a drain from an empty
 * request table. A control write that keeps failing stays owned (dirty) until it succeeds.
 */
export async function settleAllOwned(
  state: SupervisorState,
  signal: AbortSignal,
  getOwnership: () => SupervisorOwnership = () => state.ownership(),
): Promise<void> {
  const aborted = new Promise<void>((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener("abort", () => resolve(), { once: true });
  });
  const retried = new Set<string>();
  while (!isOwnershipEmpty(getOwnership())) {
    if (signal.aborted) throw new DrainPendingError(getOwnership());
    // a dirty control with no write in flight is retried once per drain; one that fails again
    // stays owned until the drain gives up (no write loop)
    for (const id of state.dirtyControls) {
      const entry = state.entries.get(id);
      if (entry && !state.controlWrites.has(id) && !retried.has(id)) {
        retried.add(id);
        scheduleControl(state, entry);
      }
    }
    const waits = collectOwnedWaits(state, aborted, getOwnership());
    await Promise.race([Promise.allSettled(waits), aborted]);
    // let finally() handlers that release ownership run before checking again
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

export async function waitSettled(state: SupervisorState, id: string): Promise<void> {
  const live = state.live.get(id);
  try {
    await live?.completion;
  } finally {
    await live?.finished;
    await state.queue;
    while (state.controlWrites.has(id)) await state.controlWrites.get(id);
  }
}

export async function reconcileOperations(
  state: SupervisorState,
  signal: AbortSignal,
): Promise<void> {
  for (const e of state.entries.values()) {
    signal.throwIfAborted();
    if (isOutputFaultOrUnavailable(e)) scheduleControl(state, e);
    if (state.dirtyControls.has(e.tag) && !state.controlWrites.has(e.tag))
      scheduleControl(state, e);
    if (e.stop?.outcome === "cancel-pending")
      await stopOperation(state, e.tag, { graceMs: 0, signal });
    if (e.output && e.retainUntilMs <= state.now()) await expireOperationOutput(state, e.tag);
  }
}
