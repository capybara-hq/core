import type { AgentTemplate } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { KernelDb } from "../infra/database/kernel-db.js";
import { loadTemplates, usableTemplates } from "./templates/queries.js";
import { type AgentTemplateView, templateTypeOf, templateViewOf } from "./templates/types.js";

/**
 * Agent templates of an org (sub-agents spec §16): its own `agent_templates` (one live row per org,
 * plugin and name) with `agent_template_versions` (the parsed template), and the platform templates
 * (plugin scope phase 2, rulings A2, C2: `platform_agent_templates`) that are on in the org. Plugin
 * install, upgrade and uninstall write the org rows through the `…In` functions in the caller's
 * transaction; the roster and the effective definition read both through {@link loadTemplates}.
 * An org copy linked to a platform template (ruling B2) resolves to the platform template's current
 * version under the copy's own id unless pinned. A copy linked to a platform template its own org
 * owns (promote on share, ruling P3-3) serves its own stored version while that is the platform
 * template's current one, and is listed instead of it. No in-process state.
 */

export {
  putTemplateVersionIn,
  revertTemplateVersionIn,
  softDeleteTemplateIn,
} from "./templates/mutations.js";
export { platformTemplatesOn, templateTypeClashes } from "./templates/platform.js";
export { loadTemplates, readOwnTemplate, usableTemplates } from "./templates/queries.js";
export {
  type AgentTemplateView,
  type OwnTemplate,
  type TemplateRow,
  type TemplateSource,
  templateTypeOf,
  templateViewOf,
} from "./templates/types.js";

/** Reads the org's agent templates (consumed by the roster, the agent page and Task 19's API). */
@Injectable()
export class AgentTemplatesService {
  constructor(@Inject(KernelDb) private readonly db: KernelDb) {}

  /**
   * Every usable template of the org ({@link usableTemplates}), by plugin then name; a platform
   * template carries the ids of the org's unpinned copies linked to it (`linkedIds`).
   */
  async listForOrg(orgId: string): Promise<AgentTemplateView[]> {
    const usable = await usableTemplates(this.db.db, orgId);
    const platformIds = usable.filter((t) => t.origin === "platform").map((t) => t.id);
    const links =
      platformIds.length === 0
        ? []
        : await this.db.db
            .selectFrom("agent_templates")
            .select(["id", "platform_template_id"])
            .where("org_id", "=", orgId)
            .where("deleted_at", "is", null)
            .where("pinned_version", "is", null)
            .where("platform_template_id", "in", platformIds)
            .orderBy("id")
            .execute();
    const linked = new Map<string, string[]>();
    for (const l of links) {
      const k = l.platform_template_id as string;
      linked.set(k, [...(linked.get(k) ?? []), l.id]);
    }
    return usable.map((t) => templateViewOf(t, linked.get(t.id) ?? []));
  }

  /** A usable template by id or by its roster type; null when there is none. */
  async resolve(
    orgId: string,
    ref: string,
  ): Promise<{
    id: string;
    version: number;
    plugin: string | null;
    template: AgentTemplate;
  } | null> {
    const t =
      (await loadTemplates(this.db.db, orgId, [ref])).get(ref) ??
      (await usableTemplates(this.db.db, orgId)).find(
        (u) => templateTypeOf(u.plugin, u.name) === ref,
      );
    if (!t) return null;
    return { id: t.id, version: t.version, plugin: t.plugin, template: t.template };
  }
}
