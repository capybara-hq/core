import { channel } from "node:diagnostics_channel";
import type { ChildLaneTiming } from "./child-load-diagnostics.js";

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

export const ISOLATED_CHILD_LOAD_DIAGNOSTICS = "capybara.isolation.childLoad";

export interface IsolatedChildLoadDiagnostic extends ChildLaneTiming {
  laneId: string;
  at: number;
}

export const isolationChildLoadDiagnostics = channel(ISOLATED_CHILD_LOAD_DIAGNOSTICS);
