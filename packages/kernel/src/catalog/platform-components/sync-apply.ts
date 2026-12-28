import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { ApiError } from "../../errors.js";
import type { HintPublisher } from "../../invalidation/audiences.js";
import { relinkDeletedItemConnectors } from "../plugin-connectors.js";
import {
  assertBase,
  type ChangedConnectorTemplateRef,
  type ChangedRef,
  type PlatformSyncResult,
  type SyncPlan,
} from "./types.js";

interface OwnershipColumns {
  ownerOrgId: string | null;
  owned: Record<string, unknown>;
  origin: Record<string, unknown>;
}

async function applySkillSteps(
  db: KernelSchemaDb,
  plan: SyncPlan,
  ownership: OwnershipColumns,
): Promise<ChangedRef[]> {
  const out: ChangedRef[] = [];
  for (const s of plan.skills) {
    const live = await db
      .selectFrom("platform_skills")
      .select(["id", "current_version"])
      .where("plugin_name", "=", plan.plugin)
      .where("name", "=", s.name)
      .where("deleted_at", "is", null)
      .forUpdate()
      .executeTakeFirst();
    assertBase(live && { id: live.id, version: live.current_version }, s.base);
    const description = s.manifest.description;
    if (live) {
      await db
        .updateTable("platform_skills")
        .set({
          current_version: s.to,
          description,
          catalog_item_id: plan.itemId,
          updated_at: new Date(),
        })
        .where("id", "=", s.id)
        .execute();
    } else {
      await db
        .insertInto("platform_skills")
        .values({
          id: s.id,
          catalog_item_id: plan.itemId,
          plugin_name: plan.plugin,
          name: s.name,
          description,
          description_zh: null,
          current_version: s.to,
          scope_mode: "follow",
          ...ownership.owned,
          ...ownership.origin,
        })
        .execute();
    }
    await db
      .insertInto("platform_skill_versions")
      .values({
        skill_id: s.id,
        version: s.to,
        manifest: JSON.stringify(s.manifest),
        object_prefix: s.prefix,
        catalog_version: plan.version,
        source_format: plan.sourceFormat,
      })
      .execute();
    out.push({
      kind: "skill",
      id: s.id,
      name: s.name,
      from: s.base?.version ?? null,
      to: s.to,
    });
  }
  return out;
}

async function applyAgentTemplateSteps(
  db: KernelSchemaDb,
  plan: SyncPlan,
  ownership: OwnershipColumns,
): Promise<ChangedRef[]> {
  const out: ChangedRef[] = [];
  for (const a of plan.agentTemplates) {
    const live = await db
      .selectFrom("platform_agent_templates")
      .select(["id", "current_version"])
      .where("plugin_name", "=", plan.plugin)
      .where("name", "=", a.name)
      .where("deleted_at", "is", null)
      .where((eb) =>
        eb.or([eb("catalog_item_id", "is not", null), eb("origin_org_id", "is", null)]),
      )
      .forUpdate()
      .executeTakeFirst();
    assertBase(live && { id: live.id, version: live.current_version }, a.base);
    const description = a.template.description;
    if (live) {
      await db
        .updateTable("platform_agent_templates")
        .set({
          current_version: a.to,
          description,
          catalog_item_id: plan.itemId,
          updated_at: new Date(),
        })
        .where("id", "=", a.id)
        .execute();
    } else {
      await db
        .insertInto("platform_agent_templates")
        .values({
          id: a.id,
          catalog_item_id: plan.itemId,
          plugin_name: plan.plugin,
          name: a.name,
          description,
          current_version: a.to,
          scope_mode: "follow",
          ...ownership.owned,
          ...ownership.origin,
        })
        .execute();
    }
    await db
      .insertInto("platform_agent_template_versions")
      .values({
        template_id: a.id,
        version: a.to,
        definition: JSON.stringify(a.template),
        object_prefix: a.prefix,
        catalog_version: plan.version,
        source_format: plan.sourceFormat,
      })
      .execute();
    out.push({
      kind: "agent_template",
      id: a.id,
      name: a.name,
      from: a.base?.version ?? null,
      to: a.to,
    });
  }
  return out;
}

async function applyConnectorTemplateSteps(
  db: KernelSchemaDb,
  hints: HintPublisher,
  plan: SyncPlan,
  ownership: OwnershipColumns,
): Promise<ChangedConnectorTemplateRef[]> {
  const out: ChangedConnectorTemplateRef[] = [];
  for (const c of plan.connectorTemplates) {
    const live = await db
      .selectFrom("platform_connector_templates")
      .select(["id", "current_version"])
      .where("catalog_item_id", "=", plan.itemId)
      .where("template_id", "=", c.name)
      .where("deleted_at", "is", null)
      .forUpdate()
      .executeTakeFirst();
    assertBase(live && { id: live.id, version: live.current_version }, c.base);
    if (live) {
      await db
        .updateTable("platform_connector_templates")
        .set({
          current_version: plan.version,
          file: JSON.stringify(c.file),
          updated_at: new Date(),
        })
        .where("id", "=", c.id)
        .execute();
    } else {
      await db
        .insertInto("platform_connector_templates")
        .values({
          id: c.id,
          catalog_item_id: plan.itemId,
          template_id: c.name,
          current_version: plan.version,
          file: JSON.stringify(c.file),
          scope_mode: "follow",
          ...ownership.owned,
        })
        .execute();
      // The plugin imported again after its delete: the connectors the deleted item's template
      // made move to this one, and its installs take them back (spec §5 rule 8). Their orgs are
      // not locked. Their org's admins and the delete's owed uninstall (the scope sync) write
      // them too; the relink locks the rows in id order as the uninstall does, so it waits for
      // that work without a lock cycle (issue #1428)
      await relinkDeletedItemConnectors(db, hints, {
        itemId: plan.itemId,
        name: plan.plugin,
        ownerOrgId: ownership.ownerOrgId,
        version: plan.version,
        templateId: c.name,
        newTemplateId: c.id,
      });
    }
    out.push({
      kind: "connector_template",
      id: c.id,
      name: c.name,
      from: c.base?.version ?? null,
      to: plan.version,
    });
  }
  return out;
}

async function applyThemeSteps(
  db: KernelSchemaDb,
  plan: SyncPlan,
  ownership: OwnershipColumns,
): Promise<ChangedRef[]> {
  const out: ChangedRef[] = [];
  for (const th of plan.themes) {
    const live = await db
      .selectFrom("platform_themes")
      .select(["id", "current_version"])
      .where("plugin_name", "=", plan.plugin)
      .where("name", "=", th.name)
      .where("deleted_at", "is", null)
      .forUpdate()
      .executeTakeFirst();
    assertBase(live && { id: live.id, version: live.current_version }, th.base);
    const description = th.theme.description?.en ?? null;
    const descriptionZh = th.theme.description?.zh ?? null;
    if (live) {
      await db
        .updateTable("platform_themes")
        .set({
          current_version: th.to,
          description,
          description_zh: descriptionZh,
          catalog_item_id: plan.itemId,
          updated_at: new Date(),
        })
        .where("id", "=", th.id)
        .execute();
    } else {
      await db
        .insertInto("platform_themes")
        .values({
          id: th.id,
          catalog_item_id: plan.itemId,
          plugin_name: plan.plugin,
          name: th.name,
          description,
          description_zh: descriptionZh,
          current_version: th.to,
          scope_mode: "follow",
          ...ownership.owned,
          ...ownership.origin,
        })
        .execute();
    }
    await db
      .insertInto("platform_theme_versions")
      .values({
        theme_id: th.id,
        version: th.to,
        definition: JSON.stringify(th.theme),
        object_prefix: th.prefix,
        catalog_version: plan.version,
      })
      .execute();
    out.push({
      kind: "theme",
      id: th.id,
      name: th.name,
      from: th.base?.version ?? null,
      to: th.to,
    });
  }
  return out;
}

/**
 * Writes the planned rows inside the caller's transaction after the item lock is held, checking
 * that every component is still where the plan found it (`PlanStale` otherwise).
 */
export async function applySyncPlan(
  db: KernelSchemaDb,
  hints: HintPublisher,
  plan: SyncPlan,
): Promise<PlatformSyncResult> {
  // New component rows carry the plugin's owner and shareable flag (ruling P3-2); an org plugin's
  // skills and agent templates were created in its owner org (`origin_org_id`, immutable, F27),
  // and like the plugin they are not shown to other orgs until the super admin shows them.
  // Under the item row lock: an item removed since the plan (an org deletion, P3-20) gets no
  // component rows (the item before its components, ruling P3-50)
  const item = await db
    .selectFrom("catalog_items")
    .select(["owner_org_id", "shareable", "deleted_at"])
    .where("id", "=", plan.itemId)
    .forUpdate()
    .executeTakeFirst();
  if (!item || item.deleted_at !== null) {
    throw new ApiError("catalog.item_not_found", `Catalog item ${plan.itemId} was removed`);
  }
  const ownerOrgId = item.owner_org_id ?? null;
  const ownership: OwnershipColumns = {
    ownerOrgId,
    owned:
      ownerOrgId === null
        ? {}
        : { owner_org_id: ownerOrgId, shareable: item.shareable === true, shown_to_others: false },
    origin: ownerOrgId === null ? {} : { origin_org_id: ownerOrgId },
  };
  return {
    skills: await applySkillSteps(db, plan, ownership),
    agentTemplates: await applyAgentTemplateSteps(db, plan, ownership),
    connectorTemplates: await applyConnectorTemplateSteps(db, hints, plan, ownership),
    themes: await applyThemeSteps(db, plan, ownership),
  };
}

/**
 * Records that the item's platform components are written from `version`
 * (`catalog_items.platform_synced_version`, the version orgs install).
 */
export async function markCatalogSynced(
  db: KernelSchemaDb,
  itemId: string,
  version: string,
): Promise<void> {
  await db
    .updateTable("catalog_items")
    .set({ platform_synced_version: version })
    .where("id", "=", itemId)
    .execute();
}
