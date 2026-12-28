import {
  type ArmReport,
  type IsolationLoadReport,
  MIN_PRE_HEAVY,
  type ModelSummary,
  STEP_BUDGETS,
} from "./types.js";

export const ms = (value: number | null | undefined): string =>
  value === null || value === undefined ? "n/a" : `${value.toFixed(2)} ms`;

export const ratio = (value: number | null | undefined): string =>
  value === null || value === undefined ? "n/a" : `${(value * 100).toFixed(2)}%`;

export const mib = (bytes: number): string => `${(bytes / 1024 / 1024).toFixed(0)} MiB`;

export function reasons(byReason: Record<string, number>): string {
  return Object.entries(byReason)
    .map(([reason, count]) => `${reason}: ${count}`)
    .join(", ");
}

export function modelBasis(arm: ArmReport): ModelSummary {
  return arm.modelWindows?.preHeavy ?? arm.model;
}

export function appliesToStep(
  id: string,
  phase: "steady" | "burst",
  load: IsolationLoadReport["load"],
): boolean {
  if (!STEP_BUDGETS.has(id)) return false;
  const offered = phase === "burst" ? (load?.burstOffered ?? load?.offered) : load?.offered;
  if (id.startsWith("model-")) return offered?.modelStreams !== 0;
  if (id.startsWith("warm-")) return offered?.toolInvocationsPerSecond !== 0;
  if (id === "cold-p95" || id === "cold-p99") return load?.cold?.bursts !== 0;
  return true;
}

export function shortWindow(arm: ArmReport): string | undefined {
  const window = arm.modelWindows?.preHeavy;
  if (!window) return `Missing pre-heavy model window in the ${arm.kind} arm`;
  const count = Math.min(window.firstDelta.count, window.deltasPerSecond.count);
  if (count < MIN_PRE_HEAVY)
    return `Too few pre-heavy model samples in the ${arm.kind} arm (${count} of ${MIN_PRE_HEAVY} required)`;
}
