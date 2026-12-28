import {
  type ConnectorTemplateFile,
  type MarketplaceEntry,
  marketplaceEntryDeprecation,
  type PluginManifest,
} from "@capybara-hq/plugin-sdk";
import semver from "semver";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { ApiError } from "../../errors.js";
import { isExtensionEnabled } from "../../extensions/enabled.js";
import { requiredActions, templatePluginProblem } from "../catalog-content.js";
import { versionUsable } from "../catalog-items.js";
import { DEPENDENCY_DEPTH_LIMIT } from "../org-intent.js";
import { visibleTo } from "../scope.js";
import { maxSatisfying, satisfiesRange } from "../versions.js";
import { dependencyDisabled, unresolved } from "./helpers.js";
import type { PluginInstallHost } from "./host.js";
import type { Component, ResolvedDependency } from "./types.js";

/** The versions of plugin `name` its marketplace (`marketplaceId`) marks deprecated. */
async function deprecatedVersions(
  db: KernelSchemaDb,
  name: string,
  marketplaceId: string | null,
): Promise<Set<string>> {
  if (marketplaceId === null) return new Set();
  const rows = await db
    .selectFrom("marketplace_entries")
    .select(["version", "entry"])
    .where("source_id", "=", marketplaceId)
    .where("name", "=", name)
    .execute();
  return new Set(
    rows
      .filter((r) => marketplaceEntryDeprecation(r.entry as MarketplaceEntry) !== null)
      .map((r) => r.version),
  );
}

/**
 * The dependency `d` resolved against the catalog (ruling P2-17, one version per deployment): the
 * dependency's platform version (`platform_synced_version`), which must satisfy its range; only
 * while it has none yet (its first sync failed), the highest imported version satisfying the range
 * that its marketplace does not deprecate, a stable one before a prerelease (the marketplace
 * folding rule). No such item or version -> `catalog.dependency_unresolved`; the item disabled ->
 * `catalog.dependency_disabled` (the super admin's ban is not bypassed, spec §10).
 */
export async function resolveOne(
  db: KernelSchemaDb,
  d: { name: string; version: string },
): Promise<ResolvedDependency & { manifest: PluginManifest }> {
  const item = await db
    .selectFrom("catalog_items")
    .select([
      "id",
      "disabled",
      "platform_synced_version",
      "marketplace_id",
      "owner_org_id",
      "latest_version",
    ])
    .where("name", "=", d.name)
    .where("deleted_at", "is", null)
    .executeTakeFirst();
  if (!item) {
    throw unresolved(
      d.name,
      d.version,
      "it is not in the platform catalog; ask the super admin to import it",
    );
  }
  if (item.disabled) throw dependencyDisabled(d.name);
  const versions = await db
    .selectFrom("catalog_item_versions")
    .select(["version", "manifest", "imported_at", "applied_at"])
    .where("item_id", "=", item.id)
    .execute();
  let v: (typeof versions)[number] | undefined;
  if (item.platform_synced_version !== null) {
    v = versions.find((x) => x.version === item.platform_synced_version);
    if (!v || !satisfiesRange(v.version, d.version)) {
      throw unresolved(
        d.name,
        d.version,
        `its platform version ${item.platform_synced_version} does not satisfy the range; ask ` +
          "the super admin to update it",
      );
    }
  } else {
    const deprecated = await deprecatedVersions(db, d.name, item.marketplace_id);
    // An org's plugin offers only its applied version: never one pending or rejected (P3-34),
    // also once transferred to the platform (P3-52)
    const candidates = versions
      .filter((x) => versionUsable(x))
      .filter((x) => item.owner_org_id === null || x.version === item.latest_version)
      .filter((x) => !deprecated.has(x.version))
      .map((x) => ({ ...x, importedAt: x.imported_at }));
    v =
      maxSatisfying(
        candidates.filter((x) => semver.prerelease(x.version) === null),
        d.version,
      ) ?? maxSatisfying(candidates, d.version);
  }
  if (!v) {
    throw unresolved(
      d.name,
      d.version,
      "no imported version satisfies the range; ask the super admin to import one",
    );
  }
  return {
    name: d.name,
    range: d.version,
    itemId: item.id,
    version: v.version,
    manifest: v.manifest as PluginManifest,
  };
}

/**
 * Resolves a plugin's dependencies against the catalog: for each one the platform version of the
 * live item with that name, which must satisfy its range (see `resolveOne`). The whole dependency
 * tree is checked: a dependency nothing satisfies -> `catalog.dependency_unresolved`; a disabled
 * one -> `catalog.dependency_disabled`; a cycle (`a` -> `b` -> `a`, by name) or nesting deeper
 * than {@link DEPENDENCY_DEPTH_LIMIT} -> `catalog.dependency_cycle`. Returns the direct
 * dependencies.
 */
export async function resolveDependencies(
  db: KernelSchemaDb,
  manifest: PluginManifest,
): Promise<ResolvedDependency[]> {
  // Explored subtrees by name@version: their height and the names in them (a memo hit whose names
  // meet the current path is a cycle)
  const memo = new Map<string, { height: number; names: Set<string> }>();
  const direct: ResolvedDependency[] = [];
  const tooDeep = () =>
    new ApiError(
      "catalog.dependency_cycle",
      `Plugin dependencies nest more than ${DEPENDENCY_DEPTH_LIMIT} levels deep`,
    );
  const cycle = (path: string[], name: string) =>
    new ApiError(
      "catalog.dependency_cycle",
      `Plugin dependencies form a cycle: ${[...path.slice(path.indexOf(name)), name].join(" -> ")}`,
      [{ cycle: [...path.slice(path.indexOf(name)), name] }],
    );
  const visit = async (
    m: PluginManifest,
    path: string[],
  ): Promise<{ height: number; names: Set<string> }> => {
    let height = 0;
    const names = new Set<string>();
    for (const d of m.dependencies ?? []) {
      if (path.includes(d.name)) throw cycle(path, d.name);
      if (path.length > DEPENDENCY_DEPTH_LIMIT) throw tooDeep();
      const r = await resolveOne(db, d);
      if (path.length === 1) {
        direct.push({ name: r.name, range: r.range, itemId: r.itemId, version: r.version });
      }
      const key = `${r.name}@${r.version}`;
      let sub = memo.get(key);
      if (sub) {
        const hit = path.find((p) => sub?.names.has(p));
        if (hit !== undefined) throw cycle(path, hit);
      } else {
        sub = await visit(r.manifest, [...path, d.name]);
        memo.set(key, sub);
      }
      if (path.length + sub.height > DEPENDENCY_DEPTH_LIMIT) throw tooDeep();
      height = Math.max(height, sub.height + 1);
      names.add(d.name);
      for (const n of sub.names) names.add(n);
    }
    return { height, names };
  };
  await visit(manifest, [manifest.name]);
  return direct;
}

/**
 * The providers of the templates' connector kinds as implied dependencies: a template whose
 * `plugin` is neither this plugin, a declared dependency nor already enabled in the org makes that
 * plugin a dependency (installed first, recorded like a declared one, so an uninstall hands it
 * back). No such plugin offered by the catalog -> `connector.kind_unavailable` naming it, before
 * anything is written.
 */
export async function findImpliedProviders(
  host: PluginInstallHost,
  orgId: string,
  manifest: PluginManifest,
  templates: { id: string; file: ConnectorTemplateFile }[],
  declared: { name: string }[],
): Promise<ResolvedDependency[]> {
  const out: ResolvedDependency[] = [];
  const seen = new Set<string>([manifest.name, ...declared.map((d) => d.name)]);
  for (const ct of templates) {
    const provider = ct.file.template.plugin;
    if (seen.has(provider)) continue;
    seen.add(provider);
    // Not deployed: the not_deployed refusal of the plan's own checks says it
    if (templatePluginProblem(host.templateDeps(), ct.file.template) !== undefined) continue;
    if (await isExtensionEnabled(host.db, orgId, provider)) continue;
    const refuse = (why: string) =>
      new ApiError(
        "connector.kind_unavailable",
        `Connector template ${ct.id} needs the plugin ${provider}, which is not enabled in this organization: ${why}`,
      );
    let dep: ResolvedDependency;
    try {
      const { manifest: _m, ...resolved } = await resolveOne(host.db, {
        name: provider,
        version: ct.file.template.pluginVersion ?? "*",
      });
      dep = resolved;
    } catch (e) {
      if (!(e instanceof ApiError)) throw e;
      throw refuse(
        e.code === "catalog.dependency_unresolved"
          ? `${provider} is deployed but switched off here and the catalog has no entry to switch it on; ask the super admin to enable it`
          : `${provider} is not offered to this organization`,
      );
    }
    // Scope: only a plugin offered to this org may be switched on for it (nothing more is said)
    const item = await host.db
      .selectFrom("catalog_items")
      .select(["scope", "builtin"])
      .where("id", "=", dep.itemId)
      .executeTakeFirstOrThrow();
    const listed = await host.db
      .selectFrom("catalog_item_scope_orgs")
      .select("item_id")
      .where("item_id", "=", dep.itemId)
      .where("org_id", "=", orgId)
      .executeTakeFirst();
    if (!visibleTo({ scope: item.builtin ? "all" : item.scope }, listed !== undefined)) {
      throw refuse(`${provider} is not offered to this organization`);
    }
    if (await host.findLiveDependency(host.db, orgId, dep, false)) {
      throw refuse(`${provider} is installed but switched off in this organization`);
    }
    out.push(dep);
  }
  return out;
}

/**
 * The org's live install of a dependency's item (installing or installed), or undefined. One at a
 * version outside the dependency's range -> `catalog.dependency_unresolved`.
 */
export async function checkLiveDependency(
  host: PluginInstallHost,
  db: KernelSchemaDb,
  orgId: string,
  dep: ResolvedDependency,
): Promise<string | undefined> {
  const live = await host.findLiveDependency(db, orgId, dep, false);
  if (!live) return undefined;
  if (!satisfiesRange(live.version, dep.range)) {
    throw unresolved(
      dep.name,
      dep.range,
      `this organization has version ${live.version} installed; uninstall it to install a matching version`,
    );
  }
  return live.id;
}

/**
 * The org's live (not failed) install of a dependency's item; `lock` takes it FOR SHARE (the
 * caller holds the org row lock).
 */
export async function queryLiveDependency(
  db: KernelSchemaDb,
  orgId: string,
  dep: ResolvedDependency,
  lock: boolean,
): Promise<{ id: string; version: string } | undefined> {
  let q = db
    .selectFrom("plugin_installs")
    .select(["id", "version"])
    .where("org_id", "=", orgId)
    .where("item_id", "=", dep.itemId)
    .where("version", "is not", null);
  if (lock) q = q.forShare();
  const row = await q.executeTakeFirst();
  return row?.version == null ? undefined : { id: row.id, version: row.version };
}

/**
 * Records an install of `dep` as a `plugin` component of the install, checked and written in one
 * transaction under the org row lock.
 */
export async function recordDependencyIn(
  host: PluginInstallHost,
  orgId: string,
  dep: ResolvedDependency,
  record: (c: Component) => Promise<void>,
  child?: string,
): Promise<string | undefined> {
  const t = host.db;
  await host.orgLock.lock(orgId);
  const live = await host.findLiveDependency(t, orgId, dep, true);
  if (child !== undefined) {
    if (live?.id !== child) {
      throw unresolved(
        dep.name,
        dep.range,
        "its install in this organization was removed meanwhile; try again",
      );
    }
    await record({ kind: "plugin", ref: child, created: true, skillVersion: null });
    return child;
  }
  if (!live) return undefined;
  if (!satisfiesRange(live.version, dep.range)) {
    throw unresolved(
      dep.name,
      dep.range,
      `this organization has version ${live.version} installed; uninstall it to install a matching version`,
    );
  }
  await record({ kind: "plugin", ref: live.id, created: false, skillVersion: null });
  return live.id;
}

/**
 * Installs the dependencies an installed plugin's version declares and the org lacks (rule 9),
 * as the kernel (actor null): a platform update can add one.
 */
export async function addMissingDependenciesFlow(
  host: PluginInstallHost,
  orgId: string,
  installId: string,
): Promise<number> {
  const row = await host.db
    .selectFrom("plugin_installs as a")
    .innerJoin("catalog_item_versions as v", (j) =>
      j.onRef("v.item_id", "=", "a.item_id").onRef("v.version", "=", "a.version"),
    )
    .select(["a.item_id", "v.manifest"])
    .where("a.id", "=", installId)
    .where("a.org_id", "=", orgId)
    .executeTakeFirst();
  if (!row) return 0;
  let installed = 0;
  const record = async (c: Component) => {
    await host.db
      .insertInto("plugin_install_components")
      .values({
        install_id: installId,
        kind: c.kind,
        ref: c.ref,
        created: c.created,
        skill_version: null,
      })
      .onConflict((oc) => oc.columns(["install_id", "kind", "ref"]).doNothing())
      .execute();
  };
  for (const dep of await resolveDependencies(host.db, row.manifest as PluginManifest)) {
    if ((await host.recordDependency(orgId, dep, record)) !== undefined) continue;
    const plan = await host.plan(orgId, null, dep.itemId, dep.version, {}, "", row.item_id);
    const child = await host.execute(
      orgId,
      null,
      plan,
      {},
      {
        actions: requiredActions(plan.manifest),
        approvedBy: row.item_id,
        parent: installId,
        via: "scope",
      },
    );
    if (child !== null) {
      await host.recordDependency(orgId, dep, record, child);
      installed += 1;
    }
  }
  return installed;
}
