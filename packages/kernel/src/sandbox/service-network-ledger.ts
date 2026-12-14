import { randomUUID } from "node:crypto";
import { parseServiceNetworkAck } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import { rememberIssued } from "./service-network-access.js";
import { type NetworkRow, type Replacement, unavailable } from "./service-network-snapshot.js";
import { NETWORK_JOB_MS, NETWORK_RENEW_AHEAD_MS } from "./service-network-timing.js";
import { BROWSER_SERVICE, networkJob, type ServiceNetworkJob } from "./service-networks.js";

export type Target = { orgId: string; deviceId: string };
export type Owner = Target & { accountId: string };

@Injectable()
export class NetworkLedger {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(OutboxService) private readonly outbox: OutboxService,
  ) {}

  @Transactional({ propagation: "mandatory" })
  async locked({ orgId, deviceId }: Target) {
    return this.db
      .selectFrom("device_service_networks")
      .selectAll()
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("service", "=", BROWSER_SERVICE)
      .forUpdate()
      .executeTakeFirst();
  }

  /** Commit the next full intent and a crash backstop together. A new revision supersedes
   * the previous one even if its receipt was lost. The caller holds the device row. */
  @Transactional({ propagation: "mandatory" })
  async stage({ orgId, deviceId, accountId }: Owner, replacement: Replacement) {
    const { snapshot, scopes, machineId, provenance } = replacement;
    const generation = randomUUID();
    const values = {
      generation,
      machine_id: machineId,
      epoch: snapshot.epoch,
      revision: snapshot.revision,
      expires_at: new Date(snapshot.expiresAt),
      pending: true,
      provenance,
      scopes: JSON.stringify(scopes),
    };
    const row = await this.db
      .insertInto("device_service_networks")
      .values({
        org_id: orgId,
        device_id: deviceId,
        service: BROWSER_SERVICE,
        account_id: accountId,
        ...values,
      })
      .onConflict((c) =>
        c
          .columns(["org_id", "device_id", "service"])
          .doUpdateSet(values)
          .where("device_service_networks.revision", "=", String(snapshot.revision - 1))
          .where("device_service_networks.account_id", "=", accountId),
      )
      .returningAll()
      .executeTakeFirstOrThrow();
    await this.outbox.add(
      networkJob({ orgId, deviceId, generation }, new Date(Date.now() + NETWORK_JOB_MS)),
    );
    return row;
  }

  @Transactional({ propagation: "mandatory" })
  async issued(row: NetworkRow) {
    await rememberIssued(this.db.db, this.outbox, row);
  }

  @Transactional({ propagation: "mandatory" })
  async ack(row: NetworkRow, value: unknown) {
    parseServiceNetworkAck(value, {
      service: row.service,
      epoch: row.epoch,
      revision: Number(row.revision),
    });
    if (row.expires_at.getTime() <= Date.now()) throw unavailable();
    const generation = randomUUID();
    const updated = await this.db
      .updateTable("device_service_networks")
      .set({ generation, pending: false })
      .where("org_id", "=", row.org_id)
      .where("device_id", "=", row.device_id)
      .where("service", "=", BROWSER_SERVICE)
      .where("machine_id", "=", row.machine_id)
      .where("epoch", "=", row.epoch)
      .where("revision", "=", row.revision)
      .where("generation", "=", row.generation)
      .where("pending", "=", true)
      .returning("device_id")
      .executeTakeFirst();
    if (!updated) throw unavailable();
    if (row.scopes.length)
      await this.outbox.add(
        networkJob(
          { orgId: row.org_id, deviceId: row.device_id, generation },
          new Date(row.expires_at.getTime() - NETWORK_RENEW_AHEAD_MS),
        ),
      );
  }

  /** No live handle, no implicit settlement. Only the current job can owe another attempt. */
  @Transactional({ propagation: "requires_new" })
  async defer(job: ServiceNetworkJob) {
    const row = await this.locked(job);
    if (!row || row.generation !== job.generation) return;
    const generation = randomUUID();
    await this.db
      .updateTable("device_service_networks")
      .set({ generation, pending: true })
      .where("org_id", "=", job.orgId)
      .where("device_id", "=", job.deviceId)
      .where("generation", "=", job.generation)
      .execute();
    await this.outbox.add(networkJob({ ...job, generation }, new Date(Date.now() + 15000)));
  }
}
