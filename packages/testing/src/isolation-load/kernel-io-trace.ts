import type {
  IsolatedCallbackDiagnostic,
  IsolatedNetFetchDiagnostic,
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
  /**
   * `DISCARD ALL` and the org scope (one round trip); for a borrow prepared ahead, the wait for
   * that prelude still in flight.
   */
  pgPreludeMs: number;
  /**
   * Preludes the call's borrows ran (#1519): on a borrow's path (every borrow that got a backend
   * and was not prepared ahead) and ahead of the next borrow (each release that prepared one).
   */
  pgPreludes: number;
  /** Borrows handed a backend prepared ahead: no prelude round trip on their path. */
  pgPrepared: number;
  /** Backends logged in for the call's borrows (none when an idle one served them). */
  pgLogins: number;
  /** Borrows refused because too many borrows waited for a backend (`PgPoolBusyError`). */
  pgBusy: number;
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
  let pgPreludes = 0;
  let pgPrepared = 0;
  let pgLogins = 0;
  let pgBusy = 0;
  for (const borrow of pgBorrows) {
    pgLogins += borrow.logins;
    if (borrow.busy) pgBusy += 1;
    if (borrow.prepared) pgPrepared += 1;
    else if (borrow.assignedAt !== null) pgPreludes += 1;
    if (borrow.preparedAhead) pgPreludes += 1;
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
    pgPreludes,
    pgPrepared,
    pgLogins,
    pgBusy,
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

/**
 * One call's upstream fetches through `ctx.net.fetch` (#1519), summed over its fetches. The stages
 * follow one another: callback admission, the wait for the broker handler, policy, the egress
 * check, the dispatch (with the connect of a new socket), the response headers and the reply.
 * A stage whose marks a fetch never reached (a refusal, a failure) adds nothing.
 */
export interface KernelNetTiming {
  fetches: number;
  /** Fetches that ended in a refusal or failure. */
  failed: number;
  /** The `net.fetch` frame's arrival in the kernel to callback admission. */
  fetchAdmissionMs: number;
  /**
   * Admission to the broker's `net.fetch` handler entered (model confirmation, org scope, the
   * broker's checks); absent when the callbacks and fetches do not pair one to one.
   */
  fetchWaitMs?: number;
  /** The broker's egress policy and `ctx.net`'s destination authorization. */
  policyMs: number;
  /** The egress check: URL and scheme rules, proxy decision and address resolution. */
  lookupMs: number;
  /** Real DNS resolutions (none for an IP literal, a proxied or a test-mapped host). */
  lookups: number;
  /** Egress check done to undici writing the request on a socket, including `connectMs`. */
  dispatchMs: number;
  /** Sockets opened for the call's fetches, and their TCP and TLS time. */
  connects: number;
  connectMs: number;
  /** Requests written on a socket the fetch did not open. */
  reused: number;
  /** Request written to the response headers: the upstream, its server time included. */
  headersMs: number;
  /** Response headers to the `net.fetch` callback settled (the response handed to the RPC). */
  replyMs?: number;
  /** `net.read` callbacks: the body delivered to the child, one chunk (or its end) each. */
  bodyReads: number;
  /** Their frame arrival to callback admission, summed. */
  bodyReadAdmissionMs: number;
  /** Their admission to settlement (the upstream body read included), summed. */
  bodyReadMs: number;
}

const FETCH_METHOD = "broker.net.fetch";
const READ_METHOD = "broker.net.read";

const span = (from: number | null, to: number | null) =>
  from === null || to === null ? 0 : Math.max(0, to - from);

export function kernelNetTiming(
  fetches: readonly Omit<IsolatedNetFetchDiagnostic, "callId">[] = [],
  callbacks: readonly Omit<IsolatedCallbackDiagnostic, "callId">[] = [],
): KernelNetTiming | undefined {
  const fetchCallbacks = callbacks.filter((callback) => callback.method === FETCH_METHOD);
  const reads = callbacks.filter((callback) => callback.method === READ_METHOD);
  if (fetches.length === 0 && fetchCallbacks.length === 0 && reads.length === 0) return undefined;
  const timing: KernelNetTiming = {
    fetches: fetches.length,
    failed: fetches.filter((fetch) => !fetch.ok).length,
    fetchAdmissionMs: 0,
    policyMs: 0,
    lookupMs: 0,
    lookups: 0,
    dispatchMs: 0,
    connects: 0,
    connectMs: 0,
    reused: 0,
    headersMs: 0,
    bodyReads: reads.length,
    bodyReadAdmissionMs: 0,
    bodyReadMs: 0,
  };
  for (const callback of fetchCallbacks)
    timing.fetchAdmissionMs += span(
      callback.arrivedAt,
      callback.dispatchedAt ?? callback.settledAt,
    );
  for (const read of reads) {
    const admitted = read.dispatchedAt ?? read.settledAt;
    timing.bodyReadAdmissionMs += span(read.arrivedAt, admitted);
    timing.bodyReadMs += span(admitted, read.settledAt);
  }
  for (const fetch of fetches) {
    timing.policyMs += span(fetch.startedAt, fetch.checkStartedAt);
    timing.lookupMs += span(fetch.checkStartedAt, fetch.checkedAt);
    timing.lookups += fetch.lookups;
    timing.dispatchMs += span(fetch.checkedAt, fetch.requestStartedAt);
    timing.connects += fetch.connects;
    timing.connectMs += fetch.connectMs;
    timing.reused += fetch.reused;
    timing.headersMs += span(fetch.requestStartedAt, fetch.headersAt);
  }
  // Each admitted net.fetch callback runs one broker fetch: pair them in order when they match.
  const admitted = fetchCallbacks
    .filter((callback) => callback.dispatchedAt !== null)
    .sort((a, b) => (a.dispatchedAt as number) - (b.dispatchedAt as number));
  if (admitted.length === fetches.length && fetches.length > 0) {
    const ordered = [...fetches].sort((a, b) => a.startedAt - b.startedAt);
    let fetchWaitMs = 0;
    let replyMs = 0;
    ordered.forEach((fetch, index) => {
      const callback = admitted[index] as (typeof admitted)[number];
      fetchWaitMs += span(callback.dispatchedAt, fetch.startedAt);
      replyMs += span(fetch.headersAt, callback.settledAt);
    });
    timing.fetchWaitMs = fetchWaitMs;
    timing.replyMs = replyMs;
  }
  return timing;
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
    // a frame this side wrote has no receive stages
    if (frame.kind === "sent") return;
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

/**
 * The frames the kernel wrote and received between a model call's acceptance and its first delta,
 * and the callbacks the lane made in it by family (#1519 hardware-derived expectations: the
 * first-delta kind's crossings and handlers).
 */
export function framesUntil(
  frames: readonly IsolatedRpcFrameDiagnostic[],
  from: number,
  until: number,
): { sent: number; received: number; callbacks: Partial<Record<string, number>> } {
  let sent = 0;
  let received = 0;
  const callbacks: Partial<Record<string, number>> = {};
  for (const frame of frames) {
    if (frame.lane === null) continue;
    const at = frame.kind === "sent" ? (frame.writtenAt ?? frame.receivedAt) : frame.receivedAt;
    if (at < from || at > until) continue;
    if (frame.kind === "sent") sent++;
    else received++;
    if (frame.kind === "request" && frame.method !== null)
      callbacks[frame.method] = (callbacks[frame.method] ?? 0) + 1;
  }
  return { sent, received, callbacks };
}
