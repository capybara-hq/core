import type { BootstrapExtraMarketplace, MarketplaceEntry } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable, type OnModuleDestroy } from "@nestjs/common";
import type { ClaudeEntryOverlay } from "../claude-code/manifest.js";
import { createSecrets, type Keyring } from "../ctx/secrets.js";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { SuperAdminLock } from "../identity/super-admin.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { KERNEL_LOGGER, KEYRING } from "../infra/tokens.js";
import type { KernelLogger } from "../log.js";
import { FetchOwners, type KernelFetch } from "../net/kernel-fetch-owner.js";
import { CatalogSourceLock } from "./locks.js";
import { marketplaceIconUrl } from "./marketplace-icons.js";
import * as entryOps from "./marketplaces/entries.js";
import * as gitFetchOps from "./marketplaces/git-fetch.js";
import type { MarketplacesHost } from "./marketplaces/host.js";
import * as iconOps from "./marketplaces/icons.js";
import * as manageOps from "./marketplaces/manage.js";
import * as refreshOps from "./marketplaces/refresh.js";
import {
  type ActorOpts,
  type AddMarketplaceInput,
  type GitFetchResult,
  type MarketplaceCredentials,
  type MarketplaceEntryView,
  type MarketplaceView,
  type RecordRefreshInput,
  type ResolvedHead,
  SECRETS_NAMESPACE,
  type SourceRow,
  type UpdateMarketplacePatch,
  type WriteAddInput,
  type WriteIconsInput,
  type WriteUpdatePatch,
} from "./marketplaces/types.js";

export { loadMarketplaceEntry } from "./marketplaces/entries.js";
export {
  assertEntryNotDeprecated,
  entryCompatible,
  entryContentChanged,
  entryDeprecated,
  entrySourceHost,
  headsToResolve,
  hostAllowed,
  marketplaceForm,
  pickDefaultEntry,
  pluginNameFrom,
  sourceEffective,
  unimportable,
} from "./marketplaces/helpers.js";
export {
  type ActorOpts,
  CONFIG_MARKETPLACE_PREFIX,
  type EntryAt,
  HOST_VERSIONS,
  type ImportedAs,
  MARKETPLACE_ENTRIES_MAX,
  MARKETPLACE_FETCH_TIMEOUT_MS,
  MARKETPLACE_HEADS_MAX,
  MARKETPLACES_REFRESH_DEADLINE_MS,
  type MarketplaceCredentials,
  type MarketplaceEntryUnimportable,
  type MarketplaceEntryView,
  type MarketplaceForm,
  type MarketplaceOfEntry,
  type MarketplaceView,
  OFFICIAL_MARKETPLACE_ID,
} from "./marketplaces/types.js";

/**
 * Marketplaces (D16 / C25 / C26, `/api/v1/admin/marketplaces/*`, super admins only): the official
 * marketplace (config `marketplaces.official.*`, synced at startup into the marketplace with id
 * `official`) and custom marketplaces (PG, optional token in secrets). A refresh (maintenance
 * job `catalogs-refresh` every `marketplaces.refreshIntervalMinutes` minutes, or manual) tries the main
 * URL and then the mirrors with If-None-Match; on success it replaces that marketplace's cached
 * entries as a whole, when all fail (an invalid manifest included) it keeps the previous ones with
 * status `error`. A status change audits `marketplace.refreshed` and logs once. Stateless, shared
 * by every replica.
 */
@Injectable()
export class MarketplacesService implements OnModuleDestroy {
  /** Operation owners of the running refreshes, closed when the service stops. */
  private readonly transport = new FetchOwners();

  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    /** The super admin lock (identity/super-admin.ts): joins the caller's transaction. */
    @Inject(SuperAdminLock) private readonly adminLock: SuperAdminLock,
    @Inject(CatalogSourceLock) private readonly sourceLock: CatalogSourceLock,
    @Inject(KernelConfigService) private readonly config: KernelConfigService,
    @Inject(KEYRING) private readonly keyring: Keyring,
    @Inject(KERNEL_LOGGER) private readonly log: KernelLogger,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
  ) {}

  onModuleDestroy(): void {
    this.transport.close();
  }

  /** The kernel-schema handle of the current context (the transaction, else the pool). */
  private get db(): KernelSchemaDb {
    return this.kdb.db;
  }

  /** Live adapter for submodules; reads dependencies lazily and routes calls through `this`. */
  private host(): MarketplacesHost {
    const self = this;
    return {
      get db() {
        return self.db;
      },
      get adminLock() {
        return self.adminLock;
      },
      get sourceLock() {
        return self.sourceLock;
      },
      get config() {
        return self.config;
      },
      get keyring() {
        return self.keyring;
      },
      get log() {
        return self.log;
      },
      secrets: () => self.secrets(),
      configToken: (id) => self.configToken(id),
      credentialsOf: (row) => self.credentialsOf(row),
      views: (rows) => self.views(rows),
      get: (id) => self.get(id),
      backfillBootstrapItems: (id) => self.backfillBootstrapItems(id),
      writeAdd: (...a) => self.writeAdd(...a),
      writeUpdate: (...a) => self.writeUpdate(...a),
      refresh: (...a) => self.refresh(...a),
      fetchGit: (...a) => self.fetchGit(...a),
      resolveHeads: (...a) => self.resolveHeads(...a),
      recordRefresh: (...a) => self.recordRefresh(...a),
      replaceEntries: (...a) => self.replaceEntries(...a),
      syncIcons: (...a) => self.syncIcons(...a),
      writeIcons: (...a) => self.writeIcons(...a),
    };
  }

  /** Creates / updates the official marketplace from config (idempotent; called at startup). */
  async syncOfficialFromConfig(): Promise<void> {
    return manageOps.syncOfficialMarketplace(this.host());
  }

  /** Upserts the marketplaces of the extra bootstrap manifest (spec 2026-11-20 §5). */
  @Transactional()
  async syncExtraFromConfig(
    marketplaces: readonly BootstrapExtraMarketplace[] | undefined,
  ): Promise<string[]> {
    return manageOps.syncExtraMarketplaces(this.host(), marketplaces);
  }

  private async backfillBootstrapItems(id: string): Promise<void> {
    return manageOps.backfillBootstrapCatalogItems(this.host(), id);
  }

  /** Lists all marketplaces (official first, then by creation time). */
  async list(): Promise<MarketplaceView[]> {
    return entryOps.listMarketplaces(this.host());
  }

  async get(id: string): Promise<MarketplaceView> {
    return entryOps.getMarketplace(this.host(), id);
  }

  /** Adds a custom marketplace (audit `marketplace.added`). */
  async add(
    actor: string,
    input: AddMarketplaceInput,
    opts: ActorOpts = {},
  ): Promise<MarketplaceView> {
    return manageOps.addMarketplace(this.host(), actor, input, opts);
  }

  /** Read-only precheck of {@link add} for the `Platform` tool. */
  async checkAdd(input: {
    name: string;
    url: string;
    ref?: string;
  }): Promise<{ id: string; name: string } | null> {
    return manageOps.checkAddMarketplace(this.host(), input);
  }

  @Transactional()
  private async writeAdd(
    actor: string,
    id: string,
    input: WriteAddInput,
    opts: ActorOpts,
  ): Promise<void> {
    return manageOps.writeAddMarketplace(this.host(), actor, id, input, opts);
  }

  /** Updates a custom marketplace (audit `marketplace.updated`). */
  async update(
    actor: string,
    id: string,
    patch: UpdateMarketplacePatch,
    opts: ActorOpts = {},
  ): Promise<MarketplaceView> {
    return manageOps.updateMarketplace(this.host(), actor, id, patch, opts);
  }

  @Transactional()
  private async writeUpdate(
    actor: string,
    id: string,
    name: string | undefined,
    patch: WriteUpdatePatch,
    opts: ActorOpts,
  ): Promise<void> {
    return manageOps.writeUpdateMarketplace(this.host(), actor, id, name, patch, opts);
  }

  /** Deletes a custom marketplace (audit `marketplace.removed`). */
  @Transactional()
  async remove(actor: string, id: string, opts: ActorOpts = {}): Promise<void> {
    return manageOps.removeMarketplace(this.host(), actor, id, opts);
  }

  /** Refreshes one marketplace: main URL, then mirrors (or git repository). */
  refresh(
    id: string,
    signal: AbortSignal,
    actor?: string,
    opts: ActorOpts & { throwOnError?: boolean } = {},
  ): Promise<MarketplaceView> {
    // one owner per refresh: the manifest, Git, heads and icons share it under this
    // marketplace's credential, and it closes when the refresh settles
    return this.transport.run((fetch) => this.refreshWith(fetch, id, signal, actor, opts));
  }

  private async refreshWith(
    fetch: KernelFetch,
    id: string,
    signal: AbortSignal,
    actor: string | undefined,
    opts: ActorOpts & { throwOnError?: boolean },
  ): Promise<MarketplaceView> {
    return refreshOps.refreshMarketplaceWith(this.host(), fetch, id, signal, actor, opts);
  }

  private async fetchGit(
    row: SourceRow,
    creds: MarketplaceCredentials,
    signal: AbortSignal,
    fetch: KernelFetch,
  ): Promise<GitFetchResult | "not_modified"> {
    return gitFetchOps.fetchGitMarketplace(this.host(), row, creds, signal, fetch);
  }

  private async resolveHeads(
    id: string,
    fresh: MarketplaceEntry[] | undefined,
    m: { url: string } & MarketplaceCredentials,
    signal: AbortSignal,
    fetch: KernelFetch,
  ): Promise<Map<string, ResolvedHead>> {
    return refreshOps.resolveMarketplaceHeads(this.host(), id, fresh, m, signal, fetch);
  }

  private async syncIcons(
    row: SourceRow,
    fresh: Map<string, Uint8Array> | undefined,
    signal: AbortSignal,
    fetch: KernelFetch,
  ): Promise<void> {
    return iconOps.syncMarketplaceIcons(this.host(), row, fresh, signal, fetch);
  }

  @Transactional()
  private async writeIcons(id: string, w: WriteIconsInput): Promise<void> {
    return iconOps.writeMarketplaceIcons(this.host(), id, w);
  }

  /** Reads a stored marketplace icon by its sha256 from PG. */
  async icon(
    id: string,
    sha256: string,
    opts: { browsable?: boolean } = {},
  ): Promise<{ contentType: "image/svg+xml" | "image/png"; data: Uint8Array }> {
    return iconOps.readMarketplaceIcon(this.host(), id, sha256, opts);
  }

  /** Reads the git / http credentials of a marketplace. */
  async credentials(id: string): Promise<MarketplaceCredentials> {
    return manageOps.readMarketplaceCredentials(this.host(), id);
  }

  private async credentialsOf(
    row: Pick<SourceRow, "id" | "builtin" | "managed" | "username">,
  ): Promise<MarketplaceCredentials> {
    return manageOps.resolveMarketplaceCredentials(this.host(), row);
  }

  private configToken(id: string): string | undefined {
    return manageOps.readConfigToken(this.host(), id);
  }

  /** Refreshes every effective marketplace (maintenance job `catalogs-refresh`). */
  async refreshAll(signal: AbortSignal): Promise<void> {
    return refreshOps.refreshAllMarketplaces(this.host(), signal);
  }

  /** Browses entries of enabled marketplaces, filtered by marketplace and search query. */
  async entries(
    q: { marketplaceId?: string; q?: string } = {},
    iconUrl: (sourceId: string, sha256: string) => string = marketplaceIconUrl,
  ): Promise<{ items: MarketplaceEntryView[]; truncated: boolean }> {
    return entryOps.browseMarketplaceEntries(this.host(), q, iconUrl);
  }

  @Transactional()
  private async recordRefresh(
    row: SourceRow,
    r: RecordRefreshInput,
    actor: string | undefined,
    opts: ActorOpts,
  ): Promise<"stale" | SourceRow["last_status"]> {
    return refreshOps.recordMarketplaceRefresh(this.host(), row, r, actor, opts);
  }

  @Transactional({ propagation: "mandatory" })
  private async replaceEntries(
    id: string,
    entries: MarketplaceEntry[],
    trees?: Map<string, string>,
    overlays?: Map<string, ClaudeEntryOverlay>,
  ): Promise<void> {
    return refreshOps.replaceMarketplaceEntries(this.host(), id, entries, trees, overlays);
  }

  private async views(rows: SourceRow[]): Promise<MarketplaceView[]> {
    return entryOps.buildMarketplaceViews(this.host(), rows);
  }

  /** The deployment secrets on the current context's handle (the transaction, else the pool). */
  private secrets() {
    return createSecrets(this.db, this.keyring, SECRETS_NAMESPACE);
  }
}
