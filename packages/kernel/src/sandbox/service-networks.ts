import { randomUUID } from "node:crypto";
import type { ServiceNetworkAccess } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable, Module } from "@nestjs/common";
import { sql } from "kysely";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { type OutboxJob, OutboxService } from "../infra/outbox/outbox.service.js";
import {
  type AccessMinute,
  type AuthenticatedMachine,
  prune,
  publishMinute,
  recordAccess,
} from "./service-network-access.js";
import type { Target } from "./service-network-ledger.js";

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
  @Transactional({ propagation: "requires_new" })
  async access(who: AuthenticatedMachine, access: ServiceNetworkAccess): Promise<boolean> {
    return recordAccess(this.kdb.db, this.outbox, who, access);
  }

  @Transactional()
  async flushAccessMinute(data: AccessMinute) {
    await publishMinute(this.kdb.db, data);
  }

  @Transactional()
  async pruneHistory(data: Target) {
    await prune(this.kdb.db, data);
  }

  @Transactional({ propagation: "mandatory" })
  async invalidate(orgId: string, deviceId: string, _conversationId?: string): Promise<void> {
    const generation = randomUUID();
    const row = await this.kdb.db
      .updateTable("device_service_networks")
      .set({ generation, pending: true })
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("service", "=", BROWSER_SERVICE)
      .where(
        sql<boolean>`pending OR jsonb_array_length(scopes)>0 OR jsonb_array_length(confirmed)>0`,
      )
      .returning("device_id")
      .executeTakeFirst();
    if (row) await this.outbox.add(networkJob({ orgId, deviceId, generation }));
  }
}

@Module({ providers: [ServiceNetworks], exports: [ServiceNetworks] })
export class ServiceNetworksModule {}
