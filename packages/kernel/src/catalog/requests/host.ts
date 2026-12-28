import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import type { OrgExtensionConfigs } from "../../extensions/org-config.js";
import type { ExtensionRegistry } from "../../extensions/registry.js";
import type { SuperAdminLock } from "../../identity/super-admin.js";
import type { KernelConfigService } from "../../infra/config/kernel-config.service.js";
import type { HintPublisher } from "../../invalidation/audiences.js";
import type { ModelEnablement } from "../../models/enablement.js";
import type { OrgLock } from "../../orgs/org-lock.js";
import type { ProviderRegistry } from "../../runtime/providers.js";
import type { ConnectorsService } from "../../tools/connectors.service.js";
import type { CatalogService, MarketplaceImportResult } from "../catalog.service.js";
import type { CatalogScopeService } from "../catalog-scope.service.js";
import type { ComponentScopeService } from "../component-scope.service.js";
import type { EnableLive } from "../enable-requests.js";
import type { EnableRequestDetail, EnableTarget } from "../enable-targets.js";
import type { OrgCatalogService } from "../org-catalog.service.js";
import type { PluginImport } from "../plugin-import.js";
import type { RequestActorOpts } from "../request-rules.js";
import type { buildBaseRequestQuery } from "./helpers.js";
import type {
  CatalogDecision,
  CatalogRequestKind,
  CatalogRequestView,
  DecisionSide,
  EnableName,
  EnableRequestInput,
  ImportRequestInput,
  ItemRequestInput,
  OrgDecisionResult,
  PendingDeploymentRow,
  RequestRow,
} from "./types.js";

/**
 * Live adapter exposing `CatalogRequestsService` dependencies and methods to submodules.
 * Cross-method calls route through `this` on the service instance so `@Transactional`,
 * `@WithLock`, and `vi.spyOn` test seams keep working identically.
 */
export interface RequestsHost {
  readonly db: KernelSchemaDb;
  readonly orgLock: OrgLock;
  readonly adminLock: SuperAdminLock;
  readonly orgCatalog: OrgCatalogService;
  readonly scope: CatalogScopeService;
  readonly catalog: CatalogService;
  readonly config: KernelConfigService;
  readonly pluginImport: PluginImport;
  readonly orgExtensions: OrgExtensionConfigs;
  readonly components: ComponentScopeService;
  readonly models: ModelEnablement;
  readonly connectors: ConnectorsService;
  readonly extensions: ExtensionRegistry;
  readonly providers: ProviderRegistry;
  readonly hints: HintPublisher;

  authorize(
    orgId: string,
    actor: string,
    action: "catalog.request" | "catalog.decide",
  ): Promise<void>;
  writeItemRequest(
    orgId: string,
    actor: string,
    name: string,
    itemId: string,
    input: ItemRequestInput,
    opts: RequestActorOpts,
  ): Promise<string>;
  liveFor(orgId: string, subjects: readonly EnableTarget[]): Promise<EnableLive>;
  loadedExtensions(): ReadonlySet<string>;
  viewFor(id: string, viewer: string): Promise<CatalogRequestView>;
  assertTargetLive(orgId: string, actor: string, target: EnableTarget): Promise<void>;
  writeEnableRequest(
    orgId: string,
    actor: string,
    isAdmin: boolean,
    input: EnableRequestInput,
    live: EnableLive,
    opts: RequestActorOpts,
  ): Promise<{ id: string; created: boolean }>;
  isOrgAdmin(orgId: string, accountId: string): Promise<boolean>;
  writeImportRequest(
    orgId: string,
    actor: string,
    input: ImportRequestInput,
    opts: RequestActorOpts,
  ): Promise<string>;
  approveEnable(
    orgId: string,
    actor: string,
    requestId: string,
    detail: EnableRequestDetail,
    opts: RequestActorOpts,
  ): Promise<OrgDecisionResult>;
  applyEnable(
    orgId: string,
    actor: string,
    requestId: string,
    target: EnableTarget,
    opts: RequestActorOpts,
  ): Promise<void>;
  finishEnable(
    orgId: string,
    actor: string,
    requestId: string,
    live: EnableLive,
    opts: RequestActorOpts,
  ): Promise<string | null>;
  pendingOrgRequest(orgId: string, actor: string, requestId: string): Promise<EnableRequestDetail>;
  approveImport(
    actor: string,
    requestId: string,
    opts: RequestActorOpts,
  ): Promise<{ request: CatalogRequestView; import?: MarketplaceImportResult }>;
  pendingDeploymentRequest(actor: string, requestId: string): Promise<PendingDeploymentRow>;
  linkStaging(
    actor: string,
    requestId: string,
    stagingId: string,
    opts: RequestActorOpts,
  ): Promise<void>;
  writeDecision(
    requestId: string,
    actor: string,
    decision: CatalogDecision,
    opts: RequestActorOpts,
    side: DecisionSide,
  ): Promise<void>;
  view(id: string): Promise<CatalogRequestView>;
  toViews(rows: RequestRow[], hidden?: ReadonlySet<string>): Promise<CatalogRequestView[]>;
  hiddenEnable(
    rows: readonly { id: string; org_id: string; kind: CatalogRequestKind; detail: unknown }[],
  ): Promise<Set<string>>;
  enableNames(rows: RequestRow[], known?: ReadonlySet<string>): Promise<Map<string, EnableName>>;
  baseQuery(): ReturnType<typeof buildBaseRequestQuery>;
}
