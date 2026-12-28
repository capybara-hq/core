import { sql } from "kysely";
import { onTemplatesUpgraded } from "../../automations/plugin-lifecycle.js";
import type { PermissionApproveResult } from "../../extensions/permissions.schemas.js";
import { audit } from "../../identity/audit.js";
import { notifySharedUpdate } from "../../inbox/org-notices.js";
import { afterCommit } from "../../infra/database/after-commit.js";
import { withOrgScope } from "../../infra/database/org-scope.js";
import type {
  PreparedTemplateUpdate,
  TemplateUpdateInput,
} from "../../tools/connectors.service.js";
import type { ConnectorAuth } from "../../tools/credentials.js";
import { getPath, setPath } from "../catalog-content.js";
import { markVersionApplied } from "../catalog-items.js";
import { refreshCatalogDependencyEdges } from "../dependency-edges.js";
import { EFFECT_CANDIDATES_LOCK } from "../effect-work.js";
import { reconcileEnableRequestsOf } from "../enable-requests.js";
import { PlanStale, type PreparedSync } from "../platform-components.js";
import { oweTemplateConnectors } from "../template-connector-jobs.js";
import { extensionView, itemNotFound, PLATFORM_COMPONENT_TABLE, stale } from "./helpers.js";
import type { PlatformUpgradeHost } from "./host.js";
import type {
  ConnectorChange,
  ConnectorCreate,
  OwnerMode,
  PlatformUpdateInput,
  Pre,
  UpdateActorOpts,
  UpdateDiff,
} from "./types.js";

/**
 * Locks, in sorted order and before the item (ruling P3-50), every live org the update may
 * write in: the orgs with connectors made from the plugin's connector templates, the orgs the
 * update creates connectors in (`creating`, from the diff before the transaction) and the item's
 * owner org. `acting`: the owner org an owner update acts for, locked with its admin re-checked
 * (`catalog.upload`; deleted -> 404 `org.not_found`). Returns the live orgs locked; another
 * deleted one is skipped.
 */
// org-filter: the platform plugin update locks every org holding connectors made from this
// platform item's templates before writing, keyed by platform_connector_templates.catalog_item_id
export async function lockOrgsForUpdate(
  host: PlatformUpgradeHost,
  itemId: string,
  creating: readonly string[],
  acting?: { orgId: string; actor: string },
): Promise<Set<string>> {
  const item = await host.db
    .selectFrom("catalog_items")
    .select("owner_org_id")
    .where("id", "=", itemId)
    .executeTakeFirst();
  const made = await host.db
    .selectFrom("connectors as c")
    .innerJoin("platform_connector_templates as t", "t.id", "c.platform_template_id")
    .select("c.org_id")
    .distinct()
    .where("t.catalog_item_id", "=", itemId)
    .where("c.deleted_at", "is", null)
    .execute();
  const ids = new Set([...made.map((r) => r.org_id), ...creating]);
  if (item?.owner_org_id) ids.add(item.owner_org_id);
  if (acting !== undefined) ids.add(acting.orgId);
  const live = new Set<string>();
  for (const orgId of [...ids].sort()) {
    if (orgId === acting?.orgId) {
      await withOrgScope(orgId, () =>
        host.orgLock.lockAndAuthorize(orgId, acting.actor, "catalog.upload"),
      );
      live.add(orgId);
    } else if (await host.orgLock.tryLock(orgId)) {
      live.add(orgId);
    }
  }
  return live;
}

/** `plugin.platform_update_failed`, in a transaction of its own. */
export async function auditUpdateFailureIn(
  host: PlatformUpgradeHost,
  actor: string | null,
  diff: UpdateDiff,
  f: { step: string; code: string; rolledBack: boolean },
  opts: { actorTokenId?: string },
): Promise<void> {
  await audit(host.db, {
    actorAccountId: actor,
    ...(opts.actorTokenId !== undefined && { actorTokenId: opts.actorTokenId }),
    action: "plugin.platform_update_failed",
    target: diff.itemId,
    detail: { name: diff.name, from: diff.from, to: diff.to.version, ...f },
  });
}

async function acquireCommitLocks(
  host: PlatformUpgradeHost,
  actor: string | null,
  itemId: string,
  pre: Pre,
  owner?: OwnerMode,
): Promise<Set<string>> {
  await host.xactLock.lock(EFFECT_CANDIDATES_LOCK);
  // null: the kernel itself (the bootstrap step), no super admin to re-check
  if (owner === undefined && actor !== null) await host.adminLock.lockAndAuthorize(actor);
  // The global lock order (ruling P3-50): the orgs (sorted; the acting owner org's admin
  // re-checked at its place), then the item, then its components; an org deletion locks its org
  // row, then the items it owns
  const liveOrgs = await host.lockUpdateOrgs(
    itemId,
    pre.createOrgs,
    owner && actor !== null ? { orgId: owner.orgId, actor } : undefined,
  );
  const named = await host.db
    .selectFrom("catalog_items")
    .select("name")
    .where("id", "=", itemId)
    .executeTakeFirst();
  if (!named) throw itemNotFound();
  await host.itemLock.lock(named.name);
  if (pre.recheckConsent !== undefined || pre.frozen) {
    // Take the item row before the install lock, like ExtensionAdminOps.install.
    const item = await host.db
      .selectFrom("catalog_items")
      .select("id")
      .where("id", "=", itemId)
      .where("deleted_at", "is", null)
      .forUpdate()
      .executeTakeFirst();
    if (!item) throw itemNotFound();
    await host.installLock.lock(named.name);
  }
  return liveOrgs;
}

async function recordPublisherProof(
  host: PlatformUpgradeHost,
  itemId: string,
  version: string,
  diff: UpdateDiff,
  pre: Pre,
): Promise<void> {
  if (pre.publisherProof === undefined) return;
  const { revision } = pre.publisherProof;
  if (
    diff.to.integrity !== revision.integrity ||
    diff.to.source_ref !== `official:${revision.name}@${revision.version}`
  ) {
    throw stale();
  }
  await host.db
    .updateTable("catalog_item_versions")
    .set({
      source_detail: JSON.stringify({
        ...(diff.to.source_detail as object | null),
        publisherProof: pre.publisherProof,
      }),
    })
    .where("item_id", "=", itemId)
    .where("version", "=", version)
    .execute();
}

async function applyComponentRemovals(
  host: PlatformUpgradeHost,
  diff: UpdateDiff,
  now: ReturnType<typeof sql<Date>>,
): Promise<boolean> {
  let removedConnectorTemplate = false;
  for (const c of diff.components) {
    if (c.change !== "removed" || c.id === null || c.kept !== undefined) continue;
    if (c.kind === "connector_template") removedConnectorTemplate = true;
    const table = PLATFORM_COMPONENT_TABLE[c.kind];
    await host.db
      .updateTable(table as "platform_skills")
      .set({ deleted_at: now, updated_at: now })
      .where("id", "=", c.id)
      .execute();
    // every org's pending enable requests that name it (target, subject or a follower's)
    await reconcileEnableRequestsOf(host.db, host.hints, { kind: c.kind, id: c.id }, null);
  }
  return removedConnectorTemplate;
}

async function clearPinnedCopies(
  host: PlatformUpgradeHost,
  diff: UpdateDiff,
  now: ReturnType<typeof sql<Date>>,
): Promise<void> {
  for (const c of diff.components) {
    if (c.change === "removed" || c.id === null || c.pinnedOrgs.length === 0) continue;
    if (c.kind === "skill") {
      await host.db
        .updateTable("skills")
        .set({ pinned_version: null, updated_at: now })
        .where("platform_skill_id", "=", c.id)
        .where("org_id", "in", c.pinnedOrgs)
        .where("pinned_version", "is not", null)
        .execute();
    } else if (c.kind === "agent_template") {
      await host.db
        .updateTable("agent_templates")
        .set({ pinned_version: null, updated_at: now })
        .where("platform_template_id", "=", c.id)
        .where("org_id", "in", c.pinnedOrgs)
        .where("pinned_version", "is not", null)
        .execute();
    }
  }
}

async function applyConnectorUpdates(
  host: PlatformUpgradeHost,
  actor: string | null,
  itemId: string,
  diff: UpdateDiff,
  liveOrgs: Set<string>,
  opts: UpdateActorOpts,
): Promise<void> {
  const orgs = [...new Set(diff.connectors.map((c) => c.orgId))].sort();
  for (const orgId of orgs) {
    if (!liveOrgs.has(orgId)) {
      // Locked before the item (P3-50): an org not locked then is deleted (its connectors go
      // with it), or its connector was made since, which changes what the update does
      const live = await host.db
        .selectFrom("orgs")
        .select("id")
        .where("id", "=", orgId)
        .where("deleted_at", "is", null)
        .executeTakeFirst();
      if (live === undefined) continue;
      throw stale();
    }
    for (const c of diff.connectors.filter((x) => x.orgId === orgId)) {
      const prepared = await host.prepare(actor, itemId, diff.to.version, c);
      await host.connectors.applyTemplateIn(orgId, c.id, actor, prepared, opts.actorTokenId);
    }
  }
}

async function applyConnectorCreates(
  host: PlatformUpgradeHost,
  itemId: string,
  diff: UpdateDiff,
  liveOrgs: Set<string>,
): Promise<void> {
  // Connectors of the templates the update turns on, in every org where the plugin is on (plugin
  // pages spec §5.2.3): rows only, no outbound call; a ready one's tool list is owed through the
  // outbox. Created by the kernel itself (no actor: the super admin need not be an org member)
  for (const c of diff.creates) {
    // Locked before the item (P3-50) from the diff before the transaction, which the diffHash
    // check matched: the recomputed diff names only live, locked orgs (an org deleted since
    // drops out of it and fails the hash check as stale), so this guards the invariant only
    if (!liveOrgs.has(c.orgId)) throw stale();
    await host.createTemplateConnectorIn(itemId, diff.to.version, c);
  }
  // A deferred connector writes nothing (ruling R27): the org's ensure creates it once its
  // connector extension is on there and loaded (the job retries while it is not loaded)
  for (const orgId of diff.deferredOrgs) await oweTemplateConnectors(host.outbox, host.db, orgId);
}

// org-filter: one version for the deployment moves every live org install of this platform catalog
// item to the target version in the update transaction, keyed by item_id
async function moveOrgInstallsVersion(
  host: PlatformUpgradeHost,
  itemId: string,
  version: string,
): Promise<void> {
  await host.db
    .updateTable("plugin_installs")
    .set({ version })
    .where("item_id", "=", itemId)
    .where("version", "is not", null)
    .execute();
}

async function finalizeCatalogAndAudit(
  host: PlatformUpgradeHost,
  actor: string | null,
  itemId: string,
  diff: UpdateDiff,
  pre: Pre,
  opts: UpdateActorOpts,
  removedConnectorTemplate: boolean,
  owner?: OwnerMode,
): Promise<{ diff: UpdateDiff; grant?: PermissionApproveResult["grant"] }> {
  const t = host.db;
  // One version for the deployment: every live org install of the plugin moves with it (one
  // still installing too; an install marked installed later records the platform version
  // current at its commit, PluginInstaller.markInstalled)
  await moveOrgInstallsVersion(host, itemId, diff.to.version);
  if (owner !== undefined) {
    // An org's version becomes its latest once applied
    await t
      .updateTable("catalog_items")
      .set({ latest_version: diff.to.version })
      .where("id", "=", itemId)
      .execute();
    await markVersionApplied(t, itemId, diff.to.version);
  }
  await refreshCatalogDependencyEdges(t);
  // its members' automations follow the templates of the version now serving (spec §4.5)
  const served = await t
    .selectFrom("catalog_item_versions")
    .select("automation_templates")
    .where("item_id", "=", itemId)
    .where("version", "=", diff.to.version)
    .executeTakeFirst();
  await onTemplatesUpgraded(
    t,
    host.outbox,
    diff.name,
    (served?.automation_templates ?? []).map((x) => ({ name: x.template.name, hash: x.hash })),
  );
  if (removedConnectorTemplate) {
    afterCommit(() => host.events.emit("catalog.org-intent-changed", {}));
  }
  // The orgs using a shared org-owned plugin are told, one notice per plugin (a platform-owned
  // plugin tells nobody); a plugin never synced before has no version to come from
  if (diff.from !== null) {
    await notifySharedUpdate(
      t,
      host.hints,
      { kind: "plugin", id: itemId },
      { name: diff.name, from: diff.from, to: diff.to.version },
    );
  }
  await audit(t, {
    actorAccountId: actor,
    ...(opts.actorTokenId !== undefined && { actorTokenId: opts.actorTokenId }),
    action: "plugin.platform_updated",
    target: itemId,
    detail: {
      name: diff.name,
      from: diff.from,
      to: diff.to.version,
      ...(owner !== undefined && { ownerOrgId: owner.orgId }),
      components: diff.components.map((c) => ({
        kind: c.kind,
        name: c.name,
        change: c.change,
        ...(c.kept !== undefined && { kept: true }),
        ...(c.pinnedOrgs.length > 0 && c.change !== "removed" && { unpinned: c.pinnedOrgs }),
      })),
      ...(diff.extension && {
        extension: extensionView(diff.extension, pre.approval === undefined),
      }),
      connectors: diff.connectors.map((c) => ({
        orgId: c.orgId,
        id: c.id,
        credentialsReset: c.credentialsReset,
      })),
      ...(diff.deferredOrgs.length > 0 && {
        deferredConnectors: diff.connectorOrgs.flatMap((o) =>
          o.deferred.map((d) => ({ orgId: o.orgId, templateId: d.templateId, kind: d.kind })),
        ),
      }),
      ...opts.auditDetail,
    },
  });
  // The scope sync of the item and its dependencies is owed with the update (outbox spec §8.1)
  for (const id of [itemId, ...diff.dependencies]) await host.sync.enqueueItem(id);
  // The acknowledged revision's grant commits with the update or not at all (#1512)
  if (pre.approval !== undefined && actor !== null) {
    const grant = await host.permissions.approvePrepared(actor, pre.approval, {
      ...(opts.actorTokenId !== undefined && { actorTokenId: opts.actorTokenId }),
    });
    return { diff, grant };
  }
  return { diff };
}

/**
 * The update's transaction: the super admin re-checked, the diff recomputed under the item name's
 * lock, then every write. Returns the diff it applied.
 */
export async function commitUpdateIn(
  host: PlatformUpgradeHost,
  actor: string | null,
  itemId: string,
  input: PlatformUpdateInput,
  opts: UpdateActorOpts,
  pre: Pre,
  prepared: PreparedSync,
  owner?: OwnerMode,
): Promise<{ diff: UpdateDiff; grant?: PermissionApproveResult["grant"] }> {
  if (owner !== undefined && actor === null) {
    throw new Error("an owner update needs the acting account");
  }
  const liveOrgs = await acquireCommitLocks(host, actor, itemId, pre, owner);
  const apply = async (): Promise<{
    diff: UpdateDiff;
    grant?: PermissionApproveResult["grant"];
  }> => {
    const diff = await host.diff(itemId, input.version, {
      pre,
      ...(owner && { owner }),
    });
    if (diff.diffHash !== input.diffHash) throw stale();
    if (!pre.frozen) await pre.recheckConsent?.();

    await recordPublisherProof(host, itemId, input.version, diff, pre);

    // The platform versions (files copied before the transaction; rows only here)
    try {
      await host.platform.applySyncIn(prepared);
    } catch (e) {
      if (e instanceof PlanStale) throw stale();
      throw e;
    }

    const now = sql<Date>`now()`;
    const removedConnectorTemplate = await applyComponentRemovals(host, diff, now);
    await clearPinnedCopies(host, diff, now);
    await applyConnectorUpdates(host, actor, itemId, diff, liveOrgs, opts);
    await applyConnectorCreates(host, itemId, diff, liveOrgs);
    return finalizeCatalogAndAudit(
      host,
      actor,
      itemId,
      diff,
      pre,
      opts,
      removedConnectorTemplate,
      owner,
    );
  };
  if (!pre.frozen) return apply();
  let result: Awaited<ReturnType<typeof apply>> | undefined;
  const grant = await pre.frozen.publish(async () => {
    result = await apply();
  });
  if (!result) throw stale();
  return grant ? { ...result, grant } : result;
}

/**
 * The template update of one connector: the new endpoint preset with the org's values at the
 * editable paths, the auth preset and default policies; credentials cleared (no new ones: they
 * are the org's) when the credential shape changed.
 */
export async function prepareConnectorTemplateUpdate(
  host: PlatformUpgradeHost,
  actor: string | null,
  itemId: string,
  version: string,
  c: ConnectorChange,
): Promise<PreparedTemplateUpdate> {
  const template = c.file.template;
  const endpoint = structuredClone(template.endpoint) as Record<string, unknown>;
  for (const e of template.editableEndpoint ?? []) {
    const v = getPath(c.endpoint, e);
    if (v !== undefined) setPath(endpoint, e, v);
  }
  const input: TemplateUpdateInput = {
    endpoint,
    auth: template.auth as unknown as ConnectorAuth,
    ...(template.git !== undefined && { git: template.git }),
    template: {
      itemId,
      version,
      templateId: c.templateId,
      ...(template.defaultToolPolicies !== undefined && {
        defaultToolPolicies: template.defaultToolPolicies,
      }),
    },
    resetCredentials: false,
  };
  // Checked without credentials (nothing outbound); a changed shape then clears the old ones
  const prepared = await host.connectors.prepareTemplateUpdate(actor, c.connector, input);
  return c.credentialsReset
    ? { ...prepared, input: { ...prepared.input, resetCredentials: true } }
    : prepared;
}

/**
 * Creates the connector of a template the update turns on in an org, in the update's
 * transaction (the org row locked): as an install creates it (`PluginInstaller.planConnector`,
 * `ConnectorsService.createDeferredIn`: no outbound call, `needs_config` when the template needs
 * an org credential or OAuth client), by the kernel itself, and recorded on the org's live
 * install of the plugin when there is one (a builtin plugin has none).
 */
export async function createTemplateConnectorInTx(
  host: PlatformUpgradeHost,
  itemId: string,
  version: string,
  c: ConnectorCreate,
): Promise<void> {
  const ci = host.installer.planConnector(
    null,
    { itemId, version },
    { id: c.templateId, file: c.file },
    "",
    undefined,
  );
  const connectorId = await host.connectors.createDeferredIn(c.orgId, null, ci, {
    auditDetail: { via: "platform_update" },
  });
  await host.installer.recordTemplateConnectorIn(c.orgId, itemId, connectorId, c.templateId);
}
