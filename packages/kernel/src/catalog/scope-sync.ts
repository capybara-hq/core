import type { PluginManifest } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import type { KernelSchemaDb, ScopeSyncOp } from "../db/kernel-schema.js";
import { ApiError } from "../errors.js";
import { EffectiveConfigs } from "../extensions/effective-config.js";
import { ExtensionRegistry } from "../extensions/registry.js";
import { audit } from "../identity/audit.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { withOrgScope } from "../infra/database/org-scope.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { LockService } from "../infra/lock/lock.service.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import {
  type EffectJob,
  effectGeneration,
  oweEffectWork,
  recoverEffectWork,
} from "./effect-work.js";
import { LIVE_INSTALL_STATUSES } from "./install-status.js";
import { isUsable } from "./ownership.js";
import { type InstallPlan, PluginInstaller } from "./plugin-install.js";
import {
  pluginEffectsWanted,
  ScopeNoLongerWanted,
  ScopeStillWanted,
  wantedByScope,
} from "./scope-state.js";
import { TemplateConnectorEnsurer } from "./template-connector-ensure.js";

/** What a convergence attempt for one affected pair did. */
export type ScopeSyncResult = "installed" | "removed" | "unchanged" | "deferred";

type ScopeAttempt = {
  failure?: { op: ScopeSyncOp; code: string; message: string };
};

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
    @Inject(OutboxService) private readonly outbox: Pick<OutboxService, "addMany">,
    @Inject(PluginInstaller) private readonly installer: PluginInstaller,
    @Inject(TemplateConnectorEnsurer)
    private readonly templateConnectors: Pick<
      TemplateConnectorEnsurer,
      "ensureTemplateConnectorsIn"
    >,
    @Inject(ExtensionRegistry) private readonly registry: ExtensionRegistry,
    @Inject(EffectiveConfigs) private readonly effective: Pick<EffectiveConfigs, "get">,
    @Inject(LockService) private readonly locks: LockService,
    @Inject(KERNEL_LOGGER) private readonly log: KernelLogger,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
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

  /** A replica with an enabled extension that has not loaded yet leaves the pair pending. */
  private async extensionReady(itemId: string, version: string): Promise<boolean> {
    const v = await this.db
      .selectFrom("catalog_item_versions")
      .select("manifest")
      .where("item_id", "=", itemId)
      .where("version", "=", version)
      .executeTakeFirst();
    const m = v?.manifest as PluginManifest | undefined;
    if (!m?.extension) return true;
    if (this.registry.manifests().some((x) => x.name === m.name)) return true;
    const install = await this.db
      .selectFrom("extension_installs")
      .select("desired_state")
      .where("name", "=", m.name)
      .executeTakeFirst();
    return install?.desired_state !== "enabled";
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
      () =>
        withOrgScope(orgId, async () => {
          if (generation !== undefined && !(await this.current(itemId, orgId, generation))) {
            return "unchanged";
          }
          const attempt: ScopeAttempt = {};
          const result = await this.syncLocked(itemId, orgId, attempt);
          if (result !== "deferred") await this.settle(itemId, orgId, attempt, generation);
          return result;
        }),
    );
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

  @Transactional()
  private async settle(
    itemId: string,
    orgId: string,
    attempt: ScopeAttempt,
    generation?: string,
  ): Promise<void> {
    if (generation !== undefined) {
      const row = await this.db
        .updateTable("plugin_effect_work")
        .set({ state: "settled", updated_at: new Date() })
        .where("item_id", "=", itemId)
        .where("org_id", "=", orgId)
        .where("generation", "=", generation)
        .where("state", "=", "pending")
        .returning("generation")
        .executeTakeFirst();
      if (!row) return;
    }
    if (attempt.failure) {
      const { op, code, message } = attempt.failure;
      await this.recordFailure(orgId, itemId, op, code, message);
      return;
    }
    await this.db
      .deleteFrom("plugin_scope_sync_failures")
      .where("item_id", "=", itemId)
      .where("org_id", "=", orgId)
      .execute();
  }

  private async syncLocked(
    itemId: string,
    orgId: string,
    attempt: ScopeAttempt,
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
      .where("deleted_at", "is", null)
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
      .select(["id", "status"])
      .where("org_id", "=", orgId)
      .where("item_id", "=", itemId)
      .where("status", "in", [...LIVE_INSTALL_STATUSES])
      .executeTakeFirst();
    const wanted = await pluginEffectsWanted(this.db, orgId, itemId);
    if (wanted) {
      if (live) {
        // A platform update may have added dependencies: installed here (rule 9, Task 7)
        if (live.status === "installed") {
          try {
            // a dependency just installed may provide the connector kind of a template the org
            // never got a connector from (ruling R27); nothing installed, nothing new to provide
            if ((await this.installer.addMissingDependencies(orgId, live.id)) > 0) {
              await this.templateConnectors.ensureTemplateConnectorsIn(orgId, undefined, {
                via: "scope",
              });
            }
          } catch (e) {
            await this.failed(orgId, itemId, "dependencies", e, attempt);
          }
        }
        return "unchanged";
      }
      // A dependency-only install is owned and recorded by the enabling root's effects.
      if (!isUsable(item) || !(await wantedByScope(this.db, orgId, itemId))) return "unchanged";
      // The platform's version (one per deployment, Task 7); the latest import before the first sync
      const version = item.platform_synced_version ?? item.latest_version;
      try {
        if (!(await this.extensionReady(itemId, version))) return "deferred";
        await this.installer.install(orgId, null, itemId, version, {}, { via: "scope" });
        return "installed";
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
        await this.failed(orgId, itemId, "install", e, attempt);
        return "unchanged";
      }
    }
    // Wanted off: only a settled install is removed (one still installing waits for the next
    // enqueue)
    if (live?.status !== "installed") return "unchanged";
    const deps = await this.createdDependencies(orgId, live.id);
    try {
      await this.installer.uninstall(orgId, null, live.id, { via: "scope" });
    } catch (e) {
      // A person switched it on (or the scope changed, or another install came to depend on it)
      // after this decision: the installer's re-check under the org row lock refused it
      if (e instanceof ScopeStillWanted) return "unchanged";
      await this.failed(orgId, itemId, "uninstall", e, attempt);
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
    await oweEffectWork(this.outbox, this.db, { itemIds, orgId, previousOrgs: [orgId] });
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

  /**
   * Logs and audits a failed install or uninstall (`plugin.scope_sync_failed`, actor null) and
   * records it as the pair's open failure (the super admin's inbox).
   */
  private async failed(
    orgId: string,
    itemId: string,
    op: ScopeSyncOp,
    e: unknown,
    attempt: ScopeAttempt,
  ): Promise<void> {
    const code = e instanceof ApiError ? e.code : "internal";
    const message = e instanceof Error ? e.message : String(e);
    this.log.warn("plugin scope sync failed", { orgId, itemId, op, code, err: e });
    attempt.failure = { op, code, message };
  }

  @Transactional({ propagation: "mandatory" })
  private async recordFailure(
    orgId: string,
    itemId: string,
    op: ScopeSyncOp,
    code: string,
    message: string,
  ): Promise<void> {
    // The same failure again (the pair's open one: an org whose connector kind stays unavailable,
    // synced by every later owing of the item) refreshes its time without another audit row
    const open = await this.db
      .selectFrom("plugin_scope_sync_failures")
      .select(["op", "code", "message"])
      .where("item_id", "=", itemId)
      .where("org_id", "=", orgId)
      .forUpdate()
      .executeTakeFirst();
    if (open?.op !== op || open.code !== code || open.message !== message) {
      await audit(this.db, {
        actorAccountId: null,
        orgId,
        action: "plugin.scope_sync_failed",
        target: itemId,
        detail: { via: "scope", op, code, message },
      });
    }
    const failure = { op, code, message, failed_at: new Date() };
    await this.db
      .insertInto("plugin_scope_sync_failures")
      .values({ item_id: itemId, org_id: orgId, ...failure })
      .onConflict((oc) => oc.columns(["item_id", "org_id"]).doUpdateSet(failure))
      .execute();
  }
}
