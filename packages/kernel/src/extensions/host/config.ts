import type { core } from "zod";
import { changedPaths, configFields, secretValues } from "../../config/fields.js";
import { deploymentConfigHash } from "../config-hash.js";
import { type ConfigIssue, extensionFileIssues, toIssues } from "../config-issues.js";
import { schemaFields } from "../deployment-config-store.js";
import type { ExtensionInstance } from "../instance.js";
import { parseLoadGate } from "../org-levels.js";
import type { ExtensionSource } from "../sources.js";
import type { HostRuntime } from "./runtime-contract.js";
import { type InstanceSpec, StagedReloadInterrupted } from "./types.js";

export type DeploymentConfigApplyResult =
  | "not_loaded"
  | "invalid"
  | "unloaded"
  | "unchanged"
  | "hot"
  | "reload"
  | "reload_interrupted"
  | "reload_failed";

/** Current unvalidated deployment config: startup config merged with PG stored fields (C10). */
export async function rawConfigOf(
  host: HostRuntime,
  name: string,
  schema: core.$ZodType | undefined,
): Promise<unknown> {
  return host.installs.effectiveDeploymentConfig(name, host.extensionConfig[name], schema);
}

/** Registers secret values from a validated deployment config for log redaction. */
export function reportSecrets(
  host: HostRuntime,
  schema: core.$ZodType | undefined,
  config: unknown,
): void {
  if (!schema) return;
  const values = secretValues(schema, config);
  if (values.length > 0) host.log.addSecrets(values);
}

/**
 * Deployment schema available on this replica (active instance -> config declaration -> imported
 * install manifest); returns undefined when none is loaded locally.
 */
export function deploymentSchema(
  host: HostRuntime,
  plugin: string,
): { version: string; schema: core.$ZodType | undefined; provides: readonly string[] } | undefined {
  const m =
    host.registry.current(plugin)?.manifest ??
    host.declaredInfo.get(plugin)?.manifest ??
    host.importedManifests.get(plugin)?.manifest;
  return m && { version: m.version, schema: m.config?.deployment, provides: m.provides };
}

/** Plugins active on this replica that declare a deployment config schema. */
export function configurablePlugins(host: HostRuntime): string[] {
  return host.registry
    .all()
    .filter((i) => i.manifest.config?.deployment !== undefined)
    .map((i) => i.name);
}

/** PG holds no deployment config for the plugin (it was cleared); a read error counts as no. */
async function clearedInPg(host: HostRuntime, plugin: string): Promise<boolean> {
  try {
    return !(await host.installs.hasStoredDeploymentConfig(plugin));
  } catch (err) {
    host.log.warn("cannot read whether the plugin has a stored deployment config", {
      plugin,
      err,
    });
    return false;
  }
}

/**
 * Records an extension that is not loaded as pending configuration: a config-declared one goes
 * back to `pendingActivations` (a later save loads it); an install record is decided again on
 * every converge.
 */
async function markPendingConfig(
  host: HostRuntime,
  p: { plugin: string; version: string; sha256: string | null; source: ExtensionSource },
  issues: ConfigIssue[],
  message: string,
): Promise<void> {
  const detail = issues.map((i) => `${i.path || "<root>"}: ${i.message}`).join("; ");
  const declared = host.declaredActivations.get(p.plugin);
  if (p.source !== "install") {
    host.configValidity.set(p.plugin, false);
    if (declared) host.pendingActivations.set(p.plugin, { ...declared, fatal: false });
  }
  host.configReported.set(p.plugin, `warn:${detail}`);
  host.log.warn(message, { plugin: p.plugin, source: p.source, detail });
  await host.writeStatus({ ...p, state: "pending", reason: "config", detail });
}

/**
 * Unloads an extension whose deployment config was cleared and is now missing or invalid (in
 * the host's serial queue): drains it, records pending / config, and cascades to its dependents.
 */
async function unloadForMissingConfig(
  host: HostRuntime,
  inst: ExtensionInstance,
  issues: ConfigIssue[],
): Promise<void> {
  const plugin = inst.name;
  const drainMs = host.drainMs();
  const gone = await host.doUnload(plugin, drainMs, null);
  if (!gone) return;
  await markPendingConfig(
    host,
    { plugin, version: gone.version, sha256: gone.sha256, source: gone.source },
    issues,
    "extension unloaded: its deployment config was cleared and what remains is missing or invalid (set it in the admin console or the startup config; it loads without a restart)",
  );
  await host.cascade(gone.manifest.provides, drainMs);
}

async function refreshUnloadedConfigValidity(
  host: HostRuntime,
  plugin: string,
): Promise<"not_loaded"> {
  const declared = host.declaredInfo.get(plugin);
  const schema = declared?.manifest.config?.deployment;
  if (extensionFileIssues(host.config.extensionFiles, plugin, schemaFields(schema)).length) {
    host.configValidity.set(plugin, false);
    return "not_loaded";
  }
  if (schema) {
    try {
      const raw = await host.rawConfigOf(plugin, schema);
      host.configValidity.set(plugin, parseLoadGate(schema, raw).success);
    } catch (err) {
      host.log.warn("cannot read the stored deployment config of plugin", { plugin, err });
    }
  }
  return "not_loaded";
}

async function reloadColdDeploymentConfig(
  host: HostRuntime,
  plugin: string,
  replacement: InstanceSpec,
  changed: string[],
): Promise<DeploymentConfigApplyResult | (() => Promise<DeploymentConfigApplyResult>)> {
  const drainMs = host.drainMs();
  const success = () => {
    host.log.info("plugin reloaded after a deployment config change", { plugin, changed });
    return "reload" as const;
  };
  const failure = (err: unknown) => {
    if (host.closed) throw err;
    if (err instanceof StagedReloadInterrupted) {
      host.log.info("Staged plugin reload interrupted after a deployment config change", {
        plugin,
        changed,
      });
      return "reload_interrupted" as const;
    }
    host.log.error("plugin reload after a deployment config change failed", {
      plugin,
      changed,
      err,
    });
    return "reload_failed" as const;
  };
  try {
    const reload = await host.prepareReload(plugin, replacement, true, drainMs);
    if (reload.cutover) {
      const cutover = reload.cutover;
      return () => host.finishWarmReload(reload, cutover, drainMs).then(success, failure);
    }
    const fresh = await host.publishReload(reload, drainMs);
    await host.cascade(fresh.manifest.provides, drainMs);
    return success();
  } catch (err) {
    return failure(err);
  }
}

/**
 * Re-reads and validates deployment config on this replica after a save
 * (`kernel.plugin-deployment-config`), serialized with unload/reload: updates hot fields in place,
 * reloads cold fields, or unloads if cleared and invalid.
 */
export async function applyDeploymentConfig(
  host: HostRuntime,
  plugin: string,
): Promise<DeploymentConfigApplyResult> {
  const result = await host.serial<
    DeploymentConfigApplyResult | (() => Promise<DeploymentConfigApplyResult>)
  >(async () => {
    const inst = host.registry.current(plugin);
    const spec = host.specs.get(plugin);
    if (!inst || !spec) return refreshUnloadedConfigValidity(host, plugin);
    const schema = inst.manifest.config?.deployment;
    if (!schema) return "unchanged";
    let raw: unknown;
    try {
      raw = await host.rawConfigOf(plugin, schema);
    } catch (err) {
      host.log.error(
        "cannot read the stored deployment config of plugin; keeping its current config",
        { plugin, err },
      );
      return "invalid";
    }
    const r = parseLoadGate(schema, raw);
    if (!r.success) {
      if (await clearedInPg(host, plugin)) {
        await unloadForMissingConfig(host, inst, toIssues(r.error));
        return "unloaded";
      }
      host.log.warn(
        "plugin deployment config changed but is invalid on this replica; keeping the current config",
        {
          plugin,
          detail: toIssues(r.error)
            .map((i) => `${i.path || "<root>"}: ${i.message}`)
            .join("; "),
        },
      );
      return "invalid";
    }
    const next = r.data;
    if (inst.source !== "install") host.configValidity.set(plugin, true);
    const changed = changedPaths(schema, inst.config, next);
    if (changed.length === 0) return "unchanged";
    host.reportSecrets(schema, next);
    const hot = new Set(
      configFields(schema)
        .filter((f) => f.meta?.hot)
        .map((f) => f.path),
    );
    const configHash = deploymentConfigHash(schema, next);
    const replacement = { ...spec, config: next, configHash };
    // The personal signing snapshot belongs to one instance. Close its gate and retire that
    // generation even when the package describes a field as hot.
    if (!inst.personalStorage && changed.every((p) => hot.has(p))) {
      host.cancelWarmCutover(plugin);
      host.specs.set(plugin, replacement);
      inst.updateConfig(next, configHash);
      host.log.info("plugin deployment config updated in place (hot fields)", {
        plugin,
        changed,
      });
      return "hot";
    }
    return reloadColdDeploymentConfig(host, plugin, replacement, changed);
  });
  return typeof result === "function" ? result() : result;
}

/**
 * Before an extension unloaded for a dependency comes back (`cascade`): re-reads its deployment
 * config, which may have been saved or cleared while it was down, and refreshes its load
 * parameters so it never returns on a stale config or revoked secrets.
 */
export async function refreshConfigForRestore(
  host: HostRuntime,
  name: string,
  spec: InstanceSpec,
): Promise<boolean> {
  const schema = spec.manifest.config?.deployment;
  if (!schema) return true;
  let raw: unknown;
  try {
    raw = await host.rawConfigOf(name, schema);
  } catch (err) {
    host.log.error(
      "cannot read the stored deployment config of plugin; restoring it on its previous config",
      { plugin: name, err },
    );
    return true;
  }
  const r = parseLoadGate(schema, raw);
  if (!r.success) {
    if (!(await clearedInPg(host, name))) return true;
    await markPendingConfig(
      host,
      {
        plugin: name,
        version: spec.manifest.version,
        sha256: spec.sha256,
        source: spec.source,
      },
      toIssues(r.error),
      "extension not restored after its dependency came back: its deployment config was cleared and what remains is missing or invalid (set it in the admin console or the startup config; it loads without a restart)",
    );
    return false;
  }
  if (spec.source !== "install") host.configValidity.set(name, true);
  if (changedPaths(schema, spec.config, r.data).length > 0) {
    host.reportSecrets(schema, r.data);
    host.specs.set(name, {
      ...spec,
      config: r.data,
      configHash: deploymentConfigHash(schema, r.data),
    });
  }
  return true;
}
