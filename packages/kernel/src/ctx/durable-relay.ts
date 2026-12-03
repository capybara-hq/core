import { EXTENSION_NAME_RE } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import { ConfiguredExtensionDbIdentity, type ExtensionDbIdentity } from "../db/extension-db.js";
import { ExtensionRegistry } from "../extensions/registry.js";
import { ReplicaStatusStore } from "../extensions/sources.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import {
  type HandoffRow,
  handoffReference,
  markHandoffParked,
  readHandoff,
  readHandoffRow,
  readUnreferencedParks,
  retryHandoff,
  settleHandoff,
} from "../infra/database/extension-handoff.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform, withOrgScope } from "../infra/database/org-scope.js";
import { LockService } from "../infra/lock/lock.service.js";
import { OutboxDispatcher } from "../infra/outbox/outbox.dispatcher.js";
import { LockedInterval } from "../infra/schedule/locked-interval.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import { ExtensionEffects } from "./durable-effects.service.js";
import {
  ExtensionEnvelopeClockSkew,
  effectHash,
  InvalidExtensionEnvelope,
} from "./durable-envelope.js";
import {
  classifyEffectFailure,
  ExtensionEffectFailure,
  effectFailureMessage,
} from "./durable-failure.js";
import { EXTENSION_EFFECT_REDRIVE_JOB } from "./durable-job.js";
import { ExtensionEffectKeys } from "./durable-keys.js";

const EXTENSION_HANDOFF_RELAY = "extension-handoff-relay";
const BATCH = 32;
const PARK_BUDGET = 4;
const LAST_RETRY = 19;
const HANDOFF_MISSING = "handoff_missing: The extension handoff table is missing";

@Injectable()
export class ExtensionEffectRelay {
  constructor(
    @Inject(OutboxDispatcher) private readonly dispatcher: OutboxDispatcher,
    @Inject(ExtensionEffects) private readonly effects: ExtensionEffects,
    @Inject(ExtensionEffectKeys) private readonly keys: ExtensionEffectKeys,
    @Inject(ConfiguredExtensionDbIdentity) private readonly identity: ExtensionDbIdentity,
    @Inject(ExtensionRegistry) private readonly registry: ExtensionRegistry,
    @Inject(ReplicaStatusStore) private readonly status: ReplicaStatusStore,
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(KernelConfigService) readonly config: KernelConfigService,
    @Inject(LockService) readonly lockService: LockService,
    @Inject(KERNEL_LOGGER) readonly log: KernelLogger,
  ) {}

  @LockedInterval(EXTENSION_HANDOFF_RELAY, () => 2000)
  async relay(signal?: AbortSignal): Promise<void> {
    await this.relayOnce(signal);
  }

  @LockedInterval("extension-effect-key-retirement", () => 60_000)
  async retireKeys(): Promise<void> {
    await this.keys.retireUnused();
  }

  async relayOnce(signal?: AbortSignal): Promise<void> {
    const plugins = await asPlatform("Find known extension handoff tables", () =>
      this.db.db.selectFrom("extension_name_owners").select("name").execute(),
    );
    const names = new Set([
      ...plugins.map(({ name }) => name),
      ...this.registry.all().map(({ name }) => name),
    ]);
    let loaded: ReturnType<ExtensionEffectKeys["forVerification"]> | undefined;
    let loadedAt = 0;
    let refreshed = false;
    const load = () => {
      loadedAt = Date.now();
      return this.keys.forVerification();
    };
    const ring = async (row: HandoffRow) => {
      loaded ??= load();
      let keys = await loaded;
      const keyId = row.envelope?.keyId;
      if (typeof keyId !== "string" || Object.hasOwn(keys.keys, keyId)) return keys;
      if (!refreshed && /^[a-f0-9-]{36}$/i.test(keyId)) {
        refreshed = true;
        loaded = load();
        keys = await loaded;
      }
      if (!Object.hasOwn(keys.keys, keyId) && row.created_at.getTime() >= loadedAt - 1000) {
        throw new ExtensionEnvelopeClockSkew(
          "The handoff was written after the verification snapshot",
        );
      }
      return keys;
    };
    for (const plugin of names) {
      if (signal?.aborted) return;
      if (!EXTENSION_NAME_RE.test(plugin)) continue;
      const lease = await this.lockService.acquire(`extension-effect-relay-${plugin}`, {
        ttlMs: 30_000,
        ...(signal && { signal }),
      });
      if (!lease) continue;
      const active = signal ? AbortSignal.any([lease.lost, signal]) : lease.lost;
      try {
        const identity = this.identity.resolve(plugin);
        const login = identity.separate ? identity.login : null;
        await asPlatform("Relay extension handoffs and their outbox references", async () => {
          await this.redrive(plugin, login, ring, active);
          await this.ingest(plugin, login, ring, active);
          await this.cleanup(plugin, login, ring, active);
        });
        await this.status.clearNote(plugin, HANDOFF_MISSING);
      } catch (error) {
        const failure = classifyEffectFailure(error);
        if (failure.code === "handoff_missing") {
          this.log.error("Extension handoff health fault", {
            plugin,
            code: failure.code,
            message: failure.message,
          });
          await this.status.note(plugin, HANDOFF_MISSING);
        } else {
          this.log.warn("Extension handoff relay failed", { plugin, code: failure.code });
        }
      } finally {
        await lease.release();
      }
    }
  }

  private async redrive(
    plugin: string,
    login: string | null,
    ring: (row: HandoffRow) => ReturnType<ExtensionEffectKeys["forVerification"]>,
    signal: AbortSignal,
  ): Promise<void> {
    // org-filter: deployment-wide outbox scan by plugin; only the verified envelope supplies delivery scope.
    const rows = await asPlatform("Find due extension redrive references", () =>
      this.db.db
        .selectFrom("outbox")
        .select(["id", "org_id", "data"])
        .where("job_name", "=", EXTENSION_EFFECT_REDRIVE_JOB)
        .where(sql<boolean>`data->>'plugin' = ${plugin}`)
        .where("dead_at", "is", null)
        .where("next_attempt_at", "<=", sql<Date>`now()`)
        .orderBy("id")
        .limit(BATCH)
        .execute(),
    );
    for (const row of rows) {
      if (signal.aborted) return;
      try {
        const reference = row.data;
        if (typeof reference.rowId !== "string" || typeof reference.hash !== "string") {
          throw new ExtensionEffectFailure("handoff_changed", "The redrive reference is invalid");
        }
        const source = await readHandoffRow(this.db.pool, plugin, login, reference.rowId);
        if (!source || handoffReference(plugin, source).hash !== reference.hash) {
          throw new ExtensionEffectFailure(
            "handoff_changed",
            "The original handoff is missing or has changed",
          );
        }
        const body = await this.effects.verify(source.envelope, await ring(source));
        if (body.plugin !== plugin || body.orgId !== row.org_id) {
          throw new ExtensionEffectFailure(
            "scope_mismatch",
            "The verified handoff scope differs from the redrive row",
          );
        }
        await withOrgScope(body.orgId, () => this.effects.deliver(body));
        // org-filter: the deployment relay settles the redrive row by its kernel-owned ID.
        await this.db.db.deleteFrom("outbox").where("id", "=", row.id).execute();
        await settleHandoff(this.db.pool, plugin, login, source.id);
      } catch (error) {
        if (!(error instanceof ExtensionEnvelopeClockSkew))
          await this.dispatcher.deferDirect(
            row.id,
            effectFailureMessage(classifyEffectFailure(error)),
          );
      }
    }
  }

  private async ingest(
    plugin: string,
    login: string | null,
    ring: (row: HandoffRow) => ReturnType<ExtensionEffectKeys["forVerification"]>,
    signal: AbortSignal,
  ): Promise<void> {
    const rows = await readHandoff(this.db.pool, plugin, login, BATCH);
    let parks = 0;
    for (const row of rows) {
      if (signal.aborted) return;
      let body: Awaited<ReturnType<ExtensionEffects["verify"]>> | undefined;
      let verified = false;
      let failure: ExtensionEffectFailure;
      try {
        body = await this.effects.verify(row.envelope, await ring(row));
        if (body.plugin !== plugin) {
          throw new ExtensionEffectFailure(
            "scope_mismatch",
            "The verified handoff belongs to another extension",
          );
        }
        verified = true;
        const effect = body;
        await withOrgScope(effect.orgId, () => this.effects.deliver(effect));
      } catch (error) {
        if (error instanceof ExtensionEnvelopeClockSkew) continue;
        if (
          !verified &&
          !(error instanceof InvalidExtensionEnvelope || error instanceof ExtensionEffectFailure)
        )
          throw error;
        failure = classifyEffectFailure(error);
        const reason = effectFailureMessage(failure);
        if ((verified && row.attempts < LAST_RETRY) || parks >= PARK_BUDGET) {
          await retryHandoff(this.db.pool, plugin, login, row, reason);
          continue;
        }
        const reference = handoffReference(plugin, row);
        const org = verified ? body?.orgId : undefined;
        const jobId = `extension-handoff-${effectHash([plugin, row.id])}`;
        if (!(await this.effects.park(org, jobId, reference, reason, row.attempts + 1))) {
          await retryHandoff(this.db.pool, plugin, login, row, reason);
          continue;
        }
        parks++;
        if (verified) {
          await markHandoffParked(this.db.pool, plugin, login, row.id, reason);
          continue;
        }
      }
      await settleHandoff(this.db.pool, plugin, login, row.id);
    }
  }

  private async cleanup(
    plugin: string,
    login: string | null,
    ring: (row: HandoffRow) => ReturnType<ExtensionEffectKeys["forVerification"]>,
    signal: AbortSignal,
  ): Promise<void> {
    for (const row of await readUnreferencedParks(this.db.pool, plugin, login, BATCH)) {
      if (signal.aborted) return;
      const body = await this.effects.verify(row.envelope, await ring(row));
      if (body.plugin !== plugin)
        throw new ExtensionEffectFailure(
          "scope_mismatch",
          "The parked row belongs to a different extension",
        );
      const cancelled = await withOrgScope(body.orgId, () => this.effects.cancelIfDeleted(body));
      if (cancelled || !row.has_reference) await settleHandoff(this.db.pool, plugin, login, row.id);
    }
  }
}
