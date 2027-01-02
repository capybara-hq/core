import { isDeepStrictEqual } from "node:util";
import {
  DeviceAccessError,
  parseLowerCeilingAck,
  parseMachineConsent,
  parseTreeStop,
  type SandboxHandle,
} from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import { clearStops } from "../conversations/external/service/stop-recovery.js";
import { HostPlacements } from "../device-access/host-placements.js";
import {
  HostStopRefusal,
  recheckSpec,
  recoveryOf,
  recoveryTask,
  recoveryWriter,
} from "../device-access/host-services/recovery.js";
import { acknowledgeLocalStop } from "../device-access/local-launches.js";
import { assertDeviceSettled } from "../dial-in/settlement.js";
import { ApiError } from "../errors.js";
import { audit } from "../identity/audit.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import { InvalidationHints } from "../invalidation/invalidation-hints.js";
import type { KernelLogger } from "../log.js";
import { LOCAL_DEVICE_PROVIDER } from "../sandbox/local-device-provider.js";
import { PermissionCeilingWrites } from "../sandbox/permission-ceiling-writes.js";
import { ProviderEmergencyStop } from "../sandbox/provider-emergency-stop.js";
import { DeviceProviders } from "../sandbox/providers.js";
import {
  abandonedLaunch,
  type Binding,
  databaseNow,
  type GrantJob,
  type PlacementKey,
  placement,
  stopBinding,
  withdrawnTree,
} from "./grant-lifecycle.js";
import { serverAllows } from "./owner-consent.js";
import { readStopClock, settleStop, treeStopTarget } from "./stop-evidence.js";
import { withdrawPage } from "./withdraw-authority.js";
import type { WithdrawalPage } from "./withdrawal-fence.js";

type Device = { orgId: string; deviceId: string };
type Reduction = Device & { machineId: string; epoch: string; revision: number };
const deferred = () => new Error("Device control delivery remains pending");
@Injectable()
export class GrantWorker {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(PermissionCeilingWrites) private readonly ceilings: PermissionCeilingWrites,
    @Inject(DeviceProviders) private readonly providers: DeviceProviders,
    @Inject(HostPlacements) private readonly placements: HostPlacements,
    @Inject(ProviderEmergencyStop) private readonly emergency?: ProviderEmergencyStop,
    @Inject(KERNEL_LOGGER) private readonly log?: Pick<KernelLogger, "warn">,
    @Inject(InvalidationHints) private readonly hints?: InvalidationHints,
  ) {}
  private async lock({ orgId, deviceId }: Device) {
    const d = await this.db
      .selectFrom("devices")
      .select(["owner_account_id", "provider"])
      .where("org_id", "=", orgId)
      .where("id", "=", deviceId)
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (!d) return;
    await this.ceilings.lock({ orgId, deviceId }, "device");
    await this.db
      .selectFrom("device_machines")
      .select("id")
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where((eb) =>
        eb.or([eb("revoked_at", "is", null), eb("legacy_settlement_fence", "is not", null)]),
      )
      .orderBy("id")
      .forUpdate()
      .execute();
    await assertDeviceSettled(this.db.db, orgId, deviceId);
    return d;
  }
  @Transactional()
  private async withdraw(job: WithdrawalPage) {
    return withdrawPage(this.db.db, this.outbox, this.ceilings, job);
  }
  async process(job: GrantJob | WithdrawalPage) {
    if (job.kind === "withdraw") return this.withdraw(job);
    // Expiry, reminder and refresh jobs were owed by timed grants before migration 0295. Their
    // rows are withdrawn and the timing is gone, so a leftover job is dropped, never retried.
    const kind: string = job.kind;
    if (kind === "expiry" || kind === "reminder" || kind === "refresh") {
      this.log?.warn("Dropped an obsolete device grant timing job", {
        orgId: job.orgId,
        deviceId: job.deviceId,
        kind,
      });
      return;
    }
    switch (job.kind) {
      case "abandoned":
        return this.abandoned(job);
      case "rotate":
        return this.handleRotate(job);
      case "stop":
        return this.handleStop(job);
    }
  }

  private async handleRotate(job: Extract<GrantJob, { kind: "rotate" }>) {
    let status = await this.rotation(job);
    if (typeof status === "string" && status !== "retired") {
      if (!(await this.placements.retire(job))) throw deferred();
      status = await this.rotation(job);
    }
    if (typeof status === "object") {
      // A legacy worker may have consumed the device reply without storing it.
      // Ask the original enrollment again. An archive alone proves nothing.
      if (status.verify) {
        if (!(await this.verifyStop(job, status.saved))) return;
        status = await this.rotation(job);
        if (typeof status !== "object" || status.verify) return;
      }
      try {
        await this.placements.replace(job);
      } catch (err) {
        if (!(err instanceof DeviceAccessError)) throw err;
      }
      // A successful replacement has already consumed the record. A deterministic
      // refusal leaves it visible but must not authorize another attempt.
      return this.deferRecovery(job, status.saved, true);
    }
    if (status === "retired" && !(await this.placements.replace(job))) throw deferred();
  }

  private async verifyStop(job: PlacementKey, saved: unknown) {
    try {
      return await this.placements.retire(job);
    } catch (err) {
      const refused = err instanceof HostStopRefusal;
      await this.deferRecovery(job, saved, refused);
      if (refused) return false;
      // BullMQ retries this business error without logging each offline poll.
      throw new ApiError(
        "conversation.local_service_stop_unconfirmed",
        "Waiting for a host stop receipt.",
        undefined,
        { cause: err },
      );
    }
  }

  @Transactional()
  private async deferRecovery(k: PlacementKey, saved: unknown, parked: boolean) {
    await recoveryWriter(this.db.db, k.placementId);
    await this.db
      .updateTable("device_service_placements")
      .set({
        next_spec: recheckSpec(parked),
        updated_at: sql`clock_timestamp()`,
      })
      .where("org_id", "=", k.orgId)
      .where("placement_id", "=", k.placementId)
      .where("status", "in", ["retired", "stopped"])
      .where(sql<boolean>`next_spec=${JSON.stringify(saved)}::jsonb`)
      .execute();
  }

  private async handleStop(job: Extract<GrantJob, { kind: "stop" }>) {
    const result = await this.prepare(job);
    if (!result) return;
    const { b, handle, provider } = result;
    if (provider === "device-docker") {
      if (!this.emergency || !b.docker_allocation_id) throw deferred();
      return this.emergency.dockerTree(b, async (active, delivered) =>
        this.receipt(job, b, handle, active, delivered),
      );
    }
    if (provider === "device-e2b") {
      if (!this.emergency || !b.e2b_allocation_id) throw deferred();
      return this.emergency.e2bTree(b, async (active) => this.receipt(job, b, handle, active));
    }
    const entry = this.providers.forDevice(provider);
    const impl = entry?.impl;
    if (!b.service || !b.placement_id || !b.tree_id) throw deferred();
    const work = { service: b.service, placementId: b.placement_id, treeId: b.tree_id };
    const target = treeStopTarget(b);
    // An isolated point has no lease-free binding: its stop goes straight to the kernel's own
    // direct stop (`emergency.local`), never through the point (which would refuse it).
    const isolated = entry !== undefined && this.providers.isolatedLocal?.(entry) === true;
    const stopTree = impl?.declarations.owner && !isolated ? impl.stopTree?.bind(impl) : undefined;
    const normal = stopTree
      ? async (signal: AbortSignal) => {
          parseTreeStop(await stopTree(structuredClone(handle), { ...work }, signal), work);
        }
      : undefined;
    if (
      provider === LOCAL_DEVICE_PROVIDER &&
      this.emergency &&
      target &&
      (await this.tryLocalEmergencyStop(job, b, handle, provider, work, target, normal))
    ) {
      return;
    }
    if (!normal && isolated) {
      // nothing can deliver it now (no recorded stop target or no open stop evidence): the
      // binding stays owed, visibly, instead of retrying a refusal forever
      this.log?.warn("owed tree stop not deliverable: no direct stop target or stop clock", {
        orgId: job.orgId,
        deviceId: job.deviceId,
        bindingId: b.id,
        treeId: b.tree_id,
        hasTarget: target !== undefined,
      });
      return;
    }
    if (!normal) throw deferred();
    await normal(AbortSignal.timeout(15000));
    await this.receipt(job, b, handle);
  }

  private async tryLocalEmergencyStop(
    job: Extract<GrantJob, { kind: "stop" }>,
    b: NonNullable<Awaited<ReturnType<GrantWorker["prepare"]>>>["b"],
    handle: NonNullable<Awaited<ReturnType<GrantWorker["prepare"]>>>["handle"],
    provider: string,
    work: { service: string; placementId: string; treeId: string },
    target: NonNullable<ReturnType<typeof treeStopTarget>>,
    normal: ((signal: AbortSignal) => Promise<void>) | undefined,
  ): Promise<boolean> {
    if (!this.emergency) return false;
    const clock = await readStopClock(this.db.db, target);
    if (!clock) return false;
    if (normal && (await this.emergency.control(clock, normal))) {
      await this.receipt(job, b, handle);
      return true;
    }
    await this.emergency.local(
      clock,
      `tree-${b.id}-${job.revision}`,
      async () => {
        const live = await this.prepare(job);
        if (
          !live ||
          live.provider !== provider ||
          !isDeepStrictEqual(live.handle, handle) ||
          !isDeepStrictEqual(treeStopTarget(live.b), target) ||
          live.b.service !== work.service ||
          live.b.account_id !== b.account_id ||
          live.b.instance_id !== b.instance_id ||
          !(await readStopClock(this.db.db, target))
        )
          throw deferred();
        return {
          orgId: job.orgId,
          deviceId: job.deviceId,
          accountId: b.account_id,
          machineId: target.machine_id,
          epoch: target.epoch,
          obligation: { kind: "stopTree", ...work },
        };
      },
      (active) => this.receipt(job, b, handle, active),
    );
    return true;
  }
  @Transactional()
  private async abandoned(job: Extract<GrantJob, { kind: "abandoned" }>) {
    const device = await this.lock(job);
    if (!device?.owner_account_id) return;
    const binding = await this.db
      .selectFrom("device_work_bindings")
      .selectAll()
      .where("org_id", "=", job.orgId)
      .where("device_id", "=", job.deviceId)
      .where("account_id", "=", device.owner_account_id)
      .where("id", "=", job.id)
      .where("revision", "=", job.revision)
      .select(withdrawnTree.as("withdrawn"))
      .where((eb) => eb.or([abandonedLaunch, withdrawnTree]))
      .forUpdate()
      .executeTakeFirst();
    if (binding)
      await stopBinding(
        this.db.db,
        this.outbox,
        binding,
        binding.withdrawn ? "service_withdrawn" : "launch_unconfirmed",
      );
  }
  @Transactional()
  private async rotation(k: PlacementKey) {
    const device = await this.lock(k);
    if (!device?.owner_account_id) return;
    const p =
      (await placement(this.db.db, k).executeTakeFirst()) ??
      (await this.db
        .selectFrom("device_service_placements")
        .selectAll()
        .where("org_id", "=", k.orgId)
        .where("device_id", "=", k.deviceId)
        .where("extension", "=", k.extension)
        .where("service", "=", k.service)
        .where("rotation_from", "=", k.placementId)
        .where("status", "=", "installing")
        .forUpdate()
        .executeTakeFirst());
    if (!p || p.account_id !== device.owner_account_id) return;
    const resuming = p.status === "installing" && p.rotation_from === k.placementId;
    if (p.status === "stopped") return recoveryTask(p);
    if (!resuming && !["sealed", "retiring", "retired"].includes(p.status)) return;
    const debt = await this.db
      .selectFrom("device_work_bindings")
      .select("id")
      .where("org_id", "=", k.orgId)
      .where("device_id", "=", k.deviceId)
      .where("placement_id", "=", k.placementId)
      .where("status", "!=", "stopped")
      .executeTakeFirst();
    if (debt) return;
    if (!resuming && p.status !== "retired") return p.status;
    // Only a placement handed to the machine is replaced: one never sent ran nothing to carry on.
    if (!resuming && p.install_dispatched_at === null) return;
    if (!resuming && recoveryOf(p)) return recoveryTask(p);
    // Explicit retirement archives uncertainty. It never authorizes replacement.
    // Check current consent for the desired digest, then R6 revalidates at ensure.
    const next = p.next_spec as { digest?: unknown } | null;
    const digest = next === null ? p.digest : next.digest;
    const who = { orgId: k.orgId, deviceId: k.deviceId, accountId: p.account_id };
    if (
      typeof digest !== "string" ||
      !(await serverAllows(this.db.db, who, "service", `${k.extension}.${k.service}`, digest))
    )
      return;
    return "retired";
  }
  private binding(job: Extract<GrantJob, { kind: "stop" }>) {
    return this.db
      .selectFrom("device_work_bindings")
      .selectAll()
      .where("org_id", "=", job.orgId)
      .where("device_id", "=", job.deviceId)
      .where("id", "=", job.id)
      .where("revision", "=", job.revision)
      .forUpdate()
      .executeTakeFirst();
  }
  @Transactional()
  private async prepare(job: Extract<GrantJob, { kind: "stop" }>) {
    return this.stopTarget(job);
  }
  private async stopTarget(job: Extract<GrantJob, { kind: "stop" }>, sent?: Binding) {
    const { orgId, deviceId } = job;
    const device = await this.lock(job);
    if (!device) return;
    // Receipt and mirror both take the conversation before its binding.
    if (sent?.conversation_id && sent.service === "local-agents.agents") {
      await this.db
        .selectFrom("conversations")
        .select("id")
        .where("org_id", "=", orgId)
        .where("id", "=", sent.conversation_id)
        .forUpdate()
        .executeTakeFirst();
    }
    const b = await this.binding(job);
    if (
      !b ||
      b.account_id !== device.owner_account_id ||
      b.status !== "stopping" ||
      b.tag ||
      !b.tree_id ||
      !b.placement_id
    )
      return;
    if (device.provider === "device-docker") {
      if (!b.docker_allocation_id || b.machine_id || b.epoch || b.e2b_allocation_id)
        throw deferred();
      return { b, handle: { id: b.instance_id }, provider: device.provider };
    }
    if (device.provider === "device-e2b") {
      if (!b.e2b_allocation_id || b.machine_id || b.epoch) throw deferred();
      return { b, handle: { id: b.instance_id }, provider: device.provider };
    }
    const m = await this.db
      .selectFrom("device_machines")
      .select(["id", "consent"])
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("account_id", "=", b.account_id)
      .where("revoked_at", "is", null)
      .where("legacy_settlement_fence", "is", null)
      .executeTakeFirstOrThrow();
    if (m.id !== b.machine_id || parseMachineConsent(m.consent).epoch !== b.epoch) return;
    const p = await this.db
      .selectFrom("device_service_placements")
      .selectAll()
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("placement_id", "=", b.placement_id)
      .where("machine_id", "=", m.id)
      .where("account_id", "=", b.account_id)
      .executeTakeFirstOrThrow();
    if (
      `${p.extension}.${p.service}` !== b.service ||
      p.epoch !== parseMachineConsent(m.consent).epoch ||
      p.status === "installing"
    )
      throw deferred();
    const h = await this.db
      .selectFrom("device_instances")
      .select(["handle", "provider"])
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .executeTakeFirstOrThrow();
    if (!h.handle || h.handle.id !== b.instance_id || device.provider !== h.provider)
      throw deferred();
    return {
      b,
      handle: h.handle,
      provider: h.provider,
    };
  }
  @Transactional()
  private async receipt(
    job: Extract<GrantJob, { kind: "stop" }>,
    sent: Binding,
    handle: SandboxHandle,
    active?: () => void,
    delivered = false,
  ) {
    const { instance_id: instance, machine_id: machineId } = sent;
    // The provider call ran outside our transaction. Recheck the entire target
    // under lock before the reply can settle any stop evidence.
    const result = await this.stopTarget(job, sent);
    if (!result) return;
    const { b } = result;
    if (
      !isDeepStrictEqual(result.handle, handle) ||
      b.conversation_id !== sent.conversation_id ||
      b.account_id !== sent.account_id ||
      b.instance_id !== instance ||
      b.machine_id !== machineId ||
      b.epoch !== sent.epoch ||
      b.service !== sent.service ||
      b.placement_id !== sent.placement_id ||
      b.e2b_allocation_id !== sent.e2b_allocation_id ||
      b.docker_allocation_id !== sent.docker_allocation_id ||
      b.tree_id !== sent.tree_id
    )
      return;
    active?.();
    const now = await databaseNow(this.db.db);
    await this.db
      .updateTable("device_work_bindings")
      .set({
        updated_at: now,
        status: "stopped",
        stopped_at: now,
      })
      .where("org_id", "=", job.orgId)
      .where("id", "=", b.id)
      .execute();
    const allocationId = b.docker_allocation_id ?? b.e2b_allocation_id;
    if (allocationId) {
      await this.db
        .updateTable("device_provider_stop_evidence")
        .set({ settled_at: sql<Date>`clock_timestamp()` })
        .where("org_id", "=", job.orgId)
        .where("device_id", "=", b.device_id)
        .where("source_kind", "=", "binding")
        .where("source_id", "=", b.id)
        .where("target_kind", "=", "tree")
        .where("target_id", "=", JSON.stringify([b.placement_id, b.tree_id]))
        .where("allocation_id", "=", allocationId)
        .where("retired_at", "is", null)
        .where("settled_at", "is", null)
        .returning("obligation_id")
        .executeTakeFirstOrThrow();
      if (delivered && b.docker_allocation_id) {
        // Stopping fences tag inserts. Commit the exact launch audits with the receipt.
        const tags = await this.db
          .selectFrom("device_docker_service_tags")
          .select("tag")
          .where("org_id", "=", job.orgId)
          .where("device_id", "=", b.device_id)
          .where("binding_id", "=", b.id)
          .execute();
        for (const { tag } of tags) {
          active?.();
          await audit(this.db.db, {
            orgId: job.orgId,
            action: "device.docker_service_stop",
            target: b.id,
            detail: { deviceId: b.device_id, allocationId, tag },
          });
        }
      }
    } else {
      await settleStop(this.db.db, treeStopTarget(b));
      const cleared =
        b.conversation_id &&
        b.tree_id &&
        b.service === "local-agents.agents" &&
        (await clearStops(
          { db: this.db, outbox: this.outbox },
          { orgId: job.orgId, conversationId: b.conversation_id },
        ));
      await acknowledgeLocalStop(this.db.db, b, this.hints, !!cleared);
    }
    await this.db
      .deleteFrom("device_work_dependencies")
      .where("org_id", "=", job.orgId)
      .where("binding_id", "=", b.id)
      .execute();
    active?.();
  }
  async lower(job: Reduction) {
    const pending = await this.reduction(job);
    if (!pending) return;
    const provider = this.providers.forDevice(pending.provider)?.impl;
    if (!provider?.lowerCeiling || !provider.declarations.owner) throw deferred();
    const report = await provider.lowerCeiling(
      { orgId: job.orgId, deviceId: job.deviceId, handle: null },
      structuredClone(pending.head.lower),
      AbortSignal.timeout(15000),
    );
    parseLowerCeilingAck(report, pending.head.expected);
    await this.reduction(job, pending.head);
  }
  @Transactional()
  private async reduction(job: Reduction, ack?: unknown) {
    const { orgId, deviceId, machineId, epoch, revision } = job;
    const device = await this.lock(job);
    if (!device) return;
    const m = await this.db
      .selectFrom("device_machines")
      .selectAll()
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("id", "=", machineId)
      .where("revoked_at", "is", null)
      .where("legacy_settlement_fence", "is", null)
      .forUpdate()
      .executeTakeFirst();
    if (
      !m ||
      m.account_id !== device.owner_account_id ||
      parseMachineConsent(m.consent).epoch !== epoch
    )
      return;
    const [head, ...tail] = m.pending_ceiling_reductions;
    if (!head || head.expected.epoch !== epoch || head.expected.revision > revision) return;
    if (head.expected.revision !== revision) throw deferred();
    if (!ack) return { provider: device.provider, head };
    if (!isDeepStrictEqual(ack, head)) throw deferred();
    await this.db
      .updateTable("device_machines")
      .set({ pending_ceiling_reductions: JSON.stringify(tail) })
      .where("org_id", "=", orgId)
      .where("id", "=", machineId)
      .execute();
  }
}
