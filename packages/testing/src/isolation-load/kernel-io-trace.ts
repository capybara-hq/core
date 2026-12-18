import type {
  IsolatedPgBorrowDiagnostic,
  IsolatedPgConnectDiagnostic,
  IsolatedRedisDiagnostic,
  IsolatedRpcFrameDiagnostic,
} from "@capybara-hq/kernel";
import type { Phase } from "./process-metrics.js";
import { type Summary, summarize } from "./stats.js";

/**
 * The kernel's I/O stages of isolated calls (#1519 instrumentation): RPC frames on the lane pipes,
 * PostgreSQL borrows and Redis commands. Frames are aggregated per replica, phase, kind and
 * method class; borrows and Redis commands are kept per call in its kernel trace.
 */

/** One call's PostgreSQL borrows and Redis commands, summed. */
export interface KernelIoTiming {
  pgBorrows: number;
  /** Ask for a backend to the pool handing one over. */
  pgWaitMs: number;
  /** `DISCARD ALL` and the org scope (one round trip). */
  pgPreludeMs: number;
  /** Prelude done to the borrow's end: the transaction itself. */
  pgExecMs: number;
  redisCommands: number;
  /** Command enqueue on the client to its reply. */
  redisMs: number;
  /** The deepest client command queue one of its commands met. */
  redisQueueMax: number | null;
  /** Connection handshakes (#1519), summed over the call's connections. */
  pgConnects?: number;
  /** Socket accepted to the startup packet read. */
  pgStartupMs?: number;
  /** Password asked to the lease token issued: the child's `db.lease` callback round trip. */
  pgLeaseMs?: number;
  /** Lease token issued to the token verified (the child sends it, the kernel checks it). */
  pgAuthMs?: number;
  /** Token verified to ReadyForQuery sent (the server parameters). */
  pgReadyMs?: number;
}

export function kernelIoTiming(
  pgBorrows: readonly Omit<IsolatedPgBorrowDiagnostic, "callId">[] = [],
  redis: readonly Omit<IsolatedRedisDiagnostic, "callId">[] = [],
  pgConnects: readonly Omit<IsolatedPgConnectDiagnostic, "callId">[] = [],
): KernelIoTiming | undefined {
  if (pgBorrows.length === 0 && redis.length === 0 && pgConnects.length === 0) return undefined;
  let pgStartupMs = 0;
  let pgLeaseMs = 0;
  let pgAuthMs = 0;
  let pgReadyMs = 0;
  for (const connect of pgConnects) {
    const startup = connect.startupAt ?? connect.acceptedAt;
    pgStartupMs += Math.max(0, startup - connect.acceptedAt);
    // A child that leased before connecting has no lease wait; its auth counts from the startup.
    const issued = Math.max(connect.issuedAt ?? startup, startup);
    pgLeaseMs += issued - startup;
    const auth = connect.authAt ?? issued;
    pgAuthMs += Math.max(0, auth - issued);
    if (connect.readyAt !== null) pgReadyMs += Math.max(0, connect.readyAt - auth);
  }
  let pgWaitMs = 0;
  let pgPreludeMs = 0;
  let pgExecMs = 0;
  for (const borrow of pgBorrows) {
    const assigned = borrow.assignedAt ?? borrow.endedAt;
    const prepared = borrow.preparedAt ?? borrow.endedAt;
    pgWaitMs += Math.max(0, assigned - borrow.queuedAt);
    pgPreludeMs += Math.max(0, prepared - assigned);
    pgExecMs += Math.max(0, borrow.endedAt - prepared);
  }
  let redisMs = 0;
  let redisQueueMax: number | null = null;
  for (const command of redis) {
    redisMs += Math.max(0, command.repliedAt - command.enqueuedAt);
    if (command.queueDepth !== null)
      redisQueueMax = Math.max(redisQueueMax ?? 0, command.queueDepth);
  }
  return {
    pgBorrows: pgBorrows.length,
    pgWaitMs,
    pgPreludeMs,
    pgExecMs,
    redisCommands: redis.length,
    redisMs,
    redisQueueMax,
    ...(pgConnects.length > 0 && {
      pgConnects: pgConnects.length,
      pgStartupMs,
      pgLeaseMs,
      pgAuthMs,
      pgReadyMs,
    }),
  };
}

export interface RpcFrameRow {
  phase: Phase | "none";
  kind: IsolatedRpcFrameDiagnostic["kind"];
  method: IsolatedRpcFrameDiagnostic["method"];
  frames: number;
  /** Socket arrival (or the read budget's first try) to the frame decoded. */
  decodeMs: Summary;
  /** Decoded to the handler entered (requests) or the caller resumed (replies). */
  dispatchMs: Summary;
  /** Handler entered to settled (requests only). */
  handlerMs: Summary;
  /** Handler settled to the terminal frame encoded (requests only). */
  encodeMs: Summary;
  /** Encoded to the socket write returning (requests only). */
  writeMs: Summary;
}

/** Collects frame durations by phase, kind and method class; memory grows only with frames. */
export class RpcFrameAggregator {
  private readonly groups = new Map<
    string,
    { decode: number[]; dispatch: number[]; handler: number[]; encode: number[]; write: number[] }
  >();

  observe(frame: IsolatedRpcFrameDiagnostic, phase: Phase | null): void {
    const key = JSON.stringify([phase ?? "none", frame.kind, frame.method]);
    let group = this.groups.get(key);
    if (!group) {
      group = { decode: [], dispatch: [], handler: [], encode: [], write: [] };
      this.groups.set(key, group);
    }
    group.decode.push(frame.decodedAt - frame.receivedAt);
    const resumed = frame.kind === "reply" ? frame.settledAt : frame.dispatchedAt;
    if (resumed !== null) group.dispatch.push(resumed - frame.decodedAt);
    if (frame.kind !== "request") return;
    if (frame.dispatchedAt !== null && frame.settledAt !== null)
      group.handler.push(frame.settledAt - frame.dispatchedAt);
    if (frame.settledAt !== null && frame.encodedAt !== null)
      group.encode.push(frame.encodedAt - frame.settledAt);
    if (frame.encodedAt !== null && frame.writtenAt !== null)
      group.write.push(frame.writtenAt - frame.encodedAt);
  }

  rows(): RpcFrameRow[] {
    return [...this.groups]
      .map(([key, group]) => {
        const [phase, kind, method] = JSON.parse(key) as [
          RpcFrameRow["phase"],
          RpcFrameRow["kind"],
          RpcFrameRow["method"],
        ];
        return {
          phase,
          kind,
          method,
          frames: group.decode.length,
          decodeMs: summarize(group.decode),
          dispatchMs: summarize(group.dispatch),
          handlerMs: summarize(group.handler),
          encodeMs: summarize(group.encode),
          writeMs: summarize(group.write),
        };
      })
      .sort(
        (a, b) =>
          a.phase.localeCompare(b.phase) ||
          a.kind.localeCompare(b.kind) ||
          (a.method ?? "").localeCompare(b.method ?? ""),
      );
  }
}
