import { Inject, Injectable, type OnModuleDestroy } from "@nestjs/common";
import { sql } from "kysely";
import { syncPluginAutomations } from "../automations/plugin-lifecycle.js";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { ExtensionAdmin } from "../extensions/admin-view.js";
import { ExtensionInstalls } from "../extensions/installs.js";
import { PluginInstallLock } from "../extensions/locks.js";
import { extensionSourcesQuery } from "../extensions/plugin-items.js";
import { captureSourceIntent, restoreSourceIntent } from "../extensions/source-intent.js";
import { audit } from "../identity/audit.js";
import { SuperAdminLock } from "../identity/super-admin.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { afterCommit } from "../infra/database/after-commit.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { XactLock } from "../infra/database/xact-lock.js";
import { KernelEvents } from "../infra/events/kernel-events.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import type { HintPublisher } from "../invalidation/audiences.js";
import { InvalidationHints } from "../invalidation/invalidation-hints.js";
import { FetchOwners } from "../net/kernel-fetch-owner.js";
import { OrgLock } from "../orgs/org-lock.js";
import { assertNotPlatformDefault } from "../themes/theme-usage.js";
import { ConnectorEgress } from "../tools/connector-egress.js";
import {
  fetchArchive as fetchCatalogArchive,
  prepareDirectGitImport,
  prepareMarketplaceImport,
} from "./catalog-service/marketplace-import.js";
import {
  assertExtensionDisabled,
  lockConnectorOrgs,
  queryCatalogItemDetail,
  queryCatalogPage,
} from "./catalog-service/queries.js";
import {
  type ActorOpts,
  type CatalogItemDetail,
  type CatalogItemView,
  type MarketplaceImportResult,
  notFound,
  UUID_RE,
} from "./catalog-service/types.js";
import { retireCatalogDependencyEdges } from "./dependency-edges.js";
import { EFFECT_CANDIDATES_LOCK, oweEffectWork } from "./effect-work.js";
import { MarketplacesService } from "./marketplaces.service.js";
import { switchOffItemConnectors } from "./plugin-connectors.js";
import { PluginImport, type PluginReview } from "./plugin-import.js";
import { cancelPendingRequests } from "./request-rules.js";

export {
  archiveRef,
  gitFallbackVersion,
  marketplaceGitSource,
  repoOwner,
} from "./catalog-service/git-helpers.js";
export {
  type ActorOpts,
  CATALOG_LIST_DEFAULT_LIMIT,
  CATALOG_LIST_MAX_LIMIT,
  type CatalogItemDetail,
  type CatalogItemVersionView,
  type CatalogItemView,
  type CatalogPolicy,
  type CatalogVersionSource,
  type ComponentCounts,
  type GitSourceDetail,
  type MarketplaceImportResult,
  type PermissionsMismatch,
  type SourceDetail,
} from "./catalog-service/types.js";

/**
 * Platform catalog items (D9 / C21 / C22, `/api/v1/admin/catalog/*`, super admins only). One
 * kind: every item is a plugin (spec §4), imported through {@link PluginImport} (prepare -> confirm,
 * one review, whose confirm installs the plugin's extension); this service lists and shows items,
 * deletes, and prepares marketplace imports (scope and disable: `CatalogScopeService`). Stateless,
 * shared by every replica.
 */
@Injectable()
export class CatalogService implements OnModuleDestroy {
  /**
   * Archive downloads and publisher proofs (no credential, or the deployment's npm token); each
   * Git read gets its own operation owner for its marketplace or import credential.
   * Sharing one pool is safe: nothing authenticates a connection. A credential rides only in its
   * own request's header, added by the call site's same-origin rule (packages/npm.ts), and the
   * pool keys clients by origin. So requests without a credential and requests with the npm
   * token may share it, and it stays in use after the token rotates (the next request carries
   * the new one; no client retains the old).
   */
  private readonly transport = new FetchOwners();

  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    /** The super admin lock (identity/super-admin.ts): joins the caller's transaction. */
    @Inject(SuperAdminLock) private readonly adminLock: SuperAdminLock,
    @Inject(KernelConfigService) private readonly config: KernelConfigService,
    @Inject(ExtensionInstalls) private readonly installs: ExtensionInstalls,
    /** The deployment's extensions with their approvals (what is pending confirmation). */
    @Inject(ExtensionAdmin) private readonly admin: ExtensionAdmin,
    /** Plugin import (a marketplace entry goes through its prepare). */
    @Inject(PluginImport) private readonly pluginImport: PluginImport,
    /** The token of a custom marketplace (sent only to its URL's origin). */
    @Inject(MarketplacesService) private readonly marketplaces: MarketplacesService,
    /** Serializes a claim release with an install of that name still committing (F10). */
    @Inject(PluginInstallLock) private readonly installLock: PluginInstallLock,
    /** The orgs whose connectors a delete switches off, locked before the item (ruling P3-50). */
    @Inject(OrgLock) private readonly orgLock: OrgLock,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(XactLock) private readonly xactLock: XactLock,
    @Inject(OutboxService) private readonly outbox: OutboxService,
    @Inject(KernelEvents) private readonly events: KernelEvents,
    @Inject(InvalidationHints) private readonly hints: HintPublisher,
    @Inject(ConnectorEgress) private readonly egress: ConnectorEgress,
  ) {}

  onModuleDestroy(): void {
    this.transport.close();
  }

  /** The kernel-schema handle of the current context (the transaction, else the pool). */
  private get db(): KernelSchemaDb {
    return this.kdb.db;
  }

  /**
   * Prepares the import of one marketplace entry (C25 / C26, spec §5.2): `version` defaults to the
   * newest compatible version the marketplace lists for `name`; the entry must be compatible with
   * the host (`marketplace.incompatible`) and not deprecated (`marketplace.entry_deprecated`, 409; the
   * confirm does not read the marketplace again); an npm source is downloaded from the configured registry
   * and an archive source from its URL, both always verified against the marketplace's integrity
   * (`marketplace.integrity_mismatch`, nothing written). A `path` source is read from the git
   * marketplace's repository at its last refreshed commit (an http marketplace has none:
   * `marketplace.path_unsupported`); a `git` source at its pinned `commit`, else at its `ref`'s head
   * now, recorded; both through {@link PluginImport.prepareGit} with source `git` and
   * `source_detail` (host, repo, path, ref, commit, followsBranch). A git / archive host outside
   * `marketplaces.allowedHosts` -> `marketplace.host_not_allowed`. The marketplace token goes only
   * to the marketplace URL's origin. The package must match the entry (name, version, npm package:
   * `marketplace.package_mismatch`), then the same review as any plugin import
   * ({@link PluginImport.prepare}) with source `marketplace` (ref `<marketplaceId>:<npm>@<version>`
   * or `<marketplaceId>:<archive URL>`; git: `<marketplaceId>:<repo>@<commit>[:<path>]`), confirmed with
   * `POST /api/v1/admin/catalog/imports/:stagingId/confirm`. Marketplace missing ->
   * `marketplace.not_found`; disabled, or the entry / version missing -> `marketplace.entry_not_found`.
   */
  async importFromMarketplace(
    actor: string,
    input: { marketplaceId: string; name: string; version?: string },
    opts: ActorOpts & { signal?: AbortSignal } = {},
  ): Promise<MarketplaceImportResult> {
    return prepareMarketplaceImport(
      {
        db: this.db,
        config: this.config.get(),
        transport: this.transport,
        installs: this.installs,
        pluginImport: this.pluginImport,
        marketplaces: this.marketplaces,
        fetchArchive: (archive, signal) => this.fetchArchive(archive, signal),
      },
      actor,
      input,
      opts,
    );
  }

  private fetchArchive(
    archive: Parameters<typeof fetchCatalogArchive>[1],
    signal?: AbortSignal,
  ): Promise<{ bytes: Uint8Array; integrity: string }> {
    return fetchCatalogArchive(
      { config: this.config.get(), transport: this.transport },
      archive,
      signal,
    );
  }

  /**
   * Prepares the import of one plugin straight from git (spec §5.1, a one-off like an upload: no
   * marketplace is created and no updates are tracked): `url` is an https git URL or `owner/repo`
   * (GitHub), `ref` a branch / tag / commit (default the remote HEAD), `path` the plugin's directory
   * (default the root). The commit is resolved and recorded (`source_detail`), then the same review
   * as any plugin import. A skills-only directory without plugin.json is named after the last
   * segment of `path` (else of the repo URL) and published by the repo owner.
   */
  async importFromGit(
    actor: string | null,
    input: { url: string; ref?: string; path?: string },
    opts: ActorOpts & { signal?: AbortSignal; operator?: true } = {},
  ): Promise<{ stagingId: string; review: PluginReview }> {
    return prepareDirectGitImport(
      {
        config: this.config.get(),
        transport: this.transport,
        pluginImport: this.pluginImport,
      },
      actor,
      input,
      opts,
    );
  }

  /**
   * Item list (deleted items excluded by default), ordered by name, id. Paging: `limit`
   * defaults to {@link CATALOG_LIST_DEFAULT_LIMIT}, at most {@link CATALOG_LIST_MAX_LIMIT}, `offset`
   * defaults to 0; use the returned array directly when only the first page is needed.
   */
  async list(
    q: { includeDeleted?: boolean; limit?: number; offset?: number; pending?: boolean } = {},
  ): Promise<CatalogItemView[]> {
    return (await this.page(q)).items;
  }

  /** Same as {@link list}, plus the offset of the next page (null when there is none). */
  async page(
    q: { includeDeleted?: boolean; limit?: number; offset?: number; pending?: boolean } = {},
  ): Promise<{ items: CatalogItemView[]; nextOffset: number | null }> {
    return queryCatalogPage(this.db, this.config.get(), this.admin, q);
  }

  /** Item detail (with every version; deleted items too). Missing -> `catalog.item_not_found`. */
  async get(itemId: string): Promise<CatalogItemDetail> {
    return queryCatalogItemDetail(this.db, this.config.get(), this.admin, itemId);
  }

  /**
   * Deletes the item (soft delete, audit `catalog.removed`; requests still pending are cancelled in
   * the same transaction): versions and stored files are kept (installed components still refer to
   * them), its themes are soft-deleted (nothing refers to their rows), organizations no longer see
   * it; the same name can later be imported again as a new item. Deleted / missing -> `catalog.item_not_found`. A platform plugin whose extension is
   * still enabled on the deployment -> 409 `catalog.extension_enabled` (details
   * `[{ extension, displayName }]`): turn it off on the extension's page first, as an uninstall
   * requires. A disabled extension keeps its install record (the super admin uninstalls it on the
   * extension's page); an org-owned item's extension is taken out by `OwnedPluginCleanup`, the job
   * the removal owes ({@link removeIn}).
   */
  async remove(actor: string, itemId: string, opts: ActorOpts = {}): Promise<void> {
    if (!UUID_RE.test(itemId)) throw notFound();
    await this.writeRemove(actor, itemId, opts);
  }

  /**
   * The precheck of {@link remove} (the Platform tool's `plugins.delete`): throws what the delete
   * would throw for an enabled extension; read-only, no locks.
   */
  async assertRemovable(itemId: string): Promise<void> {
    if (!UUID_RE.test(itemId)) throw notFound();
    await assertExtensionDisabled(this.kdb.db, itemId);
  }

  @Transactional()
  private async writeRemove(actor: string, itemId: string, opts: ActorOpts): Promise<void> {
    await this.xactLock.lock(EFFECT_CANDIDATES_LOCK);
    await this.adminLock.lockAndAuthorize(actor);
    // The orgs whose connectors the delete switches off, sorted, before the item (the global lock
    // order, ruling P3-50, as the platform plugin update takes them)
    await lockConnectorOrgs(this.db, this.orgLock, itemId);
    // The item row before the install lock the check below takes (the global lock order: the
    // item, then the install lock, ruling P3-50; also the item before its theme rows in removeIn)
    await this.db
      .selectFrom("catalog_items")
      .select("id")
      .where("id", "=", itemId)
      .forUpdate()
      .execute();
    const names = await this.db
      .selectFrom(extensionSourcesQuery(this.db).as("source"))
      .select("source.plugin")
      .where("source.item_id", "=", itemId)
      .union(this.db.selectFrom("catalog_items").select("name as plugin").where("id", "=", itemId))
      .orderBy("plugin")
      .execute();
    for (const { plugin } of names) await this.installLock.lock(plugin);
    await assertExtensionDisabled(this.db, itemId);
    if ((await this.removeIn(actor, itemId, opts)) === null) throw notFound();
  }

  /**
   * The soft delete of {@link remove} in the caller's transaction, without its super admin check
   * (pre-flight F14: the super admin's remove and an owner's delete or an org deletion,
   * `OwnedItems.transferOrRemove`, share it): sets `deleted_at` and soft-deletes its themes.
   * The platform default theme prevents removal with 409 `theme.platform_default`.
   * pending requests cancelled, and `catalog.removed` audited (`actor` null: the kernel). Returns
   * the removed item's name, or null when it is gone already.
   */
  @Transactional({ propagation: "mandatory" })
  async removeIn(
    actor: string | null,
    itemId: string,
    opts: ActorOpts & { reason?: string } = {},
  ): Promise<{ name: string } | null> {
    const t = this.db;
    const now = sql<Date>`now()` as unknown as Date;
    // Its themes go with it: refused while one is the platform default (themes spec §7), before
    // anything is written
    // (the theme rows FOR UPDATE first: the theme lock order is item, theme row, `uiTheme`)
    const themes = await t
      .selectFrom("platform_themes")
      .select("id")
      .where("catalog_item_id", "=", itemId)
      .where("deleted_at", "is", null)
      .forUpdate()
      .execute();
    await assertNotPlatformDefault(
      t,
      themes.map((r) => r.id),
      () => "gone",
    );
    const sources = await t
      .selectFrom(extensionSourcesQuery(t).as("source"))
      .select("plugin")
      .where("item_id", "=", itemId)
      .orderBy("plugin")
      .execute();
    const sourceIntent = new Map<string, Awaited<ReturnType<typeof captureSourceIntent>>>();
    for (const { plugin } of sources) {
      await this.installLock.lock(plugin);
      sourceIntent.set(plugin, await captureSourceIntent(t, plugin, "retire"));
    }
    const row = await t
      .updateTable("catalog_items")
      .set({
        deleted_at: now,
        updated_at: now,
      })
      .where("id", "=", itemId)
      .where("deleted_at", "is", null)
      .returning(["name", "owner_org_id"])
      .executeTakeFirst();
    if (!row) return null;
    // Its themes go with it (themes spec §6): nothing refers to a theme row (a theme picked by an
    // org or a person is an id that falls back once no live theme has it)
    await t
      .updateTable("platform_themes")
      .set({ deleted_at: now, updated_at: now })
      .where("catalog_item_id", "=", itemId)
      .where("deleted_at", "is", null)
      .execute();
    // Its connectors are switched off with it, as an uninstall switches them off (spec §5 rule 8):
    // endpoint and credentials stay, and an import of the same plugin again relinks them to the
    // new item, whose install switches them back on (`relinkDeletedItemConnectors`). The super
    // admin's delete locked their orgs first; an owner's delete or an org deletion removes an
    // item no other org uses (P3-19), so its connectors are the owner org's, already locked
    await switchOffItemConnectors(t, this.hints, itemId, this.egress);
    // its members' automations pause (`plugin_off`), kept like the rest of an uninstall
    await syncPluginAutomations(t, this.outbox);
    // Pending requests for a deleted item are pointless: cancel them in the same transaction
    await cancelPendingRequests(t, this.hints, { itemId }, actor, "item_removed", opts);
    await audit(t, {
      actorAccountId: actor,
      ...(opts.actorTokenId !== undefined && { actorTokenId: opts.actorTokenId }),
      // an org-owned item's removal shows in its owner org's audit log too
      ...(row.owner_org_id !== null && { orgId: row.owner_org_id }),
      action: "catalog.removed",
      target: itemId,
      detail: {
        name: row.name,
        ...(row.owner_org_id !== null && { ownerOrgId: row.owner_org_id }),
        ...(opts.reason !== undefined && { reason: opts.reason }),
        ...opts.auditDetail,
      },
    });
    for (const [plugin, before] of sourceIntent) {
      await restoreSourceIntent(t, plugin, before, actor);
    }
    await oweEffectWork(this.outbox, t, { itemIds: [itemId] });
    await retireCatalogDependencyEdges(t, itemId);
    afterCommit(() => this.events.emit("catalog.org-intent-changed", {}));
    return { name: row.name };
  }
}
