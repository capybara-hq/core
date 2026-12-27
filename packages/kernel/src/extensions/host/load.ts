import { join } from "node:path";
import {
  type ExtensionManifest,
  type ExtensionPointRef,
  OBJECT_STORE_EXTENSION_POINT,
  SDK_VERSION,
} from "@capybara-hq/plugin-sdk";
import { kernelDb } from "../../db/kernel-schema.js";
import { KERNEL_FIXTURE_TRUST } from "../../lifecycle/tokens.js";
import { packagePath } from "../../packages/tgz.js";
import {
  type AdmissionGrant,
  type ApprovalDecision,
  planAdmission,
  SERVING,
} from "../admission.js";
import type { DesiredExtension } from "../installs.js";
import { assertIsolatedBootSection } from "../isolated/admission.js";
import { loadStorageFirst } from "../isolated/storage-readiness.js";
import { testAdmissionFor } from "../isolation-test-seam.js";
import { declaredDisplayName } from "../package.js";
import type { PermissionSet } from "../permission-set.js";
import { STORAGE_PLUGIN } from "../personal-storage.js";
import { electSingleProviders, resolveExtensions } from "../resolve.js";
import { pinSourceFixture } from "../source-fixture-grant.js";
import type { ExtensionSource } from "../sources.js";
import { fixtureTrust } from "./admission.js";
import { blockedByUnloaded } from "./install-candidates.js";
import {
  assertSecretsReachable,
  declaredRevisionFacts,
  importEntries,
  migrationsDirOf,
  packageNameOf,
  permissionSets,
  requiredStoreOf,
  splitDeferred,
  storageCandidates,
  storagePrerequisites,
} from "./manifests.js";
import type { HostRuntime } from "./runtime-contract.js";
import { getSandboxBackend } from "./runtime-init.js";
import { isBrokeredStorage, trackInstalledStore } from "./storage.js";
import {
  type Activation,
  CLOSED_DURING_LOAD,
  competingStoreRefusal,
  type ExtensionLoadPlan,
  errMsg,
  type HostAdmission,
  type ImportedEntry,
} from "./types.js";

/**
 * Records each config-declared extension's display name from its plugin directory's plugin.json
 * (spec §2.2); an invalid plugin.json only warns (no display name).
 */
export async function noteDisplayNames(host: HostRuntime, entries: ImportedEntry[]): Promise<void> {
  for (const e of entries) {
    const { displayName, problem } = await declaredDisplayName(e.dir, e.manifest.name);
    if (displayName) host.declaredDisplayNames.set(e.manifest.name, displayName);
    if (problem !== undefined) {
      host.log.warn("plugin.json of a config-declared extension is invalid; no display name", {
        plugin: e.manifest.name,
        problem,
      });
    }
  }
}

/**
 * Config-declared extensions also take their name (I4, an addition to Ruling P3): the name is
 * inserted into `extension_name_owners` with its npm package name (left alone when present).
 */
export async function claimNames(host: HostRuntime, entries: ImportedEntry[]): Promise<void> {
  const rows: { name: string; package_name: string }[] = [];
  for (const e of entries) {
    const pkg = e.isolated?.npmName ?? (await packageNameOf(e.dir));
    if (pkg === undefined) {
      host.log.warn("plugin module has no package.json name; its plugin name is not claimed", {
        plugin: e.manifest.name,
      });
      continue;
    }
    rows.push({ name: e.manifest.name, package_name: pkg });
  }
  if (rows.length === 0) return;
  try {
    const kdb = kernelDb(host.deps.db);
    await kdb
      .insertInto("extension_name_owners")
      .values(rows)
      .onConflict((oc) => oc.column("name").doNothing())
      .execute();
    const owners = await kdb
      .selectFrom("extension_name_owners")
      .select(["name", "package_name"])
      .where(
        "name",
        "in",
        rows.map((r) => r.name),
      )
      .execute();
    for (const o of owners) {
      const mine = rows.find((r) => r.name === o.name);
      if (mine && mine.package_name !== o.package_name) {
        host.log.warn(
          "plugin name is owned by a different npm package; the data, secrets and approval kept under this name came from that package",
          { plugin: o.name, owner: o.package_name, package: mine.package_name },
        );
      }
    }
  } catch (err) {
    host.log.warn("cannot record plugin name owners", { err });
  }
}

/** Records the config-declared plugins' manifests and permission sets (not the installs). */
export function noteDeclared(
  host: HostRuntime,
  manifests: ExtensionManifest[],
  sets: Map<string, PermissionSet>,
): void {
  for (const m of manifests) {
    const source = host.sourceOf(m.name);
    if (source !== "config") continue;
    const set = sets.get(m.name) as PermissionSet;
    host.declaredInfo.set(m.name, {
      source,
      manifest: m,
      set,
      facts: declaredRevisionFacts(m, set, host.declaredIsolation.get(m.name)),
    });
  }
}

function declaredMigrationDirectory(
  host: HostRuntime,
  manifest: ExtensionManifest,
  dirs: Map<string, string>,
): string | undefined {
  const source = host.declaredIsolation.get(manifest.name);
  if (source) {
    return source.section.migrations
      ? join(source.root, packagePath(source.section.migrations))
      : undefined;
  }
  return migrationsDirOf(manifest, dirs.get(manifest.name) as string);
}

async function initPersonalStorageAndIsolation(host: HostRuntime): Promise<void> {
  const cfg = host.config.get();
  if (cfg.extensionHost.personalStorage) {
    const role = cfg.roles[0];
    if (
      !host.profile ||
      !cfg.deployment.id ||
      !role ||
      cfg.roles.length !== 1 ||
      cfg.extensionHost.isolation ||
      fixtureTrust(host)
    )
      throw new Error("Personal storage requires one identified role and a deployment lease");
    host.personalSlots = host.createPersonalSlots(cfg.deployment.id, role, host.profile);
    host.personalSlots.watchControl(() => {
      const inst = host.registry.current(STORAGE_PLUGIN);
      if (inst?.personalStorage) host.storageGates.get(inst)?.lost();
    });
  }
  const isolation = cfg.extensionHost.isolation;
  if (!isolation) return;
  await getSandboxBackend(host, isolation)
    .sweep()
    .catch(() => {
      host.log.error("Could not sweep exited isolated extension sandboxes");
    });
  // Before any install is placed: an unprobed supervisor counts as failing.
  await host.probeIsolation().catch((err: unknown) => {
    host.log.error("Could not probe the isolation supervisor", { err });
  });
}

async function importConfiguredEntries(
  host: HostRuntime,
  specifiers: string[],
): Promise<ImportedEntry[]> {
  const entries = await importEntries(
    specifiers,
    host.resolveFrom,
    host.options[KERNEL_FIXTURE_TRUST] !== undefined,
    host.config.get().packages.maxBytes,
    host.config.get().extensionHost.dir,
  );
  for (const entry of entries) {
    entry.manifest = pinSourceFixture(host.options, entry, "config");
    const { manifest, isolated } = entry;
    if (!isolated) continue;
    const test = testAdmissionFor(host.options, manifest.name);
    try {
      // The device realm of host services is checked at activation, from the live grant.
      assertIsolatedBootSection(isolated.section, test);
    } catch (cause) {
      await host.reportAdmissionRefusal(
        manifest.name,
        isolated.digest,
        errMsg(cause),
        "Install a revision that declares supported isolated capabilities and configuration.",
      );
      throw new Error(`Configured extension ${manifest.name} was refused: ${errMsg(cause)}`, {
        cause,
      });
    }
    host.declaredIsolation.set(
      manifest.name,
      test === undefined ? isolated : { ...isolated, grant: test },
    );
  }
  return entries;
}

async function electStartupStorage(
  host: HostRuntime,
  entries: ImportedEntry[],
  deferred: ExtensionManifest[],
  desired: DesiredExtension[] | undefined,
  dirs: Map<string, string>,
): Promise<{
  declaredStore: ImportedEntry | undefined;
  candidates: DesiredExtension[];
  provider: DesiredExtension | undefined;
}> {
  if (
    host.personalSlots &&
    (!desired?.some((d) => d.name === STORAGE_PLUGIN && d.personalStorage) ||
      dirs.has(STORAGE_PLUGIN))
  )
    throw new Error("Missing exclusive personal storage installation");
  const inventory = (desired ?? []).filter((d) => !dirs.has(d.name));
  const candidates = storageCandidates(inventory);
  const declaredStore = entries.find((e) =>
    e.manifest.provides.includes(OBJECT_STORE_EXTENSION_POINT),
  );
  // A config-declared store never runs beside (or in place of) the required one.
  const requiredStore = requiredStoreOf(desired ?? []);
  if (declaredStore && requiredStore && !fixtureTrust(host)) {
    const name = declaredStore.manifest.name;
    const detail = `${competingStoreRefusal(name, requiredStore.name)}; remove ${name} from the extensions list`;
    if (declaredStore.isolated)
      await host.reportAdmissionRefusal(
        name,
        declaredStore.isolated.digest,
        detail,
        `Remove ${name} from the extensions list.`,
      );
    throw new Error(`Configured extension ${name} was refused: ${detail}`);
  }
  const owner = electSingleProviders(candidates).owners.get(OBJECT_STORE_EXTENSION_POINT);
  const provider = declaredStore ? undefined : inventory.find((d) => d.name === owner);
  if (declaredStore?.isolated) {
    if (declaredStore.manifest.permissions?.storage || deferred.includes(declaredStore.manifest))
      throw new Error("Object storage bootstrap dependency cycle");
    host.requiredStorage = {
      name: declaredStore.manifest.name,
      sha256: declaredStore.isolated.digest ?? null,
      mayBeNew: !inventory.some((d) => d.blobStore === "object"),
    };
  } else trackInstalledStore(host, provider, inventory);
  return { declaredStore, candidates, provider };
}

/**
 * Resolves and loads config-declared extensions that were deferred because their `requires` can
 * only be satisfied by install records.
 */
async function loadDeferred(
  host: HostRuntime,
  deferred: ExtensionManifest[],
  dirs: Map<string, string>,
  urls: Map<string, string>,
  installProviders: Map<ExtensionPointRef, string[]>,
): Promise<void> {
  if (host.closed) throw new Error(CLOSED_DURING_LOAD);
  const loaded = host.registry.all();
  const { ready, deferred: blocked } = splitDeferred(
    [...loaded.map((i) => i.manifest), ...deferred],
    new Set(deferred.map((m) => m.name)),
  );
  const deferredSets = await permissionSets(deferred, dirs, host.declaredIsolation);
  host.noteDeclared(deferred, deferredSets);
  const sets = new Map([...loaded.map((i) => [i.name, i.permissions] as const), ...deferredSets]);
  const grants = await host.declaredAdmission(deferred, deferredSets);
  const blockedProvides = new Set(blocked.flatMap((m) => m.provides));
  const readyProvides = new Set(ready.flatMap((m) => m.provides));
  for (const m of blocked) {
    const missing = (m.requires ?? []).filter((c) => !readyProvides.has(c));
    if (missing.some((c) => !installProviders.has(c) && !blockedProvides.has(c))) {
      // No provider at all: throw as before (resolveExtensions names extension and point).
      resolveExtensions([...loaded.map((i) => i.manifest), ...deferred], SDK_VERSION);
    }
  }
  for (const m of blocked) {
    const blockedBy = (m.requires ?? [])
      .filter((c) => !readyProvides.has(c))
      .map((extensionPoint) => ({
        extensionPoint,
        providers: [
          ...(installProviders.get(extensionPoint) ?? []),
          ...blocked.filter((b) => b.provides.includes(extensionPoint)).map((b) => b.name),
        ],
      }));
    await host.activate({
      manifest: m,
      source: "config",
      isolated: host.declaredIsolation.get(m.name),
      sha256: host.declaredIsolation.get(m.name)?.digest ?? null,
      entryUrl: urls.get(m.name) as string,
      migrationsDir: declaredMigrationDirectory(host, m, dirs),
      set: sets.get(m.name) as PermissionSet,
      decision: {
        plugin: m.name,
        action: "pending",
        pending: { plugin: m.name, version: m.version, reason: "dependency", blockedBy },
      },
      grant: grants.get(m.name) as HostAdmission,
      fatal: true,
    });
  }
  const loadable = deferred.filter((m) => !blocked.includes(m));
  if (loadable.length === 0) return;
  const all = resolveExtensions([...loaded.map((i) => i.manifest), ...loadable], SDK_VERSION);
  // Running extensions keep their admission.
  const allGrants = new Map<string, AdmissionGrant>([
    ...loaded.map((i) => [i.name, SERVING] as const),
    ...grants,
  ]);
  const decisions = new Map(planAdmission(all, allGrants).map((d) => [d.plugin, d]));
  const names = new Set(loadable.map((m) => m.name));
  for (const manifest of all) {
    if (!names.has(manifest.name)) continue;
    await host.activate({
      manifest,
      source: "config",
      isolated: host.declaredIsolation.get(manifest.name),
      sha256: host.declaredIsolation.get(manifest.name)?.digest ?? null,
      entryUrl: urls.get(manifest.name) as string,
      migrationsDir: declaredMigrationDirectory(host, manifest, dirs),
      set: sets.get(manifest.name) as PermissionSet,
      decision: blockedByUnloaded(host, manifest, decisions.get(manifest.name) as ApprovalDecision),
      grant: grants.get(manifest.name) as HostAdmission,
      fatal: true,
    });
  }
}

export async function loadHost(
  host: HostRuntime,
  plan: string[] | ExtensionLoadPlan,
): Promise<void> {
  if (host.closed) throw new Error(CLOSED_DURING_LOAD);
  if (host.didLoad) throw new Error("plugin host already loaded; load() may be called once");
  host.didLoad = true;
  const p: ExtensionLoadPlan = Array.isArray(plan) ? { config: plan } : plan;
  host.installLoader = p.installs;
  host.assertProfile();
  await initPersonalStorageAndIsolation(host);
  const entries = await importConfiguredEntries(host, p.config ?? []);
  await host.claimNames(entries);
  await host.noteDisplayNames(entries);
  const dirs = new Map(entries.map((e) => [e.manifest.name, e.dir]));
  const urls = new Map(entries.map((e) => [e.manifest.name, e.url]));
  // Defer config-declared plugins whose `requires` can only be satisfied by install records.
  const { ready, deferred } = p.installs
    ? splitDeferred(
        entries.map((e) => e.manifest),
        new Set(entries.map((e) => e.manifest.name)),
      )
    : { ready: entries.map((e) => e.manifest), deferred: [] };
  const desired = await p.installs?.desired().catch((cause: unknown) => {
    throw new Error("Extension policy inventory is unavailable during startup", { cause });
  });
  host.assertProfile();
  const { declaredStore, candidates, provider } = await electStartupStorage(
    host,
    entries,
    deferred,
    desired,
    dirs,
  );
  const ordered = resolveExtensions(ready, SDK_VERSION);
  for (const e of entries)
    host.sources.set(e.manifest.name, { source: "config", sha256: e.isolated?.digest ?? null });
  host.registry.declare(entries.map((e) => e.manifest.name));
  for (const e of entries) assertSecretsReachable(e.manifest);
  const sets = await permissionSets(ordered, dirs, host.declaredIsolation);
  host.noteDeclared(ordered, sets);
  if (host.autoApprove) {
    host.log.warn(
      "extensionPermissions.autoApprove is ON: plugin revisions are granted automatically without review; never enable this in production",
    );
  }
  const grants = await host.declaredAdmission(ordered, sets);
  const decisions = new Map(planAdmission(ordered, grants).map((d) => [d.plugin, d]));
  for (const manifest of ordered) {
    if (
      declaredStore &&
      manifest !== declaredStore.manifest &&
      (manifest.permissions?.storage || manifest.requires?.includes(OBJECT_STORE_EXTENSION_POINT))
    )
      host.assertStorageReady();
    const activation: Activation = {
      manifest,
      source: host.sourceOf(manifest.name) as ExtensionSource,
      isolated: host.declaredIsolation.get(manifest.name),
      sha256: host.declaredIsolation.get(manifest.name)?.digest ?? null,
      entryUrl: urls.get(manifest.name) as string,
      migrationsDir: declaredMigrationDirectory(host, manifest, dirs),
      set: sets.get(manifest.name) as PermissionSet,
      decision: blockedByUnloaded(host, manifest, decisions.get(manifest.name) as ApprovalDecision),
      grant: grants.get(manifest.name) as HostAdmission,
      fatal: true,
    };
    await host.activate(activation, undefined, manifest === declaredStore?.manifest);
  }
  if (declaredStore) host.assertStorageReady();
  let installProviders = new Map<ExtensionPointRef, string[]>();
  if (p.installs && desired) {
    const loader = p.installs;
    const early =
      provider && isBrokeredStorage(host, provider)
        ? storagePrerequisites(provider, candidates, ready)
        : [];
    installProviders = await loadStorageFirst(
      desired,
      early,
      (pass) => host.applyInstalls(loader, pass, true, desired),
      () => host.assertStorageReady(),
    );
  }
  if (deferred.length > 0) {
    await loadDeferred(host, deferred, dirs, urls, installProviders);
  }
  await host.refreshPolicyExpectations(desired ?? []);
  const orphans = Object.keys(host.extensionConfig).filter((k) => !host.sources.has(k));
  if (orphans.length > 0) {
    host.log.warn("extensionConfig has keys for extensions that are not loaded", {
      keys: orphans,
    });
  }
}
