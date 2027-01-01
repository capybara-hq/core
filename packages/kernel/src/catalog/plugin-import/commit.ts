import { pluginDescription } from "@capybara-hq/plugin-sdk";
import { sql } from "kysely";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import type { ApiError } from "../../errors.js";
import { type ExtensionPackage, permissionSetOfPackage } from "../../extensions/package.js";
import type {
  FullAccessAcknowledgement,
  RevisionGrantOutcome,
  RevisionReview,
} from "../../extensions/revision-review.js";
import { canonicalJson } from "../../tools/canonical-json.js";
import {
  assertOrgsExist,
  assertPluginNameOwner,
  markVersionApplied,
  writeCatalogVersion,
} from "../catalog-items.js";
import { refreshCatalogDependencyEdges } from "../dependency-edges.js";
import { EFFECT_CANDIDATES_LOCK, oweEffectWork } from "../effect-work.js";
import { assertNameFree, assertPackageFree, assertShareable } from "../ownership.js";
import { PlanStale, type PreparedSync } from "../platform-components.js";
import { OFFICIAL_MARKETPLACE_ID, officialPublisherProofMode } from "../publisher-policy.js";
import { hasImportRequests, resolveImportRequests } from "../request-rules.js";
import { assertNameNotReserved } from "../reserved-names.js";
import type { PluginScope } from "../scope.js";
import { addScopeOrg } from "../scope-orgs.js";
import { writeScope } from "../scope-writer.js";
import { shareGate } from "../share-gate.js";
import {
  actionOf,
  assertCustomContent,
  assertDowngradable,
  notFound,
  ownStaging,
  pluginReviewHash,
  reviewStale,
} from "./helpers.js";
import type {
  CommitInput,
  CommitResult,
  CommitScope,
  ImportActorOpts,
  PluginImportHost,
  StagedPlugin,
} from "./host.js";
import type { ImportOwner, PluginReview, PluginReviewExtension } from "./types.js";

async function recheckExtensionInCommit(
  host: PluginImportHost,
  t: KernelSchemaDb,
  reviewed: PluginReviewExtension,
  review: PluginReview,
  staged: StagedPlugin,
  stored: ExtensionPackage | undefined,
  stale: () => ApiError,
): Promise<PluginReviewExtension> {
  // The same per-name advisory lock as ExtensionAdminOps.install; under it the action is
  // recomputed from the current deployment state (installed / upgraded / swapped since the
  // review -> stale)
  await host.installLock.lock(reviewed.name);
  const now: PluginReviewExtension = {
    ...reviewed,
    ...actionOf(
      await host.extensionState(reviewed.name, staged.packageName as string),
      reviewed.sha256,
      reviewed.version,
    ),
  };
  if (pluginReviewHash({ ...review, extension: now }, staged.files) !== review.reviewHash) {
    throw stale();
  }
  // A foreseeable deploy failure (a downgrade to a version with unrun migrations) is refused
  // before anything is written
  if (now.action === "upgrade" && stored) {
    await assertDowngradable(
      now,
      stored.migrationSql,
      host.extensionDbIdentity,
      host.config.get().db.connectTimeoutMs,
    );
  }
  if (now.action === "install" || now.action === "upgrade") {
    await t
      .insertInto("extension_name_owners")
      .values({ name: now.name, package_name: staged.packageName as string })
      .onConflict((oc) => oc.column("name").doNothing())
      .execute();
    await assertPluginNameOwner(t, now.name, staged.packageName);
  }
  return now;
}

async function readActualScopeInCommit(
  t: KernelSchemaDb,
  existing: { id: string; scope: PluginScope } | undefined,
  scope: CommitScope,
): Promise<{ scope: PluginScope; orgs: string[] }> {
  if (existing === undefined) return scope;
  // org-filter: the existing item's whole named list (spans orgs), keyed by its item id
  const rows = await t
    .selectFrom("catalog_item_scope_orgs")
    .select("org_id")
    .where("item_id", "=", existing.id)
    .orderBy("org_id")
    .execute();
  return {
    scope: existing.scope,
    orgs: rows.map((r) => r.org_id),
  };
}

async function verifyRetryInCommit(
  t: KernelSchemaDb,
  existing: { id: string } | undefined,
  staged: StagedPlugin,
  stale: () => ApiError,
): Promise<string> {
  // An org's own version imported already (pre-flight F4): nothing to write, the caller
  // retries its update; it must still be there as reviewed
  const v =
    existing === undefined
      ? undefined
      : await t
          .selectFrom("catalog_item_versions")
          .select("version")
          .where("item_id", "=", existing.id)
          .where("version", "=", staged.version)
          .where("content_digest", "=", staged.contentDigest)
          .executeTakeFirst();
  if (existing === undefined || existing.id !== staged.itemId || v === undefined) throw stale();
  return existing.id;
}

async function applyCreatedScopeAndRequests(
  host: PluginImportHost,
  t: KernelSchemaDb,
  params: {
    created: boolean;
    itemId: string;
    stagingId: string;
    scope: CommitScope;
    actor: string | null;
    opts: ImportActorOpts;
  },
): Promise<void> {
  const { created, itemId, stagingId, scope, actor, opts } = params;
  const { owner } = scope;
  // A new item gets the scope chosen in the review; a new version keeps the item's scope, its
  // org list and its scope version (prepare reuses the live item's id, so the id cannot tell)
  if (created) {
    if (owner !== undefined) {
      await t
        .updateTable("catalog_items")
        .set({
          owner_org_id: owner.orgId,
          shareable: scope.shareable === true,
          shown_to_others: false,
        })
        .where("id", "=", itemId)
        .execute();
    }
    await writeScope(t, host.hints, {
      kind: "plugin",
      id: itemId,
      scope: scope.scope,
      orgs: scope.orgs,
    });
  }
  // The org requests this staging answers resolve with the confirm; on an item that existed
  // already (imported meanwhile) a `named` scope gains their orgs. An org-owned item held back by
  // the share gate fails closed before any request is marked (ruling P3-26; P3-14 refuses a
  // super admin import of an org-owned name, so this should not be reached)
  const item = created
    ? undefined
    : await t
        .selectFrom("catalog_items")
        .select(["id", "name", "scope", "builtin", "owner_org_id", "shareable"])
        .where("id", "=", itemId)
        .forUpdate()
        .executeTakeFirstOrThrow();
  if (item !== undefined && !shareGate(item) && (await hasImportRequests(t, stagingId))) {
    assertShareable(item);
  }
  const requestOrgs = await resolveImportRequests(t, host.hints, stagingId, itemId, actor, opts);
  if (item !== undefined) {
    for (const org of requestOrgs) await addScopeOrg(t, host.hints, actor, item, org, opts);
  }
}

async function confirmRevisionGrantInCommit(
  host: PluginImportHost,
  revision: RevisionReview,
  itemId: string,
  stored: ExtensionPackage | undefined,
  actor: string | null,
  opts: ImportActorOpts,
  ack: FullAccessAcknowledgement | undefined,
  stale: () => ApiError,
): Promise<RevisionGrantOutcome> {
  if (stored === undefined) throw stale();
  const approvalScope = await host.itemApprovalScope(itemId);
  if (canonicalJson(approvalScope) !== canonicalJson(revision.preparedScope)) throw stale();
  const outcome = await host.revisionReviews.confirm({
    actor,
    actorTokenId: opts.actorTokenId,
    prepared: revision,
    pkg: stored,
    set: permissionSetOfPackage(stored),
    approvalScope,
    ack,
    requireConfirmable: true,
    replaceScope: true,
    ...(opts.operator && { operator: true }),
  });
  if (outcome === "stale") throw stale();
  return outcome;
}

async function applyFirstVersionInCommit(
  host: PluginImportHost,
  itemId: string,
  version: string,
  prepared: PreparedSync | undefined,
  stale: () => ApiError,
): Promise<void> {
  if (prepared?.plan.itemId !== itemId || prepared.plan.version !== version) {
    throw stale();
  }
  try {
    await host.platform.applySyncIn(prepared);
  } catch (e) {
    if (e instanceof PlanStale) throw stale();
    throw e;
  }
}

async function oweCommitEffectWork(
  host: PluginImportHost,
  t: KernelSchemaDb,
  itemId: string,
  owner: ImportOwner | undefined,
): Promise<void> {
  const item = await t
    .selectFrom("catalog_items")
    .select("scope")
    .where("id", "=", itemId)
    .executeTakeFirstOrThrow();
  if (item.scope !== "optional" || owner !== undefined) {
    await oweEffectWork(host.outbox, t, { itemIds: [itemId] });
  }
}

async function consumeStagingRowInCommit(
  t: KernelSchemaDb,
  c: CommitInput,
  owner: ImportOwner | undefined,
  stale: () => ApiError,
): Promise<void> {
  const { stagingId, src } = c;
  // The settings writer takes the same super-admin lock. A staged pin-only import
  // must be reviewed again if the platform switches to require before commit.
  if (
    src.kind === "marketplace" &&
    src.marketplaceId === OFFICIAL_MARKETPLACE_ID &&
    !c.publisherRechecked &&
    (await officialPublisherProofMode(t)) === "require"
  ) {
    throw stale();
  }
  // org-filter: ownStaging(owner) pins the row to the caller's org (org_id NULL for the platform)
  const used = await t
    .deleteFrom("plugin_import_staging")
    .where("id", "=", stagingId)
    .where("expires_at", ">", sql<Date>`now()`)
    .where(ownStaging(owner))
    .returning("id")
    .executeTakeFirst();
  if (!used) throw notFound();
}

function buildVersionWriteInput(params: {
  actor: string | null;
  c: CommitInput;
  owner: ImportOwner | undefined;
  opts: ImportActorOpts;
  actual: { scope: PluginScope; orgs: string[] };
  now: PluginReviewExtension | undefined;
}): Parameters<typeof writeCatalogVersion>[1] {
  const { actor, c, owner, opts, actual, now } = params;
  const { stagingId, review, staged, src, manifest: m } = c;
  const reviewed = review.extension;
  const publisherProof =
    src.detail && "registry" in src.detail ? src.detail.publisherProof : undefined;
  return {
    // an org's version becomes its latest only when applied or confirmed (P3-34)
    ...(owner !== undefined && { keepLatest: true }),
    actor,
    ...(opts.actorTokenId !== undefined && { actorTokenId: opts.actorTokenId }),
    name: m.name,
    packageName: staged.packageName,
    version: staged.version,
    contentDigest: staged.contentDigest,
    manifest: m,
    appearanceOrder: staged.appearanceOrder ?? null,
    listing: {
      publisher: m.publisher,
      description: pluginDescription(m.description).en,
      displayName: m.displayName ?? null,
    },
    newItemId: staged.itemId,
    source: {
      source: src.kind,
      ref: src.ref,
      ...(src.integrity !== undefined && { integrity: src.integrity }),
      ...(src.detail !== undefined && { detail: src.detail }),
    },
    ...(src.marketplaceId !== undefined && { marketplaceId: src.marketplaceId }),
    objectPrefix: c.objectPrefix,
    extensionSha256: reviewed?.sha256 ?? null,
    files: staged.files,
    size: staged.size,
    sourceFormat: staged.sourceFormat ?? "capybara",
    translation: staged.translation ?? null,
    licenseText: staged.licenseText ?? null,
    licenseTruncated: staged.licenseTruncated === true,
    automationTemplates: (review.automationTemplates ?? []).map(({ template, hash }) => ({
      template,
      hash,
    })),
    auditDetail: {
      stagingId,
      ...(publisherProof !== undefined ? { publisherProof } : {}),
      scope: actual.scope,
      ...(actual.scope === "named" && { orgs: actual.orgs }),
      ...(now && { extension: { name: now.name, version: now.version, action: now.action } }),
    },
  };
}

/**
 * The confirm's transaction body: the staging row consumed, the extension's action recomputed
 * under its install lock (stale -> `plugin.review_stale`), its grant confirmed, and the catalog
 * version written under the item name's lock.
 */
export async function commitStagingIn(
  host: PluginImportHost,
  actor: string | null,
  c: CommitInput,
  scope: CommitScope,
  stored: ExtensionPackage | undefined,
  opts: ImportActorOpts,
  prepared: PreparedSync | undefined,
  updateFollows: boolean,
  ack: FullAccessAcknowledgement | undefined,
): Promise<CommitResult> {
  const { stagingId, review, staged, manifest: m } = c;
  const reviewed = review.extension;
  const stale = () => reviewStale(review);
  const { owner } = scope;
  await host.xactLock.lock(EFFECT_CANDIDATES_LOCK);
  await host.authorizeActor(actor, owner);
  const t = host.db;
  await consumeStagingRowInCommit(t, c, owner, stale);
  if (owner !== undefined) {
    await assertCustomContent(t, {
      skills: review.skills,
      agentTemplates: review.agentTemplates ?? [],
      templates: review.connectorTemplates,
    });
  }
  await assertOrgsExist(t, scope.orgs);
  // Checked again before this upload claims anything (ruling P3-51)
  if (owner !== undefined) await assertPackageFree(t, staged.packageName, owner.orgId);
  // The item's name lock and its live row before the extension's install lock: the global lock
  // order is the item, then the install lock (ruling P3-50; ExtensionAdminOps.install locks the
  // source item row before the install lock, an org deletion its items before it). Taken after
  // the install lock instead, a confirmation of an org upload racing a replacement upload
  // deadlocks (40P01).
  await host.itemLock.lock(m.name);
  // The scope the audit records: the review's for a new item, the item's own for a new version
  // of a live item (which keeps its scope)
  const existing = await t
    .selectFrom("catalog_items")
    .select(["id", "scope"])
    .where("name", "=", m.name)
    .where("deleted_at", "is", null)
    .forUpdate()
    .executeTakeFirst();
  const now = reviewed
    ? await recheckExtensionInCommit(host, t, reviewed, review, staged, stored, stale)
    : undefined;
  // Under the name's lock: the first confirm of a name wins, a later one of another owner is
  // refused naming it, before anything of it is written (P3-14)
  await assertNameFree(t, m.name, owner?.orgId ?? null);
  if (owner !== undefined) {
    await assertNameNotReserved(t, m.name);
    await host.resolveDependencies(m, owner);
  }
  const actual = await readActualScopeInCommit(t, existing, scope);
  if (staged.retry === true) {
    const itemId = await verifyRetryInCommit(t, existing, staged, stale);
    return { itemId, created: false, now };
  }
  const {
    id: itemId,
    created,
    selectedVersionChanged,
  } = await writeCatalogVersion(t, buildVersionWriteInput({ actor, c, owner, opts, actual, now }));
  await applyCreatedScopeAndRequests(host, t, { created, itemId, stagingId, scope, actor, opts });
  // The revision grant, under the extension's install lock, for the scope the item has after this
  // confirm, the orgs of the import requests it answers included
  const grant =
    now?.revision !== undefined
      ? await confirmRevisionGrantInCommit(
          host,
          now.revision,
          itemId,
          stored,
          actor,
          opts,
          ack,
          stale,
        )
      : undefined;
  if (owner !== undefined && created) await markVersionApplied(t, itemId, staged.version);
  if (created) await applyFirstVersionInCommit(host, itemId, staged.version, prepared, stale);
  // The commit owes the item's scope sync when its scope turns it on by itself (`all` or
  // `named`; an org's own item always), unless an extension is to be installed or upgraded: then
  // its deploy owes it (`oweDeployedExtensionSync`), so no sync runs before it is enabled; or a
  // platform update to this version follows: its commit owes it
  const deploys = now !== undefined && now.action !== "keep";
  if (!deploys && !updateFollows) await oweCommitEffectWork(host, t, itemId, owner);
  if (selectedVersionChanged) await refreshCatalogDependencyEdges(t);
  return {
    itemId,
    created,
    now,
    ...(grant !== undefined && { grant }),
  };
}
