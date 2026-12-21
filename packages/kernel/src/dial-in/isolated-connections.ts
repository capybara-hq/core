import type { DeviceRef, DeviceReport, DialInHandler } from "@capybara-hq/plugin-sdk";
import type { DeviceBinding } from "../extensions/isolated/codecs/device-controls.js";
import { IsolatedRpcError } from "../extensions/isolated/rpc-frame.js";
/** The registry only exposes a refusing facade. Only the gateway can supply a live machine. */
export interface CallbackConnection {
  protocol: string;
  orgId: string;
  deviceId: string;
  maxFrameBytes: number;
  connection: NonNullable<DeviceBinding["connection"]>;
  signal: AbortSignal;
  ready(): boolean;
  pendingConsent(): boolean;
  deferReport(): void;
  ownsLease(): Promise<boolean>;
  current(): Promise<boolean>;
  released(): Promise<boolean>;
  fence(uncertain: boolean): void;
}
export interface ConnectedCallbacks {
  handler: DialInHandler;
  refreshReport(): Promise<void>;
  pauseGeneration(): number;
  paused(): boolean;
  resume(): Promise<void>;
  confirm(): Promise<boolean>;
}
export const isolatedConnections = new WeakMap<
  object,
  (input: CallbackConnection) => Promise<ConnectedCallbacks>
>();

export interface ConnectionReport {
  readonly provider: "device-local";
  readonly method: "report";
  readonly revision: string;
  readonly socket: CallbackConnection;
  readonly callbackSignal: AbortSignal;
  confirm(): Promise<boolean>;
  canCommit(): Promise<boolean | "reconfirm">;
  read(ref: DeviceRef, signal: AbortSignal): Promise<DeviceReport>;
}
const reports = new WeakMap<object, ConnectionReport>();
export async function refreshConnectionReport(
  refresh: (ticket: object) => Promise<void>,
  report: ConnectionReport,
) {
  const ticket = {};
  reports.set(ticket, report);
  try {
    await refresh(ticket);
  } finally {
    reports.delete(ticket);
  }
}
export function takeConnectionReport(ticket: object) {
  const report = reports.get(ticket);
  reports.delete(ticket);
  if (!report || report.socket.signal.aborted) throw new IsolatedRpcError("refused");
  return report;
}
