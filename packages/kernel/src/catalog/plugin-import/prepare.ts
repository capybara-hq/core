import { createHash } from "node:crypto";
import {
  appearanceIssues,
  PLUGIN_MANIFEST_FILE,
  type PluginManifest,
  SDK_VERSION,
} from "@capybara-hq/plugin-sdk";
import { CLAUDE_PLUGIN_FILE, claudeContentDigest } from "../../claude-code/manifest.js";
import { isClaudePluginTree, translateClaudePlugin } from "../../claude-code/translate.js";
import { type CheckedClientFile, checkClientFiles } from "../../client/client-files.js";
import { ApiError } from "../../errors.js";
import {
  type ExtensionPackage,
  permissionSetOfPackage,
  readExtensionPackage,
} from "../../extensions/package.js";
import { packPackageTgz } from "../../packages/tgz.js";
import {
  assertPluginNameOwner,
  precheckCatalogImport,
  unappliedOwnVersion,
} from "../catalog-items.js";
import { assertNameFree, assertPackageFree } from "../ownership.js";
import {
  assertDeclarativeUpload,
  type PluginContents,
  readPluginFiles,
  readPluginPackage,
} from "../plugin-package.js";
import { assertNameNotReserved } from "../reserved-names.js";
import {
  assertCustomContent,
  assertDowngradable,
  invalid,
  licenseOf,
  packageNameOf,
  readingPackage,
} from "./helpers.js";
import type {
  CheckedContent,
  ImportActorOpts,
  PluginImportHost,
  PrepareContentsOpts,
  PrepareGitOpts,
  PrepareOpts,
  PrepareResult,
} from "./host.js";
import { buildClaudeTranslation, buildPluginReview, stagePreparedPlugin } from "./stage.js";
import type {
  ImportOwner,
  PluginImportSource,
  PluginReview,
  PluginReviewExtension,
  PluginSourceFormat,
} from "./types.js";

/**
 * Reads, checks and stages a plugin. Returns the staging id and review.
 * `fallback` (a marketplace archive): a tgz without plugin.json may be skills only, named,
 * versioned and published by it (the version defaulting to `0.0.0-sha256.h<12>`, spec §5.3).
 */
export async function preparePackage(
  host: PluginImportHost,
  actor: string | null,
  bytes: Uint8Array,
  source: PluginImportSource,
  opts: PrepareOpts = {},
): Promise<PrepareResult> {
  const maxBytes = host.config.get().packages.maxBytes;
  const pkg = await readingPackage(() =>
    readPluginPackage(bytes, {
      maxBytes,
      hostSdkVersion: SDK_VERSION,
      ...(opts.fallback !== undefined && { fallback: opts.fallback }),
    }),
  );
  const { fallback: _, ...rest } = opts;
  return host.prepareContents(actor, pkg, { bytes, size: bytes.byteLength }, source, rest);
}

async function prepareClaudeGitPackage(
  host: PluginImportHost,
  actor: string | null,
  files: Map<string, Uint8Array>,
  source: PluginImportSource,
  opts: PrepareGitOpts,
  rest: Omit<PrepareGitOpts, "fallback" | "claude">,
): Promise<PrepareResult> {
  // A Claude Code plugin (spec §8): translated, then read like any git plugin; the content
  // digest is over the files as read and the entry's components, never the generated tree
  // (Review Focus 5, claudeContentDigest)
  const t = await readingPackage(async () =>
    translateClaudePlugin(files, {
      fallbackName: opts.fallback.name,
      fallbackVersion: opts.fallback.version,
      fallbackPublisher: opts.fallback.publisher,
      ...(opts.fallback.entryVersion !== undefined && {
        entryVersion: opts.fallback.entryVersion,
      }),
      ...(opts.claude !== undefined && { overlay: opts.claude }),
      allowInsecureLoopback: host.config.get().marketplaces.allowInsecureLoopback,
    }),
  );
  const translated = await readingPackage(async () =>
    readPluginFiles(t.tree, {
      hostSdkVersion: SDK_VERSION,
      requirePackageJson: false,
      invocationKeys: false,
    }),
  );
  const contents: PluginContents = {
    ...translated,
    contentDigest: claudeContentDigest(files, opts.claude, t.translatorRevision),
  };
  let size = 0;
  for (const data of files.values()) size += data.byteLength;
  return host.prepareContents(actor, contents, { size }, source, {
    ...rest,
    claude: t.report,
    ...(t.repository !== undefined && { repository: t.repository }),
  });
}

/**
 * Checks and stages a plugin read from a git commit (`files` relative to the plugin root; see
 * `git-source.ts`): the same checks as a tgz (`readPluginFiles`), with package.json
 * optional (spec §4.1) and a skills-only tree without plugin.json named by `fallback` (Decision
 * 3). A plugin with an extension needs package.json (its peerDependencies ranges are checked as
 * for a tgz) and its build output; its files are packed into a deterministic tgz, which is what
 * the package store keeps and the deployment installs.
 */
export async function prepareGitPackage(
  host: PluginImportHost,
  actor: string | null,
  files: Map<string, Uint8Array>,
  source: PluginImportSource,
  opts: PrepareGitOpts,
): Promise<PrepareResult> {
  const { fallback: _, claude, ...rest } = opts;
  if (!files.has(PLUGIN_MANIFEST_FILE) && isClaudePluginTree(files, claude)) {
    return prepareClaudeGitPackage(host, actor, files, source, opts, rest);
  }
  const contents = await readingPackage(async () =>
    readPluginFiles(files, {
      hostSdkVersion: SDK_VERSION,
      requirePackageJson: false,
      fallbackName: opts.fallback.name,
      fallbackVersion: opts.fallback.version,
      fallbackPublisher: opts.fallback.publisher,
    }),
  );
  const next = {
    ...rest,
    // both manifests: the native one is read (spec §4.1) and the review says so
    ...(files.has(PLUGIN_MANIFEST_FILE) &&
      files.has(CLAUDE_PLUGIN_FILE) && { claudeManifestIgnored: true as const }),
  };
  if (contents.manifest.extension !== undefined) {
    if (!files.has("package.json")) {
      throw invalid([
        "package.json not found: a plugin with an extension needs package.json with peerDependencies (@capybara-hq/plugin-sdk, zod), which are checked against this host",
      ]);
    }
    return host.prepare(actor, await packPackageTgz(files), source, next);
  }
  let size = 0;
  for (const data of files.values()) size += data.byteLength;
  return host.prepareContents(actor, contents, { size }, source, next);
}

/** Fetches a plugin from the configured npm registry (verified by `dist.integrity`), then prepares it. */
export async function prepareNpmPackage(
  host: PluginImportHost,
  actor: string | null,
  input: { package: string; version?: string },
  opts: ImportActorOpts = {},
): Promise<{ stagingId: string; review: PluginReview }> {
  const got = await host.installs.fetchNpm(input);
  const revision = { package: input.package, version: got.version, integrity: got.integrity };
  const { provenance, publisher } = await host.installs.npmEvidence(revision);
  const r = await host.prepare(
    actor,
    got.bytes,
    {
      kind: "npm",
      ref: `${input.package}@${got.version}`,
      integrity: got.integrity,
      detail: { registry: new URL(host.config.get().packages.npmRegistry).origin },
    },
    { ...opts, expect: { packageName: input.package }, provenance: { provenance }, publisher },
  );
  return { stagingId: r.stagingId, review: r.review };
}

function validatePrepareGuard(
  actor: string | null,
  source: PluginImportSource,
  opts: PrepareContentsOpts,
): void {
  if (
    opts.operator &&
    (actor !== null || opts.actorTokenId !== undefined || source.kind === "bootstrap")
  ) {
    throw new ApiError("forbidden", "An operator import must run through the operator CLI");
  }
  if (opts.owner !== undefined && source.kind !== "file") {
    throw new Error("an org upload is a file (ruling P3-7)");
  }
}

function validateClientFiles(
  host: PluginImportHost,
  m: PluginManifest,
  ext: ExtensionPackage | undefined,
  pkgFiles: ReadonlyMap<string, Uint8Array>,
  source: PluginImportSource,
  owner: ImportOwner | undefined,
): CheckedClientFile[] {
  // Client code (client extensions spec §9.1): the section re-checked and every file against it
  // (keys, listed = present, sizes, sha384 recomputed, the CSS layer wrap); delivered from object
  // storage, so refused without one. The store checks the bytes it writes again. A bootstrap
  // plugin never carries it: a bootstrap run may have no object store (it may be a bootstrap
  // plugin itself), and a required entry failing on that would stop the start.
  const client = m.client ?? ext?.section.client;
  if (client === undefined) return [];
  if (source.kind === "bootstrap") {
    const contribution =
      m.client === undefined ? "client code (extension.client)" : "standalone styles (client)";
    throw new ApiError(
      "client.invalid",
      `Bootstrap plugin ${m.name} ships ${contribution}, which a bootstrap plugin may not carry: its files are kept in object storage, which a bootstrap run may not have (the object store may be a bootstrap plugin itself); take ${m.name} out of bootstrap.json and import it into the catalog instead`,
    );
  }
  const checked = checkClientFiles(client, pkgFiles, { orgOwned: owner !== undefined });
  host.files.assertAvailable();
  return m.client !== undefined ? checked.files : [];
}

async function checkOwnershipAndPrecheck(
  host: PluginImportHost,
  pkg: PluginContents,
  packageName: string | null,
  content: CheckedContent,
  source: PluginImportSource,
  owner: ImportOwner | undefined,
): Promise<{
  retry: { itemId: string; version: string } | undefined;
  existing: { id: string } | undefined;
  version: string;
}> {
  const m = pkg.manifest;
  // suggestedAppearance.theme against the themes the scan found (the manifest may not list them)
  const appearance = appearanceIssues(
    m,
    pkg.themes.map((t) => t.id),
  );
  if (appearance.length > 0) throw invalid(appearance);
  // A name live for another owner (an org's for the super admin; the platform's or another
  // org's for an org) -> 409 plugin.name_taken naming it (P3-14); the same owner adds a version
  await assertNameFree(host.db, m.name, owner?.orgId ?? null);
  if (owner !== undefined) {
    // a bootstrap or marketplace plugin's name stays free for the platform (ruling P3-28)
    await assertNameNotReserved(host.db, m.name);
    // its npm package is an identity of this org only (ruling P3-51)
    await assertPackageFree(host.db, packageName, owner.orgId);
    await assertCustomContent(host.db, content);
  }
  // An org's own version imported but not applied: its update is retried (pre-flight F4)
  const retry =
    owner !== undefined
      ? await unappliedOwnVersion(host.db, m.name, owner.orgId, {
          packageName,
          version: m.version,
          contentDigest: pkg.contentDigest,
        })
      : undefined;
  const { existing, version } =
    retry !== undefined
      ? { existing: { id: retry.itemId }, version: retry.version }
      : await precheckCatalogImport(host.db, m.name, {
          packageName,
          version: m.version,
          contentDigest: pkg.contentDigest,
          sourceKind: source.kind,
          ...(source.integrity !== undefined && { integrity: source.integrity }),
          ...(source.detail !== undefined && { detail: source.detail }),
          ...(source.marketplaceId !== undefined && { marketplaceId: source.marketplaceId }),
        });
  // The catalog name space is the extension name space: a declarative plugin cannot take a
  // config-declared or another package's extension name either
  host.assertNotDeclared(m.name);
  await assertPluginNameOwner(host.db, m.name, packageName);
  return { retry, existing, version };
}

async function prepareExtensionReview(
  host: PluginImportHost,
  ext: ExtensionPackage,
  bytes: Uint8Array,
  packageName: string | null,
  existingId: string | undefined,
  source: PluginImportSource,
  opts: PrepareContentsOpts,
): Promise<PluginReviewExtension> {
  const extension = await host.reviewExtension(
    ext,
    await host.extensionState(ext.section.name, packageName as string),
  );
  await assertDowngradable(
    extension,
    ext.migrationSql,
    host.extensionDbIdentity,
    host.config.get().db.connectTimeoutMs,
  );
  if (source.kind !== "bootstrap") {
    extension.revision = await host.revisionReviews.prepare({
      revision: {
        plugin: ext.section.name,
        version: ext.section.version,
        sha512: createHash("sha512").update(bytes).digest("hex"),
      },
      pkg: ext,
      set: permissionSetOfPackage(ext),
      approvalScope: await host.itemApprovalScope(existingId),
      authority: opts.operator ? "operator" : "super_admin",
      publisher: opts.publisher?.evidence ?? { evidence: "none" },
      evidenceDigest: opts.publisher?.digest,
    });
  }
  return extension;
}

function partitionAndCheckStorage(
  host: PluginImportHost,
  m: PluginManifest,
  content: CheckedContent,
  source: PluginImportSource,
  retry: { itemId: string; version: string } | undefined,
) {
  // Display files go to PG with the staging row; skills and templates need object storage, which a
  // bootstrap import never has (the object store may be a bootstrap plugin itself). A file that is
  // both (an icon inside a skill directory) goes to both: the readers of each look only there
  const displayFiles = content.files.filter((f) => content.displayPaths.has(f.path));
  const objectFiles = content.files.filter((f) => content.objectPaths.has(f.path));
  if (objectFiles.length > 0 && retry === undefined) {
    if (source.kind === "bootstrap" && !host.files.available) {
      throw new ApiError(
        "storage.unavailable",
        `Bootstrap plugin ${m.name} ships skills, connector templates, agent templates or themes, which are kept in object storage, and object storage is not running yet (it may be a bootstrap plugin itself); a required bootstrap plugin may ship only an icon and setup guides, an optional one is retried once the extensions have loaded`,
      );
    }
    host.files.assertAvailable();
  }
  return { displayFiles, objectFiles };
}

/**
 * The checks and writes of prepare after the package was read. `tgz.bytes` is the package tgz
 * (required with an extension: it is stored in the package store); `size` is recorded.
 */
export async function prepareContentsFlow(
  host: PluginImportHost,
  actor: string | null,
  pkg: PluginContents,
  tgz: { bytes?: Uint8Array; size: number },
  source: PluginImportSource,
  opts: PrepareContentsOpts,
): Promise<PrepareResult> {
  const maxBytes = host.config.get().packages.maxBytes;
  const owner = opts.owner;
  validatePrepareGuard(actor, source, opts);

  // 1. Every check (nothing written)
  const m = pkg.manifest;
  if (owner !== undefined) assertDeclarativeUpload(m);
  const packageName = packageNameOf(pkg);
  const format: PluginSourceFormat = opts.claude !== undefined ? "claude-code" : "capybara";
  host.checkExpected(pkg, opts.expect, format);
  const bytes = tgz.bytes;
  if (m.extension && bytes === undefined) {
    throw new Error("an extension plugin is prepared from its package tgz");
  }
  const ext =
    m.extension && bytes !== undefined
      ? await readingPackage(() =>
          readExtensionPackage(bytes, { maxBytes, hostSdkVersion: SDK_VERSION }),
        )
      : undefined;
  const standaloneFiles = validateClientFiles(host, m, ext, pkg.files, source, owner);
  const content = host.checkContent(pkg, format, standaloneFiles);
  const { retry, existing, version } = await checkOwnershipAndPrecheck(
    host,
    pkg,
    packageName,
    content,
    source,
    owner,
  );
  const extension = ext
    ? await prepareExtensionReview(
        host,
        ext,
        bytes as Uint8Array,
        packageName,
        existing?.id,
        source,
        opts,
      )
    : undefined;
  const { displayFiles, objectFiles } = partitionAndCheckStorage(host, m, content, source, retry);
  const src: PluginImportSource = {
    kind: source.kind,
    ref: source.ref,
    ...(source.integrity !== undefined && { integrity: source.integrity }),
    ...(source.marketplaceId !== undefined && { marketplaceId: source.marketplaceId }),
    ...(source.detail !== undefined && { detail: source.detail }),
  };
  const dependencies = await host.resolveDependencies(m, owner);
  const translation = buildClaudeTranslation(opts.claude, dependencies, content);
  const license = licenseOf(pkg.files);
  const review = buildPluginReview({
    pkg,
    format,
    translation,
    opts,
    license,
    version,
    packageName,
    extension,
    content,
    dependencies,
    src,
  });
  // Re-check under the lock that the actor is still a super admin (an org upload: an admin of
  // the owner org) before writing
  await host.authorize(actor, owner);

  // 2. Write: the extension into the package store, files into object storage, the staging row
  return stagePreparedPlugin(host, {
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
  });
}
