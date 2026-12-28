import { ToolError } from "@capybara-hq/plugin-sdk";
import { z } from "zod";
import {
  ComponentDisabledSchema,
  ComponentParams,
  ComponentScopeFields,
  ComponentScopePreviewFields,
  ComponentShownSchema,
  ComponentTemplateVersionSchema,
  componentScopeRules,
} from "../../catalog/component-scope.schemas.js";
import type {
  ComponentScopePreview,
  ComponentScopeService,
  ComponentTarget,
  ComponentView,
} from "../../catalog/component-scope.service.js";
import type { ComponentKind } from "../../catalog/component-state.js";
import type { PlatformComponents } from "../../catalog/platform-components.js";
import { ApiError } from "../../errors.js";
import type { KernelConfigService } from "../../infra/config/kernel-config.service.js";
import type { KernelDb } from "../../infra/database/kernel-db.js";
import { FileRefSchema } from "../file-ref.js";
import { defineOperation, type PlatformOperation } from "../operation.js";
import { precheckBy, viaAgent } from "./errors.js";
import { Cursor, pageOf, startOf } from "./paging.js";
import { named, orElse } from "./summary.js";

/** Entries per page of the paged lists (the tool caps a bare list at 50). */
export const COMPONENT_PAGE = 50;
export const COMPONENT_EXAMPLE_ID = "3f1c2a9e-5b7d-4e21-9c0a-1d2e3f4a5b6c";
export const ComponentId = ComponentParams.shape.id;

/** What each kind is called in card summaries. */
export const COMPONENT_LABEL: Record<ComponentKind, { en: string; zh: string }> = {
  skill: { en: "platform skill", zh: "平台技能" },
  agent_template: { en: "platform agent template", zh: "平台智能体模板" },
  connector_template: { en: "platform connector template", zh: "平台连接器模板" },
  theme: { en: "platform theme", zh: "平台主题" },
};

const OTHER_ORG_COMPONENT =
  "This component belongs to another org; its owner manages it, and the admin console shows it.";

/** The refusal text of a name clash when the clashing orgs cannot be read again. */
const CLASH = "Other orgs already use this component's name, so the change is refused.";

/**
 * The refusal text of a name clash, one part per org: the org is named (platform data, spec
 * §14.5 item 1), the clashing skills, templates and plugins are counted, never named (they may be
 * that org's own).
 */
const clashText = (cs: ComponentScopePreview["conflicts"]): string =>
  cs.length === 0
    ? CLASH
    : `The change would offer a name twice, so it is refused: ${cs
        .map(
          (c) =>
            `"${c.name}" is already used in org ${c.orgName} (${c.skills.length} item(s), ${c.plugins.length} plugin(s))`,
        )
        .join("; ")}`;

const stateOf = (c: ComponentView) => (c.disabled || c.pluginStopped ? "disabled" : "on");

type OrgRef = { orgId: string; orgName: string };

/**
 * A platform component as the super admin's writes return it: the orgs it is on in and the orgs
 * its named scope lists are named (admin data in full, spec §14.5.1; another org's own component
 * never gets here, see `assertNotOtherOrgs`).
 */
const brief = (c: ComponentView, names: ReadonlyMap<string, string>) => {
  const ref = (orgId: string): OrgRef => ({ orgId, orgName: names.get(orgId) ?? orgId });
  return {
    id: c.id,
    name: c.name,
    kind: c.kind,
    state: stateOf(c),
    plugin: c.plugin,
    scope: c.scope,
    scopeMode: c.scopeMode,
    ...(c.scope === "named" && { scopeOrgs: c.orgs.map(ref) }),
    shownToOthers: c.shownToOthers,
    version: c.version,
    onIn: c.onIn.map(ref),
  };
};

/** The scope as card summaries say it. */
function scopeText(t: { scope?: string | undefined; orgs?: readonly string[] | undefined }) {
  if (t.scope === undefined) {
    return { zh: "跟随所属插件的范围", en: "follow its plugin's scope" };
  }
  if (t.scope === "named") {
    return {
      zh: `指定组织（${t.orgs?.length ?? 0} 个）`,
      en: `named (${t.orgs?.length ?? 0} orgs)`,
    };
  }
  if (t.scope === "all") {
    return { zh: "所有组织", en: "all orgs" };
  }
  return { zh: "可选", en: "optional" };
}

type ScopeInput = {
  scope?: "all" | "optional" | "named" | undefined;
  orgs?: string[] | undefined;
  disabled?: true | undefined;
};

function previewTarget(i: ScopeInput): ComponentTarget {
  if (i.scope !== undefined) {
    return { scope: i.scope, ...(i.orgs !== undefined && { orgs: i.orgs }) };
  }
  if (i.disabled === true) {
    return { disabled: true };
  }
  return { follow: true };
}

const scopeTarget = (i: ScopeInput): ComponentTarget =>
  i.scope !== undefined
    ? { scope: i.scope, ...(i.orgs !== undefined && { orgs: i.orgs }) }
    : { follow: true };

const scopeBody = (i: ScopeInput & { scopeHash: string }) =>
  i.scope !== undefined
    ? {
        scope: i.scope,
        scopeHash: i.scopeHash,
        ...(i.orgs !== undefined && { orgs: i.orgs }),
      }
    : { follow: true as const, scopeHash: i.scopeHash };

export interface ComponentAdminOpsDeps {
  components: ComponentScopeService;
  platformComponents: PlatformComponents;
  kdb: KernelDb;
  config: KernelConfigService;
}

/** A component as a write returns it, with its orgs named (see {@link brief}). */
async function withOrgNames(kdb: KernelDb, c: ComponentView) {
  const ids = [...new Set([...c.onIn, ...c.orgs])];
  const rows =
    ids.length === 0
      ? []
      : await kdb.db
          .selectFrom("orgs")
          .select(["id", "name"])
          .where("id", "in", ids)
          .where("deleted_at", "is", null)
          .execute();
  return brief(c, new Map(rows.map((r) => [r.id, r.name])));
}

/** Refuses a super-admin operation on a component another org owns (spec section 6.1). */
async function assertNotOtherOrgs(
  components: ComponentScopeService,
  kind: ComponentKind,
  id: string,
  orgId: string,
) {
  const c = (await components.list(kind)).find((x) => x.id === id);
  if (c !== undefined && c.owner.kind === "org" && c.owner.orgId !== orgId) {
    throw new ToolError(OTHER_ORG_COMPONENT);
  }
}

async function adminName(
  components: ComponentScopeService,
  kind: ComponentKind,
  id: string,
): Promise<string> {
  return orElse(async () => {
    const c = (await components.list(kind)).find((x) => x.id === id);
    if (c === undefined) throw new Error("unknown");
    return named(c.name);
  }, id);
}

/**
 * Runs a governance write; a name clash the service reports (it names the clashing items, which
 * may be another org's own) is rethrown with {@link clashText} of the current preview, so a race
 * past the precheck never puts another org's private item in the log.
 */
async function withoutItemNames<T>(
  components: ComponentScopeService,
  kind: ComponentKind,
  id: string,
  target: ComponentTarget,
  write: () => Promise<T>,
): Promise<T> {
  try {
    return await write();
  } catch (e) {
    if (
      e instanceof ApiError &&
      (e.code === "plugin.skill_conflict" || e.code === "agent_template.name_taken")
    ) {
      const conflicts = await orElse(
        async () => (await components.preview(kind, id, target)).conflicts,
        [] as ComponentScopePreview["conflicts"],
      );
      throw new ApiError(e.code, clashText(conflicts));
    }
    throw e;
  }
}

/**
 * What a scope change or disable would touch, as the admin console shows it (orgs named, spec
 * §14.5 item 1); each org's agents and the clashing items are counted (they are that org's own).
 */
async function previewBrief(
  components: ComponentScopeService,
  kind: ComponentKind,
  id: string,
  target: ComponentTarget,
) {
  const p = await components.preview(kind, id, target);
  return {
    affected: p.affected.map((a) => ({
      orgId: a.orgId,
      orgName: a.orgName,
      agents: a.agents.length,
      connectorsKept: a.connectorsKept,
    })),
    affectedOrgs: p.affected.length,
    affectedAgents: p.affected.reduce((n, a) => n + a.agents.length, 0),
    connectorsKept: p.affected.reduce((n, a) => n + a.connectorsKept, 0),
    conflicts: p.conflicts.map((c) => ({
      orgId: c.orgId,
      orgName: c.orgName,
      name: c.name,
      items: c.skills.length,
      plugins: c.plugins.length,
    })),
    scopeHash: p.scopeHash,
  };
}

/** The precheck of a scope change or disable: another org's component, a stale hash, a name clash. */
function precheckTarget(
  components: ComponentScopeService,
  kind: ComponentKind,
  id: string,
  target: ComponentTarget,
  hash: string | undefined,
  orgId: string,
) {
  return precheckBy(async () => {
    await assertNotOtherOrgs(components, kind, id, orgId);
    const p = await components.preview(kind, id, target);
    if (hash !== undefined && p.scopeHash !== hash) {
      throw new ApiError(
        "plugin.scope_stale",
        "The scope preview is out of date; preview again and use its new scopeHash",
      );
    }
    if (p.conflicts.length > 0) {
      throw new ApiError(
        kind === "skill" ? "plugin.skill_conflict" : "agent_template.name_taken",
        clashText(p.conflicts),
      );
    }
  });
}

/** Super-admin component governance operations (list, scope, disable, visibility, versions). */
export function buildComponentAdminOps(deps: ComponentAdminOpsDeps): PlatformOperation[] {
  const { components, platformComponents, kdb, config } = deps;
  return [
    defineOperation({
      id: "plugins.components",
      description:
        "List the platform's components of one kind (super admin): skills, agent templates or connector templates with their plugin, scope, disabled state and how many orgs they are on in (another org's own components are only counted). Pages by 50: pass the returned next as params.cursor. Scope, disable and visibility are changed in the admin console.",
      input: z.object({ kind: ComponentParams.shape.kind, cursor: Cursor.optional() }).strict(),
      example: { kind: "skill" },
      authz: { superAdmin: true },
      mirrors: ["GET /api/v1/admin/components"],
      extras: ["cursor"],
      confirm: "read",
      run: async (input, ctx) => {
        const all = await components.list(input.kind);
        // another org's own rows are only counted
        const visible = all.filter((c) => c.owner.kind !== "org" || c.owner.orgId === ctx.orgId);
        const rows = visible.map((c) => ({
          id: c.id,
          name: c.name,
          state: stateOf(c),
          plugin: c.plugin,
          scope: c.scope,
          onIn: c.onIn.length,
        }));
        return {
          ...pageOf(rows, startOf(input.cursor), COMPONENT_PAGE),
          otherOrgComponents: all.length - visible.length,
        };
      },
    }),
    defineOperation({
      id: "plugins.component-scope-preview",
      description:
        "Preview a platform component's scope change, deployment-level disable or return to its plugin's scope (super admin): the orgs affected (with how many agents in each), name clashes (the org named, its clashing items counted), and the scopeHash plugins.set-component-scope or plugins.set-component-disabled takes. Send exactly one of scope (with orgs for named), disabled: true or follow: true.",
      input: ComponentScopePreviewFields.extend({
        kind: ComponentParams.shape.kind,
        componentId: ComponentId,
      })
        .strict()
        .refine(componentScopeRules.exactlyOnePreviewTarget, {
          message:
            "send exactly one of scope (with orgs for named), disabled: true or follow: true",
        })
        .refine(componentScopeRules.orgsNeedScope, {
          message: "orgs: only allowed with scope named",
          path: ["orgs"],
        }),
      example: { kind: "skill", componentId: COMPONENT_EXAMPLE_ID, scope: "optional" as const },
      authz: { superAdmin: true },
      mirrors: ["POST /api/v1/admin/components/:kind/:id/scope/preview"],
      renames: { componentId: "id" },
      confirm: "read",
      errors: [
        {
          code: "component.not_found",
          next: "Check the component id and kind with plugins.components.",
        },
        {
          code: "plugin.builtin",
          next: "The component belongs to a built-in plugin: it is on in every org and its scope cannot be changed.",
        },
      ],
      run: async (i, ctx) => {
        await assertNotOtherOrgs(components, i.kind as ComponentKind, i.componentId, ctx.orgId);
        const p = await previewBrief(
          components,
          i.kind as ComponentKind,
          i.componentId,
          previewTarget(i),
        );
        return p;
      },
    }),
    defineOperation({
      id: "plugins.set-component-scope",
      description:
        "Give a platform component its own scope (all, optional or named with orgs), or make it follow its plugin's scope again (super admin), for every org at once: pass the scopeHash plugins.component-scope-preview returned. A stale preview or an org whose own skill has the component's name is refused.",
      input: ComponentScopeFields.extend({
        kind: ComponentParams.shape.kind,
        componentId: ComponentId,
      })
        .strict()
        .refine(componentScopeRules.scopeXorFollow, {
          message: "send either scope (with orgs for named) or follow: true",
        })
        .refine(componentScopeRules.orgsNeedScope, {
          message: "orgs: only allowed with scope named",
          path: ["orgs"],
        }),
      example: {
        kind: "skill",
        componentId: COMPONENT_EXAMPLE_ID,
        scope: "optional" as const,
        scopeHash: "abc123",
      },
      authz: { superAdmin: true },
      mirrors: ["PUT /api/v1/admin/components/:kind/:id/scope"],
      renames: { componentId: "id" },
      confirm: "platform",
      errors: [
        {
          code: "component.not_found",
          next: "Check the component id and kind with plugins.components.",
        },
        {
          code: "plugin.scope_stale",
          next: "Call plugins.component-scope-preview again and use its new scopeHash.",
        },
        {
          code: "plugin.skill_conflict",
          next: "An org's own skill has this skill's name: that org renames or deletes it first.",
        },
        {
          code: "plugin.builtin",
          next: "The component belongs to a built-in plugin: its scope cannot be changed.",
        },
      ],
      precheck: (i, ctx) =>
        precheckTarget(
          components,
          i.kind as ComponentKind,
          i.componentId,
          scopeTarget(i),
          i.scopeHash,
          ctx.orgId,
        ),
      summary: async (i) => {
        const kind = i.kind as ComponentKind;
        const n = await adminName(components, kind, i.componentId);
        const sc = scopeText(i);
        const p = await orElse(
          () => previewBrief(components, kind, i.componentId, scopeTarget(i)),
          null,
        );
        const tail =
          p === null
            ? { zh: "", en: "" }
            : {
                zh: `；影响 ${p.affectedOrgs} 个组织、${p.affectedAgents} 个智能体`,
                en: `; ${p.affectedOrgs} orgs and ${p.affectedAgents} agents affected`,
              };
        return {
          zh: `把${COMPONENT_LABEL[kind].zh}「${n}」的范围设为${sc.zh}${tail.zh}`,
          en: `Set the scope of ${COMPONENT_LABEL[kind].en} "${n}" to ${sc.en}${tail.en}`,
        };
      },
      run: async (i, ctx) => {
        await assertNotOtherOrgs(components, i.kind as ComponentKind, i.componentId, ctx.orgId);
        return {
          component: await withOrgNames(
            kdb,
            await withoutItemNames(
              components,
              i.kind as ComponentKind,
              i.componentId,
              scopeTarget(i),
              () =>
                components.setScope(
                  ctx.actorAccountId,
                  i.kind as ComponentKind,
                  i.componentId,
                  scopeBody(i),
                  { auditDetail: viaAgent("plugins.set-component-scope", ctx) },
                ),
            ),
          ),
        };
      },
    }),
    defineOperation({
      id: "plugins.set-component-disabled",
      description:
        "Disable a platform component on the whole deployment, or enable it again (super admin). Disabling needs the scopeHash of plugins.component-scope-preview called with disabled: true; enabling needs none. Orgs keep their own switches.",
      input: ComponentDisabledSchema.extend({
        kind: ComponentParams.shape.kind,
        componentId: ComponentId,
      }).strict(),
      example: {
        kind: "skill",
        componentId: COMPONENT_EXAMPLE_ID,
        disabled: true,
        scopeHash: "abc123",
      },
      authz: { superAdmin: true },
      mirrors: ["PUT /api/v1/admin/components/:kind/:id/disabled"],
      renames: { componentId: "id" },
      confirm: "platform",
      errors: [
        {
          code: "component.not_found",
          next: "Check the component id and kind with plugins.components.",
        },
        {
          code: "plugin.scope_stale",
          next: "Call plugins.component-scope-preview with disabled: true again and use its new scopeHash.",
        },
        {
          code: "validation_failed",
          next: "Disabling needs scopeHash from plugins.component-scope-preview with disabled: true.",
        },
      ],
      precheck: (i, ctx) => {
        if (i.disabled && i.scopeHash === undefined) {
          return Promise.resolve({
            ok: false as const,
            code: "validation_failed",
            message: "scopeHash: required when disabling",
          });
        }
        return precheckTarget(
          components,
          i.kind as ComponentKind,
          i.componentId,
          { disabled: i.disabled },
          i.disabled ? i.scopeHash : undefined,
          ctx.orgId,
        );
      },
      summary: async (i) => {
        const kind = i.kind as ComponentKind;
        const n = await adminName(components, kind, i.componentId);
        return i.disabled
          ? {
              zh: `在整个平台停用${COMPONENT_LABEL[kind].zh}「${n}」`,
              en: `Disable ${COMPONENT_LABEL[kind].en} "${n}" on the whole platform`,
            }
          : {
              zh: `在整个平台重新启用${COMPONENT_LABEL[kind].zh}「${n}」`,
              en: `Enable ${COMPONENT_LABEL[kind].en} "${n}" on the platform again`,
            };
      },
      run: async (i, ctx) => {
        await assertNotOtherOrgs(components, i.kind as ComponentKind, i.componentId, ctx.orgId);
        return {
          component: await withOrgNames(
            kdb,
            await withoutItemNames(
              components,
              i.kind as ComponentKind,
              i.componentId,
              { disabled: i.disabled },
              () =>
                components.setDisabled(
                  ctx.actorAccountId,
                  i.kind as ComponentKind,
                  i.componentId,
                  {
                    disabled: i.disabled,
                    ...(i.scopeHash !== undefined && { scopeHash: i.scopeHash }),
                  },
                  { auditDetail: viaAgent("plugins.set-component-disabled", ctx) },
                ),
            ),
          ),
        };
      },
    }),
    defineOperation({
      id: "plugins.set-component-shown",
      description:
        "Show a platform component to orgs outside its named list, or hide it from them (super admin). Showing does not make it usable there; those orgs' admins can then switch it on.",
      input: ComponentShownSchema.extend({
        kind: ComponentParams.shape.kind,
        componentId: ComponentId,
      }).strict(),
      example: { kind: "skill", componentId: COMPONENT_EXAMPLE_ID, shownToOthers: true },
      authz: { superAdmin: true },
      mirrors: ["PUT /api/v1/admin/components/:kind/:id/shown"],
      renames: { componentId: "id" },
      confirm: "platform",
      errors: [
        {
          code: "component.not_found",
          next: "Check the component id and kind with plugins.components.",
        },
      ],
      precheck: (i, ctx) =>
        precheckBy(() =>
          assertNotOtherOrgs(components, i.kind as ComponentKind, i.componentId, ctx.orgId),
        ),
      summary: async (i) => {
        const kind = i.kind as ComponentKind;
        const n = await adminName(components, kind, i.componentId);
        return i.shownToOthers
          ? {
              zh: `向其他组织展示${COMPONENT_LABEL[kind].zh}「${n}」`,
              en: `Show ${COMPONENT_LABEL[kind].en} "${n}" to other orgs`,
            }
          : {
              zh: `对其他组织隐藏${COMPONENT_LABEL[kind].zh}「${n}」`,
              en: `Hide ${COMPONENT_LABEL[kind].en} "${n}" from other orgs`,
            };
      },
      run: async (i, ctx) => {
        await assertNotOtherOrgs(components, i.kind as ComponentKind, i.componentId, ctx.orgId);
        return {
          component: await withOrgNames(
            kdb,
            await components.setShown(
              ctx.actorAccountId,
              i.kind as ComponentKind,
              i.componentId,
              i.shownToOthers,
              { auditDetail: viaAgent("plugins.set-component-shown", ctx) },
            ),
          ),
        };
      },
    }),
    defineOperation({
      id: "plugins.update-skill",
      description:
        "Publish a new version of a platform skill on its own (super admin): a skill package (zip) of this conversation, e.g. one you built in the sandbox and delivered with Deliver, passed as file: { fileId }. The package must keep the skill's name and is checked like an org skill upload; it serves in orgs at once and stays with its plugin. Takes the skill id from plugins.components with kind skill.",
      input: z.object({ skillId: ComponentId, file: FileRefSchema }).strict(),
      example: {
        skillId: COMPONENT_EXAMPLE_ID,
        file: { fileId: "0b9f2c4e-1d3a-4c55-9e0a-7a2f6d1c8b11" },
      },
      authz: { superAdmin: true },
      mirrors: ["POST /api/v1/admin/components/skill/:id/versions"],
      renames: { skillId: "id" },
      // the route's raw body
      extras: ["file"],
      confirm: "platform",
      errors: [
        {
          code: "component.not_found",
          next: "Check the skill id with plugins.components (kind skill).",
        },
        {
          code: "validation_failed",
          next: "The package must keep the skill's name: fix the name in SKILL.md, rebuild the zip and retry.",
        },
        {
          code: "skill.invalid_package",
          next: "Fix the package as the message says (SKILL.md at the zip's root with name and description frontmatter, allowed paths and sizes), rebuild the zip, deliver it and retry.",
        },
        {
          code: "component.version_stale",
          next: "The skill changed while this version was stored; call again.",
        },
      ],
      precheck: (i, ctx) =>
        precheckBy(() => assertNotOtherOrgs(components, "skill", i.skillId, ctx.orgId)),
      fileRef: (i) => ({
        ref: i.file,
        // the route takes the raw bytes whatever their type; the package reader checks them
        limits: { maxBytes: config.get().packages.maxBytes },
      }),
      summary: async (i, ctx) => {
        const n = await adminName(components, "skill", i.skillId);
        const f = named(ctx.file?.name ?? "?");
        return {
          zh: `用技能包「${f}」发布平台技能「${n}」的新版本`,
          en: `Publish a new version of platform skill "${n}" from the package "${f}"`,
        };
      },
      run: async (i, ctx) => {
        const f = ctx.file;
        if (f === undefined) throw new Error("plugins.update-skill: the file is missing");
        await assertNotOtherOrgs(components, "skill", i.skillId, ctx.orgId);
        return platformComponents.uploadSkillVersion(
          {
            accountId: ctx.actorAccountId,
            auditDetail: viaAgent("plugins.update-skill", ctx),
          },
          i.skillId,
          f.bytes,
        );
      },
    }),
    defineOperation({
      id: "plugins.update-agent-template",
      description:
        "Publish a new version of a platform agent template on its own (super admin): content is the template markdown file, which must keep the template's name. It serves in orgs at once. Takes the template id from plugins.components with kind agent_template.",
      input: ComponentTemplateVersionSchema.extend({ templateId: ComponentId }).strict(),
      example: {
        templateId: COMPONENT_EXAMPLE_ID,
        content: "---\nname: support-triage\n---\nTriage requests.",
      },
      authz: { superAdmin: true },
      mirrors: ["POST /api/v1/admin/components/agent_template/:id/versions"],
      renames: { templateId: "id" },
      confirm: "platform",
      errors: [
        {
          code: "component.not_found",
          next: "Check the component id and kind with plugins.components.",
        },
        {
          code: "validation_failed",
          next: "Fix the template file as the message says; it must keep the template's name.",
        },
      ],
      precheck: (i, ctx) =>
        precheckBy(() => assertNotOtherOrgs(components, "agent_template", i.templateId, ctx.orgId)),
      summary: async (i) => {
        const n = await adminName(components, "agent_template", i.templateId);
        return {
          zh: `发布平台智能体模板「${n}」的新版本`,
          en: `Publish a new version of platform agent template "${n}"`,
        };
      },
      run: async (i, ctx) => {
        await assertNotOtherOrgs(components, "agent_template", i.templateId, ctx.orgId);
        return platformComponents.uploadAgentTemplateVersion(
          {
            accountId: ctx.actorAccountId,
            auditDetail: viaAgent("plugins.update-agent-template", ctx),
          },
          i.templateId,
          i.content,
        );
      },
    }),
    defineOperation({
      id: "plugins.component-versions",
      description:
        "List a platform component's versions, newest first (super admin): version, the plugin version it came from, and whether it was updated on its own. A connector template keeps only its current version. Takes the component id from plugins.components.",
      input: z.object({ kind: ComponentParams.shape.kind, componentId: ComponentId }).strict(),
      example: { kind: "skill", componentId: COMPONENT_EXAMPLE_ID },
      authz: { superAdmin: true },
      mirrors: ["GET /api/v1/admin/components/:kind/:id/versions"],
      renames: { componentId: "id" },
      confirm: "read",
      errors: [
        {
          code: "component.not_found",
          next: "Check the component id and kind with plugins.components.",
        },
      ],
      run: async (input) => ({
        versions: await components.versions(input.kind as ComponentKind, input.componentId),
      }),
    }),
  ];
}
