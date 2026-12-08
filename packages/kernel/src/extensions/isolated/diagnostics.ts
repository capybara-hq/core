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
