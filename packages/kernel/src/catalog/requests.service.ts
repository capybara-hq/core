import { Inject, Injectable } from "@nestjs/common";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { OrgExtensionConfigs } from "../extensions/org-config.js";
import { ExtensionRegistry } from "../extensions/registry.js";
import { SuperAdminLock } from "../identity/super-admin.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { LockService } from "../infra/lock/lock.service.js";
import { WithLock } from "../infra/lock/with-lock.decorator.js";
import type { HintPublisher } from "../invalidation/audiences.js";
import { InvalidationHints } from "../invalidation/invalidation-hints.js";
import { ModelEnablement } from "../models/enablement.js";
import { OrgLock } from "../orgs/org-lock.js";
import { ProviderRegistry } from "../runtime/providers.js";
import { ConnectorsService } from "../tools/connectors.service.js";
import { CatalogService, type MarketplaceImportResult } from "./catalog.service.js";
import { CatalogScopeService } from "./catalog-scope.service.js";
import { ComponentScopeService } from "./component-scope.service.js";
import type { EnableLive } from "./enable-requests.js";
import type { EnableRequestDetail, EnableTarget } from "./enable-targets.js";
import { OrgCatalogService } from "./org-catalog.service.js";
import { PluginImport } from "./plugin-import.js";
import type { RequestActorOpts } from "./request-rules.js";
import * as createOps from "./requests/create.js";
import * as decideOps from "./requests/decide.js";
import { buildBaseRequestQuery } from "./requests/helpers.js";
import type { RequestsHost } from "./requests/host.js";
import * as queryOps from "./requests/queries.js";
import type {
  CatalogDecision,
  CatalogRequestKind,
  CatalogRequestStatus,
  CatalogRequestView,
  DecisionSide,
  EnableName,
  EnableRequestInput,
  ImportRequestInput,
  ItemRequestInput,
  OrgDecisionResult,
  PendingDeploymentRow,
  RequestRow,
} from "./requests/types.js";

export { personalize } from "./requests/helpers.js";
export {
  CATALOG_REQUESTS_LIST_MAX,
  type CatalogDecision,
  type CatalogRequestKind,
  type CatalogRequestStatus,
  type CatalogRequestView,
  type EnableRequestInput,
  type EnableRequestView,
  type OrgDecisionResult,
  type SetupRequestConnector,
} from "./requests/types.js";

/**
 * Catalog requests under plugin scope (spec §5.1). Four kinds, one pending request per (org,
 * kind, item or entry) (partial unique indexes; org-side writes run inside the org row lock):
 * - `enable`: a member asks the org admins to switch on an item that is off in the org (an
 *   `optional` item); an org admin approving it switches the item on, as that admin;
 * - `access`: an org admin asks the super admin for a `named` item shown to orgs outside its
 *   list; approving adds the org to the list (`CatalogScopeService.addOrg`), the scope sync then
 *   installs it;
 * - `import`: an org admin asks for a marketplace entry not in the catalog (deployment setting
 *   `orgMarketplaceBrowse`); approving prepares the import and returns its staging, the request
 *   resolves when the super admin confirms it (scope default `named` = the requesting org);
 * - `connector_setup` (ruling P4-7): one per agent (`agent_id`, `pending_keys`), asking the org
 *   admins to set up an agent's pending connectors; written by the agents module
 *   (`PendingConnectorRequests`), closed by binding (`approved`) or the agent's deletion
 *   (`cancelled`); here it is listed and rejected.
 * A rejection stores an optional reason. Decided requests show in the requester's inbox until
 * dismissed. No in-process state.
 */
@Injectable()
export class CatalogRequestsService {
  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    /** The org row and super admin locks: both join the caller's transaction. */
    @Inject(OrgLock) private readonly orgLock: OrgLock,
    @Inject(SuperAdminLock) private readonly adminLock: SuperAdminLock,
    @Inject(OrgCatalogService) private readonly orgCatalog: OrgCatalogService,
    @Inject(CatalogScopeService) private readonly scope: CatalogScopeService,
    @Inject(CatalogService) private readonly catalog: CatalogService,
    @Inject(KernelConfigService) private readonly config: KernelConfigService,
    @Inject(PluginImport) private readonly pluginImport: PluginImport,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    /** Serializes the approvals of one `import` request (`@WithLock`). */
    @Inject(LockService) readonly lockService: LockService,
    /**
     * The ordinary switch writers an approved point-of-use enable request calls for its target
     * (extension, component, model, connector; a plugin goes through `orgCatalog.setSwitch`), and
     * the deployment's live state a request is checked against (loaded extensions, listed models).
     */
    @Inject(OrgExtensionConfigs) private readonly orgExtensions: OrgExtensionConfigs,
    @Inject(ComponentScopeService) private readonly components: ComponentScopeService,
    @Inject(ModelEnablement) private readonly models: ModelEnablement,
    @Inject(ConnectorsService) private readonly connectors: ConnectorsService,
    @Inject(ExtensionRegistry) private readonly extensions: ExtensionRegistry,
    @Inject(ProviderRegistry) private readonly providers: ProviderRegistry,
    @Inject(InvalidationHints) private readonly hints: HintPublisher,
  ) {}

  /** The kernel-schema handle of the current context (the transaction, else the pool). */
  private get db(): KernelSchemaDb {
    return this.kdb.db;
  }

  /** Live adapter for submodules; reads dependencies lazily and routes calls through `this`. */
  private host(): RequestsHost {
    const self = this;
    return {
      get db() {
        return self.db;
      },
      get orgLock() {
        return self.orgLock;
      },
      get adminLock() {
        return self.adminLock;
      },
      get orgCatalog() {
        return self.orgCatalog;
      },
      get scope() {
        return self.scope;
      },
      get catalog() {
        return self.catalog;
      },
      get config() {
        return self.config;
      },
      get pluginImport() {
        return self.pluginImport;
      },
      get orgExtensions() {
        return self.orgExtensions;
      },
      get components() {
        return self.components;
      },
      get models() {
        return self.models;
      },
      get connectors() {
        return self.connectors;
      },
      get extensions() {
        return self.extensions;
      },
      get providers() {
        return self.providers;
      },
      get hints() {
        return self.hints;
      },
      authorize: (...a) => self.authorize(...a),
      writeItemRequest: (...a) => self.writeItemRequest(...a),
      liveFor: (...a) => self.liveFor(...a),
      loadedExtensions: () => self.loadedExtensions(),
      viewFor: (...a) => self.viewFor(...a),
      assertTargetLive: (...a) => self.assertTargetLive(...a),
      writeEnableRequest: (...a) => self.writeEnableRequest(...a),
      isOrgAdmin: (...a) => self.isOrgAdmin(...a),
      writeImportRequest: (...a) => self.writeImportRequest(...a),
      approveEnable: (...a) => self.approveEnable(...a),
      applyEnable: (...a) => self.applyEnable(...a),
      finishEnable: (...a) => self.finishEnable(...a),
      pendingOrgRequest: (...a) => self.pendingOrgRequest(...a),
      approveImport: (...a) => self.approveImport(...a),
      pendingDeploymentRequest: (...a) => self.pendingDeploymentRequest(...a),
      linkStaging: (...a) => self.linkStaging(...a),
      writeDecision: (...a) => self.writeDecision(...a),
      view: (...a) => self.view(...a),
      toViews: (...a) => self.toViews(...a),
      hiddenEnable: (...a) => self.hiddenEnable(...a),
      enableNames: (...a) => self.enableNames(...a),
      baseQuery: () => self.baseQuery(),
    };
  }

  /**
   * A request for a catalog item (`POST /orgs/:orgId/catalog/:itemId/requests`): `enable`
   * (`catalog.request`, members and up) or `access` (`catalog.decide`, org admins), checked first.
   * The item as the org sees it: absent (missing, deleted, hidden, disabled for a member) ->
   * `catalog.item_not_found`; disabled -> `catalog.item_disabled` for an org admin; its extension
   * unable to run on the platform -> `catalog.request_invalid`; `access` needs
   * `not_offered`, `enable` needs `off` (else `catalog.request_invalid`); a pending request of the
   * kind -> `catalog.request_pending`. Audits `catalog.requested`.
   */
  async requestItem(
    orgId: string,
    actor: string,
    itemId: string,
    input: ItemRequestInput,
    opts: RequestActorOpts = {},
  ): Promise<CatalogRequestView> {
    return createOps.requestItemFlow(this.host(), orgId, actor, itemId, input, opts);
  }

  /** The role check alone, before any item error (a member cannot probe items by error codes). */
  @Transactional()
  private async authorize(
    orgId: string,
    actor: string,
    action: "catalog.request" | "catalog.decide",
  ): Promise<void> {
    return createOps.authorizeAction(this.host(), orgId, actor, action);
  }

  @Transactional()
  private async writeItemRequest(
    orgId: string,
    actor: string,
    name: string,
    itemId: string,
    input: ItemRequestInput,
    opts: RequestActorOpts,
  ): Promise<string> {
    return createOps.writeItemRequestIn(this.host(), orgId, actor, name, itemId, input, opts);
  }

  /**
   * A member asks the org admins to turn on what a picker subject needs (`POST /orgs/:orgId/
   * catalog-requests/enable`, Platform `plugins.request-enable`; `catalog.request`, checked
   * first). The kernel resolves the subject's owning switch in the org (`resolveSubject`): an
   * off plugin, a stopped extension, a switched-off skill, agent template or connector template, a
   * model the org disabled, or a disabled connector. A pending request for the same switch is
   * returned (`created` false), redacted for other members, who become followers receiving the
   * decision notice too. Audits `catalog.requested`.
   */
  async requestEnable(
    orgId: string,
    actor: string,
    input: EnableRequestInput,
    opts: RequestActorOpts = {},
  ): Promise<{ request: CatalogRequestView; created: boolean }> {
    return createOps.requestEnableFlow(this.host(), orgId, actor, input, opts);
  }

  /**
   * What the providers list, read once when a subject is a model: for the org (its enabled
   * providers), and the platform's view (a provider off in the org: its model names).
   */
  private async liveFor(orgId: string, subjects: readonly EnableTarget[]): Promise<EnableLive> {
    return createOps.loadLiveFor(this.host(), orgId, subjects);
  }

  /** The extensions loaded on this replica (a config-declared one has no install row). */
  private loadedExtensions(): ReadonlySet<string> {
    return createOps.getLoadedExtensions(this.host());
  }

  /** One request as `viewer` reads it. */
  private async viewFor(id: string, viewer: string): Promise<CatalogRequestView> {
    return queryOps.viewRequestFor(this.host(), id, viewer);
  }

  /**
   * The checks of a target that need the deployment's live state: a plugin whose extension
   * cannot run on the platform now, an extension that is not loaded.
   */
  private async assertTargetLive(orgId: string, actor: string, target: EnableTarget) {
    return createOps.assertEnableTargetLive(this.host(), orgId, actor, target);
  }

  @Transactional()
  private async writeEnableRequest(
    orgId: string,
    actor: string,
    isAdmin: boolean,
    input: EnableRequestInput,
    live: EnableLive,
    opts: RequestActorOpts,
  ): Promise<{ id: string; created: boolean }> {
    return createOps.writeEnableRequestIn(this.host(), orgId, actor, isAdmin, input, live, opts);
  }

  /** The account is an admin (or owner) of the org (the role read live). */
  private async isOrgAdmin(orgId: string, accountId: string): Promise<boolean> {
    return createOps.checkIsOrgAdmin(this.host(), orgId, accountId);
  }

  /**
   * An org admin asks for a marketplace entry to be imported (`POST /orgs/:orgId/
   * marketplace-requests`, `catalog.decide`). Audits `catalog.requested`.
   */
  async requestImport(
    orgId: string,
    actor: string,
    input: ImportRequestInput,
    opts: RequestActorOpts = {},
  ): Promise<CatalogRequestView> {
    return createOps.requestImportFlow(this.host(), orgId, actor, input, opts);
  }

  @Transactional()
  private async writeImportRequest(
    orgId: string,
    actor: string,
    input: ImportRequestInput,
    opts: RequestActorOpts,
  ): Promise<string> {
    return createOps.writeImportRequestIn(this.host(), orgId, actor, input, opts);
  }

  /**
   * An org admin decides a member's `enable` or `connector_setup` request
   * (`catalog.decide`). Approving an `enable` request switches the item on in the org as the
   * deciding admin; a `connector_setup` request is approved only by binding its connectors.
   * Rejecting stores the reason. Audits `catalog.request_decided`.
   */
  async decideOrg(
    orgId: string,
    actor: string,
    requestId: string,
    decision: CatalogDecision,
    opts: RequestActorOpts = {},
  ): Promise<OrgDecisionResult> {
    return decideOps.decideOrgFlow(this.host(), orgId, actor, requestId, decision, opts);
  }

  private async approveEnable(
    orgId: string,
    actor: string,
    requestId: string,
    detail: EnableRequestDetail,
    opts: RequestActorOpts,
  ): Promise<OrgDecisionResult> {
    return decideOps.approveEnableFlow(this.host(), orgId, actor, requestId, detail, opts);
  }

  private async applyEnable(
    orgId: string,
    actor: string,
    requestId: string,
    target: EnableTarget,
    opts: RequestActorOpts,
  ): Promise<void> {
    return decideOps.applyEnableTarget(this.host(), orgId, actor, requestId, target, opts);
  }

  @Transactional()
  private async finishEnable(
    orgId: string,
    actor: string,
    requestId: string,
    live: EnableLive,
    opts: RequestActorOpts,
  ): Promise<string | null> {
    return decideOps.finishEnableIn(this.host(), orgId, actor, requestId, live, opts);
  }

  @Transactional()
  private async pendingOrgRequest(
    orgId: string,
    actor: string,
    requestId: string,
  ): Promise<EnableRequestDetail> {
    return decideOps.loadPendingOrgRequest(this.host(), orgId, actor, requestId);
  }

  /**
   * A super admin decides an `access` or `import` request (re-checked inside the super
   * admin lock; the request row FOR UPDATE). Audits `catalog.request_decided`
   * (`catalog.request_import_prepared` for an import's approval).
   */
  async decideDeployment(
    actor: string,
    requestId: string,
    decision: CatalogDecision,
    opts: RequestActorOpts = {},
  ): Promise<{ request: CatalogRequestView; import?: MarketplaceImportResult }> {
    return decideOps.decideDeploymentFlow(this.host(), actor, requestId, decision, opts);
  }

  @WithLock({ key: "catalog-request-#{1}", ttl: 60_000, waitTimeout: 180_000 })
  private async approveImport(
    actor: string,
    requestId: string,
    opts: RequestActorOpts,
  ): Promise<{ request: CatalogRequestView; import?: MarketplaceImportResult }> {
    return decideOps.approveImportFlow(this.host(), actor, requestId, opts);
  }

  /** A pending `access` / `import` request (the row locked; the super admin re-checked). */
  @Transactional()
  private async pendingDeploymentRequest(
    actor: string,
    requestId: string,
  ): Promise<PendingDeploymentRow> {
    return decideOps.loadPendingDeploymentRequest(this.host(), actor, requestId);
  }

  /** Links a still pending `import` request to its prepared staging. */
  @Transactional()
  private async linkStaging(
    actor: string,
    requestId: string,
    stagingId: string,
    opts: RequestActorOpts,
  ): Promise<void> {
    return decideOps.linkImportStagingIn(this.host(), actor, requestId, stagingId, opts);
  }

  @Transactional()
  private async writeDecision(
    requestId: string,
    actor: string,
    decision: CatalogDecision,
    opts: RequestActorOpts,
    side: DecisionSide,
  ): Promise<void> {
    return decideOps.writeDecisionIn(this.host(), requestId, actor, decision, opts, side);
  }

  /**
   * The requester dismisses a decided request from the inbox (`POST /orgs/:orgId/
   * catalog-requests/:id/dismiss`).
   */
  async dismiss(orgId: string, accountId: string, requestId: string): Promise<void> {
    return decideOps.dismissRequestFlow(this.host(), orgId, accountId, requestId);
  }

  /** Super admin's request list (`access` / `import`; `status` defaults to `pending`), newest first. */
  async listDeployment(q: { status?: CatalogRequestStatus } = {}): Promise<CatalogRequestView[]> {
    return queryOps.listDeploymentRequests(this.host(), q);
  }

  /** Count of pending requests awaiting super admin action (admin overview). */
  async countPendingDeployment(): Promise<number> {
    return queryOps.countPendingDeploymentRequests(this.host());
  }

  /**
   * The inbox: when the account is an org admin of the org (the role read live), the members'
   * pending `enable` requests and the pending `connector_setup` requests, newest first; else none.
   */
  async listForOrgAdmin(orgId: string, accountId: string): Promise<CatalogRequestView[]> {
    return queryOps.listOrgAdminRequests(this.host(), orgId, accountId);
  }

  /** The inbox: the account's decided requests in the org it has not dismissed, newest first. */
  async listDecidedForRequester(orgId: string, accountId: string): Promise<CatalogRequestView[]> {
    return queryOps.listDecidedRequesterRequests(this.host(), orgId, accountId);
  }

  /**
   * The account's own requests in the org, pending and decided (dismissed ones too), newest first;
   * cancelled ones are left out (the Platform tool's `requests.list-mine`).
   */
  async listForRequester(orgId: string, accountId: string): Promise<CatalogRequestView[]> {
    return queryOps.listRequesterRequests(this.host(), orgId, accountId);
  }

  async view(id: string): Promise<CatalogRequestView> {
    return queryOps.viewRequest(this.host(), id);
  }

  private async toViews(
    rows: RequestRow[],
    hidden?: ReadonlySet<string>,
  ): Promise<CatalogRequestView[]> {
    return queryOps.hydrateRequestViews(this.host(), rows, hidden);
  }

  private async hiddenEnable(
    rows: readonly { id: string; org_id: string; kind: CatalogRequestKind; detail: unknown }[],
  ): Promise<Set<string>> {
    return queryOps.findHiddenEnableRequests(this.host(), rows);
  }

  private async enableNames(
    rows: RequestRow[],
    known?: ReadonlySet<string>,
  ): Promise<Map<string, EnableName>> {
    return queryOps.resolveEnableNames(this.host(), rows, known);
  }

  private baseQuery() {
    return buildBaseRequestQuery(this.db);
  }
}
