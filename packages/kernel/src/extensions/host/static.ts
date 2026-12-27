import { join, resolve as resolvePath } from "node:path";
import { SDK_VERSION } from "@capybara-hq/plugin-sdk";
import type { ExtensionDbConnection, ExtensionDbIdentity } from "../../db/extension-db.js";
import { kernelDb } from "../../db/kernel-schema.js";
import { createDb } from "../../db/pool.js";
import {
  KERNEL_FIXTURE_TRUST,
  type KernelFixtureTrust,
  type KernelIsolationTestSeams,
} from "../../lifecycle/tokens.js";
import { packagePath } from "../../packages/tgz.js";
import {
  type AdmissionGrant,
  admissionGrantOf,
  type PendingExtension,
  planAdmission,
} from "../admission.js";
import { autoGrantRefusal } from "../auto-grant.js";
import { assertIsolatedBootSection } from "../isolated/admission.js";
import { testAdmissionFor, testIsolatedPointsFor } from "../isolation-test-seam.js";
import { declaredDisplayName } from "../package.js";
import type { PermissionSet } from "../permission-set.js";
import { resolveExtensions } from "../resolve.js";
import { revisionDecision } from "../revision-approvals.js";
import { readLiveGrant } from "../revision-grants.js";
import {
  assertSecretsReachable,
  declaredRevisionFacts,
  importEntries,
  isolatedManifestOf,
  migratePlugin,
  migrationsDirOf,
  permissionSets,
} from "./manifests.js";
import { type InspectedExtension, isLoginNotReady } from "./types.js";

export type MigrateOnlyOptions = KernelFixtureTrust &
  KernelIsolationTestSeams & {
    dbUrl: string;
    extensionIdentity: ExtensionDbIdentity;
    resolveFrom?: string;
    connectTimeoutMs?: number;
    migrationTimeoutMs?: number;
    packageCacheDir?: string;
    maxPackageBytes?: number;
    /** `extensionHost.isolation` is configured (the host profile the realms are decided for). */
    isolationConfigured?: boolean;
    onPending?: (pending: PendingExtension[]) => void;
    /**
     * Extensions whose login is not ready yet, not migrated here; the host migrates each once
     * the reconcile made its login ready.
     */
    onLoginPending?: (plugins: string[]) => void;
  };

/**
 * Only resolves extensions and runs migrations in dependency order: no deployment config check, no
 * setup, no Redis (for `capybara migrate`). Like `load()` it checks secret markers first
 * (`assertSecretsReachable`); if any extension has a problem, none is migrated.
 * Returns every extension that declares migrations, with the files applied this time.
 */
export async function migrateOnlyExtensions(
  specifiers: string[],
  opts: MigrateOnlyOptions,
): Promise<{ plugin: string; schema: string; applied: string[] }[]> {
  const from = resolvePath(opts.resolveFrom ?? process.cwd());
  const entries = await importEntries(
    specifiers,
    from,
    opts[KERNEL_FIXTURE_TRUST] !== undefined,
    opts.maxPackageBytes,
    opts.packageCacheDir ?? join(from, ".capybara", "plugins"),
  );
  const dirs = new Map(entries.map((e) => [e.manifest.name, e.dir]));
  const isolation = new Map(
    entries.flatMap((e) => (e.isolated ? [[e.manifest.name, e.isolated] as const] : [])),
  );
  const ordered = resolveExtensions(
    entries.map((e) => e.manifest),
    SDK_VERSION,
  );
  for (const manifest of ordered) assertSecretsReachable(manifest);
  const identity = opts.extensionIdentity;
  if (!ordered.length) return [];
  const sets = await permissionSets(ordered, dirs, isolation);
  const raw = createDb(opts.dbUrl, 1, () => {}, { connectTimeoutMs: opts.connectTimeoutMs });
  const host = opts.isolationConfigured ? "available" : "not_configured";
  const grants = new Map<string, AdmissionGrant>();
  try {
    for (const manifest of ordered) {
      const facts = declaredRevisionFacts(
        manifest,
        sets.get(manifest.name) as PermissionSet,
        isolation.get(manifest.name),
      );
      const own = await readLiveGrant(kernelDb(raw), {
        ...facts.revision,
        sha512: facts.revision.sha512 as string,
      });
      grants.set(
        manifest.name,
        admissionGrantOf(
          revisionDecision(
            facts,
            { own },
            host,
            autoGrantRefusal(),
            testIsolatedPointsFor(opts, facts.revision),
          ),
        ),
      );
    }
    const decisions = planAdmission(ordered, grants);
    const pending = decisions.flatMap((d) => (d.action === "pending" ? [d.pending] : []));
    if (pending.length > 0) opts.onPending?.(pending);
    const skip = new Set(pending.map((p) => p.plugin));
    const toMigrate = ordered.filter((m) => !skip.has(m.name));
    const out: { plugin: string; schema: string; applied: string[] }[] = [];
    const waiting: string[] = [];
    for (const manifest of toMigrate) {
      const name = manifest.name;
      let target: ExtensionDbConnection;
      try {
        target = await identity.resolve(name);
      } catch (error) {
        // the start gate's rule: no migration before the login is ready, never another login
        if (!isLoginNotReady(error)) throw error;
        waiting.push(name);
        continue;
      }
      const source = isolation.get(name);
      if (source) {
        assertIsolatedBootSection(source.section, testAdmissionFor(opts, name));
      }
      const r = await migratePlugin(
        kernelDb(raw),
        target,
        source ? isolatedManifestOf(source.section) : manifest,
        source?.section.migrations
          ? join(source.root, packagePath(source.section.migrations))
          : migrationsDirOf(manifest, dirs.get(name) as string),
        opts.connectTimeoutMs,
        source ? AbortSignal.timeout(opts.migrationTimeoutMs ?? 300_000) : undefined,
        source,
      );
      if (r) out.push({ plugin: manifest.name, ...r });
    }
    if (waiting.length > 0) opts.onLoginPending?.(waiting);
    return out;
  } finally {
    await raw.destroy();
  }
}

/** Reads configured package identities for bootstrap without starting extension code. */
export async function declaredExtensionNames(
  specifiers: string[],
  opts: KernelFixtureTrust & { resolveFrom?: string; maxPackageBytes?: number } = {},
): Promise<Set<string>> {
  const entries = await importEntries(
    specifiers,
    resolvePath(opts.resolveFrom ?? process.cwd()),
    opts[KERNEL_FIXTURE_TRUST] !== undefined,
    opts.maxPackageBytes,
  );
  return new Set(entries.map((e) => e.manifest.name));
}

/**
 * Imports, validates, and topologically sorts extensions, computing each permission set without
 * migrating, calling setup, or connecting to PostgreSQL or Redis (for `capybara extensions review /
 * approve`). Returns extensions in dependency topological order.
 */
export async function inspectExtensions(
  specifiers: string[],
  opts: KernelFixtureTrust & { resolveFrom?: string; maxPackageBytes?: number } = {},
): Promise<InspectedExtension[]> {
  const from = resolvePath(opts.resolveFrom ?? process.cwd());
  const entries = await importEntries(
    specifiers,
    from,
    opts[KERNEL_FIXTURE_TRUST] !== undefined,
    opts.maxPackageBytes,
  );
  const dirs = new Map(entries.map((e) => [e.manifest.name, e.dir]));
  const isolation = new Map(
    entries.flatMap((e) => (e.isolated ? [[e.manifest.name, e.isolated] as const] : [])),
  );
  const ordered = resolveExtensions(
    entries.map((e) => e.manifest),
    SDK_VERSION,
  );
  for (const manifest of ordered) assertSecretsReachable(manifest);
  const sets = await permissionSets(ordered, dirs, isolation);
  const out: InspectedExtension[] = [];
  for (const manifest of ordered) {
    const dir = dirs.get(manifest.name) as string;
    const source = isolation.get(manifest.name);
    let inspected = manifest;
    if (source) {
      try {
        inspected = isolatedManifestOf(source.section);
      } catch {
        // The static permission review remains available for an inadmissible config schema.
      }
    }
    out.push({
      source: "config",
      ...(source && { isolated: true }),
      manifest: inspected,
      dir,
      permissions: sets.get(manifest.name) as PermissionSet,
      facts: declaredRevisionFacts(manifest, sets.get(manifest.name) as PermissionSet, source),
      displayName: source
        ? (source.displayName ?? null)
        : ((await declaredDisplayName(dir, manifest.name)).displayName ?? null),
    });
  }
  return out;
}
