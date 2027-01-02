import {
  EXTENSION_POINT_CARDINALITY,
  type ExtensionPointRef,
  extensionPointRefs,
  parseExtensionPoint,
  type ToolSpec,
  type ToolWatcher,
} from "@capybara-hq/plugin-sdk";
import type { RegisteredTool } from "../../ctx/create-ctx.js";
import type { PluginRouteTable } from "../../http/plugin-dispatch.js";
import { extensionToolPolicies } from "../../tools/default-policy.js";
import { extensionFileIssues } from "../config-issues.js";
import { schemaFields } from "../deployment-config-store.js";
import type { InflightTracker } from "../inflight.js";
import type { ExtensionInstance } from "../instance.js";
import { parseLoadGate } from "../org-levels.js";
import type { HostRuntime } from "./runtime-contract.js";
import { routeIsolationBlock } from "./status.js";
import {
  type DeclaredExtensionInfo,
  type InspectedExtension,
  KNOWN_NAMES_TTL_MS,
  type LoadedUiContribution,
} from "./types.js";

/**
 * Records the config-declared extensions the CLI inspected (the CLI loads none): their names,
 * manifests, permission sets, and deployment config validity.
 */
export function noteInspected(
  host: HostRuntime,
  inspected: InspectedExtension[],
  configValid: ReadonlyMap<string, boolean>,
): void {
  for (const p of inspected) {
    host.sources.set(p.manifest.name, { source: "config", sha256: null });
    host.declaredInfo.set(p.manifest.name, {
      source: "config",
      manifest: p.manifest,
      set: p.permissions,
      facts: p.facts,
    });
    if (p.displayName) host.declaredDisplayNames.set(p.manifest.name, p.displayName);
    const valid = configValid.get(p.manifest.name);
    if (valid !== undefined) host.configValidity.set(p.manifest.name, valid);
  }
  host.registry.declare(inspected.map((p) => p.manifest.name));
}

/**
 * Config-declared plugins (including pending approval or pending config) in import order, with
 * permission sets and current deployment config validity.
 */
export function declaredPlugins(host: HostRuntime): DeclaredExtensionInfo[] {
  return [...host.declaredInfo].map(([name, d]) => {
    const schema = d.manifest.config?.deployment;
    return {
      name,
      source: d.source,
      version: d.manifest.version,
      permissions: d.set,
      configurable: schema !== undefined,
      configValid:
        host.configValidity.get(name) ??
        (extensionFileIssues(host.config.extensionFiles, name, schemaFields(schema)).length === 0 &&
          (!schema || parseLoadGate(schema, host.extensionConfig[name] ?? {}).success)),
      displayName: host.declaredDisplayNames.get(name) ?? null,
      provides: extensionPointRefs(d.manifest.provides),
      facts: d.facts,
    };
  });
}

/**
 * Resolves a capability implementation: single-provider points omit `providerName`, while
 * multi-provider points require an explicit provider name.
 */
export function getExtensionPoint<T>(
  host: HostRuntime,
  capability: ExtensionPointRef,
  providerName?: string,
): T {
  const providers = host.registry.all().filter((i) => i.provided.has(capability));
  if (providers.length === 0) throw new Error(`extension point ${capability} has no provider`);
  const single = EXTENSION_POINT_CARDINALITY[parseExtensionPoint(capability).name] === "single";
  let chosen: ExtensionInstance | undefined;
  if (providerName !== undefined) {
    chosen = providers.find((p) => p.name === providerName);
    if (!chosen) {
      throw new Error(`extension point ${capability} is not provided by plugin ${providerName}`);
    }
  } else if (single) {
    chosen = providers[0];
  } else {
    // Require an explicit provider name for multi-provider points even when only one is loaded.
    throw new Error(
      `extension point ${capability} is multi-provider; specify a provider name (available: ${providers.map((p) => p.name).join(", ")})`,
    );
  }
  return (chosen as ExtensionInstance).provided.get(capability) as T;
}

/** Cached install record plugin names for the route gate. */
function installedNamesCached(host: HostRuntime): Promise<Set<string>> {
  const now = Date.now();
  if (!host.installedCache || now - host.installedCache.at > KNOWN_NAMES_TTL_MS) {
    const names = host.installs
      .installedNames()
      .then((xs) => new Set(xs))
      .catch((err: unknown) => {
        host.log.warn("cannot read plugin install records for the route gate", { err });
        host.installedCache = undefined;
        return new Set<string>();
      });
    host.installedCache = { at: now, names };
  }
  return host.installedCache.names;
}

/**
 * Route gate: returns true when the extension belongs to this deployment (config-declared or an
 * install record in PG) but is not active on this replica (503); returns false when active or
 * unknown (404).
 */
export async function unavailablePlugin(host: HostRuntime, plugin: string): Promise<boolean> {
  if (host.registry.current(plugin)) return false;
  // Config-declared (including pending/invalid config); installs follow PG (uninstalled -> 404).
  const source = host.sources.get(plugin)?.source;
  if (source === "config") return true;
  return (await installedNamesCached(host)).has(plugin);
}

/** Live plugin route table for HTTP forwarding: routes, registry revision, gate, and changes. */
export function buildRouteTable(host: HostRuntime): PluginRouteTable {
  return {
    routes: () => host.routes(),
    draining: (route) => host.drainingRoutes.has(route),
    revision: () => host.registry.revision(),
    // Wait before route matching, authentication or consuming any request body.
    unavailable: async (plugin) => {
      const prior = host.registry.current(plugin)?.inflight;
      if (prior?.installGate) {
        try {
          await prior.installGate.wait();
        } catch (error) {
          if (!prior.canRebind(error, host.registry.current(plugin)?.inflight)) return true;
        }
      }
      return host.unavailable(plugin);
    },
    isolationBlock: (plugin) => routeIsolationBlock(host, plugin),
    onChange: (listener) => host.registry.onChange(listener),
  };
}

function isCurrentToolGeneration(
  host: HostRuntime,
  instance: ExtensionInstance,
  generation: number,
): boolean {
  return (
    !host.closed &&
    generation === instance.generation &&
    host.registry.current(instance.name) === instance
  );
}

function silentTool(host: HostRuntime, instance: ExtensionInstance, name: string): boolean {
  if (!isCurrentToolGeneration(host, instance, instance.generation)) return false;
  if (instance.declaresSilentTool(name)) return instance.allowsSilentTool(name);
  const revision = instance.revisionKey;
  let warned = host.silentToolWarnings.get(instance.name);
  if (warned?.revision !== revision) {
    warned = { revision, names: new Set() };
    host.silentToolWarnings.set(instance.name, warned);
  }
  if (!warned.names.has(name)) {
    warned.names.add(name);
    host.log.warn("Extension tool asks to run silently without declaring permissions.silentTools", {
      plugin: instance.name,
      tool: name,
      revision,
    });
  }
  return false;
}

export interface HostRegisteredTool {
  deviceAccess?: true;
  plugin: string;
  spec: ToolSpec;
  handler: RegisteredTool["handler"];
  /** The tool's watcher for watched waits (`ctx.tools.register(..., { watch })`), if any. */
  watch?: ToolWatcher;
  inflight: InflightTracker;
  generation: number;
  silent(name: string): boolean;
  confirmSilent(): Promise<boolean>;
  /** Why a silent call of this tool cannot run now (its instance changed, or its lease). */
  silentRefusal(): "reloaded" | "revoked" | "unconfirmed";
  isCurrent(generation: number): boolean;
  /** Registered by an isolated instance: its input schema came from an untrusted child. */
  isolated?: true;
}

/**
 * All tools registered via `ctx.tools.register` (in load and registration order), carrying each
 * instance's in-flight tracker so calls are drained or aborted on revocation.
 */
export function listHostTools(host: HostRuntime): HostRegisteredTool[] {
  return host.registry.all().flatMap((i) =>
    i.tools.map((t) => ({
      plugin: i.name,
      ...(i.manifest.permissions?.deviceAccess && { deviceAccess: true as const }),
      ...(i.isolated && { isolated: true as const }),
      spec: t.spec,
      handler: t.handler,
      ...(t.watch !== undefined && { watch: t.watch }),
      inflight: i.inflight,
      generation: i.generation,
      silent: (name: string) => name === t.spec.name && silentTool(host, i, name),
      confirmSilent: async () =>
        isCurrentToolGeneration(host, i, i.generation) &&
        (await i.confirmSilentTool(t.spec.name)) &&
        isCurrentToolGeneration(host, i, i.generation),
      isCurrent: (generation: number) => isCurrentToolGeneration(host, i, generation),
      silentRefusal: () =>
        isCurrentToolGeneration(host, i, i.generation)
          ? i.silentToolRefusal(t.spec.name)
          : "reloaded",
    })),
  );
}

/** Reviewed defaults for the tools registered by this extension's active revision. */
export function toolDefaultPolicies(
  host: HostRuntime,
  plugin: string,
  sha256?: string,
): Record<string, "allow" | "ask"> {
  const instance = host.registry.current(plugin);
  if (!instance || (sha256 !== undefined && instance.sha256 !== sha256)) return {};
  return Object.fromEntries(
    instance.tools.map(({ spec }) => [
      spec.name,
      extensionToolPolicies(spec, (name) => silentTool(host, instance, name)).effective,
    ]),
  );
}

/**
 * UI contributions from loaded extension manifests (in load and manifest order) paired with view
 * render, action, and component query handlers registered during setup.
 */
export function listUiContributions(host: HostRuntime): LoadedUiContribution[] {
  return host.registry.all().flatMap((i) =>
    i.ui.map(({ contribution: c, slot, after }) => {
      // A view's or component's server view (client extensions spec §5.2); embeds have none.
      const served = c.kind === "view" || c.kind === "component";
      const render = served ? i.uiViews.get(c.id) : undefined;
      const action = served ? i.uiActions.get(c.id) : undefined;
      const query = c.kind === "component" ? i.uiQueries.get(c.id) : undefined;
      return {
        plugin: i.name,
        contribution: c,
        slot,
        ...(after !== undefined && { after }),
        ...(render !== undefined && { render }),
        ...(action !== undefined && { action }),
        ...(query !== undefined && { query }),
      };
    }),
  );
}
