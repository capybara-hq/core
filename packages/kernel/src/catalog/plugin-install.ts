import type { ConnectorTemplateFile, PluginManifest } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import {
  OrgExtensionConfigs,
  type OrgExtensionInput,
  type OrgExtensionPutOptions,
} from "../extensions/org-config.js";
import { ExtensionRegistry } from "../extensions/registry.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import { OutboxService } from "../infra/outbox/outbox.service.js";
import type { HintPublisher } from "../invalidation/audiences.js";
import { InvalidationHints } from "../invalidation/invalidation-hints.js";
import { OrgLock } from "../orgs/org-lock.js";
import type { OrgAction } from "../orgs/roles.js";
import { SkillsService } from "../skills/skills.service.js";
import { StorageService } from "../storage/storage.service.js";
import {
  type ConnectorDetail,
  ConnectorsService,
  type CreateConnectorInput,
  type ToolIssue,
} from "../tools/connectors.service.js";
import type { TemplateDeps } from "./catalog-content.js";
import type { DefinitionRefs, TemplateSwitch } from "./component-state.js";
import * as connectorOps from "./plugin-install/connectors.js";
import * as depOps from "./plugin-install/dependencies.js";
import * as executeOps from "./plugin-install/execute.js";
import type { ExecuteCtx, PluginInstallHost, PreviewRow } from "./plugin-install/host.js";
import * as planOps from "./plugin-install/plan.js";
import * as previewOps from "./plugin-install/preview.js";
import type {
  Component,
  ComponentKind,
  ConnectorInstallInput,
  InstallActorOpts,
  InstallFailure,
  InstallPlan,
  PluginInstallInput,
  PluginInstallView,
  ResolvedDependency,
  UninstallCtx,
  UninstallPreview,
  UninstallReport,
} from "./plugin-install/types.js";
import * as uninstallOps from "./plugin-install/uninstall.js";
import { ScopeWriter } from "./scope-writer.js";

export { resolveDependencies } from "./plugin-install/dependencies.js";
export {
  catalogSkillNames,
  planActions,
  planSkillConflicts,
  under,
  uninstallPreviewHash,
} from "./plugin-install/helpers.js";
export {
  type Component,
  type ComponentKind,
  type ConnectorInstallInput,
  InstallFailure,
  type InstallPlan,
  type PluginInstallInput,
  type PluginInstallView,
  type ResolvedDependency,
  type SkillPlan,
  type Step,
  type UninstallCtx,
  type UninstallPreview,
  type UninstallReport,
} from "./plugin-install/types.js";

/**
 * Org install and uninstall of plugins (spec §10, C31). Before anything is written the install is
 * planned for the whole dependency tree ({@link resolveDependencies}; the extension deployed, the
 * template input valid, else a 4xx). Install, in order, per plugin:
 * 1. dependencies, depth first: each one not yet installed in the org gets its own nested
 *    `plugin_installs` row, recorded as a `plugin` component of the parent (created=true); one
 *    already installed is recorded created=false;
 * 2. the plugin's extension, enabled in the org (`catalog.not_deployed` when the deployment does
 *    not run it; already enabled is recorded created=false);
 * 3. connectors from the templates (credentials / clients go to secrets, default policies are
 *    recorded `policy_source 'template'`);
 * The plugin's skills and agent templates are platform components (plugin scope phase 2): stored
 * once for the deployment and on in the org while the plugin is, so an install writes no org rows
 * for them; a skill name the org already uses (its own skill, another plugin's) refuses the install
 * while planning with `plugin.skill_conflict` (spec §9.2, rule 10). Uninstall leaves the org copies
 * earlier installs wrote (linked to the platform components by the migration).
 * Approval follows the installed plugin's policy only (spec §10): dependency components are
 * re-checked against the root item's policy and their own item's disabled state. Each component is
 * recorded in `plugin_install_components` as soon as it exists; if any step fails, the components
 * this install created (nested dependency installs included) are undone in reverse order, the
 * install is marked failed (error holds only the step and the error code) and 502
 * `plugin.install_failed` is thrown. Uninstall removes only components with created=true that
 * nothing else uses, and reports what it kept and why. No in-process state; the org row lock
 * serializes writes within one org. There is no per-org upgrade: a platform plugin is updated
 * once for the deployment (`PlatformPluginUpdater`, plugin-upgrade.ts, ruling F2). The
 * methods without `private` are internal to the catalog, not an API.
 */
@Injectable()
export class PluginInstaller {
  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    /** The org row lock (orgs/org-lock.ts): joins the caller's transaction. */
    @Inject(OrgLock) private readonly orgLock: OrgLock,
    @Inject(StorageService) private readonly storage: StorageService,
    /** The loaded extensions and connectors of this replica (the extension registry). */
    @Inject(ExtensionRegistry) private readonly registry: ExtensionRegistry,
    @Inject(SkillsService) private readonly skills: SkillsService,
    @Inject(OrgExtensionConfigs) private readonly orgConfigs: OrgExtensionConfigs,
    @Inject(ScopeWriter) private readonly scopeWriter: ScopeWriter,
    /** Org connectors: installs create, upgrade and remove them. */
    @Inject(ConnectorsService) private readonly connectors: ConnectorsService,
    /** Owes the template connector ensure of an install's commit (`markInstalled`). */
    @Inject(OutboxService) private readonly outbox: Pick<OutboxService, "add">,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    @Inject(InvalidationHints) private readonly hints: HintPublisher,
  ) {}

  /** The kernel-schema handle of the current context (the transaction, else the pool). */
  private get db(): KernelSchemaDb {
    return this.kdb.db;
  }

  /** Live adapter for submodules; reads dependencies lazily and routes calls through `this`. */
  private host(): PluginInstallHost {
    const self = this;
    return {
      get db() {
        return self.db;
      },
      get orgLock() {
        return self.orgLock;
      },
      get storage() {
        return self.storage;
      },
      get registry() {
        return self.registry;
      },
      get skills() {
        return self.skills;
      },
      get orgConfigs() {
        return self.orgConfigs;
      },
      get scopeWriter() {
        return self.scopeWriter;
      },
      get connectors() {
        return self.connectors;
      },
      get outbox() {
        return self.outbox;
      },
      get hints() {
        return self.hints;
      },
      effectGeneration: (...a) => self.effectGeneration(...a),
      recordInstallFailure: (...a) => self.recordInstallFailure(...a),
      assertNoSkillConflicts: (...a) => self.assertNoSkillConflicts(...a),
      assertNoThemeClashes: (...a) => self.assertNoThemeClashes(...a),
      templateDeps: () => self.templateDeps(),
      plan: (...a) => self.plan(...a),
      templateChoice: (...a) => self.templateChoice(...a),
      impliedProviders: (...a) => self.impliedProviders(...a),
      planConnector: (...a) => self.planConnector(...a),
      liveDependency: (...a) => self.liveDependency(...a),
      findLiveDependency: (...a) => self.findLiveDependency(...a),
      recordDependency: (...a) => self.recordDependency(...a),
      execute: (...a) => self.execute(...a),
      enableExtension: (...a) => self.enableExtension(...a),
      createInstallRow: (...a) => self.createInstallRow(...a),
      markInstalled: (...a) => self.markInstalled(...a),
      planExtension: (...a) => self.planExtension(...a),
      removeComponent: (...a) => self.removeComponent(...a),
      writeUninstall: (...a) => self.writeUninstall(...a),
      assertKeepsPlatformDefault: (...a) => self.assertKeepsPlatformDefault(...a),
      heir: (...a) => self.heir(...a),
      handOver: (...a) => self.handOver(...a),
      uninstallIn: (...a) => self.uninstallIn(...a),
      decideRemovalIn: (...a) => self.decideRemovalIn(...a),
      uninstallExtensionOrder: (...a) => self.uninstallExtensionOrder(...a),
      list: (...a) => self.list(...a),
      liveTemplateConnectors: (...a) => self.liveTemplateConnectors(...a),
      liveTemplateConnector: (...a) => self.liveTemplateConnector(...a),
      recordTemplateConnectorIn: (...a) => self.recordTemplateConnectorIn(...a),
      recordOnLiveInstall: (...a) => self.recordOnLiveInstall(...a),
      connectorKindsOf: (...a) => self.connectorKindsOf(...a),
      previewUninstall: (...a) => self.previewUninstall(...a),
      previewRemoval: (...a) => self.previewRemoval(...a),
      agentRefs: (...a) => self.agentRefs(...a),
    };
  }

  /**
   * The checks an install runs before it creates anything, without the org's input (for the org
   * catalog to run before a request is created): dependency resolution, the extensions deployed
   * and the template connectors available. Returns the org actions the whole install needs.
   */
  async preflight(
    orgId: string,
    actor: string,
    itemId: string,
    version: string,
  ): Promise<{ actions: OrgAction[] }> {
    return planOps.preflightPlan(this.host(), orgId, actor, itemId, version);
  }

  async install(
    orgId: string,
    actor: string | null,
    itemId: string,
    version: string,
    input: PluginInstallInput,
    opts: InstallActorOpts & { switchOn?: boolean; via?: "scope" } = {},
  ): Promise<PluginInstallView | null> {
    return executeOps.installPluginFlow(this.host(), orgId, actor, itemId, version, input, opts);
  }

  private async effectGeneration(orgId: string, itemId: string): Promise<string | undefined> {
    return executeOps.readEffectGeneration(this.host(), orgId, itemId);
  }

  @Transactional()
  private async recordInstallFailure(
    orgId: string,
    actor: string,
    plan: InstallPlan,
    failure: InstallFailure,
    switchOn: boolean,
    attemptedGeneration: string | undefined,
    opts: InstallActorOpts,
  ): Promise<void> {
    return executeOps.recordInstallFailureIn(
      this.host(),
      orgId,
      actor,
      plan,
      failure,
      switchOn,
      attemptedGeneration,
      opts,
    );
  }

  /**
   * Refuses a plan whose skills would overwrite a skill of other provenance (spec §9.2, Decision
   * 8) with 409 `plugin.skill_conflict`, before anything is written.
   */
  private async assertNoSkillConflicts(orgId: string, plan: InstallPlan): Promise<void> {
    return planOps.checkNoSkillConflicts(this.host(), orgId, plan);
  }

  /**
   * Refuses installing a plugin whose themes would come on in the org (they follow it) while
   * another theme with the same id is on there (themes spec §6, rule 10): 409 `theme.id_taken`.
   */
  private async assertNoThemeClashes(orgId: string, itemId: string): Promise<void> {
    return planOps.checkNoThemeClashes(this.host(), orgId, itemId);
  }

  /** The connector checks of templates against what this replica loads right now. */
  templateDeps(): TemplateDeps {
    return planOps.buildTemplateDeps(this.host());
  }

  /**
   * Plans the install of one plugin version and, depth first, of its dependencies not yet
   * installed in the org.
   */
  async plan(
    orgId: string,
    actor: string | null,
    itemId: string,
    version: string,
    input: PluginInstallInput | null,
    at: string,
    approvedBy: string | undefined,
  ): Promise<InstallPlan> {
    return planOps.planInstall(this.host(), orgId, actor, itemId, version, input, at, approvedBy);
  }

  /** Checks the org's choice of connector templates (`templatesOn`). */
  private async templateChoice(
    orgId: string,
    itemId: string,
    allTemplates: { id: string }[],
    chosen: string[],
    at: string,
  ): Promise<{ on: Set<string>; switches: TemplateSwitch[] }> {
    return planOps.planTemplateChoice(this.host(), orgId, itemId, allTemplates, chosen, at);
  }

  /** The providers of the templates' connector kinds as implied dependencies. */
  async impliedProviders(
    orgId: string,
    manifest: PluginManifest,
    templates: { id: string; file: ConnectorTemplateFile }[],
    declared: { name: string }[],
  ): Promise<ResolvedDependency[]> {
    return depOps.findImpliedProviders(this.host(), orgId, manifest, templates, declared);
  }

  /** The connector of one template as an install creates it (plugin pages spec §5.2.2). */
  planConnector(
    actor: string | null,
    plugin: { itemId: string; version: string },
    ct: { id: string; file: ConnectorTemplateFile },
    at: string,
    approvedBy: string | undefined,
  ): CreateConnectorInput {
    return planOps.planConnectorInput(this.host(), actor, plugin, ct, at, approvedBy);
  }

  /** The org's live install of a dependency's item (installing or installed), or undefined. */
  async liveDependency(
    db: KernelSchemaDb,
    orgId: string,
    dep: ResolvedDependency,
  ): Promise<string | undefined> {
    return depOps.checkLiveDependency(this.host(), db, orgId, dep);
  }

  /** The org's live (not failed) install of a dependency's item; `lock` takes it FOR SHARE. */
  private async findLiveDependency(
    db: KernelSchemaDb,
    orgId: string,
    dep: ResolvedDependency,
    lock: boolean,
  ): Promise<{ id: string; version: string } | undefined> {
    return depOps.queryLiveDependency(db, orgId, dep, lock);
  }

  /** Records an install of `dep` as a `plugin` component of the install under the org lock. */
  @Transactional({ propagation: "mandatory" })
  async recordDependency(
    orgId: string,
    dep: ResolvedDependency,
    record: (c: Component) => Promise<void>,
    child?: string,
  ): Promise<string | undefined> {
    return depOps.recordDependencyIn(this.host(), orgId, dep, record, child);
  }

  /** Runs a plan: the install row, then the steps. */
  @Transactional()
  async execute(
    orgId: string,
    actor: string | null,
    plan: InstallPlan,
    opts: InstallActorOpts,
    ctx: ExecuteCtx,
  ): Promise<string | null> {
    return executeOps.executePlan(this.host(), orgId, actor, plan, opts, ctx);
  }

  /** Validates extension setup and owes connector discovery in the caller's transaction. */
  @Transactional()
  async enableExtension(
    orgId: string,
    name: string,
    input: OrgExtensionInput,
    actor: string | null,
    actorTokenId: string | undefined,
    opts: Pick<OrgExtensionPutOptions, "viaItem" | "approvedBy">,
  ): Promise<void> {
    await this.orgConfigs.put(orgId, name, input, actor, actorTokenId, opts);
  }

  @Transactional({ propagation: "mandatory" })
  private async createInstallRow(
    orgId: string,
    actor: string | null,
    plan: InstallPlan,
    opts: InstallActorOpts,
    ctx: ExecuteCtx,
  ): Promise<string | null> {
    return executeOps.createInstallRowIn(this.host(), orgId, actor, plan, opts, ctx);
  }

  /** The install `installed` and its `plugin.org_installed` audit, under the org row lock. */
  @Transactional({ propagation: "mandatory" })
  private async markInstalled(
    orgId: string,
    actor: string | null,
    installId: string,
    plan: InstallPlan,
    done: Component[],
    ctx: { parent?: string; via?: "scope" },
    opts: InstallActorOpts,
  ): Promise<void> {
    return executeOps.markInstalledIn(this.host(), orgId, actor, installId, plan, done, ctx, opts);
  }

  /** The extension to enable: the plugin's own, when it has one. */
  async planExtension(orgId: string, manifest: PluginManifest): Promise<string | null> {
    return planOps.planExtensionForOrg(this.host(), orgId, manifest);
  }

  /** Removes one component (one already gone is no error); returns whether anything changed. */
  @Transactional({ propagation: "mandatory" })
  async removeComponent(
    orgId: string,
    actor: string | null,
    c: Component,
    reason: string,
  ): Promise<boolean> {
    return uninstallOps.removeComponentIn(this.host(), orgId, actor, c, reason);
  }

  /** Uninstall (the plugin's component actions re-checked under the org row lock, one transaction). */
  async uninstall(
    orgId: string,
    actor: string | null,
    installId: string,
    opts: InstallActorOpts & { via?: "scope" } = {},
    sw?: { expectHash?: string },
  ): Promise<UninstallReport> {
    return uninstallOps.uninstallPluginFlow(this.host(), orgId, actor, installId, opts, sw);
  }

  /** The uninstall's one transaction; the extensions it disabled are notified once it commits. */
  @Transactional()
  private async writeUninstall(
    orgId: string,
    actor: string | null,
    installId: string,
    opts: InstallActorOpts & { via?: "scope" },
    sw?: { expectHash?: string },
  ): Promise<UninstallReport> {
    return uninstallOps.writeUninstallFlow(this.host(), orgId, actor, installId, opts, sw);
  }

  /** 409 `theme.platform_default` when uninstalling `installId` would switch the platform default theme off. */
  async assertKeepsPlatformDefault(orgId: string, installId: string): Promise<void> {
    return uninstallOps.assertKeepsPlatformDefaultFlow(this.host(), orgId, installId);
  }

  /** The oldest other live install (not in `removing`) that has component `kind` / `ref`, or undefined. */
  @Transactional({ propagation: "mandatory" })
  async heir(
    orgId: string,
    removing: Set<string>,
    kind: ComponentKind,
    ref: string,
  ): Promise<string | undefined> {
    return uninstallOps.findHeirIn(this.host(), orgId, removing, kind, ref);
  }

  /** Passes ownership of a component to `heir` (its component row becomes created=true). */
  @Transactional({ propagation: "mandatory" })
  async handOver(heir: string, kind: ComponentKind, ref: string): Promise<void> {
    return uninstallOps.handOverIn(this.host(), heir, kind, ref);
  }

  /** Uninstalls one install in the caller's transaction; dependency installs it created recurse. */
  @Transactional({ propagation: "mandatory" })
  async uninstallIn(
    orgId: string,
    actor: string | null,
    installId: string,
    ctx: UninstallCtx,
  ): Promise<"missing" | "kept" | "removed" | "wanted_by_scope"> {
    return uninstallOps.uninstallInFlow(this.host(), orgId, actor, installId, ctx);
  }

  /** The uninstall rules for one component an install created, in the caller's transaction. */
  @Transactional({ propagation: "mandatory" })
  async decideRemovalIn(
    orgId: string,
    actor: string | null,
    c: Component,
    removing: Set<string>,
    agentRefs: DefinitionRefs,
    reason: string,
  ): Promise<"removed" | "gone" | UninstallReport["kept"][number]["reason"]> {
    return uninstallOps.decideRemovalFlow(
      this.host(),
      orgId,
      actor,
      c,
      removing,
      agentRefs,
      reason,
    );
  }

  /** The order extensions are uninstalled in: the reverse of the install (requires) order. */
  private uninstallExtensionOrder(refs: string[]): string[] {
    return uninstallOps.orderUninstallExtensions(this.host(), refs);
  }

  /** The org's plugin installs (failed ones included), newest first; `installId` picks one. */
  async list(orgId: string, installId?: string): Promise<PluginInstallView[]> {
    return executeOps.listInstalls(this.host(), orgId, installId);
  }

  /** Installs the dependencies an installed plugin's version declares and the org lacks (rule 9). */
  @Transactional()
  async addMissingDependencies(orgId: string, installId: string): Promise<number> {
    return depOps.addMissingDependenciesFlow(this.host(), orgId, installId);
  }

  /** The org's live connectors made from one of the item's connector templates, oldest first. */
  private async liveTemplateConnectors(
    orgId: string,
    itemId: string,
    templateId?: string,
  ): Promise<{ templateId: string; connectorId: string }[]> {
    return connectorOps.queryLiveTemplateConnectors(this.host(), orgId, itemId, templateId);
  }

  /** {@link liveTemplateConnectors} for one template. */
  private async liveTemplateConnector(
    orgId: string,
    itemId: string,
    templateId: string,
  ): Promise<string | undefined> {
    return connectorOps.queryLiveTemplateConnector(this.host(), orgId, itemId, templateId);
  }

  /** The org's connector templates it already has a live connector for, by template id. */
  async connectedTemplates(orgId: string, itemId: string): Promise<Set<string>> {
    return connectorOps.queryConnectedTemplates(this.host(), orgId, itemId);
  }

  /** One more connector from a platform connector template on in the org. */
  async addTemplateConnector(
    orgId: string,
    actor: string,
    templateId: string,
    input: { name?: string | undefined; config: Omit<ConnectorInstallInput, "name"> },
    opts: InstallActorOpts & { onlyNarrows?: boolean } = {},
  ): Promise<{ connector: ConnectorDetail; issues: ToolIssue[] }> {
    return connectorOps.addTemplateConnectorFlow(
      this.host(),
      orgId,
      actor,
      templateId,
      input,
      opts,
    );
  }

  /** The connector of a platform connector template an org admin just switched on. */
  @Transactional({ propagation: "mandatory" })
  async createSwitchedOnTemplateConnectorIn(
    orgId: string,
    actor: string | null,
    platformTemplateId: string,
    opts: InstallActorOpts & { deferUnavailable?: boolean } = {},
  ): Promise<string | undefined> {
    return connectorOps.createSwitchedOnTemplateConnectorFlow(
      this.host(),
      orgId,
      actor,
      platformTemplateId,
      opts,
    );
  }

  /** Records a connector made from one of the item's connector templates on the org's live install. */
  @Transactional({ propagation: "mandatory" })
  async recordTemplateConnectorIn(
    orgId: string,
    itemId: string,
    connectorId: string,
    templateId: string,
  ): Promise<boolean> {
    return connectorOps.recordTemplateConnectorFlow(
      this.host(),
      orgId,
      itemId,
      connectorId,
      templateId,
    );
  }

  /** Records a connector made from a plugin's template on the org's live install under the org lock. */
  @Transactional()
  private async recordOnLiveInstall(
    orgId: string,
    itemId: string,
    connectorId: string,
    templateId: string,
  ): Promise<void> {
    return connectorOps.recordOnLiveInstallFlow(
      this.host(),
      orgId,
      itemId,
      connectorId,
      templateId,
    );
  }

  /** The `connector@1` implementations loaded on this replica, by extension and kind. */
  loadedConnectors(): { plugin: string; kind: string }[] {
    return connectorOps.listLoadedConnectors(this.host());
  }

  /** The connector kinds an extension provides (the `connector@1` implementations loaded on this replica). */
  connectorKindsOf(plugin: string): string[] {
    return connectorOps.listConnectorKindsOf(this.host(), plugin);
  }

  /** The uninstall preview of an install (see {@link UninstallPreview}). */
  async previewUninstall(orgId: string, installId: string): Promise<UninstallPreview> {
    return previewOps.previewUninstallFlow(this.host(), orgId, installId);
  }

  /** A pure content plugin can take components away without an org install row. */
  async previewContentOff(orgId: string, itemId: string): Promise<UninstallPreview | null> {
    return previewOps.previewContentOffFlow(this.host(), orgId, itemId);
  }

  private async previewRemoval(
    orgId: string,
    row: PreviewRow,
    installId: string | null,
    lostContent: readonly string[] = [row.item_id],
  ): Promise<UninstallPreview> {
    return previewOps.previewRemovalFlow(this.host(), orgId, row, installId, lostContent);
  }

  /** The connectors, skills and agent templates referenced by the org's live agents. */
  async agentRefs(orgId: string): Promise<DefinitionRefs> {
    return previewOps.collectAgentRefs(this.host(), orgId);
  }
}
