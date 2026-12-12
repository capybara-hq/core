import {
  type ExtensionOutboxEffect,
  INBOX_KEY,
  type InboxPost,
  TRIGGERS_KEY_PREFIX,
  type TriggerEvent,
} from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { type Kysely, sql } from "kysely";
import {
  TriggerEventsService,
  type VerifiedCause,
} from "../automations/events/trigger-events.service.js";
import { isExtensionEnabled } from "../extensions/enabled.js";
import { ExtensionRegistry } from "../extensions/registry.js";
import { InboxItemsService } from "../inbox/inbox-items.service.js";
import type { HandoffReference } from "../infra/database/extension-handoff.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { XactLock } from "../infra/database/xact-lock.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import { MAINTENANCE_QUEUE_NAME } from "../runtime/maintenance-queue.js";
import { cancelDeletedOrgEffect, cancelOwedEffect } from "./durable-cancellation.js";
import type { EnvelopeKeyring } from "./durable-envelope.js";
import {
  effectHash,
  InvalidExtensionEnvelope,
  type SignedEnvelope,
  signEnvelope,
  verifyEnvelope,
} from "./durable-envelope.js";
import { ExtensionEffectFailure } from "./durable-failure.js";
import {
  EXTENSION_EFFECT_REDRIVE_JOB,
  EXTENSION_QUEUE_EFFECT_JOB,
  type ExtensionQueueEffectJob,
} from "./durable-job.js";
import { ExtensionEffectKeys } from "./durable-keys.js";

export type ExtensionEffect =
  | { kind: "trigger"; data: TriggerEvent }
  | { kind: "inbox.post"; data: InboxPost }
  | ExtensionOutboxEffect;

type PreparedEffect =
  | { kind: "trigger"; data: Omit<TriggerEvent, "cause">; cause: VerifiedCause }
  | Exclude<ExtensionEffect, { kind: "trigger" }>;

type EffectBody = {
  plugin: string;
  principal: { kind: "extension"; name: string };
  orgId: string;
  key: string;
  effect: PreparedEffect;
  payloadHash: string;
  issuedAt: number;
  causeWindow?: NonNullable<VerifiedCause["causeWindow"]>;
};

export type ExtensionEffectEnvelope = SignedEnvelope<EffectBody>;

const MAX_KEY_BYTES = 256;
const RUN_AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?(?:Z|[+-]\d{2}:\d{2})$/;
/**
 * The grant key an owed effect is applied under: its trigger type's key, the inbox key for an
 * inbox post or resolution, and the outbox key for a queue job (its run is gated again by
 * `permissions.queue`).
 */
function owedEffectKey(effect: PreparedEffect): string {
  switch (effect.kind) {
    case "trigger":
      return `${TRIGGERS_KEY_PREFIX}${String(effect.data.type)}`;
    case "inbox.post":
    case "inbox.resolve":
      return INBOX_KEY;
    case "queue":
      return "permissions.outbox";
  }
}

export function assertEffectKey(key: unknown): asserts key is string {
  if (typeof key !== "string" || !key.trim() || Buffer.byteLength(key) > MAX_KEY_BYTES) {
    throw new Error("An extension effect requires an idempotency key of 1 to 256 bytes");
  }
}

@Injectable()
export class ExtensionEffects {
  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(XactLock) private readonly lock: XactLock,
    @Inject(ExtensionRegistry) private readonly registry: ExtensionRegistry,
    @Inject(TriggerEventsService) private readonly triggers: TriggerEventsService,
    @Inject(InboxItemsService) private readonly inbox: InboxItemsService,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(ExtensionEffectKeys) private readonly keys: ExtensionEffectKeys,
  ) {}

  private instance(plugin: string) {
    const instance = this.registry.current(plugin);
    if (!instance)
      throw new ExtensionEffectFailure("extension_unavailable", "The extension is unavailable");
    return instance;
  }

  private async normalize(
    plugin: string,
    orgId: string,
    effect: ExtensionEffect,
  ): Promise<PreparedEffect> {
    const instance = this.instance(plugin);
    const permissions = instance.permissions.permissions;
    switch (effect.kind) {
      case "trigger": {
        const cause = await this.triggers.prepare(
          plugin,
          permissions?.triggers?.emit ?? [],
          effect.data,
        );
        const { cause: _original, ...data } = effect.data;
        return { kind: "trigger", data, cause };
      }
      case "inbox.post":
        if (!permissions?.inbox)
          throw new ExtensionEffectFailure(
            "permission_revoked",
            "The extension no longer has inbox permission",
          );
        await this.inbox.prepare({ kind: "plugin", plugin }, effect.data);
        return effect;
      case "inbox.resolve":
        if (!permissions?.inbox)
          throw new ExtensionEffectFailure(
            "permission_revoked",
            "The extension no longer has inbox permission",
          );
        assertEffectKey(effect.postKey);
        if (typeof effect.accountId !== "string" || !effect.accountId) {
          throw new Error("An inbox resolution requires a recipient");
        }
        break;
      case "queue":
        if (!instance.hasEffectQueue(effect.queue)) {
          throw new ExtensionEffectFailure(
            "queue_unavailable",
            "The extension effect queue is not registered",
          );
        }
        if (
          effect.runAt !== undefined &&
          (!RUN_AT.test(effect.runAt) || !Number.isFinite(Date.parse(effect.runAt)))
        ) {
          throw new Error("Extension effect runAt must be an absolute time");
        }
        break;
    }
    if (!(await isExtensionEnabled(this.kdb.db, orgId, plugin))) {
      throw new ExtensionEffectFailure(
        "org_disabled",
        "The extension is disabled in this organization",
      );
    }
    return effect;
  }

  async prepare(
    plugin: string,
    orgId: string,
    key: string,
    effect: ExtensionEffect,
    extensionTx?: Kysely<unknown>,
  ) {
    const normalized = await this.normalize(plugin, orgId, effect);
    const causeWindow = normalized.kind === "trigger" ? normalized.cause.causeWindow : undefined;
    const ring = await this.keys.forSigning(extensionTx);
    const envelope = signEnvelope(ring, {
      plugin,
      principal: { kind: "extension" as const, name: plugin },
      orgId,
      key,
      effect: normalized,
      payloadHash: effectHash(normalized),
      issuedAt: Date.now(),
      ...(causeWindow && { causeWindow }),
    });
    verifyEnvelope(ring, envelope);
    return envelope;
  }

  async verify(envelope: ExtensionEffectEnvelope, ring?: EnvelopeKeyring): Promise<EffectBody> {
    const body = verifyEnvelope(ring ?? (await this.keys.forVerification()), envelope);
    if (
      body.principal.kind !== "extension" ||
      body.principal.name !== body.plugin ||
      body.payloadHash !== effectHash(body.effect)
    ) {
      throw new InvalidExtensionEnvelope("Invalid extension effect payload hash");
    }
    return body;
  }

  @Transactional({ propagation: "requires_new" })
  async commit(
    plugin: string,
    orgId: string,
    key: string | undefined,
    effect: ExtensionEffect,
  ): Promise<unknown> {
    const normalized = await this.normalize(plugin, orgId, effect);
    return this.apply(
      plugin,
      orgId,
      key ?? `legacy-${effectHash(normalized)}`,
      normalized,
      key === undefined,
    );
  }

  @Transactional({ propagation: "requires_new" })
  async deliver(body: EffectBody): Promise<unknown> {
    if (await this.cancelIfDeleted(body)) return;
    return this.apply(body.plugin, body.orgId, body.key, body.effect, false, true);
  }

  @Transactional()
  async cancelIfDeleted(body: EffectBody): Promise<boolean> {
    await this.lock.admitOrgShared(body.orgId);
    if (await this.activeOrg(body.orgId)) return false;
    await cancelDeletedOrgEffect(
      this.kdb.db,
      body.plugin,
      effectHash([body.orgId, body.plugin, body.effect.kind, body.key]),
    );
    return true;
  }

  private async activeOrg(orgId: string): Promise<boolean> {
    return (
      (await this.kdb.db
        .selectFrom("orgs")
        .select("id")
        .where("id", "=", orgId)
        .where("deleted_at", "is", null)
        .executeTakeFirst()) !== undefined
    );
  }

  /** Whether the effect `id` (see {@link cancelOwedEffect}) was cancelled for good. */
  private async cancelled(plugin: string, id: string): Promise<boolean> {
    return (
      (await this.kdb.db
        .selectFrom("extension_effect_cancellations")
        .select("id")
        .where("id", "=", id)
        .where("plugin", "=", plugin)
        .executeTakeFirst()) !== undefined
    );
  }

  private async apply(
    plugin: string,
    orgId: string,
    key: string,
    effect: PreparedEffect,
    legacy = false,
    owed = false,
  ): Promise<unknown> {
    await this.lock.admitOrgShared(orgId);
    if (!(await this.activeOrg(orgId))) throw new Error("Extension effect org is no longer active");
    const cancellationId = effectHash([orgId, plugin, effect.kind, key]);
    // A cancellation is terminal: an owed effect cancelled before (a relay that stopped between
    // recording it and settling the handoff, then retried) is never applied, even if its grant
    // serves the key again by now
    if (owed && (await this.cancelled(plugin, cancellationId))) return undefined;
    const payloadHash = effectHash(effect);
    const receipt = this.kdb.db
      .selectFrom("extension_effect_receipts")
      .select(["result", "payload_hash"])
      .where("org_id", "=", orgId)
      .where("plugin", "=", plugin)
      .where("kind", "=", effect.kind)
      .where("effect_key", "=", key);
    const inserted = await this.kdb.db
      .insertInto("extension_effect_receipts")
      .values({
        org_id: orgId,
        plugin,
        kind: effect.kind,
        effect_key: key,
        payload_hash: payloadHash,
      })
      .onConflict((conflict) => conflict.doNothing())
      .returning("effect_key")
      .executeTakeFirst();
    if (inserted === undefined) {
      const existing = await receipt.executeTakeFirstOrThrow();
      if (existing.payload_hash !== payloadHash) {
        throw new ExtensionEffectFailure(
          "idempotency_conflict",
          "Extension effect idempotency key was reused with a different payload",
        );
      }
      if (effect.kind === "trigger") {
        return { ...(existing.result as { eventId: string }), duplicate: true };
      }
      return existing.result;
    }
    const instance = this.instance(plugin);
    // An effect owed after its commit (staged in the extension's transaction) passed its
    // request-time check against the grant then; a revocation between staging and the commit
    // must still stop it, so the apply checks the revision's current grant again, on both tiers.
    if (owed) {
      const grant = await instance.owedEffectGrant(owedEffectKey(effect));
      if (grant === "unconfirmed") {
        // as the request-time check refuses an unconfirmed grant: not applied now, retried with
        // the outbox backoff (the transaction rolls back, receipt included)
        throw new ExtensionEffectFailure(
          "grant_unconfirmed",
          "The revision's grant could not be confirmed right now",
        );
      }
      if (grant === "revoked") {
        // terminal: the receipt of this attempt goes (the key stays free), the cancellation is
        // recorded and the caller settles the handoff without a retry
        await this.kdb.db
          .deleteFrom("extension_effect_receipts")
          .where("org_id", "=", orgId)
          .where("plugin", "=", plugin)
          .where("kind", "=", effect.kind)
          .where("effect_key", "=", key)
          .execute();
        await cancelOwedEffect(this.kdb.db, plugin, cancellationId, "permission_revoked");
        return undefined;
      }
    }
    if (!(await isExtensionEnabled(this.kdb.db, orgId, plugin))) {
      throw new ExtensionEffectFailure(
        "org_disabled",
        "The extension is disabled in this organization",
      );
    }
    const permissions = instance.permissions.permissions;
    const result = await this.applyNew(plugin, orgId, key, effect, permissions, legacy);
    await this.kdb.db
      .updateTable("extension_effect_receipts")
      .set({ result: JSON.stringify(result ?? null) })
      .where("org_id", "=", orgId)
      .where("plugin", "=", plugin)
      .where("kind", "=", effect.kind)
      .where("effect_key", "=", key)
      .execute();
    return result;
  }

  private async applyNew(
    plugin: string,
    orgId: string,
    key: string,
    effect: PreparedEffect,
    permissions: ReturnType<ExtensionEffects["instance"]>["permissions"]["permissions"],
    legacy: boolean,
  ): Promise<unknown> {
    switch (effect.kind) {
      case "trigger":
        return this.triggers.emit(
          plugin,
          permissions?.triggers?.emit ?? [],
          effect.data,
          effect.cause,
        );
      case "inbox.post": {
        if (!permissions?.inbox)
          throw new ExtensionEffectFailure(
            "permission_revoked",
            "The extension no longer has inbox permission",
          );
        if (legacy && effect.data.dedupeKey === undefined) {
          return this.inbox.post({ kind: "plugin", plugin }, effect.data);
        }
        const postKey = effect.data.dedupeKey ?? key;
        const resolved = await this.inboxKeyIsResolved(
          plugin,
          orgId,
          effect.data.accountId,
          postKey,
        );
        return this.inbox.post(
          { kind: "plugin", plugin },
          { ...effect.data, dedupeKey: postKey },
          { resolved },
        );
      }
      case "inbox.resolve": {
        if (!permissions?.inbox)
          throw new ExtensionEffectFailure(
            "permission_revoked",
            "The extension no longer has inbox permission",
          );
        await this.inboxKeyIsResolved(plugin, orgId, effect.accountId, effect.postKey, true);
        return this.inbox.resolveForPostKey(plugin, orgId, effect.accountId, effect.postKey);
      }
      case "queue": {
        if (!this.instance(plugin).hasEffectQueue(effect.queue)) {
          throw new ExtensionEffectFailure(
            "queue_unavailable",
            "The extension effect queue is not registered",
          );
        }
        const jobId = `extension-effect-${effectHash([plugin, orgId, key])}`;
        return this.outbox.add<ExtensionQueueEffectJob>({
          queue: MAINTENANCE_QUEUE_NAME,
          jobId,
          name: EXTENSION_QUEUE_EFFECT_JOB,
          orgId,
          data: {
            orgId,
            plugin,
            queue: effect.queue,
            jobId,
            data: effect.data,
          },
          ...(effect.runAt !== undefined && { runAt: new Date(effect.runAt) }),
        });
      }
    }
  }

  @Transactional({ propagation: "requires_new" })
  async park(
    orgId: string | undefined,
    jobId: string,
    data: HandoffReference,
    reason: string,
    attempts: number,
  ): Promise<boolean> {
    const name = EXTENSION_EFFECT_REDRIVE_JOB;
    await this.lock.lock(`extension-effect-dead-${data.plugin}`);
    // org-filter: The immutable job ID is kernel-issued; unverified envelopes have no org.
    return asPlatform(
      "Bound parked extension effects per plugin and deduplicate by dispatch ID",
      async () => {
        const existing = await this.kdb.db
          .selectFrom("outbox")
          .select("id")
          .where("queue", "=", MAINTENANCE_QUEUE_NAME)
          .where("job_id", "=", jobId)
          .executeTakeFirst();
        if (existing) return true;
        const taken = await this.kdb.db
          .selectFrom("outbox")
          .select("id")
          .where("job_name", "=", EXTENSION_EFFECT_REDRIVE_JOB)
          .where(sql<boolean>`data->>'plugin' = ${data.plugin}`)
          .limit(128)
          .execute();
        if (taken.length >= 128) return false;
        await this.outbox.addDead(
          {
            ...(orgId && { orgId }),
            jobId,
            queue: MAINTENANCE_QUEUE_NAME,
            name,
            data,
          },
          attempts,
          reason,
        );
        return true;
      },
    );
  }

  private async inboxKeyIsResolved(
    plugin: string,
    orgId: string,
    accountId: string,
    postKey: string,
    resolve = false,
  ) {
    const effectKey = effectHash([accountId, postKey]);
    await this.lock.lock(`extension-inbox-${effectHash([orgId, plugin, effectKey])}`);
    const kind = "inbox.resolved-key";
    if (resolve) {
      await this.kdb.db
        .insertInto("extension_effect_receipts")
        .values({ org_id: orgId, plugin, kind, effect_key: effectKey, payload_hash: effectKey })
        .onConflict((conflict) => conflict.doNothing())
        .execute();
      return true;
    }
    return !!(await this.kdb.db
      .selectFrom("extension_effect_receipts")
      .select("effect_key")
      .where("org_id", "=", orgId)
      .where("plugin", "=", plugin)
      .where("kind", "=", kind)
      .where("effect_key", "=", effectKey)
      .executeTakeFirst());
  }
}
