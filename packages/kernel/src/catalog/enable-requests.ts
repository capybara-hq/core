import { sql } from "kysely";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { ApiError, type ErrorCode } from "../errors.js";
import { isExtensionEnabled, requiredExtensions } from "../extensions/enabled.js";
import { pluginItemsOf, pluginPathItem } from "../extensions/plugin-items.js";
import { audit } from "../identity/audit.js";
import { can, type OrgRole } from "../orgs/roles.js";
import {
  type ComponentKind,
  componentLocked,
  componentOffered,
  componentOn,
  componentPluginOn,
  listedIn,
  loadComponents,
  loadScopeState,
  pluginFactsOf,
  switchOf,
} from "./component-state.js";
import {
  decodeModelId,
  type EnableTarget,
  readEnableDetail,
  sameTarget,
  targetKey,
} from "./enable-targets.js";
import { orgPluginDirectIntent, orgSees, orgUsable } from "./org-intent.js";
import type { RequestActorOpts } from "./request-rules.js";
import { requestable } from "./scope.js";
import { itemsSeenBy } from "./scope-state.js";

/**
 * Point-of-use enable requests (org-usable spec 2026-12-02, "Members and guests"): the owning
 * switch of a picker subject in one org, the pending request for a target, and the settlement of
 * pending requests when a switch writer changes their target. Database reads only (no Nest
 * service), so the picker projections of other modules (connectors, models, components) resolve
 * subjects the same way the request service does. The request service adds the checks that need
 * the deployment's live state (a loaded extension, a model a provider lists).
 */

/** A subject resolved to the switch that turns it on: the target, and the plugin it needs on. */
export type EnableResolution =
  | { ok: true; target: EnableTarget; bundle: string | null }
  | { ok: false; error: ApiError };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const refuse = (code: ErrorCode, message: string): EnableResolution => ({
  ok: false,
  error: new ApiError(code, message),
});
const alreadyOn = (what: string) =>
  refuse(
    "catalog.request_invalid",
    `This ${what} is already on in this organization; there is nothing to ask for`,
  );
const blocked = (what: string) =>
  refuse(
    "catalog.item_disabled",
    `The super admin disabled this ${what} on the platform; an org admin cannot turn it on`,
  );
const pluginNotFound = () => refuse("catalog.item_not_found", "Catalog item not found");

/**
 * The owning switch of a plugin in the org: refused when the org cannot see it (hidden by scope,
 * an unshared plugin of another org, or disabled for a member), disabled by the super admin, not
 * offered to the org (an org admin asks the super admin for access instead), builtin, already
 * usable, or switched on with a dependency the org lacks.
 */
export async function resolvePlugin(
  db: KernelSchemaDb,
  orgId: string,
  itemId: string,
  isAdmin: boolean,
): Promise<EnableResolution> {
  if (!UUID_RE.test(itemId)) return pluginNotFound();
  const item = await orgSees(db, orgId, isAdmin)
    .select([
      "item.id",
      "item.scope",
      "item.builtin",
      "item.disabled",
      "item.shown_to_others",
      "item.owner_org_id",
      "item.shareable",
      "named.item_id as namedItemId",
    ])
    .select((eb) => orgUsable(db, orgId, eb.ref("item.id")).as("usable"))
    .where("item.id", "=", itemId)
    .executeTakeFirst();
  if (!item) return pluginNotFound();
  if (item.disabled) return blocked("plugin");
  if (item.usable) return alreadyOn("plugin");
  if (requestable(item, item.namedItemId !== null)) {
    return refuse(
      "catalog.request_invalid",
      "This plugin is not offered to this organization; an org admin can ask the super admin for access",
    );
  }
  if (item.builtin && item.owner_org_id === null) {
    return refuse(
      "catalog.request_invalid",
      "This plugin is built in: an org admin cannot switch it on or off",
    );
  }
  const direct = await orgPluginDirectIntent(db, orgId)
    .where("item.id", "=", itemId)
    .executeTakeFirst();
  if (direct?.directIntent === true) {
    return refuse(
      "catalog.request_invalid",
      "This plugin is switched on in this organization but a plugin it depends on is not available; ask the super admin",
    );
  }
  return { ok: true, target: { kind: "plugin", id: itemId }, bundle: null };
}

/**
 * The owning switch of an extension (by name): the extension's own switch, or its plugin when
 * the plugin it comes with is off in the org. Unknown or hidden -> `extension.not_found`; a
 * required, built-in or already enabled one -> already on; a disabled source -> blocked.
 */
export async function resolveExtension(
  db: KernelSchemaDb,
  orgId: string,
  name: string,
  isAdmin: boolean,
): Promise<EnableResolution> {
  const notFound = refuse("extension.not_found", `Extension ${name} not found`);
  const items = (await pluginItemsOf(db, [name])).get(name);
  const installed = await db
    .selectFrom("extension_installs")
    .select("name")
    .where("name", "=", name)
    .executeTakeFirst();
  if (items === undefined && installed === undefined) return notFound;
  const required = (await requiredExtensions(db)).has(name);
  // the org sees it under its catalog items' visibility (extensionVisibleTo, without the import
  // cycle through the extension services)
  if (!required && items !== undefined) {
    const seen = await itemsSeenBy(
      db,
      orgId,
      items.map((item) => item.id),
      "offered",
    );
    if (seen.size === 0) return notFound;
  }
  if (required || (await isExtensionEnabled(db, orgId, name))) return alreadyOn("extension");
  if ((items ?? []).some((item) => item.disabled)) return blocked("extension's plugin");
  const pathItem = pluginPathItem(items, required);
  if (pathItem !== null) {
    const usable = await db
      .selectNoFrom(orgUsable(db, orgId, pathItem).as("usable"))
      .executeTakeFirstOrThrow();
    if (!usable.usable) return resolvePlugin(db, orgId, pathItem, isAdmin);
  }
  return { ok: true, target: { kind: "extension", id: name }, bundle: pathItem };
}

/**
 * The owning switch of a platform skill, agent template or connector template: the component's
 * org switch, or its plugin while a component that follows its plugin has that plugin off.
 */
export async function resolveComponent(
  db: KernelSchemaDb,
  orgId: string,
  kind: Exclude<ComponentKind, "theme">,
  id: string,
  isAdmin: boolean,
): Promise<EnableResolution> {
  const notFound = refuse("component.not_found", "Component not found");
  const [c] = await loadComponents(db, kind, { ids: [id] });
  if (!c) return notFound;
  // an org-owned component of another org that its owner does not share
  if (c.ownerOrgId !== null && c.ownerOrgId !== orgId && !c.shareable) return notFound;
  const st = await loadScopeState(db, kind, [c], orgId);
  const p = pluginFactsOf(st, c.itemId, orgId);
  const listed = listedIn(st, c.id, orgId);
  const on = componentOn(c, p, listed, switchOf(st, c.id, orgId));
  const stopped = c.disabled || (p?.live === true && p.disabled);
  const offered = componentOffered(
    { ...c, disabled: false },
    p && { ...p, disabled: false },
    listed,
  );
  if (!on && !offered) return notFound;
  if (on) return alreadyOn(kind.replace("_", " "));
  if (stopped) return blocked(kind.replace("_", " "));
  if (componentLocked(c, p)) return alreadyOn(kind.replace("_", " "));
  if (!componentPluginOn(c, p) && c.itemId !== null) {
    return resolvePlugin(db, orgId, c.itemId, isAdmin);
  }
  return {
    ok: true,
    target: { kind, id: c.id },
    bundle: c.scopeMode === "follow" ? c.itemId : null,
  };
}

/**
 * The owning switch of an org connector: its plugin while a plugin switch-off disabled it and the
 * plugin is still off, else the connector's own status.
 */
export async function resolveConnector(
  db: KernelSchemaDb,
  orgId: string,
  id: string,
  isAdmin: boolean,
): Promise<EnableResolution> {
  const notFound = refuse("connector.not_found", "Connector not found");
  if (!UUID_RE.test(id)) return notFound;
  const row = await db
    .selectFrom("connectors")
    .select(["id", "status", "disabled_by_plugin_id"])
    .where("id", "=", id)
    .where("org_id", "=", orgId)
    .where("deleted_at", "is", null)
    .executeTakeFirst();
  if (!row) return notFound;
  if (row.status === "active") return alreadyOn("connector");
  if (row.disabled_by_plugin_id !== null) {
    const usable = await db
      .selectNoFrom(orgUsable(db, orgId, row.disabled_by_plugin_id).as("usable"))
      .executeTakeFirstOrThrow();
    if (!usable.usable) return resolvePlugin(db, orgId, row.disabled_by_plugin_id, isAdmin);
  }
  return { ok: true, target: { kind: "connector", id: row.id }, bundle: null };
}

/**
 * The owning switch of a model (`["<provider>","<model>"]`): the provider extension (or its
 * plugin) while it is off in the org, else the org's own disabled list. A model the platform
 * disabled is hidden from the org (`model.not_found`); one neither list disables is already on.
 * Whether the provider lists the model is the request service's check.
 */
export async function resolveModel(
  db: KernelSchemaDb,
  orgId: string,
  id: string,
  isAdmin: boolean,
): Promise<EnableResolution> {
  const ref = decodeModelId(id);
  const notFound = refuse("model.not_found", "Model not found");
  if (ref === null) return notFound;
  const platformOff = await db
    .selectFrom("model_disabled")
    .select("model")
    .where("org_id", "is", null)
    .where("provider", "=", ref.provider)
    .where("model", "=", ref.model)
    .executeTakeFirst();
  if (platformOff) return notFound;
  if (!(await isExtensionEnabled(db, orgId, ref.provider))) {
    const ext = await resolveExtension(db, orgId, ref.provider, isAdmin);
    return ext.ok || ext.error.code !== "extension.not_found" ? ext : notFound;
  }
  const orgOff = await db
    .selectFrom("model_disabled")
    .select("model")
    .where("org_id", "=", orgId)
    .where("provider", "=", ref.provider)
    .where("model", "=", ref.model)
    .executeTakeFirst();
  if (!orgOff) return alreadyOn("model");
  return { ok: true, target: { kind: "model", id }, bundle: null };
}

/** The owning switch of any picker subject in the org (see the per-kind resolvers). */
export function resolveSubject(
  db: KernelSchemaDb,
  orgId: string,
  subject: EnableTarget,
  isAdmin: boolean,
): Promise<EnableResolution> {
  switch (subject.kind) {
    case "plugin":
      return resolvePlugin(db, orgId, subject.id, isAdmin);
    case "extension":
      return resolveExtension(db, orgId, subject.id, isAdmin);
    case "skill":
    case "agent_template":
    case "connector_template":
      return resolveComponent(db, orgId, subject.kind, subject.id, isAdmin);
    case "connector":
      return resolveConnector(db, orgId, subject.id, isAdmin);
    case "model":
      return resolveModel(db, orgId, subject.id, isAdmin);
  }
}

/** The org's pending enable requests for `targets`, by {@link targetKey}. */
export async function pendingEnableRequests(
  db: KernelSchemaDb,
  orgId: string,
  targets: readonly EnableTarget[],
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (targets.length === 0) return out;
  const rows = await db
    .selectFrom("catalog_requests")
    .select([
      "id",
      sql<string>`detail -> 'target' ->> 'kind'`.as("target_kind"),
      sql<string>`detail -> 'target' ->> 'id'`.as("target_id"),
    ])
    .where("org_id", "=", orgId)
    .where("kind", "=", "enable")
    .where("status", "=", "pending")
    .where((eb) =>
      eb.or(
        targets.map(
          (t) =>
            sql<boolean>`(detail -> 'target' ->> 'kind' = ${t.kind} AND detail -> 'target' ->> 'id' = ${t.id})`,
        ),
      ),
    )
    .execute();
  for (const r of rows) out.set(targetKey({ kind: r.target_kind as never, id: r.target_id }), r.id);
  return out;
}

/** What a picker entry carries when the caller can ask an org admin to turn it on. */
export interface RequestableFields {
  requestable: true;
  /** The org's pending request for the entry's owning switch (anyone's), else null. */
  pendingRequestId: string | null;
}

/**
 * The picker projection (org-usable spec "Members and guests"): for each subject the caller may
 * ask an org admin to turn on (the role has `catalog.request` and the subject resolves to a
 * switch), its {@link RequestableFields}, by {@link targetKey} of the subject. Subjects that are
 * hidden, blocked, unshared, built in or already on are absent, so nothing reveals them.
 */
export async function requestableSubjects(
  db: KernelSchemaDb,
  orgId: string,
  role: OrgRole,
  subjects: readonly EnableTarget[],
): Promise<Map<string, RequestableFields>> {
  const out = new Map<string, RequestableFields>();
  if (subjects.length === 0 || !can(role, "catalog.request")) return out;
  const isAdmin = can(role, "catalog.decide");
  const resolved: { subject: EnableTarget; target: EnableTarget }[] = [];
  for (const subject of subjects) {
    const r = await resolveSubject(db, orgId, subject, isAdmin);
    if (r.ok) resolved.push({ subject, target: r.target });
  }
  const pending = await pendingEnableRequests(
    db,
    orgId,
    resolved.map((r) => r.target),
  );
  for (const { subject, target } of resolved) {
    out.set(targetKey(subject), {
      requestable: true,
      pendingRequestId: pending.get(targetKey(target)) ?? null,
    });
  }
  return out;
}

/**
 * A switch writer turned `target` on in the org, in its transaction: the org's pending enable
 * requests for that target are settled. A request whose subject is the target itself is approved
 * (decider: the writer's actor; null for the kernel); one whose subject needed the target only on
 * the way (a plugin turned on for an extension, a skill or a connector of it) is cancelled with
 * `cancelReason: "target_changed"`: the subject may need another switch now, which the requester
 * asks for again. The requester sees both in the inbox. Audits each.
 *
 * Called by: `ScopeWriter.setOrgSwitch` (plugin and component switches), `OrgExtensionConfigs`
 * (the extension switch), `ModelEnablement.setOrg` (org models switched back on) and
 * `ConnectorsService` (a connector set active, by an org admin, the platform or a plugin
 * switch-on).
 */
export async function settleEnableRequests(
  db: KernelSchemaDb,
  orgId: string,
  target: EnableTarget,
  actor: string | null,
  opts: RequestActorOpts = {},
): Promise<void> {
  const rows = await db
    .updateTable("catalog_requests")
    .set({
      status: sql`CASE WHEN detail -> 'subject' IS NULL OR detail -> 'subject' = detail -> 'target' THEN 'approved' ELSE 'cancelled' END`,
      detail: sql`CASE WHEN detail -> 'subject' IS NULL OR detail -> 'subject' = detail -> 'target' THEN detail ELSE detail || '{"cancelReason":"target_changed"}'::jsonb END`,
      decided_by: actor,
      decided_at: sql<Date>`now()`,
    })
    .where("org_id", "=", orgId)
    .where("kind", "=", "enable")
    .where("status", "=", "pending")
    .where(sql<boolean>`detail -> 'target' ->> 'kind' = ${target.kind}`)
    .where(sql<boolean>`detail -> 'target' ->> 'id' = ${target.id}`)
    .returning(["id", "status", "item_id"])
    .execute();
  for (const r of rows) {
    await audit(db, {
      actorAccountId: actor,
      ...(opts.actorTokenId !== undefined && { actorTokenId: opts.actorTokenId }),
      orgId,
      action: r.status === "approved" ? "catalog.request_decided" : "catalog.request_cancelled",
      target: r.id,
      detail: {
        itemId: r.item_id,
        kind: "enable",
        target,
        ...(r.status === "approved"
          ? { decision: "approve", switched: true }
          : { reason: "target_changed" }),
        ...opts.auditDetail,
      },
    });
  }
}

/**
 * A plugin was switched off in the org, in the writer's transaction: pending enable requests for
 * an extension or a component that needed that plugin on (`detail.bundle`) are stale (the plugin
 * is their owning switch now) and are cancelled with `cancelReason: "target_changed"`. Audits each.
 * Called by `ScopeWriter.setOrgSwitch` (plugin off).
 */
export async function cancelEnableRequestsOfBundle(
  db: KernelSchemaDb,
  orgId: string,
  itemId: string,
  actor: string | null,
): Promise<void> {
  const rows = await db
    .updateTable("catalog_requests")
    .set({
      status: "cancelled",
      detail: sql`detail || '{"cancelReason":"target_changed"}'::jsonb`,
      decided_by: actor,
      decided_at: sql<Date>`now()`,
    })
    .where("org_id", "=", orgId)
    .where("kind", "=", "enable")
    .where("status", "=", "pending")
    .where(sql<boolean>`detail ->> 'bundle' = ${itemId}`)
    .returning(["id", "detail"])
    .execute();
  for (const r of rows) {
    await audit(db, {
      actorAccountId: actor,
      orgId,
      action: "catalog.request_cancelled",
      target: r.id,
      detail: {
        kind: "enable",
        target: readEnableDetail(r.detail)?.target ?? null,
        reason: "target_changed",
      },
    });
  }
}

/** Whether the request's subject is its target (a legacy row without a subject counts as one). */
export function subjectIsTarget(detail: unknown): boolean {
  const d = readEnableDetail(detail);
  return d !== null && (d.subject === undefined || sameTarget(d.subject, d.target));
}
