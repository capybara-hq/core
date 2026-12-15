import { isDeepStrictEqual } from "node:util";
import {
  isSandboxGoneError,
  parseLowerCeilingAck,
  parseMachineConsent,
  parseRefreshAck,
  parseTreeStop,
} from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import { HostPlacements } from "../device-access/host-placements.js";
import { assertDeviceSettled } from "../dial-in/settlement.js";
import { audit } from "../identity/audit.js";
import { InboxItemsService } from "../inbox/inbox-items.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import { PermissionCeilingWrites } from "../sandbox/permission-ceiling-writes.js";
import { DeviceProviders } from "../sandbox/providers.js";
import { ServiceNetworks } from "../sandbox/service-networks.js";
import {
  abandonedLaunch,
  type Binding,
  changeAuthority,
  databaseNow,
  deadlineFor,
  type GrantJob,
  owe,
  type PlacementKey,
  placement,
  reminderAt,
  stopBinding,
  withdrawnTree,
} from "./grant-lifecycle.js";
import { liveDelegation } from "./live-delegation.js";
import { serverAllows } from "./owner-consent.js";
import { settleStop, treeStopTarget } from "./stop-evidence.js";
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
    @Inject(ServiceNetworks) private readonly networks: ServiceNetworks,
    @Inject(InboxItemsService) private readonly inbox: InboxItemsService,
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
  async process(job: GrantJob | WithdrawalPage, jobId?: string) {
    if (job.kind === "withdraw") return this.withdraw(job);
    switch (job.kind) {
      case "abandoned":
        return this.abandoned(job);
      case "expiry":
      case "reminder":
        return this.timed(job, jobId);
      case "rotate": {
        const status = await this.rotation(job);
        if (!status) return;
        if (status !== "retired") {
          if (!(await this.placements.retire(job))) throw deferred();
          if ((await this.rotation(job)) !== "retired") return;
        }
        if (!(await this.placements.replace(job))) throw deferred();
        return;
      }
      default: {
        const result = await this.prepare(job);
        if (!result) return;
        const { b, handle, provider, deadline } = result;
        const impl = this.providers.forDevice(provider)?.impl;
        if (!impl?.declarations.owner) throw deferred();
        const signal = AbortSignal.timeout(15000);
        const work = b.tag
          ? { tag: b.tag }
          : {
              service: b.service ?? "",
              placementId: b.placement_id ?? "",
              treeId: b.tree_id ?? "",
            };
        if (job.kind === "refresh") {
          if (!impl.refreshDeadline || !deadline) throw deferred();
          const refresh = { work, deadline };
          try {
            parseRefreshAck(
              await impl.refreshDeadline(handle, structuredClone(refresh), signal),
              refresh,
            );
          } catch (error) {
            // A missing target is not a stop receipt. Fence the exact revision
            // before requesting its tombstone, including a possibly queued launch.
            if (!isSandboxGoneError(error)) throw error;
            await this.prepare(job, true);
            return;
          }
        } else {
          if (!impl.stopTree || work.treeId === undefined) throw deferred();
          parseTreeStop(await impl.stopTree(handle, { ...work }, signal), work);
        }
        await this.receipt(job, b);
      }
    }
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
  private async timed(job: Extract<GrantJob, { kind: "expiry" | "reminder" }>, jobId?: string) {
    const { orgId, deviceId, id, revision, expiresAt } = job;
    const d = await this.lock(job);
    if (!d) return;
    const g = await this.db
      .selectFrom("device_delegations")
      .selectAll()
      .where("org_id", "=", orgId)
      .where("id", "=", id)
      .where("device_id", "=", deviceId)
      .where("revision", "=", revision)
      .where("revoked_at", "is", null)
      .forUpdate()
      .executeTakeFirst();
    if (!g || g.expires_at?.getTime() !== expiresAt) return;
    const now = await databaseNow(this.db.db);
    const due = job.kind === "expiry" ? expiresAt : reminderAt(expiresAt);
    // Alternate IDs so an early delivery cannot deduplicate its successor against the active job.
    if (now.getTime() < due)
      return owe(
        this.outbox,
        job,
        new Date(Math.max(due, Date.now() + 1000)),
        jobId?.endsWith("-early") ? "later" : "early",
      );
    const accountId = g.account_id;
    if (now.getTime() >= expiresAt) {
      await this.db
        .updateTable("device_delegations")
        .set({ revoked_at: now, revoked_reason: "expired" })
        .where("org_id", "=", orgId)
        .where("id", "=", id)
        .execute();
      await changeAuthority(this.db.db, this.outbox, orgId, "delegation", id, "expired");
      await this.networks.invalidate(orgId, deviceId);
      await this.ceilings.publishLocked({ orgId, deviceId }, "device", false);
      await audit(this.db.db, {
        orgId,
        action: "device.delegation_expired",
        target: id,
        detail: { revision, deviceId },
      });
      return;
    }
    if (g.reminded_revision === revision || d.owner_account_id !== accountId) return;
    const live = await liveDelegation(this.db.db, {
      orgId,
      deviceId,
      accountId,
      ...(g.task_id ? { taskId: g.task_id } : { rootConversationId: g.conversation_id ?? "" }),
    });
    if (live?.id !== id || live.revision !== revision) return;
    await this.inbox.post(
      { kind: "kernel" },
      {
        orgId,
        accountId,
        kind: "device_grant_expiring",
        dedupeKey: `device-grant-${id}-${revision}`,
        title: { en: "Device access expires soon", zh: "设备授权即将到期" },
        body: {
          en: "Review and renew access to keep dependent work running.",
          zh: "请查看并续期，以便正在使用此授权的任务继续运行。",
        },
        link: `/devices/${encodeURIComponent(deviceId)}`,
      },
    );
    await this.db
      .updateTable("device_delegations")
      .set({ reminded_revision: revision })
      .where("org_id", "=", orgId)
      .where("id", "=", id)
      .execute();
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
  private binding(job: Extract<GrantJob, { kind: "refresh" | "stop" }>) {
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
  private async prepare(job: Extract<GrantJob, { kind: "refresh" | "stop" }>, gone = false) {
    const { orgId, deviceId } = job;
    const device = await this.lock(job);
    if (!device) return;
    // A task edit takes its grant first, command settlement takes its journal row first.
    // Use the same order before the binding lock to avoid a lock inversion on expiry.
    if (job.kind === "refresh") {
      await this.db
        .selectFrom("device_delegations as g")
        .innerJoin("device_work_dependencies as d", (j) =>
          j.onRef("d.org_id", "=", "g.org_id").onRef("d.authority_id", "=", "g.id"),
        )
        .select("g.id")
        .where("g.org_id", "=", orgId)
        .where("g.device_id", "=", deviceId)
        .where("d.binding_id", "=", job.id)
        .where("d.authority_kind", "=", "delegation")
        .forShare("g")
        .execute();
      await this.db
        .selectFrom("sandbox_operation_intents as i")
        .innerJoin("device_work_bindings as b", (j) =>
          j
            .onRef("b.org_id", "=", "i.org_id")
            .onRef("b.device_id", "=", "i.device_id")
            .onRef("b.tag", "=", "i.tag")
            .onRef("b.instance_id", "=", "i.instance_id"),
        )
        .select("i.operation_id")
        .where("i.org_id", "=", orgId)
        .where("i.device_id", "=", deviceId)
        .where("b.id", "=", job.id)
        .forUpdate("i")
        .execute();
    }
    const b = await this.binding(job);
    if (
      !b ||
      b.account_id !== device.owner_account_id ||
      b.status === "stopped" ||
      (job.kind === "stop") !== (b.status === "stopping")
    )
      return;
    const now = await databaseNow(this.db.db);
    if (job.kind === "refresh") {
      if (gone) {
        await stopBinding(this.db.db, this.outbox, b, "refresh_target_gone");
        return;
      }
      if (!b.deadline) return;
      if (b.deadline <= now) {
        await stopBinding(this.db.db, this.outbox, b, "expired");
        return;
      }
      if (b.acked_revision === b.revision) return;
      if (b.status === "dispatching" && b.tree_id) throw deferred();
    }
    const command = b.tag
      ? await this.db
          .selectFrom("sandbox_operation_intents")
          .selectAll()
          .where("org_id", "=", orgId)
          .where("device_id", "=", deviceId)
          .where("instance_id", "=", b.instance_id)
          .where("tag", "=", b.tag)
          .where("legacy", "=", false)
          .executeTakeFirstOrThrow()
      : undefined;
    if (command && job.kind === "stop") return;
    if (job.kind === "refresh") {
      const dep = await this.db
        .selectFrom("device_work_dependencies")
        .select(["authority_id", "revision"])
        .where("org_id", "=", orgId)
        .where("binding_id", "=", b.id)
        .where("authority_kind", "=", "delegation")
        .executeTakeFirst();
      if (dep) {
        const grant = await this.db
          .selectFrom("device_delegations")
          .select(["id", "task_id", "conversation_id"])
          .where("org_id", "=", orgId)
          .where("device_id", "=", deviceId)
          .where("id", "=", dep.authority_id)
          .where("revision", "=", dep.revision)
          .where("revoked_at", "is", null)
          .where("expires_at", ">", sql<Date>`clock_timestamp()`)
          .forShare()
          .executeTakeFirst();
        if (!grant) {
          await stopBinding(this.db.db, this.outbox, b, "authority_lost");
          return;
        }
        const live = await liveDelegation(this.db.db, {
          orgId,
          deviceId,
          accountId: b.account_id,
          ...(grant.task_id
            ? { taskId: grant.task_id }
            : { rootConversationId: grant.conversation_id ?? "" }),
        });
        if (live?.id !== grant.id || live.revision !== dep.revision) throw deferred();
      }
    }
    const m = await this.db
      .selectFrom("device_machines")
      .select(["id", "consent", "pending_ceiling_reductions"])
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .where("account_id", "=", b.account_id)
      .where("revoked_at", "is", null)
      .where("legacy_settlement_fence", "is", null)
      .executeTakeFirstOrThrow();
    if (m.id !== b.machine_id || parseMachineConsent(m.consent).epoch !== b.epoch) return;
    if (job.kind === "refresh" && m.pending_ceiling_reductions.length) throw deferred();
    const who = { orgId, deviceId, accountId: b.account_id };
    if (command) {
      if (
        command.instance_machine_id !== m.id ||
        !["dispatching", "started-or-unknown", "background-running"].includes(command.state)
      )
        return;
      if (
        command.rules.outsideSandbox &&
        !(await serverAllows(this.db.db, who, "outsideSandbox"))
      ) {
        await stopBinding(this.db.db, this.outbox, b, "outside_withdrawn");
        return;
      }
    } else {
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
      if (
        job.kind === "refresh" &&
        ((p.status !== "ready" && p.status !== "sealed") ||
          !(await serverAllows(this.db.db, who, "service", b.service ?? "", p.digest)))
      ) {
        await stopBinding(this.db.db, this.outbox, b, "service_withdrawn");
        return;
      }
    }
    const h = await this.db
      .selectFrom("device_instances")
      .select(["handle", "provider", "created_at"])
      .where("org_id", "=", orgId)
      .where("device_id", "=", deviceId)
      .executeTakeFirstOrThrow();
    if (
      !h.handle ||
      h.handle.id !== b.instance_id ||
      device.provider !== h.provider ||
      (command && command.instance_created_at?.getTime() !== h.created_at.getTime())
    )
      throw deferred();
    return {
      b,
      handle: h.handle,
      provider: h.provider,
      deadline: job.kind === "refresh" ? deadlineFor(b, await databaseNow(this.db.db)) : undefined,
    };
  }
  @Transactional()
  private async receipt(job: Extract<GrantJob, { kind: "refresh" | "stop" }>, sent: Binding) {
    const { instance_id: instance, machine_id: machineId } = sent;
    if (!machineId || !(await this.lock(job))) return;
    const current = await this.db
      .selectFrom("device_machines as m")
      .leftJoin("device_instances as i", (j) =>
        j.onRef("i.org_id", "=", "m.org_id").onRef("i.device_id", "=", "m.device_id"),
      )
      .select(["i.handle", "m.consent"])
      .where("m.id", "=", machineId)
      .where("m.org_id", "=", job.orgId)
      .where("m.device_id", "=", job.deviceId)
      .where("m.revoked_at", "is", null)
      .executeTakeFirst();
    // A replacement can echo the same tree ID. Only continuity proof or owner
    // retirement can settle detached work. Handle changes alone still allow stops.
    if (!current || (job.kind === "refresh" && current.handle?.id !== instance)) return;
    const b = await this.binding(job);
    if (
      !b ||
      b.instance_id !== instance ||
      b.machine_id !== machineId ||
      (job.kind === "stop" &&
        (b.epoch !== sent.epoch ||
          parseMachineConsent(current.consent).epoch !== sent.epoch ||
          b.service !== sent.service ||
          b.placement_id !== sent.placement_id ||
          b.tree_id !== sent.tree_id)) ||
      b.status === "stopped" ||
      (b.status === "stopping") !== (job.kind === "stop")
    )
      return;
    const now = await databaseNow(this.db.db);
    await this.db
      .updateTable("device_work_bindings")
      .set({
        updated_at: now,
        ...(job.kind === "stop"
          ? { status: "stopped" as const, stopped_at: now }
          : { acked_revision: b.revision }),
      })
      .where("org_id", "=", job.orgId)
      .where("id", "=", b.id)
      .execute();
    if (job.kind === "stop") {
      await settleStop(this.db.db, treeStopTarget(b));
      await this.db
        .deleteFrom("device_work_dependencies")
        .where("org_id", "=", job.orgId)
        .where("binding_id", "=", b.id)
        .execute();
    }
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
