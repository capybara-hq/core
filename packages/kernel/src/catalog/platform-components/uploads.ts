import type { AgentTemplate } from "@capybara-hq/plugin-sdk";
import type { KernelSchemaDb, SkillManifest } from "../../db/kernel-schema.js";
import { ApiError } from "../../errors.js";
import { audit } from "../../identity/audit.js";
import { skillManifest } from "../../skills/package.js";
import {
  isPromoted,
  type OwnerVersion,
  ownedByOrg,
  type UploadActor,
  versionStale,
} from "./types.js";

export interface LivePlatformComponent {
  id: string;
  name: string;
  plugin_name: string | null;
  current_version: number;
  owner_org_id: string | null;
  catalog_item_id: string | null;
  promoted: boolean;
}

export async function readLiveSkill(
  db: KernelSchemaDb,
  id: string,
): Promise<LivePlatformComponent> {
  const live = await db
    .selectFrom("platform_skills")
    .select(["id", "name", "plugin_name", "current_version", "owner_org_id", "catalog_item_id"])
    .where("id", "=", id)
    .where("deleted_at", "is", null)
    .executeTakeFirst();
  if (!live) throw new ApiError("component.not_found", `Platform skill ${id} not found`);
  return { ...live, promoted: isPromoted(live) };
}

export async function readLiveTemplate(
  db: KernelSchemaDb,
  id: string,
): Promise<LivePlatformComponent> {
  const live = await db
    .selectFrom("platform_agent_templates")
    .select(["id", "name", "plugin_name", "current_version", "owner_org_id", "catalog_item_id"])
    .where("id", "=", id)
    .where("deleted_at", "is", null)
    .executeTakeFirst();
  if (!live) throw new ApiError("component.not_found", `Platform agent template ${id} not found`);
  return { ...live, promoted: isPromoted(live) };
}

export async function insertOwnerSkillVersion(
  db: KernelSchemaDb,
  v: OwnerVersion,
  manifest: SkillManifest,
  actorAccountId: string | null,
): Promise<number> {
  const row = await db
    .selectFrom("platform_skills")
    .select(["current_version"])
    .where("id", "=", v.platformId)
    .where("deleted_at", "is", null)
    .forUpdate()
    .executeTakeFirst();
  if (row?.current_version !== v.to - 1) throw versionStale();
  const cur = await db
    .selectFrom("platform_skill_versions")
    .select(["source_format"])
    .where("skill_id", "=", v.platformId)
    .where("version", "=", row.current_version)
    .executeTakeFirstOrThrow();
  await db
    .updateTable("platform_skills")
    .set({ current_version: v.to, description: manifest.description, updated_at: new Date() })
    .where("id", "=", v.platformId)
    .execute();
  await db
    .insertInto("platform_skill_versions")
    .values({
      skill_id: v.platformId,
      version: v.to,
      manifest: JSON.stringify(manifest),
      object_prefix: v.prefix,
      catalog_version: null,
      source_format: cur.source_format,
      created_by: actorAccountId,
    })
    .execute();
  return v.to;
}

export async function insertUploadedSkillVersion(
  db: KernelSchemaDb,
  actor: UploadActor,
  live: { id: string; name: string; plugin_name: string | null; current_version: number },
  to: number,
  prefix: string,
  pkg: Parameters<typeof skillManifest>[0],
): Promise<void> {
  const row = await db
    .selectFrom("platform_skills")
    .select(["current_version", "owner_org_id", "catalog_item_id"])
    .where("id", "=", live.id)
    .where("deleted_at", "is", null)
    .forUpdate()
    .executeTakeFirst();
  if (row?.current_version !== live.current_version) throw versionStale();
  if (isPromoted(row)) throw ownedByOrg("skill", live.name);
  const cur = await db
    .selectFrom("platform_skill_versions")
    .select(["source_format"])
    .where("skill_id", "=", live.id)
    .where("version", "=", live.current_version)
    .executeTakeFirstOrThrow();
  const manifest = skillManifest(pkg);
  await db
    .updateTable("platform_skills")
    .set({ current_version: to, description: manifest.description, updated_at: new Date() })
    .where("id", "=", live.id)
    .execute();
  await db
    .insertInto("platform_skill_versions")
    .values({
      skill_id: live.id,
      version: to,
      manifest: JSON.stringify(manifest),
      object_prefix: prefix,
      catalog_version: null,
      source_format: cur.source_format,
      updated_on_own: true,
      created_by: actor.accountId,
    })
    .execute();
  await audit(db, {
    actorAccountId: actor.accountId,
    ...(actor.actorTokenId !== undefined && { actorTokenId: actor.actorTokenId }),
    action: "component.version_uploaded",
    target: live.id,
    detail: {
      kind: "skill",
      name: live.name,
      plugin: live.plugin_name,
      from: live.current_version,
      to,
      ...actor.auditDetail,
    },
  });
}

export async function insertUploadedTemplateVersion(
  db: KernelSchemaDb,
  actor: UploadActor,
  live: { id: string; name: string; plugin_name: string | null; current_version: number },
  to: number,
  prefix: string,
  template: AgentTemplate,
): Promise<void> {
  const row = await db
    .selectFrom("platform_agent_templates")
    .select(["current_version", "owner_org_id", "catalog_item_id"])
    .where("id", "=", live.id)
    .where("deleted_at", "is", null)
    .forUpdate()
    .executeTakeFirst();
  if (row?.current_version !== live.current_version) throw versionStale();
  if (isPromoted(row)) throw ownedByOrg("agent template", live.name);
  const cur = await db
    .selectFrom("platform_agent_template_versions")
    .select(["source_format"])
    .where("template_id", "=", live.id)
    .where("version", "=", live.current_version)
    .executeTakeFirstOrThrow();
  await db
    .updateTable("platform_agent_templates")
    .set({ current_version: to, description: template.description, updated_at: new Date() })
    .where("id", "=", live.id)
    .execute();
  await db
    .insertInto("platform_agent_template_versions")
    .values({
      template_id: live.id,
      version: to,
      definition: JSON.stringify(template),
      object_prefix: prefix,
      catalog_version: null,
      source_format: cur.source_format,
      updated_on_own: true,
      created_by: actor.accountId,
    })
    .execute();
  await audit(db, {
    actorAccountId: actor.accountId,
    ...(actor.actorTokenId !== undefined && { actorTokenId: actor.actorTokenId }),
    action: "component.version_uploaded",
    target: live.id,
    detail: {
      kind: "agent_template",
      name: live.name,
      plugin: live.plugin_name,
      from: live.current_version,
      to,
      ...actor.auditDetail,
    },
  });
}
