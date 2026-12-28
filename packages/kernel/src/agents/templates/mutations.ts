import { randomUUID } from "node:crypto";
import type { AgentTemplate } from "@capybara-hq/plugin-sdk";
import type { KernelSchemaDb } from "../../db/kernel-schema.js";
import { canonicalJson } from "../../tools/canonical-json.js";
import type { TemplateSource } from "./types.js";

/**
 * Writes `template` as the org's live template `<plugin>:<name>` (the bare `<name>` when `plugin`
 * is null) in the caller's transaction (the caller holds the org row lock): a new template
 * (version 1, `created`), a new version of the live one when its definition differs (`changed`,
 * the version added), or nothing when it is equal.
 */
export async function putTemplateVersionIn(
  t: KernelSchemaDb,
  s: TemplateSource,
  template: AgentTemplate,
): Promise<{ id: string; version: number; created: boolean; changed: boolean }> {
  const live = await t
    .selectFrom("agent_templates as a")
    .innerJoin("agent_template_versions as v", (j) =>
      j.onRef("v.template_id", "=", "a.id").onRef("v.version", "=", "a.current_version"),
    )
    .select(["a.id", "a.current_version", "v.definition"])
    .where("a.org_id", "=", s.orgId)
    .where((eb) =>
      s.plugin === null ? eb("a.plugin_name", "is", null) : eb("a.plugin_name", "=", s.plugin),
    )
    .where("a.name", "=", template.name)
    .where("a.deleted_at", "is", null)
    .forUpdate("a")
    .executeTakeFirst();
  if (live && canonicalJson(live.definition) === canonicalJson(template)) {
    return { id: live.id, version: live.current_version, created: false, changed: false };
  }
  const id = live?.id ?? randomUUID();
  const version = live ? live.current_version + 1 : 1;
  if (!live) {
    await t
      .insertInto("agent_templates")
      .values({
        id,
        org_id: s.orgId,
        name: template.name,
        catalog_item_id: s.catalogItemId ?? null,
        plugin_name: s.plugin,
        current_version: 1,
      })
      .execute();
  }
  await t
    .insertInto("agent_template_versions")
    .values({
      template_id: id,
      version,
      definition: JSON.stringify(template),
      source_format: s.sourceFormat,
      catalog_version: s.catalogVersion,
    })
    .execute();
  if (live) {
    await t
      .updateTable("agent_templates")
      .set({
        current_version: version,
        catalog_item_id: s.catalogItemId ?? null,
        updated_at: new Date(),
      })
      .where("id", "=", id)
      .where("org_id", "=", s.orgId)
      .execute();
  }
  return { id, version, created: !live, changed: true };
}

/**
 * Undoes `version` of a live template when it is still the current one (an install or upgrade
 * rolled back): the version row goes and the template is back at the version before. Returns
 * whether anything changed.
 */
export async function revertTemplateVersionIn(
  t: KernelSchemaDb,
  orgId: string,
  id: string,
  version: number,
): Promise<boolean> {
  if (version <= 1) return false;
  // catalog_item_id is not restored (skills.revertVersionIn does restore its own): a template's
  // versions all come from the one catalog item of its plugin name, so it never changes
  const r = await t
    .updateTable("agent_templates")
    .set({ current_version: version - 1, updated_at: new Date() })
    .where("id", "=", id)
    .where("org_id", "=", orgId)
    .where("current_version", "=", version)
    .where("deleted_at", "is", null)
    .executeTakeFirst();
  if (r.numUpdatedRows === 0n) return false;
  await t
    .deleteFrom("agent_template_versions")
    .where("template_id", "=", id)
    .where("version", "=", version)
    .execute();
  return true;
}

/**
 * Removes a template (soft delete: sub-agents already started keep their frozen definition, and
 * the roster skips it). Returns whether it was live.
 */
export async function softDeleteTemplateIn(
  t: KernelSchemaDb,
  orgId: string,
  id: string,
): Promise<boolean> {
  const r = await t
    .updateTable("agent_templates")
    .set({ deleted_at: new Date(), updated_at: new Date() })
    .where("id", "=", id)
    .where("org_id", "=", orgId)
    .where("deleted_at", "is", null)
    .executeTakeFirst();
  return r.numUpdatedRows > 0n;
}
