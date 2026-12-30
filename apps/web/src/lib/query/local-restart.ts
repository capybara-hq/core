import { apiFetch } from "../api";
import type { Device } from "../devices";
import { defineQuery } from "./define";
import { keys } from "./keys";
import { hasOldWork, type Machine } from "./owner";

export const restartService = "local-agents.agents";
export function restartBinding(device: Device, machine?: Machine) {
  if (
    !machine ||
    !device.available ||
    device.loggedOut ||
    device.provider?.id !== "device-local" ||
    device.machine?.os !== "darwin" ||
    device.machine.id !== machine.machineId ||
    !device.machine.name.trim() ||
    !machine.ceiling?.hostServices ||
    machine.pending ||
    hasOldWork(machine)
  )
    return;
  const grant = machine.consents.find(
    (c) => c.kind === "service" && c.service === restartService && !c.revokedAt,
  );
  if (!grant) return;
  return JSON.stringify([
    machine.machineId,
    machine.ceiling.epoch,
    machine.ceiling.revision,
    grant.id,
    grant.revision,
  ]);
}

type Snapshot = { snapshotId: string; expiresAt: number };
export type RestartStatus =
  | { state: "none" | "unresolved" | "delivering" | "finishing" }
  | { state: "eligible"; count: number }
  | (Snapshot & { state: "preparing" | "preparationRecorded" })
  | (Snapshot & { state: "awaitingObservation" | "observationNeeded" | "observationRecorded" });
export type RestartReview = {
  reviewId: string;
  deadline: number;
  deviceId: string;
  deviceName: string;
  service: string;
  conversations: readonly { id: string; title: string | null }[];
};
type Check = Snapshot & { state: "ready" | "tooLate"; checkedAt: number };
const endpoint = (org: string, id: string) =>
  `/api/v1/orgs/${encodeURIComponent(org)}/devices/${encodeURIComponent(id)}/local-restart`;

export const restartStatusQuery = (org: string, id: string, accountId: string, binding: string) =>
  defineQuery({
    key: keys.org(org).deviceRestart(id, accountId, binding),
    freshness: "live",
    fn: ({ signal }) => apiFetch<RestartStatus>(endpoint(org, id), { signal }),
  });

export function restartActions(org: string, id: string, signal: AbortSignal) {
  const post = <T>(action: string, body: object) =>
    apiFetch<T>(`${endpoint(org, id)}/${action}`, {
      signal,
      method: "POST",
      body: JSON.stringify(body),
    });
  return {
    prepare: () => post<{ state: "preparing"; snapshotId: string }>("prepare", {}),
    recheck: (snapshotId: string, phase: "prepare" | "observe") =>
      post<void>("recheck", { snapshotId, phase }),
    check: (snapshotId: string) => post<Check>("check", { snapshotId }),
    abandon: (snapshotId: string) => post<void>("abandon", { snapshotId, acknowledged: true }),
    review: () => post<RestartReview>("review", {}),
    confirm: (reviewId: string) => post<{ state: "confirming" }>("confirm", { reviewId }),
    cancel: (reviewId: string) => post<void>("cancel", { reviewId }),
  };
}
