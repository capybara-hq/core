import { join } from "node:path";
import { writePrivate } from "../../state.js";
import { exchangeTreeStop } from "./transport.js";
import type { Running, SupervisorContext } from "./types.js";

type Exit = NonNullable<SupervisorContext["exit"]>;
const BATCH = 128;

// The daemon owns termination. Closing a socket only releases our reply slot.
// Keep one longer wait and rotate the other three according to the unvisited
// queue. Slow requests join the receipt pass without dispatching a second stop.
async function exchangeBatch(
  ctx: SupervisorContext,
  r: Running,
  service: string,
  placementId: string,
  ids: string[],
  signal: AbortSignal,
  exit: Exit,
) {
  const until = exit.started + 8000;
  const confirmed = new Set<string>();
  const reasons = new Map<string, string>();
  let next = 0;
  const flush = () => {
    if (!confirmed.size) return;
    try {
      ctx.placements.drain(service, { placementId, ids: confirmed });
      confirmed.clear();
    } catch {
      exit.failed.add(service);
    }
  };
  const worker = async (_: unknown, lane: number) => {
    while (next < ids.length && !signal.aborted && !exit.failed.has(service)) {
      const left = until - performance.now();
      if (left <= 0) break;
      const share = Math.ceil((3 * left) / (ids.length - next));
      const slice = lane === 0 ? 1500 : Math.min(250, Math.max(4, share));
      const treeId = ids[next++] as string;
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), Math.min(slice, left));
      try {
        await exchangeTreeStop(
          ctx,
          r,
          { service, placementId, treeId },
          AbortSignal.any([signal, ctl.signal]),
        );
        confirmed.add(treeId);
        if (confirmed.size >= BATCH) flush();
      } catch {
        // Only a subsequent exact receipt can settle a failed exchange.
        reasons.set(treeId, ctl.signal.aborted || signal.aborted ? "timeout" : "no_verified_reply");
      } finally {
        clearTimeout(timer);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, ids.length) }, worker));
  if (!exit.failed.has(service)) flush();
  if (exit.failed.has(service)) throw Error("Host tree cleanup pending: placement write failed");
  for (const id of ids.slice(next)) reasons.set(id, "budget");
  return reasons;
}

function pause(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    const finish = () => {
      signal.removeEventListener("abort", finish);
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener("abort", finish, { once: true });
  });
}

async function drainForExit(
  ctx: SupervisorContext,
  name: string,
  r: Running,
  signal: AbortSignal,
  exit: Exit,
) {
  if (exit.failed.has(name)) throw Error("Host tree cleanup pending: fence write failed");
  // Recheck after the service queue drained. A previously admitted control
  // could have settled a tree, or the service could have started during exit.
  const current = ctx.placements.read(name);
  if (!current) throw Error("Missing host placement");
  const b =
    current.stopping.length === current.pending.length &&
    new Set(current.stopping).size === current.pending.length
      ? current
      : ctx.placements.drain(name, "fence");
  const ids = b.pending.filter((id) => id !== r.activeTreeStop);
  const reasons = await exchangeBatch(ctx, r, name, b.placementId, ids, signal, exit);
  // Bound full scans even on a sealed placement. Keep the original host alive
  // for late receipts and leave time for the last durable write and exit check.
  if (!b.pending.length) return;
  let last = -Infinity;
  for (const offset of [0, 500, 2000, 5000, 8000, 9500]) {
    if (offset <= last) continue;
    const wait = exit.started + offset - performance.now();
    if (wait > 0 && !signal.aborted) await pause(wait, signal);
    const remaining = ctx.placements.drain(name, "receipts").pending.length;
    if (!remaining) return;
    last = performance.now() - exit.started;
    if (signal.aborted || performance.now() >= exit.started + 9500) {
      break;
    }
  }
  return reasons;
}

export async function stopHostForExit(
  ctx: SupervisorContext,
  name: string,
  r: Running,
  signal: AbortSignal,
  exit: Exit,
  graceMs: number,
) {
  let reasons: Map<string, string> | undefined;
  try {
    reasons = await drainForExit(ctx, name, r, signal, exit);
  } catch (error) {
    exit.failed.add(name);
    throw error;
  } finally {
    await r.proc.stop(graceMs);
    await r.gone;
  }
  // Shutdown itself can publish the last receipts. Exit alone never settles a tree.
  if (!reasons) return;
  const b = ctx.placements.drain(name, "receipts");
  if (!b.pending.length) return;
  const missing = b.pending.map((treeId) => ({
    treeId,
    reason: reasons.get(treeId) ?? "no_verified_reply",
  }));
  // One bounded diagnostic of the last incomplete exit. Never read as evidence,
  // and outside the .json placement namespace and strict restart record format.
  writePrivate(
    join(ctx.o.deviceDir, "placements", `${name}.last-exit`),
    JSON.stringify({
      placementId: b.placementId,
      generation: b.generation,
      missing,
    }),
  );
  throw Error(`Host tree cleanup pending: ${missing.length} without verified receipts`);
}
