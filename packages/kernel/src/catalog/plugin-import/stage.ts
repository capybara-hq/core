import { randomUUID } from "node:crypto";
import { pluginDescription } from "@capybara-hq/plugin-sdk";
import { CLAUDE_MCP_CONNECTOR } from "../../claude-code/mcp.js";
import {
  item as reportItem,
  sortItems,
  type TranslationItem,
  type TranslationReport,
} from "../../claude-code/report.js";
import { type ExtensionPackage, permissionSetOfPackage } from "../../extensions/package.js";
import { permissionKeys, WARNINGS_KEY_PREFIX } from "../../extensions/permission-set.js";
import { audit } from "../../identity/audit.js";
import type { ActorOpts } from "../catalog.service.js";
import { putDisplayFiles } from "../catalog-files.js";
import { catalogObjectPrefix, permissionsMismatch, putCatalogFiles } from "../catalog-items.js";
import type { PluginContents } from "../plugin-package.js";
import { normalizedManifest, pluginReviewHash } from "./helpers.js";
import type {
  CheckedContent,
  PluginImportHost,
  PrepareContentsOpts,
  PrepareResult,
  StagedPlugin,
} from "./host.js";
import {
  type ImportOwner,
  NOT_NPM,
  PLUGIN_STAGING_TTL_MS,
  type PluginImportSource,
  type PluginReview,
  type PluginReviewExtension,
  type PluginSourceFormat,
} from "./types.js";

export function buildClaudeTranslation(
  claude: TranslationReport | undefined,
  dependencies: PluginReview["dependencies"],
  content: CheckedContent,
): TranslationReport | undefined {
  if (claude === undefined) return undefined;
  const added: TranslationItem[] = [
    ...dependencies
      .filter((d) => d.resolved === null)
      .map((d) =>
        reportItem("dependency_not_imported", "plugin", d.name, {
          detail: { version: d.range },
        }),
      ),
    ...content.notLoaded.map((id) =>
      reportItem("connector_not_loaded", "mcpServer", id, {
        path: content.templatePaths.get(id) as string,
        detail: { connector: CLAUDE_MCP_CONNECTOR.plugin },
      }),
    ),
  ];
  return { ...claude, items: sortItems([...claude.items, ...added]) };
}

export function buildPluginReview(params: {
  pkg: PluginContents;
  format: PluginSourceFormat;
  translation: TranslationReport | undefined;
  opts: PrepareContentsOpts;
  license: { text?: string; truncated: boolean };
  version: string;
  packageName: string | null;
  extension: PluginReviewExtension | undefined;
  content: CheckedContent;
  dependencies: PluginReview["dependencies"];
  src: PluginImportSource;
}): PluginReview {
  const { pkg, format, translation, opts, license, version, packageName, extension, content, src } =
    params;
  const m = pkg.manifest;
  const review: PluginReview = {
    name: m.name,
    format,
    ...(translation !== undefined && { translation }),
    ...(opts.claudeManifestIgnored === true && { claudeManifestIgnored: true as const }),
    ...(opts.repository !== undefined && { repository: opts.repository }),
    ...(license.text !== undefined && { licenseText: license.text }),
    ...(license.truncated && { licenseTruncated: true as const }),
    version,
    ...(version !== m.version && { pluginVersion: m.version }),
    contentDigest: pkg.contentDigest,
    packageName,
    publisher: m.publisher,
    description: pluginDescription(m.description).en,
    descriptionZh: pluginDescription(m.description).zh ?? null,
    ...(m.displayName !== undefined && { displayName: m.displayName }),
    ...(m.license !== undefined && { license: m.license }),
    ...(m.homepage !== undefined && { homepage: m.homepage }),
    ...(extension && { extension }),
    skills: content.skills,
    connectorTemplates: content.templates,
    ...(content.agentTemplates.length > 0 && { agentTemplates: content.agentTemplates }),
    ...(content.themes.length > 0 && { themes: content.themes }),
    ...(pkg.automationTemplates.length > 0 && {
      automationTemplates: pkg.automationTemplates.map(({ name, path, template, hash }) => ({
        name,
        path,
        template,
        hash,
      })),
    }),
    dependencies: params.dependencies,
    source: src,
    provenance: (opts.provenance ?? NOT_NPM).provenance,
    ...(opts.provenance?.warning !== undefined && { provenanceWarning: opts.provenance.warning }),
    sensitive: extension?.sensitive === true,
    reviewHash: "",
  };
  review.reviewHash = pluginReviewHash(review, content.files);
  return review;
}

export async function stagePreparedPlugin(
  host: PluginImportHost,
  params: {
    actor: string | null;
    pkg: PluginContents;
    tgz: { bytes?: Uint8Array; size: number };
    ext: ExtensionPackage | undefined;
    existing: { id: string } | undefined;
    version: string;
    packageName: string | null;
    format: PluginSourceFormat;
    src: PluginImportSource;
    opts: PrepareContentsOpts;
    content: CheckedContent;
    displayFiles: CheckedContent["files"];
    objectFiles: CheckedContent["files"];
    retry: { itemId: string; version: string } | undefined;
    translation: TranslationReport | undefined;
    license: { text?: string; truncated: boolean };
    review: PluginReview;
  },
): Promise<PrepareResult> {
  const {
    actor,
    pkg,
    tgz,
    ext,
    existing,
    version,
    packageName,
    format,
    src,
    opts,
    content,
    displayFiles,
    objectFiles,
    retry,
    translation,
    license,
    review,
  } = params;
  const stagingId = randomUUID();
  const itemId = existing?.id ?? randomUUID();
  if (ext) {
    const bootstrap = src.kind === "bootstrap";
    await host.installs.ingest(
      actor,
      tgz.bytes as Uint8Array,
      bootstrap
        ? { source: "bootstrap", ref: src.ref }
        : {
            source: "catalog",
            ref: src.marketplaceId !== undefined ? `catalog:${src.ref}` : `${itemId}@${version}`,
          },
      {
        ...(opts.actorTokenId !== undefined && { actorTokenId: opts.actorTokenId }),
        ...(bootstrap && { store: "pg" as const }),
      },
    );
  }
  let objectPrefix: string | null = null;
  if (objectFiles.length > 0 && retry === undefined) {
    objectPrefix = catalogObjectPrefix(itemId, version, stagingId);
    await putCatalogFiles(host.files, objectPrefix, objectFiles);
  }
  const keys = ext
    ? permissionKeys(permissionSetOfPackage(ext))
        .filter((k) => !k.startsWith(WARNINGS_KEY_PREFIX))
        .sort()
    : [];
  const mismatch = permissionsMismatch(
    opts.expect?.marketplace?.permissions,
    ext ? keys : undefined,
  );
  const manifest = normalizedManifest(pkg);
  const replacements = manifest.suggestedAppearance?.replacements;
  const staged: StagedPlugin = {
    itemId,
    ...(opts.operator && { operator: true }),
    packageName,
    version,
    contentDigest: pkg.contentDigest,
    size: tgz.size,
    manifest,
    ...(replacements !== undefined && { appearanceOrder: Object.keys(replacements) }),
    files: content.files.map(({ path, size, sha256 }) => ({ path, size, sha256 })),
    ...(mismatch !== null && { permissionsMismatch: mismatch }),
    sourceFormat: format,
    ...(translation !== undefined && { translation }),
    ...(license.text !== undefined && { licenseText: license.text }),
    ...(license.truncated && { licenseTruncated: true as const }),
    ...(retry !== undefined && { retry: true as const }),
  };
  await host.writeStaging(
    actor,
    stagingId,
    review,
    staged,
    objectPrefix,
    src,
    opts,
    opts.owner,
    displayFiles,
  );
  return {
    stagingId,
    review: host.withPrivateEndpoints(review, keys),
    permissionKeys: keys,
    permissionsMismatch: mismatch,
  };
}

/** The staging row and the `catalog.plugin_staged` audit, the actor re-checked under the lock. */
export async function writeStagingIn(
  host: PluginImportHost,
  actor: string | null,
  stagingId: string,
  review: PluginReview,
  staged: StagedPlugin,
  objectPrefix: string | null,
  src: PluginImportSource,
  opts: ActorOpts,
  owner: ImportOwner | undefined,
  displayFiles: { sha256: string; data: Uint8Array }[],
): Promise<void> {
  const { extension } = review;
  const t = host.db;
  await host.authorizeActor(actor, owner);
  // committed with the staging row that lists them (the sweep keeps what a staging lists)
  await putDisplayFiles(t, displayFiles);
  await t
    .insertInto("plugin_import_staging")
    .values({
      id: stagingId,
      review: JSON.stringify(review),
      manifest: JSON.stringify(staged),
      object_prefix: objectPrefix,
      source: JSON.stringify(src),
      created_by: actor,
      expires_at: new Date(Date.now() + PLUGIN_STAGING_TTL_MS),
      // the org's own staging (P3-8); null = the super admin's
      org_id: owner?.orgId ?? null,
    })
    .execute();
  await audit(t, {
    ...(actor !== null && { actorAccountId: actor }),
    ...(opts.actorTokenId !== undefined && { actorTokenId: opts.actorTokenId }),
    action: "catalog.plugin_staged",
    target: stagingId,
    detail: {
      stagingId,
      name: review.name,
      version: staged.version,
      source: src.kind,
      sourceRef: src.ref,
      ...(src.integrity !== undefined && { integrity: src.integrity }),
      ...(src.marketplaceId !== undefined && { marketplaceId: src.marketplaceId }),
      reviewHash: review.reviewHash,
      ...(extension && {
        extension: { sha256: extension.sha256, action: extension.action },
      }),
      ...(owner !== undefined && { orgId: owner.orgId }),
      ...opts.auditDetail,
    },
  });
}
