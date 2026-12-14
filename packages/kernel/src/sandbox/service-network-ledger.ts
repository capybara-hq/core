import { randomUUID } from "node:crypto";
import { parseServiceNetworkAck } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import { rememberIssued } from "./service-network-access.js";
import {
  NETWORK_IDLE_MS,
  type NetworkRow,
  type Replacement,
  unavailable,
} from "./service-network-snapshot.js";
import { NETWORK_JOB_MS, NETWORK_RENEW_AHEAD_MS } from "./service-network-timing.js";
import { BROWSER_SERVICE, networkJob, type ServiceNetworkJob } from "./service-networks.js";

export type Target = { orgId: string; deviceId: string };
export type Owner = Target & { accountId: string };

function urgent(scopes: NetworkRow["scopes"], now: number) {
  return scopes.some(
    (s) =>
      s.idleExpiresAt <= now + NETWORK_RENEW_AHEAD_MS &&
      s.lastUsedAt + NETWORK_IDLE_MS > s.idleExpiresAt,
  );
}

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
        attempts: 1,
      })
      .onConflict((c) =>
        c
          .columns(["org_id", "device_id", "service"])
          .doUpdateSet({ ...values, attempts: sql<number>`device_service_networks.attempts + 1` })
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
      .set({
        generation,
        pending: false,
        attempts: 0,
        confirmed_until: row.expires_at,
        confirmed: JSON.stringify(
          row.scopes.map(({ scopeId, conversationId, idleExpiresAt }) => ({
            scopeId,
            conversationId,
            idleExpiresAt,
          })),
        ),
      })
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
          urgent(row.scopes, Date.now())
            ? undefined
            : new Date(row.expires_at.getTime() - NETWORK_RENEW_AHEAD_MS),
        ),
      );
  }

  /** Only trusted dispatch or verified viewer input counts. Keep the issued deadline immutable until replacement. */
  @Transactional({ propagation: "mandatory" })
  async touch(row: NetworkRow, scopeId: string) {
    const now = Date.now();
    const confirmed = row.confirmed.find((s) => s.scopeId === scopeId);
    if (!confirmed || confirmed.idleExpiresAt <= now) throw unavailable();
    const scopes = row.scopes.map((s) =>
      s.scopeId === scopeId ? { ...s, lastUsedAt: Math.max(s.lastUsedAt, now) } : s,
    );
    // Fence the delayed renewal once. An in-flight replacement keeps its generation
    // and its receipt schedules immediate catch-up if activity raced publication.
    const expedite = !row.pending && urgent(scopes, now);
    const generation = expedite ? randomUUID() : row.generation;
    await this.db
      .updateTable("device_service_networks")
      .set({ scopes: JSON.stringify(scopes), generation, pending: row.pending || expedite })
      .where("org_id", "=", row.org_id)
      .where("device_id", "=", row.device_id)
      .where("service", "=", BROWSER_SERVICE)
      .where("generation", "=", row.generation)
      .execute();
    if (expedite)
      await this.outbox.add(networkJob({ orgId: row.org_id, deviceId: row.device_id, generation }));
  }

  /** No live handle, no implicit settlement. Only the current job can owe another attempt. */
  @Transactional({ propagation: "requires_new" })
  async defer(job: ServiceNetworkJob) {
    const row = await this.locked(job);
    if (!row || row.generation !== job.generation) return;
    const generation = randomUUID();
    const now = Date.now();
    const stopAt = Math.max(row.expires_at.getTime(), row.confirmed_until?.getTime() ?? 0) + 5000;
    const expired = now >= stopAt;
    const delay = Math.min(30_000, 5000 * 2 ** Math.min(row.attempts, 3));
    await this.db
      .updateTable("device_service_networks")
      .set(
        expired
          ? {
              generation,
              pending: false,
              scopes: "[]",
              confirmed: "[]",
              confirmed_until: null,
              attempts: 0,
              provenance: "",
            }
          : { generation, pending: true, attempts: row.attempts + 1 },
      )
      .where("org_id", "=", job.orgId)
      .where("device_id", "=", job.deviceId)
      .where("service", "=", BROWSER_SERVICE)
      .where("generation", "=", job.generation)
      .execute();
    if (!expired)
      await this.outbox.add(
        networkJob({ ...job, generation }, new Date(Math.min(now + delay, stopAt))),
      );
  }
}
