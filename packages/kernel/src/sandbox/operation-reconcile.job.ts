import { parseOpResult } from "@capybara-hq/plugin-sdk/device-protocol";
import { Inject, Injectable, Optional } from "@nestjs/common";
import { NoResultError } from "kysely";
import { BackgroundTaskStopper } from "../background/stop.js";
import { BackgroundTaskStore } from "../background/store.js";
import { EventLog } from "../conversations/event-log.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { LockService } from "../infra/lock/lock.service.js";
import { LockedInterval } from "../infra/schedule/locked-interval.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import {
  type DeviceCallAuthority,
  operationReconcileAuthority,
  WORKER_AUTHORITY,
} from "./device-call-authority.js";
import { SandboxLeases } from "./leases.js";
import { type OperationIntent, SandboxOperationIntents } from "./operation-intents.js";
import { killTag } from "./operation-revoke.js";
import { ProviderEmergencyStop } from "./provider-emergency-stop.js";
import { type DeviceProviderEntry, DeviceProviders } from "./providers.js";

/** A repair job can inspect or stop the original work. It has no dispatch path. */
@Injectable()
export class SandboxOperationReconcileJob {
  constructor(
    @Inject(SandboxOperationIntents) private readonly intents: SandboxOperationIntents,
    @Inject(DeviceProviders)
    private readonly providers: Pick<DeviceProviders, "forDevice"> &
      Partial<Pick<DeviceProviders, "bound" | "isolatedLocal">>,
    @Inject(BackgroundTaskStore)
    private readonly tasks: Pick<BackgroundTaskStore, "byOperation" | "settleOwedCancel">,
    @Inject(BackgroundTaskStopper)
    private readonly stopper: Pick<BackgroundTaskStopper, "settleStopped">,
    @Inject(SandboxLeases)
    private readonly leases: Pick<SandboxLeases, "holderLive"> &
      Partial<Pick<SandboxLeases, "tryShared">>,
    @Optional() @Inject(EventLog) private readonly events?: Pick<EventLog, "publishChanged">,
    @Optional() @Inject(ProviderEmergencyStop) private readonly emergency?: ProviderEmergencyStop,
    @Optional() @Inject(KernelDb) private readonly db?: KernelDb,
    @Optional()
    @Inject(KERNEL_LOGGER)
    private readonly log?: Pick<KernelLogger, "warn">,
  ) {}
  private async lookup(id: string) {
    try {
      return await this.intents.read(id);
    } catch (error) {
      if (error instanceof NoResultError) return undefined;
      throw error;
    }
  }
  private async original(row: OperationIntent) {
    const entry = this.providers.forDevice(row.provider);
    // Identity is the registered v2 plugin. A package upgrade does not change its tags.
    if (!entry || entry.plugin !== row.provider || row.legacy)
      throw new Error("The original provider is unavailable");
    return { entry, provider: entry.impl, handle: await this.intents.originalHandle(row) };
  }
  /**
   * Runs one call on `entry`'s provider. The isolated device-local point has no lease-free
   * binding: the call binds it to a shared lease held for this one call, with `authority`. That
   * lease ignores the command cap, so running commands never hold it back; an exclusive holder (a
   * destroy, which ends the commands itself) does, and the call is retried. An owed stop runs as
   * the kernel's worker (`kill` is a worker method); a status read as the operation's owner
   * ({@link operationReconcileAuthority}), never as the worker, because a read discloses.
   */
  private async onDevice<T>(
    row: OperationIntent,
    entry: DeviceProviderEntry,
    authority: () => Promise<DeviceCallAuthority | null>,
    call: (provider: DeviceProviderEntry["impl"]) => Promise<T>,
  ): Promise<T> {
    if (!this.providers.isolatedLocal?.(entry)) return call(entry.impl);
    const granted = await authority();
    if (!granted) throw new Error("The operation no longer authorizes this call");
    const lease = await this.leases.tryShared?.(row.device_id, Number.MAX_SAFE_INTEGER);
    if (!lease || !this.providers.bound) throw new Error("The device is busy");
    try {
      const bound = this.providers.bound(entry, {
        deviceId: row.device_id,
        lease,
        authority: granted,
      });
      return await call(bound.impl);
    } finally {
      await lease.release();
    }
  }
  async reconcile(id: string, orgId?: string) {
    const row = await this.lookup(id);
    if (!row || (orgId !== undefined && orgId !== row.org_id)) return;
    await this.intents.expirePayload(id, row.org_id);
    if (row.legacy) return;
    if (row.state === "revoked") return this.revoke(id, row.revoke_attempt, row.org_id);
    if (row.state !== "started-or-unknown" && row.state !== "dispatching") return;
    try {
      if (
        row.state === "dispatching" &&
        (await this.leases.holderLive(row.device_id, row.holder_token))
      )
        return this.intents.defer(row, false);
      if (row.method === "writeFile" || row.retain_until.getTime() <= Date.now())
        return this.intents.abandon(row);
      const { entry, handle } = await this.original(row);
      const status = parseOpResult(
        "backgroundStatus",
        await this.onDevice(
          row,
          entry,
          async () =>
            this.db
              ? operationReconcileAuthority(this.db, {
                  orgId: row.org_id,
                  deviceId: row.device_id,
                  operationId: row.operation_id,
                  accountId: row.account_id,
                  conversationId: row.conversation_id,
                  tag: row.tag,
                })
              : null,
          (p) => p.backgroundStatus(handle, { tag: row.tag }, AbortSignal.timeout(30000)),
        ),
      );
      await this.intents.verifyReply(row);
      if (
        status.state === "unknown" ||
        status.state === "too_old" ||
        (status.state === "exited" && status.exitCode == null)
      ) {
        // A request still in transit may start before its tombstone arrives.
        await this.intents.abandon(row);
      } else if (row.method === "background") {
        // Status carries no start time. Keep the reservation time and never invent a receipt.
        await this.intents.acknowledgeBackground(row, null);
      } else if (status.state === "running") {
        await this.intents.defer(row, false);
      } else {
        const { state: _, ...exit } = status;
        await this.intents.settle(row, {
          ...exit,
          timedOut: false,
          stdout: "",
          stderr: "",
          truncated: true,
        });
      }
    } catch {
      await this.intents.defer(row, false);
      return;
    }
    if (row.method === "background" && row.conversation_id)
      await this.events?.publishChanged(row.conversation_id, "background");
  }
  async revoke(id: string, attempt?: number, orgId?: string) {
    let row = await this.lookup(id);
    if (!row || (orgId !== undefined && row.org_id !== orgId)) return;
    if (row.method === "background" && row.state !== "revoked") {
      if (!(await this.intents.adoptOwedStop(row))) return;
      row = await this.intents.read(id);
    }
    if (row.state !== "revoked" || row.revoke_acknowledged || row.owner_acknowledged_uncertain)
      return;
    if (attempt !== undefined && attempt !== row.revoke_attempt && !row.legacy) return;
    // Enrolled legacy work is settled only by the authenticated upgrade handshake.
    if (row.legacy && (await this.intents.legacyEnrollment(row))) return;
    if (!row.legacy && row.method === "writeFile") {
      await this.intents.acknowledgeRevocation(row);
      return;
    }
    const original = row;
    try {
      const finish = async (destroyed: boolean) => {
        if (original.method !== "background") return;
        const task = await this.tasks.byOperation(id);
        if (!task) return;
        if (
          task.orgId !== original.org_id ||
          task.deviceId !== original.device_id ||
          (!original.legacy &&
            (task.instanceId !== original.instance_id ||
              task.instanceGeneration !== String(original.instance_created_at?.getTime()) ||
              task.taskTag !== original.tag))
        )
          throw new Error("The task no longer matches the stopped command");
        await this.stopper.settleStopped(task, destroyed);
        await this.tasks.settleOwedCancel(task.id);
      };
      const destroyed = await this.intents.confirmedDestruction(original);
      if (!destroyed) {
        // A tombstone on an unseen legacy ID says nothing about the old process.
        if (original.legacy) return;
        if (await this.emergency?.recover(original, () => finish(false))) return;
        const { entry, handle } = await this.original(original);
        await this.onDevice(
          original,
          entry,
          async () => WORKER_AUTHORITY,
          (p) => killTag(p, handle, original.tag, AbortSignal.timeout(30000)),
        );
        await this.intents.verifyReply(original);
      }
      await this.intents.acknowledgeRevocation(
        original,
        destroyed ? undefined : "stopped",
        () => finish(destroyed),
        destroyed ? () => this.intents.retireDestroyed(original) : undefined,
      );
    } catch (error) {
      // Names only: a provider's message can carry command output.
      this.log?.warn("an owed command stop was not confirmed", {
        operationId: id,
        deviceId: original.device_id,
        provider: original.provider,
        attempt: original.revoke_attempt,
        error: error instanceof Error ? error.name : typeof error,
      });
      await this.intents.defer(original, true);
    }
  }
}

@Injectable()
export class SandboxStopSweep {
  constructor(
    @Inject(SandboxOperationIntents) private readonly intents: SandboxOperationIntents,
    @Inject(LockService) readonly lockService: LockService,
    @Inject(KernelConfigService) readonly config: KernelConfigService,
    @Inject(KERNEL_LOGGER) readonly log: KernelLogger,
  ) {}
  @LockedInterval("sandbox-stop-sweep", () => 5 * 60_000)
  async sweep(signal?: AbortSignal) {
    await this.intents.requeueStops(signal);
  }
}
