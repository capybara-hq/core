import type { ConnectorTemplateFile, PluginManifest } from "@capybara-hq/plugin-sdk";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import type {
  OrgExtensionConfigs,
  OrgExtensionInput,
  OrgExtensionPutOptions,
} from "../../extensions/org-config.js";
import type { ExtensionRegistry } from "../../extensions/registry.js";
import type { OutboxService } from "../../infra/outbox/outbox.service.js";
import type { HintPublisher } from "../../invalidation/audiences.js";
import type { OrgLock } from "../../orgs/org-lock.js";
import type { OrgAction } from "../../orgs/roles.js";
import type { SkillsService } from "../../skills/skills.service.js";
import type { StorageService } from "../../storage/storage.service.js";
import type { ConnectorsService, CreateConnectorInput } from "../../tools/connectors.service.js";
import type { TemplateDeps } from "../catalog-content.js";
import type { DefinitionRefs, TemplateSwitch } from "../component-state.js";
import type { ScopeWriter } from "../scope-writer.js";
import type {
  Component,
  ComponentKind,
  InstallActorOpts,
  InstallFailure,
  InstallPlan,
  PluginInstallInput,
  PluginInstallView,
  ResolvedDependency,
  UninstallCtx,
  UninstallPreview,
  UninstallReport,
} from "./types.js";

export interface ExecuteCtx {
  actions: OrgAction[];
  approvedBy?: string;
  parent?: string;
  switchOn?: boolean;
  /** Installed by the plugin scope sync (recorded in the audits). */
  via?: "scope";
}

export interface PreviewRow {
  item_id: string;
  name: string;
  version: string | null;
}

/**
 * Live adapter exposing `PluginInstaller` dependencies and methods to submodules.
 * Cross-method calls route through `this` on the service instance so `@Transactional`
 * decorators and `vi.spyOn` test seams keep working identically.
 */
export interface PluginInstallHost {
  readonly db: KernelSchemaDb;
  readonly orgLock: OrgLock;
  readonly storage: StorageService;
  readonly registry: ExtensionRegistry;
  readonly skills: SkillsService;
  readonly orgConfigs: OrgExtensionConfigs;
  readonly scopeWriter: ScopeWriter;
  readonly connectors: ConnectorsService;
  readonly outbox: Pick<OutboxService, "add">;
  readonly hints: HintPublisher;

  effectGeneration(orgId: string, itemId: string): Promise<string | undefined>;
  recordInstallFailure(
    orgId: string,
    actor: string,
    plan: InstallPlan,
    failure: InstallFailure,
    switchOn: boolean,
    attemptedGeneration: string | undefined,
    opts: InstallActorOpts,
  ): Promise<void>;
  assertNoSkillConflicts(orgId: string, plan: InstallPlan): Promise<void>;
  assertNoThemeClashes(orgId: string, itemId: string): Promise<void>;
  templateDeps(): TemplateDeps;
  plan(
    orgId: string,
    actor: string | null,
    itemId: string,
    version: string,
    input: PluginInstallInput | null,
    at: string,
    approvedBy: string | undefined,
  ): Promise<InstallPlan>;
  templateChoice(
    orgId: string,
    itemId: string,
    allTemplates: { id: string }[],
    chosen: string[],
    at: string,
  ): Promise<{ on: Set<string>; switches: TemplateSwitch[] }>;
  impliedProviders(
    orgId: string,
    manifest: PluginManifest,
    templates: { id: string; file: ConnectorTemplateFile }[],
    declared: { name: string }[],
  ): Promise<ResolvedDependency[]>;
  planConnector(
    actor: string | null,
    plugin: { itemId: string; version: string },
    ct: { id: string; file: ConnectorTemplateFile },
    at: string,
    approvedBy: string | undefined,
  ): CreateConnectorInput;
  liveDependency(
    db: KernelSchemaDb,
    orgId: string,
    dep: ResolvedDependency,
  ): Promise<string | undefined>;
  findLiveDependency(
    db: KernelSchemaDb,
    orgId: string,
    dep: ResolvedDependency,
    lock: boolean,
  ): Promise<{ id: string; version: string } | undefined>;
  recordDependency(
    orgId: string,
    dep: ResolvedDependency,
    record: (c: Component) => Promise<void>,
    child?: string,
  ): Promise<string | undefined>;
  execute(
    orgId: string,
    actor: string | null,
    plan: InstallPlan,
    opts: InstallActorOpts,
    ctx: ExecuteCtx,
  ): Promise<string | null>;
  enableExtension(
    orgId: string,
    name: string,
    input: OrgExtensionInput,
    actor: string | null,
    actorTokenId: string | undefined,
    opts: Pick<OrgExtensionPutOptions, "viaItem" | "approvedBy">,
  ): Promise<void>;
  createInstallRow(
    orgId: string,
    actor: string | null,
    plan: InstallPlan,
    opts: InstallActorOpts,
    ctx: ExecuteCtx,
  ): Promise<string | null>;
  markInstalled(
    orgId: string,
    actor: string | null,
    installId: string,
    plan: InstallPlan,
    done: Component[],
    ctx: { parent?: string; via?: "scope" },
    opts: InstallActorOpts,
  ): Promise<void>;
  planExtension(orgId: string, manifest: PluginManifest): Promise<string | null>;
  removeComponent(
    orgId: string,
    actor: string | null,
    c: Component,
    reason: string,
  ): Promise<boolean>;
  writeUninstall(
    orgId: string,
    actor: string | null,
    installId: string,
    opts: InstallActorOpts & { via?: "scope" },
    sw?: { expectHash?: string },
  ): Promise<UninstallReport>;
  assertKeepsPlatformDefault(orgId: string, installId: string): Promise<void>;
  heir(
    orgId: string,
    removing: Set<string>,
    kind: ComponentKind,
    ref: string,
  ): Promise<string | undefined>;
  handOver(heir: string, kind: ComponentKind, ref: string): Promise<void>;
  uninstallIn(
    orgId: string,
    actor: string | null,
    installId: string,
    ctx: UninstallCtx,
  ): Promise<"missing" | "kept" | "removed" | "wanted_by_scope">;
  decideRemovalIn(
    orgId: string,
    actor: string | null,
    c: Component,
    removing: Set<string>,
    agentRefs: DefinitionRefs,
    reason: string,
  ): Promise<"removed" | "gone" | UninstallReport["kept"][number]["reason"]>;
  uninstallExtensionOrder(refs: string[]): string[];
  list(orgId: string, installId?: string): Promise<PluginInstallView[]>;
  liveTemplateConnectors(
    orgId: string,
    itemId: string,
    templateId?: string,
  ): Promise<{ templateId: string; connectorId: string }[]>;
  liveTemplateConnector(
    orgId: string,
    itemId: string,
    templateId: string,
  ): Promise<string | undefined>;
  recordTemplateConnectorIn(
    orgId: string,
    itemId: string,
    connectorId: string,
    templateId: string,
  ): Promise<boolean>;
  recordOnLiveInstall(
    orgId: string,
    itemId: string,
    connectorId: string,
    templateId: string,
  ): Promise<void>;
  connectorKindsOf(plugin: string): string[];
  previewUninstall(orgId: string, installId: string): Promise<UninstallPreview>;
  previewRemoval(
    orgId: string,
    row: PreviewRow,
    installId: string | null,
    lostContent?: readonly string[],
  ): Promise<UninstallPreview>;
  agentRefs(orgId: string): Promise<DefinitionRefs>;
}
