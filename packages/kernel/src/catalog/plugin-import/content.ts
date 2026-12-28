import {
  type ConnectorTemplateSpec,
  type PluginManifest,
  parseSkillMd,
  SDK_VERSION,
  SKILL_ENTRY_FILE,
} from "@capybara-hq/plugin-sdk";
import { CLAUDE_MCP_CONNECTOR } from "../../claude-code/mcp.js";
import type { CheckedClientFile } from "../../client/client-files.js";
import { ApiError } from "../../errors.js";
import {
  approvedInstallKeys,
  approvedRouteResponses,
} from "../../extensions/approved-permissions.js";
import {
  type ExtensionPackage,
  permissionSetOfPackage,
  readExtensionPackage,
  reviewPackageClient,
} from "../../extensions/package.js";
import { diffGrantedPermissions } from "../../extensions/permission-diff.js";
import {
  reviewHash as extensionReviewHash,
  migrationWarnings,
  permissionGroups,
  permissionKeyItems,
} from "../../extensions/permission-view.js";
import { checkSkillFiles, SkillArchiveError, type SkillPackageFile } from "../../skills/package.js";
import { endpointCredentialIssues } from "../../tools/endpoint.js";
import { findConnectorIn } from "../catalog-content.js";
import { displayFilePaths } from "../catalog-files.js";
import { templateProblems } from "../catalog-items.js";
import { packageOwner, usableBy } from "../ownership.js";
import type { PluginContents } from "../plugin-package.js";
import { templateDescriptionText } from "../template-description.js";
import { maxSatisfying, satisfiesRange } from "../versions.js";
import {
  actionOf,
  fileOf,
  invalid,
  mismatch,
  packageNameOf,
  readingPackage,
  reviewIcon,
} from "./helpers.js";
import type { CheckedContent, ExtensionState, PluginImportHost } from "./host.js";
import type {
  ImportOwner,
  PluginPrepareExpect,
  PluginReview,
  PluginReviewAgentConnector,
  PluginReviewAgentTemplate,
  PluginReviewExtension,
  PluginReviewTemplate,
  PluginReviewTheme,
  PluginSourceFormat,
} from "./types.js";

/** npm / marketplace imports: the package must be the one that was asked for. */
export function checkExpectedCore(
  pkg: PluginContents,
  expect: PluginPrepareExpect | undefined,
  format: PluginSourceFormat = "capybara",
): void {
  const packageName = packageNameOf(pkg);
  if (expect?.packageName !== undefined && packageName !== expect.packageName) {
    throw invalid([
      `package.json name "${packageName}" does not match the requested npm package ${expect.packageName}`,
    ]);
  }
  const e = expect?.marketplace;
  if (!e) return;
  if (e.packageName !== undefined && packageName !== e.packageName) {
    throw mismatch(`package.json name is "${packageName}", the entry says ${e.packageName}`);
  }
  if (pkg.manifest.name !== e.name) {
    throw mismatch(`the plugin is named "${pkg.manifest.name}", the entry says ${e.name}`);
  }
  // Claude Code's rule: plugin.json's version wins over the entry's (spec §5.3 order)
  if (e.version !== null && format === "capybara" && pkg.manifest.version !== e.version) {
    throw mismatch(`the plugin's version is ${pkg.manifest.version}, the entry says ${e.version}`);
  }
}

/** A config-declared extension's name cannot be taken by an imported plugin. */
export function assertNotDeclaredCore(host: PluginImportHost, name: string): void {
  const declared = host.registry.declared().get(name);
  if (declared === "config") {
    throw new ApiError(
      "extension.config_declared",
      `Extension ${name} is declared in the startup config (extensions); remove it there before importing a plugin with this name`,
    );
  }
}

function checkPluginSkills(
  pkg: PluginContents,
  format: PluginSourceFormat,
  keepObject: (path: string) => void,
  problems: string[],
): PluginReview["skills"] {
  const skills: PluginReview["skills"] = [];
  for (const s of pkg.skills) {
    const files = s.files.map((f) => fileOf(f, pkg.files.get(`${s.dir}/${f}`) as Uint8Array));
    try {
      // A translated Claude Code plugin keeps its SKILL.md files as written: their invocation
      // keys are read leniently (the translation report lists the ones ignored)
      const invocationKeys = format !== "claude-code";
      const r = checkSkillFiles(files, { invocationKeys });
      const md = parseSkillMd(
        new TextDecoder().decode(pkg.files.get(`${s.dir}/${SKILL_ENTRY_FILE}`)),
        { invocationKeys },
      );
      skills.push({
        name: r.name,
        description: r.description,
        body: "errors" in md ? "" : md.body,
        path: `./${s.dir}`,
        files: files.length,
      });
      for (const f of s.files) keepObject(`${s.dir}/${f}`);
    } catch (e) {
      if (!(e instanceof SkillArchiveError)) throw e;
      for (const p of e.problems) problems.push(`${s.dir}: ${p}`);
    }
  }
  return skills;
}

function checkPluginTemplates(
  host: PluginImportHost,
  pkg: PluginContents,
  format: PluginSourceFormat,
  local: ReadonlySet<string>,
  keepObject: (path: string) => void,
  templatePaths: Map<string, string>,
  notLoaded: string[],
  problems: string[],
): PluginReviewTemplate[] {
  return pkg.connectorTemplates.map((c) => {
    const t: ConnectorTemplateSpec = c.file.template;
    const at = `${c.path}: template`;
    // The result depends on which connectors the replica serving this request has loaded right
    // now: it is the import-time gate, not the last word (an org install checks again against the
    // connector of the moment)
    const loaded = findConnectorIn(host.registry, t.plugin, t.connector);
    if (loaded) {
      problems.push(...templateProblems(loaded, t, at));
      const v = host.registry.manifests().find((x) => x.name === t.plugin)?.version;
      if (t.pluginVersion !== undefined && v !== undefined && !satisfiesRange(v, t.pluginVersion)) {
        problems.push(
          `${at}.pluginVersion: extension ${t.plugin} is loaded at version ${v}, which does not satisfy ${t.pluginVersion}`,
        );
      }
    } else if (
      local.has(t.plugin) ||
      !host.connectorsLoaded ||
      (format === "claude-code" && t.plugin === CLAUDE_MCP_CONNECTOR.plugin)
    ) {
      // The connector comes with this plugin or a dependency (or this process loads no
      // connectors, or a translated Claude template targets connector-mcp, which may not be
      // loaded: Decisions 2): static checks only now
      for (const leak of endpointCredentialIssues(t.endpoint)) {
        problems.push(`${at}.${leak.path}: ${leak.message}`);
      }
      if (format === "claude-code") notLoaded.push(c.id);
    } else {
      problems.push(
        `${at}.connector: extension ${t.plugin} providing connector "${t.connector}" is not loaded in this deployment and is neither this plugin's extension nor a dependency`,
      );
    }
    keepObject(c.path);
    templatePaths.set(c.id, c.path);
    return {
      id: c.id,
      displayName: c.file.displayName,
      ...templateDescriptionText(c.file.description),
      plugin: t.plugin,
      connector: t.connector,
      endpoint: t.endpoint,
      auth: t.auth as unknown as Record<string, unknown>,
      editableEndpoint: t.editableEndpoint ?? [],
      endpointChecked: loaded !== undefined,
      icon: reviewIcon(c.file.icon, pkg.files),
    };
  });
}

function collectAgentTemplates(
  pkg: PluginContents,
  keepObject: (path: string) => void,
): PluginReviewAgentTemplate[] {
  return pkg.agentTemplates.map((a) => {
    keepObject(a.path);
    const { name, description, instructions, model, connectors, ...rest } = a.template;
    return {
      name,
      path: a.path,
      description,
      instructions,
      model: model ?? "inherit",
      ...rest,
      connectors: (connectors ?? []).map(
        (c): PluginReviewAgentConnector =>
          "template" in c
            ? { template: c.template }
            : {
                needs: {
                  label: c.needs.label,
                  endpoint: c.needs.endpoint,
                  protocol: c.needs.protocol,
                },
              },
      ),
    };
  });
}

function collectThemes(
  pkg: PluginContents,
  keepObject: (path: string) => void,
  stored: Map<string, SkillPackageFile>,
  objectPaths: Set<string>,
): PluginReviewTheme[] {
  // Themes: the file as written, the assets as sanitized by the reader (never the uploaded
  // originals: a shared path, e.g. the plugin icon, is stored sanitized too)
  return pkg.themes.map((t) => {
    keepObject(t.path);
    for (const [path, data] of t.assets) {
      stored.set(path, fileOf(path, data));
      objectPaths.add(path);
    }
    const logo = t.theme.logo;
    return {
      id: t.id,
      name: t.theme.name,
      schemes: (["dark", "light"] as const).filter((k) => t.theme.schemes[k] !== undefined),
      fonts: t.theme.fonts?.length ?? 0,
      logo: logo !== undefined && Object.keys(logo).length > 0,
    };
  });
}

function collectStandaloneClientFiles(
  standaloneFiles: readonly CheckedClientFile[],
  stored: Map<string, SkillPackageFile>,
  objectPaths: Set<string>,
): void {
  for (const { key, data } of standaloneFiles) {
    const path = key.slice(2);
    const clientFile = fileOf(path, data);
    const existing = stored.get(path);
    if (existing !== undefined && existing.sha256 !== clientFile.sha256) {
      throw new ApiError(
        "client.integrity_mismatch",
        "A client asset is also a theme asset whose bytes changed during sanitization",
        [{ file: key }],
      );
    }
    stored.set(path, clientFile);
    objectPaths.add(path);
  }
}

/**
 * Skills (by the skill package rules), connector templates (against the loaded connector) and
 * icons; returns the files to store and the review's skills and templates.
 */
export function checkContentCore(
  host: PluginImportHost,
  pkg: PluginContents,
  format: PluginSourceFormat,
  standaloneFiles: readonly CheckedClientFile[],
): CheckedContent {
  const m = pkg.manifest;
  const notLoaded: string[] = [];
  const templatePaths = new Map<string, string>();
  const problems: string[] = [];
  const stored = new Map<string, SkillPackageFile>();
  const keep = (path: string) => {
    const data = pkg.files.get(path);
    if (data !== undefined && !stored.has(path)) stored.set(path, fileOf(path, data));
  };
  const objectPaths = new Set<string>();
  const keepObject = (path: string) => {
    keep(path);
    if (stored.has(path)) objectPaths.add(path);
  };
  // The plugin icon and the setup guide documents (rendered by PluginGuides): display files
  const displayPaths = displayFilePaths(
    m,
    pkg.connectorTemplates.flatMap((c) => (c.file.icon === undefined ? [] : [c.file.icon])),
  );
  for (const path of displayPaths) keep(path);

  const skills = checkPluginSkills(pkg, format, keepObject, problems);
  const local = new Set([
    ...(m.extension ? [m.name] : []),
    ...(m.dependencies ?? []).map((d) => d.name),
  ]);
  const templates = checkPluginTemplates(
    host,
    pkg,
    format,
    local,
    keepObject,
    templatePaths,
    notLoaded,
    problems,
  );
  const agentTemplates = collectAgentTemplates(pkg, keepObject);
  const themes = collectThemes(pkg, keepObject, stored, objectPaths);
  collectStandaloneClientFiles(standaloneFiles, stored, objectPaths);
  if (problems.length > 0) throw invalid(problems);
  return {
    files: [...stored.values()],
    displayPaths,
    objectPaths,
    templates,
    skills,
    agentTemplates,
    themes,
    notLoaded,
    templatePaths,
  };
}

/**
 * The highest imported, non-deleted catalog version satisfying each dependency's range (null when
 * none does). An org upload (`owner`, P3-13) resolves only against items the org can use
 * (`usableBy`: confirmed, not disabled, offered to it), and any dependency left unresolved
 * -> 409 `plugin.dependency_unavailable` (details `[{ dependencies }]`, their names): an org
 * upload never brings in anything the org could not install itself.
 */
export async function resolveDependenciesCore(
  host: PluginImportHost,
  m: PluginManifest,
  owner?: ImportOwner,
): Promise<PluginReview["dependencies"]> {
  const deps = m.dependencies ?? [];
  if (deps.length === 0) return [];
  const names = deps.map((d) => d.name);
  const versions = host.db
    .selectFrom("catalog_items as i")
    .innerJoin("catalog_item_versions as v", "v.item_id", "i.id")
    .where("i.deleted_at", "is", null)
    .where("i.name", "in", names);
  const rows: { name: string; version: string; imported_at: Date }[] =
    owner === undefined
      ? await versions.select(["i.name", "v.version", "v.imported_at"]).execute()
      : (
          await versions
            // the org's own row of a `named` list (usableBy reads whether it is listed)
            .leftJoin("catalog_item_scope_orgs as so", (j) =>
              j.onRef("so.item_id", "=", "i.id").on("so.org_id", "=", owner.orgId),
            )
            .select([
              "i.name",
              "v.version",
              "v.imported_at",
              "i.scope",
              "i.builtin",
              "i.disabled",
              "i.deleted_at",
              "i.owner_org_id",
              "i.shareable",
              "so.org_id as listed",
            ])
            .execute()
        ).filter((r) => usableBy(r, owner.orgId, r.listed !== null));
  const resolved = deps.map((d) => ({
    name: d.name,
    range: d.version,
    resolved:
      maxSatisfying(
        rows
          .filter((r) => r.name === d.name)
          .map((r) => ({ version: r.version, importedAt: r.imported_at })),
        d.version,
      )?.version ?? null,
  }));
  const missing = resolved.filter((d) => d.resolved === null).map((d) => d.name);
  if (owner !== undefined && missing.length > 0) {
    throw new ApiError(
      "plugin.dependency_unavailable",
      `Dependencies not available to this organization: ${missing.join(", ")}`,
      [{ dependencies: missing }],
    );
  }
  return resolved;
}

/**
 * The extension's state on the deployment; installed from another npm package ->
 * `extension.name_conflict`.
 */
export async function extensionStateCore(
  host: PluginImportHost,
  name: string,
  packageName: string,
): Promise<ExtensionState> {
  const r = await host.db
    .selectFrom("extension_installs")
    .innerJoin("extension_packages", "extension_packages.sha256", "extension_installs.sha256")
    .select([
      "extension_installs.version",
      "extension_installs.sha256",
      "extension_packages.package_name",
    ])
    .where("extension_installs.name", "=", name)
    .executeTakeFirst();
  if (r && r.package_name !== packageName) {
    throw new ApiError(
      "extension.name_conflict",
      `Extension ${name} is already installed from package ${r.package_name}; package ${packageName} cannot use it`,
      [{ owner: await packageOwner(host.db, r.package_name, name) }],
    );
  }
  return r
    ? { kind: "installed", version: r.version, sha256: r.sha256, packageName: r.package_name }
    : { kind: "absent" };
}

/** The review of the extension: permissions, the change against the approved revision, warnings, action. */
export async function reviewExtensionCore(
  host: PluginImportHost,
  pkg: ExtensionPackage,
  state: ExtensionState,
): Promise<PluginReviewExtension> {
  const name = pkg.section.name;
  const set = permissionSetOfPackage(pkg);
  const warnings = migrationWarnings(pkg.migrationSql, name);
  const { added, removed } = diffGrantedPermissions(await approvedInstallKeys(host.db, name), set);
  const permissions = permissionGroups(set, undefined, await approvedRouteResponses(host.db, name));
  const client = reviewPackageClient(pkg);
  return {
    name,
    version: pkg.section.version,
    sha256: pkg.sha256,
    ...actionOf(state, pkg.sha256, pkg.section.version),
    permissions,
    added,
    addedItems: permissionKeyItems(added),
    removed,
    warnings,
    reviewHash: extensionReviewHash(set, warnings),
    sensitive: permissions.some((g) => g.sensitive) || warnings.length > 0,
    ...(client !== undefined && { client }),
  };
}

export async function readStoredCore(
  host: PluginImportHost,
  sha256: string,
): Promise<ExtensionPackage> {
  const bytes = await host.blobs.get(sha256);
  return readingPackage(() =>
    readExtensionPackage(bytes, {
      maxBytes: host.config.get().packages.maxBytes,
      hostSdkVersion: SDK_VERSION,
    }),
  );
}
