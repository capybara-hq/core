import { SDK_VERSION, staticPermissionDeclarations } from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import { oweDeployedExtensionSync } from "../../catalog/effect-work.js";
import { itemRemovedError } from "../../catalog/ownership.js";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { oweHostServicesStop } from "../../device-access/host-service-stop.js";
import { revokeSiteGrantsOfExtensionEverywhere } from "../../device-access/site-grants.js";
import { ApiError } from "../../errors.js";
import { afterCommit } from "../../infra/database/after-commit.js";
import { currentStore } from "../../infra/database/transaction-host.js";
import { publishPlatformCapabilities } from "../../invalidation/audiences.js";
import type { InstallWarmPermit } from "../approved-permissions.js";
import { supersedesCandidate } from "../install-candidate.js";
import { unrunMigrations } from "../migrate-lock.js";
import {
  ExtensionPackageError,
  extensionPackageApiError,
  readExtensionPackage,
} from "../package.js";
import { extensionSourcesQuery } from "../plugin-items.js";
import type { SingleProviderNote } from "../single-provider.js";
import { captureSourceIntent, restoreSourceIntent } from "../source-intent.js";
import {
  prepareReplicasForCutover,
  publishIsolatedCutover,
  stageIsolatedCutover,
} from "./cutover.js";
import {
  hasRetainedData,
  isDowngrade,
  ownerDetail,
  providesOf,
  resolveInstallSource,
} from "./helpers.js";
import type { ExtensionAdminOpsHost } from "./host.js";
import type {
  CatalogRevisionEvidenceRow,
  FrozenInstall,
  InstallOptions,
  InstallPackageRow,
  InstallTargetPackage,
  InstallView,
  LockedCatalogItemRow,
  LockedInstallRow,
  PublishCutoverInput,
  WriteInstallInput,
  WriteInstallResult,
} from "./types.js";

async function needsBootstrapManifestForInstall(
  db: KernelSchemaDb,
  pkgSource: "npm" | "file" | "catalog" | "bootstrap",
  pkgVersion: string,
  sha256: string,
  opts: InstallOptions,
): Promise<boolean> {
  if (opts.bootstrap === true || pkgSource === "bootstrap") return true;
  if (opts.catalogItemId === undefined) return false;
  const rev = await db
    .selectFrom("catalog_item_versions")
    .select("source")
    .where("item_id", "=", opts.catalogItemId)
    .where("version", "=", pkgVersion)
    .where("extension_sha256", "=", sha256)
    .executeTakeFirst();
  return rev?.source === "bootstrap";
}

async function lockCatalogItemForInstall(
  db: KernelSchemaDb,
  name: string,
  opts: InstallOptions,
): Promise<LockedCatalogItemRow | undefined> {
  if (opts.catalogItemId === undefined) return undefined;
  // The source item's row before the install lock (the global lock order: the item, then the
  // install lock; ruling P3-50): the catalog source and install rows written below check it by
  // foreign key (FOR KEY SHARE), and an org deletion or an item removal holds it FOR UPDATE
  // while it waits for the install lock (CatalogService.removeIn). Taken after the install lock
  // instead, the two deadlock (40P01).
  const lockedItem = await db
    .selectFrom("catalog_items")
    .select(["deleted_at", "marketplace_id", "package_name"])
    .where("id", "=", opts.catalogItemId)
    .forKeyShare()
    .executeTakeFirst();
  // The lock waits out a removal holding the row; the row read then is the removed one
  if (opts.liveItem && (lockedItem === undefined || lockedItem.deleted_at !== null)) {
    throw itemRemovedError(name);
  }
  return lockedItem;
}

async function loadCatalogRevisionForInstall(
  db: KernelSchemaDb,
  catalogItemId: string | undefined,
  version: string,
  sha256: string,
): Promise<CatalogRevisionEvidenceRow | undefined> {
  if (catalogItemId === undefined) return undefined;
  // Blob metadata records the first upload of these bytes. Admission follows this install
  // and, for a catalog install, the exact catalog revision selected by its caller.
  return db
    .selectFrom("catalog_item_versions")
    .select(["version", "source", "integrity", "source_detail"])
    .where("item_id", "=", catalogItemId)
    .where("version", "=", version)
    .where("extension_sha256", "=", sha256)
    .executeTakeFirst();
}

async function assertNameOwnership(
  db: KernelSchemaDb,
  name: string,
  row: LockedInstallRow | undefined,
  packageName: string,
): Promise<void> {
  if (row && row.package_name !== packageName) {
    throw new ApiError(
      "extension.name_conflict",
      `Extension ${name} is already installed from package ${row.package_name}; package ${packageName} uses the same extension name`,
    );
  }
  // The first package owns the name across uninstall. Retained grants and configuration
  // without a recorded owner also reserve the name against an unrelated package.
  const owned = await db
    .selectFrom("extension_name_owners")
    .select("package_name")
    .where("name", "=", name)
    .executeTakeFirst();
  if (!owned && (await hasRetainedData(db, name))) {
    throw new ApiError(
      "extension.name_conflict",
      `Extension name ${name} already has retained data (permission approval, deployment config or organization settings) from an extension that is not installed here, and no package owns the name; package ${packageName} cannot take it over. Remove that data or use a different extension name`,
    );
  }
  await db
    .insertInto("extension_name_owners")
    .values({ name, package_name: packageName })
    .onConflict((oc) => oc.column("name").doNothing())
    .execute();
  const owner = await db
    .selectFrom("extension_name_owners")
    .select("package_name")
    .where("name", "=", name)
    .executeTakeFirstOrThrow();
  if (owner.package_name !== packageName) {
    throw new ApiError(
      "extension.name_conflict",
      `Extension name ${name} was previously used by package ${owner.package_name}; its data, secrets and permission approval are retained for that package, so package ${packageName} cannot take over the name`,
    );
  }
}

async function linkCatalogSource(
  db: KernelSchemaDb,
  name: string,
  catalogItemId: string | undefined,
): Promise<void> {
  if (catalogItemId === undefined) return;
  await db
    .insertInto("extension_catalog_sources")
    .values({ plugin: name, item_id: catalogItemId })
    .onConflict((oc) => oc.columns(["plugin", "item_id"]).doNothing())
    .execute();
}

async function handleSamePackageInstall(
  host: ExtensionAdminOpsHost,
  input: {
    name: string;
    sha256: string;
    version: string;
    source: "bootstrap" | "catalog" | "npm" | "file";
    catalogItemId: string | null;
    row: LockedInstallRow;
    actor: string | null;
    actorTokenId: string | undefined;
    opts: InstallOptions;
    publish: PublishCutoverInput | undefined;
    sourceIntent: Awaited<ReturnType<typeof captureSourceIntent>> | undefined;
  },
): Promise<WriteInstallResult> {
  const { name, sha256, version, source, catalogItemId, row, actor, actorTokenId, opts, publish } =
    input;
  if (publish) throw new ApiError("conflict", "The install changed during cutover");
  await linkCatalogSource(host.db, name, opts.catalogItemId);
  if (row.catalog_item_id !== catalogItemId || row.source !== source) {
    await host.db
      .updateTable("extension_installs")
      .set({ catalog_item_id: catalogItemId, source })
      .where("name", "=", name)
      .execute();
    await host.audit(
      actor,
      actorTokenId,
      "extension.install_source_changed",
      name,
      version,
      sha256,
      {
        catalogItemId,
        previousCatalogItemId: row.catalog_item_id,
        source,
        previousSource: row.source,
      },
    );
    afterCommit(() => host.notify(name));
  }
  if (input.sourceIntent) await restoreSourceIntent(host.db, name, input.sourceIntent, actor);
  return { changed: false, state: row.desired_state };
}

async function assertDowngradeMigrationsApplied(
  host: ExtensionAdminOpsHost,
  name: string,
  pkgVersion: string,
  rowVersion: string,
  migrationSql: { file: string; sql: string }[],
): Promise<void> {
  if (!isDowngrade(pkgVersion, rowVersion)) return;
  const unrun = await unrunMigrations(
    name,
    migrationSql,
    () => host.extensionDbIdentity.resolve(name),
    host.config.get().db.connectTimeoutMs,
  );
  if (unrun.length > 0) {
    throw new ApiError(
      "extension.downgrade_unsupported",
      `Extension ${name} ${pkgVersion} has migrations that were never run here (${unrun.join(", ")}); extension migrations only expand, so downgrade only to a version whose migrations have all been applied`,
      unrun.map((file) => ({ file })),
    );
  }
}

async function disableIfSingleProviderOccupied(
  host: ExtensionAdminOpsHost,
  input: {
    name: string;
    row: LockedInstallRow;
    pkgSection: unknown;
    actor: string | null;
    actorTokenId: string | undefined;
    opts: InstallOptions;
    publish: PublishCutoverInput | undefined;
  },
): Promise<SingleProviderNote | undefined> {
  const { name, row, pkgSection, actor, actorTokenId, opts, publish } = input;
  const before = new Set(providesOf(row.section));
  const added = providesOf(pkgSection).filter((p) => !before.has(p));
  const block = await host.singleProvider.lockedOccupant(name, added);
  if (!block) return undefined;
  if (publish) throw new ApiError("conflict", "The new provider is occupied");
  const leftDisabled = await host.singleProvider.note(block, name);
  await host.db
    .updateTable("extension_installs")
    .set({ desired_state: "disabled", enabled_at: null })
    .where("name", "=", name)
    .execute();
  publishPlatformCapabilities(host.hints);
  await host.dbLogins.desire(name, "disabled");
  await host.audit(actor, actorTokenId, "extension.disabled", name, row.version, row.sha256, {
    singleProvider: block,
    ...ownerDetail(opts.owner),
  });
  return leftDisabled;
}

async function persistInstallRecord(
  host: ExtensionAdminOpsHost,
  input: {
    name: string;
    sha256: string;
    pkg: InstallPackageRow;
    target: InstallTargetPackage;
    source: "bootstrap" | "catalog" | "npm" | "file";
    catalogItemId: string | null;
    row: LockedInstallRow | undefined;
    superseded: boolean | undefined;
    leftDisabled: SingleProviderNote | undefined;
    sourceIntent: Awaited<ReturnType<typeof captureSourceIntent>> | undefined;
    actor: string | null;
    actorTokenId: string | undefined;
    opts: InstallOptions;
    publish: PublishCutoverInput | undefined;
  },
): Promise<WriteInstallResult> {
  const {
    name,
    sha256,
    pkg,
    target,
    source,
    catalogItemId,
    row,
    superseded,
    leftDisabled,
    sourceIntent,
    actor,
    actorTokenId,
    opts,
    publish,
  } = input;
  const db = host.db;
  await linkCatalogSource(db, name, opts.catalogItemId);
  await db
    .insertInto("extension_installs")
    .values({
      name,
      sha256,
      version: pkg.version,
      source,
      desired_state: "disabled",
      installed_by: actor,
      updated_by: actor,
      catalog_item_id: catalogItemId,
    })
    .onConflict((oc) =>
      oc.column("name").doUpdateSet({
        sha256,
        version: pkg.version,
        // Both ordinary installs and isolated publication persist under the install lock.
        ...(superseded ? { candidate_version: null, candidate_sha512: null } : {}),
        source,
        updated_by: actor,
        catalog_item_id: catalogItemId,
        updated_at: sql<Date>`now()` as unknown as Date,
      }),
    )
    .execute();
  if (sourceIntent) await restoreSourceIntent(db, name, sourceIntent, actor);
  if (!publish) await host.promoteRevision(name, sha256, pkg.version, target, row ?? undefined);
  if (
    leftDisabled !== undefined ||
    staticPermissionDeclarations(target.section.manifest).permissions.deviceAccess?.siteAccess !==
      true
  ) {
    await revokeSiteGrantsOfExtensionEverywhere(db, name);
  }
  await host.audit(actor, actorTokenId, "extension.installed", name, pkg.version, sha256, {
    catalogItemId,
    ...ownerDetail(opts.owner),
  });
  afterCommit(() => (publish ? host.signalCutover(name) : host.notify(name)));
  if (leftDisabled !== undefined) {
    await oweHostServicesStop(
      db,
      host.outbox,
      { extension: name },
      "an extension installed disabled on the deployment",
    );
    return { changed: true, state: "disabled", leftDisabled };
  }
  // A new version of an enabled extension is a deploy: it owes its plugin's scope sync, and
  // what it offers every org may change (`platform-caps`)
  if (row?.desired_state === "enabled") {
    publishPlatformCapabilities(host.hints);
    await oweDeployedExtensionSync(host.outbox, db, name);
  }
  return { changed: true, state: row?.desired_state ?? "disabled" };
}

/** Transactional core of `ExtensionAdminOps.install`. */
export async function writeInstallIn(
  host: ExtensionAdminOpsHost,
  input: WriteInstallInput,
): Promise<WriteInstallResult> {
  const {
    name,
    sha256,
    pkg,
    bytes,
    target,
    preloadedManifest,
    actor,
    actorTokenId,
    opts,
    publish,
  } = input;
  const db = host.db;
  await host.authorize(actor, opts.owner);
  const lockedItem = await lockCatalogItemForInstall(db, name, opts);
  const row = await host.lockRow(name);
  const staged =
    row?.candidate_version && row.candidate_sha512
      ? { version: row.candidate_version, sha512: row.candidate_sha512 }
      : undefined;
  const superseded = staged && supersedesCandidate(pkg, staged);
  if (publish && row?.desired_state !== "enabled") {
    throw new ApiError("conflict", "The install is no longer enabled");
  }
  await opts.checkTargetConsent?.();
  const catalogRevision = await loadCatalogRevisionForInstall(
    db,
    opts.catalogItemId,
    pkg.version,
    sha256,
  );
  const source = resolveInstallSource(opts.bootstrap, catalogRevision, pkg.source);
  // Keep the existing catalog item link when reinstalling outside the catalog (C22).
  const catalogItemId = opts.catalogItemId ?? row?.catalog_item_id ?? null;
  // Install-time trust admission: reuse the exact `installedExtensionTier` + `assertPlacementFits`
  // rules the host enforces before mutating `extension_installs`, so a refused revision keeps
  // the serving one. A new or disabled install stays disabled until reviewed/approved (e.g. a
  // browser full-access grant is only recorded after install), and a verified extra-manifest
  // bootstrap pin awaits `capybara bootstrap approve` for its trusted grant.
  await host.assertRevisionAdmitted({
    name,
    sha256,
    version: pkg.version,
    source,
    required: row?.required ?? false,
    migratedSha: row?.migrated_sha ?? null,
    sha512: pkg.sha512,
    catalogItemId,
    blobStore: pkg.blob_store,
    section: target.section,
    catalogRevision,
    lookupCatalogRevision: false,
    lockedItem: catalogItemId === opts.catalogItemId ? lockedItem : undefined,
    preloadedBytes: { sha256, bytes },
    preloadedManifest,
    verifiedEvidence: opts.verifiedEvidence,
    enforceIsolatedSection: row?.desired_state === "enabled",
  });
  const sourceIntent =
    row &&
    opts.catalogItemId !== undefined &&
    !(await db
      .selectFrom(extensionSourcesQuery(db, name).as("source"))
      .select("item_id")
      .where("item_id", "=", opts.catalogItemId)
      .executeTakeFirst())
      ? await captureSourceIntent(db, name, "add")
      : undefined;
  await assertNameOwnership(db, name, row, pkg.package_name);
  // The same bytes can be selected through a different source.
  if (row?.sha256 === sha256) {
    return handleSamePackageInstall(host, {
      name,
      sha256,
      version: pkg.version,
      source,
      catalogItemId,
      row,
      actor,
      actorTokenId,
      opts,
      publish,
      sourceIntent,
    });
  }
  if (row) {
    await assertDowngradeMigrationsApplied(
      host,
      name,
      pkg.version,
      row.version,
      target.migrationSql,
    );
  }
  // An enabled extension whose new version newly provides a single-provider point another one
  // holds: installed disabled (the provider running keeps the point), and the result says why
  const leftDisabled =
    row?.desired_state === "enabled"
      ? await disableIfSingleProviderOccupied(host, {
          name,
          row,
          pkgSection: pkg.section,
          actor,
          actorTokenId,
          opts,
          publish,
        })
      : undefined;
  const review = opts.review?.();
  const evidence = { publisher: review?.publisher ?? { evidence: "none" as const } };
  if (!publish && !leftDisabled && row?.desired_state === "enabled") {
    const stagedCutover = await stageIsolatedCutover(host, {
      name,
      sha256,
      pkg,
      target,
      row,
      staged,
      superseded,
      actor,
      actorTokenId,
      opts,
      review,
      evidence,
    });
    if (stagedCutover !== undefined) return stagedCutover;
  }
  const persist = () =>
    persistInstallRecord(host, {
      name,
      sha256,
      pkg,
      target,
      source,
      catalogItemId,
      row,
      superseded,
      leftDisabled,
      sourceIntent,
      actor,
      actorTokenId,
      opts,
      publish,
    });
  if (!publish) return persist();
  return publishIsolatedCutover(host, {
    name,
    actor,
    actorTokenId,
    target,
    opts,
    review,
    evidence,
    publish,
    persist,
  });
}

async function runIsolatedCutover(
  host: ExtensionAdminOpsHost,
  name: string,
  permit: InstallWarmPermit,
  target: InstallTargetPackage,
  nested: boolean,
  opts: InstallOptions,
  write: (publish: PublishCutoverInput) => Promise<WriteInstallResult>,
): Promise<void> {
  if (nested) {
    throw new ApiError("conflict", "Stage the isolated upgrade outside a transaction");
  }
  let reason: "preparation" | "publication" = "preparation";
  const abort = async () => {
    await host.attempts.abort(name, permit.attemptId, { reason });
    await host.signalCutover(name);
  };
  try {
    await prepareReplicasForCutover(host, permit, target.section);
    reason = "publication";
    const frozen: FrozenInstall = {
      abort,
      publish: async (finish) => (await write({ permit, finish })).reviewed,
    };
    if (opts.deferPublication) opts.deferPublication(frozen);
    else await frozen.publish(async () => {});
  } catch (err) {
    await abort();
    throw err;
  }
}

/**
 * Installs a new extension or changes an installed extension's version (upgrade / downgrade),
 * coordinating preloaded storage/manifest reads and isolated warm cutover outside transactions.
 */
export async function installExtension(
  host: ExtensionAdminOpsHost,
  name: string,
  sha256: string,
  actor: string | null,
  actorTokenId?: string,
  opts: InstallOptions = {},
): Promise<InstallView> {
  host.assertInstallable(name);
  const pkg = await host.db
    .selectFrom("extension_packages")
    .select([
      "sha256",
      "sha512",
      "name",
      "package_name",
      "version",
      "source",
      "blob_store",
      "section",
    ])
    .where("sha256", "=", sha256)
    .executeTakeFirst();
  if (!pkg) {
    throw new ApiError(
      "extension.package_not_found",
      `Extension package ${sha256} is not in the package store; upload it first`,
    );
  }
  if (pkg.name !== name) {
    throw new ApiError(
      "extension.name_mismatch",
      `Package ${sha256} contains extension ${pkg.name}, not ${name}`,
    );
  }
  // The downgrade and trust-admission checks need the target package bytes (and the bootstrap
  // manifest only when installing a bootstrap revision): read outside the transaction so no
  // storage or filesystem I/O runs inside the database transaction, and so a missing or invalid
  // `bootstrap.extraManifest` never breaks ordinary npm/file/catalog installs.
  const bytes = await host.blobs.get(sha256);
  const target = await readExtensionPackage(bytes, {
    maxBytes: host.config.get().packages.maxBytes,
    hostSdkVersion: SDK_VERSION,
  }).catch((e: unknown) => {
    throw e instanceof ExtensionPackageError ? extensionPackageApiError(e) : e;
  });
  const preloadedManifest = (await needsBootstrapManifestForInstall(
    host.db,
    pkg.source,
    pkg.version,
    sha256,
    opts,
  ))
    ? await host.bootstrapManifest(opts.bootstrapManifest)
    : undefined;
  const write = (publish?: PublishCutoverInput) =>
    host.writeInstall({
      name,
      sha256,
      pkg,
      bytes,
      target,
      preloadedManifest,
      actor,
      actorTokenId,
      opts,
      publish,
    });
  const nested = currentStore() !== undefined;
  const changed = await write();
  if (changed.pending) {
    throw new ApiError(
      "extension.permission_review_stale",
      "Review the pending target revision, then repeat the isolated update.",
    );
  }
  if (changed.permit) {
    await runIsolatedCutover(host, name, changed.permit, target, nested, opts, write);
  }
  const view = await host.viewAfterCommit(name, {
    version: pkg.version,
    sha256,
    state: changed.state,
  });
  if (changed.leftDisabled === undefined) return view;
  host.log.info(
    "extension upgraded but left disabled: its single-provider extension point is taken",
    {
      plugin: name,
      details: changed.leftDisabled.singleProvider,
    },
  );
  return { ...view, leftDisabled: changed.leftDisabled };
}
