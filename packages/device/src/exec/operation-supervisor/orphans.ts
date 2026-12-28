import { discardLinuxReceipt } from "../linux-orphans.js";
import { type OrphanProcesses, reapOrphans } from "../mac-orphans.js";
import type { TrustedLaunchIdentity } from "../operation-worker.js";
import { persist } from "./journal.js";
import type { SupervisorState } from "./state.js";
import type { Entry, StopResult } from "./types.js";

function selectOrphanCandidates(state: SupervisorState): Entry[] {
  return [...state.entries.values()].filter(
    (e) =>
      e.identity !== undefined &&
      e.state !== "completed" &&
      e.stop?.outcome !== "stopped" &&
      e.stop?.outcome !== "already-exited" &&
      // a launch in progress or a live worker of this run: its own worker owns the process
      e.state !== "consumed" &&
      e.state !== "running" &&
      !state.owns(e.tag),
  );
}

function applySettledOrphans(
  state: SupervisorState,
  candidates: Entry[],
  identities: TrustedLaunchIdentity[],
  settled: boolean[],
): void {
  if (state.closed) return;
  const changed: {
    e: Entry;
    identity: TrustedLaunchIdentity;
    stop?: StopResult;
    cancel?: boolean;
  }[] = [];
  candidates.forEach((e, i) => {
    const identity = identities[i] as TrustedLaunchIdentity;
    if (!settled[i] || e.identity !== identity || state.owns(e.tag)) return;
    changed.push({
      e,
      identity,
      ...(e.stop ? { stop: e.stop } : {}),
      ...(e.output ? { cancel: e.output.interruptedCancellation } : {}),
    });
    delete e.identity;
    e.stop = { outcome: "stopped" };
    if (e.output) e.output.interruptedCancellation = false;
  });
  if (!changed.length) return;
  try {
    persist(state);
    for (const { identity } of changed) discardLinuxReceipt(state.receiptPrefix, identity);
  } catch (error) {
    // not durable: nothing settled
    for (const { e, identity, stop, cancel } of changed) {
      e.identity = identity;
      if (stop) e.stop = stop;
      else delete e.stop;
      if (e.output && cancel !== undefined) e.output.interruptedCancellation = cancel;
    }
    throw error;
  }
}

async function reapPass(state: SupervisorState, orphans?: OrphanProcesses): Promise<void> {
  if (state.closed || state.journalBlocked) return;
  const candidates = selectOrphanCandidates(state);
  if (!candidates.length) return;
  const identities = candidates.map((e) => e.identity as TrustedLaunchIdentity);
  const settled = orphans
    ? await reapOrphans(
        orphans,
        candidates.map((e, i) => ({
          identity: identities[i] as TrustedLaunchIdentity,
          admitBeforeMs: e.admitBeforeMs,
        })),
      )
    : await state.options.linuxSessionsGone?.(identities);
  if (!settled) return;
  await state.serial(() => applySettledOrphans(state, candidates, identities, settled));
}

/**
 * Settles unknown entries whose recorded launch identity no process of this run owns: work of an
 * earlier device process (it crashed or restarted while the work ran) and workers of this one
 * that failed after their launch. macOS reaps proven leaders and their groups.
 * Linux requires proof from a dedicated child subreaper or a later boot. Anything
 * unprovable stays an obligation. Passes serialize and never reject.
 */
export function settleOrphans(state: SupervisorState): Promise<void> {
  const orphans = state.options.orphans;
  if (!orphans && !state.options.linuxSessionsGone) return Promise.resolve();
  state.reaping = state.reaping.then(() => reapPass(state, orphans)).catch(() => {});
  return state.reaping;
}
