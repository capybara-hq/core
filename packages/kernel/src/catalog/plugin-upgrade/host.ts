import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import type { ExtensionAdminOps } from "../../extensions/admin-ops.js";
import type { ExtensionBlobs } from "../../extensions/blobs.js";
import type { LoadedBootstrapManifest } from "../../extensions/bootstrap-extra.js";
import type { PluginInstallLock } from "../../extensions/locks.js";
import type { PermissionApproveResult } from "../../extensions/permissions.schemas.js";
import type { ExtensionPermissions } from "../../extensions/permissions.service.js";
import type { PluginGuides } from "../../extensions/plugin-guides.js";
import type { ExtensionRegistry } from "../../extensions/registry.js";
import type { SuperAdminLock } from "../../identity/super-admin.js";
import type { KernelConfigService } from "../../infra/config/kernel-config.service.js";
import type { XactLock } from "../../infra/database/xact-lock.js";
import type { KernelEvents } from "../../infra/events/kernel-events.js";
import type { LockService } from "../../infra/lock/lock.service.js";
import type { OutboxService } from "../../infra/outbox/outbox.service.js";
import type { HintPublisher } from "../../invalidation/audiences.js";
import type { KernelLogger } from "../../log.js";
import type { OrgLock } from "../../orgs/org-lock.js";
import type { OfficialPublisherProof } from "../../packages/official-publisher.js";
import type { StorageService } from "../../storage/storage.service.js";
import type { ThemePreview } from "../../themes/theme-usage.js";
import type { ConnectorsService, PreparedTemplateUpdate } from "../../tools/connectors.service.js";
import type { CatalogItemLock } from "../locks.js";
import type { PlatformComponents, PreparedSync } from "../platform-components.js";
import type { PluginInstaller } from "../plugin-install.js";
import type { PublisherEvidence } from "../provenance.js";
import type { PluginScope } from "../scope.js";
import type { PluginScopeSync } from "../scope-sync.js";
import type {
  ConnectorChange,
  ConnectorCreate,
  ExtensionStep,
  LiveComponents,
  OwnerMode,
  PlatformUpdateInput,
  PlatformUpdatePreview,
  PlatformUpdateResult,
  Pre,
  TargetContents,
  TargetReview,
  UpdateActorOpts,
  UpdateDiff,
  UpdateMode,
  UpdateTarget,
  VersionRow,
} from "./types.js";

export type UpdaterPermissions = Pick<
  ExtensionPermissions,
  "reviewTarget" | "prepareTargetReview" | "prepareApproval" | "approvePrepared" | "notifyApproved"
>;

/**
 * Live adapter exposing `PlatformPluginUpdater` dependencies and methods to submodules.
 * Cross-method calls route through `this` on the service instance so `@Transactional`
 * decorators and `vi.spyOn` test seams keep working identically.
 */
export interface PlatformUpgradeHost {
  readonly db: KernelSchemaDb;
  readonly xactLock: XactLock;
  readonly events: KernelEvents;
  readonly adminLock: SuperAdminLock;
  readonly itemLock: CatalogItemLock;
  readonly installLock: PluginInstallLock;
  readonly orgLock: OrgLock;
  readonly locks: LockService;
  readonly storage: StorageService;
  readonly registry: ExtensionRegistry;
  readonly ops: ExtensionAdminOps;
  readonly blobs: ExtensionBlobs;
  readonly config: KernelConfigService;
  readonly platform: PlatformComponents;
  readonly installer: PluginInstaller;
  readonly connectors: ConnectorsService;
  readonly sync: PluginScopeSync;
  readonly log: KernelLogger;
  readonly guides: Pick<PluginGuides, "templateGuideChanges">;
  readonly outbox: Pick<OutboxService, "add">;
  readonly hints: HintPublisher;
  readonly permissions: UpdaterPermissions;

  expectedPublisher(to: VersionRow): Promise<PublisherEvidence | undefined>;
  targetReview(
    itemId: string,
    d: UpdateDiff,
    publisher: PublisherEvidence | undefined,
  ): Promise<TargetReview | undefined>;
  withGuideChanges(d: UpdateDiff): Promise<PlatformUpdatePreview>;
  lockUpdateOrgs(
    itemId: string,
    creating: readonly string[],
    acting?: { orgId: string; actor: string },
  ): Promise<Set<string>>;
  orgNamesOf(p: PlatformUpdatePreview): Promise<Record<string, string>>;
  assertOwnedItem(orgId: string, itemId: string): Promise<void>;
  authorizeOwner(orgId: string, actor: string): Promise<void>;
  locked<T>(itemId: string, f: () => Promise<T>): Promise<T>;
  updateLocked(
    actor: string | null,
    itemId: string,
    input: PlatformUpdateInput,
    opts: UpdateActorOpts,
    owner?: OwnerMode,
    mode?: UpdateMode,
    bootstrapManifest?: LoadedBootstrapManifest,
  ): Promise<PlatformUpdateResult>;
  auditFailure(
    actor: string | null,
    diff: UpdateDiff,
    f: { step: string; code: string; rolledBack: boolean },
    opts: { actorTokenId?: string },
  ): Promise<void>;
  verifyStoredPublisher(to: VersionRow): Promise<OfficialPublisherProof | undefined>;
  commit(
    actor: string | null,
    itemId: string,
    input: PlatformUpdateInput,
    opts: UpdateActorOpts,
    pre: Pre,
    prepared: PreparedSync,
    owner?: OwnerMode,
  ): Promise<{ diff: UpdateDiff; grant?: PermissionApproveResult["grant"] }>;
  prepare(
    actor: string | null,
    itemId: string,
    version: string,
    c: ConnectorChange,
  ): Promise<PreparedTemplateUpdate>;
  createTemplateConnectorIn(itemId: string, version: string, c: ConnectorCreate): Promise<void>;
  diff(
    itemId: string,
    version: string,
    o?: { pre?: Pre; target?: UpdateTarget; owner?: OwnerMode },
  ): Promise<UpdateDiff>;
  readContents(to: VersionRow): Promise<TargetContents>;
  extensionTarget(
    name: string,
    from: VersionRow | undefined,
    to: VersionRow,
    allowRemove?: boolean,
  ): Promise<Omit<ExtensionStep, "needsApproval" | "orgs"> | null>;
  checkDependents(name: string, to: VersionRow): Promise<string[]>;
  liveComponents(itemId: string): Promise<LiveComponents>;
  themesLost(ids: string[]): Promise<ThemePreview[] | undefined>;
  scopeInstallsOf(
    item: {
      id: string;
      scope: PluginScope;
      disabled: boolean;
      builtin: boolean;
      deleted_at: Date | null;
    },
    onOrgs: readonly string[],
  ): Promise<PlatformUpdatePreview["scopeInstalls"]>;
  pluginOrgs(itemId: string): Promise<string[]>;
  appliedPluginOrgs(itemId: string): Promise<string[]>;
  liveOrgs(): Promise<string[]>;
}
