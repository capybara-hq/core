import type { AgentTemplate, AgentTemplateTier } from "@capybara-hq/plugin-sdk";
import type { KernelSchemaDb, SourceFormat } from "../../db/kernel-schema.js";

/** A usable template of an org (`GET` listings, the agent page). */
export interface AgentTemplateView {
  id: string;
  name: string;
  plugin: string | null;
  /** The roster type: `<plugin>:<name>`, or the bare `<name>` without a plugin. */
  type: string;
  description: string;
  model: AgentTemplateTier;
  version: number;
  sourceFormat: SourceFormat;
  catalogItemId: string | null;
  catalogVersion: string | null;
  /** `org`: the org's own template; `platform`: a platform template on in the org. */
  origin: "org" | "platform";
  /**
   * Platform templates: this org's unpinned copies linked to it (ruling B2). They resolve to this
   * template under their own ids, so an agent that selects one of them selects this template.
   */
  linkedIds?: string[];
}

/** A template with its current definition (an org row, a linked copy or a platform template). */
export interface TemplateRow {
  /** The org template's id (a linked copy keeps its own), or the platform template's. */
  id: string;
  name: string;
  plugin: string | null;
  version: number;
  template: AgentTemplate;
  sourceFormat: SourceFormat;
  catalogItemId: string | null;
  catalogVersion: string | null;
  /** `platform` for a platform template and for a linked copy that resolves to one. */
  origin: "org" | "platform";
  /**
   * The platform template whose content this is (a platform template, or an unpinned linked
   * copy); absent for the org's own content (a pinned copy included). `subagent_started` records
   * it, so evals tell the two version namespaces apart.
   */
  platformTemplateId?: string;
  /**
   * The org's own template it promoted (ruling P3-3), served from its platform template: listed
   * as the org's own. Never recorded in an event.
   */
  ownedCopy?: true;
}

/** The org's own agent template row (rulings P3-6, P4-13), as its owner acts on it. */
export interface OwnTemplate {
  id: string;
  name: string;
  current_version: number;
  shareable: boolean;
  /** The platform row it was promoted to (ruling P3-3), or null while it is an org row only. */
  link: string | null;
}

/**
 * Where a template version comes from: a plugin version of the catalog, or (ruling P4-9) the org
 * itself (save as template, an edit of an org template): `plugin`, `catalogItemId` and
 * `catalogVersion` null.
 */
export interface TemplateSource {
  orgId: string;
  plugin: string | null;
  /** The catalog item of the plugin; absent or null for an org template (ruling P4-9). */
  catalogItemId?: string | null;
  catalogVersion: string | null;
  sourceFormat: SourceFormat;
}

/** An org row or a platform row before its tool keys are normalized. */
export interface RawRow {
  id: string;
  name: string;
  plugin: string | null;
  version: number;
  definition: unknown;
  sourceFormat: SourceFormat;
  catalogItemId: string | null;
  catalogVersion: string | null;
  origin: "org" | "platform";
  platformTemplateId?: string;
  ownedCopy?: true;
}

/** The roster type of a template: `<plugin>:<name>`, the bare `<name>` without a plugin. */
export const templateTypeOf = (plugin: string | null, name: string): string =>
  plugin ? `${plugin}:${name}` : name;

/** Code-unit string comparison matching `<` / `>` ordering. */
export function compareStrings(a: string, b: string): number {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}

export const baseQuery = (db: KernelSchemaDb, orgId: string) =>
  db
    .selectFrom("agent_templates as t")
    .innerJoin("agent_template_versions as v", (j) =>
      j.onRef("v.template_id", "=", "t.id").onRef("v.version", "=", "t.current_version"),
    )
    .select([
      "t.id",
      "t.name",
      "t.plugin_name",
      "t.current_version",
      "t.catalog_item_id",
      "t.platform_template_id",
      "t.pinned_version",
      "v.definition",
      "v.source_format",
      "v.catalog_version",
    ])
    .where("t.org_id", "=", orgId)
    .where("t.deleted_at", "is", null);

export type OrgQueryRow = Awaited<ReturnType<ReturnType<typeof baseQuery>["execute"]>>[number];

export const orgRaw = (r: OrgQueryRow): RawRow => ({
  id: r.id,
  name: r.name,
  plugin: r.plugin_name,
  version: r.current_version,
  definition: r.definition,
  sourceFormat: r.source_format,
  catalogItemId: r.catalog_item_id,
  catalogVersion: r.catalog_version,
  // a pinned copy keeps its link but serves its own version: no platform content source
  origin: "org",
});

/** Stored rows as {@link TemplateRow}s. */
export function normalized(rows: readonly RawRow[]): TemplateRow[] {
  return rows.map(({ definition, ...r }) => ({ ...r, template: definition as AgentTemplate }));
}

/**
 * The listing view of a usable template; `linkedIds`: the org's unpinned copies linked to it (a
 * platform template only).
 */
export function templateViewOf(t: TemplateRow, linkedIds: string[]): AgentTemplateView {
  return {
    id: t.id,
    name: t.name,
    plugin: t.plugin,
    type: templateTypeOf(t.plugin, t.name),
    description: typeof t.template.description === "string" ? t.template.description : "",
    model: t.template.model ?? "inherit",
    version: t.version,
    sourceFormat: t.sourceFormat,
    catalogItemId: t.catalogItemId,
    catalogVersion: t.catalogVersion,
    // the org's own template it promoted is the org's own, whatever version it serves
    origin: t.ownedCopy ? "org" : t.origin,
    ...(t.origin === "platform" && !t.ownedCopy && { linkedIds }),
  };
}
