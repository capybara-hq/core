import { PLATFORM_OWNER } from "../../catalog/ownership.js";
import type { KernelSchemaDb, SkillManifest, SourceFormat } from "../../db/kernel-schema.js";
import { ApiError } from "../../errors.js";
import { invocationOf } from "../catalog.js";
import type { SkillSummary } from "./types.js";

/** Standard 404 error when a skill is missing, deleted, or not visible in the org. */
export const notFound = (): ApiError => new ApiError("skill.not_found", "Skill not found");

/** Orders skill summaries by name, breaking ties by id. */
export function compareSkillSummaries(
  a: { name: string; id: string },
  b: { name: string; id: string },
): number {
  if (a.name < b.name) return -1;
  if (a.name > b.name) return 1;
  return a.id < b.id ? -1 : 1;
}

export interface SummaryRow {
  id: string;
  scope: "org" | "agent";
  agent_id: string | null;
  name: string;
  description: string;
  current_version: number;
  created_by: string | null;
  created_at: Date;
  updated_at: Date;
  item_name: string | null;
  source_format: SourceFormat | null;
  manifest: SkillManifest | null;
  shareable: boolean;
}

/** Maps a joined `skills` summary row to an org-origin `SkillSummary`. */
export const summary = (r: SummaryRow): SkillSummary => {
  const inv = r.manifest ? invocationOf(r.manifest) : { model: true, user: true };
  return {
    id: r.id,
    scope: r.scope,
    agentId: r.agent_id,
    name: r.name,
    description: r.description,
    currentVersion: r.current_version,
    createdBy: r.created_by,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    plugin: r.item_name,
    sourceFormat: r.source_format ?? "capybara",
    manual: inv.model === false,
    fork: inv.fork !== undefined,
    origin: "org",
    shareable: r.scope === "org" && r.shareable,
  };
};

/** Platform skills with the columns of {@link summary} (phase 2). */
export const platformSummaryQuery = (db: KernelSchemaDb) =>
  db
    .selectFrom("platform_skills as p")
    .leftJoin("platform_skill_versions as v", (j) =>
      j.onRef("v.skill_id", "=", "p.id").onRef("v.version", "=", "p.current_version"),
    )
    .leftJoin("orgs as owner", "owner.id", "p.owner_org_id")
    .select([
      "p.id",
      "p.name",
      "p.description",
      "p.current_version",
      "p.created_at",
      "p.updated_at",
      "p.plugin_name",
      "p.owner_org_id",
      "owner.name as owner_name",
      "v.source_format",
      "v.manifest",
    ])
    .where("p.deleted_at", "is", null);

/** Maps a joined `platform_skills` summary row to a platform-origin `SkillSummary`. */
export const platformSummary = (
  r: Awaited<ReturnType<ReturnType<typeof platformSummaryQuery>["executeTakeFirstOrThrow"]>>,
): SkillSummary => ({
  ...summary({
    id: r.id,
    scope: "org",
    agent_id: null,
    name: r.name,
    description: r.description,
    current_version: r.current_version,
    created_by: null,
    created_at: r.created_at,
    updated_at: r.updated_at,
    item_name: r.plugin_name,
    source_format: r.source_format,
    manifest: r.manifest,
    shareable: false,
  }),
  origin: "platform",
  owner:
    r.owner_org_id === null
      ? PLATFORM_OWNER
      : { kind: "org", orgId: r.owner_org_id, name: r.owner_name ?? r.owner_org_id },
});

/**
 * Skills with their summary columns: the catalog item name (provenance) and the current version's
 * source format and manifest.
 */
// org-filter: a builder only; every caller adds the org filter or narrows to the id of a skill it
// read or wrote in its org just before
export const summaryQuery = (db: KernelSchemaDb) =>
  db
    .selectFrom("skills as s")
    .leftJoin("catalog_items as i", "i.id", "s.catalog_item_id")
    .leftJoin("skill_versions as v", (j) =>
      j.onRef("v.skill_id", "=", "s.id").onRef("v.version", "=", "s.current_version"),
    )
    .select([
      "s.id",
      "s.scope",
      "s.agent_id",
      "s.name",
      "s.description",
      "s.current_version",
      "s.created_by",
      "s.created_at",
      "s.updated_at",
      "i.name as item_name",
      "v.source_format",
      "v.manifest",
      "s.shareable",
    ]);

/**
 * The platform skill the org's live org skill `name` was promoted to (ruling P3-3: linked without
 * a pin to a live platform skill the org owns), else undefined. `id`: only that skill.
 */
export async function promotedSkillNamed(
  db: KernelSchemaDb,
  orgId: string,
  name: string,
  id?: string,
): Promise<string | undefined> {
  let q = db
    .selectFrom("skills as s")
    .innerJoin("platform_skills as p", "p.id", "s.platform_skill_id")
    .select("p.id")
    .where("s.org_id", "=", orgId)
    .where("s.scope", "=", "org")
    .where("s.name", "=", name)
    .where("s.deleted_at", "is", null)
    .where("s.pinned_version", "is", null)
    .where("p.owner_org_id", "=", orgId)
    .where("p.deleted_at", "is", null);
  if (id !== undefined) q = q.where("s.id", "=", id);
  return (await q.executeTakeFirst())?.id;
}

/**
 * The summary of the org's skill `copyId` it promoted to `platformId`, as it serves now: the
 * platform row's current version (ruling P3-4) under the org row's id, still the org's own.
 */
export async function promotedSummary(
  db: KernelSchemaDb,
  copyId: string,
  platformId: string,
): Promise<SkillSummary> {
  const own = await summaryQuery(db).where("s.id", "=", copyId).executeTakeFirstOrThrow();
  const p = await platformSummaryQuery(db).where("p.id", "=", platformId).executeTakeFirst();
  if (!p) return summary(own);
  return {
    ...platformSummary(p),
    id: copyId,
    origin: "org",
    plugin: own.item_name,
    createdBy: own.created_by,
    createdAt: own.created_at,
    shareable: own.shareable,
  };
}
