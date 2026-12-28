import { sql } from "kysely";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { audit } from "../../identity/audit.js";
import { addPlatformNotice } from "../../inbox/platform-notices.js";
import { asPlatform } from "../../infra/database/org-scope.js";
import type { HintPublisher } from "../../invalidation/audiences.js";
import { assertNotPlatformDefault } from "../../themes/theme-usage.js";
import type { ActorOpts } from "../catalog.service.js";
import {
  COMPONENT_KINDS,
  type ComponentKind,
  type ComponentRow,
  loadComponents,
} from "../component-state.js";
import { reconcileEnableRequestsOf } from "../enable-requests.js";
import { type OwnedRef, orgsUsing } from "../ownership.js";
import { writeScope } from "../scope-writer.js";
import { narrowComponentOnUnshare } from "../unshare.js";
import { findComponentOrgsOn } from "./queries.js";
import {
  COMPONENT_TABLES,
  componentNotFound,
  type OwnedComponentRow,
  type OwnedRow,
  type OwnerLeaveReason,
  TABLE_OF,
} from "./types.js";

/** Replaces a transferred component's named list in the transfer's transaction. */
export async function replaceComponentScopeIn(
  db: KernelSchemaDb,
  hints: HintPublisher,
  kind: ComponentKind,
  id: string,
  orgs: readonly string[],
): Promise<void> {
  // org-filter: deployment-wide rewrite of the transferred component's named list.
  await asPlatform("replace the transferred component's named scope", () =>
    writeScope(db, hints, { kind, id, scopeMode: "own", scope: "named", orgs }),
  );
}

/** Updates an org skill or agent template's shareable flag and its promoted platform row. */
export async function setComponentShareableIn(
  db: KernelSchemaDb,
  hints: HintPublisher,
  orgId: string,
  actor: string,
  kind: "skill" | "agent_template",
  row: OwnedComponentRow,
  shareable: boolean,
  opts: ActorOpts & { auditDetail?: Record<string, unknown> },
): Promise<void> {
  if (kind === "skill") {
    await db
      .updateTable("skills")
      .set({ shareable })
      .where("id", "=", row.id)
      .where("org_id", "=", orgId)
      .execute();
  } else {
    await db
      .updateTable("agent_templates")
      .set({ shareable })
      .where("id", "=", row.id)
      .where("org_id", "=", orgId)
      .execute();
  }
  // promoted: the platform row is the one every gate reads (ruling P3-2), written in this
  // transaction; turning it off narrows an optional / all scope (ruling P3-25)
  if (row.link !== null) {
    const [c] = await loadComponents(db, kind, { ids: [row.link], forUpdate: true });
    if (c) {
      await db
        .updateTable(TABLE_OF[kind] as "platform_skills")
        .set({ shareable, updated_at: sql<Date>`now()` as unknown as Date })
        .where("id", "=", c.id)
        .execute();
      if (!shareable) {
        await narrowComponentOnUnshare(db, hints, actor, c);
        await reconcileEnableRequestsOf(db, hints, { kind, id: c.id }, actor);
      }
    }
  }
  await audit(db, {
    actorAccountId: actor,
    ...(opts.actorTokenId !== undefined && { actorTokenId: opts.actorTokenId }),
    orgId,
    action: "catalog.shareable_changed",
    target: row.id,
    detail: {
      kind,
      name: row.name,
      shareable,
      ...(row.link !== null && { platformId: row.link }),
      ...opts.auditDetail,
    },
  });
}

async function collectOwnAllComponentsToNarrow(
  db: KernelSchemaDb,
  itemId: string,
  owner: string,
): Promise<{ c: ComponentRow; orgs: string[] }[]> {
  const narrow: { c: ComponentRow; orgs: string[] }[] = [];
  for (const kind of COMPONENT_KINDS) {
    for (const c of await loadComponents(db, kind, { itemId, forUpdate: true })) {
      if (c.scopeMode === "own" && c.scope === "all") {
        narrow.push({ c, orgs: await findComponentOrgsOn(db, c, owner) });
      }
    }
  }
  return narrow;
}

async function clearFormerOwnerPluginScope(
  db: KernelSchemaDb,
  hints: HintPublisher,
  item: OwnedRow,
  owner: string,
  others: readonly { id: string; name: string }[],
  actor: string | null,
): Promise<void> {
  if (item.scope === "all") {
    // org-filter: deployment-wide rewrite of the transferred item's named list.
    await asPlatform("replace the transferred plugin's named scope", async () => {
      await writeScope(db, hints, {
        kind: "plugin",
        id: item.id,
        scope: "named",
        orgs: others.map((o) => o.id),
      });
    });
  } else {
    await db
      .deleteFrom("catalog_item_scope_orgs")
      .where("item_id", "=", item.id)
      .where("org_id", "=", owner)
      .execute();
    // the former owner's named entry went: its pending enable requests are checked again
    await reconcileEnableRequestsOf(db, hints, { kind: "plugin", id: item.id }, actor);
  }
  await db
    .deleteFrom("catalog_item_org_switches")
    .where("item_id", "=", item.id)
    .where("org_id", "=", owner)
    .execute();
}

async function clearFormerOwnerPluginComponents(
  db: KernelSchemaDb,
  itemId: string,
  owner: string,
  shareable: boolean,
): Promise<void> {
  for (const table of COMPONENT_TABLES) {
    await db
      .updateTable(table as "platform_skills")
      .set({ owner_org_id: null, ...(!shareable && { shown_to_others: false }) })
      .where("catalog_item_id", "=", itemId)
      .execute();
  }
  for (const kind of COMPONENT_KINDS) {
    const ids = (await loadComponents(db, kind, { itemId })).map((c) => c.id);
    if (ids.length === 0) continue;
    for (const table of ["component_scope_orgs", "component_org_switches"] as const) {
      await db
        .deleteFrom(table as "component_scope_orgs")
        .where("kind", "=", kind)
        .where("component_id", "in", ids)
        .where("org_id", "=", owner)
        .execute();
    }
  }
}

/**
 * Transfers an owned plugin and its components to the platform when other orgs still use it
 * (ruling P3-19, P3-20, P3-39, P3-40). Runs in the caller's transaction.
 */
export async function transferPluginOwnershipIn(
  db: KernelSchemaDb,
  hints: HintPublisher,
  item: OwnedRow,
  owner: string,
  others: readonly { id: string; name: string }[],
  reason: OwnerLeaveReason,
  actor: string | null,
  opts: ActorOpts,
): Promise<void> {
  // A transfer leaves none of its themes `all` (an `all` scope is narrowed, P3-39): refused
  // while one is the platform default (themes spec §7), before anything changes
  // (its theme rows FOR UPDATE first: the theme lock order is item, theme row, `uiTheme`)
  await assertNotPlatformDefault(
    db,
    (await loadComponents(db, "theme", { itemId: item.id, forUpdate: true })).map((c) => c.id),
    () => "narrower",
  );
  // Read before anything changes: where each own-scope `all` component is on (P3-39)
  const narrow = await collectOwnAllComponentsToNarrow(db, item.id, owner);
  const now = sql<Date>`now()` as unknown as Date;
  await db
    .updateTable("catalog_items")
    .set({
      owner_org_id: null,
      ...(!item.shareable && { shown_to_others: false }),
      updated_at: now,
    })
    .where("id", "=", item.id)
    .execute();
  await clearFormerOwnerPluginScope(db, hints, item, owner, others, actor);
  await clearFormerOwnerPluginComponents(db, item.id, owner, item.shareable);
  for (const { c, orgs } of narrow) {
    await replaceComponentScopeIn(db, hints, c.kind, c.id, orgs);
    await audit(db, {
      actorAccountId: actor,
      action: "component.scope_changed",
      target: c.id,
      detail: {
        kind: c.kind,
        name: c.name,
        plugin: c.plugin,
        from: { scopeMode: "own", scope: "all", orgs: [] },
        to: { scopeMode: "own", scope: "named", orgs },
        reason: "ownership_transferred",
      },
    });
  }
  const from = await db
    .selectFrom("orgs")
    .select(["id", "name"])
    .where("id", "=", owner)
    .executeTakeFirst();
  await addPlatformNotice(db, hints, "ownership_transferred", {
    ref: { kind: "plugin", id: item.id },
    name: item.name,
    fromOrg: from ?? { id: owner, name: owner },
    reason,
    usedBy: others.length,
  });
  await audit(db, {
    actorAccountId: actor,
    ...(opts.actorTokenId !== undefined && { actorTokenId: opts.actorTokenId }),
    orgId: owner,
    action: "catalog.ownership_transferred",
    target: item.id,
    detail: {
      name: item.name,
      fromOrgId: owner,
      reason,
      usedBy: others.map((o) => o.id),
      ...opts.auditDetail,
    },
  });
}

/**
 * Transfers or removes a platform skill or agent template the org promoted (ruling P3-3;
 * `id` its platform id): another live org uses it -> `transferred`: platform-owned, not shown
 * when the owner had not made it shareable, an `all` scope narrowed to `named` = the orgs using
 * it (ruling P3-39), the former owner off its list and switches, platform notice
 * `ownership_transferred`, audit `catalog.ownership_transferred`. Otherwise `removed`: the
 * platform row is soft-deleted (audit `component.removed`). The owner's org row is the caller's
 * (an owner delete soft-deletes it). Gone or platform-owned -> 404.
 */
export async function transferOrRemoveComponentIn(
  db: KernelSchemaDb,
  hints: HintPublisher,
  kind: "skill" | "agent_template",
  id: string,
  reason: OwnerLeaveReason,
  actor: string | null,
  opts: ActorOpts,
): Promise<"transferred" | "removed"> {
  const [c] = await loadComponents(db, kind, { ids: [id], forUpdate: true });
  if (!c || c.ownerOrgId === null) throw componentNotFound();
  const owner = c.ownerOrgId;
  const ref: OwnedRef = { kind, id };
  const others = await orgsUsing(db, ref, { except: owner });
  const now = sql<Date>`now()` as unknown as Date;
  const table = TABLE_OF[kind] as "platform_skills";
  if (others.length === 0) {
    await db
      .updateTable(table)
      .set({ deleted_at: now, updated_at: now })
      .where("id", "=", id)
      .execute();
    await audit(db, {
      actorAccountId: actor,
      ...(opts.actorTokenId !== undefined && { actorTokenId: opts.actorTokenId }),
      orgId: owner,
      action: "component.removed",
      target: id,
      detail: { kind, name: c.name, reason },
    });
    return "removed";
  }
  // read before anything changes: where an own `all` scope is on (P3-39)
  const narrowTo =
    c.scopeMode === "own" && c.scope === "all" ? await findComponentOrgsOn(db, c, owner) : null;
  await db
    .updateTable(table)
    .set({
      owner_org_id: null,
      ...(!c.shareable && { shown_to_others: false }),
      updated_at: now,
    })
    .where("id", "=", id)
    .execute();
  if (narrowTo !== null) {
    await replaceComponentScopeIn(db, hints, kind, id, narrowTo);
  }
  for (const list of ["component_scope_orgs", "component_org_switches"] as const) {
    await db
      .deleteFrom(list as "component_scope_orgs")
      .where("kind", "=", kind)
      .where("component_id", "=", id)
      .where("org_id", "=", owner)
      .execute();
  }
  const from = await db
    .selectFrom("orgs")
    .select(["id", "name"])
    .where("id", "=", owner)
    .executeTakeFirst();
  await addPlatformNotice(db, hints, "ownership_transferred", {
    ref,
    name: c.name,
    fromOrg: from ?? { id: owner, name: owner },
    reason,
    usedBy: others.length,
  });
  await audit(db, {
    actorAccountId: actor,
    ...(opts.actorTokenId !== undefined && { actorTokenId: opts.actorTokenId }),
    orgId: owner,
    action: "catalog.ownership_transferred",
    target: id,
    detail: {
      kind,
      name: c.name,
      fromOrgId: owner,
      reason,
      usedBy: others.map((o) => o.id),
      ...(narrowTo !== null && { narrowedTo: narrowTo }),
    },
  });
  return "transferred";
}

/** Locks and lists all live plugins and promoted skills/templates owned by `orgId`. */
export async function lockOrgOwnedRefs(db: KernelSchemaDb, orgId: string): Promise<OwnedRef[]> {
  const plugins = await db
    .selectFrom("catalog_items")
    .select("id")
    .where("owner_org_id", "=", orgId)
    .where("deleted_at", "is", null)
    .orderBy("id")
    .forUpdate()
    .execute();
  // promoted rows only: a plugin's components (`catalog_item_id` set) follow their plugin
  const skills = await db
    .selectFrom("platform_skills")
    .select("id")
    .where("owner_org_id", "=", orgId)
    .where("catalog_item_id", "is", null)
    .where("deleted_at", "is", null)
    .orderBy("id")
    .forUpdate()
    .execute();
  const templates = await db
    .selectFrom("platform_agent_templates")
    .select("id")
    .where("owner_org_id", "=", orgId)
    .where("catalog_item_id", "is", null)
    .where("deleted_at", "is", null)
    .orderBy("id")
    .forUpdate()
    .execute();
  return [
    ...plugins.map((r) => ({ kind: "plugin" as const, id: r.id })),
    ...skills.map((r) => ({ kind: "skill" as const, id: r.id })),
    ...templates.map((r) => ({ kind: "agent_template" as const, id: r.id })),
  ];
}
