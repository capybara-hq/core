import { isDeepStrictEqual } from "node:util";
import { deviceExecTagTime } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import { attemptStopControl } from "../devices/stop-control.js";
import { DialInRelay } from "../dial-in/relay.js";
import { DeviceTargets } from "../dial-in/targets.js";
import { DeviceCleanupAllowance } from "../extensions/isolated/lanes.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { LockService } from "../infra/lock/lock.service.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import { linkSignals } from "../linked-signal.js";
import { untilAborted } from "../until-aborted.js";
import { DockerAllocations } from "./docker-allocations.js";
import { E2bMaintenance } from "./e2b-maintenance.js";
import { LOCAL_DEVICE_PROVIDER } from "./local-device-provider.js";
import { type OperationIntent, SandboxOperationIntents } from "./operation-intents.js";
import { OPERATION_REVOKE, verifiedTag } from "./operation-revoke.js";
import {
  buildStopTarget,
  type CommandStopBinding,
  classifyControlFailure,
  type HostKey,
  isE2bAllocationDestroyed,
  queryOpenOperationEvidence,
  requireStop,
  type StopCause,
  type StopEvent,
  type StopRoute,
  verifiedDockerExit,
  verifyAllocationRoute,
  verifyOperationSource,
  verifyStopProof,
} from "./provider-emergency-stop-helpers.js";
import { executeDockerTreeStop, executeE2bTreeStop } from "./provider-emergency-stop-trees.js";
import type { TrackStop } from "./provider-transports/contracts.js";
import {
  type LocalDebt,
  type LocalStopWait,
  sendLocalStop,
} from "./provider-transports/local-stop.js";
import { DeviceProviders } from "./providers.js";

export type { CommandStopBinding };
export { verifiedDockerExit };

// Only the kernel can resolve an existing cleanup route. The isolated provider
// overrides below remain confined to the test harness.
@Injectable()
export class DeviceStopHost {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(DeviceTargets) private readonly targets: DeviceTargets,
    @Inject(DialInRelay) private readonly relay: DialInRelay,
    @Inject(DeviceProviders) private readonly providers: DeviceProviders,
    @Inject(E2bMaintenance) readonly e2b?: E2bMaintenance,
    @Inject(DockerAllocations) readonly docker?: DockerAllocations,
  ) {}
  missingLocal(provider: string) {
    return provider === LOCAL_DEVICE_PROVIDER && !this.providers.forDevice(provider);
  }
  local(debt: LocalDebt, signal: AbortSignal, active: () => void, wait: LocalStopWait) {
    return sendLocalStop(this.db, this.targets, this.relay, debt, signal, active, wait);
  }

  isolated?: (provider: string) => boolean;
  operation?: (operationId: string) => CommandStopBinding | undefined;
  observe?: (event: StopEvent) => void;
}

type Debt = NonNullable<Awaited<ReturnType<ProviderEmergencyStop["clock"]>>>;

@Injectable()
export class ProviderEmergencyStop {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(SandboxOperationIntents) private readonly intents: SandboxOperationIntents,
    @Inject(LockService) private readonly locks: LockService,
    @Inject(DeviceCleanupAllowance) private readonly allowance: DeviceCleanupAllowance,
    @Inject(DeviceStopHost) private readonly host: DeviceStopHost,
  ) {}

  private emit(event: StopEvent) {
    try {
      this.host.observe?.(event);
    } catch {
      /* Observation cannot change delivery. */
    }
  }

  // Commit the independent wake before attempting lane admission. The job has
  // no retry counter so a concurrent defer cannot invalidate the watchdog.
  @Transactional({ propagation: "requires_new" })
  async clock(row: OperationIntent) {
    const startedAt = performance.now();
    const debt = await queryOpenOperationEvidence(this.db, row)
      .selectAll()
      .select(sql<Date>`clock_timestamp()`.as("sampled_at"))
      .executeTakeFirstOrThrow();
    const runAt = new Date(debt.stop_owed_at.getTime() + 5000);
    if (runAt > debt.sampled_at)
      await this.outbox.add({
        queue: "cap-kernel-maintenance",
        name: OPERATION_REVOKE,
        jobId: `${OPERATION_REVOKE}-cutoff-${debt.obligation_id}`,
        data: { orgId: row.org_id, operationId: row.operation_id },
        orgId: row.org_id,
        runAt,
      });
    return { ...debt, startedAt };
  }

  // Called after the exact journal update in acknowledgeRevocation and before
  // trackExec. Local settlement remains exclusively owned by that receipt.
  @Transactional({ propagation: "mandatory" })
  private async confirm(
    row: OperationIntent,
    debt: Debt,
    cloud: StopRoute | undefined,
    bindingId: string | undefined,
  ) {
    await queryOpenOperationEvidence(this.db, row)
      .where("obligation_id", "=", debt.obligation_id)
      .select("obligation_id")
      .forUpdate()
      .executeTakeFirstOrThrow();
    if (cloud) {
      await verifyAllocationRoute(this.db, row, debt.allocation_id, cloud, true);
      await this.db
        .updateTable("device_provider_stop_evidence")
        .set({ settled_at: sql<Date>`clock_timestamp()` })
        .where("org_id", "=", row.org_id)
        .where("obligation_id", "=", debt.obligation_id)
        .where("settled_at", "is", null)
        .where("retired_at", "is", null)
        .returning("obligation_id")
        .executeTakeFirstOrThrow();
    } else {
      requireStop(debt.machine_id && debt.epoch && bindingId && row.instance_id);
      await this.db
        .selectFrom("device_work_bindings")
        .select("id")
        .where("org_id", "=", row.org_id)
        .where("id", "=", bindingId)
        .where("device_id", "=", row.device_id)
        .where("account_id", "=", row.account_id)
        .where("machine_id", "=", debt.machine_id)
        .where("epoch", "=", debt.epoch)
        .where("status", "=", "stopping")
        .where("tag", "=", row.tag)
        .where("instance_id", "=", row.instance_id)
        .forUpdate()
        .executeTakeFirstOrThrow();
    }
  }

  // Preserve time for the independent machine request. A takeover must not
  // start another provider wait once the original cutoff has elapsed.
  async control(
    clock: Parameters<typeof attemptStopControl>[0],
    send: (signal: AbortSignal) => Promise<void>,
  ) {
    try {
      const result = await attemptStopControl(
        clock,
        clock.startedAt + 2000 - (clock.sampled_at.getTime() - clock.stop_owed_at.getTime()),
        async (deadline) => {
          const linked = linkSignals([]);
          linked.deadline(deadline - performance.now());
          try {
            await untilAborted(send(linked.signal), linked.signal);
            if (performance.now() >= deadline) throw new Error("Late device control");
          } finally {
            linked.abort();
          }
        },
      );
      return result === "delivered";
    } catch {
      return false;
    }
  }

  async local(
    clock: Parameters<typeof attemptStopControl>[0],
    id: string,
    reload: () => Promise<LocalDebt>,
    settle: (active: () => void) => Promise<void>,
  ) {
    // Count queue and control time against the original deadline. Overdue
    // retries still owe a bounded direct attempt, never a new control wait.
    const remaining =
      clock.startedAt +
      5000 -
      (clock.sampled_at.getTime() - clock.stop_owed_at.getTime()) -
      performance.now();
    await this.direct(
      id,
      async (signal, active, track) => {
        // Charge the underlying I/O before racing the caller's deadline. The
        // permit stays held until all outstanding requests actually finish.
        const wait: LocalStopWait = (pending) => {
          track(pending);
          return untilAborted(pending, signal);
        };
        const original = await wait(reload());
        active();
        Object.freeze(original.obligation);
        await this.host.local(Object.freeze(original), signal, active, wait);
        active();
        if (!isDeepStrictEqual(original, await wait(reload())))
          throw new Error("Local stop changed");
      },
      (_, active) => settle(active),
      remaining > 0 ? Math.min(4500, remaining) : 4500,
    );
  }

  private async localCommand(row: OperationIntent, finish: () => Promise<void>) {
    const debt = await this.clock(row);
    const { machine_id: machineId, epoch } = debt;
    const instanceId = row.instance_id;
    requireStop(
      machineId &&
        epoch &&
        machineId === row.instance_machine_id &&
        instanceId &&
        deviceExecTagTime(row.tag) !== null,
    );
    const binding = () =>
      this.db
        .selectFrom("device_work_bindings")
        .select("id")
        .where("org_id", "=", row.org_id)
        .where("device_id", "=", row.device_id)
        .where("account_id", "=", row.account_id)
        .where("instance_id", "=", instanceId)
        .where("machine_id", "=", machineId)
        .where("epoch", "=", epoch)
        .where("status", "=", "stopping")
        .where("tag", "=", row.tag)
        .executeTakeFirstOrThrow();
    const original = await binding();
    await this.local(
      debt,
      debt.obligation_id,
      async () => {
        await verifyOperationSource(this.db, this.intents, row, debt.obligation_id);
        await this.intents.originalHandle(row);
        requireStop((await binding()).id === original.id);
        return {
          orgId: row.org_id,
          deviceId: row.device_id,
          accountId: row.account_id,
          machineId,
          epoch,
          obligation: {
            kind: "kill",
            tag: row.tag,
            operationId: row.operation_id,
            executionId: row.execution_id,
          },
        };
      },
      async (active) => {
        active();
        await this.intents.acknowledgeRevocation(
          row,
          "stopped",
          async () => {
            await finish();
            active();
          },
          async () => {
            active();
            await this.confirm(row, debt, undefined, original.id);
          },
        );
      },
    );
  }

  /** Return false only for the ordinary, non-isolated worker path. */
  async recover(row: OperationIntent, finish: () => Promise<void>) {
    const isolated = this.host.isolated?.(row.provider);
    const production =
      !isolated &&
      row.provider === "device-e2b" &&
      !!(await queryOpenOperationEvidence(this.db, row).select("allocation_id").executeTakeFirst())
        ?.allocation_id;
    if (!production && !isolated) {
      if (!this.host.missingLocal(row.provider)) return false;
      await this.localCommand(row, finish);
      return true;
    }
    const debt = await this.clock(row);
    const selected =
      production && debt.allocation_id && row.instance_id
        ? await this.host.e2b?.binding({
            orgId: row.org_id,
            deviceId: row.device_id,
            allocationId: debt.allocation_id,
            instanceId: row.instance_id,
          })
        : this.host.operation?.(row.operation_id);
    requireStop(selected);
    const host = {
      ...selected,
      ...(selected.cloud && { cloud: Object.freeze({ ...selected.cloud }) }),
    };
    const settle = async (bindingId: string | undefined, active: () => void) => {
      active();
      const changed = await this.intents.acknowledgeRevocation(
        row,
        "stopped",
        async () => {
          await finish();
          active();
        },
        async () => {
          active();
          await this.confirm(row, debt, host.cloud, bindingId);
        },
      );
      if (changed) this.emit({ kind: "settled" });
    };
    const control = host.control;
    let cause: StopCause = host.unavailable ?? "unavailable";
    const cutoff =
      debt.startedAt + 5000 - (debt.sampled_at.getTime() - debt.stop_owed_at.getTime());
    if (control && !host.unavailable) {
      cause = "deadline";
      try {
        const result = await attemptStopControl(debt, cutoff, async (deadline) => {
          const linked = linkSignals([control.withdrawn]);
          const { signal } = linked;
          linked.deadline(deadline - performance.now());
          const active = () => {
            signal.throwIfAborted();
            requireStop(performance.now() < deadline);
          };
          try {
            const normal = async () => {
              const { target, bindingId } = await buildStopTarget(
                this.db,
                this.intents,
                row,
                debt,
                host,
                active,
              );
              const { reply, proof } = await control.deliver(target, deadline, signal);
              verifyStopProof(target, proof);
              verifiedTag(row.tag, reply);
              await target.check();
              return bindingId;
            };
            const bindingId = await untilAborted(normal(), signal);
            await settle(bindingId, active);
          } catch (error) {
            cause = classifyControlFailure(
              control.withdrawn.aborted,
              signal.aborted || performance.now() >= deadline,
              error,
            );
            throw error;
          } finally {
            linked.abort();
          }
        });
        if (result === "delivered") return true;
      } catch {
        /* Any uncertain delivery still owes the original stop. */
      }
    }
    this.emit({ kind: "direct", cause, overdueMs: Math.max(0, performance.now() - cutoff) });
    await this.direct(
      debt.obligation_id,
      async (signal, active, track) => {
        const { target, bindingId } = await buildStopTarget(
          this.db,
          this.intents,
          row,
          debt,
          host,
          active,
        );
        const exited =
          target.transport.kind === "docker" &&
          host.cloud &&
          host.exited &&
          (await verifiedDockerExit(target, host.cloud, host.exited, signal));
        if (!exited) {
          await target.check();
          verifyStopProof(target, await host.transport.stop(target, signal, track));
        }
        await target.check();
        return bindingId;
      },
      settle,
    );
    return true;
  }

  async e2bHost(key: HostKey, mark: string) {
    const device = await this.db
      .selectFrom("devices")
      .select("provider")
      .where("org_id", "=", key.orgId)
      .where("id", "=", key.deviceId)
      .executeTakeFirstOrThrow();
    if (device.provider !== "device-e2b") return false;
    const row = await this.db
      .selectFrom("device_provider_stop_evidence")
      .select(["obligation_id", "allocation_id"])
      .where("org_id", "=", key.orgId)
      .where("device_id", "=", key.deviceId)
      .where("source_kind", "=", "host")
      .where("source_id", "=", key.placementId)
      .where("target_kind", "=", "service")
      .where(
        "target_id",
        "=",
        sql<string>`jsonb_build_array(${key.extension}::text,${key.service}::text)::text`,
      )
      .where("settled_at", "is", null)
      .where("retired_at", "is", null)
      .executeTakeFirst();
    if (!row?.allocation_id) return false;
    const allocation = row.allocation_id;
    await this.direct(
      row.obligation_id,
      async (_, active) => active(),
      (_, active) => this.confirmHost(key, mark, row.obligation_id, allocation, active),
    );
    return true;
  }

  /** A service without a scoped stop verb needs positive ledger proof. A
   * missing placement or a dispatched install never proves an empty owner. */
  @Transactional()
  private async confirmHost(
    k: HostKey,
    mark: string,
    obligation: string,
    id: string,
    active: () => void,
  ) {
    active();
    const a = await this.db
      .selectFrom("device_provider_allocations")
      .select(["engine_resource_id", "state"])
      .where("org_id", "=", k.orgId)
      .where("device_id", "=", k.deviceId)
      .where("provider", "=", "device-e2b")
      .where("allocation_id", "=", id)
      .where("resource_role", "=", "instance")
      .forShare()
      .executeTakeFirstOrThrow();
    requireStop(a.engine_resource_id);
    const gone = await isE2bAllocationDestroyed(
      this.db,
      k.orgId,
      k.deviceId,
      id,
      a.engine_resource_id,
    );
    if (!gone) {
      requireStop(a.state === "bound" || a.state === "retiring");
      const { rows } = await sql`SELECT p.placement_id FROM capybara.device_service_placements p
       JOIN capybara.devices d ON d.id=p.device_id AND d.org_id=p.org_id AND d.owner_account_id=p.account_id AND d.provider='device-e2b'
       WHERE p.org_id=${k.orgId} AND p.device_id=${k.deviceId} AND p.extension=${k.extension} AND p.service=${k.service}
       AND p.placement_id=${k.placementId} AND p.install_dispatched_at IS NULL AND p.reservations=0 AND p.status IN ('installing','stopped')
       AND NOT EXISTS(SELECT FROM capybara.device_host_service_starts WHERE org_id=p.org_id AND device_id=p.device_id AND placement_id=p.placement_id)
       AND NOT EXISTS(SELECT FROM capybara.device_work_bindings WHERE org_id=p.org_id AND device_id=p.device_id AND placement_id=p.placement_id AND status<>'stopped')
       FOR UPDATE OF p`.execute(this.db.db);
      requireStop(rows.length === 1);
    }
    const { rows } =
      await sql`DELETE FROM capybara.device_host_services WHERE org_id=${k.orgId} AND device_id=${k.deviceId}
     AND extension=${k.extension} AND service=${k.service} AND placement_id=${k.placementId} AND e2b_allocation_id=${id}
     AND (extract(epoch FROM stop_owed_at)*1000000)::bigint::text=${mark}
     AND (${gone} OR (started_at IS NULL AND digest IS NULL)) RETURNING device_id`.execute(
        this.db.db,
      );
    requireStop(rows.length === 1);
    await this.db
      .updateTable("device_service_placements")
      .set({ status: "stopped", rotation_from: null, updated_at: sql`clock_timestamp()` })
      .where("org_id", "=", k.orgId)
      .where("device_id", "=", k.deviceId)
      .where("placement_id", "=", k.placementId)
      .execute();
    await this.db
      .updateTable("device_provider_stop_evidence")
      .set({ settled_at: sql<Date>`clock_timestamp()` })
      .where("org_id", "=", k.orgId)
      .where("obligation_id", "=", obligation)
      .where("allocation_id", "=", id)
      .where("settled_at", "is", null)
      .where("retired_at", "is", null)
      .returning("obligation_id")
      .executeTakeFirstOrThrow();
    active();
  }

  async dockerTree(
    b: import("../devices/grant-lifecycle.js").Binding,
    settle: (active: () => void, delivered: boolean) => Promise<void>,
  ) {
    await executeDockerTreeStop(
      {
        db: this.db,
        locks: this.locks,
        worker: this.host.docker,
        direct: this.direct.bind(this),
      },
      b,
      settle,
    );
  }

  async e2bTree(
    b: import("../devices/grant-lifecycle.js").Binding,
    settle: (active: () => void) => Promise<void>,
  ) {
    await executeE2bTreeStop(
      {
        db: this.db,
        worker: this.host.e2b,
        direct: this.direct.bind(this),
      },
      b,
      settle,
    );
  }

  /** Shared attempt boundary for existing stop owners. The id only serializes
   * duplicate deliveries. The owner must reload its authority under this lease,
   * verify the exact effect, then conditionally settle in its own transaction. */
  async direct<Receipt>(
    obligationId: string,
    deliver: (signal: AbortSignal, active: () => void, track: TrackStop) => Promise<Receipt>,
    settle: (receipt: Receipt, active: () => void) => Promise<void>,
    budgetMs = 10000,
  ) {
    // Normal delivery never holds this lease. A stuck lane cannot prevent a
    // second replica from taking the independent cutoff job.
    const deadline = performance.now() + Math.min(10000, budgetMs);
    const lease = await this.locks.acquire(`device-stop-${obligationId}`, { ttlMs: 10000 });
    // Even an overdue takeover can race a crashing holder. Defer through the
    // existing retry outbox instead of silently consuming its last wake.
    if (!lease) throw new Error("Device stop already in progress");
    try {
      const linked = linkSignals([lease.lost]);
      linked.deadline(deadline - performance.now());
      const { signal } = linked;
      const active = () => {
        signal.throwIfAborted();
        requireStop(performance.now() < deadline);
      };
      try {
        active();
        const pending = this.allowance.tryRun(
          (track) => deliver(signal, active, track),
          signal,
          deadline,
          (kind) => this.emit({ kind }),
        );
        if (!pending) {
          this.emit({ kind: "busy" });
          throw new Error("Device cleanup busy");
        }
        const receipt = await pending;
        active();
        await untilAborted(settle(receipt, active), signal);
      } catch (error) {
        this.emit({ kind: "unverified" });
        throw error;
      } finally {
        linked.abort();
      }
    } finally {
      await lease.release();
    }
  }
}
