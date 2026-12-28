import { sql } from "kysely";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { ApiError } from "../../errors.js";
import { audit } from "../../identity/audit.js";
import { acctTopic } from "../../invalidation/hints.js";
import type { MarketplaceImportResult } from "../catalog.service.js";
import { type EnableDecision, withEnableDecision } from "../enable-decision.js";
import { type EnableLive, resolveSubject, settleRequestRows } from "../enable-requests.js";
import {
  decodeModelId,
  type EnableRequestDetail,
  type EnableTarget,
  readEnableDetail,
  sameTarget,
} from "../enable-targets.js";
import { DEPLOYMENT_KINDS, publishRequestHints } from "../request-hints.js";
import type { RequestActorOpts } from "../request-rules.js";
import {
  alreadyDecided,
  DECIDED_STATUSES,
  decidedForRequester,
  enableStale,
  itemDisabled,
  ORG_KINDS,
  requestNotFound,
  UUID_RE,
} from "./helpers.js";
import type { RequestsHost } from "./host.js";
import type {
  CatalogDecision,
  CatalogRequestKind,
  CatalogRequestView,
  DecisionSide,
  OrgDecisionResult,
  PendingDeploymentRow,
} from "./types.js";

/** An org admin decides a member's `enable` or `connector_setup` request (`catalog.decide`). */
export async function decideOrgFlow(
  host: RequestsHost,
  orgId: string,
  actor: string,
  requestId: string,
  decision: CatalogDecision,
  opts: RequestActorOpts,
): Promise<OrgDecisionResult> {
  if (!UUID_RE.test(requestId)) throw requestNotFound();
  if (decision.approve) {
    const detail = await host.pendingOrgRequest(orgId, actor, requestId);
    return host.approveEnable(orgId, actor, requestId, detail, opts);
  }
  await host.writeDecision(requestId, actor, decision, opts, { orgId });
  return { request: await host.view(requestId), notice: null };
}

/**
 * Approves an enable request (spec: checked again at decision). While the stored target is
 * still the subject's owning switch, its ordinary writer is called with the approval in scope
 * ({@link withEnableDecision}).
 */
export async function approveEnableFlow(
  host: RequestsHost,
  orgId: string,
  actor: string,
  requestId: string,
  detail: EnableRequestDetail,
  opts: RequestActorOpts,
): Promise<OrgDecisionResult> {
  const subject = detail.subject ?? detail.target;
  const live = await host.liveFor(orgId, [subject]);
  const resolved = await resolveSubject(host.db, orgId, subject, true, live);
  if (resolved.ok && sameTarget(resolved.target, detail.target)) {
    const d: EnableDecision = {
      orgId,
      requestId,
      target: detail.target,
      actor,
      actorTokenId: opts.actorTokenId,
      auditDetail: { requestId, ...opts.auditDetail },
    };
    await withEnableDecision(d, () =>
      host.applyEnable(orgId, actor, requestId, detail.target, opts),
    );
    // the committed row says what the writer's transaction decided (a rolled-back write, e.g.
    // a failed install, left it pending and threw)
    const after = await host.db
      .selectFrom("catalog_requests")
      .select(["status", "detail"])
      .where("id", "=", requestId)
      .where("org_id", "=", orgId)
      .executeTakeFirstOrThrow();
    // decided by someone else meanwhile (this writer had nothing to write)
    if (after.status !== "pending" && d.settled !== true) throw alreadyDecided();
    if (after.status === "approved") {
      return { request: await host.view(requestId), notice: null };
    }
    if (after.status === "cancelled") {
      // the switch is on, but the member's item needs another switch now
      return { request: await host.view(requestId), notice: "needs_another_switch" };
    }
    if (after.status !== "pending") throw alreadyDecided();
  }
  const why = await host.finishEnable(orgId, actor, requestId, live, opts);
  if (why !== null) throw enableStale(why);
  return { request: await host.view(requestId), notice: null };
}

/**
 * Turns an approved enable request's target on through the ordinary switch writer of its kind,
 * as the deciding admin (each re-checks its own rules and role under the org row lock).
 */
export async function applyEnableTarget(
  host: RequestsHost,
  orgId: string,
  actor: string,
  requestId: string,
  target: EnableTarget,
  opts: RequestActorOpts,
): Promise<void> {
  const auditDetail = { requestId, ...opts.auditDetail };
  switch (target.kind) {
    case "plugin":
      await host.orgCatalog.setSwitch(
        orgId,
        actor,
        target.id,
        { enabled: true },
        opts.actorTokenId,
        auditDetail,
      );
      return;
    case "extension":
      await host.orgExtensions.put(orgId, target.id, { enabled: true }, actor, opts.actorTokenId, {
        auditDetail,
      });
      return;
    case "skill":
    case "agent_template":
    case "connector_template":
      await host.components.setSwitch(
        orgId,
        actor,
        target.kind,
        target.id,
        { enabled: true },
        opts.actorTokenId,
        auditDetail,
      );
      return;
    case "model": {
      const ref = decodeModelId(target.id);
      if (ref === null) throw new ApiError("model.not_found", "Model not found");
      await host.models.setOrg(
        orgId,
        ref.provider,
        { disable: [], enable: [ref.model] },
        { accountId: actor, tokenId: opts.actorTokenId, auditDetail },
      );
      return;
    }
    case "connector":
      await host.connectors.update(
        orgId,
        target.id,
        actor,
        { status: "active" },
        opts.actorTokenId,
        auditDetail,
      );
      return;
  }
}

/**
 * Decides an enable request whose writer recorded nothing, under the org row lock and the
 * request row FOR UPDATE. Returns why it was cancelled, else null.
 */
export async function finishEnableIn(
  host: RequestsHost,
  orgId: string,
  actor: string,
  requestId: string,
  live: EnableLive,
  opts: RequestActorOpts,
): Promise<string | null> {
  await host.orgLock.lockAndAuthorize(orgId, actor, "catalog.decide");
  const row = await host.db
    .selectFrom("catalog_requests")
    .select(["id", "status", "detail", "item_id"])
    .where("id", "=", requestId)
    .where("org_id", "=", orgId)
    .where("kind", "=", "enable")
    .forUpdate()
    .executeTakeFirst();
  if (!row) throw requestNotFound();
  if (row.status !== "pending") throw alreadyDecided();
  const detail = readEnableDetail(row.detail);
  if (detail === null) throw requestNotFound();
  const outcomes = await settleRequestRows(
    host.db,
    host.hints,
    orgId,
    [row],
    { kind: "final" },
    () => ({
      actor,
      actorTokenId: opts.actorTokenId,
      auditDetail: { requestId, ...opts.auditDetail },
    }),
  );
  if (outcomes.get(requestId) === "approved") return null;
  const now = await resolveSubject(host.db, orgId, detail.subject ?? detail.target, true, live);
  return now.ok ? "another switch has to be turned on first" : now.error.message;
}

export async function loadPendingOrgRequest(
  host: RequestsHost,
  orgId: string,
  actor: string,
  requestId: string,
): Promise<EnableRequestDetail> {
  await host.orgLock.lockAndAuthorize(orgId, actor, "catalog.decide");
  const row = await host.db
    .selectFrom("catalog_requests")
    .select(["item_id", "status", "kind", "detail"])
    .where("id", "=", requestId)
    .where("org_id", "=", orgId)
    .where("kind", "in", [...ORG_KINDS])
    .executeTakeFirst();
  if (!row) throw requestNotFound();
  if (row.status !== "pending") throw alreadyDecided();
  if (row.kind === "connector_setup") {
    throw new ApiError(
      "catalog.request_invalid",
      "A connector setup request is resolved by binding the agent's connectors; reject it to refuse",
    );
  }
  const detail = readEnableDetail(row.detail);
  if (detail === null) throw requestNotFound();
  return detail;
}

/** A super admin decides an `access` or `import` request. */
export async function decideDeploymentFlow(
  host: RequestsHost,
  actor: string,
  requestId: string,
  decision: CatalogDecision,
  opts: RequestActorOpts,
): Promise<{ request: CatalogRequestView; import?: MarketplaceImportResult }> {
  if (!UUID_RE.test(requestId)) throw requestNotFound();
  const row = await host.pendingDeploymentRequest(actor, requestId);
  if (decision.approve && row.kind === "import") return host.approveImport(actor, requestId, opts);
  await host.writeDecision(requestId, actor, decision, opts, { deployment: true });
  return { request: await host.view(requestId) };
}

/** Approves an `import` request, serialized across replicas by `@WithLock` on the service. */
export async function approveImportFlow(
  host: RequestsHost,
  actor: string,
  requestId: string,
  opts: RequestActorOpts,
): Promise<{ request: CatalogRequestView; import?: MarketplaceImportResult }> {
  const row = await host.pendingDeploymentRequest(actor, requestId);
  if (row.marketplace_id === null || row.entry_name === null) {
    throw new ApiError(
      "catalog.request_invalid",
      "The marketplace of this request was deleted; reject it",
    );
  }
  const existing = await host.db
    .selectFrom("catalog_items as i")
    .innerJoin("catalog_item_versions as v", "v.item_id", "i.id")
    .select("i.id")
    .where("i.name", "=", row.entry_name)
    .where("i.deleted_at", "is", null)
    .where("v.version", "=", row.entry_version ?? "")
    .executeTakeFirst();
  if (existing) {
    await host.writeDecision(requestId, actor, { approve: true }, opts, {
      deployment: true,
      grantItem: existing.id,
    });
    return { request: await host.view(requestId) };
  }
  if (row.staging_id !== null) {
    const staged = await host.pluginImport.staged(row.staging_id).catch(() => undefined);
    if (staged) {
      return {
        request: await host.view(requestId),
        import: {
          stagingId: staged.stagingId,
          review: staged.review,
          permissionsMismatch: staged.permissionsMismatch ?? null,
        },
      };
    }
  }
  const prepared = await host.catalog.importFromMarketplace(
    actor,
    {
      marketplaceId: row.marketplace_id,
      name: row.entry_name,
      ...(row.entry_version !== null && { version: row.entry_version }),
    },
    opts,
  );
  await host.linkStaging(actor, requestId, prepared.stagingId, opts);
  return { request: await host.view(requestId), import: prepared };
}

/** A pending `access` / `import` request (the row locked; the super admin re-checked). */
export async function loadPendingDeploymentRequest(
  host: RequestsHost,
  actor: string,
  requestId: string,
): Promise<PendingDeploymentRow> {
  await host.adminLock.lockAndAuthorize(actor);
  // org-filter: super admin decides deployment requests of every org (adminLock just above)
  const row = await host.db
    .selectFrom("catalog_requests")
    .select(["kind", "status", "marketplace_id", "entry_name", "entry_version", "staging_id"])
    .where("id", "=", requestId)
    .where("kind", "in", [...DEPLOYMENT_KINDS])
    .forUpdate()
    .executeTakeFirst();
  if (!row) throw requestNotFound();
  if (row.status !== "pending") throw alreadyDecided();
  return row;
}

/** Links a still pending `import` request to its prepared staging. */
export async function linkImportStagingIn(
  host: RequestsHost,
  actor: string,
  requestId: string,
  stagingId: string,
  opts: RequestActorOpts,
): Promise<void> {
  await host.adminLock.lockAndAuthorize(actor);
  // org-filter: super admin links any org's import request (adminLock just above)
  const row = await host.db
    .selectFrom("catalog_requests")
    .select(["org_id", "status", "entry_name", "requested_by", "kind"])
    .where("id", "=", requestId)
    .forUpdate()
    .executeTakeFirstOrThrow();
  if (row.status !== "pending") throw alreadyDecided();
  await host.db
    .updateTable("catalog_requests")
    .set({ staging_id: stagingId })
    .where("id", "=", requestId)
    .where("org_id", "=", row.org_id)
    .execute();
  // the request views carry the pending staging (the platform inbox's and the requester's)
  publishRequestHints(host.hints, [row]);
  await audit(host.db, {
    actorAccountId: actor,
    ...(opts.actorTokenId !== undefined && { actorTokenId: opts.actorTokenId }),
    orgId: row.org_id,
    action: "catalog.request_import_prepared",
    target: requestId,
    detail: { name: row.entry_name, stagingId },
  });
}

/** Applies the org scope grant owed by an approved `access` or already-imported `import` request. */
async function applyApprovalGrant(
  host: RequestsHost,
  t: KernelSchemaDb,
  row: { org_id: string; item_id: string | null; kind: CatalogRequestKind },
  requestId: string,
  actor: string,
  opts: RequestActorOpts,
  grantItem: string | undefined,
): Promise<void> {
  if (row.kind === "access" && row.item_id !== null) {
    const item = await t
      .selectFrom("catalog_items")
      .select(["deleted_at", "disabled"])
      .where("id", "=", row.item_id)
      .executeTakeFirst();
    if (!item || item.deleted_at !== null || item.disabled) throw itemDisabled();
    const org = await t
      .selectFrom("orgs")
      .select("deleted_at")
      .where("id", "=", row.org_id)
      .executeTakeFirst();
    if (!org || org.deleted_at !== null) throw requestNotFound();
    await host.scope.addOrg(actor, row.item_id, row.org_id, { ...opts, requestId });
  }
  // An `import` request whose entry is in the catalog already: the org joins that item's list
  if (row.kind === "import" && grantItem !== undefined) {
    await host.scope.addOrg(actor, grantItem, row.org_id, { ...opts, requestId });
  }
}

/**
 * Writes a decision (the request row FOR UPDATE): org side (`orgId`: the org admin re-checked,
 * `enable` only) or deployment side (the super admin re-checked, `access` / `import`).
 */
export async function writeDecisionIn(
  host: RequestsHost,
  requestId: string,
  actor: string,
  decision: CatalogDecision,
  opts: RequestActorOpts,
  side: DecisionSide,
): Promise<void> {
  const t = host.db;
  if ("orgId" in side) await host.orgLock.lockAndAuthorize(side.orgId, actor, "catalog.decide");
  else await host.adminLock.lockAndAuthorize(actor);
  let q = t
    .selectFrom("catalog_requests")
    .select(["id", "org_id", "item_id", "kind", "status", "decided_by", "detail", "requested_by"])
    .where("id", "=", requestId);
  q =
    "orgId" in side
      ? q.where("org_id", "=", side.orgId).where("kind", "in", [...ORG_KINDS])
      : q.where("kind", "in", [...DEPLOYMENT_KINDS]);
  const row = await q.forUpdate().executeTakeFirst();
  if (!row) throw requestNotFound();
  if (row.status !== "pending") {
    // The switch-on of this approval already resolved it (the install approves pending requests)
    if (decision.approve && row.kind === "enable" && row.status === "approved") return;
    throw alreadyDecided();
  }
  const grantItem = "grantItem" in side ? side.grantItem : undefined;
  if (decision.approve) {
    await applyApprovalGrant(host, t, row, requestId, actor, opts, grantItem);
  }
  await t
    .updateTable("catalog_requests")
    .set({
      status: decision.approve ? "approved" : "rejected",
      reason: decision.approve ? null : (decision.reason ?? null),
      ...(grantItem !== undefined && { item_id: grantItem }),
      decided_by: actor,
      decided_at: sql<Date>`now()`,
    })
    .where("id", "=", requestId)
    .where("org_id", "=", row.org_id)
    .execute();
  publishRequestHints(host.hints, [row]);
  await audit(t, {
    actorAccountId: actor,
    ...(opts.actorTokenId !== undefined && { actorTokenId: opts.actorTokenId }),
    orgId: row.org_id,
    action: "catalog.request_decided",
    target: requestId,
    detail: {
      itemId: row.item_id,
      kind: row.kind,
      decision: decision.approve ? "approve" : "reject",
      ...(!decision.approve && decision.reason !== undefined && { reason: decision.reason }),
    },
  });
}

/**
 * The requester dismisses a decided request from the inbox (`POST /orgs/:orgId/
 * catalog-requests/:id/dismiss`). Not the requester's decided request in this org ->
 * `catalog.request_not_found`.
 */
export async function dismissRequestFlow(
  host: RequestsHost,
  orgId: string,
  accountId: string,
  requestId: string,
): Promise<void> {
  if (!UUID_RE.test(requestId)) throw requestNotFound();
  const r = await host.db
    .updateTable("catalog_requests")
    .set({ dismissed_at: sql<Date>`now()` })
    .where("id", "=", requestId)
    .where("org_id", "=", orgId)
    .where("requested_by", "=", accountId)
    .where("status", "in", DECIDED_STATUSES)
    .where(decidedForRequester("status", "detail"))
    .where("dismissed_at", "is", null)
    .executeTakeFirst();
  // a dismissal changes only the dismissing person's inbox (no admin list shows it)
  const dismissed = () =>
    host.hints.publishAfterCommit([acctTopic(accountId)], { kind: "requests" });
  if (r.numUpdatedRows > 0n) return dismissed();
  // a follower of an enable request dismisses their own copy of the notice
  const f = await host.db
    .updateTable("catalog_requests")
    .set({
      detail: sql`jsonb_set(detail, '{dismissedBy}', coalesce(detail -> 'dismissedBy', '[]'::jsonb) || to_jsonb(${accountId}::text))`,
    })
    .where("id", "=", requestId)
    .where("org_id", "=", orgId)
    .where("kind", "=", "enable")
    .where("status", "in", DECIDED_STATUSES)
    .where(decidedForRequester("status", "detail"))
    .where(
      sql<boolean>`detail -> 'followers' @> jsonb_build_array(jsonb_build_object('accountId', ${accountId}::text))`,
    )
    .where(sql<boolean>`NOT coalesce(detail -> 'dismissedBy', '[]'::jsonb) ? ${accountId}`)
    .executeTakeFirst();
  if (f.numUpdatedRows === 0n) throw requestNotFound();
  dismissed();
}
