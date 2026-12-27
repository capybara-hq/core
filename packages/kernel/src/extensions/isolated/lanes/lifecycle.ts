import {
  diagnosticClock,
  type IsolatedLaneStopDiagnostic,
  isolationLaneStopDiagnostics,
} from "../diagnostics.js";
import type { LaneExitReason } from "../metrics.js";
import { type PgMultiplexer, startPgMultiplexer } from "../pg-multiplexer.js";
import type { UpstreamTarget } from "../pg-upstream.js";
import { IsolatedRpcError } from "../rpc.js";
import { LocalLaneDrain } from "../rpc-frame.js";
import { removeControlAdmission, removeServingAdmission } from "./admission.js";
import { callsOn, type LaneSupervisorContext, type ServingLane } from "./types.js";

export function startRevisionPgMultiplexer(
  ctx: LaneSupervisorContext,
  upstream: UpstreamTarget,
): Promise<PgMultiplexer> {
  const { credential, databaseTimeouts } = ctx.options;
  return startPgMultiplexer({
    directory: ctx.options.socketDir,
    upstream,
    login: credential.login,
    database: credential.database,
    schema: credential.schema,
    credential: credential.source,
    rls: ctx.options.rls,
    limits: () => ({
      backendsPerLogin: ctx.limits().backendsPerLogin,
      backendIdleMs: ctx.limits().backendIdleMs,
      statementTimeoutMs: databaseTimeouts.statementMs,
      idleInTransactionMs: databaseTimeouts.idleInTransactionMs,
    }),
    ...(ctx.options.onPgUpstreamRefusal && { onRefusal: ctx.options.onPgUpstreamRefusal }),
    onCancelUnconfirmed: (transport) => ctx.options.observer?.pgCancelUnconfirmed(transport),
    signal: ctx.lifetime,
  });
}

export function evictServingLane(
  ctx: LaneSupervisorContext,
  slot: ServingLane,
  reason: LaneExitReason = "normal",
): void {
  if (slot.closing || callsOn(slot) !== 0 || !slot.lane) return;
  ctx.retire(slot);
  // Diagnostics only (#1519): an idle reap's tick and the end of its sandbox's close.
  const reapedAt =
    reason === "idle_reap" && isolationLaneStopDiagnostics.hasSubscribers
      ? diagnosticClock()
      : undefined;
  const closed = slot.lane.close(reason);
  void closed.catch(() => ctx.options.cleanupFault());
  if (reapedAt !== undefined) {
    void closed.then(
      () =>
        isolationLaneStopDiagnostics.publish({
          reapedAt,
          goneAt: diagnosticClock(),
        } satisfies IsolatedLaneStopDiagnostic),
      () => {},
    );
  }
}

/** Stop the admitted processes and PostgreSQL gates while their grant is revoked. */
export function revokeOrgLanes(ctx: LaneSupervisorContext, orgId?: string): void {
  ctx.clearWake();
  ctx.options.demand?.forget(orgId);
  for (const group of ctx.groups.values()) {
    if (orgId !== undefined && group.orgId !== orgId) continue;
    group.crashedAt = undefined;
    group.minWarm = 0;
    group.startupWarm = 0;
    group.stagingWarm = 0;
    group.demand = undefined;
    ctx.warming.delete(group);
    ctx.checkingWarm.delete(group);
    for (const admission of [...group.waiting]) {
      removeServingAdmission(ctx, group, admission);
      admission.reject(new IsolatedRpcError("refused"));
    }
    for (const slot of group.slots) {
      ctx.retire(slot);
      slot.stop.abort(new IsolatedRpcError("refused"));
    }
    ctx.forgetEmptyGroup(group);
  }
  for (const admission of [...ctx.waitingControl]) {
    if (orgId !== undefined && admission.orgId !== orgId) continue;
    removeControlAdmission(ctx, admission);
    admission.reject(new IsolatedRpcError("refused"));
  }
  for (const control of ctx.controls) {
    if (orgId === undefined || control.orgId === orgId) control.stop.abort();
  }
  ctx.schedule();
}

export function rejectQueuedAdmissions(
  ctx: LaneSupervisorContext,
  reason: "closed" | "draining" = "closed",
): void {
  for (const group of ctx.groups.values()) {
    for (const admission of [...group.waiting]) {
      removeServingAdmission(ctx, group, admission);
      admission.reject(reason === "draining" ? new LocalLaneDrain() : new IsolatedRpcError(reason));
    }
  }
  for (const admission of ctx.waitingControl.splice(0)) {
    admission.cleanup();
    admission.reject(reason === "draining" ? new LocalLaneDrain() : new IsolatedRpcError(reason));
  }
}

export function closeAllLanes(
  ctx: LaneSupervisorContext,
  abortShutdown: () => void,
  getMultiplexer: () => Promise<PgMultiplexer> | undefined,
): Promise<void> {
  const openings = [...ctx.groups.values()].flatMap((group) =>
    [...group.slots].map((slot) => slot.opening),
  );
  openings.push(...[...ctx.controls].map((control) => control.opening));
  // The host owns the bounded invocation drain. Closing the supervisor cancels any remaining
  // admissions and starts, then waits for each sandbox's cleanup.
  abortShutdown();
  return Promise.allSettled(openings.map(async (opening) => (await opening).close())).then(
    async () => {
      ctx.groups.clear();
      const mux = await getMultiplexer()?.catch(() => undefined);
      await mux?.close().catch(() => ctx.options.cleanupFault());
    },
  );
}
