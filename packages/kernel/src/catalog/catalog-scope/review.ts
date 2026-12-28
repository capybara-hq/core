import { sql } from "kysely";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { ApiError } from "../../errors.js";
import { approvedGrant } from "../../extensions/full-access-disclosure.js";
import { scopeWider } from "../../extensions/revision-approvals.js";
import type { ApprovalScope, ExtensionRevisionGrants } from "../../extensions/revision-grants.js";
import { assertNotPlatformDefault, type ThemeAfter } from "../../themes/theme-usage.js";
import { assertOrgsExist } from "../catalog-items.js";
import { loadComponents } from "../component-state.js";
import {
  builtinError,
  notFound,
  type ScopeComputedTarget,
  type ScopeItemRow,
  type ScopePreview,
  type ScopeTarget,
  UUID_RE,
} from "./types.js";

/** Resolves the extension target for a catalog item's permission review. */
export async function findPermissionTarget(db: KernelSchemaDb, itemId: string) {
  if (!UUID_RE.test(itemId)) throw notFound();
  const item = await db
    .selectFrom("catalog_items as c")
    .leftJoin("catalog_item_versions as v", (join) =>
      join.onRef("v.item_id", "=", "c.id").onRef("v.version", "=", "c.latest_version"),
    )
    .leftJoin("extension_installs as i", "i.name", "c.name")
    .leftJoin("extension_packages as p", (join) =>
      join.on("p.sha256", "=", sql<string>`coalesce(i.sha256, v.extension_sha256)`),
    )
    .select(["c.name", "c.owner_org_id", "p.version", "p.sha256"])
    .where("c.id", "=", itemId)
    .where("c.deleted_at", "is", null)
    .executeTakeFirst();
  if (!item) throw notFound();
  if (item.owner_org_id !== null || !item.version || !item.sha256) {
    throw new ApiError("extension.not_pending", `Plugin ${item.name} has no extension to review`);
  }
  return { name: item.name, version: item.version, sha256: item.sha256 };
}

/** Computes whether a proposed scope change requires an extension scope review. */
export async function computeScopeReview(
  db: KernelSchemaDb,
  grants: Pick<ExtensionRevisionGrants, "live">,
  item: Pick<ScopeItemRow, "name" | "scope">,
  from: string[],
  target: Pick<ScopeComputedTarget, "scope" | "orgs">,
): Promise<Pick<ScopePreview, "grantScope" | "scopeReview"> | undefined> {
  const current: ApprovalScope = { mode: item.scope, orgs: from } as ApprovalScope;
  const proposed: ApprovalScope = { mode: target.scope, orgs: target.orgs } as ApprovalScope;
  const widensCatalog = scopeWider(proposed, current);
  if (!widensCatalog && !scopeWider(current, proposed)) return;
  // A narrower catalog scope can still name organizations outside an older grant.
  const grant = await approvedGrant(db, grants, item.name);
  if (grant && !scopeWider(proposed, grant.approvalScope)) return;
  if (!grant) {
    if (!widensCatalog) return;
    const reviewed = await db
      .selectFrom("extension_installs")
      .select("name")
      .where("name", "=", item.name)
      .where("approved_version", "is not", null)
      .executeTakeFirst();
    if (!reviewed) return;
  }
  const covered = grant?.approvalScope ?? current;
  // A named replacement may also remove organizations. The grant review preserves the
  // organizations already covered until the separate catalog scope change applies.
  const approvalScope: ApprovalScope =
    proposed.mode === "named" && covered.mode === "named"
      ? { mode: "named", orgs: [...new Set([...covered.orgs, ...proposed.orgs])].sort() }
      : proposed;
  return {
    scopeReview: { plugin: item.name, approvalScope },
    ...(grant && {
      grantScope: {
        mode: grant.approvalScope.mode,
        orgs: grant.approvalScope.mode === "named" ? [...grant.approvalScope.orgs] : [],
      },
    }),
  };
}

/**
 * 409 `theme.platform_default` when a live theme of the item is the platform default and `after`
 * says the change leaves it narrower than `all` or gone (themes spec §7). In the caller's
 * transaction, before anything is written.
 */
export async function assertKeepsPlatformDefault(
  db: KernelSchemaDb,
  itemId: string,
  after: (c: { disabled: boolean }) => ThemeAfter,
): Promise<void> {
  const themes = await loadComponents(db, "theme", { itemId });
  await assertNotPlatformDefault(
    db,
    themes.map((c) => c.id),
    (id) => after(themes.find((c) => c.id === id) ?? { disabled: false }),
  );
}

/** The live item (row locked with `forUpdate`); missing -> 404, builtin -> `plugin.builtin`. */
export async function loadCatalogItem(
  db: KernelSchemaDb,
  itemId: string,
  forUpdate: boolean,
): Promise<ScopeItemRow> {
  if (!UUID_RE.test(itemId)) throw notFound();
  let q = db
    .selectFrom("catalog_items")
    .select([
      "id",
      "name",
      "scope",
      "builtin",
      "disabled",
      "latest_version",
      "owner_org_id",
      "shareable",
    ])
    .where("id", "=", itemId)
    .where("deleted_at", "is", null);
  if (forUpdate) q = q.forUpdate();
  const row = await q.executeTakeFirst();
  if (!row) throw notFound();
  if (row.builtin) throw builtinError();
  return row;
}

/** The `named` list of the item, sorted. */
// org-filter: super admin's platform plugin scope: an item's scope list spans every org by design
export async function listScopeOrgs(db: KernelSchemaDb, itemId: string): Promise<string[]> {
  const rows = await db
    .selectFrom("catalog_item_scope_orgs")
    .select("org_id")
    .where("item_id", "=", itemId)
    .orderBy("org_id")
    .execute();
  return rows.map((r) => r.org_id);
}

/** The state after the change: `orgs` only with `named`, each a live org. */
export async function resolveScopeTarget(
  db: KernelSchemaDb,
  item: ScopeItemRow,
  target: ScopeTarget,
): Promise<ScopeComputedTarget> {
  if ("disabled" in target) {
    return {
      scope: item.scope,
      orgs: await listScopeOrgs(db, item.id),
      disabled: true,
      scopeChange: false,
    };
  }
  if (target.orgs !== undefined && target.scope !== "named") {
    throw new ApiError("validation_failed", "orgs: only allowed with scope named", [
      { path: "orgs", message: "only allowed with scope named" },
    ]);
  }
  const orgs = [...new Set(target.orgs ?? [])].sort();
  await assertOrgsExist(db, orgs);
  return { scope: target.scope, orgs, disabled: item.disabled, scopeChange: true };
}
