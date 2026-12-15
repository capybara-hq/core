import { isDeepStrictEqual } from "node:util";
import { deviceExecTagTime } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import { attemptStopControl } from "../devices/stop-control.js";
import { DeviceCleanupAllowance } from "../extensions/isolated/lanes.js";
import { IsolatedRpcError } from "../extensions/isolated/rpc-frame.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { currentScope } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { LockService } from "../infra/lock/lock.service.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import { linkSignals } from "../linked-signal.js";
import { untilAborted } from "../until-aborted.js";
import { type OperationIntent, SandboxOperationIntents } from "./operation-intents.js";
import { OPERATION_REVOKE, verifiedTag } from "./operation-revoke.js";
import { assertDockerStopIdentity, readCommandStop } from "./provider-dispatch.js";
import type {
  DockerStopIdentity,
  StopEvidence,
  StopTarget,
  StopTransport,
  TrackStop,
} from "./provider-transports/contracts.js";

type Route = DockerStopIdentity & { profileDigest: string; cleanupCredentialRef: string };
type Cause = "unavailable" | "disabled" | "revoked" | "deadline" | "capacity" | "refused" | "crash";
type Event =
  | { kind: "direct"; cause: Cause; overdueMs: number }
  | { kind: "busy" | "overdue" | "late" | "settled" | "unverified" };
type Control = {
  withdrawn: AbortSignal;
  // A child receipt alone is insufficient. The host must also verify the effect.
  deliver(
    target: StopTarget,
    deadline: number,
    signal: AbortSignal,
  ): Promise<{ reply: unknown; proof: StopEvidence }>;
};
export interface CommandStopBinding {
  readonly transport: StopTransport;
  readonly local?: NonNullable<Parameters<typeof readCommandStop>[3]>;
  readonly cloud?: Route;
  readonly control?: Control;
  readonly unavailable?: "disabled" | "revoked";
  readonly exited?: DockerExitVerifier;
}

// The test harness binds independently retained host routes here. No production
// plugin, provider configuration or job payload can install a resolver.
@Injectable()
export class DeviceStopHost {
  isolated?: (provider: string) => boolean;
  operation?: (operationId: string) => CommandStopBinding | undefined;
  observe?: (event: Event) => void;
}

function requireStop(value: unknown): asserts value {
  if (!value) throw new Error("Unverified device stop");
}

type DockerExitVerifier = (
  target: StopTarget,
  signal: AbortSignal,
) => Promise<{
  inspection: Parameters<typeof assertDockerStopIdentity>[2] & {
    State: { Status: string; Running: boolean };
  };
  proof: StopEvidence;
} | null>;

function verify(target: StopTarget, proof: StopEvidence) {
  requireStop(
    proof.target === target && proof.admissionFenced === true && proof.descendantsExited === true,
  );
}

/** An exited container has no supervisor to answer. Only a separate authenticated
 * inspection plus host proof for this lifecycle can discharge a scoped stop. */
export async function verifiedDockerExit(
  target: StopTarget,
  route: Route,
  exited: DockerExitVerifier,
  signal: AbortSignal,
) {
  const t = target.transport;
  requireStop(
    t.kind === "docker" &&
      target.provider === "device-docker" &&
      route.role === "instance" &&
      (target.obligation.kind === "kill" || target.obligation.kind === "stopService"),
  );
  await target.check();
  signal.throwIfAborted();
  const result = await exited(target, signal);
  signal.throwIfAborted();
  if (result === null) return false;
  const { inspection, proof } = result;
  requireStop(
    inspection.State.Status === "exited" &&
      inspection.State.Running === false &&
      target.instanceId === t.resourceId &&
      t.cleanupCredentialRef === route.cleanupCredentialRef,
  );
  assertDockerStopIdentity(
    route,
    {
      ...route,
      ...t,
      orgId: target.orgId,
      provider: target.provider,
      deviceId: target.deviceId,
      generation: target.generation,
    },
    inspection,
  );
  verify(target, proof);
  await target.check();
  return true;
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

  private emit(event: Event) {
    try {
      this.host.observe?.(event);
    } catch {
      /* Observation cannot change delivery. */
    }
  }

  private open(row: OperationIntent) {
    const scope = currentScope();
    requireStop(scope?.kind === "org" && scope.orgId === row.org_id);
    return this.db
      .selectFrom("device_provider_stop_evidence")
      .where("org_id", "=", row.org_id)
      .where("device_id", "=", row.device_id)
      .where("source_kind", "=", "operation")
      .where("source_id", "=", row.operation_id)
      .where("target_kind", "=", "tag")
      .where("target_id", "=", row.tag)
      .where("settled_at", "is", null)
      .where("retired_at", "is", null);
  }

  // Commit the independent wake before attempting lane admission. The job has
  // no retry counter so a concurrent defer cannot invalidate the watchdog.
  @Transactional({ propagation: "requires_new" })
  async clock(row: OperationIntent) {
    const startedAt = performance.now();
    const debt = await this.open(row)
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

  private async allocation(row: OperationIntent, debt: Debt, route: Route, lock: boolean) {
    // StopTarget and the authenticated transport require a versioned
    // credential reference. Keyless Docker is not enabled on this seam.
    requireStop(
      debt.allocation_id &&
        !row.instance_machine_id &&
        route.cleanupCredentialRef &&
        (row.provider === "device-docker" || row.provider === "device-e2b"),
    );
    const q = this.db
      .selectFrom("device_provider_allocations")
      .selectAll()
      .where("org_id", "=", row.org_id)
      .where("device_id", "=", row.device_id)
      .where("provider", "=", row.provider)
      .where("allocation_id", "=", debt.allocation_id)
      .where("resource_role", "=", "instance")
      .where("state", "in", ["bound", "retiring"]);
    const a = await (lock ? q.forShare() : q).executeTakeFirstOrThrow();
    requireStop(
      a.engine_resource_id === row.instance_id &&
        isDeepStrictEqual(route, {
          orgId: a.org_id,
          deviceId: a.device_id,
          provider: a.provider,
          allocationId: a.allocation_id,
          resourceId: a.engine_resource_id,
          generation: a.instance_generation,
          role: a.resource_role,
          engineId: a.engine_id,
          deploymentId: a.deployment_id,
          fence: a.fence,
          cleanupCredentialRef: a.cleanup_credential_ref,
          profileDigest: a.profile_digest,
        }),
    );
  }

  private async source(row: OperationIntent, debt: Debt) {
    await this.open(row)
      .where("obligation_id", "=", debt.obligation_id)
      .select("obligation_id")
      .executeTakeFirstOrThrow();
    const live = await this.intents.read(row.operation_id);
    requireStop(
      live.state === "revoked" &&
        !live.revoke_acknowledged &&
        !live.owner_acknowledged_uncertain &&
        !live.legacy &&
        live.org_id === row.org_id &&
        live.device_id === row.device_id &&
        live.account_id === row.account_id &&
        live.provider === row.provider &&
        live.execution_id === row.execution_id &&
        live.tag === row.tag &&
        live.method === row.method &&
        live.instance_machine_id === row.instance_machine_id &&
        live.instance_id === row.instance_id &&
        live.instance_created_at?.getTime() === row.instance_created_at?.getTime() &&
        live.instance_handle?.id === row.instance_id,
    );
  }

  private async target(
    row: OperationIntent,
    debt: Debt,
    host: CommandStopBinding,
    active: () => void,
  ) {
    const { instance_id: instanceId } = row;
    requireStop(
      instanceId &&
        row.instance_created_at &&
        row.instance_handle?.id === instanceId &&
        (row.method === "exec" || row.method === "background") &&
        deviceExecTagTime(row.tag) !== null,
    );
    active();
    await this.source(row, debt);
    active();
    const local = debt.machine_id
      ? await readCommandStop(this.db, this.intents, row.operation_id, host.local)
      : undefined;
    const cloud = host.cloud;
    let transport: StopTarget["transport"], generation: string;
    if (local) {
      requireStop(local.machineId === debt.machine_id && local.epoch === debt.epoch && !cloud);
      const { machineId, epoch, connectionId, processIdentity } = local;
      transport = { kind: "local", machineId, epoch, connectionId, processIdentity };
      generation = local.generation;
    } else {
      requireStop(cloud);
      const { allocationId, engineId, deploymentId, resourceId, cleanupCredentialRef } = cloud;
      transport = {
        kind: row.provider === "device-docker" ? "docker" : "e2b",
        allocationId,
        engineId,
        deploymentId,
        resourceId,
        cleanupCredentialRef,
      };
      generation = cloud.generation;
    }
    const target: StopTarget = Object.freeze({
      orgId: row.org_id,
      deviceId: row.device_id,
      provider: row.provider,
      instanceId,
      generation,
      transport: Object.freeze(transport),
      owedAtMs: debt.stop_owed_at.getTime(),
      obligation: Object.freeze({
        kind: "kill" as const,
        operationId: row.operation_id,
        executionId: row.execution_id,
        tag: row.tag,
      }),
      check: async () => {
        active();
        if (local) await local.check();
        if (cloud) await this.allocation(row, debt, cloud, false);
        await this.source(row, debt);
        active();
      },
    });
    await target.check();
    return { target, bindingId: local?.bindingId };
  }

  // Called after the exact journal update in acknowledgeRevocation and before
  // trackExec. Local settlement remains exclusively owned by that receipt.
  @Transactional({ propagation: "mandatory" })
  private async confirm(
    row: OperationIntent,
    debt: Debt,
    cloud: Route | undefined,
    bindingId: string | undefined,
  ) {
    await this.open(row)
      .where("obligation_id", "=", debt.obligation_id)
      .select("obligation_id")
      .forUpdate()
      .executeTakeFirstOrThrow();
    if (cloud) {
      await this.allocation(row, debt, cloud, true);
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

  /** Return false only for the ordinary, non-isolated worker path. */
  async recover(row: OperationIntent, finish: () => Promise<void>) {
    if (!this.host.isolated?.(row.provider)) return false;
    const debt = await this.clock(row);
    const selected = this.host.operation?.(row.operation_id);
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
    let cause: Cause = host.unavailable ?? "unavailable";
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
              const { target, bindingId } = await this.target(row, debt, host, active);
              const { reply, proof } = await control.deliver(target, deadline, signal);
              verify(target, proof);
              verifiedTag(row.tag, reply);
              await target.check();
              return bindingId;
            };
            const bindingId = await untilAborted(normal(), signal);
            await settle(bindingId, active);
          } catch (error) {
            cause = control.withdrawn.aborted
              ? "revoked"
              : signal.aborted || performance.now() >= deadline
                ? "deadline"
                : error instanceof IsolatedRpcError
                  ? error.code === "overloaded"
                    ? "capacity"
                    : error.code === "deadline"
                      ? "deadline"
                      : "crash"
                  : "refused";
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
        const { target, bindingId } = await this.target(row, debt, host, active);
        const exited =
          target.transport.kind === "docker" &&
          host.cloud &&
          host.exited &&
          (await verifiedDockerExit(target, host.cloud, host.exited, signal));
        if (!exited) {
          await target.check();
          verify(target, await host.transport.stop(target, signal, track));
        }
        await target.check();
        return bindingId;
      },
      settle,
    );
    return true;
  }

  /** Shared attempt boundary for existing stop owners. The id only serializes
   * duplicate deliveries. The owner must reload its authority under this lease,
   * verify the exact effect, then conditionally settle in its own transaction. */
  async direct<Receipt>(
    obligationId: string,
    deliver: (signal: AbortSignal, active: () => void, track: TrackStop) => Promise<Receipt>,
    settle: (receipt: Receipt, active: () => void) => Promise<void>,
  ) {
    // Normal delivery never holds this lease. A stuck lane cannot prevent a
    // second replica from taking the independent cutoff job.
    const lease = await this.locks.acquire(`device-stop-${obligationId}`, { ttlMs: 10000 });
    // Even an overdue takeover can race a crashing holder. Defer through the
    // existing retry outbox instead of silently consuming its last wake.
    if (!lease) throw new Error("Device stop already in progress");
    try {
      const deadline = performance.now() + 10000;
      const linked = linkSignals([lease.lost]);
      linked.deadline(10000);
      const { signal } = linked;
      const active = () => {
        signal.throwIfAborted();
        requireStop(performance.now() < deadline);
      };
      try {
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
        await settle(receipt, active);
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
