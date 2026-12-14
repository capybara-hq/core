import { randomUUID } from "node:crypto";
import { Inject, Injectable, Module } from "@nestjs/common";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { type OutboxJob, OutboxService } from "../infra/outbox/outbox.service.js";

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

/** Independent of the provider and gateway. The authority writer already holds its locks. */
@Injectable()
export class ServiceNetworks {
  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(OutboxService) private readonly outbox: OutboxService,
  ) {}
  @Transactional({ propagation: "mandatory" })
  async invalidate(orgId: string, deviceId: string, _conversationId?: string): Promise<void> {
    const generation = randomUUID();
    const row = await this.kdb.db
      .updateTable("device_service_networks")
      .set({ generation, pending: true })
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("service", "=", BROWSER_SERVICE)
      .returning("device_id")
      .executeTakeFirst();
    if (row) await this.outbox.add(networkJob({ orgId, deviceId, generation }));
  }
}

@Module({ providers: [ServiceNetworks], exports: [ServiceNetworks] })
export class ServiceNetworksModule {}
