// Org agent templates (plugin scope phase 4, spec §15, rulings P4-9 to P4-13): save-as-template
// writes an org row (`agent_templates`, no plugin, a bare `<name>`, version 1) from an agent, the
// template detail reads any template usable in the org, and the owner org's admins write new
// versions. Deleting and shareable are `OwnedItems`' (the P3 owner rules). No in-process state.
import type { AgentTemplate } from "@capybara-hq/plugin-sdk";
import { Inject, Injectable } from "@nestjs/common";
import { offeredNamed } from "../catalog/component-state.js";
import { type Owner, ownerOf, ownersOf } from "../catalog/ownership.js";
import type { KernelSchemaDb } from "../db/kernel-schema.js";
import { ApiError } from "../errors.js";
import { audit } from "../identity/audit.js";
import { notifySharedUpdate } from "../inbox/org-notices.js";
import { KernelDb } from "../infra/database/kernel-db.js";
import { TransactionHost } from "../infra/database/transaction-host.js";
import { Transactional } from "../infra/database/transactional.decorator.js";
import type { HintPublisher } from "../invalidation/audiences.js";
import { InvalidationHints } from "../invalidation/invalidation-hints.js";
import { OrgLock } from "../orgs/org-lock.js";
import { canonicalJson } from "../tools/canonical-json.js";
import { ToolRegistry } from "../tools/registry.js";
import { AgentLookup } from "./agent-lookup.js";
import { templateFromAgent } from "./org-templates/from-agent.js";
import {
  type AgentTemplateDetail,
  RESERVED_TEMPLATE_NAMES,
  type SaveAsOmission,
} from "./org-templates/types.js";
import { canonicalEndpoints, parseTemplateDefinition } from "./org-templates/validation.js";
import {
  loadTemplates,
  type OwnTemplate,
  putTemplateVersionIn,
  readOwnTemplate,
  type TemplateRow,
  templateTypeOf,
  templateViewOf,
  usableTemplates,
} from "./templates.js";

export { templateFromAgent } from "./org-templates/from-agent.js";
export {
  type AgentTemplateDetail,
  RESERVED_TEMPLATE_NAMES,
  type SaveAsOmission,
} from "./org-templates/types.js";
export {
  canonicalEndpoints,
  parseTemplateDefinition,
  sanitizeEndpoint,
} from "./org-templates/validation.js";

const notFound = () => new ApiError("component.not_found", "Agent template not found");
const agentNotFound = () => new ApiError("agent.not_found", "Agent not found");

function nameClashMessage(name: string, orgId: string, owner: Owner): string {
  if (owner.kind === "platform") {
    return `An agent template named ${name} is already used in this organization (the platform's)`;
  }
  if (owner.orgId === orgId) {
    return `An agent template named ${name} already exists in this organization`;
  }
  return `An agent template named ${name} is already used in this organization (from organization ${owner.name})`;
}

/**
 * The org's agent templates beyond the plugin ones (rulings P4-9 to P4-12): save as template, the
 * detail of a usable template and the owner's new versions. Writes run under the org row lock,
 * with `agents.manage` re-checked there.
 */
@Injectable()
export class OrgAgentTemplates {
  constructor(
    @Inject(KernelDb) private readonly kdb: KernelDb,
    @Inject(OrgLock) private readonly orgLock: Pick<OrgLock, "lockAndAuthorize">,
    @Inject(AgentLookup) private readonly agents: Pick<AgentLookup, "view">,
    @Inject(TransactionHost) readonly txHost: TransactionHost,
    /** The extension tools loaded here (a wholly turned-off extension saved as its tool keys). */
    @Inject(ToolRegistry) private readonly tools: Pick<ToolRegistry, "extensionToolSpecs">,
    @Inject(InvalidationHints) private readonly hints: HintPublisher,
  ) {}

  private get db(): KernelSchemaDb {
    return this.kdb.db;
  }

  /**
   * Save as template (ruling P4-9): the org's live agent `agentId` (any one: an org admin may edit
   * every agent of the org) saved as the org template `name` (version 1, `plugin_name` null),
   * mapped by {@link templateFromAgent}. The bare name must be free in the org (rule 10): a usable
   * template of that type, one of the org's own rows of that name, or a live platform template
   * the org created under that name -> 409 `agent_template.name_taken` naming its owner (details
   * `[{ owner, templateId }]`). Audits `agent_template.created`.
   */
  @Transactional()
  async saveAs(
    orgId: string,
    actor: string,
    agentId: string,
    meta: { name: string; description: string },
    actorTokenId?: string,
    auditDetail?: Record<string, unknown>,
  ): Promise<{ template: AgentTemplateDetail; omitted: SaveAsOmission[] }> {
    const t = this.db;
    await this.orgLock.lockAndAuthorize(orgId, actor, "agents.manage");
    const live = await t
      .selectFrom("agents")
      .where("agents.is_direct", "=", false)
      .select("id")
      .where("id", "=", agentId)
      .where("org_id", "=", orgId)
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    if (!live) throw agentNotFound();
    const agent = await this.agents.view(agentId);
    await this.assertNameFree(orgId, meta.name);
    const { template, omitted } = await templateFromAgent(
      t,
      orgId,
      agent,
      meta,
      this.tools.extensionToolSpecs().map((x) => ({ plugin: x.plugin, name: x.spec.name })),
    );
    const put = await putTemplateVersionIn(
      t,
      { orgId, plugin: null, catalogItemId: null, catalogVersion: null, sourceFormat: "capybara" },
      template,
    );
    await audit(t, {
      actorAccountId: actor,
      ...(actorTokenId !== undefined && { actorTokenId }),
      orgId,
      action: "agent_template.created",
      target: put.id,
      detail: {
        name: template.name,
        fromAgent: agentId,
        omitted: omitted.length,
        ...auditDetail,
      },
    });
    return { template: await this.detail(orgId, put.id), omitted };
  }

  /**
   * Rule 10 for a new org template named `name` (a bare type): refused for a reserved roster name
   * (details `[{ reserved: true }]`), and while the org's usable set has that type, the org has a
   * live row of that name without a plugin (an unusable copy too: the live-name index), a
   * plugin-less platform template of that name is offered to the org (ruling P2-3's alignment),
   * or the platform has a live template the org created under that name (promotion would clash).
   */
  private async assertNameFree(orgId: string, name: string): Promise<void> {
    const t = this.db;
    const clash = (owner: Owner, templateId: string): never => {
      throw new ApiError("agent_template.name_taken", nameClashMessage(name, orgId, owner), [
        { owner, templateId },
      ]);
    };
    if (RESERVED_TEMPLATE_NAMES.has(name)) {
      throw new ApiError(
        "agent_template.name_taken",
        `${name} is a built-in sub-agent type; choose another name`,
        [{ reserved: true }],
      );
    }
    const own = await t
      .selectFrom("agent_templates")
      .select("id")
      .where("org_id", "=", orgId)
      .where("plugin_name", "is", null)
      .where("name", "=", name)
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    const self = ownerOf(orgId, await ownersOf(t, [orgId]));
    if (own) clash(self, own.id);
    const usable = (await usableTemplates(t, orgId)).find(
      (u) => templateTypeOf(u.plugin, u.name) === name,
    );
    if (usable) clash(await this.ownerOfRow(orgId, usable), usable.id);
    // offered to the org but not on (a switch away, as ruling P2-3 for skills): switching it on
    // later would put the name in the org twice
    const offered = (await offeredNamed(t, orgId, "agent_template", name)).find(
      (c) => c.plugin === null,
    );
    if (offered) {
      const ids = offered.ownerOrgId === null ? [] : [offered.ownerOrgId];
      clash(ownerOf(offered.ownerOrgId, await ownersOf(t, ids)), offered.id);
    }
    const origin = await t
      .selectFrom("platform_agent_templates")
      .select(["id", "owner_org_id"])
      .where("origin_org_id", "=", orgId)
      .where("plugin_name", "is", null)
      .where("name", "=", name)
      .where("deleted_at", "is", null)
      .executeTakeFirst();
    if (origin) {
      const ids = origin.owner_org_id === null ? [] : [origin.owner_org_id];
      clash(ownerOf(origin.owner_org_id, await ownersOf(t, ids)), origin.id);
    }
  }

  /**
   * A template usable in the org by id ({@link loadTemplates}: an org row, a linked copy, a
   * platform template on in the org), or the org's own template whatever its switch, with its
   * definition, owner and the org's flags. Otherwise -> 404 `component.not_found`.
   */
  async detail(orgId: string, id: string): Promise<AgentTemplateDetail> {
    const own = await this.ownRow(orgId, id, false);
    // the owner opens its own template even while it is switched off in its own org (a promoted
    // one whose platform row the org switched off is not in its usable set)
    const inSet = (await loadTemplates(this.db, orgId, [id])).get(id);
    const t = inSet ?? (own && (await this.ownServed(own)));
    if (!t) throw notFound();
    let linked: string[] = [];
    if (t.origin === "platform" && !t.ownedCopy && t.id === t.platformTemplateId) {
      linked = (
        await this.db
          .selectFrom("agent_templates")
          .select("id")
          .where("org_id", "=", orgId)
          .where("deleted_at", "is", null)
          .where("pinned_version", "is", null)
          .where("platform_template_id", "=", t.id)
          .orderBy("id")
          .execute()
      ).map((r) => r.id);
    }
    return {
      ...templateViewOf(t, linked),
      definition: t.template,
      owner: own
        ? ownerOf(orgId, await ownersOf(this.db, [orgId]))
        : await this.ownerOfRow(orgId, t),
      owned: own !== undefined,
      shareable: own?.shareable ?? false,
      promoted: own !== undefined && own.link !== null,
      usable: inSet !== undefined,
    };
  }

  /**
   * A new version of the org's own template `id` (ruling P4-12; `agents.manage` re-checked under
   * the org row lock): `definition` is validated like a template file and keeps its name;
   * `expectedVersion` must be the version the editor read (else 409
   * `agent_template.version_conflict`). An unshared template gets a new version of its org row; a
   * promoted one a new version of its platform row (ruling P3-4), which the org row then serves
   * (ruling P3-43), and the orgs using it are told (`shared_item_updated`). An unchanged
   * definition writes nothing. Not the org's own -> 409 `catalog.not_owned`; missing -> 404.
   * Agents created earlier are never touched. Audits `agent_template.updated`.
   */
  @Transactional()
  async update(
    orgId: string,
    actor: string,
    id: string,
    body: { definition: Record<string, unknown>; expectedVersion: number },
    actorTokenId?: string,
    auditDetail?: Record<string, unknown>,
  ): Promise<AgentTemplateDetail> {
    const t = this.db;
    await this.orgLock.lockAndAuthorize(orgId, actor, "agents.manage");
    const row = await this.ownRow(orgId, id, true);
    if (!row) throw await this.notOwnedOrMissing(orgId, id);
    const template = canonicalEndpoints(parseTemplateDefinition(body.definition));
    if (template.name !== row.name) {
      throw new ApiError("validation_failed", "The name of an agent template cannot change", [
        { path: "definition.name", message: `must stay ${row.name}` },
      ]);
    }
    const conflict = (now: number) =>
      new ApiError(
        "agent_template.version_conflict",
        `The agent template was changed by someone else (now version ${now}, expected ${body.expectedVersion}); reload it and apply your changes again`,
      );
    if (row.link === null) {
      if (row.current_version !== body.expectedVersion) throw conflict(row.current_version);
      const put = await putTemplateVersionIn(
        t,
        {
          orgId,
          plugin: null,
          catalogItemId: null,
          catalogVersion: null,
          sourceFormat: "capybara",
        },
        template,
      );
      if (put.changed) {
        await audit(t, {
          actorAccountId: actor,
          ...(actorTokenId !== undefined && { actorTokenId }),
          orgId,
          action: "agent_template.updated",
          target: id,
          detail: { name: row.name, from: row.current_version, to: put.version, ...auditDetail },
        });
      }
      return this.detail(orgId, id);
    }
    await this.updatePromoted(
      orgId,
      actor,
      id,
      row,
      row.link,
      template,
      body.expectedVersion,
      conflict,
      actorTokenId,
      auditDetail,
    );
    return this.detail(orgId, id);
  }

  private async updatePromoted(
    orgId: string,
    actor: string,
    id: string,
    row: OwnTemplate,
    link: string,
    template: AgentTemplate,
    expectedVersion: number,
    conflict: (now: number) => ApiError,
    actorTokenId?: string,
    auditDetail?: Record<string, unknown>,
  ): Promise<void> {
    const t = this.db;
    const p = await t
      .selectFrom("platform_agent_templates as p")
      .innerJoin("platform_agent_template_versions as v", (j) =>
        j.onRef("v.template_id", "=", "p.id").onRef("v.version", "=", "p.current_version"),
      )
      .select(["p.current_version", "v.definition", "v.source_format"])
      .where("p.id", "=", link)
      .where("p.deleted_at", "is", null)
      .forUpdate("p")
      .executeTakeFirst();
    if (!p) throw notFound();
    if (p.current_version !== expectedVersion) throw conflict(p.current_version);
    if (canonicalJson(p.definition) === canonicalJson(template)) return;
    const to = p.current_version + 1;
    await t
      .updateTable("platform_agent_templates")
      .set({ current_version: to, description: template.description, updated_at: new Date() })
      .where("id", "=", link)
      .execute();
    await t
      .insertInto("platform_agent_template_versions")
      .values({
        template_id: link,
        version: to,
        definition: JSON.stringify(template),
        // an org template has no file: only its parsed definition is stored
        object_prefix: null,
        catalog_version: null,
        source_format: p.source_format,
        created_by: actor,
      })
      .execute();
    await notifySharedUpdate(
      t,
      this.hints,
      { kind: "agent_template", id: link },
      { name: row.name, from: String(p.current_version), to: String(to) },
    );
    await audit(t, {
      actorAccountId: actor,
      ...(actorTokenId !== undefined && { actorTokenId }),
      orgId,
      action: "agent_template.updated",
      target: id,
      detail: { name: row.name, platformId: link, from: p.current_version, to, ...auditDetail },
    });
  }

  /**
   * The org's own template `id` ({@link readOwnTemplate}, the predicate `OwnedItems` shares), or
   * undefined: another org's, a plugin's, or a copy of a platform template it does not own.
   */
  private async ownRow(
    orgId: string,
    id: string,
    forUpdate: boolean,
  ): Promise<OwnTemplate | undefined> {
    const r = await readOwnTemplate(this.db, orgId, id, forUpdate);
    return r !== undefined && "link" in r ? r : undefined;
  }

  /**
   * What the org's own template serves, read directly (its usable-set entry is missing while the
   * org switched its promoted template off): the platform row's current version when it is newer
   * than the org row's (ruling P3-43), else the org row's.
   */
  private async ownServed(own: OwnTemplate): Promise<TemplateRow | undefined> {
    const db = this.db;
    const platform =
      own.link === null
        ? undefined
        : await db
            .selectFrom("platform_agent_templates as p")
            .innerJoin("platform_agent_template_versions as v", (j) =>
              j.onRef("v.template_id", "=", "p.id").onRef("v.version", "=", "p.current_version"),
            )
            .select(["p.current_version", "v.definition", "v.source_format"])
            .where("p.id", "=", own.link)
            .executeTakeFirst();
    const row =
      platform !== undefined && platform.current_version !== own.current_version
        ? platform
        : await db
            .selectFrom("agent_template_versions")
            .select(["version as current_version", "definition", "source_format"])
            .where("template_id", "=", own.id)
            .where("version", "=", own.current_version)
            .executeTakeFirst();
    if (!row) return undefined;
    return {
      id: own.id,
      name: own.name,
      plugin: null,
      version: row.current_version,
      template: row.definition as AgentTemplate,
      sourceFormat: row.source_format,
      catalogItemId: null,
      catalogVersion: null,
      origin: "org",
    };
  }

  /** 409 `catalog.not_owned` for a template the org has but does not own, else 404. */
  private async notOwnedOrMissing(orgId: string, id: string): Promise<ApiError> {
    const t = (await loadTemplates(this.db, orgId, [id])).get(id);
    if (!t) return notFound();
    return new ApiError(
      "catalog.not_owned",
      `${t.name} is not this organization's own agent template; only its owner can change it`,
    );
  }

  /**
   * The owner of a usable template the org does not own itself: a platform template's (or a
   * linked copy's) `owner_org_id`, a plugin template's catalog item owner, else the platform.
   */
  private async ownerOfRow(orgId: string, t: TemplateRow): Promise<Owner> {
    const db = this.db;
    let ownerOrgId: string | null = null;
    if (t.platformTemplateId !== undefined || t.ownedCopy) {
      const pid =
        t.platformTemplateId ??
        (
          await db
            .selectFrom("agent_templates")
            .select("platform_template_id")
            .where("id", "=", t.id)
            .where("org_id", "=", orgId)
            .executeTakeFirst()
        )?.platform_template_id ??
        null;
      if (pid !== null) {
        ownerOrgId =
          (
            await db
              .selectFrom("platform_agent_templates")
              .select("owner_org_id")
              .where("id", "=", pid)
              .executeTakeFirst()
          )?.owner_org_id ?? null;
      }
    } else if (t.catalogItemId !== null) {
      ownerOrgId =
        (
          await db
            .selectFrom("catalog_items")
            .select("owner_org_id")
            .where("id", "=", t.catalogItemId)
            .executeTakeFirst()
        )?.owner_org_id ?? null;
    } else if (t.plugin === null) {
      // an org row without a plugin is the org's own
      ownerOrgId = orgId;
    }
    return ownerOf(ownerOrgId, await ownersOf(db, ownerOrgId === null ? [] : [ownerOrgId]));
  }
}
