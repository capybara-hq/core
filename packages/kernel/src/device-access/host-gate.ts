import { Inject, Injectable } from "@nestjs/common";
import { runOutsideTransaction, TransactionHost } from "../infra/database/transaction-host.js";
import { PermissionAuthorityLock } from "../sandbox/permission-authority-lock.js";
import { PermissionConfigPublication } from "../sandbox/permission-config-publication.js";
import { PermissionFacts } from "../sandbox/permission-facts.js";

/** Why the host gate is closed for a device ({@link HostServiceGate.refusal}). */
export type HostGateRefusal = "outside_sandbox_off" | "reach_capped";

/**
 * The host gate (local agents spec, call 1): a host service runs on the whole machine, outside the
 * device sandbox, so it is admitted only where
 * - the platform's and the org's project reach caps (#1194) are both `machine` (`reach_capped`
 *   otherwise; the owner's own sandboxed read reach on the machine is not part of the gate), and
 * - running outside the sandbox is allowed for the device: the platform and org ceilings and the
 *   provider's support (the owner's own setting on the machine) all allow it
 *   (`box.outsideSandbox` of the effective device sandbox; `outside_sandbox_off` otherwise).
 * Read live on every admission (PG, no cache), under the shared permission authority locks of
 * the device ({@link admit}): a ceiling writer narrowing a cap holds its level's lock exclusively
 * while it marks the running host services owed (`PermissionCeilingWrites.publishLocked`), so an
 * admission either waits that write out and sees the narrowed cap, or is dispatched before the
 * writer marks the placement the admission's start wrote first.
 */
@Injectable()
export class HostServiceGate {
  constructor(
    @Inject(PermissionFacts)
    private readonly facts: Pick<PermissionFacts, "deviceSandboxFacts">,
    @Inject(TransactionHost) private readonly transactions: Pick<TransactionHost, "run">,
    @Inject(PermissionAuthorityLock)
    private readonly authority: Pick<PermissionAuthorityLock, "acquire">,
    @Inject(PermissionConfigPublication)
    private readonly publication: Pick<PermissionConfigPublication, "assertCurrent">,
  ) {}

  /** Null when host services may run on the device now; otherwise why not. */
  async refusal(orgId: string, deviceId: string): Promise<HostGateRefusal | null> {
    const { box } = await this.facts.deviceSandboxFacts(orgId, deviceId);
    // `box.projectReach` is the narrower of the platform and org caps, absent at `machine`
    if (box.projectReach !== undefined) return "reach_capped";
    return box.outsideSandbox ? null : "outside_sandbox_off";
  }

  /**
   * Admits one call to the machine's host services: in a short transaction of its own that holds
   * the shared authority locks of the device (platform, org, device) and checks this replica runs
   * the published permission config, reads {@link refusal} and, when the gate is open, dispatches
   * `send` before the locks are released (the PG transaction is never carried into the provider);
   * its outcome is awaited after. A closed gate calls `onClosed` (which throws) instead.
   */
  async admit<T>(
    orgId: string,
    deviceId: string,
    onClosed: (why: HostGateRefusal) => never,
    send: () => Promise<T>,
  ): Promise<T> {
    const { pending } = await runOutsideTransaction(() =>
      this.transactions.run(
        async () => {
          await this.authority.acquire({ orgId, deviceId }, { kind: "admit" });
          await this.publication.assertCurrent();
          const closed = await this.refusal(orgId, deviceId);
          if (closed !== null) onClosed(closed);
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
   * Whether the gate is open as far as known now, for display (`personalDevices`): true when
   * open; false when a ceiling of the platform, the org or the device keeps it shut (a project
   * reach cap included: it sets the outside-sandbox layer), or the machine's known setting does;
   * null while the provider's support (the machine owner's setting) is not known yet: it is read
   * once the device has run.
   */
  async known(orgId: string, deviceId: string): Promise<boolean | null> {
    const facts = await this.facts.deviceSandboxFacts(orgId, deviceId);
    if (facts.box.outsideSandbox) return true;
    const layer = facts.box.layer.outsideSandbox;
    if (layer === "platform" || layer === "org" || layer === "device") return false;
    return facts.support === null ? null : false;
  }
}
