import { channel } from "node:diagnostics_channel";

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

export interface IsolatedPgAcquireDiagnostic {
  laneId: string;
  at: number;
  samples: readonly number[];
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
}

export const isolationPreflightDiagnostics = channel(ISOLATED_PREFLIGHT_DIAGNOSTICS);

/** A pending preflight trace, or undefined without a subscriber or a diagnostic call id. */
export function tracePreflight(
  callId: string | undefined,
): Pick<IsolatedPreflightDiagnostic, "callId" | "startedAt" | "grantMs"> | undefined {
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
