import { isDeepStrictEqual } from "node:util";
import { deviceExecTagTime } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import { attemptStopControl } from "../devices/stop-control.js";
import { DialInRelay } from "../dial-in/relay.js";
import { DeviceTargets } from "../dial-in/targets.js";
import { DeviceCleanupAllowance } from "../extensions/isolated/lanes.js";
import { IsolatedRpcError } from "../extensions/isolated/rpc-frame.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { currentScope } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { LockService } from "../infra/lock/lock.service.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import { linkSignals } from "../linked-signal.js";
import { untilAborted } from "../until-aborted.js";
import { DockerAllocations } from "./docker-allocations.js";
import { E2bMaintenance } from "./e2b-maintenance.js";
import { kubernetesStopTransport } from "./kubernetes/stop.js";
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
import {
  type LocalDebt,
  type LocalStopWait,
  sendLocalStop,
} from "./provider-transports/local-stop.js";
import { DeviceProviders, LOCAL_DEVICE_PROVIDER } from "./providers.js";

type HostKey = {
  orgId: string;
  deviceId: string;
  extension: string;
  service: string;
  placementId: string;
};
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
    @Inject(KernelConfigService) readonly config?: KernelConfigService,
  ) {}
  missingLocal(provider: string) {
    return provider === LOCAL_DEVICE_PROVIDER && !this.providers.forDevice(provider);
  }
  local(debt: LocalDebt, signal: AbortSignal, active: () => void, wait: LocalStopWait) {
    return sendLocalStop(this.db, this.targets, this.relay, debt, signal, active, wait);
  }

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

export function cloudStopCredentialRef(row: {
  credential_origin: string;
  cleanup_credential_ref: string | null;
}) {
  if (row.credential_origin === "keyless") {
    requireStop(row.cleanup_credential_ref === null);
    return "";
  }
  requireStop(
    (row.credential_origin === "platform" || row.credential_origin === "org") &&
      row.cleanup_credential_ref,
  );
  return row.cleanup_credential_ref;
}
function transportKind(provider: string) {
  switch (provider) {
    case "device-docker":
      return "docker";
    case "device-e2b":
      return "e2b";
    case "device-kubernetes":
      return "kubernetes";
    default:
      throw new Error("Unknown cloud device");
  }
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
    // Only the enrolled Kubernetes stop route supports a keyless target here.
    requireStop(
      debt.allocation_id &&
        !row.instance_machine_id &&
        (row.provider === "device-kubernetes"
          ? route.cleanupCredentialRef === ""
          : route.cleanupCredentialRef &&
            (row.provider === "device-docker" || row.provider === "device-e2b")),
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
          cleanupCredentialRef: cloudStopCredentialRef(a),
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
        kind: transportKind(row.provider),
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
        await this.source(row, debt);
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

  private async kubernetesBinding(row: OperationIntent, id: string): Promise<CommandStopBinding> {
    const settings = this.host.config?.get();
    requireStop(settings && row.instance_id);
    const a = await this.db
      .selectFrom("device_provider_allocations")
      .selectAll()
      .where("org_id", "=", row.org_id)
      .where("device_id", "=", row.device_id)
      .where("allocation_id", "=", id)
      .where("provider", "=", "device-kubernetes")
      .where("resource_role", "=", "instance")
      .where("engine_resource_id", "=", row.instance_id)
      .where("state", "in", ["bound", "retiring"])
      .executeTakeFirstOrThrow();
    const cloud = {
      orgId: a.org_id,
      deviceId: a.device_id,
      provider: a.provider,
      allocationId: a.allocation_id,
      resourceId: row.instance_id,
      generation: a.instance_generation,
      role: a.resource_role,
      engineId: a.engine_id,
      deploymentId: a.deployment_id,
      fence: a.fence,
      cleanupCredentialRef: cloudStopCredentialRef(a),
      profileDigest: a.profile_digest,
    };
    return {
      cloud,
      transport: kubernetesStopTransport(
        { db: this.db, config: settings.devices.kubernetes, deploymentId: settings.deployment.id },
        { ...cloud, incarnation: a.kubernetes_incarnation },
      ),
    };
  }
  /** Return false only for the ordinary, non-isolated worker path. */
  async recover(row: OperationIntent, finish: () => Promise<void>) {
    const isolated = this.host.isolated?.(row.provider);
    const production =
      row.provider === "device-kubernetes" ||
      (!isolated &&
        row.provider === "device-e2b" &&
        !!(await this.open(row).select("allocation_id").executeTakeFirst())?.allocation_id);
    if (!production && !isolated) {
      if (!this.host.missingLocal(row.provider)) return false;
      await this.localCommand(row, finish);
      return true;
    }
    const debt = await this.clock(row);
    const selected =
      row.provider === "device-kubernetes"
        ? debt.allocation_id && (await this.kubernetesBinding(row, debt.allocation_id))
        : production && debt.allocation_id && row.instance_id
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
    const gone = await this.destroyed(k.orgId, k.deviceId, id, a.engine_resource_id);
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
    const worker = this.host.docker;
    const allocationId = b.docker_allocation_id;
    requireStop(worker && allocationId && b.tree_id && b.placement_id && b.service);
    const evidence = () =>
      this.db
        .selectFrom("device_provider_stop_evidence")
        .select("obligation_id")
        .where("org_id", "=", b.org_id)
        .where("device_id", "=", b.device_id)
        .where("source_kind", "=", "binding")
        .where("source_id", "=", b.id)
        .where("target_kind", "=", "tree")
        .where("target_id", "=", JSON.stringify([b.placement_id, b.tree_id]))
        .where("allocation_id", "=", allocationId)
        .where("retired_at", "is", null)
        .where("settled_at", "is", null)
        .executeTakeFirstOrThrow();
    const { obligation_id } = await evidence();
    // Serialize with ensure through receipt, without holding a database transaction.
    await this.locks.run(`docker-service:${allocationId}`, { ttlMs: 15000 }, async (writer) =>
      this.direct(
        obligation_id,
        async (signal, active, track) => {
          const check = async () => {
            writer.lost.throwIfAborted();
            active();
            requireStop((await evidence()).obligation_id === obligation_id);
            const source = await this.db
              .selectFrom("device_work_bindings")
              .selectAll()
              .where("org_id", "=", b.org_id)
              .where("device_id", "=", b.device_id)
              .where("id", "=", b.id)
              .where("status", "=", "stopping")
              .executeTakeFirstOrThrow();
            requireStop(isDeepStrictEqual(source, b));
            writer.lost.throwIfAborted();
            active();
          };
          await check();
          // Lifecycle destroy retires the exact bound instance. Erasure also
          // retires its evidence, so cannot settle here. An Engine 404 is no proof.
          const destroyed = await this.db
            .selectFrom("device_provider_allocations")
            .select("allocation_id")
            .where("org_id", "=", b.org_id)
            .where("device_id", "=", b.device_id)
            .where("provider", "=", "device-docker")
            .where("resource_role", "=", "instance")
            .where("allocation_id", "=", allocationId)
            .where("engine_resource_id", "=", b.instance_id)
            .where("state", "=", "retired")
            .executeTakeFirst();
          if (destroyed) {
            await check();
            return false;
          }
          // The stopping binding fences further inserts. Include every replaced launch.
          let after: string | undefined;
          for (;;) {
            await check();
            const query = this.db
              .selectFrom("device_docker_service_tags")
              .select("tag")
              .where("org_id", "=", b.org_id)
              .where("device_id", "=", b.device_id)
              .where("binding_id", "=", b.id);
            const tags: { tag: string }[] = await (after ? query.where("tag", ">", after) : query)
              .orderBy("tag")
              .limit(1000)
              .execute();
            if (!tags.length) {
              requireStop(after);
              return true;
            }
            const send = worker.stopLaunches(
              b,
              tags.map((t) => t.tag),
              signal,
              check,
            );
            track(send);
            await send;
            if (tags.length < 1000) return true;
            after = tags.at(-1)?.tag;
          }
        },
        (delivered, active) =>
          settle(() => {
            writer.lost.throwIfAborted();
            active();
          }, delivered),
      ),
    );
  }

  async kubernetesTree(
    b: import("../devices/grant-lifecycle.js").Binding,
    settle: (active: () => void) => Promise<void>,
  ) {
    const allocationId = b.kubernetes_allocation_id;
    requireStop(allocationId && b.tree_id && b.placement_id && b.service);
    const key = { orgId: b.org_id, deviceId: b.device_id, instanceId: b.instance_id, allocationId };
    const evidence = () =>
      this.db
        .selectFrom("device_provider_stop_evidence")
        .select("obligation_id")
        .where("org_id", "=", b.org_id)
        .where("device_id", "=", b.device_id)
        .where("source_kind", "=", "binding")
        .where("source_id", "=", b.id)
        .where("target_kind", "=", "tree")
        .where("target_id", "=", JSON.stringify([b.placement_id, b.tree_id]))
        .where("allocation_id", "=", allocationId)
        .where("retired_at", "is", null)
        .where("settled_at", "is", null)
        .executeTakeFirstOrThrow();
    const { obligation_id } = await evidence();
    await this.direct(
      obligation_id,
      async (_signal, active) => {
        const check = async () => {
          active();
          requireStop((await evidence()).obligation_id === obligation_id);
          const source = await this.db
            .selectFrom("device_work_bindings")
            .selectAll()
            .where("org_id", "=", b.org_id)
            .where("device_id", "=", b.device_id)
            .where("id", "=", b.id)
            .where("status", "=", "stopping")
            .executeTakeFirstOrThrow();
          requireStop(isDeepStrictEqual(source, b));
          active();
        };
        await check();
        // Services are not admitted in v1. Only lifecycle destruction of this exact
        // instance can discharge a persisted tree debt. Erasure retires the debt itself.
        await this.db
          .selectFrom("device_provider_allocations")
          .select("allocation_id")
          .where("org_id", "=", key.orgId)
          .where("device_id", "=", key.deviceId)
          .where("provider", "=", "device-kubernetes")
          .where("resource_role", "=", "instance")
          .where("allocation_id", "=", allocationId)
          .where("engine_resource_id", "=", key.instanceId)
          .where("state", "=", "retired")
          .executeTakeFirstOrThrow();
        await check();
      },
      (_, active) => settle(active),
    );
  }
  async e2bTree(
    b: import("../devices/grant-lifecycle.js").Binding,
    settle: (active: () => void) => Promise<void>,
  ) {
    const worker = this.host.e2b;
    const allocationId = b.e2b_allocation_id;
    requireStop(worker && allocationId && b.tree_id && b.placement_id && b.service);
    const key = { orgId: b.org_id, deviceId: b.device_id, instanceId: b.instance_id, allocationId };
    const evidence = () =>
      this.db
        .selectFrom("device_provider_stop_evidence")
        .select("obligation_id")
        .where("org_id", "=", b.org_id)
        .where("device_id", "=", b.device_id)
        .where("source_kind", "=", "binding")
        .where("source_id", "=", b.id)
        .where("target_kind", "=", "tree")
        .where("target_id", "=", JSON.stringify([b.placement_id, b.tree_id]))
        .where("allocation_id", "=", allocationId)
        .where("retired_at", "is", null)
        .where("settled_at", "is", null)
        .executeTakeFirstOrThrow();
    const { obligation_id } = await evidence();
    await this.direct(
      obligation_id,
      async (signal, active, track) => {
        const check = async () => {
          active();
          requireStop((await evidence()).obligation_id === obligation_id);
          const source = await this.db
            .selectFrom("device_work_bindings")
            .selectAll()
            .where("org_id", "=", b.org_id)
            .where("device_id", "=", b.device_id)
            .where("id", "=", b.id)
            .where("status", "=", "stopping")
            .executeTakeFirstOrThrow();
          requireStop(isDeepStrictEqual(source, b));
          active();
        };
        await check();
        if (await this.destroyed(key.orgId, key.deviceId, allocationId, key.instanceId)) return;
        // stopBinding has fenced new admissions under the same row lock taken
        // FOR SHARE by admitTag. The set is now stable, including an empty set.
        await worker.route(key);
        let after: string | undefined;
        for (;;) {
          await check();
          const query = this.db
            .selectFrom("device_e2b_tags")
            .select("tag")
            .where("org_id", "=", b.org_id)
            .where("device_id", "=", b.device_id)
            .where("tree_binding_id", "=", b.id);
          const page: { tag: string }[] = await (after ? query.where("tag", ">", after) : query)
            .orderBy("tag")
            .limit(1000)
            .execute();
          if (!page.length) return;
          const send = worker.kill(
            key,
            page.map((t) => t.tag),
            signal,
            async () => {
              await check();
              await worker.route(key);
            },
          );
          track(send);
          await send;
          if (page.length < 1000) return;
          after = page.at(-1)?.tag;
        }
      },
      (_, active) => settle(active),
    );
  }

  private async destroyed(org: string, device: string, id: string, instance: string) {
    return !!(await this.db
      .selectFrom("device_create_intents as i")
      .innerJoin("device_provider_allocations as a", "a.allocation_id", "i.allocation_id")
      .select("a.allocation_id")
      .where("i.org_id", "=", org)
      .where("a.org_id", "=", org)
      .where("a.device_id", "=", device)
      .where("a.provider", "=", "device-e2b")
      .where("a.state", "=", "retired")
      .where("i.phase", "=", "deleted")
      .where("i.allocation_id", "=", id)
      .where("i.engine_resource_id", "=", instance)
      .where("a.engine_resource_id", "=", instance)
      .executeTakeFirst());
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
