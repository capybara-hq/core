import type { ServiceNetworkAccess } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable, Module } from "@nestjs/common";

import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import {
  type AccessMinute,
  type AuthenticatedMachine,
  prune,
  publishMinute,
  recordAccess,
} from "./service-network-access.js";
import { invalidateServiceNetwork } from "./service-network-jobs.js";
import type { Target } from "./service-network-ledger.js";

export { BROWSER_SERVICE, networkJob, type ServiceNetworkJob } from "./service-network-jobs.js";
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
    await invalidateServiceNetwork(this.kdb.db, this.outbox, orgId, deviceId);
  }
}

@Module({ providers: [ServiceNetworks], exports: [ServiceNetworks] })
export class ServiceNetworksModule {}
