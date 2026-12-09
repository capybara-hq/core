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

export const ISOLATED_PREFLIGHT_DIAGNOSTICS = "capybara.isolation.preflight";

/** A call's preflight: how long it held its org slot, or the refusal that ended it. */
export interface IsolatedPreflightDiagnostic {
  callId: string;
  startedAt: number;
  endedAt: number;
  outcome: "admitted" | "preflight_limit";
}

export const isolationPreflightDiagnostics = channel(ISOLATED_PREFLIGHT_DIAGNOSTICS);
