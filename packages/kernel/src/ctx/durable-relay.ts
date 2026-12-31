import { EXTENSION_NAME_RE } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import { ConfiguredExtensionDbIdentity, type ExtensionDbIdentity } from "../db/extension-db.js";
import { pluginSchemaName } from "../db/plugin-schema-name.js";
import { ExtensionDbLogins } from "../extensions/db-logins.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import {
  deferHandoff,
  EXTENSION_EFFECT_HANDOFF,
  type HandoffGuard,
  type HandoffRow,
  handoffReference,
  handoffTable,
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
import { recordEffectParked } from "../infra/metrics/kernel-metrics.js";
import { OutboxDispatcher } from "../infra/outbox/outbox.dispatcher.js";
import { LockedInterval } from "../infra/schedule/locked-interval.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import { linkSignals } from "../linked-signal.js";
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
/** How long after staging an effect whose grant stays unconfirmed is retried before it is parked. */
export const UNCONFIRMED_LIMIT_MS = 24 * 60 * 60 * 1000;
/** The fixed retry interval of an effect whose grant is unconfirmed (it spends no attempt). */
const UNCONFIRMED_RETRY_SECONDS = 30;
const HANDOFF_MISSING = "handoff_missing: The extension handoff table is missing";
const HANDOFF_FOREIGN = "handoff_foreign: The extension handoff table is not the provisioned one";
/** The replica status notes of a handoff health fault, by failure code. */
const HANDOFF_FAULTS = {
  handoff_missing: HANDOFF_MISSING,
  handoff_foreign: HANDOFF_FOREIGN,
} as const;
type HandoffFault = keyof typeof HANDOFF_FAULTS;

@Injectable()
export class ExtensionEffectRelay {
  constructor(
    @Inject(OutboxDispatcher) private readonly dispatcher: OutboxDispatcher,
    @Inject(ExtensionEffects) private readonly effects: ExtensionEffects,
    @Inject(ExtensionEffectKeys) private readonly keys: ExtensionEffectKeys,
    @Inject(ConfiguredExtensionDbIdentity) private readonly identity: ExtensionDbIdentity,
    @Inject(KernelDb) private readonly db: KernelDb,
    @Inject(KernelConfigService) readonly config: KernelConfigService,
    @Inject(LockService) readonly lockService: LockService,
    @Inject(KERNEL_LOGGER) readonly log: KernelLogger,
    /** A missing or foreign handoff table owes the reconcile that restores it. */
    @Inject(ExtensionDbLogins)
    private readonly dbLogins: Pick<ExtensionDbLogins, "oweHandoffRepair">,
  ) {}

  /**
   * Test seam: the clock of {@link UNCONFIRMED_LIMIT_MS} (a test moves it instead of waiting).
   */
  now: () => number = () => Date.now();

  @LockedInterval(EXTENSION_HANDOFF_RELAY, () => 2000)
  async relay(signal?: AbortSignal): Promise<void> {
    await this.relayOnce(signal);
  }

  @LockedInterval("extension-effect-key-retirement", () => 60_000)
  async retireKeys(): Promise<void> {
    await this.keys.retireUnused();
  }

  private async listHandoffTables() {
    return asPlatform("Find provisioned extension handoff tables", async () => {
      // During a rolling upgrade an older provisioner can still create a table without recording it.
      await sql`
        insert into capybara.extension_handoff_tables (schema_name)
        select n.nspname from pg_catalog.pg_class c
        join pg_catalog.pg_namespace n on n.oid = c.relnamespace
        where c.relname = ${EXTENSION_EFFECT_HANDOFF} and c.relkind = 'r'
          and n.nspname ~ '^plugin_[a-z][a-z0-9_]{1,40}$'
        on conflict do nothing
      `.execute(this.db.db);
      return this.db.db
        .selectFrom("extension_handoff_tables")
        .select(["schema_name", "handoff_oid", "handoff_owner"])
        .execute();
    });
  }

  private createRingLoader(): (
    row: HandoffRow,
  ) => ReturnType<ExtensionEffectKeys["forVerification"]> {
    let loaded: ReturnType<ExtensionEffectKeys["forVerification"]> | undefined;
    let loadedAt = 0;
    let refreshed = false;
    const load = () => {
      loadedAt = Date.now();
      return this.keys.forVerification();
    };
    return async (row: HandoffRow) => {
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
  }

  private async handleRelayError(
    error: unknown,
    plugin: string,
    schema: string,
    oid: string | null,
    owner: string | null,
  ): Promise<void> {
    const failure = classifyEffectFailure(error);
    if (failure.code !== "handoff_missing" && failure.code !== "handoff_foreign") {
      this.log.warn("Extension handoff relay failed", { plugin, code: failure.code });
      return;
    }
    const status = await this.handoffStatus(plugin, schema, oid, owner);
    if (status === "changed") return;
    if (status === "unready") {
      // Clear a previous fault when the login is disabled or no longer ready.
      await this.handoffHealth(schema, plugin, null);
      return;
    }
    if (await this.handoffHealth(schema, plugin, failure.code)) {
      this.log.error("Extension handoff health fault", {
        plugin,
        code: failure.code,
        message: failure.message,
      });
    }
    // the reconcile restores the provisioned table (once per generation)
    if (await this.dbLogins.oweHandoffRepair(plugin)) {
      this.log.warn("Extension handoff repair owed", { plugin, code: failure.code });
    }
  }

  private async relayPluginTable(
    plugin: string,
    schema: string,
    oid: string | null,
    owner: string | null,
    ring: (row: HandoffRow) => ReturnType<ExtensionEffectKeys["forVerification"]>,
    active: AbortSignal,
  ): Promise<void> {
    try {
      const {
        rows: [table],
      } = await sql<{ present: boolean }>`
        select pg_catalog.to_regclass(${handoffTable(plugin)}) is not null as present
      `.execute(this.db.db);
      if (!table?.present)
        throw new ExtensionEffectFailure(
          "handoff_missing",
          "The extension handoff table is missing",
        );
      const identity = this.identity.login(plugin);
      // Every claim is checked against the relation the reconcile recorded: its OID and its
      // owner; an unrecorded one (not provisioned yet) claims nothing either
      if (oid === null || owner === null) {
        throw new ExtensionEffectFailure(
          "handoff_foreign",
          "The extension handoff table is not recorded as provisioned",
        );
      }
      const guard: HandoffGuard = {
        login: identity.login,
        expected: { oid: String(oid), owner: String(owner) },
      };
      await asPlatform("Relay extension handoffs and their outbox references", async () => {
        await this.redrive(plugin, guard, ring, active);
        await this.ingest(plugin, guard, ring, active);
        await this.cleanup(plugin, guard, ring, active);
      });
      if (!active.aborted) await this.handoffHealth(schema, plugin, null);
    } catch (error) {
      if (active.aborted) return;
      await this.handleRelayError(error, plugin, schema, oid, owner);
    }
  }

  async relayOnce(signal?: AbortSignal): Promise<void> {
    const tables = await this.listHandoffTables();
    const ring = this.createRingLoader();
    for (const { schema_name: schema, handoff_oid: oid, handoff_owner: owner } of tables) {
      if (signal?.aborted) return;
      const plugin = schema.slice("plugin_".length).replaceAll("_", "-");
      if (!EXTENSION_NAME_RE.test(plugin) || pluginSchemaName(plugin) !== schema) continue;
      const lease = await this.lockService.acquire(`extension-effect-relay-${plugin}`, {
        ttlMs: 30_000,
        ...(signal && { signal }),
      });
      if (!lease) continue;
      // the relay's signal outlives this plugin's turn: a linked signal, detached in the finally
      const link = signal ? linkSignals([lease.lost, signal]) : undefined;
      const active = link?.signal ?? lease.lost;
      try {
        await this.relayPluginTable(plugin, schema, oid, owner, ring, active);
      } finally {
        link?.dispose();
        await lease.release();
      }
    }
  }

  // The first reconcile can register the table and mark the login ready after discovery.
  // Read both in one snapshot. A fault against an older identity is for the next scan to check.
  private async handoffStatus(
    plugin: string,
    schema: string,
    oid: string | null,
    owner: string | null,
  ): Promise<"changed" | "unready" | "ready"> {
    const row = await this.db.db
      .selectFrom("extension_handoff_tables as h")
      .leftJoin("extension_db_logins as l", (join) => join.on("l.name", "=", plugin))
      .select(["h.handoff_oid", "h.handoff_owner", "l.desired", "l.state"])
      .where("h.schema_name", "=", schema)
      .executeTakeFirst();
    if (!row || row.handoff_oid !== oid || row.handoff_owner !== owner) return "changed";
    return row.desired === "active" && row.state === "ready" ? "ready" : "unready";
  }

  /**
   * Records the handoff health (`missing` marks any fault) and returns whether it changed, so a
   * fault is logged once. The replica status note names the fault.
   */
  private async handoffHealth(
    schema: string,
    plugin: string,
    fault: HandoffFault | null,
  ): Promise<boolean> {
    const missing = fault !== null;
    const transition = await this.db.db
      .updateTable("extension_handoff_tables")
      .set({ missing })
      .where("schema_name", "=", schema)
      .where("missing", "=", !missing)
      .returning("schema_name")
      .executeTakeFirst();
    // Admission and setup errors take precedence over the handoff note.
    const notes = Object.values(HANDOFF_FAULTS);
    await this.db.db
      .updateTable("extension_replica_status")
      .set({ detail: fault === null ? null : HANDOFF_FAULTS[fault] })
      .where("plugin", "=", plugin)
      .$if(missing, (query) =>
        query.where((eb) => eb.or([eb("detail", "is", null), eb("detail", "in", notes)])),
      )
      .$if(!missing, (query) => query.where("detail", "in", notes))
      .execute();
    return transition !== undefined;
  }

  private async redrive(
    plugin: string,
    guard: HandoffGuard,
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
        const source = await readHandoffRow(this.db.pool, plugin, guard, reference.rowId);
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
        await settleHandoff(this.db.pool, plugin, guard, source.id);
      } catch (error) {
        if (!(error instanceof ExtensionEnvelopeClockSkew))
          await this.dispatcher.deferDirect(
            row.id,
            effectFailureMessage(classifyEffectFailure(error)),
          );
      }
    }
  }

  private async handleIngestFailure(
    error: unknown,
    plugin: string,
    guard: HandoffGuard,
    row: HandoffRow,
    verified: boolean,
    orgId: string | undefined,
    parks: number,
  ): Promise<{ settle: boolean; parked: boolean }> {
    if (error instanceof ExtensionEnvelopeClockSkew) return { settle: false, parked: false };
    if (
      !verified &&
      !(error instanceof InvalidExtensionEnvelope || error instanceof ExtensionEffectFailure)
    )
      throw error;
    const failure = classifyEffectFailure(error);
    const reason = effectFailureMessage(failure);
    // A grant the kernel cannot confirm (an epoch or grant read outage) is the kernel's
    // failure, not the effect's: it spends no attempt and is retried at a fixed interval
    // until UNCONFIRMED_LIMIT_MS after staging, then parked like an exhausted effect
    const unconfirmed = verified && failure.code === "grant_unconfirmed";
    const retry = unconfirmed
      ? () => deferHandoff(this.db.pool, plugin, guard, row, reason, UNCONFIRMED_RETRY_SECONDS)
      : () => retryHandoff(this.db.pool, plugin, guard, row, reason);
    const owedLonger = unconfirmed
      ? this.now() - row.created_at.getTime() < UNCONFIRMED_LIMIT_MS
      : verified && row.attempts < LAST_RETRY;
    if (owedLonger || parks >= PARK_BUDGET) {
      await retry();
      return { settle: false, parked: false };
    }
    const reference = handoffReference(plugin, row);
    const org = verified ? orgId : undefined;
    const jobId = `extension-handoff-${effectHash([plugin, row.id])}`;
    if (!(await this.effects.park(org, jobId, reference, reason, row.attempts + 1))) {
      await retry();
      return { settle: false, parked: false };
    }
    let parkReason: "grant_unconfirmed" | "exhausted" | "invalid" = "invalid";
    if (unconfirmed) parkReason = "grant_unconfirmed";
    else if (verified) parkReason = "exhausted";
    recordEffectParked(parkReason);
    if (unconfirmed) {
      this.log.error("Extension effect parked: its grant stayed unconfirmed", {
        plugin,
        code: failure.code,
      });
    }
    if (verified) {
      await markHandoffParked(this.db.pool, plugin, guard, row.id, reason);
      return { settle: false, parked: true };
    }
    return { settle: true, parked: true };
  }

  private async ingest(
    plugin: string,
    guard: HandoffGuard,
    ring: (row: HandoffRow) => ReturnType<ExtensionEffectKeys["forVerification"]>,
    signal: AbortSignal,
  ): Promise<void> {
    const rows = await readHandoff(this.db.pool, plugin, guard, BATCH);
    let parks = 0;
    for (const row of rows) {
      if (signal.aborted) return;
      let body: Awaited<ReturnType<ExtensionEffects["verify"]>> | undefined;
      let verified = false;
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
        const outcome = await this.handleIngestFailure(
          error,
          plugin,
          guard,
          row,
          verified,
          body?.orgId,
          parks,
        );
        if (outcome.parked) parks++;
        if (!outcome.settle) continue;
      }
      await settleHandoff(this.db.pool, plugin, guard, row.id);
    }
  }

  private async cleanup(
    plugin: string,
    guard: HandoffGuard,
    ring: (row: HandoffRow) => ReturnType<ExtensionEffectKeys["forVerification"]>,
    signal: AbortSignal,
  ): Promise<void> {
    for (const row of await readUnreferencedParks(this.db.pool, plugin, guard, BATCH)) {
      if (signal.aborted) return;
      const body = await this.effects.verify(row.envelope, await ring(row));
      if (body.plugin !== plugin)
        throw new ExtensionEffectFailure(
          "scope_mismatch",
          "The parked row belongs to a different extension",
        );
      const cancelled = await withOrgScope(body.orgId, () => this.effects.cancelIfDeleted(body));
      if (cancelled || !row.has_reference) await settleHandoff(this.db.pool, plugin, guard, row.id);
    }
  }
}
