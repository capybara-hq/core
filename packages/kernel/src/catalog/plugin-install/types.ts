import type { AgentTemplate, ConnectorTemplateFile, PluginManifest } from "@capybara-hq/plugin-sdk";
import type {
  PluginEffectError,
  PluginInstallStatus,
  SourceFormat,
} from "../../db/kernel-schema.js";
import { ApiError } from "../../errors.js";
import type { OrgAction } from "../../orgs/roles.js";
import type { ThemePreview } from "../../themes/theme-usage.js";
import type { CreateConnectorInput } from "../../tools/connectors.service.js";
import type { CatalogVersionFiles } from "../catalog-content.js";
import type { TemplateSwitch } from "../component-state.js";

/**
 * What an org fills in for one more connector from a connector template (C30; `POST …/
 * connector-templates/:templateId/connectors`). Installs and enables take none (plugin pages spec
 * §5.2.2).
 */
export interface ConnectorInstallInput {
  name?: string;
  slug?: string;
  /** Only the paths the template lists in `editableEndpoint`. */
  endpoint?: Record<string, unknown>;
  credential?: Record<string, unknown>;
  client?: { clientId: string; clientSecret?: string };
}

/**
 * What an org chooses when installing a plugin (the body of `POST …/catalog/:itemId/install`
 * without `version`). No connector input (plugin pages spec §5.2.2): every connector template on
 * becomes a connector, one that lacks an org credential or OAuth client waits as `needs_config`.
 * Dependencies get no choice.
 */
export interface PluginInstallInput {
  /**
   * The connector templates the org chose to switch on with the install (the install wizard's
   * choose step): exactly these are on afterwards, the others switched off in the org. Absent: the
   * templates on in the org now. Root installs only (dependencies get no input).
   */
  templatesOn?: string[];
}

/**
 * `plugin` is a dependency install (ref = its plugin install id); `agent_template` (phase C) an
 * agent template (ref = its agent_templates id; like a skill, `skill_version` records the version
 * an install or upgrade added to an existing template).
 */
export type ComponentKind =
  | "extension"
  | "connector"
  | "skill"
  | "plugin"
  | "agent_template"
  | "theme";

export interface UninstallReport {
  removed: { kind: ComponentKind; ref: string }[];
  kept: {
    kind: ComponentKind;
    ref: string;
    reason:
      | "pre_existing"
      | "used_by_agents"
      | "used_by_other_install"
      | "used_by_connectors"
      | "used_by_plugins"
      /** A dependency install still wanted on in the org by its own scope: it stays, standalone. */
      | "wanted_by_scope"
      /**
       * A connector recorded on the install (created there, or taken back from an earlier
       * switch-off): kept with its endpoint and credentials but switched off with the plugin
       * (spec §5 rule 8); switching the plugin back on switches it back on.
       */
      | "disabled_with_plugin";
  }[];
}

/**
 * What switching a plugin off would do, read without changing anything: its components, the ones
 * the uninstall rules would keep for a reason visible beforehand (a component that pre-existed,
 * one an agent uses, a connector kept but switched off with the plugin), and the agents that use
 * the plugin's skills, connectors or agent templates.
 */
export interface UninstallPreview {
  installId: string | null;
  name: string;
  version: string | null;
  components: { kind: ComponentKind; ref: string; created: boolean }[];
  kept: UninstallReport["kept"];
  agents: { id: string; name: string; uses: { kind: ComponentKind; ref: string }[] }[];
  /**
   * The plugin's themes on in the org through it (`follow`) that go off with it (themes spec §6):
   * whether it is the org's default and how many people picked it. Absent when there are none.
   */
  themes?: ThemePreview[];
}

/** A plugin install in an org (`GET /orgs/:orgId/plugin-installs`). */
export interface PluginInstallView {
  id: string;
  itemId: string;
  name: string;
  version: string | null;
  status: PluginInstallStatus;
  installedBy: string | null;
  installedAt: string;
  error: PluginEffectError | null;
  /**
   * `dropped`: an upgrade removed it from the plugin but kept it because an agent uses it ("no
   * longer in the plugin"); uninstalling still removes it once nothing uses it.
   */
  components: {
    kind: ComponentKind;
    ref: string;
    created: boolean;
    skillVersion: number | null;
    dropped: boolean;
  }[];
  /**
   * Always null / false since plugin scope phase 2: a platform plugin has one version for the
   * deployment and the platform update moves every org install (ruling F2); kept for the web until
   * its upgrade dialog goes.
   */
  upgradeAvailable: null;
  deploymentPending: false;
}

/** A dependency resolved against the catalog. */
export interface ResolvedDependency {
  name: string;
  range: string;
  itemId: string;
  version: string;
}

/** A component as an install records it (see `plugin_install_components`). */
export interface Component {
  kind: ComponentKind;
  ref: string;
  created: boolean;
  /** A skill's or agent template's version this install added to an existing one. */
  skillVersion: number | null;
  /** A connector's template id (written to `template_id`, migration 0049). */
  templateId?: string;
}

export type Step = "dependencies" | "extension" | "connectors" | "skills" | "agent_templates";

/** What one plugin install will do, checked before anything is written. */
export interface InstallPlan {
  itemId: string;
  name: string;
  version: string;
  manifest: PluginManifest;
  row: CatalogVersionFiles;
  /** The version's source format, recorded on the org skill versions it creates. */
  sourceFormat: SourceFormat;
  /** The plugin's own extension, to enable in the org. */
  extension: string | null;
  templates: { id: string; file: ConnectorTemplateFile }[];
  /**
   * The org switches of the plugin's connector templates the install writes with its completion
   * (the org's `templatesOn` choice); empty without a choice.
   */
  templateSwitches: TemplateSwitch[];
  /** The connector inputs built from the templates (empty for a preflight without input). */
  connectors: Map<string, CreateConnectorInput>;
  /** The names of the plugin's skills (from each SKILL.md). */
  skillNames: string[];
  /** The plugin's agent templates (phase C). */
  agentTemplates: { path: string; template: AgentTemplate }[];
  /** `plan` null: the dependency was already installed in the org when planned. */
  dependencies: { dep: ResolvedDependency; plan: InstallPlan | null }[];
}

/** A failed install step, carried up through the dependency installs to the root install. */
export class InstallFailure extends Error {
  constructor(
    readonly step: Step,
    readonly cause: unknown,
    /** The dependency path when a dependency failed (outermost first). */
    readonly dependency: string[],
    readonly rolledBack: boolean,
  ) {
    super("plugin install failed");
  }

  get code(): string {
    return this.cause instanceof ApiError ? this.cause.code : "internal";
  }
}

/** Merged into an install's or uninstall's audit detail (a write made through the Platform tool). */
export type AuditDetail = Record<string, unknown>;

export interface InstallActorOpts {
  actorTokenId?: string;
  auditDetail?: AuditDetail;
}

export interface UninstallCtx {
  report: UninstallReport;
  /** The installs this uninstall is removing (none of them counts as still using a component). */
  removing: Set<string>;
  /** The install whose `plugin` component led here (a dependency uninstall). */
  from?: string;
  /** Re-check the actor's org actions (false for a rollback). */
  authorize: boolean;
  reason?: string;
  opts: InstallActorOpts;
  /** Uninstalled by the plugin scope sync (a deployment-level disable or a narrowed scope). */
  via?: "scope";
}

/** The parts of an {@link InstallPlan} the skill conflict check reads (an upgrade builds one too). */
export interface SkillPlan {
  itemId: string;
  name: string;
  version: string;
  skillNames: string[];
  dependencies: { plan: SkillPlan | null }[];
}

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const ALL_ACTIONS: OrgAction[] = [
  "org.extensions.manage",
  "connectors.manage",
  "skills.manage",
  "agents.manage",
];
