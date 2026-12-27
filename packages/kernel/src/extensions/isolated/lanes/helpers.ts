import {
  childPausedReplySchema,
  type DeviceControl,
  ISOLATED_REQUEST_SUBSCRIPTIONS_PER_LANE,
} from "../child-protocol.js";
import type { ServingGroupKey } from "../demand.js";
import {
  type IsolatedChildPauseDiagnostic,
  isolationChildPauseDiagnostics,
} from "../diagnostics.js";
import type { LaunchPriority } from "../engine-admission.js";
import type { LaneStartFailure, LaneStartReason } from "../metrics.js";
import { REQUEST_BUS_WAIT_METHOD } from "../request-bus.js";
import {
  type createRpcBudget,
  IsolatedRpcError,
  type ReservedRpcSlot,
  type RpcBudget,
} from "../rpc.js";
import { ExtensionSandboxCapacityError } from "../sandbox.js";

export type ServingRole = "api" | "worker" | "gateway";
export type InvocationMode = "org" | "deployment" | "setupCheck";
export type DeviceWork = "exec" | DeviceControl;
export type ProcessKind = "serving" | "registration" | "setupCheck";
export type StartKind = "serving" | "control";

/** Host-only token. Copying the identifier never transfers lane authority. */
export interface DeviceExecPin {
  readonly invocation: string;
}

export interface WarmLaneTarget extends ServingGroupKey {
  count: number;
}

export interface ProcessIngress {
  budget: RpcBudget;
  requestBudget: RpcBudget;
}

export interface ProcessLease extends ProcessIngress {
  release(): void;
}

export interface PendingRemoval {
  remove(): Promise<void>;
  release(): void;
  delay: number;
  timer?: ReturnType<typeof setTimeout> | undefined;
  running: boolean;
}

export interface UploadWaiter {
  charge(): number;
  finish(error?: IsolatedRpcError): void;
}

export type StartBudget = {
  rate: number;
  budget: ReturnType<typeof createRpcBudget>;
  retryAt?: number | undefined;
};

export type QueueDeadline = { at: number; caller: boolean };

/** How long scale-up starts wait after the node budget refused one before they check again. */
export const NODE_BUDGET_RECHECK_MS = 1_000;

/** The guard's launch priority for a start reason: work waits on `demand`, not on warm-ups. */
export function launchPriority(reason: LaneStartReason): LaunchPriority {
  return reason === "prewarm" || reason === "cutover" ? "prewarm" : "demand";
}

export const REGISTRATION_WAIT_MS = 2_000;

/** Keep the previous standard replica ceiling for broker work on shared kernel services. */
export const SERVING_CALLBACKS_PER_EXTENSION = 32;
export const CONTROL_SERVICES_PER_LANE = 6;
export const CANCELLATION_GRACE_MS = 250;

/**
 * The broker methods of an HTTP route invocation that wait (for write credit or a socket
 * message, at most `HTTP_EXCHANGE_WAIT_MS` per call; plan task 3.2b).
 */
export const HTTP_WAIT_METHODS: ReadonlySet<string> = new Set([
  "broker.http.write",
  "broker.http.wait",
  "broker.http.ws.receive",
]);

/**
 * Every wait the RPC peer counts apart: an HTTP route's, and a call's wait for its next request
 * bus event (at most one per call with live request subscriptions, so at most
 * {@link ISOLATED_REQUEST_SUBSCRIPTIONS_PER_LANE} on a lane; #1519 P3.2).
 */
export const SERVING_WAIT_METHODS: ReadonlySet<string> = new Set([
  ...HTTP_WAIT_METHODS,
  "broker.net.receive",
  REQUEST_BUS_WAIT_METHOD,
]);
// Reference imported constant so callers and doc links stay coupled.
export const REQUEST_SUBSCRIPTIONS_PER_LANE = ISOLATED_REQUEST_SUBSCRIPTIONS_PER_LANE;

/**
 * Stream reads: each waits for remote bytes (a response body, an object, a model stream) and
 * holds no loop work meanwhile. They count against the extension's callback limit and rate but
 * take none of the principal's callback permits, so a principal's other callbacks never queue
 * behind its open streams (#1519).
 */
export const STREAM_READ_METHODS: ReadonlySet<string> = new Set([
  "broker.net.read",
  "broker.storage.read",
  "broker.models.read",
]);

/** The broker methods that take bytes beside their arguments (an `RpcByteChunk`). */
export const BINARY_BROKER_METHODS: ReadonlySet<string> = new Set([
  "broker.storage.write",
  "broker.net.chunk",
  "broker.net.send",
  // an isolated route's written response and binary socket messages (plan task 3.2b)
  "broker.http.write",
  "broker.http.ws.send",
  // a codec invocation's result chunks (plan task 3.2e)
  "broker.codec.write",
  "broker.target.chunk",
  // device access uploads and one-chunk request bodies (5.1e PR 2b)
  "broker.deviceAccess.write",
  "broker.deviceAccess.request",
  // a person's host service request body, one chunk at most (5.1e PR 4p)
  "broker.deviceAccess.hostRequest",
  // a route's panel request body, one chunk at most (5.1e PR 3b)
  "broker.deviceAccess.route.request",
]);

export const CRASH_HISTORY_MS = 120_000;
export const CLEANUP_RETRY_MS = 250;
export const MAX_CLEANUP_RETRY_MS = 15_000;

/**
 * The first pause before a lane starts again after the guard refused its launch at the launch
 * limit. Each next pause doubles up to {@link MAX_LAUNCH_RETRY_MS}, and each is drawn from ±50%
 * of its value, so lanes refused together do not return together.
 */
export const LAUNCH_RETRY_MS = 250;
export const MAX_LAUNCH_RETRY_MS = 2_000;

/** The pause before retry `retry` (0 first): 250 ms × 2^retry, at most 2 s, ±50% jitter. */
export function launchRetryPauseMs(retry: number, random: () => number = Math.random): number {
  const base = Math.min(MAX_LAUNCH_RETRY_MS, LAUNCH_RETRY_MS * 2 ** retry);
  return base * (0.5 + random());
}

/**
 * The guard refused a launch at its launch limit, which frees within seconds (a burst of lane
 * starts across replicas). A limit on sandboxes or memory frees only when sandboxes end: not this.
 */
export function isLaunchLimitRefusal(error: unknown): boolean {
  return error instanceof ExtensionSandboxCapacityError && error.kind === "launches";
}

export function reservedSlot(work: DeviceWork | undefined): ReservedRpcSlot | undefined {
  if (!work || work === "exec") return;
  return work === "cancel" ? "cancel" : "stop";
}

/**
 * A traced invocation's reply: publishes the child's pauses (bounded, diagnostics only) and returns
 * the value. A reply outside the shape the kernel asked for fails the call as malformed.
 */
export function pausedValue(reply: unknown, callId: string): unknown {
  const parsed = childPausedReplySchema.safeParse(reply);
  if (!parsed.success) throw new IsolatedRpcError("invalid");
  isolationChildPauseDiagnostics.publish({
    callId,
    ...parsed.data.childPause,
  } satisfies IsolatedChildPauseDiagnostic);
  return parsed.data.value;
}

/**
 * One warning per key per window: a crash loop restarts a lane after each backoff, and every start
 * fails the same way. The next warning carries how many were suppressed since the last one.
 */
export function warningWindow(
  windowMs: number,
  now: () => number = () => performance.now(),
): (key: string, warn: (suppressed: number) => void) => void {
  const windows = new Map<string, { until: number; suppressed: number }>();
  return (key, warn) => {
    const at = now();
    const window = windows.get(key);
    if (window && at < window.until) {
      window.suppressed++;
      return;
    }
    windows.set(key, { until: at + windowMs, suppressed: 0 });
    warn(window?.suppressed ?? 0);
  };
}

/** Why a lane start failed, for the start failure metric. */
export function startFailure(error: unknown, admission: AbortSignal): LaneStartFailure {
  if (error instanceof ExtensionSandboxCapacityError) return "engine_capacity";
  if (admission.aborted) return "cancelled";
  if (error instanceof IsolatedRpcError) {
    if (error.code === "deadline") return "timeout";
    if (error.code === "refused" || error.code === "invalid") return "refused";
    if (error.code === "closed") return "exited";
  }
  return "error";
}

export function envelope(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new IsolatedRpcError("invalid");
  }
  return value as Record<string, unknown>;
}

export async function waitForLane<T>(opening: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw new IsolatedRpcError("cancelled");
  let abort = () => {};
  const interrupted = new Promise<never>((_resolve, reject) => {
    abort = () => reject(new IsolatedRpcError("cancelled"));
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    return await Promise.race([opening, interrupted]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

/** The inventory's broker handler stage of a callback method (#1519 diagnostics only). */
export function handlerStage(method: string): "kv-handler" | "net-handler" | undefined {
  if (method.startsWith("broker.kv.")) return "kv-handler";
  if (method.startsWith("broker.net.")) return "net-handler";
  return undefined;
}
