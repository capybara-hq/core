import { createHash } from "node:crypto";
import {
  EXTENSION_POINTS,
  type ExtensionManifest,
  type PluginManifest,
  parseExtensionPoint,
  parseSkillMd,
  SKILL_ENTRY_FILE,
} from "@capybara-hq/plugin-sdk";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { ApiError } from "../../errors.js";
import type { OrgAction } from "../../orgs/roles.js";
import { packagePath } from "../../packages/tgz.js";
import { type SkillConflict, skillConflicts } from "../../skills/skills.service.js";
import type { StorageService } from "../../storage/storage.service.js";
import type { CreateConnectorInput } from "../../tools/connectors.service.js";
import { isOAuth } from "../../tools/credentials.js";
import { type CatalogVersionFiles, readCatalogFiles, requiredActions } from "../catalog-content.js";
import type { InstallPlan, SkillPlan, UninstallPreview } from "./types.js";

/** The confirm hash of an uninstall preview: sha256 over its sorted JSON (the scheme of `diffHash`). */
export function uninstallPreviewHash(p: UninstallPreview): string {
  const by = <T extends { kind: string; ref: string }>(xs: T[]) =>
    [...xs].sort((a, b) => `${a.kind}:${a.ref}`.localeCompare(`${b.kind}:${b.ref}`));
  return createHash("sha256")
    .update(
      JSON.stringify({
        ...p,
        components: by(p.components),
        kept: by(p.kept),
        agents: [...p.agents]
          .sort((a, b) => a.id.localeCompare(b.id))
          .map((a) => ({ ...a, uses: by(a.uses) })),
      }),
    )
    .digest("hex");
}

/** An install owns setup only when this plan or one of its dependencies applies org resources. */
export function appliesOrgEffects(plan: InstallPlan): boolean {
  return (
    plan.extension !== null ||
    (plan.manifest.connectorTemplates?.length ?? 0) > 0 ||
    plan.dependencies.some(({ plan: child }) => child === null || appliesOrgEffects(child))
  );
}

export const installNotFound = () =>
  new ApiError("plugin.install_not_found", "Plugin install not found");

export const fail = (path: string, message: string) =>
  new ApiError("validation_failed", "Request validation failed", [{ path, message }]);

export const unresolved = (name: string, range: string, why: string) =>
  new ApiError(
    "catalog.dependency_unresolved",
    `Dependency ${name}@${range} cannot be resolved: ${why}`,
    [{ dependency: name, range }],
  );

export const dependencyDisabled = (name: string) =>
  new ApiError(
    "catalog.dependency_disabled",
    `Dependency ${name} is disabled by the super admin, so this plugin cannot be installed`,
    [{ dependency: name }],
  );

export const alreadyInstalled = () =>
  new ApiError(
    "plugin.already_installed",
    "This plugin is already installed in this organization; uninstall it before installing again",
  );

/** A static connector with per-member credentials, created without the creator's own. */
export const personalWithoutCredential = (ci: CreateConnectorInput): boolean =>
  ci.auth.type !== "none" &&
  !isOAuth(ci.auth) &&
  ci.auth.ownership !== "org" &&
  ci.credential === undefined;

/** An authorization-code connector whose client is registered dynamically. */
export const isDcr = (ci: CreateConnectorInput): boolean =>
  ci.auth.type === "oauth_code" && ci.auth.client === "dcr";

/** `e` with its validation paths under `at` (input errors of a template's connector). */
export function under(e: unknown, at: string): unknown {
  if (!(e instanceof ApiError) || e.code !== "validation_failed" || !Array.isArray(e.details)) {
    return e;
  }
  return new ApiError(
    e.code,
    e.message,
    e.details.map((d) =>
      typeof d === "object" && d !== null && typeof (d as { path?: unknown }).path === "string"
        ? { ...d, path: [at, (d as { path: string }).path].filter(Boolean).join(".") }
        : d,
    ),
  );
}

/**
 * The skill names of a catalog version, read from each skill's SKILL.md in storage (the names are
 * not in plugin.json). Used by install planning and the upgrade preview.
 */
export async function catalogSkillNames(
  storage: StorageService,
  row: CatalogVersionFiles,
  manifest: PluginManifest,
): Promise<string[]> {
  const out: string[] = [];
  for (const s of manifest.skills ?? []) {
    const dir = packagePath(s.path);
    const entry = `${dir}/${SKILL_ENTRY_FILE}`;
    const files = await readCatalogFiles(
      storage,
      row.object_prefix,
      row.files.filter((f) => f.path === entry),
      dir,
    );
    const file = files[0];
    const parsed = file
      ? parseSkillMd(new TextDecoder().decode(file.data), { invocationKeys: false })
      : undefined;
    if (!parsed || "errors" in parsed) {
      throw new ApiError("internal", `Stored skill ${dir} has no valid ${SKILL_ENTRY_FILE}`);
    }
    out.push(parsed.name);
  }
  return out;
}

/**
 * The skill conflicts of a plan, depth first in install order (dependencies before the plugin).
 * Exported for the upgrade preview.
 */
export async function planSkillConflicts(
  db: KernelSchemaDb,
  orgId: string,
  plan: SkillPlan,
): Promise<SkillConflict[]> {
  const out: SkillConflict[] = [];
  const seen = new Set<string>();
  /** Skill name -> the plugin of this plan that brings it first. */
  const planned = new Map<string, { itemId: string; name: string; version: string }>();
  const visit = async (p: SkillPlan): Promise<void> => {
    for (const d of p.dependencies) if (d.plan) await visit(d.plan);
    for (const c of await skillConflicts(db, orgId, p.itemId, p.skillNames)) {
      if (!seen.has(c.skill)) out.push(c);
      seen.add(c.skill);
    }
    for (const skill of p.skillNames) {
      const first = planned.get(skill);
      if (first === undefined) planned.set(skill, p);
      else if (first.itemId !== p.itemId && !seen.has(skill)) {
        out.push({ skill, source: { kind: "plugin", name: first.name, version: first.version } });
        seen.add(skill);
      }
    }
  };
  await visit(plan);
  return out;
}

/** The org actions a plan needs: the union over the plugins it installs (spec §10). */
export function planActions(plan: InstallPlan): OrgAction[] {
  const out = new Set<OrgAction>(requiredActions(plan.manifest));
  for (const d of plan.dependencies) {
    if (d.plan) for (const a of planActions(d.plan)) out.add(a);
  }
  return [...out];
}

/**
 * Orders extensions by `requires`: when an org-scoped capability an extension needs is provided by
 * another extension in the set, the provider comes first; a cycle keeps the given order.
 */
export function orderByRequires(set: ExtensionManifest[]): string[] {
  const orgScoped = (ref: string) =>
    EXTENSION_POINTS[parseExtensionPoint(ref).name]?.orgScoped === true;
  const placed: string[] = [];
  const rest = [...set];
  while (rest.length > 0) {
    const idx = rest.findIndex((m) =>
      (m.requires ?? []).filter(orgScoped).every((ref) => {
        const providers = rest.filter(
          (o) => o.name !== m.name && o.provides.includes(ref as never),
        );
        return providers.length === 0;
      }),
    );
    const [next] = rest.splice(idx === -1 ? 0 : idx, 1);
    placed.push((next as ExtensionManifest).name);
  }
  return placed;
}
