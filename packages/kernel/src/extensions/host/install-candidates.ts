import { resolve as resolvePath } from "node:path";
import {
  type ExtensionManifest,
  type ExtensionPointRef,
  OBJECT_STORE_EXTENSION_POINT,
} from "@capybara-hq/plugin-sdk";
import { packagePath } from "../../packages/tgz.js";
import {
  type AdmissionGrant,
  type ApprovalDecision,
  type PendingExtension,
  planAdmission,
  SERVING,
} from "../admission.js";
import { arkDeploymentSchema } from "../ark-discovery.js";
import { ExtensionBlobIntegrityError } from "../blobs.js";
import type { DesiredExtension } from "../installs.js";
import { importExtensionModule, ManifestMismatchError, matchesSection } from "../instance.js";
import { permissionSetOfSection, readMigrationSql } from "../package.js";
import type { PermissionSet } from "../permission-set.js";
import { providerConflictMessage } from "../resolve.js";
import { PackageShaMismatchError, packageRootOf } from "../sync.js";
import { assertSecretsReachable, manifestOfSection } from "./manifests.js";
import type { HostRuntime } from "./runtime-contract.js";
import { notePending } from "./status.js";
import {
  type Activation,
  errMsg,
  type InstallCandidate,
  type InstalledExtensionLoader,
  type InstallFailureReason,
  pendingReasonOf,
} from "./types.js";

/**
 * When loading in topological order at startup, if a permission-admitted plugin's `requires` has
 * no active provider yet (e.g. provider is pending config), mark it pending (dependency) so
 * `converge` loads it once the provider activates.
 */
export function blockedByUnloaded(
  host: HostRuntime,
  manifest: ExtensionManifest,
  decision: ApprovalDecision,
): ApprovalDecision {
  if (decision.action === "pending") return decision;
  const provided = new Set(host.registry.all().flatMap((i) => [...i.provided.keys()]));
  const missing = (manifest.requires ?? []).filter((c) => !provided.has(c));
  if (
    manifest.permissions?.storage &&
    !provided.has(OBJECT_STORE_EXTENSION_POINT) &&
    !missing.includes(OBJECT_STORE_EXTENSION_POINT)
  )
    missing.push(OBJECT_STORE_EXTENSION_POINT);
  if (missing.length === 0) return decision;
  return {
    plugin: manifest.name,
    action: "pending",
    pending: {
      plugin: manifest.name,
      version: manifest.version,
      reason: "dependency",
      blockedBy: missing.map((extensionPoint) => ({
        extensionPoint,
        providers: [...host.pendingActivations.values()]
          .filter((p) => p.manifest.provides.includes(extensionPoint))
          .map((p) => p.manifest.name),
      })),
    },
  };
}

/**
 * The admission of a pending extension now: its own grant, running extensions keeping theirs, and
 * any required extension point without a running provider leaving it pending (dependency).
 */
export function decidePending(
  host: HostRuntime,
  name: string,
  a: Activation,
  providers: Map<ExtensionPointRef, string[]> = host.installProvides,
): ApprovalDecision {
  const loaded = host.registry.all().filter((i) => i.name !== name);
  const grants = new Map<string, AdmissionGrant>([
    ...loaded.map((i) => [i.name, SERVING] as const),
    [name, a.grant] as const,
  ]);
  const decision = planAdmission([...loaded.map((i) => i.manifest), a.manifest], grants).find(
    (d) => d.plugin === name,
  ) as ApprovalDecision;
  if (decision.action === "pending") return decision;
  const provided = new Set(loaded.flatMap((i) => [...i.provided.keys()]));
  const missing = (a.manifest.requires ?? []).filter((c) => !provided.has(c));
  if (missing.length === 0) return decision;
  return {
    plugin: name,
    action: "pending",
    pending: {
      plugin: name,
      version: a.manifest.version,
      reason: "dependency",
      blockedBy: missing.map((extensionPoint) => ({
        extensionPoint,
        providers: [
          ...new Set([
            ...[...host.pendingActivations.values()]
              .filter((p) => p.manifest.provides.includes(extensionPoint))
              .map((p) => p.manifest.name),
            ...(providers.get(extensionPoint) ?? []).filter((n) => n !== name),
          ]),
        ],
      })),
    },
  };
}

/**
 * A pending plugin that still cannot load: when its reason changed (approved, now only blocked by
 * a dependency) its pending entry and replica status are updated.
 */
export async function stillPending(
  host: HostRuntime,
  a: Activation,
  p: PendingExtension,
): Promise<void> {
  const at = host.pendingPlugins.findIndex((x) => x.plugin === p.plugin);
  const before = at >= 0 ? host.pendingPlugins[at] : undefined;
  if (at >= 0) host.pendingPlugins[at] = p;
  else host.pendingPlugins.push(p);
  if (before?.reason === p.reason && before.status === p.status) return;
  const reason = pendingReasonOf(p);
  await host.writeStatus({
    plugin: p.plugin,
    version: a.manifest.version,
    sha256: a.sha256,
    source: a.source,
    state: "pending",
    reason,
    detail: p.detail ?? null,
  });
}

/** Marks the losers of the single-provider election pending / conflict, naming the winner. */
export async function noteLosers(
  host: HostRuntime,
  desired: DesiredExtension[],
  losers: Map<string, { extensionPoint: string; winner: string }>,
): Promise<void> {
  for (const d of desired) {
    const lost = losers.get(d.name);
    if (!lost) continue;
    const unloaded = host.registry.current(lost.winner) === undefined;
    notePending(host, {
      plugin: d.name,
      version: d.version,
      reason: "conflict",
      conflicts: [{ extensionPoint: lost.extensionPoint, providers: [lost.winner] }],
    });
    await host.writeStatus({
      plugin: d.name,
      version: d.version,
      sha256: d.sha256,
      source: "install",
      state: "pending",
      reason: "conflict",
      detail: providerConflictMessage(
        lost.extensionPoint,
        [lost.winner, d.name],
        unloaded ? lost.winner : undefined,
      ),
    });
  }
}

/**
 * Prepares the load candidate of an install record: sync locally and compute the permission set
 * from the reviewed static manifest and migration SQL without importing the module. Cached by sha.
 */
export async function prepareInstallCandidate(
  host: HostRuntime,
  loader: InstalledExtensionLoader,
  d: DesiredExtension,
): Promise<InstallCandidate | undefined> {
  const hit = host.prepared.get(d.name);
  if (hit && hit.d.sha256 === d.sha256) return { ...hit, d };
  host.prepared.delete(d.name);
  // Package changed: invalidate the imported real manifest from the previous package.
  if (host.importedManifests.get(d.name)?.sha256 !== d.sha256)
    host.importedManifests.delete(d.name);
  const fail = async (reason: InstallFailureReason, e: unknown): Promise<undefined> => {
    host.logFailure(d.name, d.sha256, reason, e, { version: d.version });
    await host.writeStatus({
      plugin: d.name,
      version: d.version,
      sha256: d.sha256,
      source: "install",
      state: "failed",
      reason,
      detail: errMsg(e),
    });
    return undefined;
  };
  let url: string;
  let root: string;
  let set: PermissionSet;
  try {
    url = await loader.sync(d);
    root = packageRootOf(url, packagePath(d.section.entry));
    // Permissions are computed from SQL checked against the verified package bytes.
    const reviewed = d.section.migrations === undefined ? undefined : await loader.packageFiles(d);
    set = permissionSetOfSection(d.section, await readMigrationSql(root, d.section, reviewed));
  } catch (e) {
    const mismatch =
      e instanceof ExtensionBlobIntegrityError || e instanceof PackageShaMismatchError;
    return fail(mismatch ? "sha_mismatch" : "sync_failed", e);
  }
  const migrations = d.section.migrations;
  const c: InstallCandidate = {
    d,
    manifest: manifestOfSection(d.section.manifest),
    set,
    entryUrl: url,
    root,
    migrationsDir:
      migrations === undefined ? undefined : resolvePath(root, packagePath(migrations)),
  };
  host.prepared.set(d.name, c);
  return c;
}

/**
 * Imports the real module of an install record after the permission gate passes and verifies
 * secret reachability and static manifest parity within `reloadSetupTimeoutSeconds`.
 */
export async function importInstalledModule(
  host: HostRuntime,
  c: InstallCandidate,
): Promise<ExtensionManifest> {
  const ms = host.reloadSetupTimeoutMs();
  let timer: NodeJS.Timeout | undefined;
  const importing = importExtensionModule(c.entryUrl, c.d.name, c.root);
  importing.catch(() => {});
  const manifest = await Promise.race([
    importing,
    new Promise<never>((_, reject) => {
      timer = setTimeout(
        () =>
          reject(
            new Error(
              `plugin ${c.d.name}: importing its module did not finish within ${Math.round(ms / 1000)}s (extensionHost.reloadSetupTimeoutSeconds); its top-level code may never finish`,
            ),
          ),
        ms,
      );
    }),
  ]).finally(() => clearTimeout(timer));
  assertSecretsReachable(manifest);
  if (!matchesSection(manifest, c.d.name, c.d.section.manifest)) {
    throw new ManifestMismatchError(c.d.name, manifest.name);
  }
  // Never pass raw management credentials to an imported refinement or transform.
  const reviewed = c.d.section.manifest.permissions?.arkDiscovery
    ? {
        ...manifest,
        config: {
          ...manifest.config,
          deployment: arkDeploymentSchema(manifest, c.d.section.configSchemas?.deployment),
        },
      }
    : manifest;
  host.importedManifests.set(c.d.name, { sha256: c.d.sha256, manifest: reviewed });
  return reviewed;
}
