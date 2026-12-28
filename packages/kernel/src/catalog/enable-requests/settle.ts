import { sql } from "kysely";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { audit } from "../../identity/audit.js";
import { asPlatform, withOrgScope } from "../../infra/database/org-scope.js";
import type { HintPublisher } from "../../invalidation/audiences.js";
import type { ComponentKind } from "../component-state.js";
import { currentEnableDecision } from "../enable-decision.js";
import {
  type EnableRequestDetail,
  type EnableTarget,
  readEnableDetail,
  sameTarget,
  targetKey,
} from "../enable-targets.js";
import { publishRequestHints, type RequestHintRow } from "../request-hints.js";
import type { RequestActorOpts } from "../request-rules.js";
import { resolveSubjects } from "./resolve-subjects.js";
import {
  decided,
  type EnableOutcome,
  type EnableResolution,
  type SettleMode,
  type Settler,
  usableNow,
} from "./types.js";

interface PendingRequestRow {
  id: string;
  detail: unknown;
  item_id?: string | null;
}

/**
 * Checks whether a pending row should remain pending during `reconcile`, pruning any followers
 * whose own subject no longer needs this switch. Returns true when the row stays pending.
 */
async function tryKeepPendingOnReconcile(
  db: KernelSchemaDb,
  orgId: string,
  row: PendingRequestRow,
  d: EnableRequestDetail,
  subject: EnableTarget,
  resolved: ReadonlyMap<string, EnableResolution>,
  written: RequestHintRow[],
  dropped: string[],
): Promise<boolean> {
  const now = resolved.get(targetKey(subject));
  if (!now?.ok || !sameTarget(now.target, d.target)) return false;
  // the request stays; a follower whose own subject no longer needs this switch (hidden,
  // removed, or another switch first) stops following it
  const followers = d.followers ?? [];
  const kept = followers.filter((f) => {
    const r = resolved.get(targetKey(f.subject));
    return r?.ok === true && sameTarget(r.target, d.target);
  });
  if (kept.length !== followers.length) {
    const raw = (row.detail ?? {}) as Record<string, unknown>;
    const w = await db
      .updateTable("catalog_requests")
      .set({ detail: JSON.stringify({ ...raw, followers: kept }) })
      .where("id", "=", row.id)
      .where("org_id", "=", orgId)
      .returning(["org_id", "requested_by", "kind", "detail"])
      .executeTakeFirst();
    if (w !== undefined) written.push(w);
    // a follower who stopped following no longer sees the request
    dropped.push(...followers.filter((f) => !kept.includes(f)).map((f) => f.accountId));
  }
  return true;
}

/** Writes one settled row (approved or cancelled) and its audit entry. */
async function settleOneRow(
  db: KernelSchemaDb,
  orgId: string,
  row: PendingRequestRow,
  d: EnableRequestDetail,
  outcome: EnableOutcome,
  outcomeOf: (subject: EnableTarget, target: EnableTarget) => EnableOutcome,
  s: Settler,
): Promise<RequestHintRow | undefined> {
  const raw = (row.detail ?? {}) as Record<string, unknown>;
  const followers = d.followers ?? [];
  const next: Record<string, unknown> = {
    ...raw,
    ...(outcome === "target_changed" && { cancelReason: "target_changed" }),
    ...(followers.length > 0 && {
      followers: followers.map((f) => ({
        ...f,
        outcome: outcomeOf(f.subject, d.target),
      })),
    }),
  };
  const w = await db
    .updateTable("catalog_requests")
    .set({
      status: outcome === "approved" ? "approved" : "cancelled",
      detail: JSON.stringify(next),
      decided_by: s.actor,
      decided_at: sql<Date>`now()`,
    })
    .where("id", "=", row.id)
    .where("org_id", "=", orgId)
    .returning(["org_id", "requested_by", "kind", "detail"])
    .executeTakeFirst();
  await audit(db, {
    actorAccountId: s.actor,
    ...(s.actorTokenId !== undefined && { actorTokenId: s.actorTokenId }),
    orgId,
    action: outcome === "approved" ? "catalog.request_decided" : "catalog.request_cancelled",
    target: row.id,
    detail: {
      ...s.auditDetail,
      itemId: row.item_id ?? null,
      kind: "enable",
      target: d.target,
      ...(outcome === "approved" ? { decision: "approve" } : { reason: "target_changed" }),
    },
  });
  return w;
}

/**
 * Settles locked pending enable rows of one org, in the caller's transaction: each subject (the
 * requester's, and each follower's own) is resolved again in one batch; the row is approved when
 * the requester's subject is usable (a `cancelReason: "target_changed"` cancellation otherwise),
 * and each follower's own outcome is recorded in `detail.followers` for their notice. Audits
 * each row under its own id. Returns the outcome of every row it settled (rows kept pending under
 * `reconcile` are absent). Every row it writes publishes `requests` after the commit
 * ({@link publishRequestHints}: its requester, its followers, the org's admins).
 */
export async function settleRequestRows(
  db: KernelSchemaDb,
  hints: HintPublisher,
  orgId: string,
  rows: readonly PendingRequestRow[],
  mode: SettleMode,
  settlerOf: (id: string) => Settler,
): Promise<Map<string, EnableOutcome>> {
  const out = new Map<string, EnableOutcome>();
  const parsed = rows.flatMap((r) => {
    const d = readEnableDetail(r.detail);
    return d === null ? [] : [{ row: r, d, subject: d.subject ?? d.target }];
  });
  const subjects = parsed.flatMap((p) => [
    p.subject,
    ...(p.d.followers ?? []).map((f) => f.subject),
  ]);
  const resolved = await resolveSubjects(db, orgId, subjects, true);
  const written: RequestHintRow[] = [];
  const dropped: string[] = [];
  const outcomeOf = (subject: EnableTarget, target: EnableTarget): EnableOutcome =>
    (mode.kind === "on" && sameTarget(subject, mode.target) && sameTarget(target, mode.target)) ||
    usableNow(resolved.get(targetKey(subject)))
      ? "approved"
      : "target_changed";
  for (const { row, d, subject } of parsed) {
    if (
      mode.kind === "reconcile" &&
      (await tryKeepPendingOnReconcile(db, orgId, row, d, subject, resolved, written, dropped))
    ) {
      continue;
    }
    const outcome = outcomeOf(subject, d.target);
    const w = await settleOneRow(db, orgId, row, d, outcome, outcomeOf, settlerOf(row.id));
    if (w !== undefined) written.push(w);
    out.set(row.id, outcome);
  }
  publishRequestHints(hints, written, dropped);
  return out;
}

/** An audit detail without a `requestId` (it names the request the writer was called for). */
function ownDetail(detail: Record<string, unknown> | undefined): Record<string, unknown> {
  const { requestId: _requestId, ...rest } = detail ?? {};
  return rest;
}

/**
 * A switch writer turned `target` on in the org, in its transaction: the org's pending enable
 * requests for that target are settled (rows locked FOR UPDATE, {@link settleRequestRows}). With
 * an org admin's approval in scope ({@link currentEnableDecision}) for this target, that request
 * must still be pending (else `catalog.request_decided`, which rolls the write back) unless this
 * transaction settled it already, and is settled as the admin's decision: approved when its
 * subject is usable now, else cancelled (`target_changed`) and the admin is told another switch
 * is needed. The caller reads the committed row: a rolled-back write leaves it pending.
 * `opts.settle: false` (an install failure recording the switch) settles nothing.
 *
 * Called by: `ScopeWriter.setOrgSwitch` (plugin and component switches), `resolveRequestsByInstall`
 * (installs), `OrgExtensionConfigs` (the extension switch), `ModelEnablement.setOrg` (org models
 * switched back on) and `ConnectorsService` (a connector set active, by an org admin, the platform
 * or a plugin switch-on).
 */
export async function settleEnableRequests(
  db: KernelSchemaDb,
  hints: HintPublisher,
  orgId: string,
  target: EnableTarget,
  actor: string | null,
  opts: RequestActorOpts & { settle?: boolean } = {},
): Promise<string[]> {
  if (opts.settle === false) return [];
  const decision = currentEnableDecision();
  const deciding =
    decision !== undefined && decision.orgId === orgId && sameTarget(decision.target, target)
      ? decision
      : undefined;
  const rows = await db
    .selectFrom("catalog_requests")
    .select(["id", "detail", "item_id"])
    .where("org_id", "=", orgId)
    .where("kind", "=", "enable")
    .where("status", "=", "pending")
    .where(sql<boolean>`detail -> 'target' ->> 'kind' = ${target.kind}`)
    .where(sql<boolean>`detail -> 'target' ->> 'id' = ${target.id}`)
    .orderBy("id")
    .forUpdate()
    .execute();
  if (deciding !== undefined && !rows.some((r) => r.id === deciding.requestId)) {
    // settled earlier in this same transaction (an install settles twice) is fine; decided by
    // anyone else is a conflict
    const mine = await db
      .selectFrom("catalog_requests")
      .select("id")
      .where("id", "=", deciding.requestId)
      .where("org_id", "=", orgId)
      // written by this transaction: the row's xmin is our (32-bit) transaction id
      .where(sql<boolean>`xmin::text::bigint = pg_current_xact_id()::text::bigint % 4294967296`)
      .executeTakeFirst();
    if (!mine) throw decided();
  }
  if (deciding !== undefined && rows.some((r) => r.id === deciding.requestId)) {
    deciding.settled = true;
  }
  const settled = await settleRequestRows(db, hints, orgId, rows, { kind: "on", target }, (id) =>
    id === deciding?.requestId
      ? {
          actor: deciding.actor,
          actorTokenId: deciding.actorTokenId,
          auditDetail: deciding.auditDetail,
        }
      : {
          actor,
          actorTokenId: opts.actorTokenId,
          auditDetail: { ...ownDetail(opts.auditDetail), switched: true },
        },
  );
  return [...settled.keys()];
}

/**
 * Cancels the pending enable requests `where` selects in the org (rows the caller chose); the
 * cancelled rows publish `requests` after the commit ({@link publishRequestHints}).
 */
async function cancelEnableWhere(
  db: KernelSchemaDb,
  hints: HintPublisher,
  orgId: string,
  where: ReturnType<typeof sql<boolean>>,
  actor: string | null,
  reason: "target_changed" | "connector_removed",
): Promise<void> {
  // rows locked in id order first, as settlement and reconciliation lock them (no deadlock)
  const locked = await db
    .selectFrom("catalog_requests")
    .select("id")
    .where("org_id", "=", orgId)
    .where("kind", "=", "enable")
    .where("status", "=", "pending")
    .where(where)
    .orderBy("id")
    .forUpdate()
    .execute();
  if (locked.length === 0) return;
  const rows = await db
    .updateTable("catalog_requests")
    .set({
      status: "cancelled",
      // a removed connector is gone: no "ask again" notice
      ...(reason === "target_changed" && {
        detail: sql`detail || '{"cancelReason":"target_changed"}'::jsonb`,
      }),
      decided_by: actor,
      decided_at: sql<Date>`now()`,
    })
    .where("org_id", "=", orgId)
    .where(
      "id",
      "in",
      locked.map((r) => r.id),
    )
    .returning(["id", "org_id", "requested_by", "kind", "detail"])
    .execute();
  publishRequestHints(hints, rows);
  for (const r of rows) {
    await audit(db, {
      actorAccountId: actor,
      orgId,
      action: "catalog.request_cancelled",
      target: r.id,
      detail: { kind: "enable", target: readEnableDetail(r.detail)?.target ?? null, reason },
    });
  }
}

/**
 * A plugin was switched off in the org, in the writer's transaction: pending enable requests for
 * an extension, a component, a connector or a model that needed that plugin on (`detail.bundle`)
 * are stale (the plugin is their owning switch now) and are cancelled with
 * `cancelReason: "target_changed"`. Called by `ScopeWriter.setOrgSwitch` (plugin off).
 */
export function cancelEnableRequestsOfBundle(
  db: KernelSchemaDb,
  hints: HintPublisher,
  orgId: string,
  itemId: string,
  actor: string | null,
): Promise<void> {
  return cancelEnableWhere(
    db,
    hints,
    orgId,
    sql<boolean>`detail ->> 'bundle' = ${itemId}`,
    actor,
    "target_changed",
  );
}

/**
 * A model provider extension was switched off in the org, in the writer's transaction: pending
 * requests for its models are stale (the extension is their owning switch now). Called by
 * `OrgExtensionConfigs` (extension off).
 */
export function cancelEnableRequestsOfProvider(
  db: KernelSchemaDb,
  hints: HintPublisher,
  orgId: string,
  provider: string,
  actor: string | null,
): Promise<void> {
  return cancelEnableWhere(
    db,
    hints,
    orgId,
    // a prefix match of the canonical tuple: never parses another row's id (nothing can throw)
    sql<boolean>`detail -> 'target' ->> 'kind' = 'model' AND starts_with(detail -> 'target' ->> 'id', '[' || to_jsonb(${provider}::text)::text || ',')`,
    actor,
    "target_changed",
  );
}

/**
 * A connector was disabled by its plugin's switch-off (`target_changed`: the plugin is its owning
 * switch now) or removed (`connector_removed`, no notice), in the writer's transaction: pending
 * requests for it are cancelled. Called by `ConnectorsService.disableWithPluginIn` and `removeIn`.
 */
export function cancelEnableRequestsOfConnector(
  db: KernelSchemaDb,
  hints: HintPublisher,
  orgId: string,
  connectorId: string,
  actor: string | null,
  reason: "target_changed" | "connector_removed",
): Promise<void> {
  return cancelEnableWhere(
    db,
    hints,
    orgId,
    sql<boolean>`detail -> 'target' ->> 'kind' = 'connector' AND detail -> 'target' ->> 'id' = ${connectorId}`,
    actor,
    reason,
  );
}

/**
 * The platform disabled models of a provider, in its transaction: every org's pending requests
 * for them (as target or subject) are cancelled; the model is hidden from the orgs, so no "ask
 * again" notice. Called by `ModelEnablement.setPlatform`.
 */
export async function cancelEnableRequestsOfPlatformModels(
  db: KernelSchemaDb,
  hints: HintPublisher,
  provider: string,
  models: readonly string[],
  actor: string | null,
): Promise<void> {
  if (models.length === 0) return;
  const ids = models.map((m) => JSON.stringify([provider, m]));
  const rows = await asPlatform(
    "cancel every org's requests for models the platform disabled",
    async () => {
      // org-filter: deployment-wide: the platform's model list applies to every org (rows locked
      // in id order first, as settlement and reconciliation lock them)
      const locked = await db
        .selectFrom("catalog_requests")
        .select("id")
        .where("kind", "=", "enable")
        .where("status", "=", "pending")
        .where((eb) =>
          eb.or([
            sql<boolean>`(detail -> 'target' ->> 'kind' = 'model' AND detail -> 'target' ->> 'id' = ANY(${ids}::text[]))`,
            sql<boolean>`(detail -> 'subject' ->> 'kind' = 'model' AND detail -> 'subject' ->> 'id' = ANY(${ids}::text[]))`,
          ]),
        )
        .orderBy("id")
        .forUpdate()
        .execute();
      if (locked.length === 0) return [];
      // org-filter: deployment-wide: the rows locked just above, of every org
      const found = await db
        .updateTable("catalog_requests")
        .set({ status: "cancelled", decided_by: actor, decided_at: sql<Date>`now()` })
        .where(
          "id",
          "in",
          locked.map((r) => r.id),
        )
        .returning(["id", "org_id", "requested_by", "kind", "detail"])
        .execute();
      return found;
    },
  );
  // the cancelled rows' requesters, followers and orgs' admins (the orgs the rows name)
  publishRequestHints(hints, rows);
  for (const r of rows) {
    await withOrgScope(r.org_id, () =>
      audit(db, {
        actorAccountId: actor,
        orgId: r.org_id,
        action: "catalog.request_cancelled",
        target: r.id,
        detail: {
          kind: "enable",
          target: readEnableDetail(r.detail)?.target ?? null,
          reason: "model_disabled",
        },
      }),
    );
  }
}

/**
 * The platform changed a plugin's or a component's scope, share or disabled flag, in its
 * transaction: the pending enable requests of every org that target it, or that need the plugin
 * on (`detail.bundle`), are checked against their subjects again ({@link settleRequestRows},
 * `reconcile`): a subject usable now approves the request, one whose owning switch is still the
 * stored target keeps it pending, any other outcome (hidden, blocked, another switch first)
 * cancels it with `cancelReason: "target_changed"`. Called by `writeScope` (every scope write),
 * `ScopeWriter.setDisabled` and the unshare paths.
 */
export async function reconcileEnableRequestsOf(
  db: KernelSchemaDb,
  hints: HintPublisher,
  subject: { kind: "plugin" | ComponentKind; id: string },
  actor: string | null,
): Promise<void> {
  if (subject.kind === "theme") return;
  const kind = subject.kind;
  const rows = await asPlatform(
    "find every org's enable requests a platform scope change affects",
    async () => {
      // org-filter: deployment-wide: a platform scope change re-checks the requests of every org
      const found = await db
        .selectFrom("catalog_requests")
        .select(["id", "org_id", "detail", "item_id"])
        .where("kind", "=", "enable")
        .where("status", "=", "pending")
        .where((eb) =>
          eb.or([
            sql<boolean>`(detail -> 'target' ->> 'kind' = ${kind} AND detail -> 'target' ->> 'id' = ${subject.id})`,
            ...(kind === "plugin" ? [sql<boolean>`detail ->> 'bundle' = ${subject.id}`] : []),
            // a request whose own subject, or a follower's, is the changed one
            sql<boolean>`(detail -> 'subject' ->> 'kind' = ${kind} AND detail -> 'subject' ->> 'id' = ${subject.id})`,
            sql<boolean>`detail -> 'followers' @> jsonb_build_array(jsonb_build_object('subject', jsonb_build_object('kind', ${kind}::text, 'id', ${subject.id}::text)))`,
          ]),
        )
        .orderBy("id")
        .forUpdate()
        .execute();
      return found;
    },
  );
  const byOrg = new Map<string, typeof rows>();
  for (const r of rows) byOrg.set(r.org_id, [...(byOrg.get(r.org_id) ?? []), r]);
  for (const [orgId, list] of byOrg) {
    // each org's requests are checked and written in that org's scope
    await withOrgScope(orgId, () =>
      settleRequestRows(db, hints, orgId, list, { kind: "reconcile" }, () => ({ actor })),
    );
  }
}
