import { randomUUID } from "node:crypto";
import type { PluginManifest } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { sql } from "kysely";
import type { KernelSchemaDb, PluginEffectError, ScopeSyncOp } from "../db/kernel-schema.js";
import { ApiError } from "../errors.js";
import { EffectiveConfigs } from "../extensions/effective-config.js";
import { STALE_RECONCILE_PERIODS } from "../extensions/lifecycle-topics.js";
import { ExtensionRegistry } from "../extensions/registry.js";
import { audit } from "../identity/audit.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { withOrgScope } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { LockService } from "../infra/lock/lock.service.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import { type HintPublisher, publishCapabilities } from "../invalidation/audiences.js";
import { InvalidationHints } from "../invalidation/invalidation-hints.js";
import type { KernelLogger } from "../log.js";
import { OrgLock } from "../orgs/org-lock.js";
import {
  type EffectJob,
  effectGeneration,
  oweEffectWork,
  recoverEffectWork,
} from "./effect-work.js";
import { isUsable } from "./ownership.js";
import { type InstallPlan, PluginInstaller } from "./plugin-install.js";
import {
  pluginEffectsWanted,
  ScopeNoLongerWanted,
  ScopeStillWanted,
  wantedByScope,
} from "./scope-state.js";
import { oweTemplateConnectors } from "./template-connector-jobs.js";

/** What a convergence attempt for one affected pair did. */
export type ScopeSyncResult = "installed" | "removed" | "unchanged" | "deferred";

type ScopeAttempt = { failure?: { op: ScopeSyncOp; code: string }; intentOnly?: boolean };
class SupersededEffect extends Error {}
class FailedEffect extends Error {}

/** How long one org's pairs wait for each other (an install can take a while). */
const ORG_LOCK_TTL_MS = 60_000;
const ORG_LOCK_WAIT_MS = 10 * 60_000;
/** The maximum number of effect jobs one worker processes at once. */
export const PLUGIN_SCOPE_CONCURRENCY = 2;
export { PLUGIN_EFFECT_QUEUE } from "./effect-work.js";

@Injectable()
export class PluginScopeSync {
  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(OutboxService) private readonly outbox: Pick<OutboxService, "add" | "addMany">,
    @Inject(PluginInstaller) private readonly installer: PluginInstaller,
    @Inject(ExtensionRegistry) private readonly registry: ExtensionRegistry,
    @Inject(KernelConfigService) private readonly config: KernelConfigService,
    @Inject(EffectiveConfigs) private readonly effective: Pick<EffectiveConfigs, "get">,
    @Inject(OrgLock) private readonly orgLock: OrgLock,
    @Inject(LockService) private readonly locks: LockService,
    @Inject(KERNEL_LOGGER) private readonly log: KernelLogger,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(InvalidationHints) private readonly hints: HintPublisher,
  ) {}

  private get db(): KernelSchemaDb {
    return this.kdb.db;
  }

  @Transactional({ propagation: "mandatory" })
  async enqueueItem(itemId: string, previousOrgs: readonly string[] = []): Promise<void> {
    await oweEffectWork(this.outbox, this.db, { itemIds: [itemId], previousOrgs });
  }

  @Transactional({ propagation: "mandatory" })
  async enqueueOrg(orgId: string): Promise<void> {
    await oweEffectWork(this.outbox, this.db, { orgId });
  }

  @Transactional()
  async recover(): Promise<void> {
    await recoverEffectWork(this.outbox, this.db);
  }

  async process(data: EffectJob, jobId: string, signal?: AbortSignal): Promise<void> {
    const generation = effectGeneration(jobId, data);
    await this.syncPair(data.itemId, data.orgIds[0], signal, generation);
  }

  /** Allow another worker to apply the effects while a live replica has the revision. */
  private async extensionReady(
    itemId: string,
    orgId: string,
    version: string,
    generation?: string,
  ): Promise<boolean> {
    const v = await this.db
      .selectFrom("catalog_item_versions")
      .select("manifest")
      .where("item_id", "=", itemId)
      .where("version", "=", version)
      .executeTakeFirst();
    const m = v?.manifest as PluginManifest | undefined;
    if (!m?.extension) return true;
    // Trusted and isolated instances both activate in the same registry.
    if (this.registry.current(m.name)) return true;
    const install = await this.db
      .selectFrom("extension_installs")
      .select(["desired_state", "sha256"])
      .where("name", "=", m.name)
      .executeTakeFirst();
    if (install?.desired_state !== "enabled") return true;
    // An enabled extension whose database login the reconcile is still bringing up
    // (after an enable or approval) is about to load; it waits like a replica still loading it.
    const login = await this.db
      .selectFrom("extension_db_logins")
      .select(["desired", "state"])
      .where("name", "=", m.name)
      .executeTakeFirst();
    const converging =
      login?.desired === "active" && login.state !== "ready" && login.state !== "failed";
    const staleSeconds =
      STALE_RECONCILE_PERIODS * this.config.get().extensionHost.reconcileIntervalSeconds;
    const ready = await this.db
      .selectFrom("extension_replica_status")
      .select("replica_id")
      .where("plugin", "=", m.name)
      .where("sha256", "=", install.sha256)
      .where("state", "=", "loaded")
      .where("heartbeat_at", ">", sql<Date>`now() - make_interval(secs => ${staleSeconds})`)
      .executeTakeFirst();
    if ((ready || converging) && generation !== undefined) {
      const canDefer = await this.db
        .selectFrom("plugin_effect_work")
        .select("generation")
        .where("item_id", "=", itemId)
        .where("org_id", "=", orgId)
        .where("generation", "=", generation)
        .where("generation_started_at", ">", sql<Date>`now() - interval '5 minutes'`)
        .executeTakeFirst();
      if (canDefer) return false;
    }
    throw new ApiError(
      "catalog.not_deployed",
      `Extension ${m.name} is not loaded on this worker. Check the extension's deployment status.`,
    );
  }

  /** Converges one (item, org), under the org's sync lock; `signal` ends the wait for it. */
  syncPair(
    itemId: string,
    orgId: string,
    signal?: AbortSignal,
    generation?: string,
  ): Promise<ScopeSyncResult> {
    return this.locks.run(
      `plugin-scope-org-${orgId}`,
      {
        ttlMs: ORG_LOCK_TTL_MS,
        waitMs: ORG_LOCK_WAIT_MS,
        ...(signal !== undefined && { signal }),
      },
      ({ lost }) =>
        withOrgScope(orgId, async () => {
          if (generation !== undefined && !(await this.current(itemId, orgId, generation))) {
            return "unchanged";
          }
          const attempt: ScopeAttempt = {};
          try {
            return await this.apply(itemId, orgId, attempt, lost, generation);
          } catch (error) {
            if (error instanceof SupersededEffect) return "unchanged";
            if (!(error instanceof FailedEffect) || !attempt.failure) throw error;
            lost.throwIfAborted();
            await this.settleFailure(itemId, orgId, attempt.failure, generation);
            return "unchanged";
          }
        }),
    );
  }

  @Transactional()
  private async apply(
    itemId: string,
    orgId: string,
    attempt: ScopeAttempt,
    lost: AbortSignal,
    generation?: string,
  ): Promise<ScopeSyncResult> {
    if (generation !== undefined && !(await this.current(itemId, orgId, generation))) {
      return "unchanged";
    }
    const org = await this.orgLock.tryLock(orgId);
    if (generation !== undefined && !(await this.current(itemId, orgId, generation))) {
      return "unchanged";
    }
    lost.throwIfAborted();
    const result = org ? await this.syncLocked(itemId, orgId, attempt, generation) : "unchanged";
    lost.throwIfAborted();
    if (attempt.failure) throw new FailedEffect();
    if (result === "deferred") return result;
    if (!(await this.settleGeneration(itemId, orgId, generation))) {
      throw new SupersededEffect();
    }
    // the pair's generation settled: the org's capabilities changed (one hint per owed pair, the
    // org set the writer computed)
    publishCapabilities(this.hints, [orgId]);
    await this.db
      .updateTable("plugin_installs")
      .set({ status: "on", error: null })
      .where("item_id", "=", itemId)
      .where("org_id", "=", orgId)
      .where("version", "is not", null)
      .where("status", "=", "install_failed")
      .execute();
    if (attempt.intentOnly) {
      await this.db
        .deleteFrom("plugin_installs")
        .where("item_id", "=", itemId)
        .where("org_id", "=", orgId)
        .where("version", "is", null)
        .where((eb) =>
          eb.not(
            eb.exists(
              eb
                .selectFrom("plugin_install_components")
                .select("install_id")
                .whereRef("install_id", "=", "plugin_installs.id"),
            ),
          ),
        )
        .execute();
    }
    await this.db
      .deleteFrom("plugin_effect_work")
      .where("item_id", "=", itemId)
      .where("org_id", "=", orgId)
      .where("state", "=", "settled")
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom("catalog_items")
            .select("id")
            .where("id", "=", itemId)
            .where("deleted_at", "is not", null),
        ),
      )
      .execute();
    return result;
  }

  private async current(itemId: string, orgId: string, generation: string): Promise<boolean> {
    return (
      (await this.db
        .selectFrom("plugin_effect_work")
        .select("generation")
        .where("item_id", "=", itemId)
        .where("org_id", "=", orgId)
        .where("generation", "=", generation)
        .where("state", "=", "pending")
        .executeTakeFirst()) !== undefined
    );
  }

  private async settleGeneration(
    itemId: string,
    orgId: string,
    generation?: string,
  ): Promise<boolean> {
    if (generation === undefined) return true;
    const row = await this.db
      .updateTable("plugin_effect_work")
      .set({ state: "settled", updated_at: new Date() })
      .where("item_id", "=", itemId)
      .where("org_id", "=", orgId)
      .where("generation", "=", generation)
      .where("state", "=", "pending")
      .returning("generation")
      .executeTakeFirst();
    return row !== undefined;
  }

  private async syncLocked(
    itemId: string,
    orgId: string,
    attempt: ScopeAttempt,
    generation?: string,
  ): Promise<ScopeSyncResult> {
    const item = await this.db
      .selectFrom("catalog_items")
      .select([
        "id",
        "scope",
        "builtin",
        "disabled",
        "deleted_at",

        "latest_version",
        "platform_synced_version",
      ])
      .where("id", "=", itemId)
      .executeTakeFirst();
    const org = await this.db
      .selectFrom("orgs")
      .select("id")
      .where("id", "=", orgId)
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    if (!item || !org || item.builtin) return "unchanged";
    const live = await this.db
      .selectFrom("plugin_installs")
      .select(["id", "version"])
      .where("org_id", "=", orgId)
      .where("item_id", "=", itemId)
      .executeTakeFirst();
    const wanted = await pluginEffectsWanted(this.db, orgId, itemId);
    if (wanted) {
      return this.syncWanted(item, live, orgId, attempt, generation);
    }
    return this.syncUnwanted(itemId, live, orgId, attempt);
  }

  private async syncWanted(
    item: {
      id: string;
      scope: string;
      builtin: boolean;
      disabled: boolean;
      deleted_at: Date | null;
      latest_version: string;
      platform_synced_version: string | null;
    },
    live: { id: string; version: string | null } | undefined,
    orgId: string,
    attempt: ScopeAttempt,
    generation?: string,
  ): Promise<ScopeSyncResult> {
    if (live?.version != null) {
      // A platform update may have added dependencies: installed here (rule 9, Task 7)
      try {
        // a dependency just installed may provide the connector kind of a template the org
        // never got a connector from (ruling R27); nothing installed, nothing new to provide
        if ((await this.installer.addMissingDependencies(orgId, live.id)) > 0) {
          await oweTemplateConnectors(this.outbox, this.db, orgId);
        }
      } catch (e) {
        this.failed(orgId, item.id, "dependencies", e, attempt);
      }
      return "unchanged";
    }
    // A dependency-only install is owned and recorded by the enabling root's effects.
    if (!isUsable(item) || !(await wantedByScope(this.db, orgId, item.id))) return "unchanged";
    // The platform's version (one per deployment, Task 7); the latest import before the first sync
    const version = item.platform_synced_version ?? item.latest_version;
    try {
      if (!(await this.extensionReady(item.id, orgId, version, generation))) return "deferred";
      const install = await this.installer.install(
        orgId,
        null,
        item.id,
        version,
        {},
        { via: "scope" },
      );
      attempt.intentOnly = install === null;
      return install === null ? "unchanged" : "installed";
    } catch (e) {
      // A person switched it off (or the scope changed) after this decision: the installer's
      // re-check under the org row lock refused it, nothing written
      if (e instanceof ScopeNoLongerWanted) return "unchanged";
      // Another install of this item got there first (a person, or a dependency): converged
      if (
        e instanceof ApiError &&
        (e.code === "plugin.already_installed" || e.code === "plugin.install_in_progress")
      ) {
        return "unchanged";
      }
      this.failed(orgId, item.id, "install", e, attempt);
      return "unchanged";
    }
  }

  private async syncUnwanted(
    itemId: string,
    live: { id: string; version: string | null } | undefined,
    orgId: string,
    attempt: ScopeAttempt,
  ): Promise<ScopeSyncResult> {
    // Off intent removes applied ownership or the journal of an interrupted legacy attempt.
    if (!live) return "unchanged";
    const deps = await this.createdDependencies(orgId, live.id);
    try {
      await this.installer.uninstall(orgId, null, live.id, { via: "scope" });
    } catch (e) {
      // A person switched it on (or the scope changed, or another install came to depend on it)
      // after this decision: the installer's re-check under the org row lock refused it
      if (e instanceof ScopeStillWanted) return "unchanged";
      this.failed(orgId, itemId, "uninstall", e, attempt);
      return "unchanged";
    }
    // Dependency installs it took along may be wanted on by their own scope: synced again
    await this.enqueueDependencyEffects(
      deps.filter((dep) => dep !== itemId),
      orgId,
    );
    return "removed";
  }

  @Transactional()
  private async enqueueDependencyEffects(itemIds: string[], orgId: string): Promise<void> {
    await oweEffectWork(this.outbox, this.db, {
      itemIds,
      orgId,
      previousOrgs: [orgId],
      includeDependents: false,
    });
  }

  /** The items of the dependency installs this install (of `orgId`) created. */
  private async createdDependencies(orgId: string, installId: string): Promise<string[]> {
    // `ref` is text: the child install ids are read first, then their items
    const refs = await this.db
      .selectFrom("plugin_install_components")
      .select("ref")
      .where("install_id", "=", installId)
      .where("kind", "=", "plugin")
      .where("created", "=", true)
      .execute();
    if (refs.length === 0) return [];
    const rows = await this.db
      .selectFrom("plugin_installs")
      .select("item_id")
      .where("org_id", "=", orgId)
      .where(
        "id",
        "in",
        refs.map((r) => r.ref),
      )
      .execute();
    return rows.map((r) => r.item_id);
  }

  /**
   * Whether installing the item (with the dependencies the org lacks) leaves an extension whose
   * effective config for the org is not valid (a required overridable field the platform leaves
   * empty and the org has no copy of): the plugin then comes on `needs_config` (the scope preview
   * lists such orgs). Connector templates never count: they become connectors (plugin pages spec
   * §5.2.2).
   */
  async needsConfig(orgId: string, itemId: string, version: string): Promise<boolean> {
    const v = await this.db
      .selectFrom("catalog_item_versions")
      .select("manifest")
      .where("item_id", "=", itemId)
      .where("version", "=", version)
      .executeTakeFirst();
    const root = v?.manifest as PluginManifest | undefined;
    if (root === undefined) return false;
    if (await this.extensionConfigInvalid(orgId, root)) return true;
    // the dependencies the install would bring (planning reads no input of the org)
    const plan = await this.installer.plan(orgId, null, itemId, version, null, "", undefined);
    const visit = async (p: InstallPlan): Promise<boolean> => {
      if (await this.extensionConfigInvalid(orgId, p.manifest)) return true;
      for (const d of p.dependencies) if (d.plan && (await visit(d.plan))) return true;
      return false;
    };
    return visit(plan);
  }

  /** Whether the plugin's extension (manifest `m`), loaded here, has no valid config for the org. */
  private async extensionConfigInvalid(orgId: string, m: PluginManifest): Promise<boolean> {
    if (!m.extension) return false;
    // not loaded here: `extensionReady` decides; an extension without overridable fields is ok
    if (!this.registry.manifests().some((x) => x.name === m.name)) return false;
    return !(await this.effective.get(orgId, m.name)).ok;
  }

  private failed(
    orgId: string,
    itemId: string,
    op: ScopeSyncOp,
    error: unknown,
    attempt: ScopeAttempt,
  ): void {
    const code = error instanceof ApiError ? error.code : "internal";
    this.log.warn("plugin effect failed", { orgId, itemId, op, code, err: error });
    attempt.failure = { op, code };
  }

  @Transactional()
  private async settleFailure(
    itemId: string,
    orgId: string,
    failure: NonNullable<ScopeAttempt["failure"]>,
    generation?: string,
  ): Promise<void> {
    if (!(await this.orgLock.tryLock(orgId))) return;
    if (!(await this.settleGeneration(itemId, orgId, generation))) return;
    // the pair settled as failed: the org's catalog shows the failure (and the intent it settles)
    publishCapabilities(this.hints, [orgId]);
    const { op, code } = failure;
    const error: PluginEffectError = {
      generation: generation ?? "0",
      operation: op,
      code,
      message: `Plugin setup could not complete the ${op} operation (${code}). Check the plugin's configuration and dependencies.`,
      attemptedAt: new Date().toISOString(),
    };
    const prior = await this.db
      .selectFrom("plugin_installs")
      .select("error")
      .where("item_id", "=", itemId)
      .where("org_id", "=", orgId)
      .executeTakeFirst();
    if (prior?.error?.operation !== op || prior.error.code !== code) {
      await audit(this.db, {
        actorAccountId: null,
        orgId,
        action: "plugin.scope_sync_failed",
        target: itemId,
        detail: { via: "scope", op, code, message: error.message },
      });
    }
    await this.db
      .insertInto("plugin_installs")
      .values({
        id: randomUUID(),
        item_id: itemId,
        org_id: orgId,
        version: null,
        installed_by: null,
        status: "install_failed",
        error: JSON.stringify(error),
      })
      .onConflict((oc) =>
        oc
          .columns(["org_id", "item_id"])
          .doUpdateSet({ status: "install_failed", error: JSON.stringify(error) }),
      )
      .execute();
  }
}
