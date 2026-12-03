import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import { ConfiguredExtensionDbIdentity, type ExtensionDbIdentity } from "../db/extension-db.js";
import { ExtensionRegistry } from "../extensions/registry.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { readHandoff, retryHandoff, settleHandoff } from "../infra/database/extension-handoff.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { asPlatform, withOrgScope } from "../infra/database/org-scope.js";
import { LockService } from "../infra/lock/lock.service.js";
import { OutboxDispatcher } from "../infra/outbox/outbox.dispatcher.js";
import { LockedInterval } from "../infra/schedule/locked-interval.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import { type ExtensionEffectEnvelope, ExtensionEffects } from "./durable-effects.service.js";
import {
  ExtensionEnvelopeClockSkew,
  effectHash,
  InvalidExtensionEnvelope,
} from "./durable-envelope.js";
import { EXTENSION_EFFECT_REDRIVE_JOB } from "./durable-job.js";

const EXTENSION_HANDOFF_RELAY = "extension-handoff-relay";
const BATCH = 32;

@Injectable()
export class ExtensionEffectRelay {
  constructor(
    @Inject(OutboxDispatcher) private readonly dispatcher: OutboxDispatcher,
    @Inject(ExtensionEffects) private readonly effects: ExtensionEffects,
    @Inject(ConfiguredExtensionDbIdentity) private readonly identity: ExtensionDbIdentity,
    @Inject(ExtensionRegistry) private readonly registry: ExtensionRegistry,
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(KernelConfigService) readonly config: KernelConfigService,
    @Inject(LockService) readonly lockService: LockService,
    @Inject(KERNEL_LOGGER) readonly log: KernelLogger,
  ) {}

  @LockedInterval(EXTENSION_HANDOFF_RELAY, () => 2000)
  async relay(signal?: AbortSignal): Promise<void> {
    await this.redrive(signal);
    const plugins = await asPlatform("Find known extension handoff tables", () =>
      this.db.db.selectFrom("extension_name_owners").select("name").execute(),
    );
    const names = new Set([
      ...plugins.map(({ name }) => name),
      ...this.registry.all().map(({ name }) => name),
    ]);
    for (const plugin of names) {
      if (signal?.aborted) return;
      try {
        await this.ingest(plugin, signal);
      } catch {
        this.log.warn("Extension effect handoff is unavailable", { plugin });
      }
    }
  }

  private async redrive(signal?: AbortSignal): Promise<void> {
    // org-filter: deployment-wide outbox scan; the signed envelope supplies the delivery scope.
    await asPlatform("Redrive extension effects retained in the outbox", async () => {
      const rows = await this.db.db
        .selectFrom("outbox")
        .select(["id", "org_id", "data"])
        .where("job_name", "=", EXTENSION_EFFECT_REDRIVE_JOB)
        .where("dead_at", "is", null)
        .where("next_attempt_at", "<=", sql<Date>`now()`)
        .orderBy("id")
        .limit(BATCH)
        .execute();
      for (const row of rows) {
        if (signal?.aborted) return;
        try {
          const data = row.data as { envelope: ExtensionEffectEnvelope };
          const body = await this.effects.verify(data.envelope);
          if (body.orgId !== row.org_id) throw new Error("Extension redrive scope mismatch");
          await withOrgScope(body.orgId, () => this.effects.deliver(body));
          await this.db.db.deleteFrom("outbox").where("id", "=", row.id).execute();
        } catch (error) {
          if (!(error instanceof ExtensionEnvelopeClockSkew))
            await this.dispatcher.deferDirect(row.id);
        }
      }
    });
  }

  private async ingest(plugin: string, signal?: AbortSignal): Promise<void> {
    const identity = this.identity.resolve(plugin);
    const extensionLogin = identity.separate ? identity.login : null;
    const rows = await readHandoff(this.db.pool, plugin, extensionLogin, BATCH);
    for (const row of rows) {
      if (signal?.aborted) return;
      const { id, envelope } = row;
      let body: Awaited<ReturnType<ExtensionEffects["verify"]>> | undefined;
      try {
        body = await this.effects.verify(envelope);
      } catch (error) {
        if (error instanceof ExtensionEnvelopeClockSkew) continue;
        if (!(error instanceof InvalidExtensionEnvelope)) throw error;
      }
      if (!body || body.plugin !== plugin) {
        await asPlatform("Park unverified extension effect", () =>
          this.effects.park(
            undefined,
            `extension-handoff-${effectHash([plugin, id])}`,
            { envelope },
            "Extension effect failed signature or scope verification",
          ),
        );
      } else {
        const verified = body;
        try {
          await withOrgScope(verified.orgId, () => this.effects.deliver(verified));
        } catch {
          if (row.attempts < 19) {
            await retryHandoff(this.db.pool, plugin, extensionLogin, row);
            continue;
          }
          const jobId = `extension-handoff-${effectHash([plugin, verified.orgId, id])}`;
          await withOrgScope(verified.orgId, () =>
            this.effects.park(
              verified.orgId,
              jobId,
              { orgId: verified.orgId, envelope },
              "Extension effect delivery failed",
            ),
          );
        }
      }
      await settleHandoff(this.db.pool, plugin, extensionLogin, id);
    }
  }
}
