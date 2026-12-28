import { createHash } from "node:crypto";
import type { PluginManifest } from "@capybara-hq/plugin-sdk";
import type { ExpressionBuilder } from "kysely";
import semver from "semver";
import type { ExtensionDbIdentity } from "../../db/extension-db.js";
import type { KernelDatabase, KernelSchemaDb } from "../../db/kernel-schema.js";
import { ApiError } from "../../errors.js";
import { unrunMigrations } from "../../extensions/migrate-lock.js";
import { ExtensionPackageError } from "../../extensions/package.js";
import { assertCustomAllowed } from "../../identity/settings.js";
import { privateEndpointReview } from "../../net/private-endpoints.js";
import { packagePath } from "../../packages/tgz.js";
import type { SkillPackageFile } from "../../skills/package.js";
import { canonicalJson } from "../../tools/canonical-json.js";
import { type PluginContents, PluginPackageError, themeApiError } from "../plugin-package.js";
import type { ExtensionState, PluginImportHost } from "./host.js";
import {
  type ImportOwner,
  LICENSE_FILES,
  LICENSE_TEXT_MAX_BYTES,
  type PluginReview,
  type PluginReviewExtension,
} from "./types.js";

export const notFound = () =>
  new ApiError(
    "plugin.staging_not_found",
    "This plugin import was not found or has expired (staged imports are kept for 24 hours); prepare it again",
  );

export const invalid = (problems: string[]) =>
  new ApiError(
    "catalog.invalid_manifest",
    `Invalid plugin package: ${problems[0] ?? "unknown problem"}`,
    problems.slice(0, 50),
  );

export const reviewStale = (review: { name: string; version: string }) =>
  new ApiError(
    "plugin.review_stale",
    `The review of plugin ${review.name} ${review.version} is out of date (it changed, or its extension on this deployment changed since it was prepared); review it again`,
  );

export const mismatch = (what: string) =>
  new ApiError(
    "marketplace.package_mismatch",
    `The downloaded package does not match the marketplace entry: ${what}`,
  );

/**
 * The API error of a plugin package that cannot be read in a catalog path: undeclared client code
 * -> `client.undeclared`; a failing theme (themes spec §5) -> `theme.invalid` (details `[{ theme, errors }]`) or `theme.unreadable` (details
 * `[{ theme, issues }]`, the failing pairs); anything else -> `catalog.invalid_manifest` (issues as
 * details).
 */
export function catalogPackageError(e: PluginPackageError | ExtensionPackageError): ApiError {
  if (e.code === "client.undeclared") return new ApiError("client.undeclared", e.message);
  if (e.code === "theme.invalid" || e.code === "theme.unreadable") {
    return themeApiError(e as PluginPackageError);
  }
  return invalid(e.issues);
}

/** Runs a package read, mapping its errors with {@link catalogPackageError}. */
export async function readingPackage<T>(f: () => Promise<T>): Promise<T> {
  try {
    return await f();
  } catch (e) {
    if (e instanceof PluginPackageError || e instanceof ExtensionPackageError) {
      throw catalogPackageError(e);
    }
    throw e;
  }
}

export const fileOf = (path: string, data: Uint8Array): SkillPackageFile => ({
  path,
  size: data.byteLength,
  sha256: createHash("sha256").update(data).digest("hex"),
  data,
});

/**
 * The review with its extension's private endpoint aliases as the live config sees them now
 * (#1536): display only, never hashed or stored. `keys` are the revision's canonical permission
 * keys; without them (a stored review) its display rows and the keys lacking purposes.
 */
export function withPrivateEndpointsOf(
  host: PluginImportHost,
  review: PluginReview,
  keys?: readonly string[],
): PluginReview {
  const extension = review.extension;
  if (extension === undefined) return review;
  const display = extension.revision?.display;
  const all =
    keys ?? (display ? [...display.rows.map((row) => row.key), ...display.missingPurposes] : []);
  return {
    ...review,
    extension: {
      ...extension,
      privateEndpoints: privateEndpointReview(
        extension.name,
        all,
        host.config.get().net.privateEndpoints ?? {},
      ),
    },
  };
}

/**
 * plugin.json as stored on the version: skills and connector templates listed explicitly (what was
 * scanned when the manifest omitted them).
 */
export function normalizedManifest(pkg: PluginContents): PluginManifest {
  const { agents: _, themes: __, automations: ___, ...manifest } = pkg.manifest;
  return {
    ...manifest,
    skills: pkg.skills.map((s) => ({ path: `./${s.dir}` })),
    connectorTemplates: pkg.connectorTemplates.map((t) => ({ path: `./${t.path}` })),
    // listed only when there are any, so the stored manifests of other plugins stay as they were
    ...(pkg.agentTemplates.length > 0 && {
      agents: pkg.agentTemplates.map((a) => ({ path: `./${a.path}` })),
    }),
    ...(pkg.themes.length > 0 && { themes: pkg.themes.map((t) => ({ path: `./${t.path}` })) }),
    ...(pkg.automationTemplates.length > 0 && {
      automations: pkg.automationTemplates.map((a) => ({ path: `./${a.path}` })),
    }),
  };
}

/** package.json `name`, or null without one (a git plugin; never the string "undefined"). */
export function packageNameOf(pkg: PluginContents): string | null {
  const name = pkg.packageJson.name;
  return typeof name === "string" ? name : null;
}

/** The extension's deployment state -> action and current version. */
export function actionOf(
  s: ExtensionState,
  sha256: string,
  version: string,
): Pick<
  PluginReviewExtension,
  "action" | "deployed" | "currentVersion" | "currentSha256" | "olderThanDeployed"
> {
  if (s.kind === "installed") {
    // A version below the deployed one is recorded in the catalog only: an import never
    // downgrades the deployment (ruling H)
    const older =
      s.sha256 !== sha256 &&
      semver.valid(version) !== null &&
      semver.valid(s.version) !== null &&
      semver.lt(version, s.version);
    return {
      action: s.sha256 === sha256 || older ? "keep" : "upgrade",
      deployed: true,
      currentVersion: s.version,
      currentSha256: s.sha256,
      ...(older && { olderThanDeployed: true as const }),
    };
  }
  return { action: "install", deployed: false, currentVersion: null, currentSha256: null };
}

/**
 * The review digest (first 32 hex of a sha256): name, version and content digest, the extension (sha256, action,
 * current version / package, its own review digest), every template field, each skill's name / path
 * / file count, the dependency resolution, the sha256 of every stored file, the format, the
 * translation report's items, the sha256 of the license text and the two review flags
 * (`claudeManifestIgnored`, `licenseTruncated`), the agent templates when there are any and the
 * themes when there are any.
 * Exported for tests. `repository` is display only.
 */
export function pluginReviewHash(
  r: Pick<
    PluginReview,
    | "name"
    | "version"
    | "contentDigest"
    | "extension"
    | "connectorTemplates"
    | "agentTemplates"
    | "themes"
    | "automationTemplates"
    | "skills"
    | "dependencies"
    | "source"
    | "format"
    | "translation"
    | "licenseText"
    | "claudeManifestIgnored"
    | "licenseTruncated"
  >,
  files: { path: string; sha256: string }[],
): string {
  const e = r.extension;
  const lic = r.licenseText;
  // canonicalJson, not JSON.stringify: the review is stored as jsonb, which reorders object keys,
  // so a template's auth / endpoint object would hash differently at confirm (plugin.review_stale
  // on every import of a plugin whose connector template has a non-trivial auth block).
  const canonical = canonicalJson([
    ...(r.source.detail && "registry" in r.source.detail && r.source.detail.publisherProof
      ? [r.source]
      : []),
    r.name,
    r.version,
    r.contentDigest,
    e
      ? [
          e.name,
          e.sha256,
          e.action,
          e.currentVersion,
          e.currentSha256,
          e.reviewHash,
          e.revision?.hash ?? null,
        ]
      : null,
    r.connectorTemplates.map((t) => [
      t.id,
      t.plugin,
      t.connector,
      t.endpoint,
      t.auth,
      t.editableEndpoint,
    ]),
    r.skills.map((s) => [s.name, s.path, s.files]),
    r.dependencies.map((d) => [d.name, d.range, d.resolved]),
    [...files].sort((a, b) => a.path.localeCompare(b.path)).map((f) => [f.path, f.sha256]),
    // phase B: the format, the translation report (in report order) and the license text
    r.format,
    r.translation?.items.map((i) => [i.group, i.component, i.name, i.path, i.code, i.detail]) ??
      null,
    lic !== undefined ? createHash("sha256").update(lic).digest("hex") : null,
    r.claudeManifestIgnored === true,
    r.licenseTruncated === true,
    // phase C: agent templates, only when there are any (earlier digests stay the same)
    ...((r.agentTemplates ?? []).length > 0
      ? [(r.agentTemplates ?? []).map((a) => [a.path, canonicalJson(a)])]
      : []),
    // themes, only when there are any, tagged (never read as agent templates)
    ...((r.themes ?? []).length > 0
      ? [{ themes: (r.themes ?? []).map((t) => [t.id, canonicalJson(t)]) }]
      : []),
    // automation templates, only when there are any, tagged
    ...((r.automationTemplates ?? []).length > 0
      ? [{ automations: (r.automationTemplates ?? []).map((a) => [a.path, a.hash]) }]
      : []),
  ]);
  return createHash("sha256").update(canonical).digest("hex").slice(0, 32);
}

/**
 * A connector template's icon (package path `icon`) as a `data:` URL for its review, null without
 * one. The package reader checked it is an svg or png within the size limit.
 */
export function reviewIcon(
  icon: string | undefined,
  files: ReadonlyMap<string, Uint8Array>,
): string | null {
  if (icon === undefined) return null;
  const data = files.get(packagePath(icon));
  if (data === undefined) return null;
  const type = /\.png$/i.test(icon) ? "image/png" : "image/svg+xml";
  return `data:${type};base64,${Buffer.from(data).toString("base64")}`;
}

/**
 * A version change that is a downgrade (the imported version below the installed one) whose
 * version has migrations not run on this deployment -> `extension.downgrade_unsupported` (the same
 * rule as `ExtensionAdminOps.install`: extension migrations are expand-only, a downgrade can only go
 * back to a version whose migrations have all run).
 */
export async function assertDowngradable(
  p: Pick<PluginReviewExtension, "name" | "action" | "version" | "currentVersion">,
  migrationSql: { file: string; sql: string }[],
  identity: ExtensionDbIdentity,
  connectTimeoutMs?: number,
): Promise<void> {
  if (p.action !== "upgrade" || p.currentVersion === null) return;
  if (!semver.valid(p.currentVersion) || !semver.lt(p.version, p.currentVersion)) return;
  const unrun = await unrunMigrations(
    p.name,
    migrationSql,
    () => identity.resolve(p.name),
    connectTimeoutMs,
  );
  if (unrun.length > 0) {
    throw new ApiError(
      "extension.downgrade_unsupported",
      `The plugin's extension ${p.name} ${p.version} is older than the installed ${p.currentVersion}, and that version has migrations that were never run here (${unrun.join(", ")}); extension migrations only expand, so this downgrade is not possible`,
      unrun.map((file) => ({ file })),
    );
  }
}

/** The root license text (spec §8.4; any plugin): the first of {@link LICENSE_FILES}, UTF-8. */
export function licenseOf(files: ReadonlyMap<string, Uint8Array>): {
  text?: string;
  truncated: boolean;
} {
  for (const f of LICENSE_FILES) {
    const data = files.get(f);
    if (data === undefined) continue;
    if (data.byteLength > LICENSE_TEXT_MAX_BYTES) return { truncated: true };
    try {
      return { text: new TextDecoder("utf-8", { fatal: true }).decode(data), truncated: false };
    } catch {
      return { truncated: true };
    }
  }
  return { truncated: false };
}

/**
 * The staging rows a route may see (P3-8): the platform's (`org_id` null) without an owner, else
 * the owner org's.
 */
export function ownStaging(owner: ImportOwner | undefined) {
  return (eb: ExpressionBuilder<KernelDatabase, "plugin_import_staging">) =>
    owner === undefined ? eb("org_id", "is", null) : eb("org_id", "=", owner.orgId);
}

/**
 * An org upload's custom deny, by content (ruling P3-15'): skills or agent templates ->
 * `customSkills`, connector templates -> `customConnectors`; each `deny` -> 403
 * `catalog.custom_disabled`. A package carrying neither passes; themes are covered by neither
 * switch (themes spec §6), so a themes-only upload passes.
 */
export async function assertCustomContent(
  db: KernelSchemaDb,
  content: {
    skills: readonly unknown[];
    agentTemplates: readonly unknown[];
    templates: readonly unknown[];
  },
): Promise<void> {
  if (content.skills.length > 0 || content.agentTemplates.length > 0) {
    await assertCustomAllowed(db, "customSkills");
  }
  if (content.templates.length > 0) await assertCustomAllowed(db, "customConnectors");
}
