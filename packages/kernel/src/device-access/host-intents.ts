import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  DeviceAccessError,
  type DeviceServiceSpec,
  deviceServiceFilesDigest,
  deviceServiceId,
} from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { type Selectable, sql } from "kysely";
import { externalCallJob } from "../conversations/external/external-calls.js";
import type { KernelDatabase, KernelSchemaDb } from "../db/kernel-schema.js";
import { changeAuthority, sealPlacement } from "../devices/grant-lifecycle.js";
import {
  type DeviceOwner,
  readEnrollment,
  requireEnrollment,
  serverAllows,
  staleDecision,
} from "../devices/owner-consent.js";
import { OwnerLock } from "../devices/owner-lock.js";
import { ApiError } from "../errors.js";
import { audit } from "../identity/audit.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import { publishConversationState } from "../invalidation/audiences.js";
import { InvalidationHints } from "../invalidation/invalidation-hints.js";
import { MAINTENANCE_QUEUE_NAME } from "../runtime/maintenance-queue.js";
import { PermissionAuthorityLock } from "../sandbox/permission-authority-lock.js";
import type { DeviceAccessCaller } from "./device-access.service.js";
import { LOCAL_SERVICE } from "./host-decisions.js";
import { lockHostDevice } from "./host-gate.js";
import {
  checkReviewHistory,
  handlesRecovery,
  prepareRecovery,
  recoveryOf,
  recoveryWriter,
  workerRecovery,
} from "./host-services/recovery.js";
import type { HostInvocation } from "./person-handles.js";

export function hostPlan(caller: DeviceAccessCaller, spec: DeviceServiceSpec) {
  const { extension, services, hostServices, sha256, revision, localReadGrant } = caller;
  const service = deviceServiceId(extension, spec.name);
  return {
    caller: {
      extension,
      services,
      hostServices,
      sha256,
      revision,
      loopbackPorts: false,
      ...(service === LOCAL_SERVICE && localReadGrant && { localReadGrant }),
    },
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
    service,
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
export const missing = (review?: "startReviewRequested") =>
  new DeviceAccessError(
    "host_consent_missing",
    "Review this service and its files in your device settings before starting it.",
    review === "startReviewRequested" ? { startReviewRequested: true } : undefined,
  );
export const restarting = () =>
  new DeviceAccessError(
    "host_service_restarting",
    "The local agent service is restarting. Check its status before continuing.",
  );
/** Only the exact kernel-issued first-message invocation can wait for this decision. */
export async function firstConsent(
  db: KernelSchemaDb,
  orgId: string,
  conversationId: string,
  messageId: string,
) {
  const row = await db
    .selectFrom("device_host_decisions")
    .select([
      "device_id",
      "account_id",
      "scope",
      "decision",
      "closed_at",
      "id",
      sql<boolean>`expires_at>clock_timestamp()`.as("live"),
    ])
    .where("org_id", "=", orgId)
    .where("conversation_id", "=", conversationId)
    .where("turn_id", "=", messageId)
    .where("kind", "=", "start")
    .where(sql<string>`scope->>'service'`, "=", LOCAL_SERVICE)
    .orderBy("created_at", "desc")
    .executeTakeFirst();
  if (!row) return;
  const scope = row.scope as Start;
  const decision = row.decision as { actor: string; allow: boolean } | null;
  // A fresh launch must still be live at ensure. An existing message claim is
  // governed by recoverMessage, which alone can admit its exact refusal again.
  const claimed =
    !row.live &&
    (await db
      .selectFrom("device_host_decisions")
      .select("id")
      .where("org_id", "=", orgId)
      .where("conversation_id", "=", conversationId)
      .where("turn_id", "=", messageId)
      .where("device_id", "=", row.device_id)
      .where("account_id", "=", row.account_id)
      .where("kind", "=", "message")
      .executeTakeFirst());
  let state: "approved" | "pending" | "denied" = "denied";
  if (decision?.allow === true && decision.actor === row.account_id && (row.live || claimed)) {
    state = "approved";
  } else if (!row.closed_at && row.live) {
    state = "pending";
  }
  return {
    state,
    id: row.id,
    live: row.live,
    ceilingRevision: scope.ceilingRevision,
    digest: scope.digest,
    machineId: scope.machineId,
    epoch: scope.epoch,
    deviceId: row.device_id,
    accountId: row.account_id,
  };
}
@Injectable()
export class HostIntents {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(PermissionAuthorityLock) private readonly authority: PermissionAuthorityLock,
    @Inject(OwnerLock) private readonly owners: OwnerLock,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(InvalidationHints) private readonly hints: InvalidationHints,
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
  private async requestStartConsent(
    w: DeviceOwner,
    plan: HostPlan,
    machineId: string,
    epoch: string,
    ceilingRevision: number,
    first: { conversationId: string; messageId: string } | undefined,
  ): Promise<"startReviewRequested" | { intentId: string }> {
    const revisions = (await this.latest(w, machineId, epoch, plan.service)).map(
      (r) => r?.revision ?? 0,
    );
    const scope: Start = { ...plan, machineId, epoch, ceilingRevision, revisions };
    const serialized = JSON.stringify(scope);
    // Refreshing a page must not invalidate the owner's open review or renew its deadline.
    // Conversation starts keep their own message binding and expiry job.
    if (!first) {
      const pending = await this.db
        .selectFrom("device_host_decisions")
        .select("id")
        .where("org_id", "=", w.orgId)
        .where("device_id", "=", w.deviceId)
        .where("account_id", "=", w.accountId)
        .where("kind", "=", "start")
        .where("conversation_id", "is", null)
        .where("turn_id", "is", null)
        .where("closed_at", "is", null)
        .where("decision", "is", null)
        .where("expires_at", ">", sql<Date>`clock_timestamp()`)
        .where(sql<boolean>`scope = ${serialized}::jsonb`)
        .limit(2)
        .execute();
      // Never pick an arbitrary review or replace ambiguous outstanding requests.
      if (pending.length > 1) throw missing();
      if (pending[0]) return { intentId: pending[0].id };
    }
    const id = randomUUID();
    await this.db
      .updateTable("device_host_decisions")
      .set({ closed_at: sql<Date>`clock_timestamp()` })
      .where("org_id", "=", w.orgId)
      .where("device_id", "=", w.deviceId)
      .where("kind", "=", "start")
      .where(sql<string>`scope->>'service'`, "=", plan.service)
      .where("conversation_id", "is", null)
      .where("closed_at", "is", null)
      .execute();
    const created = await this.db
      .insertInto("device_host_decisions")
      .values({
        id,
        ...(first && { conversation_id: first.conversationId, turn_id: first.messageId }),
        org_id: w.orgId,
        device_id: w.deviceId,
        account_id: w.accountId,
        scope: serialized,
        kind: "start",
        expires_at: sql<Date>`clock_timestamp()+interval '10 minutes'`,
      })
      .returning("expires_at")
      .executeTakeFirstOrThrow();
    if (!created.expires_at) throw staleDecision();
    if (!first) return { intentId: id };
    publishConversationState(this.hints, w.accountId);
    await this.outbox.add({
      ...externalCallJob(
        { orgId: w.orgId, conversationId: first.conversationId, call: "start", seq: 1 },
        `consent-${id}-expiry`,
      ),
      runAt: created.expires_at,
    });
    return "startReviewRequested";
  }

  private async prepareExistingPlacement(
    w: DeviceOwner,
    old: Selectable<KernelDatabase["device_service_placements"]>,
    plan: HostPlan,
    enrollment: { machineId: string; epoch: string; ceilingRevision: number },
    rotation: string | undefined,
    first: { conversationId: string; messageId: string } | undefined,
    prior: Awaited<ReturnType<typeof firstConsent>>,
    invocation: HostInvocation | undefined,
    action: "setup" | "passive",
  ): Promise<
    | "installing"
    | "retiring"
    | "rotating"
    | { placementId: string; generation: number; sealed: boolean; ready: boolean }
  > {
    const { machineId, epoch, ceilingRevision } = enrollment;
    if (handlesRecovery(old, plan, rotation, !!first)) {
      const result = await prepareRecovery(
        this.db.db,
        this.outbox,
        w,
        old,
        plan,
        enrollment,
        action,
      );
      if (result) return result;
    }
    if (
      ["sealed", "retiring", "retired"].includes(old.status) &&
      !rotation &&
      old.account_id === w.accountId &&
      old.next_spec
    ) {
      const next = (recoveryOf(old) ?? old.next_spec) as HostPlan & {
        machineId: string;
        epoch: string;
        ceilingRevision: number;
      };
      // Compare the persisted JSON plan, including argument order and revision.
      const expected = JSON.parse(JSON.stringify(plan)) as HostPlan;
      if (
        next.machineId === machineId &&
        next.epoch === epoch &&
        next.ceilingRevision === ceilingRevision &&
        isDeepStrictEqual(
          { service: next.service, digest: next.digest, caller: next.caller, spec: next.spec },
          expected,
        )
      ) {
        if (first && invocation && prior?.state === "approved")
          invocation.onSkippedStart?.({
            predecessor: old.placement_id,
            generation: old.generation,
            machineId,
            epoch,
            digest: plan.digest,
            plan: JSON.stringify(expected),
          });
        throw restarting();
      }
    }
    if (old.status === "retired" && !rotation) throw restarting();
    if (old.status === "stopped" || old.status === "retired") return "installing";
    if (old.status === "retiring") throw restarting();
    const priorPlan = old.spec as HostPlan;
    const changed =
      old.machine_id !== machineId ||
      old.epoch !== epoch ||
      old.account_id !== w.accountId ||
      old.digest !== plan.digest ||
      priorPlan.caller.sha256 !== plan.caller.sha256 ||
      priorPlan.caller.revision?.sha512 !== plan.caller.revision?.sha512 ||
      priorPlan.spec.entry !== plan.spec.entry ||
      JSON.stringify(priorPlan.spec.args) !== JSON.stringify(plan.spec.args);
    if (changed) {
      if (old.status !== "ready") throw staleDecision();
      await this.db
        .updateTable("device_service_placements")
        .set({ next_spec: JSON.stringify({ ...plan, machineId, epoch, ceilingRevision }) })
        .where("org_id", "=", w.orgId)
        .where("placement_id", "=", old.placement_id)
        .execute();
      await sealPlacement(
        this.db.db,
        this.outbox,
        {
          orgId: w.orgId,
          deviceId: w.deviceId,
          extension: plan.caller.extension,
          service: plan.spec.name,
          placementId: old.placement_id,
        },
        old.machine_id !== machineId || old.epoch !== epoch
          ? "enrollment_changed"
          : "digest_changed",
      );
      return "rotating";
    }
    return {
      placementId: old.placement_id,
      generation: old.generation,
      sealed: old.status === "sealed",
      ready: old.status === "ready",
    };
  }

  // After lockHostDevice, serialize new reviews with admission and ordinary
  // delivery drops. Existing grants still allow recovery of a claimed message.
  private async liveFirstConsent(
    w: DeviceOwner,
    first: { conversationId: string; messageId: string },
    allowed: boolean,
  ) {
    const conversation = this.db
      .selectFrom("conversations")
      .select("id")
      .where("org_id", "=", w.orgId)
      .where("id", "=", first.conversationId)
      .where("account_id", "=", w.accountId)
      .where("device_id", "=", w.deviceId)
      .where("deleted_at", "is", null)
      .where("archived_at", "is", null)
      .where("external_delivered_seq", allowed ? ">=" : "=", "0");
    const live = await (allowed ? conversation : conversation.forUpdate()).executeTakeFirst();
    if (!live) throw missing();
    if (!allowed) {
      // Read after taking the lock so a concurrent admission's claim is visible.
      // Delivery checks this identity before consulting any start review.
      const claim = await this.db
        .selectFrom("device_host_decisions")
        .select("id")
        .where("org_id", "=", w.orgId)
        .where("conversation_id", "=", first.conversationId)
        .where("turn_id", "=", first.messageId)
        .where("kind", "=", "message")
        .executeTakeFirst();
      if (claim) throw missing();
    }
    return firstConsent(this.db.db, w.orgId, first.conversationId, first.messageId);
  }

  @Transactional()
  async prepare(
    w: DeviceOwner,
    plan: HostPlan,
    interactive: boolean,
    rotation?: string,
    invocation?: HostInvocation,
    explicitSetup = false,
  ) {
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
    const first =
      service === LOCAL_SERVICE && invocation?.call === "start" && invocation.messageId
        ? { conversationId: invocation.conversationId, messageId: invocation.messageId }
        : undefined;
    const allowed = await serverAllows(this.db.db, w, "service", service, digest);
    const prior = first && (await this.liveFirstConsent(w, first, allowed));
    if (
      prior &&
      (prior.state !== "approved" ||
        prior.digest !== digest ||
        prior.deviceId !== w.deviceId ||
        prior.accountId !== w.accountId ||
        prior.machineId !== machineId ||
        prior.epoch !== epoch)
    )
      throw missing();
    const old = await this.db
      .selectFrom("device_service_placements")
      .selectAll()
      .where("org_id", "=", w.orgId)
      .where("device_id", "=", w.deviceId)
      .where("extension", "=", extension)
      .where("service", "=", spec.name)
      .forUpdate()
      .executeTakeFirst();
    if (!allowed) {
      if (prior || !interactive) throw missing();
      await checkReviewHistory(this.db.db, w, old, plan, { machineId, epoch, ceilingRevision });
      return this.requestStartConsent(w, plan, machineId, epoch, ceilingRevision, first);
    }
    const recovery = await workerRecovery(
      this.db.db,
      w,
      old,
      plan,
      { machineId, epoch, ceilingRevision },
      rotation,
    );
    if (old) {
      const result = await this.prepareExistingPlacement(
        w,
        old,
        plan,
        { machineId, epoch, ceilingRevision },
        rotation,
        first,
        prior,
        invocation,
        explicitSetup ? "setup" : "passive",
      );
      if (result !== "installing") return result;
    }
    if (recovery && old) await recoveryWriter(this.db.db, old.placement_id);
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
      // The click authorizes one successor. A lost result on it needs another click.
      rotation_from: recovery ? null : (rotation ?? null),
      next_spec: null,
      spec: JSON.stringify(plan),
      install_dispatched_at: null,
      status: "installing" as const,
      reservations: 0,
      updated_at: sql<Date>`clock_timestamp()`,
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
    return { placementId, generation, sealed: false, ready: false, recovery };
  }

  async list(w: DeviceOwner) {
    const current = await readEnrollment(this.db.db, w);
    if (!current) throw staleDecision();
    const rows = await this.db
      .selectFrom("device_host_decisions")
      .select(["id", "scope", "expires_at"])
      .where("org_id", "=", w.orgId)
      .where("device_id", "=", w.deviceId)
      .where("account_id", "=", w.accountId)
      .where("kind", "=", "start")
      .where("closed_at", "is", null)
      .where("expires_at", ">", sql<Date>`clock_timestamp()`)
      .execute();
    return {
      pending: rows.flatMap((r) => {
        const scope = r.scope as Start;
        if (
          scope.machineId !== current.machineId ||
          scope.epoch !== current.ceiling.epoch ||
          scope.ceilingRevision !== current.ceiling.revision
        )
          return [];
        return [
          {
            intentId: r.id,
            service: scope.service,
            digest: scope.digest,
            expiresAt: r.expires_at?.getTime(),
          },
        ];
      }),
    };
  }
  private async applyAllowedDecision(
    w: DeviceOwner,
    intentId: string,
    scope: Start,
    evidence: Record<string, unknown>,
  ): Promise<void> {
    const { machineId, epoch, service, digest } = scope;
    const prior = await this.latest(w, machineId, epoch, service);
    for (const [index, kind] of (["hostServices", "service"] as const).entries()) {
      const prev = prior[index];
      if ((prev?.revision ?? 0) !== scope.revisions[index]) throw staleDecision();
      if (prev && !prev.revoked_at) {
        if (index === 0) continue;
        await this.db
          .updateTable("device_owner_consents")
          .set({ revoked_at: sql<Date>`clock_timestamp()`, revoked_reason: "replaced" })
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
    const old = await this.reviewPlacement(w, scope);
    if (old && handlesRecovery(old, scope, undefined, false)) {
      const { caller, spec, ceilingRevision } = scope;
      const result = await prepareRecovery(
        this.db.db,
        this.outbox,
        w,
        old,
        { caller, spec, service, digest },
        { machineId, epoch, ceilingRevision },
        "review",
      );
      if (result === "retiring") return;
      if (result === "installing") {
        // The predecessor is terminal. Bind a first-message wait to the decision
        // itself until the fresh installation reserves the next generation.
        await this.db
          .updateTable("device_host_decisions")
          .set({
            placement_id: old.placement_id,
            decision: sql`decision || jsonb_build_object('generation',${old.generation}::integer,
            'planHash',encode(sha256(convert_to(scope::text,'UTF8')),'hex'))`,
          })
          .where("org_id", "=", w.orgId)
          .where("id", "=", intentId)
          .where("conversation_id", "is not", null)
          .execute();
        await this.db
          .updateTable("device_service_placements")
          .set({
            status: "stopped",
            next_spec: null,
            rotation_from: null,
            updated_at: sql`clock_timestamp()`,
          })
          .where("org_id", "=", w.orgId)
          .where("placement_id", "=", old.placement_id)
          .execute();
      }
    } else if (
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

  private reviewPlacement(w: DeviceOwner, scope: Start) {
    return this.db
      .selectFrom("device_service_placements")
      .selectAll()
      .where("org_id", "=", w.orgId)
      .where("device_id", "=", w.deviceId)
      .where("extension", "=", scope.caller.extension)
      .where("service", "=", scope.spec.name)
      .forUpdate()
      .executeTakeFirst();
  }

  private async reviewConflict(w: DeviceOwner, scope: Start, allow: boolean) {
    const { caller, spec, service, digest } = scope;
    const p = allow && service === LOCAL_SERVICE ? await this.reviewPlacement(w, scope) : undefined;
    try {
      const current = await requireEnrollment(this.db.db, w, scope, allow ? "grant" : "reduce");
      if (allow && !current.ceiling.hostServices) throw staleDecision();
      if (p) await checkReviewHistory(this.db.db, w, p, { caller, spec, service, digest }, scope);
    } catch (err) {
      if (!p || !handlesRecovery(p, scope, undefined, false)) throw err;
      if (err instanceof ApiError && err.code === "conflict") return err;
      if (err instanceof DeviceAccessError && err.code === "host_service_stop_unconfirmed")
        return new ApiError("conversation.local_service_stop_unconfirmed", err.message);
      throw err;
    }
  }
  async decide(w: DeviceOwner, intentId: string, allow: boolean) {
    const result = await this.decideTx(w, intentId, allow);
    if (result instanceof ApiError) throw result;
    return result;
  }

  @Transactional()
  private async decideTx(w: DeviceOwner, intentId: string, allow: boolean) {
    await this.owners.lock(w);
    const r = await this.db
      .updateTable("device_host_decisions")
      .set({
        closed_at: sql<Date>`clock_timestamp()`,
        decision: JSON.stringify({ actor: w.accountId, allow }),
      })
      .where("org_id", "=", w.orgId)
      .where("device_id", "=", w.deviceId)
      .where("account_id", "=", w.accountId)
      .where("kind", "=", "start")
      .where("id", "=", intentId)
      .where("closed_at", "is", null)
      .where("expires_at", ">", sql<Date>`clock_timestamp()`)
      .returning(["scope", "conversation_id", "turn_id"])
      .executeTakeFirst();
    if (!r) throw staleDecision();
    const scope = r.scope as Start;
    unpack(scope);
    const { machineId, epoch, service, digest } = scope;
    // Close a raced review as declined before returning the conflict. No authority
    // or start job is written, and a first message can observe its terminal decision.
    const conflict = await this.reviewConflict(w, scope, allow);
    if (conflict) {
      allow = false;
      await this.db
        .updateTable("device_host_decisions")
        .set({ decision: JSON.stringify({ actor: w.accountId, allow }) })
        .where("org_id", "=", w.orgId)
        .where("id", "=", intentId)
        .execute();
    }
    const evidence = { intentId, service, digest, allow, accountId: w.accountId, machineId, epoch };
    if (allow) await this.applyAllowedDecision(w, intentId, scope, evidence);
    if (r.conversation_id && r.turn_id) {
      if (service === LOCAL_SERVICE) publishConversationState(this.hints, w.accountId);
      await this.outbox.add(
        externalCallJob(
          { orgId: w.orgId, conversationId: r.conversation_id, call: "start", seq: 1 },
          `consent-${intentId}`,
        ),
      );
    }
    await audit(this.db.db, {
      orgId: w.orgId,
      actorAccountId: w.accountId,
      action: "device.host_service.decision",
      target: w.deviceId,
      detail: evidence,
    });
    return conflict ?? { intentId, allow };
  }
  @Transactional()
  async claim(orgId: string, id: string) {
    const row = await this.db
      .updateTable("device_host_decisions")
      .set({ dispatched_at: sql<Date>`clock_timestamp()` })
      .where("org_id", "=", orgId)
      .where("id", "=", id)
      .where("kind", "=", "start")
      .where("dispatched_at", "is", null)
      .where("expires_at", ">", sql<Date>`clock_timestamp()`)
      .where(sql<string>`decision->>'allow'`, "=", "true")
      .returningAll()
      .executeTakeFirst();
    if (!row) return;
    const scope = row.scope as Start;
    const who = { orgId, deviceId: row.device_id, accountId: row.account_id };
    await requireEnrollment(this.db.db, who, scope);
    if (!(await serverAllows(this.db.db, who, "service", scope.service, scope.digest)))
      throw staleDecision();
    if (row.dispatched_at === null) throw staleDecision();
    return {
      ...who,
      ...unpack(scope),
      service: scope.service,
      digest: scope.digest,
      dispatchedAt: row.dispatched_at,
    };
  }
}
