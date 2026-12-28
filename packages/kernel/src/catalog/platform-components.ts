// Platform components (plugin scope phase 2, rulings A2 and C2): the skills, agent templates,
// connector templates and themes of a catalog item, stored once for the deployment. Files live
// under `deployment/platform/{skills,agent-templates,themes}/…/`, never under an org prefix (orgs
// are purged by prefix): a plugin sync's under the digest of their content
// (`sha256-<digest>/`, {@link contentPrefix}), an upload's or a promotion's under
// `<id>/<version>-<uuid>/`.
import { createHash } from "node:crypto";
import { type AgentTemplate, parseAgentTemplate } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import type { KernelSchemaDb, SkillManifest } from "../db/kernel-schema.js";
import { ApiError } from "../errors.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { KERNEL_LOGGER } from "../infra/tokens.js";
import type { HintPublisher } from "../invalidation/audiences.js";
import { InvalidationHints } from "../invalidation/invalidation-hints.js";
import type { KernelLogger } from "../log.js";
import { readSkillPackage, type SkillPackageFile, type skillManifest } from "../skills/package.js";
import { type PrefixedStorage, StorageService } from "../storage/storage.service.js";
import { putCatalogFiles } from "./catalog-items.js";
import { initializeCatalogDependencyEdges } from "./dependency-edges.js";
import { CatalogItemLock } from "./locks.js";
import { applySyncPlan, markCatalogSynced } from "./platform-components/sync-apply.js";
import { planSyncFrom, readSyncSource, writePlanFiles } from "./platform-components/sync-plan.js";
import {
  nameChanged,
  type OwnerVersion,
  ownedByOrg,
  type PlatformSyncResult,
  type PreparedSync,
  platformAgentTemplatePrefix,
  platformSkillPrefix,
  type SyncPlan,
  type SyncSource,
  type UploadActor,
  type UploadedComponentVersion,
  uniqueVersionPrefix,
} from "./platform-components/types.js";
import {
  insertOwnerSkillVersion,
  insertUploadedSkillVersion,
  insertUploadedTemplateVersion,
  readLiveSkill,
  readLiveTemplate,
} from "./platform-components/uploads.js";

export {
  type ChangedConnectorTemplateRef,
  type ChangedRef,
  contentPrefix,
  type OwnerVersion,
  PlanStale,
  type PlatformSyncResult,
  type PreparedSync,
  platformAgentTemplatePrefix,
  platformSkillPrefix,
  type SyncPlan,
  type SyncSource,
  type UploadActor,
  type UploadedComponentVersion,
  uniqueVersionPrefix,
} from "./platform-components/types.js";

/**
 * Writes the platform rows of a catalog version's components, in the transaction of the import
 * that creates an item and of a plugin update to a new version.
 */
@Injectable()
export class PlatformComponents {
  /** Where the files are read and written (the kernel's object storage; the CLI's own). */
  private files: PrefixedStorage;

  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(StorageService) storage: StorageService,
    @Inject(CatalogItemLock) private readonly itemLock: CatalogItemLock,
    @Inject(KERNEL_LOGGER) private readonly log: KernelLogger,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    /** The connectors a re-import relinks publish `capabilities` to their orgs. */
    @Inject(InvalidationHints) private readonly hints: HintPublisher,
  ) {
    this.files = storage;
  }

  private get db(): KernelSchemaDb {
    return this.kdb.db;
  }

  @Transactional()
  async initializeDependencyEdges(): Promise<void> {
    await initializeCatalogDependencyEdges(this.db);
  }

  /** CLI only (see `PluginImport.useCliStorage`): files go to the object store the CLI set up. */
  useCliStorage(storage: PrefixedStorage): void {
    this.files = storage;
  }

  // A plugin sync matches a component by plugin and name (connector templates by item and template
  // id) and gives it a new version only when its content changed (skills by their files' digest,
  // templates by canonical JSON); new rows follow the plugin's scope (`scope_mode: follow`).
  // Components missing from the version are left alone (the platform update decides what a removal
  // means). It runs in two phases: {@link prepareImport} / {@link prepareSync} plan and copy the
  // files (keyed by content, {@link contentPrefix}) before the caller's transaction, and
  // {@link applySyncIn} writes the rows and `platform_synced_version` in it.

  /**
   * Plans the version's components and copies files before taking a row lock.
   * {@link applySyncIn} writes the rows in the caller's transaction.
   */
  async prepareSync(itemId: string, version: string): Promise<PreparedSync> {
    const plan = await planSyncFrom(
      this.db,
      this.files,
      await readSyncSource(this.db, itemId, version),
    );
    await writePlanFiles(this.files, plan);
    return { plan };
  }

  /**
   * {@link prepareSync} for an import whose transaction writes the catalog version (the item may
   * not exist yet): plans from the staged content and copies the files, before that transaction.
   */
  async prepareImport(source: SyncSource): Promise<PreparedSync> {
    const plan = await planSyncFrom(this.db, this.files, source);
    await writePlanFiles(this.files, plan);
    return { plan };
  }

  /**
   * The second phase: writes the prepared rows in the caller's transaction and records
   * `platform_synced_version`. The caller refreshes edges after all version and component changes.
   * A component changed since the plan -> `PlanStale` (the caller prepares again).
   */
  @Transactional({ propagation: "mandatory" })
  async applySyncIn(p: PreparedSync): Promise<PlatformSyncResult> {
    const r = await this.apply(p.plan);
    await markCatalogSynced(this.db, p.plan.itemId, p.plan.version);
    return r;
  }

  /**
   * A platform skill updated on its own (spec §7.2): the super admin uploads a skill package (zip)
   * for component `id`. The package keeps the component's name (else 400 `validation_failed`);
   * the new version keeps the component's plugin provenance and format, is flagged `updated_on_own`
   * (the next plugin update preview marks it) and serves in orgs at once (resolution is
   * read-time). Files go to the platform prefix before the transaction; a concurrent change of the
   * component -> 409 `component.version_stale`. Audits `component.version_uploaded`.
   */
  async uploadSkillVersion(
    actor: UploadActor,
    id: string,
    zip: Uint8Array,
  ): Promise<UploadedComponentVersion> {
    const pkg = await readSkillPackage(zip);
    this.files.assertAvailable();
    const live = await readLiveSkill(this.db, id);
    if (live.promoted) throw ownedByOrg("skill", live.name);
    if (pkg.name !== live.name) throw nameChanged("skill", live.name, pkg.name);
    const to = live.current_version + 1;
    const prefix = uniqueVersionPrefix(platformSkillPrefix(id, to));
    await putCatalogFiles(this.files, prefix, pkg.files);
    try {
      await this.writeSkillVersionIn(actor, live, to, prefix, pkg);
    } catch (e) {
      await this.discardPrefix(prefix);
      throw e;
    }
    return { kind: "skill", id, name: live.name, version: to };
  }

  /**
   * A platform agent template updated on its own (spec §7.2), as {@link uploadSkillVersion}: the
   * template file (markdown) keeps the component's name.
   */
  async uploadAgentTemplateVersion(
    actor: UploadActor,
    id: string,
    text: string,
  ): Promise<UploadedComponentVersion> {
    const parsed = parseAgentTemplate(text);
    if ("errors" in parsed) {
      throw new ApiError(
        "validation_failed",
        `Invalid agent template: ${parsed.errors[0] ?? "unknown problem"}`,
        parsed.errors.map((message) => ({ path: "content", message })),
      );
    }
    this.files.assertAvailable();
    const live = await readLiveTemplate(this.db, id);
    if (live.promoted) throw ownedByOrg("agent template", live.name);
    if (parsed.template.name !== live.name) {
      throw nameChanged("agent template", live.name, parsed.template.name);
    }
    const to = live.current_version + 1;
    const prefix = uniqueVersionPrefix(platformAgentTemplatePrefix(id, to));
    const data = new TextEncoder().encode(text);
    const file: SkillPackageFile = {
      path: `${live.name}.md`,
      size: data.byteLength,
      sha256: createHash("sha256").update(data).digest("hex"),
      data,
    };
    await putCatalogFiles(this.files, prefix, [file]);
    try {
      await this.writeTemplateVersionIn(actor, live, to, prefix, parsed.template);
    } catch (e) {
      await this.discardPrefix(prefix);
      throw e;
    }
    return { kind: "agent_template", id, name: live.name, version: to };
  }

  /**
   * The first phase of the owner's new version of platform skill `platformId` (ruling P3-4: an org
   * that promoted its skill writes later versions to the platform row, never a pin on its copy):
   * the files go to a fresh `deployment/platform/skills/<id>/<current + 1>-<uuid>/` (ruling
   * P3-45), outside any transaction; a caller whose transaction then fails calls
   * {@link discardPrefix}. Missing -> 404 `component.not_found`.
   */
  async prepareOwnerVersion(platformId: string, files: SkillPackageFile[]): Promise<OwnerVersion> {
    this.files.assertAvailable();
    const live = await readLiveSkill(this.db, platformId);
    const to = live.current_version + 1;
    const prefix = uniqueVersionPrefix(platformSkillPrefix(platformId, to));
    await putCatalogFiles(this.files, prefix, files);
    return { platformId, to, prefix };
  }

  /**
   * The second phase, in the caller's transaction (the owner org's skill upload, under the org row
   * and the copy's row lock): the platform row becomes version `v.to` with `manifest`, keeping its
   * format. A version written since the first phase -> 409 `component.version_stale`. Returns
   * the version written. The caller tells the orgs using it (`notifySharedUpdate`).
   */
  @Transactional({ propagation: "mandatory" })
  async addOwnerVersionIn(
    v: OwnerVersion,
    manifest: SkillManifest,
    actorAccountId: string | null,
  ): Promise<number> {
    return insertOwnerSkillVersion(this.db, v, manifest, actorAccountId);
  }

  /**
   * Deletes the objects a version wrote before its transaction failed (ruling P3-45), best effort:
   * nothing references them; a failure is logged.
   */
  async discardPrefix(prefix: string): Promise<void> {
    try {
      await this.files.deployment().deletePrefix(prefix);
    } catch (err) {
      this.log.warn("deleting an unused platform version's files failed", { prefix, err });
    }
  }

  @Transactional()
  private async writeSkillVersionIn(
    actor: UploadActor,
    live: { id: string; name: string; plugin_name: string | null; current_version: number },
    to: number,
    prefix: string,
    pkg: Parameters<typeof skillManifest>[0],
  ): Promise<void> {
    // the lock of the plugin update and the import confirm: an update and an upload never interleave
    if (live.plugin_name !== null) await this.itemLock.lock(live.plugin_name);
    await insertUploadedSkillVersion(this.db, actor, live, to, prefix, pkg);
  }

  @Transactional()
  private async writeTemplateVersionIn(
    actor: UploadActor,
    live: { id: string; name: string; plugin_name: string | null; current_version: number },
    to: number,
    prefix: string,
    template: AgentTemplate,
  ): Promise<void> {
    if (live.plugin_name !== null) await this.itemLock.lock(live.plugin_name);
    await insertUploadedTemplateVersion(this.db, actor, live, to, prefix, template);
  }

  /**
   * Writes the planned rows under the item name's lock (the lock of the import confirm), after
   * checking that every component is still where the plan found it (`PlanStale` otherwise).
   */
  @Transactional()
  private async apply(plan: SyncPlan): Promise<PlatformSyncResult> {
    await this.itemLock.lock(plan.plugin);
    return applySyncPlan(this.db, this.hints, plan);
  }
}
