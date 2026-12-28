import type { Redis } from "ioredis";
import { audit } from "../../identity/audit.js";
import type { KernelDb } from "../../infra/database/kernel-db.js";
import type { KernelLogger } from "../../log.js";
import type {
  DirectorySyncCounts,
  DirectorySyncErrorCode,
  DirectorySyncTrigger,
} from "../directory-sync-state.js";
import { evaluateRemovalGuard } from "./run-helpers.js";
import { directorySyncDirtyKey, type Eligible, silentSkip } from "./types.js";

export type RemovalPreconditionResult =
  | { ok: true }
  | {
      ok: false;
      code: DirectorySyncErrorCode;
      partialReason?: "changed_during_sync";
    };

export interface RemovalPhaseResult {
  partial: boolean;
  partialCode?: DirectorySyncErrorCode;
  removalBlocked: boolean;
}

/**
 * Re-verifies eligibility and checks the Ruling A32 dirty flag before entering the removal phase.
 */
export async function checkRemovalPreconditions(params: {
  orgId: string;
  plugin: string;
  checkEligible: () => Promise<Eligible>;
  redis: Redis;
  log: KernelLogger;
}): Promise<RemovalPreconditionResult> {
  const { orgId, plugin, checkEligible, redis, log } = params;
  // Re-check before removals: the plugin may have been switched off or the org's config may
  // have become invalid during the run; the list is no longer trusted, so nobody is removed.
  const still = await checkEligible();
  if (!still.ok) {
    // The directory config was cleared during the run (Ruling A28): still no removals, no warning.
    if (!silentSkip(still.reason)) {
      log.warn("directory sync: plugin no longer eligible before removals", {
        orgId,
        plugin,
        reason: still.reason,
      });
    }
    return { ok: false, code: "no_longer_eligible" };
  }
  // Ruling A32: a change arrived while this run held the lock (another job found the lock taken
  // and set the dirty flag). Pages already read may predate it, so the list is not trusted and
  // this run removes nobody; at the end rerunIfDirty takes the flag and runs again, and that run
  // removes. Only GET here: taking the flag is rerunIfDirty's.
  let dirty: string | null;
  try {
    dirty = await redis.get(directorySyncDirtyKey(orgId, plugin));
  } catch (err) {
    log.warn("directory sync: cannot read the dirty flag; skipping removals", {
      orgId,
      plugin,
      err,
    });
    dirty = "1";
  }
  if (dirty !== null) {
    return {
      ok: false,
      code: "changed_during_sync",
      partialReason: "changed_during_sync",
    };
  }
  return { ok: true };
}

/**
 * Executes the removal phase: enforces the Ruling A17 mass-removal guard, then offboards each
 * departed directory member until completion, lock loss, or platform pause.
 */
export async function runDirectoryRemovalPhase(params: {
  db: KernelDb;
  orgId: string;
  plugin: string;
  source: string;
  trigger: DirectorySyncTrigger;
  active: number;
  seen: Set<string>;
  signal: AbortSignal;
  counts: DirectorySyncCounts;
  offboardOne: (
    accountId: string,
  ) => Promise<"removed" | "last_owner" | "gone" | "failed" | "paused">;
  log: KernelLogger;
}): Promise<RemovalPhaseResult> {
  const { db, orgId, plugin, source, trigger, active, seen, signal, counts, offboardOne, log } =
    params;
  const existing = await db
    .selectFrom("memberships")
    .select("account_id")
    .where("org_id", "=", orgId)
    .where("source", "=", source)
    .orderBy("account_id")
    .execute();
  const planned = existing.filter((c) => !seen.has(c.account_id));
  const guard = evaluateRemovalGuard(trigger, planned.length, existing.length, active);
  if (guard.blocked) {
    log.warn("directory sync: mass removal blocked", {
      orgId,
      plugin,
      planned: planned.length,
      existing: existing.length,
    });
    await audit(db.db, {
      orgId,
      action: "org.directory.removal_blocked",
      target: plugin,
      detail: {
        plugin,
        trigger,
        planned: planned.length,
        existing: existing.length,
        active,
        threshold: guard.threshold,
      },
    });
    return { partial: true, removalBlocked: true };
  }
  for (const c of planned) {
    if (signal.aborted) {
      // The lock lapsed: another run may hold it now, so this one stops removing.
      return { partial: true, partialCode: "lock_lost", removalBlocked: false };
    }
    const outcome = await offboardOne(c.account_id);
    if (outcome === "paused") {
      return { partial: true, partialCode: "no_longer_eligible", removalBlocked: false };
    }
    if (outcome === "removed") counts.removed++;
    else if (outcome === "last_owner") counts.skippedLastOwner++;
    else if (outcome === "failed") counts.failed++;
  }
  return { partial: false, removalBlocked: false };
}
