import { DeviceAccessError } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { type DeviceOwner, serverAllows } from "../devices/owner-consent.js";
import { storedMachineConsent } from "../dial-in/machine-consent.js";
import { assertDeviceSettled } from "../dial-in/settlement.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { runOutsideTransaction, TransactionHost } from "../infra/database/transaction-host.js";
import { PermissionAuthorityLock } from "../sandbox/permission-authority-lock.js";
import { PermissionConfigPublication } from "../sandbox/permission-config-publication.js";
/** Serialize service changes with settlement before examining any placement or binding. */
export async function lockHostDevice(
  db: KernelSchemaDb,
  authority: Pick<PermissionAuthorityLock, "acquire">,
  who: { orgId: string; deviceId: string },
) {
  await lockHostAuthority(db, authority, who);
  await assertDeviceSettled(db, who.orgId, who.deviceId);
}

// Closing a wait must remain possible when settlement blocks new work.
export async function lockHostAuthority(
  db: KernelSchemaDb,
  authority: Pick<PermissionAuthorityLock, "acquire">,
  who: { orgId: string; deviceId: string },
) {
  const { orgId, deviceId } = who;
  await db
    .selectFrom("devices")
    .select("id")
    .where("org_id", "=", orgId)
    .where("id", "=", deviceId)
    .forShare()
    .executeTakeFirstOrThrow();
  await authority.acquire({ orgId, deviceId }, { kind: "admit" });
  await db
    .selectFrom("device_machines")
    .select("id")
    .where("org_id", "=", orgId)
    .where("device_id", "=", deviceId)
    .orderBy("id")
    .forShare()
    .execute();
}
@Injectable()
export class HostServiceGate {
  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(TransactionHost) private readonly transactions: Pick<TransactionHost, "run">,
    @Inject(PermissionAuthorityLock)
    private readonly authority: Pick<PermissionAuthorityLock, "acquire">,
    @Inject(PermissionConfigPublication)
    private readonly publication: Pick<PermissionConfigPublication, "assertCurrent">,
  ) {}

  async admit<T>(
    who: DeviceOwner,
    service: string,
    digest: string,
    send: () => Promise<T>,
    validate?: () => Promise<void>,
    lockPolicy?: () => Promise<void>,
  ): Promise<T> {
    const { pending } = await runOutsideTransaction(() =>
      this.transactions.run(
        async () => {
          await lockPolicy?.();
          await lockHostDevice(this.kdb.db, this.authority, who);
          await this.publication.assertCurrent();
          if (!(await serverAllows(this.kdb.db, who, "service", service, digest)))
            throw new DeviceAccessError(
              "host_consent_missing",
              "This service is no longer approved.",
            );
          await validate?.();
          const sent = runOutsideTransaction(send);
          void sent.catch(() => {});
          return { pending: sent };
        },
        { propagation: "requires_new" },
      ),
    );
    return pending;
  }

  async consent(orgId: string, deviceId: string): Promise<boolean | null> {
    return (await storedMachineConsent(this.kdb.db, orgId, deviceId))?.hostServices ?? null;
  }
}
