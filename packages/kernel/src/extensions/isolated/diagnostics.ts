import { AsyncLocalStorage } from "node:async_hooks";
import { channel } from "node:diagnostics_channel";
import { readFileSync } from "node:fs";

// The kernel's own PostgreSQL round trips in a traced preflight (#1519).
export {
  KERNEL_QUERY_DIAGNOSTICS,
  type KernelQueryDiagnostic,
  type KernelQueryStage,
  type KernelQueryStatement,
  traceKernelQueries,
  withQueryStage,
} from "../../infra/database/query-trace.js";

// A brokered net.fetch's stages are traced inside the kernel's net client (#1519).
export {
  ISOLATED_NET_FETCH_DIAGNOSTICS,
  type IsolatedNetFetchDiagnostic,
  isolationNetFetchDiagnostics,
  tracedNetFetch,
} from "../../net/fetch-trace.js";

import type { RpcCallbackHops, RpcRequestHop } from "./rpc-frame.js";

export const ISOLATED_SERVING_DIAGNOSTICS = "capybara.isolation.serving";

export interface IsolatedServingReservation {
  reservedAt: number;
  principalReserved: number;
  laneReserved: number;
  laneSlots: number;
  readySlots: number;
  configuredSlots: number;
}

/** Serving milestones on the host wall clock and slot occupancy at the reservation. */
export interface IsolatedServingDiagnostic extends IsolatedServingReservation {
  callId: string;
  laneId: string;
  queuedAt: number;
  sendingAt: number;
}

export const isolationServingDiagnostics = channel(ISOLATED_SERVING_DIAGNOSTICS);

export const ISOLATED_PG_ACQUIRE_DIAGNOSTICS = "capybara.isolation.pgAcquire";

/**
 * One call's connection checkout waits as its terminal frame reported them (#1519): `samples`
 * got a connection, `failed` did not; `callId` when the call was traced.
 */
export interface IsolatedPgAcquireDiagnostic {
  laneId: string;
  callId?: string;
  at: number;
  samples: readonly number[];
  failed?: readonly number[];
}

export const isolationPgAcquireDiagnostics = channel(ISOLATED_PG_ACQUIRE_DIAGNOSTICS);

export const ISOLATED_CALLBACK_DIAGNOSTICS = "capybara.isolation.callback";

/**
 * One brokered callback of a serving call, on the host wall clock: when its frame reached the
 * kernel, when it passed callback admission and when the broker settled it.
 */
export interface IsolatedCallbackDiagnostic {
  callId: string;
  method: string;
  arrivedAt: number;
  dispatchedAt: number | null;
  settledAt: number;
  ok: boolean;
}

export const isolationCallbackDiagnostics = channel(ISOLATED_CALLBACK_DIAGNOSTICS);

/** The host wall clock in milliseconds, as the harness reads it. */
const wallClock = () => performance.timeOrigin + performance.now();

/**
 * A pending callback trace, or undefined without a subscriber or a diagnostic call id. Callers
 * test the result first: without a subscriber nothing is allocated and the clock is not read.
 */
export function traceCallback(
  callId: string | undefined,
  method: string,
): Omit<IsolatedCallbackDiagnostic, "settledAt" | "ok"> | undefined {
  if (!isolationCallbackDiagnostics.hasSubscribers || callId === undefined) return undefined;
  return { callId, method, arrivedAt: wallClock(), dispatchedAt: null };
}

export function publishCallback(
  trace: Omit<IsolatedCallbackDiagnostic, "settledAt" | "ok">,
  ok: boolean,
): void {
  isolationCallbackDiagnostics.publish({
    ...trace,
    settledAt: wallClock(),
    ok,
  } satisfies IsolatedCallbackDiagnostic);
}

export function callbackDispatched(trace: { dispatchedAt: number | null }): void {
  trace.dispatchedAt = wallClock();
}

export const ISOLATED_PREFLIGHT_DIAGNOSTICS = "capybara.isolation.preflight";

/** A call's preflight: how long it held its org slot, or the refusal that ended it. */
export interface IsolatedPreflightDiagnostic {
  callId: string;
  startedAt: number;
  endedAt: number;
  outcome: "admitted" | "preflight_limit";
  /** Milliseconds of the preflight spent in the grant check (plan 2.7a observation). */
  grantMs?: number;
  /** Elapsed time from invoking the policy reader until the bounded wait ends. */
  policyMs?: number;
}

export const isolationPreflightDiagnostics = channel(ISOLATED_PREFLIGHT_DIAGNOSTICS);

/** A pending preflight trace, or undefined without a subscriber or a diagnostic call id. */
export function tracePreflight(
  callId: string | undefined,
): Pick<IsolatedPreflightDiagnostic, "callId" | "startedAt" | "grantMs" | "policyMs"> | undefined {
  if (!isolationPreflightDiagnostics.hasSubscribers || callId === undefined) return undefined;
  return { callId, startedAt: wallClock() };
}

export function publishPreflight(
  trace: Pick<IsolatedPreflightDiagnostic, "callId" | "startedAt" | "grantMs">,
  outcome: IsolatedPreflightDiagnostic["outcome"],
): void {
  isolationPreflightDiagnostics.publish({
    ...trace,
    endedAt: wallClock(),
    outcome,
  } satisfies IsolatedPreflightDiagnostic);
}

/**
 * Times the grant check inside a traced preflight; returns the check's result unchanged. Callers
 * use it only with a trace, so an untraced preflight allocates nothing for it.
 */
export async function timeGrantCheck<T>(
  trace: Pick<IsolatedPreflightDiagnostic, "grantMs">,
  check: () => Promise<T>,
): Promise<T> {
  const started = wallClock();
  try {
    return await check();
  } finally {
    trace.grantMs = (trace.grantMs ?? 0) + (wallClock() - started);
  }
}

export const ISOLATED_PRESSURE_DIAGNOSTICS = "capybara.isolation.callbackPressure";
const pressure = channel(ISOLATED_PRESSURE_DIAGNOSTICS);

export interface CallbackPressure {
  plugin: string;
  method: "net.fetch" | "net.read" | "other";
  source:
    | "in_flight"
    | "budget"
    | "hard_limit"
    | "principal_queue"
    | "total_queue"
    | "queue_timeout"
    | "principal_limit"
    | "read_quota"
    | "control"
    | "other_refusal"
    | "admitted";
}

/** Never publish untrusted frame names or arguments, including before envelope validation. */
export function callbackPressure(
  plugin: string,
  method: string,
  source: CallbackPressure["source"],
) {
  if (pressure.hasSubscribers)
    pressure.publish({
      plugin,
      method:
        method === "broker.net.fetch"
          ? "net.fetch"
          : method === "broker.net.read"
            ? "net.read"
            : "other",
      source,
    } satisfies CallbackPressure);
}

export const ISOLATED_START_DIAGNOSTICS = "capybara.isolation.laneStart";
export const startDiagnostics = channel(ISOLATED_START_DIAGNOSTICS);
/**
 * One lane start to `initialize` returning. `lane` is the lane's diagnostic id (its RPC frames
 * carry it), `startedAt` and `initializedAt` are on the host wall clock and `engineRequests`
 * counts the guard requests the sandbox start made (#1519 hardware-derived expectations).
 */
export interface LaneStartSample {
  plugin: string;
  kind: string;
  reason: string;
  milliseconds: number;
  lane: string;
  startedAt: number;
  initializedAt: number;
  engineRequests: number;
}

/** The family of a broker method, from a fixed list: never an untrusted frame name. */
export type RpcMethodClass =
  | "kv"
  | "net"
  | "db"
  | "storage"
  | "bus"
  | "queue"
  | "models"
  | "http"
  | "device"
  | "other";

const METHOD_CLASSES: ReadonlySet<string> = new Set([
  "kv",
  "net",
  "db",
  "storage",
  "bus",
  "queue",
  "models",
  "http",
  "device",
]);

export function rpcMethodClass(method: string): RpcMethodClass {
  const name = method.startsWith("broker.") ? method.slice(7) : method;
  const family = name.slice(0, name.indexOf("."));
  return METHOD_CLASSES.has(family) ? (family as RpcMethodClass) : "other";
}

export const ISOLATED_RPC_FRAME_DIAGNOSTICS = "capybara.isolation.rpcFrame";

/**
 * One frame on a lane's RPC pipe, on the host wall clock (#1519 instrumentation). `request` is a
 * call the peer made to this side (a brokered callback on the kernel): the socket chunk that
 * completed its frame arrived (`receivedAt`, the first arrival when the read budget held it back),
 * the frame was decoded, the handler was entered and settled, and the terminal frame was encoded
 * and handed to the socket. `reply` is the answer to a call this side made: received, decoded and
 * handed to the waiting caller (`settledAt`).
 */
export interface IsolatedRpcFrameDiagnostic {
  lane: string | null;
  /**
   * `request` and `reply` as above; `data` a stream record the peer sent for a call this side made
   * (received and decoded, `settledAt` handed to the reader); `sent` any frame this side wrote
   * (`frame` its type, every time mark its write).
   */
  kind: "request" | "reply" | "data" | "sent";
  frame?: "request" | "reply" | "error" | "data" | "credit" | "cancel" | "renew";
  id: number;
  method: RpcMethodClass | null;
  bytes: number;
  receivedAt: number;
  decodedAt: number;
  dispatchedAt: number | null;
  settledAt: number | null;
  encodedAt: number | null;
  writtenAt: number | null;
}

export const isolationRpcFrameDiagnostics = channel(ISOLATED_RPC_FRAME_DIAGNOSTICS);

/** The host wall clock in milliseconds, exported for traces kept by other modules. */
export const diagnosticClock = wallClock;

export const ISOLATED_PG_BORROW_DIAGNOSTICS = "capybara.isolation.pgBorrow";

/**
 * One transaction's backend borrow in the PostgreSQL multiplexer, on the host wall clock: when
 * the connection asked for a backend, when the pool handed one over (the backend wait), when the
 * prelude (`DISCARD ALL` and the org scope, one round trip) finished, and when the borrow ended
 * (`released` back to the pool, the backend `lost`, the client `closed`, or the borrow `refused`).
 * Execution is `endedAt - preparedAt`. `roundTrips` counts the borrow's round trips with
 * PostgreSQL: each prelude 1 (its two pipelined simple queries answer together) and each
 * ReadyForQuery the borrower's own messages drew 1.
 *
 * A borrow handed a backend its connection's previous borrow prepared ahead (`prepared`) ran no
 * prelude of its own: its `assignedAt` to `preparedAt` is the wait for that prelude still in
 * flight, if any. `preparedAhead` marks a released borrow whose backend the pool started
 * preparing for the same connection (one more prelude, off the borrow's path), so the preludes
 * of a call are its borrows without `prepared` plus those with `preparedAhead`. `logins` counts the
 * backends logged in for this borrow (a retry after a failed prelude can add one), and `busy` marks
 * a borrow refused because too many borrows waited (`PgPoolBusyError`).
 */
export interface IsolatedPgBorrowDiagnostic {
  lane: string;
  callId: string | null;
  queuedAt: number;
  assignedAt: number | null;
  preparedAt: number | null;
  roundTrips: number;
  prepared: boolean;
  preparedAhead: boolean;
  logins: number;
  busy: boolean;
  endedAt: number;
  outcome: "released" | "lost" | "closed" | "refused";
}

export const isolationPgBorrowDiagnostics = channel(ISOLATED_PG_BORROW_DIAGNOSTICS);

export const ISOLATED_REDIS_DIAGNOSTICS = "capybara.isolation.redis";

/**
 * One Redis command issued for an isolated serving callback, on the host wall clock: from the
 * command's enqueue on the client to its reply. `queueDepth` is the client's command queue
 * (commands written and awaiting replies) at the enqueue, when the client exposes it.
 */
export interface IsolatedRedisDiagnostic {
  callId: string;
  op: "kv.get" | "kv.set" | "kv.del" | "kv.incr" | "bus.publish";
  queueDepth: number | null;
  enqueuedAt: number;
  repliedAt: number;
  ok: boolean;
}

export const isolationRedisDiagnostics = channel(ISOLATED_REDIS_DIAGNOSTICS);

/**
 * The diagnostic call id of the isolated callback a broker dispatch runs for, so Redis commands
 * issued under it can be traced. Entered only while {@link isolationRedisDiagnostics} has a
 * subscriber.
 */
export const redisCallContext = new AsyncLocalStorage<string>();

/**
 * Runs one Redis command, tracing it when a subscriber listens and the command runs for a traced
 * isolated callback. Without either nothing is allocated and the clock is not read.
 */
export function tracedRedis<T>(
  client: unknown,
  op: IsolatedRedisDiagnostic["op"],
  run: () => Promise<T>,
): Promise<T> {
  if (!isolationRedisDiagnostics.hasSubscribers) return run();
  const callId = redisCallContext.getStore();
  if (callId === undefined) return run();
  const queue = (client as { commandQueue?: { length?: unknown } } | null)?.commandQueue?.length;
  const enqueuedAt = wallClock();
  const publish = (ok: boolean) =>
    isolationRedisDiagnostics.publish({
      callId,
      op,
      queueDepth: typeof queue === "number" ? queue : null,
      enqueuedAt,
      repliedAt: wallClock(),
      ok,
    } satisfies IsolatedRedisDiagnostic);
  return run().then(
    (value) => {
      publish(true);
      return value;
    },
    (error: unknown) => {
      publish(false);
      throw error;
    },
  );
}

export const ISOLATED_CHILD_PAUSE_DIAGNOSTICS = "capybara.isolation.childPause";

/**
 * A traced invocation's pauses inside its child (#1519): the longest event-loop stall and the GC
 * pause time that overlapped it, as the child measured them. Child-reported, so the kernel bounds
 * every field before it publishes (`childPausedReplySchema`); diagnostics only, never a decision.
 */
export interface IsolatedChildPauseDiagnostic {
  callId: string;
  loopMaxMs: number;
  gcMs: number;
  gcCount: number;
}

/**
 * Never subscribe in production: a subscriber turns on child-side sampling and reply wrapping for
 * every isolated invocation that carries a diagnostic call id, which is every tool dispatch, not
 * only load harness calls. Only the isolation load harness subscribes (#2186 review L1).
 */
export const isolationChildPauseDiagnostics = channel(ISOLATED_CHILD_PAUSE_DIAGNOSTICS);

export const ISOLATED_CHILD_FRAME_CODING_DIAGNOSTICS = "capybara.isolation.childFrameCoding";

/**
 * A traced invocation's frame coding inside its child (#1519): the child peer's own encodes and
 * decodes of the call's frames, as it measured them on its terminal frame (`RpcFrameCodingReport`,
 * bounded on decode), with the kernel's side on the stage channel (`frame-coding`). `firstDataMs`:
 * a stream's coding up to and including its first record's encode. Diagnostics only.
 */
export interface IsolatedChildFrameCodingDiagnostic {
  callId: string;
  ms: number;
  frames: number;
  firstDataMs?: number;
  /** The child's side of the call's brokered callbacks (#2307, `RpcCallbackHops`). */
  callbacks?: RpcCallbackHops;
  /** The request's own way through the child (#2307, `RpcRequestHop`). */
  request?: RpcRequestHop;
}

/** Published only for a call the kernel asked the child to trace; see the pause channel. */
export const isolationChildFrameCodingDiagnostics = channel(
  ISOLATED_CHILD_FRAME_CODING_DIAGNOSTICS,
);

export const ISOLATED_PG_CONNECT_DIAGNOSTICS = "capybara.isolation.pgConnect";

/**
 * One child connection's handshake on a lane's PostgreSQL socket, on the host wall clock (#1519),
 * in order: the multiplexer accepted the socket, read the startup packet (and asked for the
 * password), issued the lease token (the child's `db.lease` callback, which its driver calls
 * when asked; a child that leased early has `issuedAt` before `startupAt`), verified the token and
 * sent ReadyForQuery. The outcome is `ready`, `refused` (startup or token) or `closed`: any end
 * before ready, including the 5 s authentication timeout and a failure to reach the upstream pool
 * for the server parameters. A cancel request is not a connection and is not traced.
 * Diagnostics only.
 */
export interface IsolatedPgConnectDiagnostic {
  lane: string;
  callId: string | null;
  issuedAt: number | null;
  acceptedAt: number;
  startupAt: number | null;
  authAt: number | null;
  readyAt: number | null;
  outcome: "ready" | "refused" | "closed";
}

export const isolationPgConnectDiagnostics = channel(ISOLATED_PG_CONNECT_DIAGNOSTICS);

export const ISOLATED_STAGE_DIAGNOSTICS = "capybara.isolation.stage";

/**
 * The platform path stages of a traced isolated call (#1519 hardware-derived expectations), each
 * named after the inventory component it times, plus the timed waits the tail attribution reads:
 * `preflight` (the whole preflight, its parts below included), `preflight-slot` (the wait for an
 * org preflight slot), `config-resolution`, `grant-check`, `policy-read`, `admission` (the fair
 * queue and lane admission to the request frame's send), `kv-handler` and `net-handler` (the
 * broker handler of one callback), `lane-start` (a lane start the call waited for), and three
 * cheap stamps without a schedstat read: `frame-coding` (the kernel's encode or decode of one of
 * the call's RPC frames), `multiplexer-borrow` (a backend borrow's own work: its hand-off up to the
 * prelude's write, the prelude's answer to the prepared backend, and the release) and
 * `config-fingerprint` (the call's config JSON and its fingerprint). Three more cheap stamps
 * cover the kernel's own work between the preflight and the request's send (#2308, report only):
 * `invoke-scope` (from the preflight's end to the lanes' invoke: the call's invocation scope),
 * `invoke-entry` (the lanes' invoke up to its admission) and `lane-bind` (from the admission, or
 * the lane start it waited for, to the dispatch that stamps the serving `sendingAt`: ingress,
 * binding, the config prepare with its `config-fingerprint` nested, and the request payload).
 */
export type IsolatedStage =
  | "frame-coding"
  | "multiplexer-borrow"
  | "config-fingerprint"
  | "preflight"
  | "preflight-slot"
  | "config-resolution"
  | "grant-check"
  | "policy-read"
  | "admission"
  | "kv-handler"
  | "net-handler"
  | "lane-start"
  | "invoke-scope"
  | "invoke-entry"
  | "lane-bind"
  // a traced call's brokered callback on the kernel (#2307): its chunk's arrival to its decode,
  // its decode to its handler, the handler (its broker handler stage inside), and the handler's
  // end to its answer's write (that encode included)
  | "callback-read"
  | "callback-dispatch"
  | "callback-handle"
  | "callback-reply"
  // a traced invocation's own way on the kernel (#2307): from its serving diagnostic's
  // `sendingAt` to the RPC call (the database lease and the payload), the call to its request's
  // write (its encode included), its reply's chunk arrival to the decode, the decode to the RPC
  // caller's continuation, and the invocation's return to the end of its release
  | "invoke-prepare"
  | "invoke-write"
  | "reply-read"
  | "reply-resume"
  | "invoke-release";

/**
 * One stage on the host wall clock. `waitMs` is the kernel main thread's run-queue wait over the
 * stage (Linux `schedstat`, sampled at both boundaries), null where the platform has none.
 */
export interface IsolatedStageDiagnostic {
  callId: string;
  stage: IsolatedStage;
  startedAt: number;
  endedAt: number;
  waitMs: number | null;
}

export const isolationStageDiagnostics = channel(ISOLATED_STAGE_DIAGNOSTICS);

let schedstatReadable = process.platform === "linux";

/**
 * The calling thread's run-queue wait so far in milliseconds (the second field of
 * `/proc/thread-self/schedstat`), or null off Linux or when it cannot be read. Read only for a
 * traced stage, so an untraced call never reads it.
 */
export function threadWaitMs(): number | null {
  if (!schedstatReadable) return null;
  try {
    const wait = Number(readFileSync("/proc/thread-self/schedstat", "utf8").split(" ")[1]);
    return Number.isFinite(wait) ? wait / 1e6 : null;
  } catch {
    schedstatReadable = false;
    return null;
  }
}

/** A stage in progress. */
export interface StageMark {
  callId: string;
  stage: IsolatedStage;
  startedAt: number;
  wait: number | null;
}

/**
 * Starts a stage, or returns undefined without a subscriber or a diagnostic call id: then
 * nothing is allocated, the clock is not read and schedstat is not sampled.
 */
export function stageStart(
  callId: string | undefined,
  stage: IsolatedStage,
): StageMark | undefined {
  if (!isolationStageDiagnostics.hasSubscribers || callId === undefined) return undefined;
  return { callId, stage, startedAt: wallClock(), wait: threadWaitMs() };
}

export function stageEnd(mark: StageMark | undefined): void {
  if (!mark) return;
  const endedAt = wallClock();
  const wait = threadWaitMs();
  isolationStageDiagnostics.publish({
    callId: mark.callId,
    stage: mark.stage,
    startedAt: mark.startedAt,
    endedAt,
    waitMs: wait === null || mark.wait === null ? null : Math.max(0, wait - mark.wait),
  } satisfies IsolatedStageDiagnostic);
}

/**
 * A cheap stage stamp (#1519): the host wall clock when `callId` is traced and the stage channel
 * has a subscriber, undefined otherwise (then the clock is not read). No schedstat read, so a
 * stage stamped this way carries no run-queue wait.
 */
export function stageStamp(callId: string | undefined): number | undefined {
  if (callId === undefined || !isolationStageDiagnostics.hasSubscribers) return undefined;
  return wallClock();
}

/**
 * Publishes a stage stamped by {@link stageStamp}; nothing without a start stamp. The end defaults
 * to now, read only after the guard, so an untraced call never reads the clock.
 */
export function publishStage(
  callId: string | undefined,
  stage: IsolatedStage,
  startedAt: number | undefined,
  endedAt?: number,
): void {
  if (callId === undefined || startedAt === undefined) return;
  isolationStageDiagnostics.publish({
    callId,
    stage,
    startedAt,
    endedAt: endedAt ?? wallClock(),
    waitMs: null,
  } satisfies IsolatedStageDiagnostic);
}

/**
 * The diagnostic call id of a call that has no tool dispatch (a model stream), entered only by
 * the isolation load harness (#1519) so that its path stages can be traced like a tool call's.
 */
export const diagnosticCallContext = new AsyncLocalStorage<string>();

/** The id {@link diagnosticCallContext} holds, read only while the stage channel has a subscriber. */
export function diagnosticCall(): string | undefined {
  return isolationStageDiagnostics.hasSubscribers ? diagnosticCallContext.getStore() : undefined;
}

export const ISOLATED_LANE_STOP_DIAGNOSTICS = "capybara.isolation.laneStop";

/**
 * One idle-reaped lane's stop on the host wall clock (#1519): the reaper's tick that evicted it
 * and the end of its sandbox's close (the container gone). Diagnostics only.
 */
export interface IsolatedLaneStopDiagnostic {
  reapedAt: number;
  goneAt: number;
}

export const isolationLaneStopDiagnostics = channel(ISOLATED_LANE_STOP_DIAGNOSTICS);

/**
 * Times `run` as a stage when traced; returns its promise unchanged otherwise (no extra await on
 * an untraced call).
 */
export function timeStage<T>(
  callId: string | undefined,
  stage: IsolatedStage,
  run: () => Promise<T>,
): Promise<T> {
  const mark = stageStart(callId, stage);
  if (!mark) return run();
  return run().finally(() => stageEnd(mark));
}
