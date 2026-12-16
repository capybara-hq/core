import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import type { OutboxJob, OutboxService } from "../infra/outbox/outbox.service.js";
export const BROWSER_SERVICE = "browser.browser";
export interface ServiceNetworkJob {
  orgId: string;
  deviceId: string;
  generation: string;
}
export function networkJob(data: ServiceNetworkJob, runAt?: Date): OutboxJob<ServiceNetworkJob> {
  return {
    queue: "cap-kernel-maintenance",
    name: "service-network",
    orgId: data.orgId,
    jobId: `service-network-${data.generation}`,
    data,
    ...(runAt && { runAt }),
  };
}

/** The authority writer owns the transaction. No lease exists before first ensure. */
export async function invalidateServiceNetwork(
  db: KernelSchemaDb,
  outbox: Pick<OutboxService, "add">,
  orgId: string,
  deviceId: string,
) {
  const generation = randomUUID();
  const row = await db
    .updateTable("device_service_networks")
    .set({ generation, pending: true })
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .where("service", "=", BROWSER_SERVICE)
    .where(
      sql<boolean>`(pending OR jsonb_array_length(scopes)>0 OR jsonb_array_length(confirmed)>0)`,
    )
    .returning("device_id")
    .executeTakeFirst();
  if (row) await outbox.add(networkJob({ orgId, deviceId, generation }));
}

export interface NetworkApplyJob {
  orgId: string;
  deviceId: string;
  level: "platform" | "org";
  epoch: number;
}

/** A wake-up only. The worker reads current policy, even on replay. */
export function networkApplyJob(data: NetworkApplyJob): OutboxJob<NetworkApplyJob> {
  return {
    queue: "cap-kernel-maintenance",
    name: "sandbox-network-apply",
    orgId: data.orgId,
    jobId: `sandbox-network-apply-${data.level}-${data.epoch}-${data.deviceId}`,
    data,
  };
}
