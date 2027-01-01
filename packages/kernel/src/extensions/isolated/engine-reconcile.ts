import { basename } from "node:path";
import type { SandboxClass } from "./engine-admission.js";
import { type EngineTransport, engineRequest } from "./engine-socket.js";
import type { EngineVaults } from "./engine-vaults.js";

const MAX_DEPARTED_INSPECTIONS = 8;
// Leave room in the supervisor's create request for a real launch after reconciliation.
const INSPECTION_TIMEOUT_MS = 1_000;
const MAX_INSPECT_RESPONSE = 256 * 1024;

export interface ReconcileContext {
  vaults: EngineVaults;
  transport: EngineTransport;
  log: (entry: Record<string, unknown>) => void;
  onOverflow: () => never;
  fetchInventory: () => Promise<Map<string, SandboxClass>>;
}

/**
 * Share a single bounded inspection pass across launches refused by the node.
 * Only a confirmed container ID can prove absence. Never inspect or remove by a reused name.
 */
export async function reconcileDeparted(
  context: ReconcileContext,
  launching: ReadonlySet<string>,
  removing: Set<string>,
): Promise<void> {
  const { vaults, transport, log, onOverflow } = context;
  const admission = vaults.admission;
  log({ event: "sandbox_capacity_pressure", unended: admission.unended() });
  await Promise.allSettled(
    admission.departed(MAX_DEPARTED_INSPECTIONS).map(async ({ path, owner, id }) => {
      const name = basename(path);
      if (launching.has(name) || removing.has(name)) return;
      removing.add(name);
      try {
        const reply = await engineRequest(
          transport,
          "GET",
          `/containers/${id}/json`,
          onOverflow,
          undefined,
          MAX_INSPECT_RESPONSE,
          INSPECTION_TIMEOUT_MS,
        );
        if (reply.status !== 404) return;
        await vaults.remove(path);
        log({
          event: "sandbox_reservation_released",
          sandboxId: id,
          owner,
          reason: "session_ended_container_absent",
        });
      } finally {
        removing.delete(name);
      }
    }),
  );
}

/**
 * Reconciles held reservations against the Engine's live container inventory after an Engine
 * disconnect/reconnect. Candidates are snapshotted with their generation tokens BEFORE querying
 * the Engine so concurrent or newly completed launches can never be falsely evicted.
 */
export async function reconcileAfterRecovery(
  context: ReconcileContext,
  launching: ReadonlySet<string>,
  removing: Set<string>,
): Promise<void> {
  const { vaults, transport, log, fetchInventory } = context;
  const candidates = vaults.admission.snapshot().filter(({ path }) => {
    const name = basename(path);
    return !launching.has(name) && !removing.has(name);
  });
  let live: Map<string, SandboxClass>;
  try {
    live = await fetchInventory();
  } catch {
    return;
  }
  transport.connectivity.clearReconcilePending();
  for (const { path, owner, token, id } of candidates) {
    const name = basename(path);
    if (live.has(name) || launching.has(name) || removing.has(name)) continue;
    if (!vaults.admission.hasToken(path, token)) continue;
    removing.add(name);
    try {
      if (!vaults.admission.hasToken(path, token)) continue;
      await vaults.remove(path);
      log({
        event: "sandbox_reservation_released",
        ...(id && { sandboxId: id }),
        owner,
        reason: "engine_reconnected_container_absent",
      });
    } finally {
      removing.delete(name);
    }
  }
}
