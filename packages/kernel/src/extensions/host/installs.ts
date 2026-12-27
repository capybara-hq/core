import { type ExtensionPointRef, extensionPointRefs, SDK_VERSION } from "@capybara-hq/plugin-sdk";
import type { DesiredExtension } from "../installs.js";
import {
  type ExtensionTier,
  GrantReadError,
  isolatedSectionGrant,
  publisherProofMissing,
  withTestAdmission,
} from "../isolated/tier.js";
import {
  ExtensionResolveError,
  electSingleProviders,
  PROVIDER_CONFLICT,
  resolveExtensions,
} from "../resolve.js";
import type { ExtensionSource, PendingReason } from "../sources.js";
import { admissionOf, testAdmission, tierOf } from "./admission.js";
import {
  decidePending,
  importInstalledModule,
  noteLosers,
  prepareInstallCandidate,
} from "./install-candidates.js";
import {
  classifyDesiredInstalls,
  type InstallClassification,
  writeClassifiedStatuses,
} from "./install-classify.js";
import { conflictsOf } from "./manifests.js";
import type { HostRuntime } from "./runtime-contract.js";
import { commitPlacements, dropPending, notePending, noteStatus } from "./status.js";
import {
  type Activation,
  CLOSED_DURING_LOAD,
  errMsg,
  GRANT_UNAVAILABLE,
  type InstallCandidate,
  type InstalledExtensionLoader,
} from "./types.js";

async function collectWantedAndProviders(
  host: HostRuntime,
  desired: DesiredExtension[],
  declared: Map<string, ExtensionSource>,
  losers: Map<string, { extensionPoint: string; winner: string }>,
  tiers: Map<string, ExtensionTier>,
): Promise<{
  wanted: Map<string, DesiredExtension>;
  installProviders: Map<ExtensionPointRef, string[]>;
}> {
  const wanted = new Map<string, DesiredExtension>();
  const installProviders = new Map<ExtensionPointRef, string[]>();
  for (const d of desired) {
    const taken = declared.get(d.name);
    if (taken) {
      if (!host.warnedConflicts.has(d.name)) {
        host.warnedConflicts.add(d.name);
        host.log.warn(
          "plugin is both installed and declared in the extensions config list; using the config plugin",
          { plugin: d.name, installedVersion: d.version },
        );
        // The status row belongs to the winning config plugin; append a conflict note to its detail.
        await noteStatus(
          host,
          d.name,
          `name_conflict: install record ${d.version} (${d.sha256.slice(0, 16)}) ignored; the ${taken} plugin of the same name is used`,
        );
      }
      continue;
    }
    if (losers.has(d.name) || !tiers.has(d.name)) continue;
    wanted.set(d.name, d);
    // Use reviewed static manifest regardless of subsequent load outcome.
    for (const cap of extensionPointRefs(d.section.manifest.provides) as ExtensionPointRef[]) {
      installProviders.set(cap, [...(installProviders.get(cap) ?? []), d.name]);
    }
  }
  host.installProvides = installProviders;
  for (const name of host.unloadedForDependency) {
    if (host.specs.get(name)?.source !== "install" || wanted.has(name)) continue;
    host.unloadedForDependency.delete(name);
    host.specs.delete(name);
  }
  return { wanted, installProviders };
}

async function unloadWithdrawnInstalls(
  host: HostRuntime,
  wanted: Map<string, DesiredExtension>,
  losers: Map<string, { extensionPoint: string; winner: string }>,
  drainMs: number,
  changed: ExtensionPointRef[],
): Promise<void> {
  // Unload withdrawn instances and clear stale serving status.
  for (const inst of [...host.registry.all(), ...host.withdrawnCutovers.values()]) {
    if (inst.source !== "install" || wanted.has(inst.name)) continue;
    const gone = await host.doUnload(inst.name, drainMs, null);
    if (gone) changed.push(...gone.manifest.provides);
  }
  for (const [name, row] of [...host.installRows]) {
    if (wanted.has(name) || losers.has(name) || host.registry.current(name)) continue;
    dropPending(host, name);
    host.prepared.delete(name);
    host.importedManifests.delete(name);
    await host.writeStatus({
      plugin: name,
      version: row.version,
      sha256: row.sha256,
      source: "install",
      state: "unloaded",
      reason: null,
      detail: null,
    });
  }
}

async function verifyInstallBytes(
  host: HostRuntime,
  loader: InstalledExtensionLoader,
  d: DesiredExtension,
  admitted: ExtensionTier | undefined,
): Promise<boolean> {
  if (admitted !== "trusted" && !publisherProofMissing(d)) return true;
  let verified: ExtensionTier = "refused";
  try {
    verified = await tierOf(host, loader, d, true);
  } catch (error) {
    if (error instanceof GrantReadError) {
      await host.writeStatus({
        plugin: d.name,
        version: d.version,
        sha256: d.sha256,
        source: "install",
        state: "pending",
        reason: GRANT_UNAVAILABLE,
        detail: "The revision's grant could not be read; retried at the next convergence",
      });
      return false;
    }
    // Refusal below reports the failed integrity check without logging verifier internals.
  }
  if (verified === admitted) return true;
  const detail = "The extension package did not match its verified integrity";
  await host.reportAdmissionRefusal(
    d.name,
    d.sha256,
    detail,
    "Check publisher verification and reimport the verified package.",
  );
  await host.writeStatus({
    plugin: d.name,
    version: d.version,
    sha256: d.sha256,
    source: "install",
    state: "failed",
    reason: "sha_mismatch",
    detail,
  });
  return false;
}

async function prepareWantedCandidates(
  host: HostRuntime,
  loader: InstalledExtensionLoader,
  wanted: Map<string, DesiredExtension>,
  state: InstallClassification,
  drainMs: number,
  changed: ExtensionPointRef[],
): Promise<InstallCandidate[]> {
  const candidates: InstallCandidate[] = [];
  for (const d of wanted.values()) {
    if (host.closed) throw new Error(CLOSED_DURING_LOAD);
    const tier = state.tiers.get(d.name);
    const current = host.registry.current(d.name);
    if (
      current &&
      (host.executionTier.get(d.name) !== tier ||
        (d.personalStorage &&
          state.grantsBySha &&
          current.personalStorageGeneration !== state.grantsBySha.get(d.sha256)?.generation))
    ) {
      const removed = await host.doUnload(d.name, drainMs, null);
      if (removed) changed.push(...removed.manifest.provides);
    } else if (current?.sha256 === d.sha256) {
      continue;
    }
    if (state.awaitingGrant.has(d.name)) {
      await host.writeStatus({
        plugin: d.name,
        version: d.version,
        sha256: d.sha256,
        source: "install",
        state: "pending",
        reason: "approval",
        detail: "The revision has no live grant yet; it is placed once a review grants it",
      });
      continue;
    }
    const admitted = state.admittedTiers.get(d.name) ?? tier;
    if (!(await verifyInstallBytes(host, loader, d, admitted))) continue;
    const c = await prepareInstallCandidate(host, loader, d);
    if (c) candidates.push(c);
  }
  return candidates;
}

async function resolveInstallCandidates(
  host: HostRuntime,
  candidates: InstallCandidate[],
  installProviders: Map<ExtensionPointRef, string[]>,
): Promise<{
  accepted: InstallCandidate[];
  base: () => ReturnType<typeof host.registry.manifests>;
}> {
  // Resolve dependencies together with the serving extensions: a replaced old instance still
  // counts as a provider until its replacement is accepted; candidates that fail to resolve are
  // retried until no new one can be added.
  const accepted: InstallCandidate[] = [];
  const base = () => {
    const replaced = new Set(accepted.map((a) => a.d.name));
    return host.registry
      .all()
      .filter((i) => !replaced.has(i.name))
      .map((i) => i.manifest);
  };
  const tryResolve = (c: InstallCandidate) =>
    resolveExtensions(
      [
        ...base().filter((m) => m.name !== c.d.name),
        ...accepted.map((a) => a.manifest),
        c.manifest,
      ],
      SDK_VERSION,
    );
  let remaining = candidates;
  for (let progress = true; progress && remaining.length > 0; ) {
    progress = false;
    const next: InstallCandidate[] = [];
    for (const c of remaining) {
      try {
        tryResolve(c);
        accepted.push(c);
        progress = true;
      } catch {
        next.push(c);
      }
    }
    remaining = next;
  }
  for (const c of remaining) {
    let detail = "cannot resolve the plugin's dependencies";
    let conflict = false;
    try {
      tryResolve(c);
    } catch (e) {
      detail = errMsg(e);
      conflict = e instanceof ExtensionResolveError && e.code === PROVIDER_CONFLICT;
    }
    const reason: PendingReason = conflict ? "conflict" : "dependency";
    notePending(host, {
      plugin: c.d.name,
      version: c.d.version,
      reason,
      blockedBy: (c.manifest.requires ?? []).map((extensionPoint) => ({
        extensionPoint,
        providers: (installProviders.get(extensionPoint) ?? []).filter((n) => n !== c.d.name),
      })),
      ...(conflict && {
        conflicts: conflictsOf(c.manifest, [...base(), ...accepted.map((a) => a.manifest)]),
      }),
    });
    await host.writeStatus({
      plugin: c.d.name,
      version: c.d.version,
      sha256: c.d.sha256,
      source: "install",
      state: "pending",
      reason,
      detail,
    });
  }
  return { accepted, base };
}

async function activateResolvedInstalls(args: {
  host: HostRuntime;
  loader: InstalledExtensionLoader;
  accepted: InstallCandidate[];
  base: () => ReturnType<HostRuntime["registry"]["manifests"]>;
  state: InstallClassification;
  installProviders: Map<ExtensionPointRef, string[]>;
  startup: boolean;
  changed: ExtensionPointRef[];
}): Promise<Set<string>> {
  const { host, loader, accepted, base, state, installProviders, startup, changed } = args;
  for (const c of accepted) host.sources.set(c.d.name, { source: "install", sha256: c.d.sha256 });
  // Process in topological order: permission gate -> config -> migration -> setup -> activate.
  const order = resolveExtensions([...base(), ...accepted.map((a) => a.manifest)], SDK_VERSION);
  const byName = new Map(accepted.map((c) => [c.d.name, c]));
  const activated = new Set<string>();
  for (const m of order) {
    const c = byName.get(m.name);
    if (!c) continue;
    if (host.closed) throw new Error(CLOSED_DURING_LOAD);
    if (host.autoApprove) await host.autoGrantInstall(m.name);
    const grant = await admissionOf(
      host,
      {
        revision: { plugin: c.d.name, version: c.d.version, sha512: c.d.sha512 },
        set: c.set,
        section: c.d.section,
        required: c.d.required,
      },
      { catalogItemId: c.d.catalogItemId },
      c.d.sha256,
    );
    if (grant.unavailable) {
      await host.writeStatus({
        plugin: c.d.name,
        version: c.d.version,
        sha256: c.d.sha256,
        source: "install",
        state: "pending",
        reason: GRANT_UNAVAILABLE,
        detail: grant.detail ?? null,
      });
      continue;
    }
    host.assertProfile();
    const isolated = state.tiers.get(m.name) === "isolated";
    const personalStorage =
      c.d.personalStorage &&
      state.placements.find(
        (p) => p.plugin === m.name && p.generation === grant.lease?.state.generation,
      )?.personalStorage;
    if (c.d.personalStorage && (!isolated || !personalStorage)) continue;
    const a: Activation = {
      manifest: c.manifest,
      ...(isolated && {
        isolated: {
          root: c.root,
          personalStorage,
          section: c.d.section,
          grant: withTestAdmission(
            isolatedSectionGrant(c.d, state.grantsBySha?.get(c.d.sha256)),
            testAdmission(host, c.d.name),
          ),
        },
      }),
      source: "install",
      optionalBootstrap: c.d.source === "bootstrap" && !c.d.required,
      sha256: c.d.sha256,
      entryUrl: c.entryUrl,
      migrationsDir: c.migrationsDir,
      set: c.set,
      decision: { plugin: m.name, action: "load" },
      grant,
      fatal: false,
      migrate: () => loader.migrate(c.d, c.migrationsDir, host.abort.signal),
      ...(!isolated && { importModule: () => importInstalledModule(host, c) }),
    };
    a.decision = decidePending(host, m.name, a, installProviders);
    const old = host.registry.current(m.name);
    // Installs are untrusted: setup is bounded at startup too (I3) so a hung setup never blocks boot.
    const inst = await host.activate(a, host.reloadSetupTimeoutMs(), startup);
    if (inst) {
      host.executionTier.set(m.name, isolated ? "isolated" : "trusted");
      activated.add(m.name);
      changed.push(...inst.manifest.provides, ...(old?.manifest.provides ?? []));
    }
  }
  return activated;
}

/**
 * Reconciles enabled installs from PostgreSQL at startup and during convergence. Removes
 * withdrawn revisions, verifies the tier, and prepares replacements in dependency order.
 */
export async function applyInstalls(
  host: HostRuntime,
  loader: InstalledExtensionLoader,
  desired: DesiredExtension[],
  startup: boolean,
  electAmong: DesiredExtension[] = desired,
): Promise<Map<ExtensionPointRef, string[]>> {
  const declared = host.declared();
  const state = await classifyDesiredInstalls(host, loader, electAmong, declared);
  // Single-provider election: decided from PG alone so every replica picks the same winner.
  host.assertProfile();
  const { losers } = electSingleProviders(electAmong.filter((d) => state.tiers.has(d.name)));
  const { wanted, installProviders } = await collectWantedAndProviders(
    host,
    desired,
    declared,
    losers,
    state.tiers,
  );
  const drainMs = host.drainMs();
  const changed: ExtensionPointRef[] = [];
  await unloadWithdrawnInstalls(host, wanted, losers, drainMs, changed);
  await writeClassifiedStatuses(host, desired, state);
  const candidates = await prepareWantedCandidates(host, loader, wanted, state, drainMs, changed);
  const { accepted, base } = await resolveInstallCandidates(host, candidates, installProviders);
  if (accepted.length === 0) {
    await noteLosers(host, desired, losers);
    if (!startup && changed.length > 0) await host.cascade(changed, drainMs);
    commitPlacements(host);
    return installProviders;
  }
  const activated = await activateResolvedInstalls({
    host,
    loader,
    accepted,
    base,
    state,
    installProviders,
    startup,
    changed,
  });
  await noteLosers(host, desired, losers);
  if (!startup && changed.length > 0) await host.cascade(changed, drainMs, activated);
  commitPlacements(host);
  return installProviders;
}
