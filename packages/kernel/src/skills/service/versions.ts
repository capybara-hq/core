import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { offeredNamed } from "../../catalog/component-state.js";
import type { OwnerVersion } from "../../catalog/platform-components.js";
import { assertItemInstallable } from "../../catalog/request-rules.js";
import {
  type CreatedAttachment,
  SKILL_PACKAGE_CONTENT_TYPE,
  skillFilesPrefix,
} from "../../conversations/attachments.service.js";
import type { SkillManifest } from "../../db/kernel-schema.js";
import { ApiError } from "../../errors.js";
import { audit } from "../../identity/audit.js";
import { assertCustomAllowed } from "../../identity/settings.js";
import { notifySharedUpdate } from "../../inbox/org-notices.js";
import {
  readSkillPackage,
  type SkillPackageFile,
  type SkillPackageInput,
  skillManifest,
} from "../package.js";
import { platformNameTaken, skillConflictError, skillConflicts } from "./conflicts.js";
import type { SkillsHost } from "./host.js";
import { promotedSkillNamed, promotedSummary, summary, summaryQuery } from "./queries.js";
import type {
  CreateVersionFromFilesOptions,
  CreateVersionInOptions,
  UploadedSkill,
} from "./types.js";

/** Concurrency limit when writing skill package files to object storage. */
const PUT_CONCURRENCY = 4;

interface ExistingSkillRow {
  id: string;
  current_version: number;
  catalog_item_id: string | null;
  platform_skill_id: string | null;
}

/** Writes a skill package's files to `kernel/<orgId>/<prefix>` with bounded concurrency. */
async function putFiles(
  host: SkillsHost,
  orgId: string,
  prefix: string,
  files: SkillPackageFile[],
): Promise<void> {
  const store = host.storage.kernel(orgId);
  const queue = [...files];
  await Promise.all(
    Array.from({ length: Math.min(PUT_CONCURRENCY, queue.length) }, async () => {
      for (let f = queue.shift(); f; f = queue.shift()) {
        await store.put(`${prefix}${f.path}`, f.data, {
          contentType: "application/octet-stream",
          size: f.size,
        });
      }
    }),
  );
}

/**
 * Writes a package's files where its version will live: for a new version of a skill the org
 * promoted (ruling P3-3: a live org skill of the name linked without a pin to a platform skill
 * the org owns), the platform row's next version prefix in `deployment/` (ruling P3-4); else
 * `kernel/<orgId>/<prefix>`. Returns the platform version prepared, if any. Never inside a
 * transaction; the transaction checks that the skill is still promoted (and still at that
 * version).
 */
async function putVersionFiles(
  host: SkillsHost,
  orgId: string,
  pkg: SkillPackageInput,
  prefix: string,
  catalog: boolean,
): Promise<OwnerVersion | undefined> {
  const promoted = catalog ? undefined : await promotedSkillNamed(host.db, orgId, pkg.name);
  if (promoted !== undefined) return host.platform.prepareOwnerVersion(promoted, pkg.files);
  await putFiles(host, orgId, prefix, pkg.files);
  return undefined;
}

/** Registers a skill package upload (presigned POST, `application/zip`, <= 50MB). */
export async function createSkillUpload(
  host: SkillsHost,
  orgId: string,
  accountId: string,
  input: { name: string; size: number },
): Promise<CreatedAttachment> {
  // When deployment setting customSkills is deny, orgs can only install skills from the catalog (C22).
  await assertCustomAllowed(host.db, "customSkills");
  return host.attachments.create(
    orgId,
    accountId,
    { name: input.name, contentType: SKILL_PACKAGE_CONTENT_TYPE, size: input.size },
    "skill-package",
  );
}

/**
 * Creates a skill or adds a new version from an uploaded skill package, handling idempotent
 * retries, file storage outside the transaction, and platform owner version cleanup on failure.
 */
export async function uploadSkill(
  host: SkillsHost,
  orgId: string,
  actorAccountId: string,
  uploadId: string,
  actorTokenId?: string,
  shareable?: boolean,
  auditDetail?: Record<string, unknown>,
): Promise<UploadedSkill> {
  host.storage.assertAvailable();
  const prefix = skillFilesPrefix(uploadId);
  // Idempotent retry after a committed upload whose response was lost: return the created version
  // directly without requiring the upload attachment to still be unconsumed.
  const done = await host.db
    .selectFrom("skill_versions")
    .innerJoin("skills", "skills.id", "skill_versions.skill_id")
    .select(["skills.id", "skill_versions.version"])
    .where("skill_versions.object_prefix", "=", prefix)
    .where("skills.org_id", "=", orgId)
    .where("skill_versions.created_by", "=", actorAccountId)
    .where("skills.deleted_at", "is", null)
    .executeTakeFirst();
  if (done) {
    const row = await summaryQuery(host.db).where("s.id", "=", done.id).executeTakeFirstOrThrow();
    return { skill: summary(row), version: done.version, created: done.version === 1 };
  }
  // Reject early when custom skills are disabled (re-checked inside the transaction).
  await assertCustomAllowed(host.db, "customSkills");
  const zip = await host.attachments.readSkillPackage(orgId, actorAccountId, uploadId);
  const pkg = await readSkillPackage(zip);
  // A skill the org promoted gets its version on the platform row (ruling P3-4). Its retry after
  // a lost response is not recognized above (the lookup is by the org prefix): the consumed
  // upload is refused and the owner sees the version in the library (accepted, review M6)
  const owner = await putVersionFiles(host, orgId, pkg, prefix, false);
  try {
    return await host.createUploadedVersionIn(
      orgId,
      actorAccountId,
      uploadId,
      pkg,
      prefix,
      actorTokenId,
      shareable,
      owner,
      auditDetail,
    );
  } catch (e) {
    if (owner !== undefined) await host.platform.discardPrefix(owner.prefix);
    throw e;
  }
}

/**
 * Transaction body for {@link uploadSkill}: locks the org row and verifies `skills.manage`,
 * re-checks `customSkills`, consumes the upload attachment, and delegates to `createVersionIn`.
 */
export async function createUploadedVersionIn(
  host: SkillsHost,
  orgId: string,
  actorAccountId: string,
  uploadId: string,
  pkg: SkillPackageInput,
  prefix: string,
  actorTokenId: string | undefined,
  shareable: boolean | undefined,
  owner: OwnerVersion | undefined,
  auditDetail: Record<string, unknown> | undefined,
): Promise<UploadedSkill> {
  await host.orgLock.lockAndAuthorize(orgId, actorAccountId, "skills.manage");
  await assertCustomAllowed(host.db, "customSkills");
  await host.attachments.consumeSkillPackage(orgId, actorAccountId, uploadId);
  return host.createVersionIn(orgId, actorAccountId, pkg, skillManifest(pkg), prefix, {
    prefix,
    ...(actorTokenId !== undefined && { actorTokenId }),
    ...(shareable !== undefined && { shareable }),
    ...(owner !== undefined && { owner }),
    ...(auditDetail !== undefined && { auditDetail }),
  });
}

/** Creates an org skill or adds a new version from already-validated package files. */
export async function createVersionFromFiles(
  host: SkillsHost,
  orgId: string,
  actorAccountId: string | null,
  pkg: SkillPackageInput,
  opts: CreateVersionFromFilesOptions = {},
): Promise<UploadedSkill> {
  host.storage.assertAvailable();
  const prefix = opts.prefix ?? skillFilesPrefix(randomUUID());
  if (opts.stored !== undefined) {
    const { stored, ...rest } = opts;
    return host.createVersionIn(orgId, actorAccountId, pkg, skillManifest(pkg), prefix, {
      ...rest,
      ...(stored.owner !== undefined && { owner: stored.owner }),
    });
  }
  const owner = await putVersionFiles(host, orgId, pkg, prefix, opts.catalog !== undefined);
  try {
    return await host.createVersionIn(orgId, actorAccountId, pkg, skillManifest(pkg), prefix, {
      ...opts,
      ...(owner !== undefined && { owner }),
    });
  } catch (e) {
    // the loser of two owner versions racing for one number: its objects go (ruling P3-45)
    if (owner !== undefined) await host.platform.discardPrefix(owner.prefix);
    throw e;
  }
}

/**
 * Prepares the platform next-version prefix for a draft whose files already live in
 * `kernel/<orgId>/` if the named org skill is one the org promoted.
 */
export async function prepareStoredVersion(
  host: SkillsHost,
  orgId: string,
  pkg: SkillPackageInput,
): Promise<OwnerVersion | undefined> {
  const promoted = await promotedSkillNamed(host.db, orgId, pkg.name);
  return promoted === undefined
    ? undefined
    : host.platform.prepareOwnerVersion(promoted, pkg.files);
}

/** Deletes a platform version written by {@link prepareStoredVersion} that was not used. */
export async function discardStoredVersion(host: SkillsHost, owner: OwnerVersion): Promise<void> {
  await host.platform.discardPrefix(owner.prefix);
}

async function addPromotedOwnerVersionIn(
  host: SkillsHost,
  orgId: string,
  actorAccountId: string | null,
  existing: ExistingSkillRow | undefined,
  promoted: string | undefined,
  pkg: { name: string; description: string },
  manifest: SkillManifest,
  opts: CreateVersionInOptions,
): Promise<UploadedSkill> {
  if (existing === undefined || promoted === undefined || opts.owner?.platformId !== promoted) {
    throw new ApiError(
      "component.version_stale",
      "The skill changed while this version was uploaded; upload it again",
    );
  }
  const db = host.db;
  const version = await host.platform.addOwnerVersionIn(opts.owner, manifest, actorAccountId);
  await audit(db, {
    actorAccountId,
    ...(opts.actorTokenId !== undefined && { actorTokenId: opts.actorTokenId }),
    orgId,
    action: "skill.version_created",
    target: existing.id,
    detail: {
      name: pkg.name,
      version,
      files: manifest.files.length,
      platformId: promoted,
      ...opts.auditDetail,
    },
  });
  await notifySharedUpdate(
    db,
    host.hints,
    { kind: "skill", id: promoted },
    { name: pkg.name, from: String(version - 1), to: String(version) },
  );
  return {
    skill: await promotedSummary(db, existing.id, promoted),
    version,
    created: false,
  };
}

async function assertVersionNameAllowedIn(
  host: SkillsHost,
  orgId: string,
  pkgName: string,
  existing: ExistingSkillRow | undefined,
  catalog: CreateVersionInOptions["catalog"],
): Promise<void> {
  // A catalog install never overwrites a skill of other provenance (spec §9.2; planning checks
  // it first, this closes the race with a skill created since)
  if (existing && catalog && existing.catalog_item_id !== catalog.itemId) {
    const conflicts = await skillConflicts(host.db, orgId, catalog.itemId, [pkgName]);
    if (conflicts.length > 0) throw skillConflictError(conflicts);
  }
  // Rule 10 (plugin scope phase 2, ruling P2-3): a new org skill may not take the name of a
  // platform skill offered to the org (on, or one an org admin could switch on)
  if (!existing && !catalog) {
    const offered = await offeredNamed(host.db, orgId, "skill", pkgName);
    if (offered.length > 0) throw platformNameTaken(pkgName, offered);
  }
}

async function upsertSkillRowIn(
  host: SkillsHost,
  orgId: string,
  actorAccountId: string | null,
  id: string,
  version: number,
  existing: ExistingSkillRow | undefined,
  pkg: { name: string; description: string },
  provenance: { catalog_item_id: string | null; catalog_version: string | null },
  opts: CreateVersionInOptions,
): Promise<void> {
  const db = host.db;
  if (existing) {
    // An org's own version of a copy linked to a platform skill pins the copy to it (ruling P2-4):
    // the org's change takes effect, and shows as individually updated later
    const pin =
      existing.platform_skill_id !== null && !opts.catalog ? { pinned_version: version } : {};
    await db
      .updateTable("skills")
      .set({
        current_version: version,
        description: pkg.description,
        ...provenance,
        ...pin,
        updated_at: sql`now()`,
      })
      .where("id", "=", id)
      .where("org_id", "=", orgId)
      .execute();
    return;
  }
  await db
    .insertInto("skills")
    .values({
      id,
      org_id: orgId,
      scope: "org",
      agent_id: null,
      name: pkg.name,
      description: pkg.description,
      current_version: 1,
      created_by: actorAccountId,
      ...(opts.shareable !== undefined && { shareable: opts.shareable }),
      ...provenance,
    })
    .execute();
}

/** Transaction body for {@link createVersionFromFiles}. */
export async function createVersionIn(
  host: SkillsHost,
  orgId: string,
  actorAccountId: string | null,
  pkg: { name: string; description: string },
  manifest: SkillManifest,
  prefix: string,
  opts: CreateVersionInOptions,
): Promise<UploadedSkill> {
  const db = host.db;
  await host.orgLock.lockFor(orgId, actorAccountId, "skills.manage");
  if (opts.catalog) {
    const c = opts.catalog;
    await assertItemInstallable(db, orgId, c.itemId, c.approvedBy ?? c.itemId);
  }
  const existing = await db
    .selectFrom("skills")
    .select(["id", "current_version", "catalog_item_id", "platform_skill_id"])
    .where("org_id", "=", orgId)
    .where("scope", "=", "org")
    .where("name", "=", pkg.name)
    .where("deleted_at", "is", null)
    .forUpdate()
    .executeTakeFirst();
  // The org's own skill it promoted (ruling P3-3): its new version goes to the platform row and
  // reaches every org using it (ruling P3-4); the files were written there before this
  // transaction, for the platform version current then
  const promoted =
    existing && !opts.catalog
      ? await promotedSkillNamed(db, orgId, pkg.name, existing.id)
      : undefined;
  if (promoted !== undefined || opts.owner !== undefined) {
    return addPromotedOwnerVersionIn(
      host,
      orgId,
      actorAccountId,
      existing,
      promoted,
      pkg,
      manifest,
      opts,
    );
  }
  await assertVersionNameAllowedIn(host, orgId, pkg.name, existing, opts.catalog);
  const id = existing?.id ?? randomUUID();
  const version = (existing?.current_version ?? 0) + 1;
  // Provenance follows the latest version: catalog installs record item and version; custom
  // uploads clear it since the content is no longer from the catalog.
  const provenance = {
    catalog_item_id: opts.catalog?.itemId ?? null,
    catalog_version: opts.catalog?.version ?? null,
  };
  await upsertSkillRowIn(host, orgId, actorAccountId, id, version, existing, pkg, provenance, opts);
  await db
    .insertInto("skill_versions")
    .values({
      skill_id: id,
      version,
      manifest: JSON.stringify(manifest),
      object_prefix: prefix,
      created_by: actorAccountId,
      ...provenance,
      source_format: opts.catalog?.format ?? "capybara",
    })
    .execute();
  await audit(db, {
    actorAccountId,
    ...(opts.actorTokenId !== undefined && { actorTokenId: opts.actorTokenId }),
    orgId,
    action: existing ? "skill.version_created" : "skill.created",
    target: id,
    detail: {
      name: pkg.name,
      version,
      files: manifest.files.length,
      ...(opts.catalog && { catalog: opts.catalog }),
      ...opts.auditDetail,
    },
  });
  const row = await summaryQuery(db).where("s.id", "=", id).executeTakeFirstOrThrow();
  return { skill: summary(row), version, created: !existing };
}

/**
 * Reverts a version added by a plugin install while `version` is still current, restoring the
 * previous version's description and catalog provenance and deleting the reverted version row.
 */
export async function revertVersionIn(
  host: SkillsHost,
  orgId: string,
  skillId: string,
  version: number,
  actorAccountId: string | null,
  reason: string,
): Promise<boolean> {
  const db = host.db;
  const row = await db
    .selectFrom("skills")
    .select(["current_version", "name"])
    .where("id", "=", skillId)
    .where("org_id", "=", orgId)
    .where("deleted_at", "is", null)
    .forUpdate()
    .executeTakeFirst();
  if (!row || row.current_version !== version || version <= 1) return false;
  const prev = await db
    .selectFrom("skill_versions")
    .select(["manifest", "catalog_item_id", "catalog_version"])
    .where("skill_id", "=", skillId)
    .where("version", "=", version - 1)
    .executeTakeFirst();
  await db
    .updateTable("skills")
    .set({
      current_version: version - 1,
      ...(prev && {
        description: prev.manifest.description,
        catalog_item_id: prev.catalog_item_id,
        catalog_version: prev.catalog_version,
      }),
      updated_at: sql`now()`,
    })
    .where("id", "=", skillId)
    .where("org_id", "=", orgId)
    .execute();
  await db
    .deleteFrom("skill_versions")
    .where("skill_id", "=", skillId)
    .where("version", "=", version)
    .execute();
  await audit(db, {
    actorAccountId,
    orgId,
    action: "skill.version_reverted",
    target: skillId,
    detail: { name: row.name, version, reason },
  });
  return true;
}
