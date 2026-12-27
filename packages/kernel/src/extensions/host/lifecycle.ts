import { type ExtensionPointRef, SDK_VERSION } from "@capybara-hq/plugin-sdk";
import { waitWithin } from "../../infra/close-within.js";
import type { AdmissionGrant } from "../admission.js";
import type { ExtensionInstance } from "../instance.js";
import { resolveExtensions } from "../resolve.js";
import { admissionOf } from "./admission.js";
import { refreshConfigForRestore } from "./config.js";
import { beginWarmCutover } from "./cutover.js";
import { decidePending, stillPending } from "./install-candidates.js";
import { assertReloadDependencies, declaredRevisionFacts } from "./manifests.js";
import type { HostRuntime } from "./runtime-contract.js";
import { discardStage } from "./staging.js";
import { dropPending, persistStatus } from "./status.js";
import { refreshStorageRequirement } from "./storage.js";
import {
  type Activation,
  CLOSE_LIFECYCLE_WAIT_MS,
  errMsg,
  type InstanceSpec,
  type PreparedReload,
} from "./types.js";

async function tryActivatePendingOne(
  host: HostRuntime,
  name: string,
  a: Activation,
): Promise<"activated" | "pending" | "failed"> {
  const decision = decidePending(host, name, a);
  if (decision.action === "pending") {
    await stillPending(host, a, decision.pending);
    return "pending";
  }
  host.pendingActivations.delete(name);
  dropPending(host, name);
  try {
    await host.activate({ ...a, decision, fatal: false }, host.reloadSetupTimeoutMs());
  } catch (e) {
    if (host.closed) throw e;
    // Runtime retries record failed rather than throwing like boot-time failures.
    host.log.error("approved plugin not loaded", { plugin: name, err: e });
    await host.writeStatus({
      plugin: name,
      version: a.manifest.version,
      sha256: a.sha256,
      source: a.source,
      state: "failed",
      reason: "setup_failed",
      detail: errMsg(e),
    });
  }
  if (host.registry.current(name)) {
    host.log.info("approved plugin loaded", { plugin: name });
    return "activated";
  }
  // Keep failed or config-waiting declarations for the next convergence pass.
  if (!host.pendingActivations.has(name)) host.pendingActivations.set(name, a);
  return "failed";
}

/**
 * Re-reads grants for pending config-declared plugins and activates any that can now load,
 * repeating to a fixed point and cascading to dependents of newly provided capabilities.
 */
export async function activatePendingNow(host: HostRuntime): Promise<string[]> {
  if (host.pendingActivations.size === 0) return [];
  for (const [name, a] of host.pendingActivations) {
    const facts = host.declaredInfo.get(name)?.facts;
    if (facts) a.grant = await admissionOf(host, facts);
  }
  const activated: string[] = [];
  // Track plugins that already failed in this pass so they are not retried until next converge.
  const failedNow = new Set<string>();
  for (let progress = true; progress; ) {
    progress = false;
    for (const [name, a] of [...host.pendingActivations]) {
      if (host.closed) throw new Error("plugin host is closed");
      if (failedNow.has(name)) continue;
      const outcome = await tryActivatePendingOne(host, name, a);
      if (outcome === "activated") {
        activated.push(name);
        progress = true;
      } else if (outcome === "failed") {
        failedNow.add(name);
      }
    }
  }
  if (activated.length > 0) {
    await host.cascade(
      activated.flatMap((n) => host.registry.current(n)?.manifest.provides ?? []),
      host.drainMs(),
      new Set(activated),
    );
  }
  return activated;
}

/**
 * Publish approved policy expectations before doing work that might leave a handler temporarily
 * unavailable. Re-read after activation, which may have persisted new permission approvals.
 */
export function convergeHost(host: HostRuntime, periodic = false): Promise<void> {
  return host.serial(async () => {
    host.assertProfile();
    const retryStatus = [...host.failedStatusWrites.values()];
    const loader = host.installLoader;
    const desired = (await loader?.desired()) ?? [];
    host.assertProfile();
    await host.refreshPolicyExpectations(desired);
    await activatePendingNow(host);
    if (loader) {
      refreshStorageRequirement(host, desired);
      await host.applyInstalls(loader, desired, false);
      if (host.pendingActivations.size > 0) await activatePendingNow(host);
    }
    for (const inst of host.registry.all()) {
      const gate = host.storageGates.get(inst);
      if (gate && (periodic || !gate.ready()))
        await host.prepareStorage(inst, true).catch(() => {});
    }
    for (const status of retryStatus) {
      if (host.failedStatusWrites.get(status.plugin) === status) await persistStatus(host, status);
    }
    await host.refreshPolicyExpectations(desired);
  });
}

export function unloadHost(
  host: HostRuntime,
  plugin: string,
  opts: { drainMs?: number } = {},
): Promise<string[]> {
  host.withdrawDisabledCutover(plugin);
  return host.serial(async () => {
    const drainMs = opts.drainMs ?? host.drainMs();
    const inst = await host.doUnload(plugin, drainMs, null);
    if (!inst) return [];
    return [plugin, ...(await host.cascade(inst.manifest.provides, drainMs))];
  });
}

export async function reloadHost(
  host: HostRuntime,
  plugin: string,
  opts: { drainMs?: number } = {},
): Promise<ExtensionInstance> {
  const drainMs = opts.drainMs ?? host.drainMs();
  const result = await host.serial(async () => {
    const reload = await host.prepareReload(plugin, undefined, true, drainMs);
    if (reload.cutover) return { kind: "staged" as const, reload, cutover: reload.cutover };
    const instance = await host.publishReload(reload, drainMs);
    await host.cascade(instance.manifest.provides, drainMs);
    return { kind: "live" as const, instance };
  });
  if (result.kind === "staged")
    return host.finishWarmReload(result.reload, result.cutover, drainMs);
  return result.instance;
}

/** Deactivates and disposes one instance without cascading; returns undefined if not loaded. */
export async function doUnload(
  host: HostRuntime,
  plugin: string,
  drainMs: number,
  reason: "dependency" | null,
): Promise<ExtensionInstance | undefined> {
  if (host.closed) throw new Error("plugin host is closed");
  host.cancelWarmCutover(plugin);
  const withdrawn = host.withdrawnCutovers.get(plugin);
  host.withdrawnCutovers.delete(plugin);
  const inst = host.registry.deactivate(plugin) ?? withdrawn;
  if (!inst) return undefined;
  host.isolatedAuthority.get(inst)?.abort();
  if (reason === "dependency") host.unloadedForDependency.add(plugin);
  else host.unloadedForDependency.delete(plugin);
  await host.disposeQuietly(inst, drainMs);
  await host.writeStatus({
    plugin,
    version: inst.version,
    sha256: inst.sha256,
    source: inst.source,
    state: "unloaded",
    reason,
    detail: null,
  });
  host.log.info("plugin unloaded", { plugin, generation: inst.generation, reason });
  return inst;
}

/**
 * After a whole-grant or server full-access revocation, a config-declared extension is admitted
 * again by its grant: if no longer served, its generation is unloaded and waits for review.
 */
export function unloadDeclaredUnlessAdmitted(host: HostRuntime, plugin: string): Promise<void> {
  return host.serial(async () => {
    const spec = host.specs.get(plugin);
    const inst = host.registry.current(plugin);
    if (spec?.source !== "config" || !inst) return;
    const facts =
      host.declaredInfo.get(plugin)?.facts ??
      declaredRevisionFacts(spec.manifest, spec.permissions, spec.isolated);
    let grant: AdmissionGrant & { unavailable?: true };
    try {
      grant = await admissionOf(host, facts);
    } catch (err) {
      host.log.warn("reading a config-declared extension's grant failed; it keeps serving", {
        plugin,
        err,
      });
      return;
    }
    if (grant.wouldServe || grant.unavailable) return;
    await host.doUnload(plugin, host.drainMs(), null);
    // Pending activation again: a new review lets the next convergence load it.
    const declared = host.declaredActivations.get(plugin);
    if (declared) host.pendingActivations.set(plugin, { ...declared, fatal: false });
    await host.writeStatus({
      plugin,
      version: inst.version,
      sha256: inst.sha256,
      source: "config",
      state: "pending",
      reason: "approval",
      detail: `Its grant no longer serves it: ${grant.detail ?? grant.status}; review it again`,
    });
  });
}

export async function prepareReload(
  host: HostRuntime,
  plugin: string,
  replacement?: InstanceSpec,
  prewarm = false,
  drainMs?: number,
): Promise<PreparedReload> {
  if (host.closed) throw new Error("plugin host is closed");
  const original = host.specs.get(plugin);
  if (!original) throw new Error(`plugin ${plugin} has never been loaded in this process`);
  const spec = replacement ?? original;
  host.cancelWarmCutover(plugin);
  const admission =
    spec.source === "install"
      ? await host.assertCurrentInstall(spec)
      : await host.assertDeclaredAdmitted(spec);
  assertReloadDependencies(host, spec);
  const cutover =
    prewarm && !spec.isolated?.personalStorage ? await beginWarmCutover(host, spec) : undefined;
  try {
    const instance = await host.setupReplacement(
      spec,
      host.reloadSetupTimeoutMs(),
      admission,
      drainMs,
    );
    if (cutover) cutover.candidate = instance;
    return { instance, spec, original, cutover };
  } catch (err) {
    if (cutover && host.isolatedCutovers.get(plugin) === cutover)
      host.isolatedCutovers.delete(plugin);
    throw err;
  }
}

export async function publishReload(
  host: HostRuntime,
  reload: PreparedReload,
  drainMs: number,
): Promise<ExtensionInstance> {
  const { instance: inst, spec } = reload;
  const plugin = inst.name;
  if (host.closed || host.stopping) {
    await host.disposeQuietly(inst, 0);
    throw new Error("plugin host is closed");
  }
  if (host.storageGates.has(inst)) await host.prepareStorage(inst);
  host.specs.set(plugin, spec);
  host.withdrawnCutovers.delete(plugin);
  host.unloadedForDependency.delete(plugin);
  const old = host.switchGeneration(inst, drainMs);
  await host.writeStatus({
    plugin,
    version: inst.version,
    sha256: inst.sha256,
    source: inst.source,
    state: "loaded",
    reason: null,
    detail: host.checkConfigUi(spec.manifest),
  });
  if (old) await host.disposeQuietly(old, drainMs);
  host.log.info("plugin reloaded", { plugin, generation: inst.generation });
  return inst;
}

/** Active instances in dependency topological order (falling back to registry order). */
function topoOrder(host: HostRuntime): ExtensionInstance[] {
  const all = host.registry.all();
  try {
    const order = resolveExtensions(
      all.map((i) => i.manifest),
      SDK_VERSION,
    ).map((m) => m.name);
    return order.flatMap((n) => {
      const i = host.registry.current(n);
      return i ? [i] : [];
    });
  } catch {
    return all;
  }
}

async function doReload(
  host: HostRuntime,
  plugin: string,
  drainMs: number,
): Promise<ExtensionInstance> {
  return host.publishReload(await host.prepareReload(plugin, undefined, false, drainMs), drainMs);
}

function collectCascadeAffected(
  host: HostRuntime,
  caps: ExtensionPointRef[],
  skip: ReadonlySet<string>,
): string[] {
  const changing = new Set(caps);
  const affected: string[] = [];
  for (const i of topoOrder(host)) {
    const deps = [...(i.manifest.requires ?? []), ...(i.manifest.optional ?? [])];
    if (!deps.some((c) => changing.has(c))) continue;
    if (skip.has(i.name)) continue;
    affected.push(i.name);
    for (const c of i.manifest.provides) changing.add(c);
  }
  return affected;
}

async function restoreDependencyUnloaded(
  host: HostRuntime,
  drainMs: number,
  providedNow: () => Set<ExtensionPointRef>,
): Promise<void> {
  // Restore extensions previously unloaded for missing dependencies once their providers return.
  for (let progress = true; progress; ) {
    progress = false;
    for (const name of [...host.unloadedForDependency]) {
      const spec = host.specs.get(name);
      if (!spec || host.registry.current(name)) {
        host.unloadedForDependency.delete(name);
        continue;
      }
      const available = providedNow();
      if (!(spec.manifest.requires ?? []).every((c) => available.has(c))) continue;
      if (!(await refreshConfigForRestore(host, name, spec))) {
        host.unloadedForDependency.delete(name);
        continue;
      }
      try {
        await doReload(host, name, drainMs);
        progress = true;
      } catch (err) {
        if (host.closed) throw err;
        host.log.error("plugin reload after its dependency came back failed", {
          plugin: name,
          err,
        });
        host.unloadedForDependency.delete(name);
      }
    }
  }
}

/**
 * Cascades provider changes (unload or replacement) in topological order: unloads dependents whose
 * required capability has no remaining provider, reloads the rest once, and restores previously
 * dependency-unloaded extensions whose requirements are now met.
 */
export async function cascadeHost(
  host: HostRuntime,
  caps: ExtensionPointRef[],
  drainMs: number,
  skip: ReadonlySet<string> = new Set(),
): Promise<string[]> {
  const removed: string[] = [];
  const affected = collectCascadeAffected(host, caps, skip);
  const providedNow = () => new Set(host.registry.all().flatMap((i) => [...i.provided.keys()]));
  for (const name of affected) {
    const i = host.registry.current(name);
    if (!i) continue;
    if ((i.manifest.requires ?? []).some((c) => !providedNow().has(c))) {
      if (await host.doUnload(name, drainMs, "dependency")) removed.push(name);
      continue;
    }
    try {
      await doReload(host, name, drainMs);
    } catch (err) {
      if (host.closed) throw err;
      host.log.error("dependent plugin reload failed; it keeps its previous instance", {
        plugin: name,
        err,
      });
    }
  }
  await restoreDependencyUnloaded(host, drainMs, providedNow);
  return removed;
}

/** Disposes an instance, logging any failure without throwing. */
export async function disposeQuietly(
  host: HostRuntime,
  inst: ExtensionInstance,
  drainMs: number,
): Promise<void> {
  if (!host.registry.current(inst.name)) host.silentToolWarnings.delete(inst.name);
  try {
    await inst.dispose({ drainMs, disposeTimeoutMs: host.disposeTimeoutMs() });
  } catch (err) {
    host.log.error("plugin dispose failed", { plugin: inst.name, err });
  }
}

/**
 * Close plugins in reverse load order so dependants stop first. Closing is idempotent and rejects
 * unload and reload. Waits at most `lifecycleWaitMs` for ongoing lifecycle work and retiring
 * instances before forcibly closing setup contexts and remaining instances.
 */
export function serialHost<T>(host: HostRuntime, fn: () => Promise<T>): Promise<T> {
  const guarded = () => {
    if (host.closed) return Promise.reject(new Error("plugin host is closed"));
    return fn();
  };
  const run = host.lifecycle.then(guarded, guarded);
  host.lifecycle = run.catch(() => {});
  return run;
}

export function openHostWorkers(host: HostRuntime): void {
  if (host.closed || host.stopping) return;
  for (const { report } of host.startupReports?.values() ?? []) report();
  delete host.startupReports;
  host.workersOpen = true;
  for (const run of host.pendingWorkers.splice(0)) run();
}

export async function closeHost(
  host: HostRuntime,
  opts: { lifecycleWaitMs?: number } = {},
): Promise<void> {
  host.closed = true;
  host.kernelOwned.abort();
  host.silentToolWarnings.clear();
  host.grantEpoch.stop();
  const demandStopped = host.laneDemand?.stop();
  host.unobserveEpochLag();
  const backend = host.backend;
  backend?.stop();
  await host.epochReader
    .close()
    .catch((err: unknown) => host.log.warn("closing the grant epoch connection failed", { err }));
  host.abort.abort();
  host.revokeIsolatedInvocations({});
  await host.migrating?.catch(() => {});
  const lifecycleWaitMs = opts.lifecycleWaitMs ?? CLOSE_LIFECYCLE_WAIT_MS;
  const preparing = [...host.installStages.keys()].map((name) => discardStage(host, name));
  const staged = [...host.isolatedCutovers.values()].flatMap(({ candidate }) =>
    candidate ? [host.disposeQuietly(candidate, 0)] : [],
  );
  host.withdrawnCutovers.clear();
  await waitWithin(
    Promise.allSettled([host.lifecycle, demandStopped, ...preparing, ...staged]),
    lifecycleWaitMs,
  );
  // Replaced old instances draining in the background: wait up to lifecycleWaitMs, then hurry.
  if (host.retiring.size > 0) {
    await waitWithin(Promise.allSettled([...host.retiring.values()]), lifecycleWaitMs);
    await Promise.allSettled(
      [...host.retiring.keys()].map((old) =>
        old.hurry().catch((err: unknown) => {
          host.log.warn("plugin close failed", { plugin: old.name, err });
        }),
      ),
    );
  }
  const settingUp = host.settingUp;
  host.settingUp = undefined;
  await settingUp?.close().catch((e: unknown) => {
    host.log.error("plugin close failed", { err: e });
  });
  for (const inst of host.registry.all().reverse()) {
    host.registry.deactivate(inst.name);
    try {
      await inst.dispose({
        drainMs: 0,
        waitQueueJobs: true,
        disposeTimeoutMs: host.disposeTimeoutMs(),
      });
      host.log.info("plugin closed", { plugin: inst.name });
    } catch (e) {
      host.log.error("plugin close failed", { plugin: inst.name, err: e });
    }
  }
  await backend?.endSession().catch(() => {
    host.log.warn("Could not confirm the end of the extension sandbox session");
  });
  // Every isolated call has ended: book and flush this replica's last usage increments.
  await host.usageFlusher.stop();
  await host.personalSlots?.endSession();
}
