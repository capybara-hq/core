import { sql } from "kysely";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { ApiError } from "../errors.js";
import { extensionSourcesQuery } from "../extensions/plugin-items.js";
import { audit } from "../identity/audit.js";
import { asPlatform, withOrgScope } from "../infra/database/org-scope.js";
import type { HintPublisher } from "../invalidation/audiences.js";
import { settleEnableRequests } from "./enable-requests.js";
import { isUsable } from "./ownership.js";
import { publishRequestHints } from "./request-hints.js";
import { visibleTo } from "./scope.js";

/**
 * The catalog's database-level rules shared by the installers, the import confirm and the request
 * service (kept apart from `CatalogRequestsService` so the services that depend on them do not
 * import it): whether an item may be newly installed in an org, and the request rows an install,
 * an import confirm or a deletion resolves.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const itemDisabled = () =>
  new ApiError(
    "catalog.item_disabled",
    "This catalog item is disabled by the super admin and cannot be newly installed",
  );

/** Reads the item in the caller's transaction (FOR SHARE: exclusive with the admin disabling or deleting it). Missing or deleted -> undefined. */
async function lockItem(t: KernelSchemaDb, itemId: string) {
  if (!UUID_RE.test(itemId)) return undefined;
  return t
    .selectFrom("catalog_items")
    .select(["id", "name", "disabled", "scope", "builtin", "deleted_at"])
    .where("id", "=", itemId)
    .forShare()
    .executeTakeFirst();
}

/**
 * Before an org creates a component from the catalog (enabling an extension, creating a connector
 * from a template, importing a skill), re-checks in the caller's transaction that the item is live
 * and not disabled by the super admin (`catalog.item_disabled`). A dependency's components
 * pass `approvedBy`, the item the org is installing: the dependency's own item must still be live
 * and not disabled, and the installed item is judged too. Scope is decided by the org switch, not
 * here.
 */
export async function assertItemInstallable(
  t: KernelSchemaDb,
  orgId: string,
  itemId: string,
  approvedBy: string = itemId,
): Promise<void> {
  if (approvedBy !== itemId) assertUsable(await lockItem(t, itemId));
  const item = await lockItem(t, approvedBy);
  assertUsable(item);
  if (!(await offeredTo(t, orgId, item))) throw notOffered();
}

/**
 * The item must be usable ({@link isUsable}). A gone or disabled item returns
 * `catalog.item_disabled`.
 */
function assertUsable<
  T extends {
    name: string;
    disabled: boolean;
    deleted_at: Date | null;
  },
>(item: T | undefined): asserts item is T {
  if (item && isUsable(item)) return;
  throw itemDisabled();
}

const notOffered = () =>
  new ApiError(
    "catalog.approval_required",
    "This catalog item is not offered to this organization (plugin scope)",
  );

/** Scope rule: a `named` item is offered only to the orgs on its list (builtin implies `all`). */
async function offeredTo(
  t: KernelSchemaDb,
  orgId: string,
  item: { id: string; scope: "all" | "optional" | "named"; builtin: boolean },
): Promise<boolean> {
  const scope = item.builtin ? "all" : item.scope;
  if (scope !== "named") return true;
  const listed = await t
    .selectFrom("catalog_item_scope_orgs")
    .select("item_id")
    .where("item_id", "=", item.id)
    .where("org_id", "=", orgId)
    .executeTakeFirst();
  return visibleTo({ scope }, listed !== undefined);
}

/**
 * The extensions among `plugins` whose own catalog item (the non-deleted item with the same name) is
 * disabled (FOR SHARE: exclusive with the admin changing it). A disabled item is a master switch: no
 * path (direct enabling, its item, another plugin) can newly enable its extension (Ruling M-5).
 */
export async function disabledPluginItems(
  db: KernelSchemaDb,
  plugins: readonly string[],
): Promise<string[]> {
  if (plugins.length === 0) return [];
  const rows = await db
    .selectFrom("catalog_items")
    .select("name")
    .where("name", "in", [...plugins])
    .where("disabled", "=", true)
    .where("deleted_at", "is", null)
    .orderBy("name")
    .forShare()
    .execute();
  return [...new Set(rows.map((r) => r.name))];
}

/**
 * Throws `catalog.item_disabled` when a plugin's own catalog item is disabled (the message names
 * the plugin).
 */
export function pluginItemDisabled(names: readonly string[]): ApiError {
  return new ApiError(
    "catalog.item_disabled",
    `The super admin disabled the catalog item of extension ${names.join(", ")}; it cannot be newly enabled, not even through a plugin that bundles it`,
  );
}

/**
 * When an org enables an extension directly (not by installing from an item, e.g.
 * `PUT /orgs/:orgId/extensions/:extension`), every catalog item that brought it into the deployment
 * (`extension_catalog_sources`) is consulted: any source disabled -> `catalog.item_disabled`. Deleted
 * items no longer count as sources. No source (not installed through the catalog) -> not bound.
 */
export async function assertPluginSourcesInstallable(
  t: KernelSchemaDb,
  orgId: string,
  plugin: string,
): Promise<void> {
  const rows = await t
    .selectFrom(extensionSourcesQuery(t, plugin).as("source"))
    .innerJoin("catalog_items as i", "i.id", "source.item_id")
    .select([
      "i.id",
      "i.disabled",
      "i.scope",
      "i.builtin",
      "i.deleted_at",
      "i.owner_org_id",
      "i.shareable",
    ])
    .orderBy("i.id")
    .forShare("i")
    .execute();
  const live = rows.filter((row) => row.deleted_at === null);
  if (live.some((row) => row.disabled)) throw itemDisabled();
  if (rows.length > 0 && live.length === 0) throw notOffered();
  for (const row of live) {
    if (
      (row.owner_org_id !== null && row.owner_org_id !== orgId && !row.shareable) ||
      !(await offeredTo(t, orgId, row))
    )
      throw notOffered();
  }
}

/** The PAT recorded in the audit (when a personal access token made the call). */
export interface RequestActorOpts {
  actorTokenId?: string;
  /** Merged into the audit detail (a write made through the Platform tool: `via`, …). */
  auditDetail?: Record<string, unknown>;
}

/**
 * Cancels catalog requests still pending in the caller's transaction (`db` is its handle; when the
 * item or the org is deleted), status `cancelled` (the decider is the actor). For an item, that is
 * its own requests and the enable requests that target it or need it on (`detail.bundle`: an
 * extension, component, connector or model of it). Each one audits `catalog.request_cancelled`
 * (with the reason) and the cancelled rows publish `requests` after the commit. Returns how many
 * were cancelled.
 */
export async function cancelPendingRequests(
  db: KernelSchemaDb,
  hints: HintPublisher,
  where: { itemId: string } | { orgId: string },
  actor: string | null,
  reason: "item_removed" | "org_deleted",
  opts: RequestActorOpts = {},
): Promise<number> {
  // Rows are locked in id order first, as settlement and reconciliation lock them (no deadlock),
  // then cancelled by id
  const cancel = async (ids: readonly string[]) => {
    if (ids.length === 0) return [];
    // org-filter: by the ids locked just before (of every org for a removed item)
    const done = await db
      .updateTable("catalog_requests")
      .set({ status: "cancelled", decided_by: actor, decided_at: sql<Date>`now()` })
      .where("id", "in", [...ids])
      .returning(["id", "org_id", "item_id", "kind", "requested_by", "detail"])
      .execute();
    return done;
  };
  const rows =
    "itemId" in where
      ? // An item's requests come from every org (another org's request for a shared item, an
        // owner's delete running under the owner's scope): deployment-wide
        await asPlatform("cancel every org's pending requests for a removed item", async () => {
          // org-filter: deployment-wide: requests of every org for the removed item
          const locked = await db
            .selectFrom("catalog_requests")
            .select("id")
            .where("status", "=", "pending")
            .where((eb) =>
              eb.or([
                eb("item_id", "=", where.itemId),
                sql<boolean>`(kind = 'enable' AND (detail ->> 'bundle' = ${where.itemId} OR detail -> 'target' ->> 'id' = ${where.itemId}))`,
              ]),
            )
            .orderBy("id")
            .forUpdate()
            .execute();
          return cancel(locked.map((r) => r.id));
        })
      : await cancel(
          (
            await db
              .selectFrom("catalog_requests")
              .select("id")
              .where("status", "=", "pending")
              .where("org_id", "=", where.orgId)
              .orderBy("id")
              .forUpdate()
              .execute()
          ).map((r) => r.id),
        );
  publishRequestHints(hints, rows);
  for (const r of rows) {
    await withOrgScope(r.org_id, () =>
      audit(db, {
        actorAccountId: actor,
        ...(opts.actorTokenId !== undefined && { actorTokenId: opts.actorTokenId }),
        orgId: r.org_id,
        action: "catalog.request_cancelled",
        target: r.id,
        detail: { itemId: r.item_id, kind: r.kind, reason },
      }),
    );
  }
  return rows.length;
}

/**
 * After an install (or an upgrade) of the item in the org, in the caller's transaction: the org's
 * pending `access` request the scope has since granted is approved with the installer as the
 * decider (null for the scope sync), audited `catalog.request_decided` with `installed: true`;
 * the pending enable requests that target the plugin are settled ({@link settleEnableRequests}).
 * The rows written publish `requests` after the commit.
 */
export async function resolveRequestsByInstall(
  db: KernelSchemaDb,
  hints: HintPublisher,
  orgId: string,
  itemId: string,
  actor: string | null,
  opts: RequestActorOpts = {},
): Promise<void> {
  const rows = await db
    .updateTable("catalog_requests")
    .set({ status: "approved", decided_by: actor, decided_at: sql<Date>`now()` })
    .where("org_id", "=", orgId)
    .where("item_id", "=", itemId)
    .where("kind", "<>", "enable")
    .where("status", "=", "pending")
    .returning(["id", "org_id", "kind", "requested_by"])
    .execute();
  publishRequestHints(hints, rows);
  for (const r of rows) {
    await audit(db, {
      actorAccountId: actor,
      ...(opts.actorTokenId !== undefined && { actorTokenId: opts.actorTokenId }),
      orgId,
      action: "catalog.request_decided",
      target: r.id,
      detail: { itemId, kind: r.kind, decision: "approve", installed: true },
    });
  }
  await settleEnableRequests(db, hints, orgId, { kind: "plugin", id: itemId }, actor, opts);
}

/** The pending `import` request linked to a staged import (its approval prepared it), if any. */
// org-filter: by the staging id of the confirm's own staging row (ownStaging checked it); a platform
// staging prepared by approving import requests links requests of several orgs, read on purpose
export async function importRequestOf(
  db: KernelSchemaDb,
  stagingId: string,
): Promise<{ id: string; orgId: string } | undefined> {
  const r = await db
    .selectFrom("catalog_requests")
    .select(["id", "org_id"])
    .where("staging_id", "=", stagingId)
    .where("kind", "=", "import")
    .where("status", "=", "pending")
    .executeTakeFirst();
  return r && { id: r.id, orgId: r.org_id };
}

/** Whether pending `import` requests are linked to the staging (its confirm resolves them). */
// org-filter: by the staging id of the confirm's own staging row (ownStaging checked it); a platform
// staging prepared by approving import requests links requests of several orgs, read on purpose
export async function hasImportRequests(db: KernelSchemaDb, stagingId: string): Promise<boolean> {
  const r = await db
    .selectFrom("catalog_requests")
    .select("id")
    .where("staging_id", "=", stagingId)
    .where("kind", "=", "import")
    .where("status", "=", "pending")
    .executeTakeFirst();
  return r !== undefined;
}

/**
 * The confirm of a staged import, in its transaction: the pending `import` requests linked to the
 * staging are approved (decider: the confirming admin) and point at the item. Audits
 * `catalog.request_decided`; the rows publish `requests` (and `platform-inbox`) after the commit.
 * Returns the requests' orgs.
 */
// org-filter: by the staging id of the confirm's own staging row (ownStaging checked it); a platform
// staging prepared by approving import requests links requests of several orgs, read on purpose
export async function resolveImportRequests(
  db: KernelSchemaDb,
  hints: HintPublisher,
  stagingId: string,
  itemId: string,
  actor: string | null,
  opts: RequestActorOpts = {},
): Promise<string[]> {
  const rows = await db
    .updateTable("catalog_requests")
    .set({
      status: "approved",
      item_id: itemId,
      decided_by: actor,
      decided_at: sql<Date>`now()`,
    })
    .where("staging_id", "=", stagingId)
    .where("kind", "=", "import")
    .where("status", "=", "pending")
    .returning(["id", "org_id", "kind", "requested_by"])
    .execute();
  publishRequestHints(hints, rows);
  for (const r of rows) {
    await audit(db, {
      actorAccountId: actor,
      ...(opts.actorTokenId !== undefined && { actorTokenId: opts.actorTokenId }),
      orgId: r.org_id,
      action: "catalog.request_decided",
      target: r.id,
      detail: { itemId, kind: "import", decision: "approve", stagingId },
    });
  }
  return rows.map((r) => r.org_id);
}
