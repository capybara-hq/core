import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { ApiError } from "../../errors.js";
import { audit } from "../../identity/audit.js";
import { readOrgMarketplaceBrowse } from "../../identity/settings.js";
import { roleAtLeast } from "../../orgs/roles.js";
import {
  type EnableLive,
  modelListingOf,
  resolveSubject,
  settleRequestRows,
} from "../enable-requests.js";
import {
  type EnableRequestDetail,
  type EnableTarget,
  readEnableDetail,
  sameTarget,
} from "../enable-targets.js";
import { assertEntryNotDeprecated, loadMarketplaceEntry } from "../marketplaces.service.js";
import { publishRequestHints } from "../request-hints.js";
import type { RequestActorOpts } from "../request-rules.js";
import { itemsSeenBy } from "../scope-state.js";
import {
  isUniqueViolation,
  itemDisabled,
  itemNotFound,
  pendingExists,
  UUID_RE,
} from "./helpers.js";
import type { RequestsHost } from "./host.js";
import type {
  CatalogRequestView,
  EnableRequestInput,
  ImportRequestInput,
  ItemRequestInput,
} from "./types.js";

/**
 * A request for a catalog item (`POST /orgs/:orgId/catalog/:itemId/requests`): `enable`
 * (`catalog.request`, members and up) or `access` (`catalog.decide`, org admins), checked first.
 */
export async function requestItemFlow(
  host: RequestsHost,
  orgId: string,
  actor: string,
  itemId: string,
  input: ItemRequestInput,
  opts: RequestActorOpts,
): Promise<CatalogRequestView> {
  const action = input.kind === "access" ? "catalog.decide" : "catalog.request";
  await host.authorize(orgId, actor, action);
  if (!UUID_RE.test(itemId)) throw itemNotFound();
  const [item] = await host.orgCatalog.list(orgId, actor, itemId);
  if (!item) throw itemNotFound();
  if (item.state === "unavailable" && item.reason === "plugin_disabled") throw itemDisabled();
  if (item.state === "unavailable") {
    throw new ApiError(
      "catalog.request_invalid",
      `This plugin's extension cannot run on the platform now (${item.reason ?? "unavailable"}); only the super admin can fix that`,
    );
  }
  const want = input.kind === "access" ? "not_offered" : "off";
  if (item.state !== want) {
    throw new ApiError(
      "catalog.request_invalid",
      input.kind === "access"
        ? "This plugin is already offered to this organization"
        : "This plugin is not off in this organization (or not one an org admin switches on)",
    );
  }
  const id = await host.writeItemRequest(orgId, actor, item.name, itemId, input, opts);
  return host.view(id);
}

/** The role check alone, before any item error (a member cannot probe items by error codes). */
export async function authorizeAction(
  host: RequestsHost,
  orgId: string,
  actor: string,
  action: "catalog.request" | "catalog.decide",
): Promise<void> {
  await host.orgLock.lockAndAuthorize(orgId, actor, action);
}

export async function writeItemRequestIn(
  host: RequestsHost,
  orgId: string,
  actor: string,
  name: string,
  itemId: string,
  input: ItemRequestInput,
  opts: RequestActorOpts,
): Promise<string> {
  const t = host.db;
  await host.orgLock.lockAndAuthorize(
    orgId,
    actor,
    input.kind === "access" ? "catalog.decide" : "catalog.request",
  );
  const existing = await t
    .selectFrom("catalog_requests")
    .select("id")
    .where("org_id", "=", orgId)
    .where("item_id", "=", itemId)
    .where("kind", "=", input.kind)
    .where("status", "=", "pending")
    .executeTakeFirst();
  if (existing) throw pendingExists();
  const id = randomUUID();
  try {
    await t
      .insertInto("catalog_requests")
      .values({
        id,
        org_id: orgId,
        item_id: itemId,
        kind: input.kind,
        // still written for the old NOT NULL / CHECK, never read
        stage: input.kind === "enable" ? "org" : "deployment",
        // an enable request names its switch, the plugin itself (0233)
        ...(input.kind === "enable" && {
          detail: JSON.stringify({
            target: { kind: "plugin", id: itemId },
            subject: { kind: "plugin", id: itemId },
            bundle: null,
          } satisfies EnableRequestDetail),
        }),
        requested_by: actor,
        note: input.note ?? "",
      })
      .execute();
  } catch (e) {
    if (isUniqueViolation(e)) throw pendingExists();
    throw e;
  }
  publishRequestHints(host.hints, [{ org_id: orgId, requested_by: actor, kind: input.kind }]);
  await audit(t, {
    actorAccountId: actor,
    ...(opts.actorTokenId !== undefined && { actorTokenId: opts.actorTokenId }),
    orgId,
    action: "catalog.requested",
    target: id,
    detail: { itemId, name, kind: input.kind, ...opts.auditDetail },
  });
  return id;
}

/**
 * A member asks the org admins to turn on what a picker subject needs (`POST /orgs/:orgId/
 * catalog-requests/enable`, Platform `plugins.request-enable`; `catalog.request`, checked first).
 */
export async function requestEnableFlow(
  host: RequestsHost,
  orgId: string,
  actor: string,
  input: EnableRequestInput,
  opts: RequestActorOpts,
): Promise<{ request: CatalogRequestView; created: boolean }> {
  await host.authorize(orgId, actor, "catalog.request");
  const isAdmin = await host.isOrgAdmin(orgId, actor);
  const live = await host.liveFor(orgId, [input.subject]);
  const resolved = await resolveSubject(host.db, orgId, input.subject, isAdmin, live);
  if (!resolved.ok) throw resolved.error;
  await host.assertTargetLive(orgId, actor, resolved.target);
  const { id, created } = await host.writeEnableRequest(orgId, actor, isAdmin, input, live, opts);
  return { request: await host.viewFor(id, actor), created };
}

/**
 * What the providers list, read once when a subject is a model: for the org (its enabled
 * providers), and the platform's view (a provider off in the org: its model names).
 */
export async function loadLiveFor(
  host: RequestsHost,
  orgId: string,
  subjects: readonly EnableTarget[],
): Promise<EnableLive> {
  const loaded = host.loadedExtensions();
  if (!subjects.some((s) => s.kind === "model")) return { loaded };
  const [org, platform] = await Promise.all([
    host.providers.catalog(orgId),
    host.providers.listWithStatus(),
  ]);
  return {
    models: modelListingOf(org),
    platformModels: modelListingOf(platform.filter((p) => p.available !== false)),
    loaded,
  };
}

/** The extensions loaded on this replica (a config-declared one has no install row). */
export function getLoadedExtensions(host: RequestsHost): ReadonlySet<string> {
  return new Set(host.extensions.manifests().map((m) => m.name));
}

/**
 * The checks of a target that need the deployment's live state: a plugin whose extension
 * cannot run on the platform now, an extension that is not loaded.
 */
export async function assertEnableTargetLive(
  host: RequestsHost,
  orgId: string,
  actor: string,
  target: EnableTarget,
): Promise<void> {
  if (target.kind === "plugin") {
    const [item] = await host.orgCatalog.list(orgId, actor, target.id);
    if (!item) throw itemNotFound();
    if (item.state === "unavailable") {
      throw new ApiError(
        "catalog.request_invalid",
        `This plugin's extension cannot run on the platform now (${item.reason ?? "unavailable"}); only the super admin can fix that`,
      );
    }
    return;
  }
  if (target.kind === "extension" && host.extensions.current(target.id) === undefined) {
    throw new ApiError(
      "catalog.request_invalid",
      `Extension ${target.id} cannot run on the platform now; only the super admin can fix that`,
    );
  }
}

/**
 * Adds or updates `actor` as a follower of an existing pending enable request so the decision or a
 * cancellation reaches them in the inbox too.
 */
async function followExistingEnableRequest(
  host: RequestsHost,
  t: KernelSchemaDb,
  orgId: string,
  actor: string,
  existing: { id: string; requested_by: string | null },
  subject: EnableTarget,
): Promise<void> {
  const current = await t
    .selectFrom("catalog_requests")
    .select("detail")
    .where("id", "=", existing.id)
    .where("org_id", "=", orgId)
    .executeTakeFirstOrThrow();
  const followers = readEnableDetail(current.detail)?.followers ?? [];
  const mine = followers.find((f) => f.accountId === actor);
  if (existing.requested_by === actor || (mine && sameTarget(mine.subject, subject))) return;
  const raw = (current.detail ?? {}) as Record<string, unknown>;
  const next = {
    ...raw,
    followers: [...followers.filter((f) => f.accountId !== actor), { accountId: actor, subject }],
  };
  await t
    .updateTable("catalog_requests")
    .set({ detail: JSON.stringify(next) })
    .where("id", "=", existing.id)
    .where("org_id", "=", orgId)
    .execute();
  publishRequestHints(host.hints, [
    { org_id: orgId, requested_by: existing.requested_by, kind: "enable", detail: next },
  ]);
}

export async function writeEnableRequestIn(
  host: RequestsHost,
  orgId: string,
  actor: string,
  isAdmin: boolean,
  input: EnableRequestInput,
  live: EnableLive,
  opts: RequestActorOpts,
): Promise<{ id: string; created: boolean }> {
  const t = host.db;
  await host.orgLock.lockAndAuthorize(orgId, actor, "catalog.request");
  // resolved again under the org row lock (the switch writers take it too)
  const resolved = await resolveSubject(t, orgId, input.subject, isAdmin, live);
  if (!resolved.ok) throw resolved.error;
  const { target, bundle } = resolved;
  // a model whose provider list cannot be read is recorded as the provider extension
  const subject = resolved.subject ?? input.subject;
  const existing = await t
    .selectFrom("catalog_requests")
    .select(["id", "requested_by", "detail"])
    .where("org_id", "=", orgId)
    .where("kind", "=", "enable")
    .where("status", "=", "pending")
    .where(sql<boolean>`detail -> 'target' ->> 'kind' = ${target.kind}`)
    .where(sql<boolean>`detail -> 'target' ->> 'id' = ${target.id}`)
    .forUpdate()
    .executeTakeFirst();
  // a pending request whose own subject went stale (removed, hidden, another switch first) is
  // settled first (row locked above), so it never absorbs new askers; a fresh request follows
  const stale =
    existing !== undefined &&
    (
      await settleRequestRows(t, host.hints, orgId, [existing], { kind: "reconcile" }, () => ({
        actor: null,
      }))
    ).has(existing.id);
  if (existing && !stale) {
    // another member asking for the same switch follows the request: the decision or a
    // cancellation reaches them in the inbox too; each follower keeps their own latest subject,
    // judged on its own at settlement (the row may have dropped stale followers just above)
    await followExistingEnableRequest(host, t, orgId, actor, existing, subject);
    return { id: existing.id, created: false };
  }
  const detail: EnableRequestDetail = { target, subject, bundle };
  const id = randomUUID();
  try {
    await t
      .insertInto("catalog_requests")
      .values({
        id,
        org_id: orgId,
        item_id: target.kind === "plugin" ? target.id : null,
        kind: "enable",
        // still written for the old NOT NULL / CHECK, never read
        stage: "org",
        detail: JSON.stringify(detail),
        requested_by: actor,
        note: input.note ?? "",
      })
      .execute();
  } catch (e) {
    if (isUniqueViolation(e)) throw pendingExists();
    throw e;
  }
  publishRequestHints(host.hints, [{ org_id: orgId, requested_by: actor, kind: "enable" }]);
  await audit(t, {
    actorAccountId: actor,
    ...(opts.actorTokenId !== undefined && { actorTokenId: opts.actorTokenId }),
    orgId,
    action: "catalog.requested",
    target: id,
    detail: { kind: "enable", target, subject, ...opts.auditDetail },
  });
  return { id, created: true };
}

/** The account is an admin (or owner) of the org (the role read live). */
export async function checkIsOrgAdmin(
  host: RequestsHost,
  orgId: string,
  accountId: string,
): Promise<boolean> {
  const m = await host.db
    .selectFrom("memberships")
    .select("role")
    .where("org_id", "=", orgId)
    .where("account_id", "=", accountId)
    .executeTakeFirst();
  return m !== undefined && roleAtLeast(m.role, "admin");
}

/**
 * An org admin asks for a marketplace entry to be imported (`POST /orgs/:orgId/
 * marketplace-requests`, `catalog.decide`).
 */
export async function requestImportFlow(
  host: RequestsHost,
  orgId: string,
  actor: string,
  input: ImportRequestInput,
  opts: RequestActorOpts,
): Promise<CatalogRequestView> {
  const id = await host.writeImportRequest(orgId, actor, input, opts);
  return host.view(id);
}

export async function writeImportRequestIn(
  host: RequestsHost,
  orgId: string,
  actor: string,
  input: ImportRequestInput,
  opts: RequestActorOpts,
): Promise<string> {
  const t = host.db;
  await host.orgLock.lockAndAuthorize(orgId, actor, "catalog.decide");
  if (!(await readOrgMarketplaceBrowse(t))) {
    throw new ApiError(
      "catalog.marketplace_browse_disabled",
      "Organizations cannot browse the marketplaces or request imports in this deployment",
    );
  }
  const { entry } = await loadMarketplaceEntry(
    t,
    host.config.get(),
    input.marketplaceId,
    input.name,
    input.version,
  );
  assertEntryNotDeprecated(entry);
  const live = await t
    .selectFrom("catalog_items")
    .select("id")
    .where("name", "=", input.name)
    .where("deleted_at", "is", null)
    .executeTakeFirst();
  // Only an item the org can see or request is named back to it; a hidden `named` item stays
  // unknown and the request is accepted (approving it adds the org to that item's list)
  if (live && (await itemsSeenBy(t, orgId, [live.id])).has(live.id)) {
    throw new ApiError(
      "catalog.request_invalid",
      `Plugin ${input.name} is already in the catalog; request access to it instead`,
    );
  }
  const existing = await t
    .selectFrom("catalog_requests")
    .select("id")
    .where("org_id", "=", orgId)
    .where("kind", "=", "import")
    .where("marketplace_id", "=", input.marketplaceId)
    .where("entry_name", "=", input.name)
    .where("status", "=", "pending")
    .executeTakeFirst();
  if (existing) throw pendingExists();
  const id = randomUUID();
  try {
    await t
      .insertInto("catalog_requests")
      .values({
        id,
        org_id: orgId,
        item_id: null,
        kind: "import",
        stage: "deployment",
        marketplace_id: input.marketplaceId,
        entry_name: input.name,
        entry_version: input.version,
        requested_by: actor,
        note: input.note ?? "",
      })
      .execute();
  } catch (e) {
    if (isUniqueViolation(e)) throw pendingExists();
    throw e;
  }
  publishRequestHints(host.hints, [{ org_id: orgId, requested_by: actor, kind: "import" }]);
  await audit(t, {
    actorAccountId: actor,
    ...(opts.actorTokenId !== undefined && { actorTokenId: opts.actorTokenId }),
    orgId,
    action: "catalog.requested",
    target: id,
    detail: {
      kind: "import",
      marketplaceId: input.marketplaceId,
      name: input.name,
      version: input.version,
      ...opts.auditDetail,
    },
  });
  return id;
}
