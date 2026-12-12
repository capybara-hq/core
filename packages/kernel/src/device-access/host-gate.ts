import { type ConsentState, DeviceAccessError } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { storedMachineConsent } from "../dial-in/machine-consent.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { runOutsideTransaction, TransactionHost } from "../infra/database/transaction-host.js";
import { PermissionAuthorityLock } from "../sandbox/permission-authority-lock.js";
import { PermissionConfigPublication } from "../sandbox/permission-config-publication.js";

export interface HostRetryEnrollment {
  machineId: string;
  epoch: string;
}

/**
 * The host gate (device model simplification design §6.2): a host service runs on the whole
 * machine, outside the device sandbox, with its owner's rights, so only the machine's owner opens
 * it. The kernel refuses a host service call at once when the consent the machine last reported
 * has `hostServices: "never"` (the owner chose not to be asked); otherwise the machine decides
 * (`on`: the service's own approval, `off`: it asks its owner in a dialog), and its refusal comes
 * back from the provider. No platform or org setting (ceilings, project reach, outside-sandbox)
 * reaches it. The stored consent is read live on every admission (PG, no cache), under the shared
 * permission authority locks of the device ({@link admit}): a consent report holds the device's
 * lock exclusively while it records the report and owes the stops it withdraws
 * (`MachineConsents.record`), so an admission either waits that report out and sees it, or is
 * dispatched before the report marks the placement the admission's start wrote first.
 */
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

  /**
   * `never` when the machine's owner refused host services on it (the last consent report), null
   * when the machine decides each start.
   */
  async refusal(orgId: string, deviceId: string): Promise<"never" | null> {
    return (await this.consent(orgId, deviceId)) === "never" ? "never" : null;
  }

  /**
   * Admits one call to the machine's host services: in a short transaction of its own that holds
   * the shared authority locks of the device (platform, org, device) and checks this replica runs
   * the published permission config, reads {@link refusal} and, when the gate is open, dispatches
   * `send` before the locks are released (the PG transaction is never carried into the provider);
   * its outcome is awaited after. A closed gate calls `onClosed` (which throws) instead, and the
   * provider is never called.
   */
  async admit<T>(
    orgId: string,
    deviceId: string,
    onClosed: (why: "never") => never,
    send: () => Promise<T>,
    enrollment?: HostRetryEnrollment,
  ): Promise<T> {
    const { pending } = await runOutsideTransaction(() =>
      this.transactions.run(
        async () => {
          await this.authority.acquire({ orgId, deviceId }, { kind: "admit" });
          await this.publication.assertCurrent();
          const closed = await this.refusal(orgId, deviceId);
          if (closed !== null) onClosed(closed);
          if (enrollment !== undefined) {
            const current = await this.kdb.db
              .selectFrom("device_machines")
              .select("keys_revision")
              .where("org_id", "=", orgId)
              .where("device_id", "=", deviceId)
              .where("id", "=", enrollment.machineId)
              .where("revoked_at", "is", null)
              .executeTakeFirst();
            if (current?.keys_revision?.epoch !== enrollment.epoch)
              throw new DeviceAccessError(
                "signature_unavailable",
                "The device's signing enrollment changed.",
              );
          }
          const sent = runOutsideTransaction(send);
          void sent.catch(() => {});
          return { pending: sent };
        },
        { propagation: "requires_new" },
      ),
    );
    return pending;
  }

  /**
   * The machine owner's host services switch as last reported (`on`, `off` or `never`), for
   * display (`personalDevices`); null while the machine has not reported its consent.
   */
  async consent(orgId: string, deviceId: string): Promise<ConsentState | null> {
    return (await storedMachineConsent(this.kdb.db, orgId, deviceId))?.hostServices ?? null;
  }
}
