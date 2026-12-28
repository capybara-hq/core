import type { Connector, ToolSpec, ToolWatcher } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import type { DisabledToolRef } from "../agents/definition.js";
import { EffectiveConfigs } from "../extensions/effective-config.js";
import { ExtensionHost } from "../extensions/host.js";
import { ExtensionRegistry } from "../extensions/registry.js";
import { KernelConfigService } from "../infra/config/kernel-config.service.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { BuiltinTools } from "./builtins/builtin-tools.js";
import { Credentials } from "./credentials.js";
import { extensionToolPolicies } from "./default-policy.js";
import { OrgToolSwitches } from "./org-tool-switches.js";
import { checkDisabled, securityCatalog } from "./registry/catalog.js";
import {
  connectorKindsFor,
  findConnectorEntry,
  findEnabledConnector,
  loadedConnectorKinds,
} from "./registry/connectors.js";
import { resolveHandler, resolveWatcher, silentRefusal } from "./registry/execution.js";
import { resolveForAgent } from "./registry/resolve.js";
import type {
  AgentTools,
  BuiltinHandler,
  ForAgentDef,
  RegistryDeps,
  ResolvedTool,
  ToolRefIssue,
} from "./registry/types.js";

export { BUILTIN_TOOL_NAMES } from "./builtin-names.js";
export { canonicalJson } from "./canonical-json.js";
export { policyFromAnnotations } from "./default-policy.js";
export {
  contentHash,
  filterSubagentTools,
  NON_MODEL_SPEC_FIELDS,
  pluginToolTimeout,
  sourceHiddenReason,
  specHash,
  withoutNonModelFields,
} from "./registry/helpers.js";
export type {
  AgentTools,
  BuiltinCallContext,
  BuiltinHandler,
  BuiltinResult,
  BuiltinTool,
  CallPolicy,
  CallPolicyContext,
  CallPolicyFn,
  ResolvedTool,
  ToolListingScope,
  ToolPolicy,
  ToolRefIssue,
  ToolResultMedia,
  UnavailableTool,
} from "./registry/types.js";

/**
 * Tool registry: resolves what an agent has for this run (tools default-on spec §4): everything
 * the org offers minus the definition's `disabledTools`. Not cached (reads PG and the host live
 * every time), so changes take effect right away across replicas.
 *
 * What is offered:
 * - builtins: every `AGENT_BUILTIN_NAMES` entry registered here that can run (`unavailable`
 *   says why not), `TaskOutput` / `TaskStop` / `TaskList` with `Bash`, `Agent` while its roster is not empty;
 * - extension tools: every tool registered by an extension loaded on this replica and enabled in
 *   the org (required bootstrap plugins and builtin plugins'
 *   extensions are enabled in every org, `enabled.ts`), whose effective config for the org is valid (layering spec A §6) and that the
 *   org did not switch off (§7: the org's switch wins);
 * - connector tools: every enabled tool of every live, active, `ready` connector of the org
 *   (a `needs_config` one offers none, plugin pages spec §5.2.1) whose connector extension is
 *   loaded and enabled for the org, with a valid key.
 * What cannot be offered goes to `hidden` with the reason; nothing is reported to the model as
 * unavailable except two sources with one key (the first wins).
 */
@Injectable()
export class ToolRegistry {
  constructor(
    @Inject(KernelDb) private readonly db: KernelDb,
    /** Extension tools and the organization's enabled extensions. */
    @Inject(ExtensionHost) private readonly host: Pick<ExtensionHost, "tools" | "enabledPlugins">,
    /** The installed connectors (`connector@1`, from the extension registry). */
    @Inject(ExtensionRegistry) private readonly extensions: Pick<ExtensionRegistry, "list">,
    @Inject(BuiltinTools) private readonly builtinTools: Pick<BuiltinTools, "list">,
    /**
     * The extensions' effective config per org (layering spec A §6): an extension tool is
     * unavailable in an org whose effective config is not valid.
     */
    @Inject(EffectiveConfigs) private readonly effective: Pick<EffectiveConfigs, "get">,
    /** The org's switches of single extension tools (layering spec A §7). */
    @Inject(OrgToolSwitches) private readonly switches: Pick<OrgToolSwitches, "offKeys">,
    /**
     * The org inputs connectors need (plugin pages spec §5.2.1): a `needs_config` connector
     * offers no tools.
     */
    @Inject(Credentials) private readonly credentials: Pick<Credentials, "orgInputs">,
    /**
     * `tools.searchThreshold*` and the sub-agent limits. Absent (some tests): `ToolSearch` is never
     * offered and the sub-agent limits are the schema defaults.
     */
    @Inject(KernelConfigService) private readonly config?: Pick<KernelConfigService, "get">,
  ) {}

  private deps(): RegistryDeps {
    return {
      db: this.db,
      host: this.host,
      extensions: this.extensions,
      builtinTools: this.builtinTools,
      effective: this.effective,
      switches: this.switches,
      credentials: this.credentials,
      config: this.config,
    };
  }

  /** First `connector` implementation matching `kind` from `extensions.list("connector")`, or undefined. */
  findConnector(kind: string): Connector | undefined {
    return findConnectorEntry(this.extensions, kind)?.connector;
  }

  /**
   * The loaded connector implementation if it may serve this organization right now, with the
   * plugin that provides it (connector credential references are bound to that plugin).
   */
  async findEnabledConnector(
    orgId: string,
    kind: string,
  ): Promise<{ plugin: string; connector: Connector } | undefined> {
    return findEnabledConnector(this.db, this.extensions, orgId, kind);
  }

  /** Kinds implemented by currently loaded extensions, without opening a connector session. */
  loadedConnectorKinds(): string[] {
    return loadedConnectorKinds(this.extensions);
  }

  /**
   * Why {@link handler} refused a plugin tool's silent call of `silentGeneration`: its instance
   * changed (`reloaded`), its grant no longer serves silent use (`revoked`), or the lease cannot be
   * confirmed now (`unconfirmed`); undefined when the tool is not loaded on this replica.
   */
  silentRefusal(
    source: ResolvedTool["source"],
    silentGeneration: number,
  ): "reloaded" | "revoked" | "unconfirmed" | undefined {
    return silentRefusal(this.host, source, silentGeneration);
  }

  /**
   * The handler of a builtin / extension tool (for the execution pipeline); connector tools run
   * through the connector and return undefined. Also undefined when the extension was unloaded and so
   * on. Extension tools resolve the current instance live and call through the instance's in-flight
   * tracker (C17): on revocation it drains first and aborts at the limit, ending with
   * `ExtensionUnloadedError` (the pipeline turns it into an English error result for the model);
   * a revoked `permissions.tools:<name>` key aborts only this tool's calls, with
   * `RegistrationWithdrawnError` (plan task 1.5c).
   */
  handler(source: ResolvedTool["source"], silentGeneration?: number): BuiltinHandler | undefined {
    return resolveHandler(this.deps(), source, silentGeneration);
  }

  /**
   * The watcher an extension tool registered for watched waits (`InputRequired.watch`), called
   * through the instance's in-flight tracker like its handler; undefined for builtin and
   * connector tools, a tool registered without one, or an extension not loaded on this replica.
   */
  watcher(source: ResolvedTool["source"]): ToolWatcher | undefined {
    return resolveWatcher(this.host, source);
  }

  /** The registered builtin tools' specs (display metadata for `tools/info.ts`). */
  builtinSpecs(): ToolSpec[] {
    return this.builtinTools.list().map((b) => b.spec);
  }

  /** The loaded extensions' registered tool specs, with their extension's name. */
  extensionToolSpecs(): { plugin: string; spec: ToolSpec; defaultPolicy: "allow" | "ask" }[] {
    return this.host.tools().map((t) => ({
      plugin: t.plugin,
      spec: t.spec,
      defaultPolicy: extensionToolPolicies(t.spec, t.silent).effective,
    }));
  }

  /**
   * The connector kinds `orgId` can create connectors of: the `connector@1` implementations loaded
   * on this replica whose extension is enabled in the org (the first implementation of a kind, as
   * {@link findConnector} picks it), sorted by kind.
   */
  async connectorKindsFor(orgId: string): Promise<{ kind: string; plugin: string }[]> {
    return connectorKindsFor(this.host, this.extensions, orgId);
  }

  /** Setup sees the same intent as the runtime, including writes in its transaction. */
  async connectorKindAvailable(orgId: string, kind: string): Promise<boolean> {
    return (await this.findEnabledConnector(orgId, kind)) !== undefined;
  }

  /**
   * Checks a definition's `disabledTools` on save (existence only): a builtin an agent can turn off
   * (`AGENT_BUILTIN_NAMES`), an extension loaded here and the tools it registered, a live
   * connector of the org and tools of its snapshot. An entry equal to one of `kept` (the current
   * version's) is not re-checked: a connector deleted or an extension uninstalled later never
   * blocks other edits. Returns `keys`: every tool key the agent could have, on or turned off (all
   * its builtins, every loaded extension's tools, every tool of the org's live connectors in any
   * status), the keys `toolPolicies` may use.
   */
  async checkDisabled(
    orgId: string,
    disabled: readonly DisabledToolRef[],
    kept: readonly DisabledToolRef[] = [],
  ): Promise<{ keys: Set<string>; issues: ToolRefIssue[] }> {
    return checkDisabled(this.deps(), orgId, disabled, kept);
  }

  /** Canonical keys for security settings, including tools that are currently unavailable. */
  async securityCatalog(orgId: string): Promise<
    {
      toolKey: string;
      source: "builtin" | "connector" | "extension";
      defaultPolicy?: "allow" | "ask";
    }[]
  > {
    return securityCatalog(this.deps(), orgId);
  }

  /**
   * Resolves what the agent has (see the class comment), then decides on `ToolSearch`: the org
   * setting `toolSearch === "on"` and more than `tools.searchThresholdTools` tools or more than
   * `tools.searchThresholdTokens` estimated definition tokens; when on, the builtin `ToolSearch` is
   * appended. `skillLoad`: the log has a skills catalog snapshot (`skills_catalog`, Ruling M17) ->
   * the builtin `Skill` is added (always fully loaded).
   */
  async forAgent(orgId: string, def: ForAgentDef): Promise<AgentTools> {
    return resolveForAgent(this.deps(), orgId, def);
  }

  /** The extensions enabled in the org (`extensions/enabled.ts`, through the host). */
  async enabledExtensions(orgId: string): Promise<Set<string>> {
    return this.host.enabledPlugins(orgId);
  }
}
