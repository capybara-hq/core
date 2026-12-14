import { randomUUID } from "node:crypto";
import {
  DeviceAccessError,
  type DeviceServiceSpec,
  deviceServiceFilesDigest,
  deviceServiceId,
} from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import { changeAuthority, sealPlacement } from "../devices/grant-lifecycle.js";
import {
  type DeviceOwner,
  readEnrollment,
  requireEnrollment,
  serverAllows,
  staleDecision,
} from "../devices/owner-consent.js";
import { OwnerLock } from "../devices/owner-lock.js";
import { audit } from "../identity/audit.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import { MAINTENANCE_QUEUE_NAME } from "../runtime/maintenance-queue.js";
import { PermissionAuthorityLock } from "../sandbox/permission-authority-lock.js";
import type { DeviceAccessCaller } from "./device-access.service.js";
import { lockHostDevice } from "./host-gate.js";

export function hostPlan(caller: DeviceAccessCaller, spec: DeviceServiceSpec) {
  const { extension, services, hostServices, sha256, revision } = caller;
  return {
    caller: { extension, services, hostServices, sha256, revision, loopbackPorts: false },
    spec: {
      ...spec,
      files: Object.fromEntries(
        Object.entries(spec.files).map(([key, value]) => [
          key,
          Buffer.from(value).toString("base64"),
        ]),
      ),
    },
    digest: deviceServiceFilesDigest(spec.files),
    service: deviceServiceId(extension, spec.name),
  };
}
export type HostPlan = ReturnType<typeof hostPlan>;
export function unpack(plan: HostPlan) {
  const spec = {
    ...plan.spec,
    files: Object.fromEntries(
      Object.entries(plan.spec.files).map(([key, value]) => [key, Buffer.from(value, "base64")]),
    ),
  };
  if (
    deviceServiceFilesDigest(spec.files) !== plan.digest ||
    deviceServiceId(plan.caller.extension, spec.name) !== plan.service
  )
    throw staleDecision();
  return { caller: plan.caller as DeviceAccessCaller, spec };
}
type Start = HostPlan & {
  machineId: string;
  epoch: string;
  ceilingRevision: number;
  revisions: number[];
};
export const missing = () =>
  new DeviceAccessError(
    "host_consent_missing",
    "Review this service and its files in your device settings before starting it.",
  );
export const restarting = () =>
  new DeviceAccessError(
    "host_service_restarting",
    "The local agent service is restarting. Check its status before continuing.",
  );
@Injectable()
export class HostIntents {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(PermissionAuthorityLock) private readonly authority: PermissionAuthorityLock,
    @Inject(OwnerLock) private readonly owners: OwnerLock,
    @Inject(OutboxService) private readonly outbox: OutboxService,
  ) {}
  private rows(w: DeviceOwner, m: string, e: string) {
    return this.db
      .selectFrom("device_owner_consents")
      .selectAll()
      .where("org_id", "=", w.orgId)
      .where("device_id", "=", w.deviceId)
      .where("account_id", "=", w.accountId)
      .where("machine_id", "=", m)
      .where("epoch", "=", e)
      .orderBy("revision", "desc");
  }
  private async latest(w: DeviceOwner, m: string, e: string, service: string) {
    const rows = await this.rows(w, m, e).execute();
    return [
      rows.find((r) => r.kind === "hostServices"),
      rows.find((r) => r.kind === "service" && r.service === service),
    ];
  }
  @Transactional()
  async prepare(w: DeviceOwner, plan: HostPlan, interactive: boolean, rotation?: string) {
    await lockHostDevice(this.db.db, this.authority, w);
    const current = await readEnrollment(this.db.db, w);
    if (!current?.ceiling.hostServices) throw missing();
    const {
      machineId,
      ceiling: { epoch, revision: ceilingRevision },
    } = current;
    const {
      service,
      digest,
      caller: { extension },
      spec,
    } = plan;
    if (!(await serverAllows(this.db.db, w, "service", service, digest))) {
      if (!interactive) throw missing();
      const revisions = (await this.latest(w, machineId, epoch, service)).map(
        (r) => r?.revision ?? 0,
      );
      const scope: Start = { ...plan, machineId, epoch, ceilingRevision, revisions };
      await this.db
        .updateTable("device_host_decisions")
        .set({ closed_at: new Date() })
        .where("org_id", "=", w.orgId)
        .where("device_id", "=", w.deviceId)
        .where("kind", "=", "start")
        .where(sql<string>`scope->>'service'`, "=", service)
        .where("closed_at", "is", null)
        .execute();
      await this.db
        .insertInto("device_host_decisions")
        .values({
          id: randomUUID(),
          org_id: w.orgId,
          device_id: w.deviceId,
          account_id: w.accountId,
          scope: JSON.stringify(scope),
          kind: "start",
          expires_at: new Date(Date.now() + 600000),
        })
        .execute();
      return null;
    }
    const old = await this.db
      .selectFrom("device_service_placements")
      .selectAll()
      .where("org_id", "=", w.orgId)
      .where("device_id", "=", w.deviceId)
      .where("extension", "=", extension)
      .where("service", "=", spec.name)
      .forUpdate()
      .executeTakeFirst();
    if (rotation && old?.placement_id !== rotation && old?.rotation_from !== rotation)
      throw staleDecision();
    if (old?.status === "retired" && !rotation) throw restarting();
    if (old && old.status !== "stopped" && old.status !== "retired") {
      if (old.status === "retiring") throw restarting();
      const prior = old.spec as HostPlan;
      if (
        old.machine_id !== machineId ||
        old.epoch !== epoch ||
        old.account_id !== w.accountId ||
        old.digest !== digest ||
        prior.caller.sha256 !== plan.caller.sha256 ||
        prior.caller.revision?.sha512 !== plan.caller.revision?.sha512 ||
        prior.spec.entry !== spec.entry ||
        JSON.stringify(prior.spec.args) !== JSON.stringify(spec.args)
      ) {
        if (old.status !== "ready") throw staleDecision();
        await this.db
          .updateTable("device_service_placements")
          .set({ next_spec: JSON.stringify(plan) })
          .where("org_id", "=", w.orgId)
          .where("placement_id", "=", old.placement_id)
          .execute();
        await sealPlacement(
          this.db.db,
          this.outbox,
          {
            orgId: w.orgId,
            deviceId: w.deviceId,
            extension,
            service: spec.name,
            placementId: old.placement_id,
          },
          old.machine_id !== machineId || old.epoch !== epoch
            ? "enrollment_changed"
            : "digest_changed",
        );
        return "rotating" as const;
      }
      return {
        placementId: old.placement_id,
        generation: old.generation,
        sealed: old.status === "sealed",
      };
    }
    if (rotation && old?.placement_id !== rotation) throw staleDecision();
    const placementId = randomUUID(),
      generation = (old?.generation ?? 0) + 1;
    const values = {
      account_id: w.accountId,
      machine_id: machineId,
      epoch,
      digest,
      placement_id: placementId,
      generation,
      rotation_from: rotation ?? null,
      next_spec: null,
      spec: JSON.stringify(plan),
      install_dispatched_at: null,
      status: "installing" as const,
      reservations: 0,
      updated_at: new Date(),
    };
    if (old)
      await this.db
        .updateTable("device_service_placements")
        .set(values)
        .where("org_id", "=", w.orgId)
        .where("placement_id", "=", old.placement_id)
        .execute();
    else
      await this.db
        .insertInto("device_service_placements")
        .values({
          ...values,
          org_id: w.orgId,
          device_id: w.deviceId,
          extension,
          service: spec.name,
        })
        .execute();
    return { placementId, generation, sealed: false };
  }

  async list(w: DeviceOwner) {
    if (!(await readEnrollment(this.db.db, w))) throw staleDecision();
    const rows = await this.db
      .selectFrom("device_host_decisions")
      .select(["id", "scope", "expires_at"])
      .where("org_id", "=", w.orgId)
      .where("device_id", "=", w.deviceId)
      .where("account_id", "=", w.accountId)
      .where("kind", "=", "start")
      .where("closed_at", "is", null)
      .where("expires_at", ">", new Date())
      .execute();
    return {
      pending: rows.map((r) => ({
        intentId: r.id,
        service: (r.scope as Start).service,
        digest: (r.scope as Start).digest,
        expiresAt: r.expires_at?.getTime(),
      })),
    };
  }
  @Transactional()
  async decide(w: DeviceOwner, intentId: string, allow: boolean) {
    await this.owners.lock(w);
    const r = await this.db
      .updateTable("device_host_decisions")
      .set({ closed_at: new Date(), decision: JSON.stringify({ actor: w.accountId, allow }) })
      .where("org_id", "=", w.orgId)
      .where("device_id", "=", w.deviceId)
      .where("account_id", "=", w.accountId)
      .where("kind", "=", "start")
      .where("id", "=", intentId)
      .where("closed_at", "is", null)
      .where("expires_at", ">", sql<Date>`clock_timestamp()`)
      .returning("scope")
      .executeTakeFirst();
    if (!r) throw staleDecision();
    const scope = r.scope as Start;
    unpack(scope);
    const { machineId, epoch, service, digest } = scope;
    const current = await requireEnrollment(this.db.db, w, scope);
    if (!current.ceiling.hostServices) throw staleDecision();
    const evidence = { intentId, service, digest, allow, accountId: w.accountId, machineId, epoch };
    if (allow) {
      const prior = await this.latest(w, machineId, epoch, service);
      for (const [index, kind] of (["hostServices", "service"] as const).entries()) {
        const prev = prior[index];
        if ((prev?.revision ?? 0) !== scope.revisions[index]) throw staleDecision();
        if (prev && !prev.revoked_at) {
          if (index === 0) continue;
          await this.db
            .updateTable("device_owner_consents")
            .set({ revoked_at: new Date(), revoked_reason: "replaced" })
            .where("org_id", "=", w.orgId)
            .where("id", "=", prev.id)
            .execute();
          await changeAuthority(
            this.db.db,
            this.outbox,
            w.orgId,
            "service-consent",
            prev.id,
            "consent_superseded",
          );
        }
        await this.db
          .insertInto("device_owner_consents")
          .values({
            id: randomUUID(),
            org_id: w.orgId,
            account_id: w.accountId,
            device_id: w.deviceId,
            kind,
            machine_id: machineId,
            epoch,
            revision: (prev?.revision ?? 0) + 1,
            decision: JSON.stringify(evidence),
            ...(index === 1 && { service, files_digest: digest }),
          })
          .execute();
      }
      // Rotation must remain owed even if the one-shot start job never reaches prepare.
      const extension = scope.caller.extension;
      const old = await this.db
        .selectFrom("device_service_placements")
        .selectAll()
        .where("org_id", "=", w.orgId)
        .where("device_id", "=", w.deviceId)
        .where("extension", "=", extension)
        .where("service", "=", scope.spec.name)
        .forUpdate()
        .executeTakeFirst();
      if (
        old &&
        old.status !== "stopped" &&
        (old.digest !== digest || old.machine_id !== machineId || old.epoch !== epoch)
      ) {
        await this.db
          .updateTable("device_service_placements")
          .set({ next_spec: JSON.stringify(scope) })
          .where("org_id", "=", w.orgId)
          .where("placement_id", "=", old.placement_id)
          .execute();
        await sealPlacement(
          this.db.db,
          this.outbox,
          {
            orgId: w.orgId,
            deviceId: w.deviceId,
            extension,
            service: scope.spec.name,
            placementId: old.placement_id,
          },
          old.machine_id !== machineId || old.epoch !== epoch
            ? "enrollment_changed"
            : "digest_changed",
        );
      }
      await this.outbox.add({
        queue: MAINTENANCE_QUEUE_NAME,
        name: "device-host-intent",
        orgId: w.orgId,
        jobId: `device-host-intent-${intentId}`,
        data: { orgId: w.orgId, intentId },
      });
    }
    await audit(this.db.db, {
      orgId: w.orgId,
      actorAccountId: w.accountId,
      action: "device.host_service.decision",
      target: w.deviceId,
      detail: evidence,
    });
    return { intentId, allow };
  }
  @Transactional()
  async claim(orgId: string, id: string) {
    const row = await this.db
      .updateTable("device_host_decisions")
      .set({ dispatched_at: new Date() })
      .where("org_id", "=", orgId)
      .where("id", "=", id)
      .where("kind", "=", "start")
      .where("dispatched_at", "is", null)
      .where("expires_at", ">", new Date())
      .where(sql<string>`decision->>'allow'`, "=", "true")
      .returningAll()
      .executeTakeFirst();
    if (!row) return;
    const scope = row.scope as Start;
    const who = { orgId, deviceId: row.device_id, accountId: row.account_id };
    await requireEnrollment(this.db.db, who, scope);
    if (!(await serverAllows(this.db.db, who, "service", scope.service, scope.digest)))
      throw staleDecision();
    return { ...who, ...unpack(scope) };
  }
}
